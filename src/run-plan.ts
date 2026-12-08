import { verifyScript, type Invocation } from './package-scripts.js'
import { scanEnvFiles, type Finding } from './leakguard.js'
import { decideRun } from './policy.js'
import type { Secret } from './redact.js'
import { secretsFromEnv } from './register-mask.js'
import type { Session } from './session.js'
import { envFilesForGuard, variableSources } from './sources.js'

// The Run plan: which values one run gets, and what its output must hide. `arca run` (runner.ts)
// spawns a child with the plan's env; the register loader (register.ts) writes it into its own
// process. The plan spawns nothing, changes no env and prints nothing: each caller decides how
// to react (refuse or warn on missing values, which notices to print).

export interface RunRequest {
  /** The env this process inherited. */
  env: NodeJS.ProcessEnv
  /** The command `arca run` starts, to check it against package.json scripts. Empty for the register loader: never a verified script. */
  command: string[]
  /** Inject only these stored values (`--only`). */
  only?: string[]
  /** Let inherited values win over stored ones (`--no-override`). */
  noOverride?: boolean
}

export type RunPlan =
  /** Run with the env as it is: there's no arca.json, or an outer run of this project and profile already injected and masks. */
  | { kind: 'unchanged'; reason: 'no-project' | 'nested' }
  /** An AI agent may not get secrets this way. `message` says why and what to do instead. */
  | { kind: 'refused'; message: string }
  /** Nothing stored for this profile on this machine (CI, a fresh clone). */
  | { kind: 'no-vault'; env: NodeJS.ProcessEnv; missing: string[]; missingSecrets: string[] }
  | {
      kind: 'inject'
      /** The complete env for the run: stored values, inherited env and envFiles, plus the ARCA_* vars. */
      env: NodeJS.ProcessEnv
      /** Names of the stored values in `env`. */
      injected: string[]
      /** Names of the secrets among them. ARCA_MASK lists these, plus what an outer run asked to mask. */
      injectedSecrets: string[]
      /** Every value output must hide: every profile's secrets, and an outer run's of another project. */
      mask: Secret[]
      missing: string[]
      /** Stored values that replace a different inherited value. */
      overridden: string[]
      /** `--only` names that aren't stored. */
      unknownOnly: string[]
      /** Leak guard: secrets in plaintext .env files. */
      findings: Finding[]
    }

/** Decides one run. Reads vaults and the policy, but only when the decision needs them. */
export async function planRun(s: Session, req: RunRequest): Promise<RunPlan> {
  const { ctx } = s
  const project = s.project
  if (!project) return { kind: 'unchanged', reason: 'no-project' }

  // Nested run (`npm run dev` → `arca run -- turbo dev` → `arca run -- next dev`): the outer
  // run already injected this profile's values and masks the output. A nested run for another
  // profile (a workspace script pinned with --profile) or another project is a full run.
  const nested = ctx.activeProject === project.config.id
  const outerProfile = nested ? req.env.ARCA_PROFILE : undefined
  if (nested && outerProfile === s.profile) return { kind: 'unchanged', reason: 'nested' }

  if (ctx.agent.detected) {
    const invocation: Invocation = req.command.length ? verifyScript(s.io, req.command) : { kind: 'adhoc' }
    // Only a verified script can be allowed, so only then does the policy need the master key.
    const verified = invocation.kind === 'script' && invocation.verified
    const decision = decideRun(ctx, invocation, verified ? (await s.policy()).agentRun : 'scripts', req.command.join(' '))
    if (!decision.allow) return { kind: 'refused', message: decision.message }
  }

  const inherited = nested ? await withoutProfileValues(s, req.env, outerProfile) : req.env
  // The profile only decides which values and envFiles are used. It never changes NODE_ENV.
  const profileEnv = { ARCA_PROFILE: s.profile }

  if (!s.hasVault()) {
    const sources = await variableSources(s, s.profile, { shell: inherited })
    const missingSecrets = sources.missing.filter((n) => sources.vars.find((v) => v.name === n)?.sensitive)
    return { kind: 'no-vault', env: { ...sources.envFileValues, ...inherited, ...profileEnv }, missing: sources.missing, missingSecrets }
  }

  const sources = await variableSources(s, s.profile, { shell: inherited, only: req.only })
  const stored: Record<string, string> = {}
  for (const [name, v] of sources.stored) stored[name] = v.value

  // Precedence: stored > inherited env > envFiles loaded by arca > the framework's own .env files.
  const env: NodeJS.ProcessEnv = req.noOverride
    ? { ...sources.envFileValues, ...stored, ...inherited }
    : { ...sources.envFileValues, ...inherited, ...stored }
  const injectedSecrets = s.secretsOf(sources.stored).map((x) => x.name)
  // An outer run of another project masks its own values. Keep masking them here too.
  const outer = ctx.activeProject && !nested ? secretsFromEnv(req.env) : []
  const maskNames = [...new Set([...outer.map((x) => x.name), ...injectedSecrets])]
  Object.assign(env, profileEnv, { ARCA_ACTIVE: project.config.id, ARCA_PROJECT: project.config.name })
  if (maskNames.length) env.ARCA_MASK = maskNames.join(',')
  else delete env.ARCA_MASK
  delete env.ARCA_PASSPHRASE

  // Values of every profile are masked, not just this one's (they're named NAME@profile).
  const secrets = await s.allSecrets()
  return {
    kind: 'inject',
    env,
    injected: Object.keys(stored),
    injectedSecrets,
    mask: [...secrets, ...outer],
    missing: sources.missing,
    overridden: Object.keys(stored).filter((k) => inherited[k] !== undefined && inherited[k] !== stored[k]),
    unknownOnly: (req.only ?? []).filter((n) => !sources.stored.has(n)),
    findings: scanEnvFiles(project, envFilesForGuard(s), secrets),
  }
}

/**
 * The env without what an outer `arca run` of this project injected for `profile`: its stored
 * values and its envFiles values, where they're still unchanged. Without this, a nested run for
 * another profile would inherit values that profile doesn't have.
 */
async function withoutProfileValues(s: Session, env: NodeJS.ProcessEnv, profile: string | undefined): Promise<NodeJS.ProcessEnv> {
  const project = s.requireProject()
  if (!profile || !(profile in project.config.profiles)) return env
  const outer = await variableSources(s, profile, { shell: {} })
  const injected: Record<string, string> = { ...outer.envFileValues }
  for (const [name, v] of outer.stored) injected[name] = v.value
  const out = { ...env }
  for (const [name, value] of Object.entries(injected)) if (out[name] === value) delete out[name]
  return out
}
