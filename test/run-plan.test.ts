import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { storeValue } from '../src/commands/values.js'
import { planRun, type RunPlan, type RunRequest } from '../src/run-plan.js'
import { Session } from '../src/session.js'
import { variableSources, type Source } from '../src/sources.js'
import { PASSPHRASE, cleanEnv, fakeIO, harness, tempDir, writeJson, type Harness } from './helpers.js'

// The Run plan and Variable sources, through their own interfaces. Spawning, masking output and
// printing notices are the adapters' part: cli.test.ts, profiles.test.ts and register.test.ts.

const ID = 'arc_runplan2222222222'
const KEY = 'sk_test_runplan_7c1d9e4b'
const DB_DEV = 'postgres://app:dev-pass-111@localhost:5432/acme'
const DB_STAGING = 'postgres://app:staging-pass-222@db-staging.example.com:5432/acme'

let h: Harness

beforeAll(async () => {
  h = harness()
  writeJson(join(h.dir, 'arca.json'), {
    id: ID,
    name: 'acme-web',
    defaultProfile: 'dev',
    profiles: { dev: { envFiles: ['.env.dev'] }, staging: { extends: 'dev', envFiles: ['.env.staging'] }, solo: {} },
    envFiles: ['.env.arca'],
    vars: {
      API_KEY: { required: true },
      DATABASE_URL: { required: true },
      SENTRY_DSN: {},
      PORT: { required: true, sensitive: false },
      LOG_LEVEL: { sensitive: false },
    },
  })
  writeJson(join(h.dir, 'package.json'), { name: 'acme-web', scripts: { dev: 'arca run -- node app.js', other: 'node app.js' } })
  writeFileSync(join(h.dir, '.env.arca'), 'PORT=3000\nLOG_LEVEL=info\n') // loaded by arca for every profile
  writeFileSync(join(h.dir, '.env.dev'), 'LOG_LEVEL=debug\n') // dev's own, listed after .env.arca
  writeFileSync(join(h.dir, '.env.staging'), 'LOG_LEVEL=warn\n') // staging's own: not for dev
  writeFileSync(join(h.dir, '.env.local'), 'PORT=4000\nSENTRY_DSN=\n') // the framework loads it
  writeFileSync(join(h.dir, '.env.example'), 'DATABASE_URL=postgres://user:pass@host/db\n') // a template
  await store('dev', { API_KEY: KEY, DATABASE_URL: DB_DEV, EXTRA_TOKEN: 'undeclared-value-1234' })
  await store('staging', { DATABASE_URL: DB_STAGING })
})

/** A session as a person at a terminal gets it, without a terminal. */
function session(env: NodeJS.ProcessEnv = {}, opts: { profile?: string; dir?: string } = {}): Session {
  const base = cleanEnv({ ARCA_HOME: h.store, ARCA_PASSPHRASE: PASSPHRASE })
  return new Session(fakeIO({ cwd: opts.dir ?? h.dir, env: { ...base, ...env } }), { profile: opts.profile })
}

async function store(profile: string, values: Record<string, string>): Promise<void> {
  const s = session({}, { profile })
  const vault = await s.readVault()
  for (const [name, value] of Object.entries(values)) storeValue(vault, name, value, 'test')
  await s.writeVault(vault)
}

const where = (sources: Source[]) => sources.map((x) => (x.kind === 'vault' ? `vault:${x.profile}` : x.kind === 'shell' ? 'shell' : `${x.file}${x.loaded ? ' (arca)' : ''}`))

describe('Variable sources', () => {
  it('lists every source in precedence order: vault, shell, envFiles (later first), other .env files', async () => {
    const s = session()
    const sources = await variableSources(s, 'dev', { shell: { API_KEY: 'from-the-shell', PORT: '' } })
    const of = (name: string) => where(sources.vars.find((v) => v.name === name)!.sources)
    expect(of('API_KEY')).toEqual(['vault:dev', 'shell'])
    expect(of('PORT')).toEqual(['.env.arca (arca)', '.env.local']) // an empty shell value doesn't count
    expect(of('LOG_LEVEL')).toEqual(['.env.dev (arca)', '.env.arca (arca)']) // not staging's .env.staging
    expect(of('DATABASE_URL')).toEqual(['vault:dev']) // .env.example holds examples
    expect(of('SENTRY_DSN')).toEqual([]) // empty in .env.local
    expect(sources.envFileValues).toEqual({ PORT: '3000', LOG_LEVEL: 'debug' })
  })

  it('names inherited values, and includes stored values arca.json does not declare', async () => {
    const sources = await variableSources(session(), 'staging', { shell: {} })
    const by = Object.fromEntries(sources.vars.map((v) => [v.name, v]))
    expect(by.DATABASE_URL!.sources[0]).toMatchObject({ kind: 'vault', profile: 'staging', inherited: false, value: DB_STAGING })
    expect(by.API_KEY!.sources[0]).toMatchObject({ kind: 'vault', profile: 'dev', inherited: true })
    expect(by.EXTRA_TOKEN).toMatchObject({ declared: false, required: false, sensitive: true })
    expect(sources.envFileValues.LOG_LEVEL).toBe('warn')
  })

  it.each([
    { shell: {}, missing: ['API_KEY', 'DATABASE_URL'], notStored: ['API_KEY', 'DATABASE_URL'] },
    { shell: { API_KEY: 'x' }, missing: ['DATABASE_URL'], notStored: ['API_KEY', 'DATABASE_URL'] },
    { shell: { API_KEY: 'x', DATABASE_URL: 'y', PORT: '' }, missing: [], notStored: ['API_KEY', 'DATABASE_URL'] },
  ])('missing means no source at all, not stored means no stored value: shell $shell', async ({ shell, missing, notStored }) => {
    const sources = await variableSources(session(), 'solo', { shell })
    expect(sources.missing).toEqual(missing)
    expect(sources.notStored).toEqual(notStored)
  })

  it('--only limits the stored values that count', async () => {
    const sources = await variableSources(session(), 'dev', { shell: {}, only: ['API_KEY'] })
    expect([...sources.stored.keys()]).toEqual(['API_KEY'])
    expect(sources.missing).toEqual(['DATABASE_URL'])
  })

  it("doesn't unlock the store for a profile that stores nothing", async () => {
    const locked = session({ ARCA_PASSPHRASE: undefined })
    expect((await variableSources(locked, 'solo', { shell: {} })).stored.size).toBe(0)
    await expect(variableSources(locked, 'dev', { shell: {} })).rejects.toThrow('this store uses a passphrase')
  })
})

describe('Run plan', () => {
  const plan = (env: NodeJS.ProcessEnv = {}, req: Partial<RunRequest> = {}, profile?: string) => {
    const s = session(env, { profile })
    return planRun(s, { env: s.io.env, command: ['node', 'app.js'], ...req })
  }
  const inject = async (...args: Parameters<typeof plan>) => {
    const p = await plan(...args)
    if (p.kind !== 'inject') throw new Error(`expected inject, got ${JSON.stringify(p)}`)
    return p
  }

  it('injects the stored values over the shell, the shell over envFiles, with the ARCA_* vars', async () => {
    const p = await inject({ API_KEY: 'from-the-shell', PORT: '5000' })
    expect(p.env).toMatchObject({ API_KEY: KEY, DATABASE_URL: DB_DEV, PORT: '5000', LOG_LEVEL: 'debug' })
    expect(p.env).toMatchObject({ ARCA_ACTIVE: ID, ARCA_PROFILE: 'dev', ARCA_PROJECT: 'acme-web' })
    expect(p.env.ARCA_MASK!.split(',').sort()).toEqual(['API_KEY', 'DATABASE_URL', 'EXTRA_TOKEN'])
    expect(p.env.ARCA_PASSPHRASE).toBeUndefined()
    expect(p.overridden).toEqual(['API_KEY'])
    expect(p.missing).toEqual([])
    expect(p.mask.map((x) => x.name).sort()).toEqual(['API_KEY', 'DATABASE_URL', 'DATABASE_URL@staging', 'EXTRA_TOKEN'])
  })

  it('--no-override lets the shell win', async () => {
    const p = await inject({ API_KEY: 'from-the-shell' }, { noOverride: true })
    expect(p.env.API_KEY).toBe('from-the-shell')
    expect(p.env.DATABASE_URL).toBe(DB_DEV)
  })

  it('--only injects only those, and names the ones not stored', async () => {
    const p = await inject({}, { only: ['API_KEY', 'NOPE'] })
    expect(p.injected).toEqual(['API_KEY'])
    expect(p.env.DATABASE_URL).toBeUndefined()
    expect(p.unknownOnly).toEqual(['NOPE'])
    expect(p.missing).toEqual(['DATABASE_URL'])
  })

  it('without arca.json, or inside a run of this project and profile, runs unchanged', async () => {
    const outside = session({}, { dir: tempDir() })
    expect(await planRun(outside, { env: outside.io.env, command: ['node'] })).toEqual({ kind: 'unchanged', reason: 'no-project' })
    expect(await plan({ ARCA_ACTIVE: ID, ARCA_PROFILE: 'dev' })).toEqual({ kind: 'unchanged', reason: 'nested' })
  })

  it("inside a run of this project for another profile, drops that profile's values", async () => {
    const outer = { ARCA_ACTIVE: ID, ARCA_PROFILE: 'staging', DATABASE_URL: DB_STAGING, LOG_LEVEL: 'warn', API_KEY: KEY }
    const p = await inject(outer, {}, 'dev')
    expect(p.env).toMatchObject({ DATABASE_URL: DB_DEV, LOG_LEVEL: 'debug', ARCA_PROFILE: 'dev' })
    expect(p.overridden).toEqual([])
  })

  it("inside another project's run, injects this project and keeps masking the outer one", async () => {
    const p = await inject({ ARCA_ACTIVE: 'arc_otherproject2222', ARCA_PROFILE: 'staging', ARCA_MASK: 'OUTER', OUTER: 'outer-value-5d2a' })
    expect(p.env).toMatchObject({ ARCA_ACTIVE: ID, ARCA_PROFILE: 'dev', API_KEY: KEY })
    expect(p.env.ARCA_MASK!.split(',')).toContain('OUTER')
    expect(p.mask).toContainEqual({ name: 'OUTER', value: 'outer-value-5d2a' })
  })

  it.each<[string, NodeJS.ProcessEnv, Partial<RunRequest>, RunPlan['kind']]>([
    ['ad hoc', {}, {}, 'refused'],
    ['the register loader', {}, { command: [] }, 'refused'],
    ['a script without arca run', { npm_lifecycle_event: 'other', npm_lifecycle_script: 'node app.js' }, {}, 'refused'],
    ['a verified script', { npm_lifecycle_event: 'dev', npm_lifecycle_script: 'arca run -- node app.js' }, {}, 'inject'],
  ])('an agent through %s: %s', async (_, env, req, kind) => {
    const p = await plan({ CLAUDECODE: '1', npm_package_json: join(h.dir, 'package.json'), ...env }, req)
    expect(p.kind).toBe(kind)
  })

  it('refuses an agent without unlocking the store', async () => {
    const p = await plan({ CLAUDECODE: '1', ARCA_PASSPHRASE: undefined })
    expect(p).toMatchObject({ kind: 'refused', message: expect.stringContaining('Refused: arca run -- node app.js') })
  })

  it('with nothing stored, hands over envFiles and the shell, and what is missing', async () => {
    const p = await plan({ API_KEY: 'x' }, {}, 'solo')
    expect(p).toMatchObject({ kind: 'no-vault', missing: ['DATABASE_URL'], missingSecrets: ['DATABASE_URL'] })
    if (p.kind !== 'no-vault') return
    expect(p.env).toMatchObject({ API_KEY: 'x', PORT: '3000', LOG_LEVEL: 'info', ARCA_PROFILE: 'solo' })
    expect(p.env.ARCA_ACTIVE).toBeUndefined()
  })
})
