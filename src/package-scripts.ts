import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import type { ParseArgsConfig } from 'node:util'
import type { IO } from './io.js'

// Package scripts: what a package.json script runs, whether it goes through `arca run`, and
// whether this run was started by one. Wrapping and verification read scripts with the same
// parser, so `doctor` and `init` never call a script wrapped that verification can't see.

export type Invocation =
  | { kind: 'script'; name: string; verified: boolean; reason?: string }
  | { kind: 'adhoc' }

/**
 * The options `arca run` accepts, global ones that take a value included. The CLI parses them;
 * the CLI and script verification both split arca's options from the command with them.
 */
export const RUN_OPTIONS = {
  only: { type: 'string' },
  passthrough: { type: 'boolean' },
  'no-override': { type: 'boolean' },
  profile: { type: 'string', short: 'p' },
  'project-dir': { type: 'string' },
} satisfies ParseArgsConfig['options']

const RUN_OPTIONS_WITH_VALUE = new Set(
  Object.entries(RUN_OPTIONS as Record<string, { type: string; short?: string }>)
    .filter(([, o]) => o.type === 'string')
    .flatMap(([name, o]) => (o.short ? [`--${name}`, `-${o.short}`] : [`--${name}`])),
)

/** `arca run [opts] [--] <cmd…>`: arca's options end at `--` or at the first non-option. */
export function splitRunArgs(args: string[]): { options: string[]; command: string[] } {
  const options: string[] = []
  let i = 0
  for (; i < args.length; i++) {
    const a = args[i]!
    if (a === '--') return { options, command: args.slice(i + 1) }
    if (!a.startsWith('-')) break
    options.push(a)
    if (RUN_OPTIONS_WITH_VALUE.has(a) && i + 1 < args.length) options.push(args[++i]!)
  }
  return { options, command: args.slice(i) }
}

/** The commands after `arca run [opts] --` in a script, one per `arca run` occurrence. */
export function arcaRunCommands(script: string): string[][] {
  const out: string[][] = []
  for (const segment of splitShell(script)) {
    const tokens = tokenize(segment)
    for (let i = 0; i < tokens.length - 1; i++) {
      const isArca = /(^|[\\/])arca(\.cmd|\.js|\.mjs)?$/.test(tokens[i]!) && tokens[i + 1] === 'run'
      if (isArca) out.push(splitRunArgs(tokens.slice(i + 2)).command)
    }
  }
  return out
}

/** The script starts `arca run`, though without a command after it, it can't pass verification. */
export function isWrapped(script: string): boolean {
  return arcaRunCommands(script).length > 0
}

/** The script, run through `arca run`. */
export function wrap(script: string): string {
  return `arca run -- ${script}`
}

// ── what a script runs ─────────────────────────────────────────────────────

/** Tools that read env vars, so `init` offers to wrap the scripts that start them. */
const KNOWN_TOOLS = new Set([
  'next', 'vite', 'astro', 'nuxt', 'nuxi', 'react-router', 'remix', 'svelte-kit', 'vinxi', 'tsx', 'node',
  'vitest', 'jest', 'playwright', 'prisma', 'drizzle-kit', 'wrangler', 'turbo', 'nodemon', 'ts-node', 'tsup',
  'tanstack', 'storybook', 'start-storybook', 'netlify', 'vercel', 'nest', 'expo', 'react-scripts', 'webpack',
])

/** Tools with a `build` subcommand that runs a Vite build (Cloudflare's Vite plugin hooks into those). */
const VITE_BUILD_TOOLS = new Set(['vite', 'astro', 'react-router', 'remix', 'nuxt', 'nuxi', 'vinxi', 'tanstack', 'svelte-kit'])

/**
 * The script's words from the tool on, without `npx` / `pnpm exec`. For a wrapped script, the
 * command `arca run` starts. Null for other compound scripts and inline env vars.
 */
function commandOf(script: string): string[] | null {
  const wrapped = arcaRunCommands(script)[0]
  if (wrapped) return skipLauncher(wrapped)
  if (/&&|\|\||[;|<>]/.test(script)) return null
  return skipLauncher(tokenize(script))
}

/** The words from the tool on: drops `npx`, `bunx`, `dotenv`, `pnpm exec`. Null for inline env vars and cross-env. */
function skipLauncher(tokens: string[]): string[] | null {
  let i = 0
  if (tokens[i] === 'npx' || tokens[i] === 'bunx' || tokens[i] === 'dotenv') i++
  if ((tokens[i] === 'pnpm' || tokens[i] === 'yarn') && tokens[i + 1] === 'exec') i += 2
  const t = tokens[i]
  if (!t || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t === 'cross-env') return null
  return tokens.slice(i)
}

/** The tool a script runs first (`next dev` → next, `npx prisma migrate` → prisma). Null for compound scripts. */
export function firstCommand(script: string): string | null {
  const t = commandOf(script)?.[0]
  return t ? basename(t) : null
}

/** `astro build`, `npx vite build --mode x`, `arca run -- astro build`: the subcommand is `build`. */
export function isBuildScript(script: string): boolean {
  const t = commandOf(script)
  return Boolean(t && VITE_BUILD_TOOLS.has(basename(t[0]!)) && t.slice(1).find((x) => !x.startsWith('-')) === 'build')
}

/** The script starts a tool that reads env vars. */
export function startsKnownTool(script: string): boolean {
  return KNOWN_TOOLS.has(firstCommand(script) ?? '')
}

/** Scripts `init` offers to wrap: a known tool, not wrapped yet, and not the production `start`. */
export function wrapCandidates(scripts: Record<string, string>): string[] {
  return Object.entries(scripts)
    .filter(([k, v]) => k !== 'start' && !isWrapped(v) && startsKnownTool(v))
    .map(([k]) => k)
}

// ── verification ───────────────────────────────────────────────────────────

/**
 * Checks that this `arca run` was started by a package.json script: the package manager's
 * lifecycle vars must match the script in package.json, the script must contain `arca run`,
 * and the command arca was asked to run must be the one written in the script (extra
 * arguments appended by `npm run x -- …` are allowed).
 */
export function verifyScript(io: IO, command: string[]): Invocation {
  const name = io.env.npm_lifecycle_event
  if (!name) return { kind: 'adhoc' }
  const pkgPath = findPackageJson(io)
  if (!pkgPath) return { kind: 'script', name, verified: false, reason: 'no package.json found' }
  let scripts: Record<string, unknown> = {}
  try {
    scripts = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> }).scripts ?? {}
  } catch {
    return { kind: 'script', name, verified: false, reason: 'package.json is not valid JSON' }
  }
  // `npx …` / `npm exec …` set npm_lifecycle_event=npx with the ad-hoc command as the "script".
  // `yarn <bin>` (yarn 1) sets npm_lifecycle_event to the binary's name, with no script.
  if (!Object.hasOwn(scripts, name) || typeof scripts[name] !== 'string') return { kind: 'adhoc' }
  // Yarn 2+ sets npm_lifecycle_event but not npm_lifecycle_script, so the script text comes
  // from package.json. That's no weaker: both vars are plain env vars anyone can set, and what
  // actually binds the run to the script is the command check below.
  const script = io.env.npm_lifecycle_script ?? scripts[name]
  if (scripts[name] !== script) {
    return { kind: 'script', name, verified: false, reason: `the "${name}" script in package.json doesn't match what the package manager ran` }
  }
  const declared = arcaRunCommands(script)
  if (declared.length === 0) return { kind: 'script', name, verified: false, reason: `the "${name}" script doesn't use \`arca run\`` }
  const ok = declared.some((cmd) => cmd.length > 0 && cmd.length <= command.length && cmd.every((t, i) => t === command[i]))
  if (!ok) return { kind: 'script', name, verified: false, reason: `the command doesn't match the "${name}" script` }
  return { kind: 'script', name, verified: true }
}

function findPackageJson(io: IO): string | null {
  // npm, pnpm and yarn berry set npm_package_json. Otherwise walk up from cwd.
  const fromEnv = io.env.npm_package_json
  if (fromEnv && existsSync(fromEnv)) return fromEnv
  let dir = resolve(io.cwd)
  for (;;) {
    const p = join(dir, 'package.json')
    if (existsSync(p)) return p
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

// ── shell words ────────────────────────────────────────────────────────────

/** Splits a script on && || ; | (outside quotes). */
function splitShell(script: string): string[] {
  const parts: string[] = []
  let cur = ''
  let quote: string | null = null
  for (let i = 0; i < script.length; i++) {
    const c = script[i]!
    if (quote) {
      if (c === quote) quote = null
      cur += c
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      cur += c
      continue
    }
    if (c === ';' || c === '|' || c === '&') {
      parts.push(cur)
      cur = ''
      if (script[i + 1] === c) i++
      continue
    }
    cur += c
  }
  parts.push(cur)
  return parts
}

function tokenize(s: string): string[] {
  const tokens: string[] = []
  let cur = ''
  let has = false
  let quote: string | null = null
  for (const c of s) {
    if (quote) {
      if (c === quote) quote = null
      else cur += c
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      has = true
      continue
    }
    if (/\s/.test(c)) {
      if (has || cur) tokens.push(cur)
      cur = ''
      has = false
      continue
    }
    cur += c
  }
  if (has || cur) tokens.push(cur)
  return tokens
}
