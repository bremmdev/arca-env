import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { newConfig } from '../src/config.js'
import { agentsSection, denyRules, outdatedSection } from '../src/init/agents.js'
import { wranglerSecrets } from '../src/init/cloudflare.js'
import { EnvMigration } from '../src/init/env-files.js'
import { startLocal, wrapScripts } from '../src/init/scripts.js'
import { carryOut, defaults, ProjectFolder, type Asker, type Step } from '../src/init/step.js'
import { tempDir, writeJson } from './helpers.js'

// Each init step on its own: what it plans from the files, and what its answer writes.
// Without a terminal, init takes every initial answer, so the initial answers are what
// agents and `--yes` get.

const STRIPE = 'sk_live_steps_4f2a9c1e8b7d'

function folder(files: Record<string, unknown>, agent?: string): ProjectFolder {
  const root = tempDir('arca-steps-')
  writeFileSync(join(root, 'arca.json'), JSON.stringify(newConfig('app'), null, 2) + '\n')
  for (const [name, content] of Object.entries(files)) {
    if (typeof content === 'string') writeFileSync(join(root, name), content)
    else writeJson(join(root, name), content)
  }
  return new ProjectFolder(root, agent)
}

/** Runs a step and returns what it reported. */
async function run(step: Step, project: ProjectFolder, asker: Asker = defaults): Promise<string[]> {
  const notes: string[] = []
  await carryOut(step.plan(project), asker, (n) => notes.push(...n.map((x) => x.text)))
  return notes
}

const scripts = (p: ProjectFolder) => p.pkg()!.scripts!
const declined: Asker = { confirm: async () => false, pick: async () => [] }

describe('wrapping package.json scripts', () => {
  it('offers the scripts that start a known tool, and explains the rest', async () => {
    const p = folder({ 'package.json': { scripts: { dev: 'next dev', lint: 'eslint .', start: 'next start' } } })
    const plan = wrapScripts.plan(p)
    expect(plan.ask).toMatchObject({ kind: 'pick', initial: ['dev'] })
    const notes = await run(wrapScripts, p)
    expect(scripts(p)).toEqual({ dev: 'arca run -- next dev', lint: 'eslint .', start: 'next start' })
    expect(notes).toContain('Wrapped scripts: dev')
    expect(notes.join('\n')).toContain("lint: eslint doesn't need secrets")
    expect(notes.join('\n')).toContain('start: production start, left alone on purpose')
  })

  it("doesn't preselect a Cloudflare build", () => {
    const p = folder({ 'package.json': { dependencies: { '@astrojs/cloudflare': '14.0.0' }, scripts: { dev: 'astro dev', build: 'astro build' } } })
    const ask = wrapScripts.plan(p).ask!
    expect(ask.kind === 'pick' && ask.options.map((o) => o.value)).toEqual(['dev', 'build'])
    expect(ask.initial).toEqual(['dev'])
  })

  it('keeps the indent and line endings of package.json', async () => {
    const p = folder({ 'package.json': '{\r\n    "scripts": {\r\n        "dev": "vite"\r\n    }\r\n}\r\n' })
    await run(wrapScripts, p)
    expect(readFileSync(p.pkgFile, 'utf8')).toBe('{\r\n    "scripts": {\r\n        "dev": "arca run -- vite"\r\n    }\r\n}\r\n')
  })

  it('start:local is offered for a production start, once', async () => {
    const p = folder({ 'package.json': { scripts: { start: 'next start' } } })
    expect(await run(startLocal, p, declined)).toEqual([])
    expect(scripts(p)['start:local']).toBeUndefined()
    await run(startLocal, p)
    expect(scripts(p)['start:local']).toBe('arca run -- next start')
    expect(startLocal.plan(p).ask).toBeUndefined()
    expect(startLocal.plan(folder({ 'package.json': { scripts: { start: 'node server.js && echo' } } })).ask).toBeUndefined()
  })
})

describe('Wrangler secrets', () => {
  const secrets = { vars: { STRIPE_SECRET_KEY: { required: true }, PORT: { sensitive: false } } }
  function cloudflareProject(files: Record<string, unknown>): ProjectFolder {
    const p = folder({ 'package.json': { dependencies: { '@cloudflare/vite-plugin': '1.0.0' }, scripts: { build: 'arca run -- vite build' } }, ...files })
    writeJson(p.configFile, { ...p.config(), ...secrets })
    return p
  }

  it('declares the secrets, and warns about a wrapped build once they are', async () => {
    const p = cloudflareProject({ 'wrangler.jsonc': '{ "name": "w" }\n' })
    expect(wranglerSecrets.plan(p).ask).toMatchObject({ kind: 'pick', initial: ['STRIPE_SECRET_KEY'] })
    const notes = await run(wranglerSecrets, p)
    expect(readFileSync(join(p.root, 'wrangler.jsonc'), 'utf8')).toContain('"secrets": { "required": ["STRIPE_SECRET_KEY"] }')
    expect(notes[1]).toContain('build is wrapped with arca run')
    expect(wranglerSecrets.plan(p).notes[0]!.text).toContain('wrangler.jsonc declares the secrets')
  })

  it('declining declares nothing, and says nothing about builds', async () => {
    const p = cloudflareProject({ 'wrangler.jsonc': '{ "name": "w" }\n', '.dev.vars': 'X=1\n' })
    const notes = await run(wranglerSecrets, p, declined)
    expect(readFileSync(join(p.root, 'wrangler.jsonc'), 'utf8')).toBe('{ "name": "w" }\n')
    expect(notes).toEqual([expect.stringContaining('.dev.vars exists')])
  })

  it('leaves projects without Wrangler or Cloudflare alone', () => {
    const p = folder({ 'package.json': { scripts: { dev: 'vite' } } })
    writeJson(p.configFile, { ...p.config(), ...secrets })
    expect(wranglerSecrets.plan(p)).toEqual({ notes: [] })
  })
})

describe('agent docs and deny rules', () => {
  it('creates AGENTS.md, or adds the section where it is missing', async () => {
    const p = folder({})
    await run(agentsSection, p)
    expect(readFileSync(join(p.root, 'AGENTS.md'), 'utf8')).toContain('## Secrets (arca)')
    expect(agentsSection.plan(p).ask).toBeUndefined()

    const q = folder({ 'CLAUDE.md': '# Notes' })
    expect(agentsSection.plan(q).ask?.kind === 'confirm' && agentsSection.plan(q).ask!.message).toBe('Add a "Secrets (arca)" section to CLAUDE.md?')
    await run(agentsSection, q)
    expect(readFileSync(join(q.root, 'CLAUDE.md'), 'utf8')).toMatch(/^# Notes\n\n## Secrets \(arca\)/)
  })

  it('updates an outdated section only', async () => {
    const p = folder({ 'AGENTS.md': '## Secrets (arca)\n\nOld text.\n\n## Other\n\nKept.\n' })
    expect(await run(outdatedSection, p)).toEqual(['Updated the "Secrets (arca)" section in AGENTS.md'])
    expect(readFileSync(join(p.root, 'AGENTS.md'), 'utf8')).toMatch(/If arca blocks you, ask the user\.\n\n## Other\n\nKept\.\n$/)
    expect(outdatedSection.plan(p).ask).toBeUndefined()
  })

  it('deny rules go to the tools the project uses, or the agent running init', async () => {
    expect(denyRules.plan(folder({})).ask).toBeUndefined()
    const p = folder({}, 'codex')
    expect(denyRules.plan(p).ask).toMatchObject({ kind: 'confirm', initial: true })
    expect(await run(denyRules, p)).toEqual([expect.stringContaining('Wrote .codex/rules/arca.rules')])
    expect(denyRules.plan(p).notes.map((n) => n.text)).toEqual(['Codex deny rules for arca are in .codex/rules/arca.rules'])
  })
})

describe('moving the .env files', () => {
  const env = {
    'package.json': { name: 'app' },
    '.env.local': `STRIPE_SECRET_KEY=${STRIPE}\nAPP_TITLE=Hello\n`,
    '.env.acceptatie': 'STRIPE_SECRET_KEY=sk_live_acc_9d8c7b6a5f4e\nAPP_TITLE=Acc\n',
    '.env.staging': `STRIPE_SECRET_KEY=${STRIPE}\n`,
    '.env.production': 'APP_TITLE=Prod\n',
  }

  it('suggests the secrets, and declares the rest as config', async () => {
    const p = folder(env)
    const m = new EnvMigration(p)
    const sort = m.sort()
    expect(sort.ask).toMatchObject({ kind: 'pick', initial: ['STRIPE_SECRET_KEY'] })
    await carryOut(sort, defaults, () => {})
    expect(m.secrets).toEqual(['STRIPE_SECRET_KEY'])
    expect(p.config().vars).toEqual({ STRIPE_SECRET_KEY: { required: true }, APP_TITLE: { sensitive: false } })
  })

  it('offers each .env.<name> file as a profile, extending the default when it shares secrets', async () => {
    const p = folder(env)
    const m = new EnvMigration(p)
    await carryOut(m.sort(), defaults, () => {})
    const [acceptatie, staging, ...rest] = m.profileFiles()
    expect(rest).toEqual([])
    expect(acceptatie!.ask!.message).toBe('Create profile acceptatie from .env.acceptatie (1 secret, 1 config line stays in the file)?')
    expect(staging!.ask!.message).toBe('Create profile staging from .env.staging (extends default, 0 secrets of its own)?')
    await carryOut(acceptatie!, defaults, () => {})
    await carryOut(staging!, declined, () => {})
    expect(p.config().profiles).toMatchObject({ default: {}, acceptatie: { envFiles: ['.env.acceptatie'] } })
    expect(p.config().profiles.staging).toBeUndefined()
    expect(m.leftAlone().map((n) => n.text)).toEqual([
      'Left alone: .env.production (framework mode files, your framework loads them itself)',
      'Left alone: .env.staging',
    ])
  })
})

describe('running init again', () => {
  it('changes nothing, and asks only about the Cloudflare build it left unwrapped', async () => {
    const p = folder(
      {
        'package.json': { dependencies: { '@cloudflare/vite-plugin': '1.0.0' }, scripts: { dev: 'vite', build: 'vite build', start: 'vite preview' } },
        'wrangler.json': '{ "name": "w" }\n',
        'CLAUDE.md': '# Notes\n',
      },
      'claude-code',
    )
    writeJson(p.configFile, { ...p.config(), vars: { API_KEY: { required: true } } })
    const steps = [wrapScripts, startLocal, wranglerSecrets, agentsSection, outdatedSection, denyRules]
    for (const s of steps) await run(s, p)
    const files = ['package.json', 'wrangler.json', 'CLAUDE.md', '.claude/settings.json']
    const before = files.map((f) => readFileSync(join(p.root, f), 'utf8'))
    expect(steps.map((s) => s.plan(p).ask?.initial)).toEqual([[], undefined, undefined, undefined, undefined, undefined])
    for (const s of steps) await run(s, p)
    expect(files.map((f) => readFileSync(join(p.root, f), 'utf8'))).toEqual(before)
    expect(existsSync(join(p.root, 'AGENTS.md'))).toBe(false)
  })
})
