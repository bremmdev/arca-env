import { readFileSync } from 'node:fs'
import { newMasterKey } from './crypto.js'
import { ArcaError } from './errors.js'
import { arca } from './hint.js'
import type { IO } from './io.js'
import { osKeychain, passphraseFile } from './keychain.js'
import type { Store } from './store.js'

// One random master key per store encrypts every vault. It's unlocked at most once per
// command: a passphrase is typed once, however many vaults the command reads or writes.

export type Backend = 'os' | 'passphrase'

/** Where the master key is kept. The OS keychain and a passphrase-protected file in production. */
export interface KeyStorage {
  /** The stored key, or null when there is none yet. May ask for the passphrase. */
  read(): Promise<Buffer | null>
  /** Keeps a new key. May ask for a new passphrase. */
  write(key: Buffer): Promise<void>
  /** Passphrase mode: until when a typed passphrase is remembered, 'off', why it can't be, or null. */
  remembered?(): Promise<number | 'off' | { problem: string } | null>
}

export interface KeyStatus {
  backend: Backend
  /** `none`: no key and no vaults yet. `lost`: no key, but vaults exist. */
  key: 'found' | 'none' | 'lost' | { problem: string }
  remembered: number | 'off' | { problem: string } | null
}

/** The backend this store was created with, or the one ARCA_KEYCHAIN asks for. */
function configuredBackend(store: Store, io: IO): Backend | undefined {
  const configured = store.readGlobalConfig().keychain ?? io.env.ARCA_KEYCHAIN
  return configured === 'os' || configured === 'passphrase' ? configured : undefined
}

export function chooseBackend(store: Store, io: IO): Backend {
  const configured = configuredBackend(store, io)
  if (configured) return configured
  if (io.platform === 'linux') {
    const wsl = Boolean(io.env.WSL_DISTRO_NAME) || readSafe('/proc/version').toLowerCase().includes('microsoft')
    if (wsl || !io.env.DBUS_SESSION_BUS_ADDRESS) return 'passphrase'
  }
  return 'os'
}

function readSafe(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

export class MasterKey {
  /** Whether this command created the key. */
  created = false
  private key: Promise<Buffer | null> | null = null

  constructor(
    private readonly store: Store,
    private readonly io: IO,
    private readonly storage: (backend: Backend) => KeyStorage = (b) => (b === 'os' ? osKeychain(store, io) : passphraseFile(store, io)),
  ) {}

  get backend(): Backend {
    return chooseBackend(this.store, this.io)
  }

  /** The key, to read vaults. Fails with a clear message when there is none. */
  async unlock(): Promise<Buffer> {
    const key = await this.find()
    if (key) return key
    throw new ArcaError(
      'arca: no master key found, so the stored secrets cannot be decrypted.\n' + `  Store: ${this.store.root}\n  Run \`${arca()} doctor\` for details.`,
    )
  }

  /** The key, to write vaults: created on the first write. */
  async unlockOrCreate(): Promise<Buffer> {
    return (await this.find()) ?? (await this.remember(this.create()))
  }

  /** For `doctor`. Unlocks the key when it can, so the rest of the command doesn't ask again. */
  async status(): Promise<KeyStatus> {
    const backend = this.backend
    let key: KeyStatus['key']
    try {
      key = (await this.find()) ? 'found' : this.store.hasAnyVault() ? 'lost' : 'none'
    } catch (e) {
      key = { problem: (e as Error).message.replace(/^arca: /, '') }
    }
    return { backend, key, remembered: (await this.storage(backend).remembered?.()) ?? null }
  }

  /** On Linux before the first key, 'os' is a guess from D-Bus being there. */
  private guessing(backend: Backend): boolean {
    return backend === 'os' && this.io.platform === 'linux' && configuredBackend(this.store, this.io) === undefined
  }

  private find(): Promise<Buffer | null> {
    return this.key ?? this.remember(this.read())
  }

  /** Shares one unlock between callers. Nothing found, or a failure, isn't kept: the next call tries again. */
  private remember<T extends Buffer | null>(pending: Promise<T>): Promise<T> {
    const settled = pending.then(
      (key) => {
        if (!key) this.key = null
        return key
      },
      (e: unknown) => {
        this.key = null
        throw e
      },
    )
    this.key = settled
    return settled
  }

  private async read(): Promise<Buffer | null> {
    const backend = this.backend
    try {
      return await this.storage(backend).read()
    } catch (e) {
      // A guessed Secret Service that doesn't work gets a passphrase on the first write, not an error.
      if (this.guessing(backend)) return null
      throw e
    }
  }

  private async create(): Promise<Buffer> {
    if (this.store.hasAnyVault()) {
      throw new ArcaError(
        'arca: the master key is missing from your keychain, but encrypted vaults exist in\n' +
          `  ${this.store.root}\n` +
          'Without the key they cannot be decrypted. Restore the keychain entry, or delete that folder to start over.',
      )
    }
    const backend = this.backend
    if (!this.guessing(backend)) return this.keep(backend)
    try {
      return await this.keep('os')
    } catch (e) {
      const reason = (e as Error).message.replace(/^arca: /, '').split('\n')[0]
      this.io.stderr.write(`arca: no working Secret Service keyring (${reason}). Using a passphrase instead.\n`)
      return this.keep('passphrase')
    }
  }

  private async keep(backend: Backend): Promise<Buffer> {
    const fresh = newMasterKey()
    await this.storage(backend).write(fresh)
    this.store.writeGlobalConfig({ ...this.store.readGlobalConfig(), keychain: backend })
    this.created = true
    return fresh
  }
}
