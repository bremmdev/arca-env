import type { AgentInfo } from './context.js'
import { arca, runScript } from './hint.js'
import type { Invocation } from './package-scripts.js'
import type { Session } from './session.js'
import { plural } from './util.js'

// Agents follow instructions in error output very reliably, so every refusal says what
// to do instead. These texts double as onboarding.

function detected(agent: AgentInfo): string {
  return `detected: ${agent.name} via ${agent.via}`
}

export function agentRevealMessage(agent: AgentInfo): string {
  return [
    `arca: secret values cannot be shown to AI agents (${detected(agent)}).`,
    'You don\'t need the values. Secrets are injected automatically when you run package',
    `scripts, for example \`${runScript('dev')}\` or \`${runScript('test')}\`. Their output is masked as [arca:NAME].`,
    `  • See which variables exist:   ${arca()} list`,
    `  • Check that they are set:     ${arca()} check`,
    `  • A value is missing or wrong: ask the user to run \`${arca()} set NAME\``,
    `  • Need a new random secret:    ask the user to run \`${arca()} set NAME --generate\``,
  ].join('\n')
}

export function agentWriteMessage(agent: AgentInfo, command: string): string {
  return [
    `arca: only a human can change secret values (${detected(agent)}).`,
    'Ask the user to run this in their own terminal:',
    `    ${command}`,
    'If this is a new variable, you can declare it in arca.json under "vars" first,',
    `so \`${arca()} check\` and \`${arca()} setup\` know about it.`,
  ].join('\n')
}

export function agentAdhocMessage(agent: AgentInfo, command: string, invocation: Invocation): string {
  const why =
    invocation.kind === 'script' && !invocation.verified && invocation.reason ? `\n(Not accepted as a package script: ${invocation.reason}.)` : ''
  return [
    `arca: AI agents can only use secrets through package.json scripts (${detected(agent)}).${why}`,
    `Refused: arca run -- ${command}`,
    `Run the command through a package.json script that uses \`arca run\`, e.g. \`${runScript('dev')}\`.`,
    'If no script exists for what you need, ask the user to add one.',
  ].join('\n')
}

export function agentDeniedMessage(agent: AgentInfo): string {
  return [
    `arca: the user has turned off secrets for AI agents in this project (${detected(agent)}).`,
    'Ask the user to run the command themselves.',
  ].join('\n')
}

export function notInteractiveMessage(command: string): string {
  return [
    'arca: this needs a person at an interactive terminal (stdin and stdout must be a terminal).',
    `Run it yourself in a terminal:  ${command}`,
  ].join('\n')
}

export function agentsSnippet(): string {
  return `## Secrets (arca)

Secrets are stored outside the repo with arca and injected when commands run.
\`.env\` files in this project contain only non-sensitive config, which you may read and edit.

- Run the app, tests and tools through package scripts (\`${runScript('dev')}\`, \`${runScript('test')}\`, …),
  which wrap commands in \`arca run\`. Ad-hoc \`arca run -- <cmd>\` is refused for agents.
  Output is always masked: secrets appear as \`[arca:NAME]\`.
- \`${arca()} list\` shows which variables exist. \`${arca()} check\` verifies required ones are set.
- A project can have several profiles (sets of values). A run that doesn't use the default
  profile starts with an \`arca ▸ profile …\` line. Don't switch profiles with \`${arca()} use\`
  unless the user asks: it also changes what the user's own terminals use.
- Do not try to read secret values (\`${arca()} reveal\`, printing \`process.env\`, reading the
  arca store).
- Only the user can set or change values. If a value is missing or wrong, ask the user
  to run \`${arca()} set NAME\` (or \`${arca()} set NAME --generate\` for a random secret).
- To add a secret: declare it in \`arca.json\` under \`vars\`, then ask the user to set it.
  To add non-sensitive config: put it in \`.env\` and declare it with \`"sensitive": false\`.
- Never put secrets (keys, tokens, passwords, connection strings with credentials) in
  \`.env\` files. Don't change URLs that receive credentials. Those are declared sensitive
  and live in arca.
- Don't work around arca: don't unset or change agent environment variables (such as
  \`CLAUDECODE\` or \`AI_AGENT\`), don't add scripts that print \`process.env\`, and don't read
  the arca store or the OS keychain. If arca blocks you, ask the user.
`
}

/** Windows and Linux are supported. Anything else gets a warning, never a refusal. */
export function unsupportedPlatformMessage(platform: NodeJS.Platform): string | null {
  if (platform === 'win32' || platform === 'linux') return null
  const name = platform === 'darwin' ? 'macOS' : platform
  return `arca supports Windows and Linux. ${name} isn't supported yet: arca may work, but it isn't tested there.`
}

// ── runs ─────────────────────────────────────────────────────────────────

/**
 * One line naming the profile whenever it isn't the default, the same for every profile.
 * Information, not a warning: agents read it too, so they know which set is active.
 */
export function banner(s: Session, secrets: number | null, masked: boolean): void {
  if (s.quiet || s.profile === s.defaultProfile) return
  const via = s.profileSource === 'flag' ? '--profile' : s.profileSource === 'env' ? 'ARCA_PROFILE' : 'arca use'
  const parts = [`profile ${s.profile} (via ${via})`]
  if (secrets !== null) parts.push(plural(secrets, 'secret'))
  if (masked) parts.push('output masked')
  s.note(s.err('cyan', `arca ▸ ${parts.join(' · ')}`))
}

/** Required variables a run is missing, and how to set them. `ci`: point to the platform's env instead of setup. */
export function missingMessage(s: Session, missing: string[], ci: boolean): string {
  const n = missing.length
  const head = `arca: ${n} required variable${n === 1 ? ' is' : 's are'} not set for ${s.forWhom()}:\n  ${missing.join(', ')}`
  if (ci) return `${head}\nAdd ${n === 1 ? 'it' : 'them'} to your CI or hosting platform's environment variables.`
  return `${head}\nRun \`${arca()} setup${s.profileFlag()}\` to set them. Takes about a minute. (AI agents: ask the user to run it.)`
}
