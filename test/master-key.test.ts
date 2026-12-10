import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MasterKey, type Backend } from '../src/master-key.js'
import { Store, emptyVault } from '../src/store.js'
import { PASSPHRASE, fakeIO, harness, memoryStorage, tempDir, writeJson, type Harness } from './helpers.js'

// The master key is unlocked once per command. Passphrase users type it once, however many
// vaults the command reads or writes. A fake prompt with no answers left throws
// "unexpected password prompt", which is how these tests count.

const API_KEY = 'sk_test_masterkey_4f2a9c1e'
const DB = 'postgres://app:mk-pass-333@localhost:5432/acme'
const DB_STAGING = 'postgres://app:mk-staging-444@db-staging.example.com:5432/acme'
const asked = { ARCA_PASSPHRASE: undefined }

function initProject(store?: string): Harness {
  const h = harness(tempDir(), store)
  writeJson(join(h.dir, 'package.json'), { name: 'acme', scripts: { dev: 'next dev' }, devDependencies: { next: '^16.0.0' } })
  writeFileSync(join(h.dir, '.env.local'), `DATABASE_URL=${DB}\nAPI_KEY=${API_KEY}\n`)
  writeFileSync(join(h.dir, '.env.staging'), `DATABASE_URL=${DB_STAGING}\nAPI_KEY=${API_KEY}\n`)
  return h
}
const initAnswers = { text: ['acme'], multiselect: [['DATABASE_URL', 'API_KEY'], ['dev']], confirm: [true, true] }

describe('a passphrase is asked once per command', () => {
  it('doctor', async () => {
    const h = harness()
    writeJson(join(h.dir, 'arca.json'), { id: 'arc_masterkeyaaaa', name: 'acme', vars: { API_KEY: { required: true } } })
    expect((await h.human(['set', 'API_KEY'], { stdin: API_KEY + '\n' })).code).toBe(0)
    const { io } = await h.human(['doctor'], { env: asked, answers: { password: [PASSPHRASE] } })
    expect(io.all()).not.toContain('unexpected password prompt')
    expect(io.out()).toContain('Master key found')
    expect(io.out()).toContain('1 secret stored')
    expect(io.out()).toContain('Agent policy')
  })

  it('init importing several profiles into an existing store', async () => {
    const h = initProject()
    const { code, io } = await h.human(['init'], { env: asked, answers: { ...initAnswers, password: [PASSPHRASE] } })
    expect(io.all()).not.toContain('unexpected password prompt')
    expect(code).toBe(0)
    expect(io.err()).toContain('Imported 3 secrets into arca (default: 2, staging: 1)')
    expect(io.err()).not.toContain('Master key created')
  })

  it('init creating the key: choose and repeat, then nothing more', async () => {
    const store = tempDir('arca-store-')
    writeFileSync(join(store, 'config.json'), JSON.stringify({ keychain: 'passphrase' }))
    const h = initProject(store)
    const { code, io } = await h.human(['init'], { env: asked, answers: { ...initAnswers, password: [PASSPHRASE, PASSPHRASE] } })
    expect(io.all()).not.toContain('unexpected password prompt')
    expect(code).toBe(0)
    expect(io.err()).toContain('Master key created in a passphrase-protected file')
    expect(io.err()).toContain('Imported 3 secrets into arca (default: 2, staging: 1)')
  })
})

describe("init with a master key it can't unlock", () => {
  it('says why the import failed, and finishes the rest of the setup', async () => {
    const h = initProject()
    const { code, io } = await h.human(['init'], { env: { ARCA_PASSPHRASE: 'not the passphrase' }, answers: initAnswers })
    expect(code).toBe(0)
    expect(io.err()).toContain("Couldn't import the secret values: wrong passphrase.")
    expect(io.err()).toContain('Fix that, then run:  npx arca import')
    expect(io.err()).not.toContain('needs a human')
    expect(io.err()).not.toContain('Imported')
    expect(JSON.parse(readFileSync(join(h.dir, 'package.json'), 'utf8')).scripts.dev).toBe('arca run -- next dev')
    expect(io.all()).not.toContain(API_KEY)
  })
})

// The rules behind the interface, with key storage in memory, so they run on every OS.

function procVersion(): string {
  try {
    return readFileSync('/proc/version', 'utf8')
  } catch {
    return ''
  }
}
const onWsl = /microsoft/i.test(procVersion())

function keys(o: { os?: ReturnType<typeof memoryStorage>; passphrase?: ReturnType<typeof memoryStorage>; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; store?: Store } = {}) {
  const store = o.store ?? new Store(tempDir('arca-store-'))
  const io = { ...fakeIO({ cwd: store.root, env: o.env ?? {} }), platform: o.platform ?? ('win32' as const) }
  const storages: Record<Backend, ReturnType<typeof memoryStorage>> = { os: o.os ?? memoryStorage(), passphrase: o.passphrase ?? memoryStorage() }
  return { store, io, storages, keys: new MasterKey(store, io, (b) => storages[b]) }
}

describe('MasterKey', () => {
  it('unlocks once, however many callers ask at the same time', async () => {
    const { keys: k, store, storages } = keys()
    const created = await k.unlockOrCreate()
    expect(k.created).toBe(true)
    const again = keys({ store, os: storages.os })
    const all = await Promise.all([again.keys.unlock(), again.keys.unlock(), again.keys.unlockOrCreate(), again.keys.status()])
    expect(all.slice(0, 3)).toEqual([created, created, created])
    expect(storages.os.reads).toBe(2) // once for create, once for the second command
    expect(again.keys.created).toBe(false)
  })

  it("doesn't keep a failure: the next call tries again", async () => {
    const os = memoryStorage()
    const { keys: k } = keys({ os })
    await expect(k.unlock()).rejects.toThrow('no master key found')
    os.key = Buffer.alloc(32, 7)
    expect(await k.unlock()).toEqual(os.key)
  })

  it.skipIf(onWsl)('Linux: a guessed Secret Service that fails gets a passphrase, with a note', async () => {
    const { keys: k, io, store, storages } = keys({ platform: 'linux', env: { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/x' }, os: memoryStorage({ fail: 'no such interface' }) })
    expect(k.backend).toBe('os')
    expect(await k.unlockOrCreate()).toEqual(storages.passphrase.key)
    expect(io.err()).toContain('no working Secret Service keyring (no such interface). Using a passphrase instead.')
    expect(store.readGlobalConfig().keychain).toBe('passphrase')
    expect(k.backend).toBe('passphrase')
  })

  it('a chosen OS keychain that fails is an error, not a fallback', async () => {
    const { keys: k, store } = keys({ platform: 'linux', env: { ARCA_KEYCHAIN: 'os' }, os: memoryStorage({ fail: 'locked' }) })
    await expect(k.unlockOrCreate()).rejects.toThrow('locked')
    expect(store.readGlobalConfig().keychain).toBeUndefined()
  })

  it('never creates a new key over vaults it can no longer decrypt', async () => {
    const first = keys()
    first.store.writeVault(await first.keys.unlockOrCreate(), 'arc_masterkeyaaaa', 'default', emptyVault())
    const lost = keys({ store: first.store })
    await expect(lost.keys.unlockOrCreate()).rejects.toThrow('the master key is missing from your keychain, but encrypted vaults exist')
    expect((await lost.keys.status()).key).toBe('lost')
  })

  it('status: none, found, or the problem', async () => {
    expect(await keys().keys.status()).toEqual({ backend: 'os', key: 'none', remembered: null })
    const { keys: k } = keys()
    await k.unlockOrCreate()
    expect((await k.status()).key).toBe('found')
    const broken = keys({ env: { ARCA_KEYCHAIN: 'passphrase' }, passphrase: memoryStorage({ fail: 'arca: wrong passphrase.' }) })
    expect(await broken.keys.status()).toEqual({ backend: 'passphrase', key: { problem: 'wrong passphrase.' }, remembered: null })
  })
})
