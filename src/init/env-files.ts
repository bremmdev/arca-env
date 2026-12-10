import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { declareVars, invalidProfileName, isSensitive, normalizeProfile, updateConfigFile, type VarDecl } from '../config.js'
import { DEV_FILES, isTemplateFile, readEnvFile, type EnvFile } from '../envfiles.js'
import { ArcaError } from '../errors.js'
import { arca } from '../hint.js'
import { isPublicName, secretReason } from '../leakguard.js'
import { humanGate } from '../policy.js'
import { Session } from '../session.js'
import { plural } from '../util.js'
import { storeValue } from '../commands/values.js'
import { human, ok, plain, step, warn, type Note, type Plan, type ProjectFolder } from './step.js'

// Moving a project's .env files into arca, in order: sort the dev files' variables into
// secrets and config, offer each `.env.<name>` file as a profile, then import the secret values.
// Each step builds on what the one before it chose, so they share this object.

/** Files Next.js and Vite load by themselves, depending on the mode. Not profiles. */
const MODE_FILE = /^\.env\.(development|production|test)(\.local)?$/

export interface ProfilePlan {
  name: string
  file: EnvFile
  extends?: string
  /** Every secret in the file. */
  secrets: Map<string, string>
  /** The secrets to store in the profile (with `extends`, only the ones that differ). */
  store: Map<string, string>
  config: string[]
}

export class EnvMigration {
  /** The dev files (`.env`, `.env.local`, …) with values. */
  readonly files: EnvFile[]
  /** Their values merged, later files winning. */
  readonly values = new Map<string, string>()
  /** The secrets picked from the dev files. */
  secrets: string[] = []
  /** The profiles created from `.env.<name>` files. */
  readonly profiles: ProfilePlan[] = []
  imported = 0
  private readonly others: string[]

  constructor(private readonly project: ProjectFolder) {
    this.files = DEV_FILES.map((f) => readEnvFile(join(project.root, f), f)).filter((f) => f !== null)
    for (const f of this.files) for (const e of f.entries) this.values.set(e.key, e.value)
    this.others = safeReaddir(project.root).filter((n) => /^\.env\./.test(n) && !DEV_FILES.includes(n) && !isTemplateFile(n))
  }

  /** Which of the dev files' variables are secrets. Secrets get `required`, the rest `sensitive: false`. */
  sort(): Plan {
    if (this.values.size === 0) {
      return { notes: [step(`No .env files with values found. Secrets go in arca (\`${arca()} set NAME\`), non-sensitive config can stay in .env.`)] }
    }
    const config = this.project.config()
    const keys = [...this.values.keys()]
    const reason = (k: string) => secretReason(k, this.values.get(k)!)
    return {
      notes: [step(`Found ${this.files.map((f) => `${f.name} (${plural(f.entries.length, 'var')})`).join(', ')}`)],
      ask: {
        kind: 'pick',
        message: 'Which of these are secrets? Secrets move to arca, the rest stays in .env as config.',
        options: keys.map((k) => ({ value: k, label: k, hint: isPublicName(k) ? 'public' : reason(k) ?? undefined })),
        initial: keys.filter((k) => (config.vars[k] ? isSensitive(config.vars[k]) : Boolean(reason(k)))),
        apply: (picked) => {
          this.secrets = picked
          const stays = keys.filter((k) => !picked.includes(k))
          const decls: Record<string, VarDecl> = {}
          for (const k of picked) decls[k] = { required: true }
          for (const k of stays) decls[k] = { sensitive: false }
          declareVars(this.project.configFile, decls)
          return [plain(`    → arca    ${picked.join(', ') || '(none)'}`), plain(`    stays     ${stays.join(', ') || '(none)'}`)]
        },
      },
    }
  }

  /**
   * `.env.staging` → profile `staging`, one question per file. Secrets go into the
   * profile's vault and config lines stay in the file, which the profile lists in `envFiles`.
   * When the file shares most secrets with the default set (or leaves some out), the profile
   * extends the default and stores only what differs.
   */
  profileFiles(): Plan[] {
    const config = this.project.config()
    const defaults = this.secrets
    const seen = new Set<string>()
    const plans: Plan[] = []
    for (const fileName of this.others) {
      const m = /^\.env\.([A-Za-z0-9_-]+)$/.exec(fileName)
      if (!m || MODE_FILE.test(fileName)) continue
      const name = normalizeProfile(m[1]!)
      if (invalidProfileName(name) || name in config.profiles || seen.has(name)) continue
      const file = readEnvFile(join(this.project.root, fileName), fileName)
      if (!file || file.entries.length === 0) continue
      seen.add(name)

      const secrets = new Map<string, string>()
      const configKeys: string[] = []
      for (const e of file.entries) {
        if (e.value === '') continue
        const d = config.vars[e.key]
        const secret = d ? isSensitive(d) : defaults.includes(e.key) || Boolean(secretReason(e.key, e.value))
        if (secret) secrets.set(e.key, e.value)
        else configKeys.push(e.key)
      }
      const same = [...secrets].filter(([k, v]) => defaults.includes(k) && this.values.get(k) === v).length
      const leavesOut = defaults.some((k) => !secrets.has(k))
      const extend = defaults.length > 0 && (leavesOut || same * 2 >= secrets.size)
      const store = new Map([...secrets].filter(([k, v]) => !extend || !defaults.includes(k) || this.values.get(k) !== v))
      const profile: ProfilePlan = { name, file, extends: extend ? config.defaultProfile : undefined, secrets, store, config: configKeys }
      const how = extend ? `extends ${config.defaultProfile}, ${plural(store.size, 'secret')} of its own` : plural(secrets.size, 'secret')
      const stays = configKeys.length ? `, ${plural(configKeys.length, 'config line')} ${configKeys.length === 1 ? 'stays' : 'stay'} in the file` : ''
      plans.push({
        notes: [],
        ask: { kind: 'confirm', message: `Create profile ${name} from ${fileName} (${how}${stays})?`, initial: true, apply: (yes) => (yes ? this.addProfile(profile) : []) },
      })
    }
    return plans
  }

  private addProfile(p: ProfilePlan): Note[] {
    const { configFile } = this.project
    const defaultProfile = this.project.config().defaultProfile
    updateConfigFile(configFile, (raw) => {
      const existing = raw.profiles && typeof raw.profiles === 'object' && Object.keys(raw.profiles).length > 0
      const profiles = (existing ? raw.profiles : { [defaultProfile]: {} }) as Record<string, unknown>
      const decl: Record<string, unknown> = {}
      if (p.extends) decl.extends = p.extends
      if (p.config.length) decl.envFiles = [p.file.name]
      profiles[p.name] = decl
      raw.profiles = profiles
    })
    const decls: Record<string, VarDecl> = {}
    for (const k of p.secrets.keys()) decls[k] = {}
    for (const k of p.config) decls[k] ??= { sensitive: false }
    declareVars(configFile, decls)
    this.profiles.push(p)
    const own = p.store.size ? `${p.store.size} → arca` : 'no secrets of its own'
    return [ok(`Profile ${p.name}${p.extends ? ` (extends ${p.extends})` : ''}: ${own}${p.config.length ? `, config stays in ${p.file.name}` : ''}`)]
  }

  /** The `.env.*` files that aren't profiles now. */
  leftAlone(): Note[] {
    const mode = this.others.filter((n) => MODE_FILE.test(n))
    const rest = this.others.filter((n) => !mode.includes(n) && !this.profiles.some((p) => p.file.name === n))
    return [
      ...(mode.length ? [step(`Left alone: ${mode.join(', ')} (framework mode files, your framework loads them itself)`)] : []),
      ...(rest.length ? [step(`Left alone: ${rest.join(', ')}`)] : []),
    ]
  }

  /** Stores the secret values. Humans only: an agent is told the commands to hand over. */
  async importValues(s: Session): Promise<Note[]> {
    const { io } = s
    const profiles = this.profiles.filter((p) => p.store.size > 0)
    if (!this.secrets.length && !profiles.length) return []
    // With the new arca.json. The dev files' secrets belong to the default profile, whatever
    // ARCA_PROFILE or `arca use` says.
    const session = new Session(io, { projectDir: this.project.root, profile: this.project.config().defaultProfile, keys: s.keys })
    try {
      await humanGate(io, session.ctx, { kind: 'write', command: `${arca()} import` })
    } catch (e) {
      if (!(e instanceof ArcaError)) throw e
      return [human(`Moving secret values into arca needs a human. Ask the user to run:  ${arca()} import`), ...this.importCommands(profiles)]
    }
    try {
      await this.store(session, profiles)
    } catch (e) {
      // A wrong passphrase or a keychain that won't open: the rest of the setup still runs.
      if (!(e instanceof ArcaError)) throw e
      this.imported = 0
      const reason = e.message.replace(/^arca: /, '').trimEnd()
      return [warn(`Couldn't import the secret values: ${reason}`), plain(`  Fix that, then run:  ${arca()} import`), ...this.importCommands(profiles)]
    }
    const notes: Note[] = []
    if (s.keys.created) notes.push(ok(`Master key created in ${s.keys.backend === 'os' ? keychainLabel(io.platform) : 'a passphrase-protected file'}`))
    const per = profiles.length ? ` (${[`${session.defaultProfile}: ${this.secrets.length}`, ...profiles.map((p) => `${p.name}: ${p.store.size}`)].join(', ')})` : ''
    notes.push(ok(`Imported ${plural(this.imported, 'secret')} into arca${per}`), ok('Your .env files were not changed'))
    return notes
  }

  /** The commands that import the profiles' values by hand. */
  private importCommands(profiles: ProfilePlan[]): Note[] {
    return [...profiles.map((p) => plain(`   and:  ${arca()} import ${p.file.name} --profile ${p.name}`)), plain('   (the .env files stay untouched)')]
  }

  private async store(session: Session, profiles: ProfilePlan[]): Promise<void> {
    const values = this.secrets.filter((k) => this.values.get(k) !== '')
    if (this.secrets.length) {
      await session.updateVault((vault) => {
        for (const k of values) {
          const source = [...this.files].reverse().find((f) => f.entries.some((e) => e.key === k))?.name ?? '.env'
          storeValue(vault, k, this.values.get(k)!, `import:${source}`)
        }
      })
      this.imported += values.length
    }
    for (const p of profiles) {
      const ps = new Session(session.io, { projectDir: this.project.root, profile: p.name, keys: session.keys })
      await ps.updateVault((vault) => {
        for (const [k, v] of p.store) storeValue(vault, k, v, `import:${p.file.name}`)
      })
      this.imported += p.store.size
    }
  }

  /** The plaintext copies left behind, and how to remove them. */
  nextSteps(): Note[] {
    const notes: Note[] = []
    if (this.imported) {
      const withSecrets = this.profiles.filter((p) => p.secrets.size > 0)
      const files = [...(this.secrets.length ? this.files.map((f) => f.name) : []), ...withSecrets.map((p) => p.file.name)]
      notes.push(plain(''), warn(`The ${plural(this.imported, 'secret')} still have plaintext copies in ${files.join(', ')}.`), plain('  Remove just those entries (config lines stay):'))
      if (this.secrets.length) notes.push(plain(`    ${arca()} import --delete`))
      for (const p of withSecrets) notes.push(plain(`    ${arca()} import ${p.file.name} --profile ${p.name} --delete`))
    } else if (!this.secrets.length) {
      notes.push(plain(`\nNext: ${arca()} set DATABASE_URL   or   ${arca()} setup`))
    }
    if (this.profiles.length) notes.push(plain(`\nSwitch profiles with  ${arca()} use ${this.profiles[0]!.name}  (and back with  ${arca()} use --reset)`))
    return notes
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function keychainLabel(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'Windows Credential Manager' : platform === 'darwin' ? 'the macOS Keychain' : 'the Secret Service keyring'
}
