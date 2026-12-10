import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'
import { codexRules } from '../src/agent-rules.js'
import { main } from '../src/main.js'
import { PASSPHRASE, cleanEnv, fakeIO, harness, tempDir, tempStore, writeJson, type Harness } from './helpers.js'

const DB = 'postgres://app:s3cr3t-pass@localhost:5432/acme'
const STRIPE = 'sk_test_51HxYzAbCdEf123456'

// A child process that proves which values it got, printing them (arca must mask them).
const PRINT = `
const e = process.env
console.log('stripe=' + e.STRIPE_SECRET_KEY)
console.error('db error: password authentication failed for ' + e.DATABASE_URL)
console.log('port=' + e.PORT + ' public=' + e.NEXT_PUBLIC_POSTHOG_KEY)
console.log('stripe-ok=' + (e.STRIPE_SECRET_KEY === ${JSON.stringify(STRIPE)}) + ' len=' + (e.STRIPE_SECRET_KEY || '').length)
console.log('active=' + e.ARCA_ACTIVE)
process.exitCode = Number(process.argv[2] || 0)
`

function makeProject(): Harness {
  const h = harness()
  writeJson(join(h.dir, 'package.json'), {
    name: '@acme/web',
    scripts: { dev: 'node print.js', build: 'next build', start: 'next start', lint: 'eslint .' },
    devDependencies: { next: '^16.0.0' },
  })
  writeFileSync(join(h.dir, 'print.js'), PRINT)
  writeFileSync(
    join(h.dir, '.env.local'),
    ['# local overrides', `DATABASE_URL=${DB}`, `STRIPE_SECRET_KEY=${STRIPE}`, 'PORT=3000', 'NEXT_PUBLIC_POSTHOG_KEY=phc_publickey123', ''].join('\n'),
  )
  return h
}

describe('migrating a project with a mixed .env.local', () => {
  const h = makeProject()

  it('init sorts secrets from config, imports secrets, leaves files alone, wraps scripts', async () => {
    const { code, io } = await h.human(['init'], {
      answers: {
        text: ['acme-web'],
        multiselect: [['DATABASE_URL', 'STRIPE_SECRET_KEY'], ['dev']],
        confirm: [true, true], // start:local, AGENTS.md
      },
    })
    expect(io.err()).toContain('Detected Next.js 16.0.0')
    expect(code).toBe(0)
    const cfg = JSON.parse(readFileSync(join(h.dir, 'arca.json'), 'utf8'))
    expect(cfg.id).toMatch(/^arc_/)
    expect(cfg.vars).toEqual({
      DATABASE_URL: { required: true },
      STRIPE_SECRET_KEY: { required: true },
      PORT: { sensitive: false },
      NEXT_PUBLIC_POSTHOG_KEY: { sensitive: false },
    })
    expect(io.err()).toContain('Imported 2 secrets')
    expect(readFileSync(join(h.dir, '.env.local'), 'utf8')).toContain(STRIPE) // untouched
    const pkg = JSON.parse(readFileSync(join(h.dir, 'package.json'), 'utf8'))
    expect(pkg.scripts.dev).toBe('arca run -- node print.js')
    expect(pkg.scripts.start).toBe('next start') // production start stays unwrapped
    expect(pkg.scripts['start:local']).toBe('arca run -- next start')
    expect(io.err()).toContain('start: production start, left alone on purpose')
    expect(readFileSync(join(h.dir, 'AGENTS.md'), 'utf8')).toContain('## Secrets (arca)')
    expect(io.all()).not.toContain(STRIPE)
    expect(io.all()).not.toContain('s3cr3t-pass')
  })

  it('the leak guard reports the plaintext copies, by name only', async () => {
    const { code, io } = await h.task(['check', '--strict'])
    expect(code).toBe(1)
    expect(io.out()).toContain('Leak guard: 2 possible secrets')
    const doc = await h.task(['doctor'])
    expect(doc.io.out()).toContain('STRIPE_SECRET_KEY is stored in arca but also in plaintext in .env.local')
    expect(doc.io.all()).not.toContain(STRIPE)
  })

  it('import --delete removes only the imported entries', async () => {
    const { code } = await h.human(['import', '--delete'])
    expect(code).toBe(0)
    const left = readFileSync(join(h.dir, '.env.local'), 'utf8')
    expect(left).toBe('# local overrides\nPORT=3000\nNEXT_PUBLIC_POSTHOG_KEY=phc_publickey123\n')
    const check = await h.task(['check', '--strict'])
    expect(check.code).toBe(0)
  })

  it('run injects secrets and masks them in stdout and stderr, for humans too', async () => {
    writeJson(join(h.dir, 'arca.json'), { ...JSON.parse(readFileSync(join(h.dir, 'arca.json'), 'utf8')), envFiles: ['.env.local'] })
    const { code, io } = await h.human(['run', '--', 'node', 'print.js'])
    expect(code).toBe(0)
    expect(io.out()).toContain('stripe=[arca:STRIPE_SECRET_KEY]')
    expect(io.out()).toContain('stripe-ok=true len=26')
    expect(io.out()).toContain('port=3000 public=phc_publickey123') // config from .env.local is not masked
    expect(io.err()).toContain('password authentication failed for [arca:DATABASE_URL]')
    expect(io.all()).not.toContain(STRIPE)
    expect(io.all()).not.toContain('s3cr3t-pass')
  })

  it('passes the exit code through', async () => {
    const { code } = await h.human(['run', '--', 'node', 'print.js', '3'])
    expect(code).toBe(3)
  })

  it('vault wins over the shell, with a names-only notice', async () => {
    const { io } = await h.human(['run', '--', 'node', 'print.js'], { env: { STRIPE_SECRET_KEY: 'sk_test_fromshell_9999' } })
    expect(io.out()).toContain('stripe-ok=true')
    expect(io.err()).toContain('STRIPE_SECRET_KEY from arca overrides a different value inherited from your shell')
    expect(io.all()).not.toContain('sk_test_fromshell_9999'.slice(0, 8) + 'fromshell')
    const keep = await h.human(['run', '--no-override', '--', 'node', 'print.js'], { env: { STRIPE_SECRET_KEY: 'sk_test_fromshell_9999' } })
    expect(keep.io.out()).toContain('stripe-ok=false')
  })

  it('a git worktree (same arca.json id, other folder) sees the same secrets', async () => {
    const wt = tempDir()
    writeFileSync(join(wt, 'arca.json'), readFileSync(join(h.dir, 'arca.json')))
    writeFileSync(join(wt, 'print.js'), PRINT)
    const w = harness(wt, h.store)
    const { io } = await w.human(['run', '--', 'node', 'print.js'])
    expect(io.out()).toContain('stripe-ok=true')
  })

  describe('as an AI agent (CLAUDECODE=1, no terminal)', () => {
    const asScript = { npm_lifecycle_event: 'dev', npm_lifecycle_script: 'arca run -- node print.js' }

    it('may run the declared package script, masked', async () => {
      const { code, io } = await h.agent(['run', '--', 'node', 'print.js'], { env: { ...asScript, npm_package_json: join(h.dir, 'package.json') } })
      expect(code).toBe(0)
      expect(io.out()).toContain('stripe=[arca:STRIPE_SECRET_KEY]')
      expect(io.out()).toContain('stripe-ok=true')
    })

    it('is refused for ad-hoc commands', async () => {
      const { code, io } = await h.agent(['run', '--', 'node', '-e', 'console.log(process.env)'])
      expect(code).toBe(1)
      expect(io.err()).toContain('AI agents can only use secrets through package.json scripts (detected: claude-code via CLAUDECODE)')
      expect(io.all()).not.toContain(STRIPE)
    })

    it('is refused when the command differs from the script', async () => {
      const { code, io } = await h.agent(['run', '--', 'node', '-e', 'console.log(process.env)'], { env: asScript })
      expect(code).toBe(1)
      expect(io.err()).toContain("the command doesn't match")
    })

    it('cannot reveal, export, set, unset or import', async () => {
      for (const args of [['reveal', 'STRIPE_SECRET_KEY'], ['export'], ['set', 'X', 'y'], ['unset', 'STRIPE_SECRET_KEY'], ['import'], ['setup'], ['restore', 'X']]) {
        const { code, io } = await h.agent(args)
        expect(code, args.join(' ')).toBe(1)
        expect(io.err()).toMatch(/cannot be shown to AI agents|only a human can change/)
        expect(io.all()).not.toContain(STRIPE)
      }
    })

    it('can list names and check, never values', async () => {
      const list = await h.agent(['list'])
      expect(list.code).toBe(0)
      expect(list.io.out()).toMatch(/STRIPE_SECRET_KEY\s+✔ arca\s+secret/)
      expect(list.io.out()).toMatch(/PORT\s+✔ \.env\.local\s+config/)
      expect(list.io.all()).not.toContain(STRIPE)
      const json = JSON.parse((await h.agent(['list', '--json'])).io.out())
      expect(JSON.stringify(json)).not.toContain(STRIPE)
      expect((await h.agent(['check'])).code).toBe(0)
    })
  })

  describe('changing values (human)', () => {
    it('set from stdin, positional (warns), generate, restore and unset', async () => {
      let r = await h.human(['set', 'STRIPE_SECRET_KEY'], { stdin: 'sk_test_rotated_000000\n' })
      expect(r.code).toBe(0)
      expect((await h.human(['reveal', 'STRIPE_SECRET_KEY'])).io.out()).toBe('sk_test_rotated_000000\n')
      r = await h.human(['restore', 'STRIPE_SECRET_KEY'])
      expect((await h.human(['reveal', 'STRIPE_SECRET_KEY'])).io.out()).toBe(STRIPE + '\n')

      r = await h.human(['set', 'AUTH_SECRET', 'local-auth-secret'], { answers: { confirm: [true] } })
      expect(r.io.err()).toContain('shell history')
      expect(JSON.parse(readFileSync(join(h.dir, 'arca.json'), 'utf8')).vars.AUTH_SECRET).toEqual({ required: true })

      r = await h.human(['set', 'AUTH_SECRET', '--generate'])
      const generated = (await h.human(['reveal', 'AUTH_SECRET'])).io.out().trim()
      expect(generated).toMatch(/^[A-Za-z0-9_-]{43}$/)
      expect(r.io.all()).not.toContain(generated)

      r = await h.human(['unset', 'AUTH_SECRET'])
      expect(r.code).toBe(0)
      expect((await h.human(['reveal', 'AUTH_SECRET'])).code).toBe(1)
      await h.human(['restore', 'AUTH_SECRET'])
      expect((await h.human(['reveal', 'AUTH_SECRET'])).io.out().trim()).toBe(generated)
    })

    it('suggests a declared name for a typo', async () => {
      const r = await h.human(['set', 'DATABSE_URL'], { answers: { confirm: [true], password: [DB] } })
      expect(r.code).toBe(0)
      expect(r.io.err()).toContain('Updated DATABASE_URL')
    })

    it('Enter at the typo question keeps the typed name', async () => {
      const r = await h.human(['set', 'DATABSE_URL'], { answers: { confirm: ['enter', false], password: [DB] } })
      expect(r.code).toBe(0)
      expect(r.io.err()).toContain('Set DATABSE_URL')
    })

    it('a declared name plus a prefix or suffix is not a typo', async () => {
      for (const name of ['DATABASE_URL2', 'NEXT_DATABASE_URL']) {
        // The only confirm is "declare it?": a typo question would use it up and fail.
        const r = await h.human(['set', name], { answers: { confirm: [false], password: [DB] } })
        expect(r.code).toBe(0)
        expect(r.io.err()).toContain(`Set ${name}`)
      }
    })

    it('refuses writes without a terminal, even without an agent marker', async () => {
      const r = await h.task(['set', 'X', 'y'])
      expect(r.code).toBe(1)
      expect(r.io.err()).toContain('needs a person at an interactive terminal')
    })
  })
})

describe('teammates, CI and edge cases', () => {
  let cfg: Record<string, unknown>
  beforeAll(() => {
    cfg = { id: 'arc_teammate2222222222', name: 'acme-web', vars: { STRIPE_SECRET_KEY: { required: true, description: 'Stripe test key', docs: 'https://dashboard.stripe.com/test/apikeys' }, AUTH_SECRET: { required: true, generate: { bytes: 32 } }, PORT: { sensitive: false } } }
  })

  function project(store = tempStore()): Harness {
    const h = harness(tempDir(), store)
    writeJson(join(h.dir, 'arca.json'), cfg)
    writeFileSync(join(h.dir, 'print.js'), PRINT)
    return h
  }

  it('a fresh clone is told which variables are missing, and setup fills them', async () => {
    const h = project()
    const run = await h.human(['run', '--', 'node', 'print.js'])
    expect(run.code).toBe(1)
    expect(run.io.err()).toContain('2 required variables are not set for acme-web')
    expect(run.io.err()).toContain('npx arca setup')
    const setup = await h.human(['setup'], { answers: { password: [STRIPE], confirm: [true] } })
    expect(setup.code).toBe(0)
    expect(setup.io.err()).toContain('https://dashboard.stripe.com/test/apikeys')
    const again = await h.human(['run', '--', 'node', 'print.js'])
    expect(again.code).toBe(0)
    expect(again.io.out()).toContain('stripe-ok=true')
  })

  it('CI without a store passes through and validates required names', async () => {
    const h = project(tempDir())
    const fail = await h.task(['run', '--', 'node', 'print.js'], { env: { CI: 'true' } })
    expect(fail.code).toBe(1)
    expect(fail.io.err()).toContain('STRIPE_SECRET_KEY, AUTH_SECRET')
    expect(fail.io.err()).toContain("CI or hosting platform's environment variables")
    const ok = await h.task(['run', '--', 'node', 'print.js'], { env: { CI: 'true', STRIPE_SECRET_KEY: STRIPE, AUTH_SECRET: 'x'.repeat(10) } })
    expect(ok.code).toBe(0)
    expect(ok.io.out()).toContain('stripe-ok=true')
  })

  it('list, status and check agree that a required value from the shell is there', async () => {
    const h = project()
    const env = { STRIPE_SECRET_KEY: STRIPE, AUTH_SECRET: 'x'.repeat(10) }
    expect((await h.task(['check'], { env })).code).toBe(0)
    const list = await h.task(['list'], { env })
    expect(list.io.out()).toMatch(/STRIPE_SECRET_KEY\s+✔ shell/)
    expect(list.io.out()).not.toContain('missing')
    const json = JSON.parse((await h.task(['list', '--json'], { env })).io.out())
    expect(json.find((r: { name: string }) => r.name === 'AUTH_SECRET')).toMatchObject({ status: 'shell' })
    const status = await h.task([], { env })
    expect(status.io.out()).not.toContain('missing')
    expect(status.io.out()).not.toContain('setup')
  })

  it('without arca.json, run just runs the command', async () => {
    const h = harness()
    writeFileSync(join(h.dir, 'print.js'), PRINT)
    const { code, io } = await h.human(['run', '--', 'node', 'print.js'])
    expect(code).toBe(0)
    expect(io.err()).toContain('no arca.json found')
  })

  it('reports unknown commands and unknown profiles clearly', async () => {
    const h = project()
    expect((await h.human(['lst'])).io.err()).toContain('Did you mean `npx arca list`')
    // Hints use the project's package manager: `npx arca` fails under yarn Plug'n'Play.
    writeJson(join(h.dir, 'package.json'), { packageManager: 'yarn@4.18.1' })
    expect((await h.human(['lst'])).io.err()).toContain('Did you mean `yarn arca list`? Run `yarn arca help`.')
    const p = await h.human(['run', '--profile', 'staging', '--', 'node', 'print.js'])
    expect(p.code).toBe(2)
    expect(p.io.err()).toContain('profile "staging" (from --profile) isn\'t declared in arca.json. acme-web has one profile (default)')
  })

  it('an agent-run init scaffolds config but leaves the values to a human', async () => {
    const h = harness()
    writeJson(join(h.dir, 'package.json'), { name: 'app', scripts: { dev: 'vite' } })
    writeFileSync(join(h.dir, '.env'), `API_TOKEN=${STRIPE}\nVITE_TITLE=Hello\n`)
    const { code, io } = await h.agent(['init'])
    expect(code).toBe(0)
    expect(io.err()).toContain('Moving secret values into arca needs a human')
    expect(JSON.parse(readFileSync(join(h.dir, 'arca.json'), 'utf8')).vars).toEqual({ API_TOKEN: { required: true }, VITE_TITLE: { sensitive: false } })
    expect(JSON.parse(readFileSync(join(h.dir, 'package.json'), 'utf8')).scripts.dev).toBe('arca run -- vite')
    expect(existsSync(join(h.store, 'projects'))).toBe(false)
  })

  it('the policy can deny agents entirely', async () => {
    const h = project()
    await h.human(['setup'], { answers: { password: [STRIPE], confirm: [true] } })
    expect((await h.human(['policy', 'set', 'agent-run', 'deny'])).code).toBe(0)
    const pkgDir = h.dir
    writeJson(join(pkgDir, 'package.json'), { scripts: { dev: 'arca run -- node print.js' } })
    const r = await h.agent(['run', '--', 'node', 'print.js'], { env: { npm_lifecycle_event: 'dev', npm_lifecycle_script: 'arca run -- node print.js' } })
    expect(r.code).toBe(1)
    expect(r.io.err()).toContain('turned off secrets for AI agents')
    expect((await h.agent(['policy', 'set', 'agent-run', 'scripts'])).code).toBe(1)
  })

  it('export --format dotenv reads back unchanged, backslashes and all', async () => {
    const h = project()
    const values: Record<string, string> = {
      STRIPE_SECRET_KEY: String.raw`-----BEGIN KEY-----\nMIIEabc\n-----END KEY-----`,
      AUTH_SECRET: String.raw`C:\Users\me\it's "quoted"`,
      // Both quote kinds: double quotes, the one form that can't hold a literal backslash-n.
      PORT: "multi\nline 'with' `both`",
    }
    for (const [name, value] of Object.entries(values)) expect((await h.human(['set', name], { stdin: value })).code).toBe(0)
    expect((await h.human(['export', '--output', 'dump.env'])).code).toBe(0)
    const text = readFileSync(join(h.dir, 'dump.env'), 'utf8')
    const { parseEnv } = await import('../src/envfiles.js')
    const { parseEnv: nodeParseEnv } = await import('node:util')
    expect(parseEnv(text)).toEqual(values)
    // Node's parser too, for the values it can read back (it can't take double quotes with a \n inside).
    expect(nodeParseEnv(text)).toMatchObject({ STRIPE_SECRET_KEY: values.STRIPE_SECRET_KEY, AUTH_SECRET: values.AUTH_SECRET })
  })

  it('a value set while import waits for an answer is kept', async () => {
    const h = project()
    expect((await h.human(['set', 'STRIPE_SECRET_KEY'], { stdin: STRIPE })).code).toBe(0)
    writeFileSync(join(h.dir, 'new.env'), 'STRIPE_SECRET_KEY=sk_test_51NewNewNewNew999999\n')
    const io = fakeIO({ cwd: h.dir, env: cleanEnv({ ARCA_HOME: h.store, ARCA_PASSPHRASE: PASSPHRASE }), tty: true })
    // Another terminal stores a value while import asks whether to overwrite.
    io.prompts.confirm = async () => {
      expect((await h.human(['set', 'AUTH_SECRET'], { stdin: 'set-meanwhile-123456' })).code).toBe(0)
      return true
    }
    expect(await main(['import', 'new.env'], io), io.all()).toBe(0)
    expect((await h.human(['reveal', 'AUTH_SECRET'])).io.out().trim()).toBe('set-meanwhile-123456')
    expect((await h.human(['reveal', 'STRIPE_SECRET_KEY'])).io.out().trim()).toBe('sk_test_51NewNewNewNew999999')
  })

  it('doctor reports an invalid package.json instead of crashing', async () => {
    const h = project()
    writeFileSync(join(h.dir, 'package.json'), '{ not json')
    const { code, io } = await h.task(['doctor'])
    expect(code).toBe(1)
    expect(io.out()).toContain("package.json isn't valid JSON")
    expect(io.all()).not.toContain('unexpected error')
  })

  it('init --project-dir sets up that folder', async () => {
    const h = harness(tempDir())
    mkdirSync(join(h.dir, 'app'))
    writeJson(join(h.dir, 'app', 'package.json'), { name: 'app', scripts: { dev: 'next dev' } })
    expect((await h.agent(['init', '--project-dir', 'app'])).code).toBe(0)
    expect(existsSync(join(h.dir, 'app', 'arca.json'))).toBe(true)
    expect(existsSync(join(h.dir, 'arca.json'))).toBe(false)
    expect(JSON.parse(readFileSync(join(h.dir, 'app', 'package.json'), 'utf8')).scripts.dev).toBe('arca run -- next dev')
  })
})

void mkdirSync

describe('agent deny rules from init', () => {
  const settingsOf = (h: Harness) => JSON.parse(readFileSync(join(h.dir, '.claude', 'settings.json'), 'utf8'))

  it("an agent-run init in Claude Code adds them, for the project's package manager", async () => {
    const h = harness()
    writeJson(join(h.dir, 'package.json'), { name: 'app', packageManager: 'pnpm@10.0.0' })
    expect((await h.agent(['init'])).code).toBe(0)
    const deny: string[] = settingsOf(h).permissions.deny
    expect(deny).toEqual(expect.arrayContaining([
      'Bash(arca reveal *)', 'Bash(pnpm arca reveal *)', 'Bash(pnpm arca export *)', 'Bash(pnpm arca set *)', 'Bash(pnpm arca import *)',
      'PowerShell(pnpm arca reveal *)', 'Read(~/AppData/Local/arca/**)', 'Read(~/.local/share/arca/**)',
    ]))
    expect(deny.some((r) => r.includes('npx'))).toBe(false)
  })

  it('merges into existing settings, keeps their format, and adds nothing twice', async () => {
    const h = harness()
    writeJson(join(h.dir, 'package.json'), { name: 'app' })
    mkdirSync(join(h.dir, '.claude'))
    const original = { permissions: { allow: ['Bash(npm test)'], deny: ['Bash(git push *)', 'Bash(arca reveal *)'] }, model: 'opus' }
    writeFileSync(join(h.dir, '.claude', 'settings.json'), JSON.stringify(original, null, 4).replace(/\n/g, '\r\n') + '\r\n')
    const { code, io } = await h.human(['init'], { answers: { text: ['app'], confirm: [false, true] } }) // AGENTS.md: no, deny rules: yes
    expect(code).toBe(0)
    expect(io.err()).toContain('Added 17 deny rules to .claude/settings.json')
    const text = readFileSync(join(h.dir, '.claude', 'settings.json'), 'utf8')
    expect(text).toContain('\r\n    "permissions"')
    const settings = JSON.parse(text)
    expect(settings.model).toBe('opus')
    expect(settings.permissions.allow).toEqual(['Bash(npm test)'])
    expect(settings.permissions.deny.slice(0, 3)).toEqual(['Bash(git push *)', 'Bash(arca reveal *)', 'Bash(npx arca reveal *)'])
    expect(new Set(settings.permissions.deny).size).toBe(settings.permissions.deny.length)

    const again = await h.human(['init'], { answers: { confirm: [false] } }) // AGENTS.md: no
    expect(again.io.err()).toContain('Claude Code deny rules for arca are in .claude/settings.json')
    expect(readFileSync(join(h.dir, '.claude', 'settings.json'), 'utf8')).toBe(text)
  })

  it("leaves a settings file that isn't valid JSON alone, and says so", async () => {
    const h = harness()
    writeJson(join(h.dir, 'package.json'), { name: 'app' })
    mkdirSync(join(h.dir, '.claude'))
    const broken = '{ "permissions": { "deny": ["Bash(git push *)",] } }\n'
    writeFileSync(join(h.dir, '.claude', 'settings.json'), broken)
    const { code, io } = await h.agent(['init'])
    expect(code).toBe(0)
    expect(io.err()).toContain(".claude/settings.json isn't valid JSON, so Claude Code ignores it")
    expect(readFileSync(join(h.dir, '.claude', 'settings.json'), 'utf8')).toBe(broken)
  })

  it("an init Codex runs writes its rule file, and a rerun finds it current", async () => {
    const h = harness()
    writeJson(join(h.dir, 'package.json'), { name: 'app' })
    const { code, io } = await h.task(['init'], { env: { CODEX_THREAD_ID: 't-1' } })
    expect(code).toBe(0)
    expect(io.err()).toContain('Wrote .codex/rules/arca.rules')
    const rules = readFileSync(join(h.dir, '.codex', 'rules', 'arca.rules'), 'utf8')
    expect(rules).toBe(codexRules())
    expect(rules).toContain('pattern = [["npx", "pnpm", "yarn", "bun", "bunx"], "arca", ["reveal", "export", "set", "import"]]')
    expect(existsSync(join(h.dir, '.claude'))).toBe(false) // Codex isn't Claude Code
    const again = await h.task(['init'], { env: { CODEX_THREAD_ID: 't-1' } })
    expect(again.io.err()).toContain('Codex deny rules for arca are in .codex/rules/arca.rules')
  })

  it('asks once for every tool the project uses', async () => {
    const h = harness()
    writeJson(join(h.dir, 'package.json'), { name: 'app' })
    mkdirSync(join(h.dir, '.claude'))
    mkdirSync(join(h.dir, '.codex'))
    const { code, io } = await h.human(['init'], { answers: { text: ['app'], confirm: [false, true] } }) // AGENTS.md: no, deny rules: yes
    expect(code).toBe(0)
    expect(io.err()).toContain('Added 18 deny rules to .claude/settings.json')
    expect(io.err()).toContain('Wrote .codex/rules/arca.rules')
  })

  it("isn't offered where nothing points to Claude Code, and can be declined", async () => {
    const h = harness()
    writeJson(join(h.dir, 'package.json'), { name: 'app' })
    await h.human(['init'], { answers: { text: ['app'], confirm: [true] } }) // AGENTS.md only
    expect(existsSync(join(h.dir, '.claude'))).toBe(false)

    const h2 = harness()
    writeJson(join(h2.dir, 'package.json'), { name: 'app' })
    writeFileSync(join(h2.dir, 'CLAUDE.md'), '# Notes\n')
    const declined = await h2.human(['init'], { answers: { text: ['app'], confirm: [true, false] } }) // section: yes, deny rules: no
    expect(declined.code).toBe(0)
    expect(existsSync(join(h2.dir, '.claude'))).toBe(false)
  })
})

describe('init in a Cloudflare project', () => {
  const astroOnCloudflare = (h: Harness, scripts: Record<string, string>) => {
    writeJson(join(h.dir, 'package.json'), { name: 'cf-app', dependencies: { astro: '7.4.7', '@astrojs/cloudflare': '14.4.6' }, scripts })
    writeFileSync(join(h.dir, '.env'), `STRIPE_SECRET_KEY=${STRIPE}\nDATABASE_URL=${DB}\nPORT=4321\n`)
  }
  const WRANGLER = '{\n  // the Worker\n  "name": "cf-app",\n  "compatibility_date": "2026-11-01"\n}\n'

  it('declares the secrets in the Wrangler config and leaves the build unwrapped', async () => {
    const h = harness()
    astroOnCloudflare(h, { dev: 'astro dev', build: 'astro build', preview: 'astro preview' })
    writeFileSync(join(h.dir, 'wrangler.jsonc'), WRANGLER)
    const { code, io } = await h.agent(['init'])
    expect(code).toBe(0)
    const pkg = JSON.parse(readFileSync(join(h.dir, 'package.json'), 'utf8'))
    expect(pkg.scripts).toEqual({ dev: 'arca run -- astro dev', build: 'astro build', preview: 'arca run -- astro preview' })
    expect(io.err()).toContain('build: Cloudflare build, left alone')
    expect(io.err()).toContain('arca run -- astro preview')
    expect(readFileSync(join(h.dir, 'wrangler.jsonc'), 'utf8')).toBe(
      '{\n  // the Worker\n  "name": "cf-app",\n  "compatibility_date": "2026-11-01",\n  "secrets": { "required": ["STRIPE_SECRET_KEY", "DATABASE_URL"] }\n}\n',
    )
    expect(io.err()).toContain('Declared 2 secrets in wrangler.jsonc (secrets.required)')
    expect(io.all()).not.toContain(STRIPE)

    const again = await h.agent(['init'])
    expect(again.io.err()).toContain('wrangler.jsonc declares the secrets (secrets.required)')
  })

  it('declares only the names you pick, and warns about .dev.vars and env sections', async () => {
    const h = harness()
    astroOnCloudflare(h, { dev: 'astro dev', build: 'astro build' })
    writeFileSync(join(h.dir, 'wrangler.json'), '{ "name": "cf-app", "env": { "staging": {} } }\n')
    writeFileSync(join(h.dir, '.dev.vars'), 'OTHER=1\n')
    const { code, io } = await h.human(['init'], {
      answers: {
        text: ['cf-app'],
        // secrets, scripts to wrap (build isn't preselected), secrets to declare
        multiselect: [['STRIPE_SECRET_KEY', 'DATABASE_URL'], ['dev'], ['STRIPE_SECRET_KEY']],
        confirm: [false], // AGENTS.md
      },
    })
    expect(code).toBe(0)
    expect(JSON.parse(readFileSync(join(h.dir, 'wrangler.json'), 'utf8')).secrets).toEqual({ required: ['STRIPE_SECRET_KEY'] })
    expect(io.err()).toContain('Declared 1 secret in wrangler.json')
    expect(io.err()).toContain("env.staging doesn't inherit secrets")
    expect(io.err()).toContain(".dev.vars exists, so Wrangler reads only that file and ignores arca's values")
  })

  it('appends to wrangler.toml, and warns about a build that is already wrapped', async () => {
    const h = harness()
    astroOnCloudflare(h, { dev: 'arca run -- astro dev', build: 'arca run -- astro build' })
    writeFileSync(join(h.dir, 'wrangler.toml'), 'name = "cf-app"\n')
    const { code, io } = await h.agent(['init'])
    expect(code).toBe(0)
    expect(readFileSync(join(h.dir, 'wrangler.toml'), 'utf8')).toBe('name = "cf-app"\n\n[secrets]\nrequired = ["STRIPE_SECRET_KEY", "DATABASE_URL"]\n')
    expect(io.err()).toContain('build is wrapped with arca run: with the secrets declared, the Cloudflare Vite plugin copies them into dist as .dev.vars')
  })

  it("points to a Wrangler config when there's none, and leaves other projects alone", async () => {
    const h = harness()
    astroOnCloudflare(h, { dev: 'astro dev', build: 'astro build' })
    const { io } = await h.agent(['init'])
    expect(io.err()).toContain('No Wrangler config here. To pass arca\'s secrets to your Worker in dev, add "secrets": { "required": ["STRIPE_SECRET_KEY", "DATABASE_URL"] } to a wrangler.jsonc')

    const plain = harness()
    writeJson(join(plain.dir, 'package.json'), { name: 'app', dependencies: { astro: '7.4.7' }, scripts: { build: 'astro build' } })
    writeFileSync(join(plain.dir, '.env'), `STRIPE_SECRET_KEY=${STRIPE}\n`)
    const other = await plain.agent(['init'])
    expect(JSON.parse(readFileSync(join(plain.dir, 'package.json'), 'utf8')).scripts.build).toBe('arca run -- astro build')
    expect(other.io.err()).not.toMatch(/Wrangler|Cloudflare/)
  })
})

describe('version', () => {
  it('reports the version in package.json', async () => {
    const { version } = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { version: string }
    const { code, io } = await harness().human(['--version'])
    expect(code).toBe(0)
    expect(io.out()).toBe(`${version}\n`)
  })
})

describe('supported platforms', () => {
  // Windows and Linux are supported; macOS gets a warning, never a refusal.
  async function as(platform: NodeJS.Platform, args: string[]) {
    const h = harness()
    writeJson(join(h.dir, 'package.json'), { name: 'platform-test', scripts: { dev: 'node app.js' } })
    const io = fakeIO({ cwd: h.dir, env: cleanEnv({ ARCA_HOME: h.store, ARCA_PASSPHRASE: PASSPHRASE }) })
    const code = await main(args, { ...io, platform })
    return { code, all: io.all() }
  }

  it('doctor and init warn on macOS, and still work', async () => {
    const doctor = await as('darwin', ['doctor'])
    expect(doctor.all).toContain("macOS isn't supported yet: arca may work, but it isn't tested there.")
    expect(doctor.code).toBe((await as('linux', ['doctor'])).code) // a warning, not a problem
    const init = await as('darwin', ['init', '--yes'])
    expect(init.code).toBe(0)
    expect(init.all).toContain("macOS isn't supported yet")
  })

  it('Windows and Linux get no warning', async () => {
    for (const platform of ['win32', 'linux'] as const) {
      expect((await as(platform, ['doctor'])).all).not.toContain("isn't supported yet")
      expect((await as(platform, ['init', '--yes'])).all).not.toContain("isn't supported yet")
    }
  })
})
