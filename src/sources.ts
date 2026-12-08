import { existsSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { isSensitive } from './config.js'
import { findEnvFiles, isTemplateFile, loadEnvFiles, readEnvFile, type EnvFile } from './envfiles.js'
import type { ResolvedVar, Session } from './session.js'

// Variable sources: for one profile, every place a variable's value is found, in precedence
// order. `arca run`, the register loader, list, status, check, doctor, profiles and setup all
// ask this module, so they agree on what's missing.

export type Source =
  /** Stored in the vault of `profile`: the asked profile's own, or one it extends. */
  | { kind: 'vault'; profile: string; inherited: boolean; updatedAt: string; value: string }
  /** Inherited from the environment arca was started in. */
  | { kind: 'shell'; value: string }
  /**
   * In a .env file. `loaded`: one of the profile's envFiles, which arca loads itself. Otherwise
   * a file the framework loads (or should), such as .env.local.
   */
  | { kind: 'file'; file: string; loaded: boolean; value: string }

export interface Variable {
  name: string
  declared: boolean
  required: boolean
  sensitive: boolean
  description?: string
  /** Highest precedence first: vault, shell, envFiles (later ones first), other .env files. Empty: no value anywhere. */
  sources: Source[]
}

export interface VariableSources {
  profile: string
  /** Declared variables in arca.json order, then stored ones arca.json doesn't declare. */
  vars: Variable[]
  /** Required variables with no source at all. */
  missing: string[]
  /** Required secrets without a stored value, wherever else they may come from. */
  notStored: string[]
  /** The stored values the profile sees (its own and inherited), limited by `only`. */
  stored: Map<string, ResolvedVar>
  /** Merged values of the profile's envFiles: what arca loads into the env beneath the shell. */
  envFileValues: Record<string, string>
}

export interface SourcesOptions {
  /** The environment arca runs in. Empty values count as not set. */
  shell: NodeJS.ProcessEnv
  /** Count only these stored values (`arca run --only`). */
  only?: string[]
}

/** Doesn't touch the keychain when the profile and the profiles it extends store nothing. */
export async function variableSources(s: Session, profile: string, opts: SourcesOptions): Promise<VariableSources> {
  const project = s.requireProject()
  const decls = project.config.vars
  const only = opts.only ? new Set(opts.only) : null
  const resolved = await s.resolve(profile)
  const stored = new Map([...resolved].filter(([name]) => !only || only.has(name)))

  const envFiles = s.envFiles(profile)
  const envFileValues = loadEnvFiles(project.root, envFiles)
  // Files arca loads become process env, which beats the files a framework loads itself.
  // Among arca's own envFiles, later ones win. Templates hold examples, unless arca loads them.
  const loaded = envFiles.map((f) => resolve(project.root, f))
  const files = envFilesFor(s, profile)
    .filter((f) => loaded.includes(f.path) || !isTemplateFile(f.name))
    .sort((a, b) => loaded.indexOf(b.path) - loaded.indexOf(a.path))

  const names = [...new Set([...Object.keys(decls), ...stored.keys()])]
  const vars = names.map((name): Variable => {
    const d = decls[name]
    const sources: Source[] = []
    const v = stored.get(name)
    if (v) sources.push({ kind: 'vault', profile: v.profile, inherited: v.profile !== profile, updatedAt: v.updatedAt, value: v.value })
    const fromShell = opts.shell[name]
    if (fromShell !== undefined && fromShell !== '') sources.push({ kind: 'shell', value: fromShell })
    for (const f of files) {
      const entry = f.entries.findLast((e) => e.key === name)
      if (entry && entry.value !== '') sources.push({ kind: 'file', file: relative(project.root, f.path) || f.name, loaded: loaded.includes(f.path), value: entry.value })
    }
    return { name, declared: Boolean(d), required: Boolean(d?.required), sensitive: isSensitive(d), description: d?.description, sources }
  })

  return {
    profile,
    vars,
    missing: vars.filter((v) => v.required && v.sources.length === 0).map((v) => v.name),
    notStored: vars.filter((v) => v.required && v.sensitive && !v.sources.some((x) => x.kind === 'vault')).map((v) => v.name),
    stored,
    envFileValues,
  }
}

// ── which .env files count ───────────────────────────────────────────────

/** Nearest directory with a package.json, from the working folder up to the project root. */
export function packageRoot(s: Session): string | null {
  const project = s.project
  let dir = resolve(s.io.cwd)
  for (;;) {
    if (existsSync(join(dir, 'package.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir || (project && dir === project.root)) return null
    dir = parent
  }
}

/** Every .env* file the leak guard reads: project root, nearest package root, and every profile's envFiles. */
export function envFilesForGuard(s: Session): EnvFile[] {
  const project = s.requireProject()
  const dirs = [project.root]
  const pkg = packageRoot(s)
  if (pkg && pkg !== project.root) dirs.push(pkg)
  const files = findEnvFiles(dirs)
  const listed = new Set([...project.config.envFiles, ...Object.values(project.config.profiles).flatMap((p) => p.envFiles)])
  for (const f of listed) {
    const path = resolve(project.root, f)
    if (files.some((x) => x.path === path)) continue
    const file = readEnvFile(path, f)
    if (file) files.push(file)
  }
  return files
}

/** The .env* files that can provide values for `profile`: all of them, minus other profiles' own envFiles. */
export function envFilesFor(s: Session, profile: string): EnvFile[] {
  const project = s.requireProject()
  const mine = new Set(s.envFiles(profile).map((f) => resolve(project.root, f)))
  const others = new Set(
    Object.values(project.config.profiles)
      .flatMap((p) => p.envFiles)
      .map((f) => resolve(project.root, f))
      .filter((f) => !mine.has(f)),
  )
  return envFilesForGuard(s).filter((f) => !others.has(f.path))
}
