import { dirname } from 'node:path'
import { findConfigFile } from './config.js'
import { ArcaError } from './errors.js'
import { detectPackageManager, runScript, setPackageManager } from './hint.js'
import type { IO } from './io.js'
import { summarizeFindings } from './leakguard.js'
import { banner, missingMessage } from './messages.js'
import type { Secret } from './redact.js'
import { OFF, isTestWorker, secretsFromEnv } from './register-mask.js'
import { planRun } from './run-plan.js'
import { Session } from './session.js'

// `@bremmdev/arca-env/register`: the in-process loader, for what doesn't start through a
// package script (IDE test explorers, debuggers, "Run file" buttons):
//   node --import @bremmdev/arca-env/register app.js
//   import '@bremmdev/arca-env/register'   (first line of vitest.config.ts)
// It loads the active profile's values into process.env (vault wins, like `arca run`), and
// masks this process's stdout, stderr and console arguments. Node processes it starts load it
// again through NODE_OPTIONS, but only to mask: ARCA_ACTIVE says the values are already there.
// Masking is per write, so a value split over two writes isn't caught, and output written
// straight to the file descriptor (fs.writeSync(1, …)) isn't masked. `arca run` has neither gap.
// Entries: register-entry.ts (import, --import) and register-cjs.ts (require, -r).

export type RegisterOutcome =
  /** Values loaded. `secrets` are for masking: the active profile's and every other profile's. */
  | { kind: 'loaded'; names: string[]; secrets: Secret[] }
  /** Inside `arca run` or a process that loaded them: the values are in the env, only mask. */
  | { kind: 'nested'; secrets: Secret[] }
  | { kind: 'skipped'; reason: 'no-project' | 'off' | 'agent' | 'worker' | 'no-vault' | 'error' }

/**
 * Decides whether to load, and loads into `io.env`. Never throws: problems are printed, and the
 * process runs without secrets. `scriptDir` (the main script's folder) is where to look for
 * arca.json when the working folder has none, e.g. a debugger started from a monorepo root.
 */
export async function loadSecrets(io: IO, scriptDir?: string): Promise<RegisterOutcome> {
  const env = io.env
  // Under a run, with nothing to load here (a register above decided not to, or no arca.json):
  // the run's values are in the env, so only mask them.
  const underRun = (): RegisterOutcome => ({ kind: 'nested', secrets: secretsFromEnv(env) })
  if (env[OFF]) return env.ARCA_ACTIVE ? underRun() : { kind: 'skipped', reason: 'off' }
  const configFile = findConfigFile(io.cwd) ?? (scriptDir ? findConfigFile(scriptDir) : null)
  if (!configFile) return env.ARCA_ACTIVE ? underRun() : { kind: 'skipped', reason: 'no-project' }
  const projectDir = dirname(configFile)
  const skip = (reason: 'agent' | 'worker' | 'no-vault' | 'error'): RegisterOutcome => {
    env[OFF] = reason
    return { kind: 'skipped', reason }
  }

  try {
    setPackageManager(detectPackageManager(projectDir, env))
    const s = new Session(io, { projectDir })
    // Loaded by a test worker (setupFiles) rather than the runner's main process: the main
    // process prints failure messages ("Received: …") with nothing masking them. Workers of a
    // runner that loaded the values inherit them, and only mask.
    if (isTestWorker(env) && s.ctx.activeProject !== s.projectId) {
      s.note(s.err('yellow', workerMessage()))
      return skip('worker')
    }
    // Everything that can fail comes before env changes: values must never land in the env unmasked.
    const plan = await planRun(s, { env, command: [] })
    switch (plan.kind) {
      case 'unchanged':
        return underRun()
      case 'refused':
        s.note(agentMessage(s))
        return skip('agent')
      case 'no-vault':
        s.warnConfig()
        if (!s.ctx.ci) s.note(s.err('dim', `arca: no secrets stored for ${s.forWhom()} on this machine yet. Running without them.`))
        return skip('no-vault')
    }

    for (const key of new Set([...Object.keys(env), ...Object.keys(plan.env)])) {
      const value = plan.env[key]
      if (value === undefined) delete env[key]
      else if (env[key] !== value) env[key] = value
    }
    const loaded: RegisterOutcome = { kind: 'loaded', names: plan.injected, secrets: plan.mask }

    // From here on the values are in the env, so a failing notice must not turn this into a skip.
    try {
      s.warnConfig()
      if (plan.overridden.length) {
        const verb = plan.overridden.length === 1 ? 'overrides a different value' : 'override different values'
        s.note(s.err('dim', `arca: ${plan.overridden.join(', ')} from arca ${verb} inherited from the environment.`))
      }
      if (plan.findings.length) s.note(s.err('yellow', summarizeFindings(plan.findings)))
      // A warning, not a refusal: the app's own error says more than a stopped test run.
      if (plan.missing.length) s.note(s.err('yellow', missingMessage(s, plan.missing, false)))
      banner(s, plan.injectedSecrets.length, true)
    } catch {
      // Only notices failed.
    }
    return loaded
  } catch (e) {
    const message = e instanceof ArcaError ? e.message : `arca: unexpected error: ${(e as Error).stack ?? String(e)}`
    io.stderr.write(`${message}
arca: running without secrets.
`)
    return skip('error')
  }
}

function agentMessage(s: Session): string {
  const { name, via } = s.ctx.agent
  return [
    `arca: secrets aren't loaded into commands AI agents start themselves (detected: ${name} via ${via}).`,
    `Run it through a package.json script that uses \`arca run\`, e.g. \`${runScript('test')}\`.`,
    'If the script doesn\'t use `arca run` yet, ask the user to add it, e.g. "test": "arca run -- vitest".',
  ].join('\n')
}

function workerMessage(): string {
  return [
    'arca: @bremmdev/arca-env/register was loaded in a test worker (setupFiles), so the test',
    "runner's own output, such as failure messages, wouldn't be masked. Load it in the config instead:",
    "  vitest.config.ts:  import '@bremmdev/arca-env/register'   (first line)",
    "  jest.config.js:    require('@bremmdev/arca-env/register')  (first line)",
    'Running without secrets.',
  ].join('\n')
}
