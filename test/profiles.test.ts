import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { harness, tempDir, writeJson, type Harness } from './helpers.js'

const DB_DEV = 'postgres://app:dev-pass-111@db-dev.local:5432/acme'
const DB_STAGING = 'postgres://app:staging-pass-222@db-staging.example.com:5432/acme'
const STRIPE = 'sk_test_51HxYzAbCdEf123456'
const ID = 'arc_profiles22222222'

// Prints what it got. The host names aren't secret, so they show which set was injected.
const PRINT = `
const e = process.env
console.log('db=' + e.DATABASE_URL)
console.log('host=' + (e.DATABASE_URL ? new URL(e.DATABASE_URL).hostname : 'none'))
console.log('stripe-ok=' + (e.STRIPE_SECRET_KEY === ${JSON.stringify(STRIPE)}))
console.log('profile=' + e.ARCA_PROFILE + ' base=' + e.API_BASE_URL + ' node_env=' + e.NODE_ENV)
if (process.argv[2]) console.log('fixture=' + require('fs').readFileSync(process.argv[2], 'utf8').trim())
`

const SCRIPTS = { dev: 'arca run -- node print.js', 'test:staging': 'arca run --profile staging -- node print.js' }

function project(config: Record<string, unknown> = {}): Harness {
  const h = harness()
  writeJson(join(h.dir, 'arca.json'), {
    id: ID,
    name: 'acme-web',
    defaultProfile: 'dev',
    profiles: {
      dev: {},
      staging: { extends: 'dev', envFiles: ['.env.staging'] },
      test: { extends: 'dev' },
    },
    vars: { DATABASE_URL: { required: true }, STRIPE_SECRET_KEY: { required: true }, API_BASE_URL: { sensitive: false } },
    ...config,
  })
  writeJson(join(h.dir, 'package.json'), { name: 'acme-web', scripts: SCRIPTS })
  writeFileSync(join(h.dir, 'print.js'), PRINT)
  writeFileSync(join(h.dir, '.env.staging'), 'API_BASE_URL=https://api.staging.example.com\n')
  return h
}

/** What npm sets when it runs a package script. */
function script(h: Harness, name: keyof typeof SCRIPTS): NodeJS.ProcessEnv {
  return { npm_lifecycle_event: name, npm_lifecycle_script: SCRIPTS[name], npm_package_json: join(h.dir, 'package.json') }
}

async function seed(h: Harness): Promise<void> {
  expect((await h.human(['set', 'DATABASE_URL'], { stdin: DB_DEV + '\n' })).code).toBe(0)
  expect((await h.human(['set', 'STRIPE_SECRET_KEY'], { stdin: STRIPE + '\n' })).code).toBe(0)
  const r = await h.human(['set', 'DATABASE_URL', '--profile', 'staging'], { stdin: DB_STAGING + '\n' })
  expect(r.code).toBe(0)
  expect(r.io.err()).toContain('Set DATABASE_URL for acme-web (profile staging)')
}

describe('switching between sets of values', () => {
  const h = project()

  it('the default profile runs without a banner', async () => {
    await seed(h)
    const { code, io } = await h.human(['run', '--', 'node', 'print.js'])
    expect(code).toBe(0)
    expect(io.out()).toContain('host=db-dev.local')
    expect(io.out()).toContain('db=[arca:DATABASE_URL]')
    expect(io.out()).toContain('profile=dev base=undefined')
    expect(io.err()).not.toContain('arca ▸')
  })

  it('an agent can switch with `arca use`, and the package script follows it', async () => {
    const use = await h.agent(['use', 'STAGING'])
    expect(use.code).toBe(0)
    expect(use.io.err()).toContain('acme-web now uses profile staging for every arca run on this machine')
    expect(use.io.err()).toContain('Back to dev:  npx arca use --reset')

    const { code, io } = await h.agent(['run', '--', 'node', 'print.js'], { env: script(h, 'dev') })
    expect(code).toBe(0)
    expect(io.err()).toContain('arca ▸ profile staging (via arca use) · 2 secrets · output masked')
    expect(io.out()).toContain('host=db-staging.example.com')
    expect(io.out()).toContain('stripe-ok=true') // inherited from dev
    expect(io.out()).toContain('profile=staging base=https://api.staging.example.com') // the profile's envFiles
    expect(io.out()).toContain(`node_env=${process.env.NODE_ENV}`) // a profile isn't a framework mode: NODE_ENV is untouched
    expect(io.all()).not.toContain('staging-pass-222')
  })

  it('values of other profiles are masked too, named after their profile', async () => {
    writeFileSync(join(h.dir, 'fixture.txt'), `copied from dev: ${DB_DEV}`)
    const { io } = await h.human(['run', '--', 'node', 'print.js', 'fixture.txt'])
    expect(io.out()).toContain('fixture=copied from dev: [arca:DATABASE_URL@dev]')
    expect(io.all()).not.toContain('dev-pass-111')
  })

  it('precedence: --profile > ARCA_PROFILE > arca use > default', async () => {
    const env = await h.human(['run', '--', 'node', 'print.js'], { env: { ARCA_PROFILE: 'test' } })
    expect(env.io.err()).toContain('arca ▸ profile test (via ARCA_PROFILE)')
    expect(env.io.out()).toContain('host=db-dev.local') // test extends dev and stores nothing itself
    const flag = await h.human(['run', '--profile', 'dev', '--', 'node', 'print.js'], { env: { ARCA_PROFILE: 'test' } })
    expect(flag.io.out()).toContain('profile=dev')
    expect(flag.io.err()).not.toContain('arca ▸')
    // A script that names a profile keeps it.
    await h.agent(['use', 'test'])
    const pinned = await h.agent(['run', '--profile', 'staging', '--', 'node', 'print.js'], { env: script(h, 'test:staging') })
    expect(pinned.code).toBe(0)
    expect(pinned.io.err()).toContain('arca ▸ profile staging (via --profile)')
    await h.agent(['use', 'staging'])
  })

  it('ARCA_PROFILE from an outer arca run of another project is ignored', async () => {
    const { code, io } = await h.human(['run', '--', 'node', 'print.js'], { env: { ARCA_PROFILE: 'test', ARCA_ACTIVE: 'arc_otherproject2222' } })
    expect(code).toBe(0)
    expect(io.out()).toContain('profile=staging')
  })

  it('list shows a matrix with inherited values and the active profile', async () => {
    const { code, io } = await h.agent(['list'])
    expect(code).toBe(0)
    const out = io.out()
    expect(out).toMatch(/dev\s+staging ●\s+test/)
    expect(out).toMatch(/DATABASE_URL\s+✔ set\s+✔ set\s+↳ dev/)
    expect(out).toMatch(/STRIPE_SECRET_KEY\s+✔ set\s+↳ dev\s+↳ dev/)
    expect(out).toMatch(/API_BASE_URL\s+–\s+\.env\.staging\s+–/)
    // A profile's envFiles become process env, so they beat the framework's own .env.local.
    writeFileSync(join(h.dir, '.env.local'), 'API_BASE_URL=http://localhost:4000\n')
    expect((await h.agent(['list'])).io.out()).toMatch(/API_BASE_URL\s+\.env\.local\s+\.env\.staging\s+\.env\.local/)
    writeFileSync(join(h.dir, '.env.local'), '')
    const one = await h.agent(['list', '--profile', 'test'])
    expect(one.io.out()).toMatch(/DATABASE_URL\s+✔ arca ↳ dev\s+secret/)
    const json = JSON.parse((await h.agent(['list', '--json'])).io.out())
    expect(json.find((r: { name: string }) => r.name === 'STRIPE_SECRET_KEY')).toMatchObject({ status: 'arca', profile: 'dev' })
  })

  it('profiles, diff and check --all-profiles report names only', async () => {
    const list = await h.agent(['profiles'])
    expect(list.code).toBe(0)
    expect(list.io.out()).toMatch(/● staging\s+dev\s+1 set, 1 inherited/)
    expect(list.io.out()).toMatch(/ {2}test\s+dev\s+0 set, 2 inherited/)

    const diff = await h.agent(['profiles', 'diff', 'dev', 'staging'])
    expect(diff.io.out()).toMatch(/DATABASE_URL\s+✔ own value\s+✔ own value/)
    expect(diff.io.out()).toMatch(/STRIPE_SECRET_KEY\s+✔ own value\s+↳ dev/)
    expect(diff.io.out()).toContain('staging sets DATABASE_URL itself')

    const check = await h.agent(['check', '--all-profiles'])
    expect(check.code).toBe(0)
    expect(check.io.out()).toContain('All 2 required variables set for acme-web (profile test)')
    for (const r of [list, diff, check]) {
      expect(r.io.all()).not.toContain('pass-')
      expect(r.io.all()).not.toContain(STRIPE)
    }
  })

  it('unset refuses a value the profile only inherits', async () => {
    const r = await h.human(['unset', 'STRIPE_SECRET_KEY'])
    expect(r.code).toBe(1)
    expect(r.io.err()).toContain("STRIPE_SECRET_KEY isn't stored in profile staging itself, it's inherited from dev")
    const own = await h.human(['unset', 'DATABASE_URL'])
    expect(own.code).toBe(0)
    expect(own.io.err()).toContain('staging now inherits DATABASE_URL from dev')
    await h.human(['restore', 'DATABASE_URL'])
    expect((await h.human(['reveal', 'DATABASE_URL'])).io.out().trim()).toBe(DB_STAGING)
  })

  it('agents are told the exact command, with the profile', async () => {
    const r = await h.agent(['set', 'DATABASE_URL'])
    expect(r.code).toBe(1)
    expect(r.io.err()).toContain('npx arca set DATABASE_URL --profile staging')
    for (const args of [['profiles', 'copy', 'dev', 'test'], ['profiles', 'rm', 'test']]) {
      expect((await h.agent(args)).io.err()).toContain('only a human can change secret values')
    }
  })

  it('copy seeds a profile, rm removes it and its values', async () => {
    const copy = await h.human(['profiles', 'copy', 'staging', 'test', '--only', 'DATABASE_URL'])
    expect(copy.code).toBe(0)
    expect(copy.io.err()).toContain('Copied 1 value from staging to test: DATABASE_URL')
    expect((await h.human(['reveal', 'DATABASE_URL', '-p', 'test'])).io.out().trim()).toBe(DB_STAGING)

    await h.agent(['use', 'test'])
    expect((await h.human(['profiles', 'rm', 'dev'])).io.err()).toContain('is the default profile')
    const no = await h.human(['profiles', 'rm', 'staging'], { answers: { confirm: [false] } })
    expect(no.code).toBe(1)
    expect(no.io.err()).toContain('cancelled')
    const rm = await h.human(['profiles', 'rm', 'test'], { answers: { confirm: [true] } })
    expect(rm.code).toBe(0)
    expect(rm.io.err()).toContain('Removed profile test and its 1 value')
    expect(Object.keys(JSON.parse(readFileSync(join(h.dir, 'arca.json'), 'utf8')).profiles)).toEqual(['dev', 'staging'])
    expect(existsSync(join(h.store, 'projects', ID, 'test.vault'))).toBe(false)
    const after = await h.agent(['use'])
    expect(after.io.out()).toContain('dev') // the active profile was removed, so back to the default
  })

  it('use --reset goes back to the default, unknown profiles get a suggestion', async () => {
    await h.agent(['use', 'staging'])
    expect((await h.agent(['use', '--reset'])).io.err()).toContain('acme-web is back on dev')
    const bad = await h.agent(['use', 'stagin'])
    expect(bad.code).toBe(2)
    expect(bad.io.err()).toContain('Did you mean staging?')
  })
})

describe('profiles in existing projects', () => {
  it('values stored before profiles existed move to the new default profile', async () => {
    const h = project({ defaultProfile: undefined, profiles: undefined })
    await h.human(['set', 'DATABASE_URL'], { stdin: DB_DEV + '\n' })
    await h.human(['set', 'STRIPE_SECRET_KEY'], { stdin: STRIPE + '\n' })
    expect(existsSync(join(h.store, 'projects', ID, 'default.vault'))).toBe(true)

    const cfg = JSON.parse(readFileSync(join(h.dir, 'arca.json'), 'utf8'))
    writeJson(join(h.dir, 'arca.json'), { ...cfg, defaultProfile: 'dev', profiles: { dev: {}, staging: { extends: 'dev' } } })
    const run = await h.human(['run', '--', 'node', 'print.js'])
    expect(run.code).toBe(0)
    expect(run.io.err()).toContain('moved the values stored before this project had profiles into profile dev')
    expect(run.io.out()).toContain('host=db-dev.local')
    expect(existsSync(join(h.store, 'projects', ID, 'default.vault'))).toBe(false)
    expect(existsSync(join(h.store, 'projects', ID, 'dev.vault'))).toBe(true)
  })

  it('profiles add writes the implicit default profile out too', async () => {
    const h = project({ defaultProfile: undefined, profiles: undefined })
    await h.human(['set', 'DATABASE_URL'], { stdin: DB_DEV + '\n' })
    const add = await h.agent(['profiles', 'add', 'Staging', '--extends', 'default'])
    expect(add.code).toBe(0)
    expect(JSON.parse(readFileSync(join(h.dir, 'arca.json'), 'utf8')).profiles).toEqual({ default: {}, staging: { extends: 'default' } })
    const r = await h.human(['reveal', 'DATABASE_URL', '--profile', 'staging'])
    expect(r.io.out().trim()).toBe(DB_DEV)
  })

  it("names like Object.prototype's keys are profiles like any other", async () => {
    const h = project({ defaultProfile: undefined, profiles: undefined })
    const r = await h.agent(['list', '--profile', 'constructor'])
    expect(r.code).toBe(2)
    expect(r.io.err()).toContain('profile "constructor" (from --profile) isn\'t declared in arca.json')
    expect((await h.agent(['profiles', 'add', 'constructor'])).code).toBe(0)
    expect((await h.agent(['use', 'constructor'])).code).toBe(0)
  })

  it('a stale `arca use` falls back to the default with a warning', async () => {
    const h = project()
    await seed(h)
    await h.agent(['use', 'test'])
    const cfg = JSON.parse(readFileSync(join(h.dir, 'arca.json'), 'utf8'))
    delete cfg.profiles.test
    writeJson(join(h.dir, 'arca.json'), cfg)
    const r = await h.human(['run', '--', 'node', 'print.js'])
    expect(r.code).toBe(0)
    expect(r.io.err()).toContain('the active profile "test" (set with `arca use`) isn\'t in arca.json any more. Using dev')
  })

  it('a profile missing a required value is reported with its own setup command', async () => {
    const h = project({ profiles: { dev: {}, solo: {} } })
    await h.human(['set', 'DATABASE_URL'], { stdin: DB_DEV + '\n' })
    await h.human(['set', 'STRIPE_SECRET_KEY'], { stdin: STRIPE + '\n' })
    const r = await h.human(['run', '--profile', 'solo', '--', 'node', 'print.js'])
    expect(r.code).toBe(1)
    expect(r.io.err()).toContain('not set for acme-web (profile solo)')
    expect(r.io.err()).toContain('npx arca setup --profile solo')
  })
})

describe('init with .env.<name> files', () => {
  it('turns .env.staging into a profile that stores only what differs', async () => {
    const h = harness(tempDir())
    writeJson(join(h.dir, 'package.json'), { name: 'acme', scripts: { dev: 'next dev' }, devDependencies: { next: '^16.0.0' } })
    writeFileSync(join(h.dir, '.env.local'), `DATABASE_URL=${DB_DEV}\nSTRIPE_SECRET_KEY=${STRIPE}\nAPP_TITLE=Hello\n`)
    writeFileSync(join(h.dir, '.env.staging'), `DATABASE_URL=${DB_STAGING}\nSTRIPE_SECRET_KEY=${STRIPE}\nAPP_TITLE=Hello staging\n`)
    writeFileSync(join(h.dir, '.env.production'), 'APP_TITLE=Prod\n')
    const { code, io } = await h.human(['init'], {
      answers: { text: ['acme'], multiselect: [['DATABASE_URL', 'STRIPE_SECRET_KEY'], ['dev']], confirm: [true, true] },
    })
    expect(code).toBe(0)
    expect(io.err()).toContain('Profile staging (extends default): 1 → arca, config stays in .env.staging')
    expect(io.err()).toContain('Left alone: .env.production (framework mode files')
    expect(io.err()).toContain('npx arca import .env.staging --profile staging --delete')
    const cfg = JSON.parse(readFileSync(join(h.dir, 'arca.json'), 'utf8'))
    expect(cfg.profiles).toEqual({ default: {}, staging: { extends: 'default', envFiles: ['.env.staging'] } })
    expect((await h.human(['reveal', 'DATABASE_URL', '-p', 'staging'])).io.out().trim()).toBe(DB_STAGING)
    const list = await h.agent(['list'])
    expect(list.io.out()).toMatch(/STRIPE_SECRET_KEY\s+✔ set\s+↳ default/)
    expect(io.all()).not.toContain('staging-pass-222')

    const del = await h.human(['import', '.env.staging', '--profile', 'staging', '--delete'])
    expect(del.code).toBe(0)
    expect(readFileSync(join(h.dir, '.env.staging'), 'utf8')).toBe('APP_TITLE=Hello staging\n')
  })

  it('imports the dev files into the default profile, whatever ARCA_PROFILE says', async () => {
    // staging: a profile init creates. prod: one it doesn't.
    for (const profile of ['staging', 'prod']) {
      const h = harness(tempDir())
      writeJson(join(h.dir, 'package.json'), { name: 'acme' })
      writeFileSync(join(h.dir, '.env.local'), `DATABASE_URL=${DB_DEV}\n`)
      writeFileSync(join(h.dir, '.env.staging'), `DATABASE_URL=${DB_STAGING}\n`)
      const { code, io } = await h.human(['init', '--yes'], { env: { ARCA_PROFILE: profile } })
      expect(code, io.all()).toBe(0)
      expect((await h.human(['reveal', 'DATABASE_URL', '-p', 'default'])).io.out().trim()).toBe(DB_DEV)
      expect((await h.human(['reveal', 'DATABASE_URL', '-p', 'staging'])).io.out().trim()).toBe(DB_STAGING)
    }
  })

  it('README route: init --no-import, rename the default profile, then import each file', async () => {
    const DB_T = 'postgres://app:tst-pass-444@db-tst.local:5432/acme'
    const h = harness(tempDir())
    writeJson(join(h.dir, 'package.json'), { name: 'acme', scripts: { dev: 'next dev' }, devDependencies: { next: '^16.0.0' } })
    writeFileSync(join(h.dir, '.env.local'), `DATABASE_URL=${DB_DEV}\nSTRIPE_SECRET_KEY=${STRIPE}\nAPP_TITLE=Hello\n`)
    writeFileSync(join(h.dir, '.env.staging'), `DATABASE_URL=${DB_STAGING}\nSTRIPE_SECRET_KEY=${STRIPE}\nAPP_TITLE=Hello staging\n`)
    writeFileSync(join(h.dir, '.env.qa'), `DATABASE_URL=${DB_T}\nSTRIPE_SECRET_KEY=${STRIPE}\n`)
    writeFileSync(join(h.dir, '.env.test'), `DATABASE_URL=${DB_T}\n`)
    const init = await h.human(['init', '--no-import'], {
      answers: { text: ['acme'], multiselect: [['DATABASE_URL', 'STRIPE_SECRET_KEY'], ['dev']], confirm: [true, true, true] },
    })
    expect(init.code).toBe(0)
    expect(init.io.err()).toContain('Left alone: .env.test (framework mode files')
    expect(readdirSync(h.store, { recursive: true }).some((f) => String(f).endsWith('.vault'))).toBe(false)

    const file = join(h.dir, 'arca.json')
    const cfg = JSON.parse(readFileSync(file, 'utf8'))
    expect(Object.keys(cfg.profiles)).toEqual(['default', 'qa', 'staging'])
    writeJson(file, {
      ...cfg,
      defaultProfile: 'dev',
      profiles: {
        dev: {},
        staging: { ...cfg.profiles.staging, extends: 'dev' },
        qa: { ...cfg.profiles.qa, extends: 'dev' },
      },
    })

    expect((await h.human(['import', '--delete'])).code).toBe(0)
    const staging = await h.human(['import', '.env.staging', '-p', 'staging', '--delete'])
    expect(staging.io.err()).toContain('same value as the profile it extends, so still inherited: STRIPE_SECRET_KEY')
    expect((await h.human(['import', '.env.qa', '-p', 'qa', '--delete'])).code).toBe(0)

    expect(readFileSync(join(h.dir, '.env.local'), 'utf8')).toBe('APP_TITLE=Hello\n')
    expect(existsSync(join(h.dir, '.env.qa'))).toBe(false)
    expect((await h.human(['reveal', 'DATABASE_URL'])).io.out().trim()).toBe(DB_DEV)
    expect((await h.human(['reveal', 'DATABASE_URL', '-p', 'qa'])).io.out().trim()).toBe(DB_T)
    expect((await h.agent(['list', '-p', 'staging'])).io.out()).toMatch(/STRIPE_SECRET_KEY\s+✔ arca ↳ dev/)
  })
})

describe('nested runs', () => {
  const DB_S = 'postgres://app:solo-pass-333@db-solo.local:5432/acme'
  const h = project({
    profiles: {
      dev: {},
      staging: { extends: 'dev', envFiles: ['.env.staging'] },
      test: { extends: 'dev' },
      solo: {},
    },
  })
  // What an outer `arca run` on staging hands its child (e.g. `arca run -- turbo test`).
  const outer: NodeJS.ProcessEnv = {
    ARCA_ACTIVE: ID,
    ARCA_PROFILE: 'staging',
    DATABASE_URL: DB_STAGING,
    STRIPE_SECRET_KEY: STRIPE,
    API_BASE_URL: 'https://api.staging.example.com',
  }

  it('reuse the outer run when the profile is the same', async () => {
    await seed(h)
    const { code, io } = await h.human(['run', '--', 'node', 'print.js'], { env: outer })
    expect(code).toBe(0)
    expect(io.out()).toContain(`db=${DB_STAGING}`) // not masked here: the outer arca masks
    expect(io.err()).not.toContain('arca ▸')
  })

  it('switch to a profile a nested script pins, without the outer values', async () => {
    const { code, io } = await h.human(['run', '--profile', 'test', '--', 'node', 'print.js'], { env: outer })
    expect(code).toBe(0)
    expect(io.err()).toContain('arca ▸ profile test (via --profile)')
    expect(io.out()).toContain('host=db-dev.local')
    expect(io.out()).toContain('db=[arca:DATABASE_URL]')
    expect(io.out()).toContain('profile=test base=undefined') // staging's envFiles value is gone
    expect(io.err()).not.toContain('overrides a different value')
  })

  it("don't let a pinned profile inherit values it doesn't have", async () => {
    expect((await h.human(['set', 'DATABASE_URL', '--profile', 'solo'], { stdin: DB_S + '\n' })).code).toBe(0)
    const { code, io } = await h.human(['run', '--profile', 'solo', '--', 'node', 'print.js'], { env: outer })
    expect(code).toBe(1)
    expect(io.err()).toContain('STRIPE_SECRET_KEY')
    expect(io.out()).toBe('')
  })
})
