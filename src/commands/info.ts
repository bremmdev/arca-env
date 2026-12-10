import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_PROFILE, isSensitive } from '../config.js'
import { isInteractive } from '../context.js'
import { ArcaError } from '../errors.js'
import { scanEnvFiles, type Finding } from '../leakguard.js'
import { unsupportedPlatformMessage } from '../messages.js'
import { humanGate } from '../policy.js'
import { MIN_NEEDLE_LENGTH } from '../redact.js'
import { gitRemote, type ResolvedVar, type Session } from '../session.js'
import { envFilesForGuard, packageRoot, variableSources, type VariableSources } from '../sources.js'
import type { AgentRunPolicy, VaultData } from '../store.js'
import { pad, type Paint, type Style } from '../style.js'
import { plural, shortDate } from '../util.js'
import { arca, runScript } from '../hint.js'
import { isWrapped, wrapCandidates } from '../package-scripts.js'

// Commands agents may use: they print names, never values.

interface Row {
  name: string
  status: 'arca' | 'shell' | 'env-file' | 'env-file-sensitive' | 'missing' | 'unset'
  source?: string
  /** For values from arca: the profile that stores it (differs from the row's profile when inherited). */
  profile?: string
  inherited?: boolean
  sensitive: boolean
  required: boolean
  declared: boolean
  updatedAt?: string
  description?: string
}

/** One row per variable, named after the source that wins. */
function rows(sources: VariableSources): Row[] {
  return sources.vars.map((v) => {
    const base = { name: v.name, sensitive: v.sensitive, required: v.required, declared: v.declared, description: v.description }
    const top = v.sources[0]
    if (!top) return { ...base, status: v.required ? 'missing' : 'unset' }
    if (top.kind === 'vault') return { ...base, status: 'arca', profile: top.profile, inherited: top.inherited, updatedAt: top.updatedAt }
    if (top.kind === 'shell') return { ...base, status: 'shell' }
    return { ...base, status: v.sensitive ? 'env-file-sensitive' : 'env-file', source: top.file }
  })
}

function statusText(r: Row, p: Paint): string {
  switch (r.status) {
    case 'arca':
      return r.inherited ? p('green', `✔ arca ↳ ${r.profile}`) : p('green', '✔ arca')
    case 'shell':
      return p('cyan', '✔ shell')
    case 'env-file':
      return p('cyan', `✔ ${r.source}`)
    case 'env-file-sensitive':
      return p('yellow', `⚠ ${r.source} (should be in arca)`)
    case 'missing':
      return p('red', '✖ missing (required)')
    case 'unset':
      return p('dim', '– not set')
  }
}

export async function listCommand(s: Session): Promise<number> {
  const project = s.requireProject()
  s.warnConfig()
  const list = rows(await variableSources(s, s.profile, { shell: s.io.env }))
  if (s.json) {
    s.print(JSON.stringify(list.map(({ description, inherited, ...r }) => ({ ...r, description: description ?? null })), null, 2))
    return 0
  }
  const p = s.out
  if (list.length === 0) {
    s.print(`No variables declared or stored for ${s.forWhom()} yet. Declare them in arca.json, then run \`${arca()} setup${s.profileFlag()}\`.`)
    return 0
  }
  // Several profiles and none picked explicitly: one column per profile.
  if (s.multiProfile && s.profileSource !== 'flag') return listMatrix(s)
  const w = Math.max(4, ...list.map((r) => r.name.length)) + 2
  const sw = Math.max(...list.map((r) => statusText(r, (_, t) => t).length)) + 2
  s.print(p('bold', `${pad('NAME', w)}${pad('STATUS', sw)}${pad('KIND', 9)}UPDATED`))
  for (const r of list) {
    const kind = r.sensitive ? 'secret' : 'config'
    const extra = r.declared ? '' : p('dim', '  (undeclared)')
    s.print(`${pad(r.name, w)}${pad(statusText(r, p), sw)}${pad(kind, 9)}${shortDate(r.updatedAt)}${extra}`)
  }
  return 0
}

/**
 * The `arca list` matrix:
 *                  dev ●   staging   test
 *   DATABASE_URL   ✔ set   ✔ set     ↳ dev
 */
async function listMatrix(s: Session): Promise<number> {
  const p = s.out
  const profiles = s.profiles
  const tables = new Map<string, Map<string, Row>>()
  for (const profile of profiles) tables.set(profile, new Map(rows(await variableSources(s, profile, { shell: s.io.env })).map((r) => [r.name, r])))
  const names = [...new Set([...tables.values()].flatMap((t) => [...t.keys()]))]
  const cell = (r: Row | undefined): [string, Style] => {
    if (!r) return ['–', 'dim']
    if (r.status === 'arca') return r.inherited ? [`↳ ${r.profile}`, 'green'] : ['✔ set', 'green']
    if (r.status === 'shell') return ['shell', 'cyan']
    if (r.status === 'env-file') return [r.source!, 'cyan']
    if (r.status === 'env-file-sensitive') return [`⚠ ${r.source}`, 'yellow']
    if (r.status === 'missing') return ['✖ missing', 'red']
    return ['–', 'dim']
  }
  const heads = profiles.map((x) => (x === s.profile ? `${x} ●` : x))
  const w = Math.max(4, ...names.map((n) => n.length)) + 2
  const widths = profiles.map((x, i) => Math.max(heads[i]!.length, ...names.map((n) => cell(tables.get(x)!.get(n))[0].length)) + 3)
  s.print(p('bold', (pad('', w) + heads.map((h, i) => pad(h, widths[i]!)).join('')).trimEnd()))
  for (const name of names) {
    const cells = profiles.map((x, i) => {
      const [text, color] = cell(tables.get(x)!.get(name))
      return pad(p(color, text), widths[i]!)
    })
    const declared = [...tables.values()].some((t) => t.get(name)?.declared)
    s.print(`${pad(name, w)}${cells.join('')}${declared ? '' : p('dim', '(undeclared)')}`.trimEnd())
  }
  s.print(p('dim', `\n● active profile: ${s.profile}${activeWhy(s)}. Switch with \`${arca()} use <profile>\`.`))
  return 0
}

/** " (via arca use)", " (the default)", or nothing when the profile is literally called "default". */
export function activeWhy(s: Session): string {
  if (s.profileSource !== 'default') return ` (via ${sourceLabel(s)})`
  return s.profile === DEFAULT_PROFILE ? '' : ' (the default)'
}

export function sourceLabel(s: Session): string {
  return s.profileSource === 'flag' ? '--profile' : s.profileSource === 'env' ? 'ARCA_PROFILE' : s.profileSource === 'use' ? 'arca use' : 'default'
}

// ── check ────────────────────────────────────────────────────────────────

interface CheckResult {
  profile: string
  required: number
  missing: string[]
  misplaced: string[]
  undeclared: string[]
}

async function checkProfile(s: Session, profile: string): Promise<CheckResult> {
  const sources = await variableSources(s, profile, { shell: s.io.env })
  return {
    profile,
    required: sources.vars.filter((v) => v.required).length,
    missing: sources.missing,
    misplaced: sources.vars.filter((v) => v.required && v.sensitive && v.sources[0]?.kind === 'file').map((v) => v.name),
    undeclared: sources.vars.filter((v) => !v.declared).map((v) => v.name),
  }
}

export async function checkCommand(s: Session, opts: { strict?: boolean; allProfiles?: boolean }): Promise<number> {
  const project = s.requireProject()
  s.warnConfig()
  const results: CheckResult[] = []
  for (const profile of opts.allProfiles ? s.profiles : [s.profile]) results.push(await checkProfile(s, profile))
  const findings = scanEnvFiles(project, envFilesForGuard(s), await s.allSecrets())
  const missingAny = results.some((r) => r.missing.length > 0)

  if (s.json) {
    const ok = !missingAny && (!opts.strict || findings.length === 0)
    if (opts.allProfiles) {
      const profiles = Object.fromEntries(results.map(({ profile, required, ...r }) => [profile, { ok: r.missing.length === 0, ...r }]))
      s.print(JSON.stringify({ ok, profiles, leakGuard: findings }, null, 2))
    } else {
      const r = results[0]!
      s.print(JSON.stringify({ ok, profile: r.profile, missing: r.missing, inEnvFiles: r.misplaced, undeclared: r.undeclared, leakGuard: findings }, null, 2))
    }
  } else {
    const p = s.out
    for (const r of results) {
      const who = s.forWhom(r.profile)
      if (r.missing.length === 0) s.print(`${p('green', '✔')} All ${plural(r.required, 'required variable')} set for ${who}`)
      else {
        s.print(`${p('red', '✖')} ${plural(r.missing.length, 'required variable')} missing for ${who}: ${r.missing.join(', ')}`)
        s.print(`  Run \`${arca()} setup${s.profileFlag(r.profile)}\` to set them. (AI agents: ask the user to run it.)`)
      }
      for (const n of r.misplaced) s.print(`${p('yellow', '⚠')} ${n} is a secret but comes from a .env file. Move it: ${arca()} import --only ${n} --delete${s.profileFlag(r.profile)}`)
      if (r.undeclared.length) s.print(p('dim', `  stored but not declared in arca.json: ${r.undeclared.join(', ')}`))
    }
    if (findings.length) {
      s.print(`${p('yellow', '⚠')} Leak guard: ${plural(findings.length, 'possible secret')} in .env files (run \`${arca()} doctor\` for details)`)
    }
  }
  if (missingAny) return 1
  if (opts.strict && findings.length) return 1
  return 0
}

// ── doctor ───────────────────────────────────────────────────────────────

export async function doctorCommand(s: Session): Promise<number> {
  const p = s.out
  const ok = (t: string) => s.print(`  ${p('green', '✔')} ${t}`)
  const warn = (t: string) => s.print(`  ${p('yellow', '⚠')} ${t}`)
  const bad = (t: string) => s.print(`  ${p('red', '✖')} ${t}`)
  const info = (t: string) => s.print(`  ${p('dim', '·')} ${t}`)
  let problems = 0

  s.print(p('bold', 'Context'))
  info(`Node ${process.version} on ${s.io.platform}`)
  const unsupported = unsupportedPlatformMessage(s.io.platform)
  if (unsupported) warn(unsupported)
  const a = s.ctx.agent
  if (a.detected) info(`You look like an AI agent: ${a.name} via ${a.via}. Values can't be shown or changed from here.`)
  else info('No AI agent detected')
  info(isInteractive(s.ctx) ? 'Interactive terminal' : 'Not an interactive terminal')
  if (s.ctx.ci) info('CI detected: wrapped scripts pass through without a store')

  s.print(p('bold', '\nStore'))
  info(`Location: ${s.store.root}`)
  const key = await s.keys.status()
  info(`Key storage: ${key.backend === 'os' ? osKeychainName(s.io.platform) : 'passphrase (master.key.enc)'}`)
  const unlocked = key.key === 'found'
  if (typeof key.key === 'object') {
    bad(key.key.problem)
    problems++
  } else if (key.key === 'found') ok('Master key found')
  else if (key.key === 'lost') {
    bad('Master key missing, but vaults exist. They cannot be decrypted.')
    problems++
  } else info(`No master key yet (created on the first \`${arca()} set\`)`)
  if (key.backend === 'passphrase') {
    const cache = key.remembered
    if (cache === 'off') info('Passphrase cache: off (ARCA_PASSPHRASE_CACHE=0), so every run asks')
    else if (typeof cache === 'number') info(`Passphrase remembered until ${new Date(cache).toLocaleString()} (kernel keyring, cleared on reboot)`)
    else if (cache) warn(`Passphrase cache unavailable, so every run asks: ${cache.problem}`)
  }

  if (!s.project) {
    s.print(p('bold', '\nProject'))
    info(`No arca.json here or in any parent folder. Run \`${arca()} init\`.`)
    return problems ? 1 : 0
  }
  const project = s.project
  s.print(p('bold', '\nProject'))
  info(`${project.config.name} (${project.config.id})`)
  info(`Config: ${project.file}`)
  for (const w of project.warnings) warn(w)
  const reg = s.store.readRegistry()[project.config.id]
  const remote = gitRemote(project.root)
  if (reg?.gitRemote && remote && reg.gitRemote !== remote) {
    warn(`The ID is also used by ${reg.roots[0]} (git remote ${reg.gitRemote}). If these are different projects: ${arca()} init --new-id`)
    problems++
  }

  s.print(p('bold', s.multiProfile ? '\nProfiles' : '\nVault'))
  if (s.multiProfile) info(`Active: ${s.profile} (${sourceLabel(s)})${s.staleActiveProfile ? `; \`arca use\` points at "${s.staleActiveProfile}", which no longer exists` : ''}`)
  const decls = project.config.vars
  let active: Map<string, ResolvedVar> | null = null
  for (const profile of s.profiles) {
    const label = s.multiProfile ? `${profile}: ` : ''
    const notStored = (names: string[]) => {
      if (names.length) warn(`${label}required secrets not stored: ${names.join(', ')}. Run \`${arca()} setup${s.profileFlag(profile)}\`.`)
    }
    if (!s.hasVault(profile)) {
      info(`${label}no secrets stored on this machine yet`)
      notStored((await variableSources(s, profile, { shell: s.io.env })).notStored)
      continue
    }
    if (!unlocked) continue
    const sources = await variableSources(s, profile, { shell: s.io.env })
    const values = sources.stored
    if (profile === s.profile) active = values
    const own = [...values.values()].filter((v) => v.profile === profile).length
    const inherited = values.size - own
    ok(`${label}${plural(own, 'secret')} stored${inherited ? `, ${inherited} inherited` : ''}`)
    const short = [...values].filter(([n, v]) => v.profile === profile && isSensitive(decls[n]) && v.value.length < MIN_NEEDLE_LENGTH)
    for (const [n] of short) warn(`${label}${n} is shorter than ${MIN_NEEDLE_LENGTH} characters, so it isn't masked in output`)
    notStored(sources.notStored)
  }

  // package.json scripts
  const pkgFile = join(packageRoot(s) ?? project.root, 'package.json')
  const scripts = existsSync(pkgFile) ? readScripts(pkgFile) : undefined
  if (scripts === null) {
    s.print(p('bold', '\nScripts'))
    bad(`${pkgFile} isn't valid JSON, so its scripts can't be checked`)
    problems++
  } else if (scripts) {
    s.print(p('bold', '\nScripts'))
    const wrapped = Object.keys(scripts).filter((k) => isWrapped(scripts[k]!))
    const unwrapped = wrapCandidates(scripts)
    if (wrapped.length) ok(`Wrapped with arca run: ${wrapped.join(', ')}`)
    else warn(`No scripts use \`arca run\` yet, so nothing gets secrets. Run \`${arca()} init\` to wrap them.`)
    if (unwrapped.length) info(`Not wrapped (no secrets): ${unwrapped.join(', ')}`)
  }

  // envFiles pitfalls
  const allEnvFiles = [...project.config.envFiles, ...Object.values(project.config.profiles).flatMap((x) => x.envFiles)]
  const modeFiles = [...new Set(allEnvFiles)].filter((f) => /^\.env\.(development|production|test)(\.local)?$/.test(f))
  for (const f of modeFiles) {
    warn(`envFiles lists ${f}. arca injects it as process env, which beats the framework's own mode files (e.g. in \`next build\`). Prefer a name frameworks don't load.`)
  }

  // leak guard
  s.print(p('bold', '\nLeak guard (.env files)'))
  const files = envFilesForGuard(s)
  const findings = scanEnvFiles(project, files, unlocked ? await s.allSecrets() : [])
  if (files.length === 0) info('No .env files')
  else if (findings.length === 0) ok(`${plural(files.length, 'file')} checked, no secrets found: ${files.map((f) => f.name).join(', ')}`)
  for (const f of findings) {
    const fn = f.tracked ? bad : warn
    fn(`${f.detail}${f.tracked ? ' (committed to git!)' : ''}`)
    s.print(`      ${p('dim', fixFor(f))}`)
    problems++
  }

  // credential-receiving URLs in .env
  const stored = active ?? new Map<string, ResolvedVar>()
  const secretPrefixes = new Set([...stored.keys()].map((n) => n.split('_')[0]))
  for (const file of files) {
    for (const e of file.entries) {
      if (!/^https?:\/\//i.test(e.value) || decls[e.key]?.sensitive === true) continue
      if (secretPrefixes.has(e.key.split('_')[0]) && !stored.has(e.key)) {
        info(`${e.key} in ${file.name} is a URL next to the secret ${e.key.split('_')[0]}_… If it receives that credential, keep it in arca so only you can change it.`)
      }
    }
  }

  if (unlocked) {
    const policy = await s.policy()
    s.print(p('bold', '\nAgent policy'))
    info(policy.agentRun === 'scripts' ? 'Agents get secrets only through package.json scripts (default)' : 'Agents never get secrets (deny)')
  }

  s.print('')
  s.print(problems ? `${p('yellow', `${plural(problems, 'issue')} found.`)}` : p('green', 'No problems found.'))
  return problems ? 1 : 0
}

/** The string-valued scripts of a package.json, or null when it isn't valid JSON. */
function readScripts(file: string): Record<string, string> | null {
  let pkg: unknown
  try {
    pkg = JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
  const scripts = (pkg as { scripts?: unknown } | null)?.scripts
  if (typeof scripts !== 'object' || scripts === null) return {}
  return Object.fromEntries(Object.entries(scripts).filter((e): e is [string, string] => typeof e[1] === 'string'))
}

function fixFor(f: Finding): string {
  if (f.rule === 'stored') return `fix: delete the line from ${f.file}, or run: ${arca()} import ${f.file} --only ${f.key} --delete`
  if (f.rule === 'declared') return `fix: ${arca()} import ${f.file} --only ${f.key} --delete   (or declare it "sensitive": false if it's config)`
  return `fix: ${arca()} import ${f.file} --only ${f.key} --delete   (or, if it's not secret, declare it "sensitive": false or add it to leakGuard.ignore)`
}

function osKeychainName(platform: NodeJS.Platform): string {
  if (platform === 'win32') return 'Windows Credential Manager'
  if (platform === 'darwin') return 'macOS Keychain'
  return 'Secret Service (GNOME Keyring / KWallet)'
}

// ── status (no arguments) ────────────────────────────────────────────────

export async function statusCommand(s: Session, version: string): Promise<number> {
  const p = s.out
  s.print(`${p('bold', 'arca')} ${version}: secrets out of your .env files, masked in all output`)
  if (!s.project) {
    s.print(`\nNo arca.json in this folder or any parent. Get started:  ${arca()} init`)
    s.print(`Commands:  ${arca()} help`)
    return 0
  }
  s.warnConfig()
  const project = s.project
  const sources = await variableSources(s, s.profile, { shell: s.io.env })
  const missing = sources.missing
  s.print(`\nProject   ${project.config.name} (${project.config.id})`)
  if (s.multiProfile) s.print(`Profile   ${s.profile}${activeWhy(s)}  ${p('dim', `(profiles: ${s.profiles.join(', ')})`)}`)
  s.print(`Secrets   ${sources.stored.size} stored${missing.length ? p('red', `, missing: ${missing.join(', ')}`) : ''}`)
  const policy = await s.policy()
  s.print(`Agents    ${policy.agentRun === 'scripts' ? 'package scripts only, output masked' : 'denied'}`)
  s.print(`You       ${s.ctx.agent.detected ? `AI agent (${s.ctx.agent.name} via ${s.ctx.agent.via})` : s.ctx.interactiveOutput ? 'interactive terminal' : 'non-interactive'}`)
  s.print(`Store     ${s.store.root}`)
  s.print(`\n${missing.length ? `Next: ${arca()} setup${s.profileFlag()}` : `Run your app as usual, e.g. ${runScript('dev')}`}    ·    ${arca()} help`)
  return 0
}

// ── policy ───────────────────────────────────────────────────────────────

export async function policyCommand(s: Session, args: string[]): Promise<number> {
  const project = s.requireProject()
  const [action = 'show', key, value] = args
  if (action === 'show') {
    const policy = await s.policy()
    s.print(`agent-run: ${policy.agentRun}`)
    s.print(s.out('dim', policy.agentRun === 'scripts' ? '  Agents get secrets only through verified package.json scripts (default).' : '  Agents never get secrets.'))
    return 0
  }
  if (action !== 'set' || key !== 'agent-run' || (value !== 'scripts' && value !== 'deny')) {
    throw new ArcaError(`arca: usage: ${arca()} policy [show]  |  ${arca()} policy set agent-run <scripts|deny>`, 2)
  }
  await humanGate(s.io, s.ctx, { kind: 'write', command: `${arca()} policy set agent-run ${value}` })
  const master = await s.keys.unlockOrCreate()
  s.store.writePolicy(master, project.config.id, { agentRun: value as AgentRunPolicy })
  s.note(`${s.err('green', '✔')} agent-run is now ${value} for ${project.config.name}`)
  return 0
}

// ── projects ─────────────────────────────────────────────────────────────

export async function projectsCommand(s: Session, args: string[]): Promise<number> {
  const [action, id] = args
  const reg = s.store.readRegistry()
  if (!action || action === 'list') {
    const ids = new Set([...Object.keys(reg), ...s.store.projectIds()])
    if (ids.size === 0) {
      s.print('No projects on this machine yet.')
      return 0
    }
    for (const pid of ids) {
      const e = reg[pid]
      s.print(`${pid}  ${e?.name ?? '(unknown)'}  ${s.out('dim', e?.roots.join(', ') ?? '')}`)
    }
    return 0
  }
  if (action !== 'rm' || !id) throw new ArcaError(`arca: usage: ${arca()} projects [list]  |  ${arca()} projects rm <id>`, 2)
  await humanGate(s.io, s.ctx, { kind: 'write', command: `${arca()} projects rm ${id}` })
  const entry = Object.hasOwn(reg, id) ? reg[id] : undefined
  if (!entry && !s.store.projectIds().includes(id)) throw new ArcaError(`arca: no project ${id} on this machine.`)
  const yes = await s.io.prompts.confirm(`Delete all secrets of ${entry?.name ?? id} on this machine? This can't be undone.`, false)
  if (!yes) throw new ArcaError('arca: cancelled.')
  s.store.removeProject(id)
  s.note(`${s.err('green', '✔')} Removed ${id}`)
  return 0
}
