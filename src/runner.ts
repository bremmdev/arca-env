import { existsSync } from 'node:fs'
import { constants } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import spawn from 'cross-spawn'
import { ArcaError, EXIT_USAGE } from './errors.js'
import { summarizeFindings } from './leakguard.js'
import { Redactor, createMaskedWriter, needlesFor } from './redact.js'
import { banner, missingMessage } from './messages.js'
import { planRun } from './run-plan.js'
import type { Session } from './session.js'
import { arca } from './hint.js'

export interface RunOptions {
  command: string[]
  only?: string[]
  passthrough?: boolean
  noOverride?: boolean
}

export async function runCommand(s: Session, opts: RunOptions): Promise<number> {
  const { io, ctx } = s
  const command = opts.command
  if (command.length === 0) throw new ArcaError(`arca: nothing to run. Usage: ${arca()} run -- <command> [args…]`, EXIT_USAGE)
  if (s.project) s.warnConfig()

  const plan = await planRun(s, { env: io.env, command, only: opts.only, noOverride: opts.noOverride })
  switch (plan.kind) {
    case 'unchanged':
      if (plan.reason === 'no-project' && !ctx.ci) s.note(s.err('dim', `arca: no arca.json found, running without secrets. Set up arca with \`${arca()} init\`.`))
      return spawnChild(s, command, io.env, null)
    case 'refused':
      throw new ArcaError(plan.message)
    case 'no-vault':
      if (ctx.ci || opts.passthrough) {
        // CI, Vercel, Docker: no store here. Use the platform's env, and check it's complete.
        if (plan.missing.length) throw new ArcaError(missingMessage(s, plan.missing, true))
        banner(s, null, false)
        return spawnChild(s, command, plan.env, null)
      }
      if (plan.missingSecrets.length) throw new ArcaError(missingMessage(s, plan.missing, false))
      s.note(s.err('dim', `arca: no secrets stored for ${s.forWhom()} on this machine yet. Running without them.`))
      return spawnChild(s, command, plan.env, null)
    case 'inject': {
      if (plan.unknownOnly.length) s.note(s.err('yellow', `arca: --only names not stored in arca: ${plan.unknownOnly.join(', ')}`))
      if (plan.overridden.length && !opts.noOverride && !s.quiet) {
        const names = plan.overridden.join(', ')
        const verb = plan.overridden.length === 1 ? 'overrides a different value' : 'override different values'
        s.note(s.err('dim', `arca: ${names} from arca ${verb} inherited from your shell (use --no-override to keep the shell's).`))
      }
      if (plan.missing.length) throw new ArcaError(missingMessage(s, plan.missing, false))
      if (plan.findings.length && !s.quiet) s.note(s.err('yellow', summarizeFindings(plan.findings)))
      banner(s, plan.injectedSecrets.length, true)
      // The console guard reads values from the child's own env, by the names in ARCA_MASK.
      addConsoleGuard(plan.env)
      return spawnChild(s, command, plan.env, plan.mask.flatMap(needlesFor))
    }
  }
}

/**
 * Preloads the console guard into every Node process the command starts, so values are
 * masked before in-process console wrappers (e.g. dev tools that forward server logs to the
 * browser) can see them. The guard reads the names in ARCA_MASK and the values from its own env.
 */
export function addConsoleGuard(env: NodeJS.ProcessEnv, guardFile = defaultGuardFile()): void {
  if (!env.ARCA_MASK || !guardFile) return
  const flag = `--import=${pathToFileURL(guardFile).href}`
  const current = env.NODE_OPTIONS ?? ''
  if (!current.includes(flag)) env.NODE_OPTIONS = current ? `${current} ${flag}` : flag
}

function defaultGuardFile(): string | null {
  // dist/guard.mjs sits next to the bundled CLI. Running from source (tests) there is none.
  const file = fileURLToPath(new URL('./guard.mjs', import.meta.url))
  return existsSync(file) ? file : null
}

/** Spawns the command. With needles, stdout and stderr are piped through the masker. */
function spawnChild(s: Session, command: string[], env: NodeJS.ProcessEnv, needles: ReturnType<typeof needlesFor> | null): Promise<number> {
  const { io } = s
  const masked = needles !== null
  if (masked) forwardTerminalHints(s, env)
  const [file, ...args] = command as [string, ...string[]]
  // Unmasked runs (no secrets) inherit the terminal; tests pipe so they can read the output.
  const plain = io.childStdin === 'inherit' ? 'inherit' : 'pipe'
  const child = spawn(file, args, {
    env,
    cwd: io.cwd,
    shell: false,
    stdio: masked ? [io.childStdin, 'pipe', 'pipe'] : [io.childStdin, plain, plain],
  })

  return new Promise<number>((resolvePromise, reject) => {
    const writers: { end(): void }[] = []
    if (masked) {
      const out = createMaskedWriter(new Redactor(needles), (t) => io.stdout.write(t))
      const err = createMaskedWriter(new Redactor(needles), (t) => io.stderr.write(t))
      child.stdout!.on('data', (c: Buffer) => out.write(c))
      child.stderr!.on('data', (c: Buffer) => err.write(c))
      writers.push(out, err)
    } else if (io.childStdin === 'ignore') {
      // Tests: collect plain output through the IO object too.
      child.stdout?.on('data', (c: Buffer) => io.stdout.write(c.toString('utf8')))
      child.stderr?.on('data', (c: Buffer) => io.stderr.write(c.toString('utf8')))
    }

    const cleanups = io.handleSignals ? forwardSignals(child, io) : []
    child.on('error', (e: NodeJS.ErrnoException) => {
      cleanups.forEach((c) => c())
      if (e.code === 'ENOENT') reject(new ArcaError(`arca: command not found: ${file}`, 127))
      else reject(e)
    })
    child.on('close', (code, signal) => {
      cleanups.forEach((c) => c())
      for (const w of writers) w.end()
      if (code !== null) resolvePromise(code)
      else resolvePromise(128 + ((signal && constants.signals[signal]) || 1))
    })
  })
}

/** The child's output is a pipe, so tell it about colours and the terminal size. */
function forwardTerminalHints(s: Session, env: NodeJS.ProcessEnv): void {
  const { stdout } = s.io
  if (stdout.isTTY) {
    if (env.FORCE_COLOR === undefined && !env.NO_COLOR) {
      const depth = stdout.colorDepth ?? 4
      env.FORCE_COLOR = depth >= 24 ? '3' : depth >= 8 ? '2' : depth >= 4 ? '1' : '0'
    }
    if (stdout.columns && env.COLUMNS === undefined) env.COLUMNS = String(stdout.columns)
    if (stdout.rows && env.LINES === undefined) env.LINES = String(stdout.rows)
  }
}

function forwardSignals(child: ReturnType<typeof spawn>, io: Session['io']): (() => void)[] {
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
  if (process.platform === 'win32') signals.push('SIGBREAK')
  const cleanups: (() => void)[] = []
  for (const sig of signals) {
    const handler = () => {
      // Ctrl+C in a terminal already reaches the whole process group (and the whole
      // console on Windows). Forwarding it again would look like a second Ctrl+C.
      if (sig === 'SIGINT' && (io.stdinIsTTY || process.platform === 'win32')) return
      if (process.platform === 'win32' && sig !== 'SIGTERM') return
      try {
        child.kill(sig)
      } catch {
        // already gone
      }
    }
    process.on(sig, handler)
    cleanups.push(() => process.off(sig, handler))
  }
  return cleanups
}
