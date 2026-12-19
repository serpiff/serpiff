// Wires `createOpener` to Orca: real child processes, the plugin's storage and settings.
// The command is `review.open` (contributes.commands); see opener.ts for what it does.

import type { OrcaWorkerApi } from 'orca/worker'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createOpener, OpenError, RunError, type Run, type ShowDialog } from './opener'
import { dialogArgs, OSASCRIPT } from './dialog'
import { redact } from './redact'

/** Runs `file` without a shell. Never forwards `err.message`: Node's own text holds the whole command line. */
export const execCommand = (
  file: string,
  args: readonly string[],
  { timeoutMs, signal, env }: { timeoutMs: number; signal?: AbortSignal; env?: Record<string, string | undefined> },
): ReturnType<Run> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new RunError('aborted'))
    execFile(
      file,
      args,
      { timeout: timeoutMs, killSignal: 'SIGKILL', signal, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', ...(env === undefined ? {} : { env }) },
      (err, stdout, stderr) => {
        if (err === null) return resolve({ code: 0, stdout, stderr })
        // The order matters: a child killed by the timeout or the signal has no numeric exit code, and an
        // aborted one is also `killed`.
        if (err.name === 'AbortError' || err.code === 'ABORT_ERR') return reject(new RunError('aborted'))
        if (err.killed) return reject(new RunError('timeout'))
        if (typeof err.code === 'number') return resolve({ code: err.code, stdout, stderr })
        if (err.code === 'ENOENT') return reject(new RunError('enoent'))
        reject(new RunError('failed'))
      },
    )
  })

/** What `serp` is run with: `SERPIFF_START_HIDDEN=1`, so that a serpiff it has to start shows no window (the tab is the Review; docs/design.md §107). */
export function envFor(cmd: Parameters<Run>[0], base: Record<string, string | undefined>): Record<string, string | undefined> | undefined {
  return cmd === 'orca' ? undefined : { ...base, SERPIFF_START_HIDDEN: '1' }
}

export const runProcess: Run = (cmd, args, options) => execCommand(cmd, args, { ...options, env: envFor(cmd, process.env) })

/** What `createDialog` needs of a child process (`spawn`'s result, replaceable in tests). */
export type DialogChild = {
  kill(signal?: string): boolean
  unref(): void
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown
}
export type Spawn = (file: string, args: readonly string[], options: { stdio: 'ignore'; detached: boolean }) => DialogChild

/** How long after the start the dialog's process must not have failed for it to count as shown. */
const DIALOG_SETTLE_MS = 1_000

/**
 * Shows dialogs with osascript, one at a time: it does not wait for the dialog to close (Orca cuts a command off after 30 s),
 * and the one still open from before is ended first, so they never pile up. It started that child itself; no other process is
 * touched. The child has no stdio and is detached, so a worker that stops leaves nothing that can break (the dialog closes
 * itself after 5 minutes). macOS only.
 */
export function createDialog(spawnFn: Spawn, platform: string, settleMs: number = DIALOG_SETTLE_MS): { show: ShowDialog; dispose(): void } {
  let current: DialogChild | null = null
  const ended = new WeakSet<DialogChild>()
  const end = (): void => {
    const child = current
    current = null
    if (child) ended.add(child)
    try {
      child?.kill()
    } catch {
      // Already gone.
    }
  }
  const show: ShowDialog = (spec) =>
    new Promise((resolve) => {
      if (platform !== 'darwin') return resolve(false)
      end()
      let child: DialogChild
      try {
        child = spawnFn(OSASCRIPT, dialogArgs(spec), { stdio: 'ignore', detached: true })
      } catch {
        return resolve(false)
      }
      current = child
      child.unref()
      let settled = false
      const done = (shown: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(shown)
      }
      const timer = setTimeout(() => done(true), settleMs)
      child.on('error', () => {
        if (current === child) current = null
        done(false)
      })
      child.on('exit', (code) => {
        if (current === child) current = null
        // One that this worker ended itself (for a newer dialog) did show.
        done(code === 0 || ended.has(child))
      })
    })
  return { show, dispose: end }
}

const realDialog = createDialog((file, args, options) => spawn(file, args, options), process.platform)

/** Orca calls this when the worker stops: the dialog of this worker goes with it. */
export function deactivate(): void {
  realDialog.dispose()
}

/** A storage key that is plain characters whatever the path holds. */
const storageKey = (path: string): string => `tab.${createHash('sha256').update(path).digest('hex').slice(0, 32)}`

/** `activate` with the way to run commands passed in, so that the tests can replace it. */
export function activateWith(
  orca: OrcaWorkerApi,
  run: Run,
  now: () => number = Date.now,
  platform: string = process.platform,
  dialog: ShowDialog = realDialog.show,
): void {
  const opener = createOpener({
    run,
    readStored: (path) => orca.storage.get(storageKey(path)),
    writeStored: (path, value) => orca.storage.set(storageKey(path), value),
    clearStored: (path) => orca.storage.delete(storageKey(path)),
    openMode: () => orca.settings.get('openMode'),
    log: (message) => orca.log(redact(message)),
    dialog,
    now,
    platform,
  })
  orca.commands.register('review.open', async (_args, context) => {
    try {
      return await opener.open(context.signal)
    } catch (e) {
      // `open` has logged its own errors and says only what is safe to show; anything else is described by its type.
      if (e instanceof OpenError) throw e
      const name = e instanceof Error ? e.name : typeof e
      orca.log(`Unexpected ${redact(name)}.`)
      throw new OpenError(`Unexpected error (${redact(name)}). See \`orca plugin logs\`.`)
    }
  })
}

export default function activate(orca: OrcaWorkerApi): void {
  activateWith(orca, runProcess)
}
