import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CONFIG_FILE, parseProject, type ArcaConfig } from '../config.js'
import { usesCloudflareVitePlugin } from '../wrangler.js'

// `arca init` runs steps in order. A step plans from the project as it is on disk, which
// includes what the steps before it wrote. A plan says what it found and, when there's a choice,
// asks one question; the answer goes to `apply`, which writes the change. The init command
// only orders the steps, asks, and reports, so a new integration is a new step.

export interface Pkg {
  name?: string
  scripts?: Record<string, string>
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
}

/** The folder `init` sets up. Every read is fresh. */
export class ProjectFolder {
  readonly configFile: string
  readonly pkgFile: string

  constructor(
    readonly root: string,
    /** The agent running init (`detectAgent`'s name), if any. */
    readonly agent?: string,
  ) {
    this.configFile = join(root, CONFIG_FILE)
    this.pkgFile = join(root, 'package.json')
  }

  pkg(): Pkg | null {
    return existsSync(this.pkgFile) ? (JSON.parse(readFileSync(this.pkgFile, 'utf8')) as Pkg) : null
  }

  deps(): Record<string, string> {
    const pkg = this.pkg()
    return { ...pkg?.dependencies, ...pkg?.devDependencies }
  }

  config(): ArcaConfig {
    return parseProject(readFileSync(this.configFile, 'utf8'), this.configFile).config
  }

  /** Builds through Cloudflare's Vite plugin copy declared secrets into dist. */
  cloudflare(): boolean {
    return usesCloudflareVitePlugin(this.deps())
  }
}

export type Note = { kind: 'ok' | 'step' | 'warn' | 'human' | 'dim' | 'plain'; text: string }

export const ok = (text: string): Note => ({ kind: 'ok', text })
/** Something init found, or left alone. */
export const step = (text: string): Note => ({ kind: 'step', text })
/** Something the user should fix or know. Shown with a ⚠. */
export const warn = (text: string): Note => ({ kind: 'warn', text })
/** Something only a human can do, such as moving values into arca. */
export const human = (text: string): Note => ({ kind: 'human', text })
export const dim = (text: string): Note => ({ kind: 'dim', text })
export const plain = (text: string): Note => ({ kind: 'plain', text })

export interface Option {
  value: string
  label: string
  hint?: string
}

export type Ask =
  | { kind: 'confirm'; message: string; initial: boolean; apply(yes: boolean): Note[] }
  | { kind: 'pick'; message: string; options: Option[]; initial: string[]; apply(picked: string[]): Note[] }

export interface Plan {
  /** Reported before the question, or alone when there's nothing to ask. */
  notes: Note[]
  /** Asked in a terminal. Without one (agents, scripts, `--yes`) the initial answer is taken. */
  ask?: Ask
}

export interface Step {
  plan(project: ProjectFolder): Plan
}

export interface Asker {
  confirm(message: string, initial: boolean): Promise<boolean>
  pick(message: string, options: Option[], initial: string[]): Promise<string[]>
}

/** Takes every initial answer: what init does for agents, scripts and `--yes`. */
export const defaults: Asker = {
  confirm: async (_, initial) => initial,
  pick: async (_, __, initial) => initial,
}

/** Reports the plan's notes, asks its question, applies the answer, and reports that. */
export async function carryOut(plan: Plan, asker: Asker, report: (notes: Note[]) => void): Promise<void> {
  report(plan.notes)
  const a = plan.ask
  if (!a) return
  report(a.kind === 'confirm' ? a.apply(await asker.confirm(a.message, a.initial)) : a.apply(await asker.pick(a.message, a.options, a.initial)))
}
