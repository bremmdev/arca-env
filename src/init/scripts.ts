import { readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { tokenize } from '../context.js'
import { dim, ok, step, type Note, type Pkg, type Plan, type Step } from './step.js'

// package.json scripts: the ones that start a tool that reads env vars get `arca run --`.

export const KNOWN_TOOLS = new Set([
  'next', 'vite', 'astro', 'nuxt', 'nuxi', 'react-router', 'remix', 'svelte-kit', 'vinxi', 'tsx', 'node',
  'vitest', 'jest', 'playwright', 'prisma', 'drizzle-kit', 'wrangler', 'turbo', 'nodemon', 'ts-node', 'tsup',
  'tanstack', 'storybook', 'start-storybook', 'netlify', 'vercel', 'nest', 'expo', 'react-scripts', 'webpack',
])

/** The tool a script runs first (`next dev` → next, `npx prisma migrate` → prisma). Null for compound scripts. */
export function firstCommand(script: string): string | null {
  const t = commandTokens(script)?.[0]
  return t ? basename(t) : null
}

/** Tools with a `build` subcommand that runs a Vite build (Cloudflare's Vite plugin hooks into those). */
const VITE_BUILD_TOOLS = new Set(['vite', 'astro', 'react-router', 'remix', 'nuxt', 'nuxi', 'vinxi', 'tanstack', 'svelte-kit'])

/** `astro build`, `npx vite build --mode x`: the subcommand is `build`. */
export function isBuildScript(script: string): boolean {
  const t = commandTokens(script)
  return Boolean(t && VITE_BUILD_TOOLS.has(basename(t[0]!)) && t.slice(1).find((x) => !x.startsWith('-')) === 'build')
}

/** The script's words from the tool on, without `npx` / `pnpm exec`. Null for compound scripts. */
function commandTokens(script: string): string[] | null {
  if (/&&|\|\||[;|<>]/.test(script)) return null
  const tokens = tokenize(script)
  let i = 0
  if (tokens[i] === 'npx' || tokens[i] === 'bunx' || tokens[i] === 'dotenv') i++
  if ((tokens[i] === 'pnpm' || tokens[i] === 'yarn') && tokens[i + 1] === 'exec') i += 2
  const t = tokens[i]
  if (!t || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t === 'cross-env') return null
  return tokens.slice(i)
}

export const isWrapped = (script: string): boolean => /\barca\s+run\b/.test(script)

/** The command a wrapped script runs: `arca run -- astro build` → `astro build`. */
export function unwrapped(script: string): string {
  return script.replace(/^.*?\barca\s+run\b.*?\s--\s+/, '')
}

/** Scripts `init` offers to wrap: a known tool, not wrapped yet, and not the production `start`. */
export function wrapCandidates(scripts: Record<string, string>): string[] {
  return Object.entries(scripts)
    .filter(([k, v]) => k !== 'start' && !isWrapped(v) && KNOWN_TOOLS.has(firstCommand(v) ?? ''))
    .map(([k]) => k)
}

export const wrapScripts: Step = {
  plan(project): Plan {
    const pkg = project.pkg()
    if (!pkg) return { notes: [step('No package.json here. Wrap your commands yourself: arca run -- <command>')] }
    const scripts = pkg.scripts
    if (!scripts) return { notes: [] }
    // Builds through Cloudflare's Vite plugin copy declared secrets into dist, so they stay unwrapped.
    const cloudflare = project.cloudflare()
    const cloudflareBuild = (k: string) => cloudflare && isBuildScript(scripts[k]!)
    const already = Object.keys(scripts).filter((k) => isWrapped(scripts[k]!))

    const report = (picked: string[]): Note[] => {
      const notes: Note[] = []
      if (picked.length) {
        notes.push(ok(`Wrapped scripts: ${picked.join(', ')}`))
        for (const k of picked) notes.push(dim(`    ${k}: "${scripts[k]}"  →  "arca run -- ${scripts[k]}"`))
      } else if (already.length) notes.push(step(`Already wrapped: ${already.join(', ')}`))
      // Explain every script that stays unwrapped, so nothing looks forgotten.
      const wrapped = new Set([...already, ...picked])
      const skipped = Object.entries(scripts).filter(([k]) => !wrapped.has(k))
      if (skipped.length) {
        notes.push(step('Not wrapped:'))
        for (const [k, v] of skipped) notes.push(dim(`    ${k}: ${skipReason(k, v, scripts, wrapped, { cloudflare })}`))
      }
      return notes
    }

    const candidates = wrapCandidates(scripts)
    if (!candidates.length) return { notes: report([]) }
    return {
      notes: [],
      ask: {
        kind: 'pick',
        message: 'Wrap these package.json scripts with `arca run`, so they get secrets?',
        options: candidates.map((k) => ({ value: k, label: k, hint: cloudflareBuild(k) ? `${scripts[k]} (Cloudflare build: better left unwrapped)` : scripts[k] })),
        initial: candidates.filter((k) => !cloudflareBuild(k)),
        apply(picked) {
          if (picked.length) editScripts(project.pkgFile, (s) => {
            for (const k of picked) if (!isWrapped(s[k]!)) s[k] = `arca run -- ${s[k]}`
          })
          return report(picked)
        },
      },
    }
  },
}

/** `start` stays unwrapped for production; a local variant gets the secrets. */
export const startLocal: Step = {
  plan(project): Plan {
    const scripts = project.pkg()?.scripts
    const start = scripts?.start
    if (!start || isWrapped(start) || scripts['start:local'] || !KNOWN_TOOLS.has(firstCommand(start) ?? '')) return { notes: [] }
    return {
      notes: [],
      ask: {
        kind: 'confirm',
        message: 'Add "start:local" to run the production build locally with your secrets?',
        initial: true,
        apply(yes) {
          if (!yes) return []
          editScripts(project.pkgFile, (s) => {
            s['start:local'] = `arca run -- ${start}`
          })
          return [ok(`Added "start:local": "arca run -- ${start}"`)]
        },
      },
    }
  },
}

/** Why `init` leaves a script unwrapped, in words a user can act on. */
export function skipReason(name: string, script: string, scripts: Record<string, string>, wrapped: Set<string>, opts: { cloudflare?: boolean } = {}): string {
  if (name === 'start') {
    return 'production start, left alone on purpose (the host provides the env, and arca may not be installed there)'
  }
  if (/&&|\|\||;/.test(script)) {
    const parts = script.split(/&&|\|\||;/).map((p) => p.trim()).filter(Boolean)
    const fine = parts.every((part) => {
      const run = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/.exec(part)?.[1]
      if (run) return wrapped.has(run) || !(run in scripts) || !KNOWN_TOOLS.has(firstCommand(scripts[run]!) ?? '')
      const tool = firstCommand(part)
      return tool !== null && !KNOWN_TOOLS.has(tool)
    })
    if (fine) return 'chains other scripts and tools; the ones that need secrets are wrapped themselves'
    return 'compound command, wrap the part that needs secrets by hand'
  }
  const tool = firstCommand(script)
  if (tool === null) return 'sets env vars inline or uses cross-env, wrap by hand if it needs secrets'
  if (opts.cloudflare && isBuildScript(script)) {
    const preview = tool === 'astro' ? 'astro preview' : 'vite preview'
    return `Cloudflare build, left alone: with secrets declared in the Wrangler config, the Cloudflare Vite plugin copies them into dist as .dev.vars. Try the build with secrets through arca run -- ${preview}`
  }
  return `${tool} doesn't need secrets (wrap by hand if it does: arca run -- ${script})`
}

/** Changes package.json's scripts, keeping its indent and line endings. */
function editScripts(pkgFile: string, edit: (scripts: Record<string, string>) => void): void {
  const text = readFileSync(pkgFile, 'utf8')
  const indent = /\n(\s+)"/.exec(text)?.[1] ?? '  '
  const pkg = JSON.parse(text) as Pkg
  pkg.scripts = { ...pkg.scripts }
  edit(pkg.scripts)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  writeFileSync(pkgFile, JSON.stringify(pkg, null, indent).replace(/\n/g, eol) + eol)
}
