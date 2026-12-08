import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'
import { newConfig, newProjectId, parseProject, updateConfigFile } from '../config.js'
import { isInteractive } from '../context.js'
import { ArcaError } from '../errors.js'
import { addDevCommand } from '../hint.js'
import { agentsSection, denyRules, outdatedSection } from '../init/agents.js'
import { wranglerSecrets } from '../init/cloudflare.js'
import { EnvMigration } from '../init/env-files.js'
import { startLocal, wrapScripts } from '../init/scripts.js'
import { carryOut, defaults, ok, step, ProjectFolder, type Asker, type Note, type Pkg, type Step } from '../init/step.js'
import { unsupportedPlatformMessage } from '../messages.js'
import type { Session } from '../session.js'

const FRAMEWORKS: [string, string][] = [
  ['next', 'Next.js'],
  ['@tanstack/react-start', 'TanStack Start'],
  ['@tanstack/solid-start', 'TanStack Start'],
  ['astro', 'Astro'],
  ['nuxt', 'Nuxt'],
  ['@sveltejs/kit', 'SvelteKit'],
  ['@remix-run/dev', 'Remix'],
  ['@react-router/dev', 'React Router'],
  ['vite', 'Vite'],
]

function detectFramework(pkg: Pkg): string | null {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }
  for (const [dep, label] of FRAMEWORKS) {
    if (deps[dep]) return `${label} ${deps[dep]!.replace(/^[\^~]/, '')}`
  }
  return null
}

/** The steps after the .env files are moved, in the order init asks. */
const INTEGRATIONS: Step[] = [wrapScripts, startLocal, wranglerSecrets, agentsSection, outdatedSection, denyRules]

export interface InitOptions {
  yes?: boolean
  newId?: boolean
  import?: boolean
}

export async function initCommand(s: Session, opts: InitOptions): Promise<number> {
  const { io } = s
  const project = new ProjectFolder(io.cwd, s.ctx.agent.name)
  const pkg = project.pkg()
  // Without a terminal (agents, scripts) init uses the defaults instead of asking.
  const interactive = isInteractive(s.ctx) && !opts.yes
  const asker = interactive ? terminal(s) : defaults
  const report = (notes: Note[]) => {
    for (const n of notes) s.note(render(s, n))
  }
  const unsupported = unsupportedPlatformMessage(io.platform)
  if (unsupported) s.note(s.err('yellow', `⚠ ${unsupported}`))

  // arca.json
  let created = false
  if (existsSync(project.configFile)) {
    if (opts.newId) {
      const id = newProjectId()
      updateConfigFile(project.configFile, (raw) => {
        raw.id = id
      })
      report([ok(`New project ID ${id}. This project no longer shares secrets with the old ID.`)])
      return 0
    }
    const existing = parseProject(readFileSync(project.configFile, 'utf8'), project.configFile)
    report([step(`arca.json already exists (${existing.config.name}, ${existing.config.id}). Checking the rest of the setup.`)])
  } else {
    let name = pkg?.name?.replace(/^@[^/]+\//, '') ?? basename(project.root)
    if (interactive) {
      const answer = await io.prompts.text('Project name', { initial: name })
      if (answer === null) throw new ArcaError('arca: cancelled.')
      name = answer.trim() || name
    }
    writeFileSync(project.configFile, JSON.stringify(newConfig(name), null, 2) + '\n')
    created = true
  }
  const framework = pkg ? detectFramework(pkg) : null
  if (framework) report([step(`Detected ${framework}`)])

  // The .env files: secrets from config, `.env.<name>` files as profiles, then the values.
  const env = new EnvMigration(project)
  await carryOut(env.sort(), asker, report)
  for (const plan of env.profileFiles()) await carryOut(plan, asker, report)
  report(env.leftAlone())
  report([ok(`${created ? 'Created' : 'Updated'} arca.json${created ? ` (id ${project.config().id})` : ''}`)])
  if (opts.import !== false) report(await env.importValues(s))

  for (const integration of INTEGRATIONS) await carryOut(integration.plan(project), asker, report)

  if (pkg && !project.deps()['@bremmdev/arca-env']) s.note(`\nInstall arca in this project:  ${addDevCommand('@bremmdev/arca-env')}`)
  report(env.nextSteps())
  return 0
}

/** Asks in the terminal. Ctrl+C cancels init. */
function terminal(s: Session): Asker {
  const answered = <T>(r: T | null): T => {
    if (r === null) throw new ArcaError('arca: cancelled.')
    return r
  }
  return {
    confirm: async (message, initial) => answered(await s.io.prompts.confirm(message, initial)),
    pick: async (message, options, initial) => answered(await s.io.prompts.multiselect(message, options, initial)),
  }
}

function render(s: Session, n: Note): string {
  switch (n.kind) {
    case 'ok':
      return `${s.err('green', '✔')} ${n.text}`
    case 'step':
      return `${s.err('cyan', '◇')} ${n.text}`
    case 'warn':
      return s.err('yellow', `⚠ ${n.text}`)
    case 'human':
      return `${s.err('yellow', '✋')} ${n.text}`
    case 'dim':
      return s.err('dim', n.text)
    case 'plain':
      return n.text
  }
}
