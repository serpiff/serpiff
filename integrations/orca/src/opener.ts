// The pure part of the plugin: what `review.open` does, with the child processes, storage, settings and
// log passed in so that the tests can replace them. `worker.ts` only wires these to Orca.
//
// Nothing here puts a URL, a token or a command line into an error message, the log or the dialog: the
// messages are fixed sentences, plus text from a child process that has been through `redact`.
//
// Where a message goes (Orca 1.4.258 and 1.4.311 show a command's result only when it is run from the plugin's page in
// Settings; from the command palette and the status bar a returned string is dropped and a thrown error is always
// "could not run the plugin command"): a failure or a notice is shown in a macOS dialog (dialog.ts). When the dialog
// cannot be shown, a notice is returned and a failure is thrown, so that the Settings page still shows the text.

import { redact, scrub } from './redact'
import type { DialogSpec } from './dialog'

/** The serp inside the app that scripts/install.sh puts in /Applications (the installer does not change the PATH). */
export const APP_SERP = '/Applications/serpiff.app/Contents/MacOS/serp'
type Tool = 'serp' | 'orca'
export type Cmd = Tool | typeof APP_SERP
export type RunResult = { code: number; stdout: string; stderr: string }
export type RunOptions = { timeoutMs: number; signal?: AbortSignal }
/** Runs `cmd` without a shell. Resolves with the exit code (also when it is not 0); rejects with a `RunError`. */
export type Run = (cmd: Cmd, args: readonly string[], options: RunOptions) => Promise<RunResult>

export class RunError extends Error {
  constructor(readonly kind: 'enoent' | 'timeout' | 'aborted' | 'failed') {
    super(kind)
  }
}

/** The command to install serpiff, shown (never run) when `serp` cannot be found: the text before it, and after it. */
export type InstallHint = { before: string; command: string; after: string }

/** An error whose message is safe to show: it is what Orca prints for a failed command. */
export class OpenError extends Error {
  constructor(
    message: string,
    /** For a message that holds a command to copy: the same message in three parts (`message` is the whole). */
    readonly install?: InstallHint,
  ) {
    super(message)
  }
}

/** The command ran out of time or was cancelled: nothing may go on after it, not even a fallback. */
class StopError extends OpenError {}

/** Cancelled by Orca (or the person): nobody is waiting for an answer, so no dialog is shown either. */
class CancelledError extends StopError {}

/** A failure that `orca` reported as JSON on stdout. */
class OrcaFailure extends OpenError {
  constructor(
    readonly orcaCode: string,
    message: string,
  ) {
    super(message)
  }
}

/** Shows the dialog without waiting for it to close. Resolves with whether it came up (see worker.ts). */
export type ShowDialog = (spec: DialogSpec) => Promise<boolean>

/** `session` is the id of the session last opened in the tab; absent in values an older version wrote. */
export type OpenMode = 'split-right' | 'full'
/** `mode`: how the tab was opened (absent in values an older version wrote). */
export type Stored = { pageId: string; origin: string; session?: string; mode?: OpenMode }

export type Deps = {
  run: Run
  /** `null` when nothing is stored; may reject. */
  readStored: (path: string) => Promise<unknown>
  writeStored: (path: string, value: Stored) => Promise<void>
  clearStored: (path: string) => Promise<void>
  openMode: () => Promise<unknown>
  log: (message: string) => void
  /** Shows a failure or a notice in a dialog. */
  dialog: ShowDialog
  /** The clock (ms), replaceable in tests. */
  now: () => number
  /** `process.platform` of the worker, replaceable in tests. */
  platform: string
}

/** Orca (1.4.258) cuts a worker command off after 30 s and the limit cannot be changed, so the whole command gets less. */
const COMMAND_BUDGET_MS = 25_000
/** `tab create` cut off half way leaves a tab nobody remembers, and the next run makes a second one. */
const CREATE_MIN_MS = 5_000
const TIMEOUT_MESSAGE =
  'It did not finish in time. serpiff may still be starting up; wait a moment and run the command again.'

const ORCA_MISSING_MESSAGE =
  "Could not find `orca`. Make sure orca is installed and on the PATH that Orca's plugin worker gets from your login shell."
/** The install command is the one in docs/usage.md and on the site. It is only shown, never run. */
export const INSTALL_COMMAND = 'gh release download -R serpiff/serpiff -p install.sh -O - | sh'
const SERP_NOT_MAC_MESSAGE =
  'Could not find `serp`. serpiff runs only on Macs with Apple Silicon, so this plugin cannot be used on this computer.'
const SERP_MISSING_HINT: InstallHint = {
  before: [
    "Could not find `serp`: it is neither on the PATH that Orca's plugin worker gets from your login shell nor in /Applications/serpiff.app, so serpiff is probably not installed. serpiff runs only on Macs with Apple Silicon.",
    'To install serpiff, run this in a terminal (you must be logged in with the GitHub CLI):',
  ].join('\n'),
  command: INSTALL_COMMAND,
  after: 'If you installed serpiff somewhere else, put `serp` on the PATH of your login shell.',
}
const SERP_MISSING_MESSAGE = [SERP_MISSING_HINT.before, SERP_MISSING_HINT.command, SERP_MISSING_HINT.after].join('\n')
const DETACHED_MESSAGE =
  'This workspace is on a detached HEAD, so it has no branch to review. Run this command in a workspace that has a branch.'

/** What one run of the command carries: its cancel signal and the time at which it must be over. */
type Ctx = {
  signal?: AbortSignal
  deadline: number
  /** When the command was received (ms), for the focus check of the close. */
  startedAt: number
  /** What the page of the remembered tab said to `prepareHide` this run (it is alive and connected, or not), so `status` is not asked again. */
  known?: { pageId: string; status: 'connected' | 'disconnected' | 'unsupported' }
  /** The serp this run found (on the PATH or in the app); every later call of the run uses it. */
  serp?: Cmd
}
const NOT_FOUND = 'browser_tab_not_found'

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

type Tab = { browserPageId?: string; url?: string; loadError?: unknown; active?: boolean }

export function createOpener(deps: Deps): { open(signal?: AbortSignal): Promise<string> } {
  const { run } = deps
  const red = (text: string): string => redact(text, secrets)
  const log = (message: string): void => deps.log(scrub(message, secrets))
  /** Workspaces (by path) whose open is in progress. */
  const busy = new Set<string>()
  /** page id -> "origin + token" of the URL this worker loaded into that page since it started. */
  const loaded = new Map<string, string>()

  /** One try of a program. Raw `RunError`s come out; only running out of time is turned into an `OpenError` here. */
  async function attempt(file: Cmd, args: readonly string[], c: Ctx): Promise<RunResult> {
    const remaining = c.deadline - deps.now()
    if (remaining <= 0) throw new StopError(TIMEOUT_MESSAGE)
    return await run(file, args, { timeoutMs: remaining, signal: c.signal })
  }

  /**
   * `serp` from the PATH first; only when it is not found (ENOENT, nothing else) and this is macOS, the serp in
   * /Applications/serpiff.app. Whichever was found is used for the rest of this run.
   */
  async function attemptSerp(args: readonly string[], c: Ctx): Promise<RunResult> {
    if (c.serp !== undefined) return await attempt(c.serp, args, c)
    try {
      const r = await attempt('serp', args, c)
      c.serp = 'serp'
      return r
    } catch (e) {
      if (!(e instanceof RunError && e.kind === 'enoent') || deps.platform !== 'darwin') throw e
    }
    const r = await attempt(APP_SERP, args, c)
    c.serp = APP_SERP
    return r
  }

  async function exec(cmd: Tool, args: readonly string[], c: Ctx): Promise<RunResult> {
    try {
      return cmd === 'serp' ? await attemptSerp(args, c) : await attempt(cmd, args, c)
    } catch (e) {
      if (e instanceof OpenError) throw e
      const kind = e instanceof RunError ? e.kind : 'failed'
      if (kind === 'enoent') {
        if (cmd !== 'serp') throw new OpenError(ORCA_MISSING_MESSAGE)
        // The installer fails off macOS, so the install command would only mislead there.
        throw deps.platform === 'darwin' ? new OpenError(SERP_MISSING_MESSAGE, SERP_MISSING_HINT) : new OpenError(SERP_NOT_MAC_MESSAGE)
      }
      if (kind === 'timeout') throw new StopError(TIMEOUT_MESSAGE)
      if (kind === 'aborted') throw new CancelledError('Cancelled.')
      throw new OpenError(`Could not run \`${cmd}\`.`)
    }
  }

  /** `orca … --json`: the failure is exit 1 with `{ ok: false, error: { code, message } }` on stdout. */
  async function orca(what: string, args: readonly string[], c: Ctx): Promise<unknown> {
    const out = await exec('orca', [...args, '--json'], c)
    let body: unknown
    try {
      body = JSON.parse(out.stdout)
    } catch {
      body = undefined
    }
    if (isObject(body) && body.ok === true) return body.result
    if (isObject(body) && body.ok === false && isObject(body.error)) {
      const rawCode = str(body.error.code)
      const code = rawCode !== undefined && /^[a-z0-9_.-]{1,64}$/i.test(rawCode) ? rawCode : 'unknown'
      const message = str(body.error.message)
      throw new OrcaFailure(code, `\`orca ${what}\` failed (${code})${message ? `: ${red(message)}` : '.'}`)
    }
    throw new OrcaFailure('unknown', `\`orca ${what}\` failed (exit ${out.code}) with an output that was not understood.`)
  }

  /** `detached`: a git workspace with no branch (`branch` is an empty string in `orca worktree ps`). */
  type Workspace = { path: string; detached: boolean }

  async function activeWorkspace(c: Ctx): Promise<Workspace> {
    // `--limit` is there because the default page can cut the list before the active one.
    const result = await orca('worktree ps', ['worktree', 'ps', '--limit', '10000'], c)
    const list = isObject(result) && Array.isArray(result.worktrees) ? result.worktrees : []
    const active = list.filter((w): w is Json => isObject(w) && w.isActive === true)
    if (active.length === 0) throw new OpenError('Orca has no active workspace. Select a workspace and try again.')
    if (active.length > 1) throw new OpenError('Orca reports more than one active workspace, so it is not clear which to open.')
    const w = active[0]
    if (w.hostId !== 'local') {
      throw new OpenError('This plugin supports only workspaces on this Mac (not remote or SSH workspaces).')
    }
    const path = str(w.path)
    if (path === undefined) throw new OpenError('Orca did not report the path of the active workspace.')
    return { path, detached: w.workspaceKind === 'git' && w.branch === '' }
  }

  type Session = { id: string; develop: boolean; kind: string }

  function parseSession(stdout: string): Session {
    let body: unknown
    try {
      body = JSON.parse(stdout)
    } catch {
      body = undefined
    }
    const idRaw = isObject(body) ? body.id : undefined
    const id = typeof idRaw === 'number' || typeof idRaw === 'string' ? String(idRaw) : ''
    if (!/^\d+$/.test(id)) throw new OpenError('`serp session add` printed something this plugin does not understand. Update serpiff.')
    const kind = isObject(body) && isObject(body.kind) ? str(body.kind.type) : undefined
    return { id, develop: isObject(body) && body.develop === true, kind: kind ?? '' }
  }

  function serpFailed(what: string, r: RunResult): OpenError {
    const reason = red(r.stderr)
    return new OpenError(`\`serp ${what}\` failed (exit ${r.code})${reason ? `: ${reason}` : '.'}`)
  }

  /** The session to open, or a sentence to show instead (a Develop worktree where no PR was found). */
  async function findSession(
    { path, detached }: Workspace,
    c: Ctx,
  ): Promise<{ id: string; note: string } | { notice: string; reason: string }> {
    const first = await exec('serp', ['session', 'add', path, '--json'], c)
    if (first.code === 1 && detached) {
      // serp's own sentence comes in more than one language, so it is not matched: this is only a guess at why it failed.
      const reason = red(first.stderr)
      throw new OpenError(DETACHED_MESSAGE + (reason ? ` serp said: ${reason}` : ''))
    }
    if (first.code !== 0) throw serpFailed('session add', first)
    let session = parseSession(first.stdout)
    let note = red(first.stderr)
    if (session.develop && session.kind === 'local_branch') {
      // Without `--type pr`, serp returns the Develop branch's session without asking for a PR.
      const again = await exec('serp', ['session', 'add', path, '--type', 'pr', '--json'], c)
      if (again.code === 1) {
        const reason = red(again.stderr)
        return {
          reason,
          notice:
            'No open pull request was found for this Develop workspace, so there is no Review to open. ' +
            'The changes before a pull request are in Develop in the serpiff app.' +
            (reason ? ` serp said: ${reason}` : ''),
        }
      }
      if (again.code !== 0) throw serpFailed('session add --type pr', again)
      session = parseSession(again.stdout)
      note = red(again.stderr)
    }
    return { id: session.id, note }
  }

  async function sessionUrl(id: string, c: Ctx): Promise<URL> {
    const r = await exec('serp', ['session', 'url', id, '--type', 'id', '--review-only'], c)
    if (r.code === 2) {
      throw new OpenError('This serp is too old to print a session URL (`serp session url`). Update serpiff and try again.')
    }
    if (r.code !== 0) throw serpFailed('session url', r)
    const line = r.stdout.trim().split('\n')[0]?.trim() ?? ''
    let url: URL | undefined
    try {
      url = new URL(line)
    } catch {
      url = undefined
    }
    if (url === undefined || url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      throw new OpenError('`serp session url` did not print a URL to the local serpiff. Update serpiff and try again.')
    }
    return url
  }

  /** Token values seen so far (and their URL-encoded forms): replaced wherever text leaves this module. */
  const secrets: string[] = []
  const know = (token: string | null): void => {
    if (token && !secrets.includes(token)) secrets.push(token)
  }
  const safe = (text: string): string => scrub(text, secrets)

  /** What this worker loaded into a page: where, with which token, and which session. */
  const fingerprint = (url: URL, session: string): string => `${url.origin}\n${url.searchParams.get('token') ?? ''}\n${session}`
  const originOf = (url: string | undefined): string | undefined => {
    try {
      return url === undefined ? undefined : new URL(url).origin
    } catch {
      return undefined
    }
  }

  async function stored(path: string): Promise<Stored | null> {
    try {
      const v = await deps.readStored(path)
      if (isObject(v) && str(v.pageId) !== undefined && str(v.origin) !== undefined) {
        const session = typeof v.session === 'string' && /^\d+$/.test(v.session) ? v.session : undefined
        const mode = v.mode === 'full' || v.mode === 'split-right' ? v.mode : undefined
        return { pageId: v.pageId as string, origin: v.origin as string, session, ...(mode === undefined ? {} : { mode }) }
      }
    } catch {
      // A store that cannot be read is the same as nothing remembered.
    }
    return null
  }

  async function remember(path: string, value: Stored): Promise<void> {
    try {
      await deps.writeStored(path, value)
    } catch {
      log('Could not save the tab id.')
    }
  }

  async function forget(path: string): Promise<void> {
    try {
      await deps.clearStored(path)
    } catch {
      // Overwritten at the next open at the latest.
    }
  }

  async function listTabs(path: string, c: Ctx): Promise<Tab[]> {
    const result = await orca('tab list', ['tab', 'list', '--worktree', `path:${path}`], c)
    const tabs = isObject(result) && Array.isArray(result.tabs) ? result.tabs : []
    return tabs.filter(isObject).map((t) => ({
      browserPageId: str(t.browserPageId),
      url: str(t.url),
      loadError: t.loadError,
      active: t.active === true,
    }))
  }

  const target = (path: string) => ['--worktree', `path:${path}`]

  /** How long the page may take to answer an `eval`. A page that hangs must not keep the tab from being switched to. */
  const PAGE_ASK_MS = 3_000

  /**
   * Evaluates `expression` in the remembered tab and returns the page's answer, or undefined when there is none to use: the
   * evaluation failed or ran past PAGE_ASK_MS, or the answer came from another origin than `origin`. The command's own
   * time running out, and a cancel, still stop the command.
   */
  async function askPage(path: string, pageId: string, origin: string, expression: string, c: Ctx): Promise<string | undefined> {
    const capped = deps.now() + PAGE_ASK_MS < c.deadline
    const within: Ctx = capped ? { ...c, deadline: deps.now() + PAGE_ASK_MS } : c
    let out: unknown
    try {
      out = await orca('eval', ['eval', '--page', pageId, ...target(path), '--expression', expression], within)
    } catch (e) {
      if (e instanceof CancelledError || c.signal?.aborted) throw e
      if (e instanceof StopError) {
        if (capped) return undefined
        throw e
      }
      if (e instanceof OpenError) return undefined
      throw e
    }
    // `origin` is printed as a URL (`http://127.0.0.1:3939/`, with the slash: Orca 1.4.311).
    return isObject(out) && originOf(str(out.origin)) === origin ? str(out.result) : undefined
  }

  const statusExpression =
    "(typeof window.__serpiffReview === 'object' && window.__serpiffReview !== null && typeof window.__serpiffReview.status === 'function') ? window.__serpiffReview.status() : 'unsupported'"

  /**
   * Whether the tab may be switched to as it is, instead of reloaded with `goto`. The worker forgets what it loaded when it
   * stops (Orca stops an idle one), and a reload would throw away the page's unsent text and its place. So the page is asked
   * (`status`): the same session and connected or with unsent text: keep; another session with unsent text: keep (the text
   * first); anything else, and no answer: reload. A `prepareHide` answer of "unfocused" already said the page is connected.
   */
  async function pageKeeps(path: string, mine: Stored, origin: string, session: string, c: Ctx): Promise<boolean> {
    const sameSession = mine.session === session
    let status: string | undefined
    if (c.known?.pageId === mine.pageId) {
      status = c.known.status
      if (status === 'connected' && !sameSession) status = await askPage(path, mine.pageId, origin, statusExpression, c)
    } else {
      status = await askPage(path, mine.pageId, origin, statusExpression, c)
    }
    if (status === 'draft') return true
    return status === 'connected' && sameSession
  }

  /** The remembered tab, switched to (and reloaded if its page may have lost the token). Null if it can't be used. */
  async function reuse(path: string, url: URL, session: string, c: Ctx): Promise<'switched' | 'reloaded' | null> {
    const mine = await stored(path)
    if (mine === null) return null
    const tab = (await listTabs(path, c)).find((t) => t.browserPageId === mine.pageId)
    // After a `goto` that worked and a `switch` that did not, the tab is at the new origin and the store still has the old one.
    const at = originOf(tab?.url)
    if (tab === undefined || (at !== mine.origin && at !== url.origin)) return null
    const fp = fingerprint(url, session)
    let same = loaded.get(mine.pageId) === fp && !tab.loadError
    // Only a page at the serpiff it is still on, without a load error, can be alive: otherwise there is nothing to ask.
    const kept = !same && !tab.loadError && at === url.origin && (await pageKeeps(path, mine, at, session, c))
    if (kept) same = true
    try {
      if (!same) await orca('goto', ['goto', '--page', mine.pageId, ...target(path), '--url', url.href], c)
      await orca('tab switch', ['tab', 'switch', '--page', mine.pageId, ...target(path), '--focus'], c)
    } catch (e) {
      if (e instanceof OrcaFailure && e.orcaCode === NOT_FOUND) return null
      throw e
    }
    // A tab kept for its unsent text still shows its old session: nothing says otherwise.
    if (kept && mine.session !== session) return 'switched'
    loaded.set(mine.pageId, fp)
    if (mine.origin !== url.origin || mine.session !== session) await remember(path, { ...mine, origin: url.origin, session })
    return same ? 'switched' : 'reloaded'
  }

  async function create(path: string, url: URL, session: string, mode: OpenMode, c: Ctx): Promise<void> {
    if (c.deadline - deps.now() < CREATE_MIN_MS) throw new StopError(TIMEOUT_MESSAGE)
    let before: Set<string> | null = null
    try {
      before = new Set((await listTabs(path, c)).flatMap((t) => (t.browserPageId ? [t.browserPageId] : [])))
    } catch (e) {
      if (c.signal?.aborted) throw e
    }
    if (c.deadline - deps.now() < CREATE_MIN_MS) throw new StopError(TIMEOUT_MESSAGE)
    const args = ['tab', 'create', '--url', url.href, ...target(path), ...(mode === 'split-right' ? ['--split', 'right'] : [])]
    const result = await orca('tab create', args, c)
    let pageId = isObject(result) ? str(result.browserPageId) : undefined
    if (pageId === undefined && before !== null) {
      try {
        const added = (await listTabs(path, c)).filter((t) => t.browserPageId && !before.has(t.browserPageId))
        if (added.length === 1) pageId = added[0].browserPageId
      } catch (e) {
        if (c.signal?.aborted) throw e
      }
    }
    if (pageId === undefined) {
      // Opened, but nothing to remember it by: the next open creates another tab.
      await forget(path)
      log('Opened a tab but could not find its id.')
      return
    }
    loaded.set(pageId, fingerprint(url, session))
    await remember(path, { pageId, origin: url.origin, session, mode })
  }

  async function openMode(): Promise<OpenMode> {
    try {
      return (await deps.openMode()) === 'full' ? 'full' : 'split-right'
    } catch {
      return 'split-right'
    }
  }

  /**
   * A Develop workspace where `serp` found no PR (exit 1: none, merged, or GitHub could not be asked): if the tab opened
   * before is still there, show it again with the reason. Null when there is nothing to show; no tab is ever created.
   */
  async function lastTab(path: string, reason: string, c: Ctx): Promise<string | null> {
    const mine = await stored(path)
    if (mine === null || mine.session === undefined) return null
    try {
      if (!(await listTabs(path, c)).some((t) => t.browserPageId === mine.pageId)) return null
      const url = await sessionUrl(mine.session, c)
      know(url.searchParams.get('token'))
      const reused = await reuse(path, url, mine.session, c)
      if (reused === null) return null
      const said = reason ? ` serp said: ${reason}` : ''
      return (reused === 'switched' ? 'Switched to the serpiff Review tab.' : 'Reopened the serpiff Review in its tab.') + said
    } catch (e) {
      if (e instanceof StopError || c.signal?.aborted) throw e
      return null
    }
  }

  /** `notice`: there is no Review to open (not an error); the text is for the person. Otherwise a Review was opened. */
  type Done = { text: string; notice: boolean }

  /** The page's own answer to "may I close you?": `window.__serpiffReview.prepareHide` (a Review-only tab has it; others do not). */
  const prepareExpression = (focusedSince: number | null): string =>
    `(typeof window.__serpiffReview === 'object' && window.__serpiffReview !== null && typeof window.__serpiffReview.prepareHide === 'function') ? window.__serpiffReview.prepareHide({ focusedSince: ${focusedSince === null ? 'null' : String(Math.trunc(focusedSince))} }) : 'unsupported'`
  /** How far before the command the focus may have left the page: pressing the button takes it away, and the worker may start slowly. */
  const FOCUS_GRACE_MS = 3_000

  /**
   * Running the command again closes the Review tab it opened (it comes back at the same place when opened again). Decided before
   * `serp` is asked anything, and with no `orca` call at all when no tab is remembered. Null: go on and open, switch or reload.
   */
  async function tryClose(path: string, c: Ctx): Promise<string | null> {
    const mine = await stored(path)
    if (mine === null) return null
    let mode: OpenMode
    try {
      const tab = (await listTabs(path, c)).find((t) => t.browserPageId === mine.pageId)
      // The tab is the remembered one, still at the remembered origin, last used in the browser, and loaded.
      if (tab === undefined || originOf(tab.url) !== mine.origin || tab.active !== true || tab.loadError) return null
      mode = mine.mode ?? (await openMode())
      const focusedSince = mode === 'full' ? c.startedAt - FOCUS_GRACE_MS : null
      // The answer must come from the page at the remembered origin, not from another site the tab went to.
      const answer = await askPage(path, mine.pageId, mine.origin, prepareExpression(focusedSince), c)
      const known = { unfocused: 'connected', disconnected: 'disconnected', unsupported: 'unsupported' } as const
      if (answer !== undefined && answer in known) c.known = { pageId: mine.pageId, status: known[answer as keyof typeof known] }
      if (answer === 'draft') {
        // The page says why in a toast; only show it.
        await orca('tab switch', ['tab', 'switch', '--page', mine.pageId, ...target(path), '--focus'], c)
        return 'The serpiff Review has comments that are not saved, so its tab was not closed. Switched to it.'
      }
      if (answer !== 'ok') return null
    } catch (e) {
      // Timing out and cancelling end the command; anything else only means "not now": the usual way goes on.
      if (e instanceof StopError || c.signal?.aborted) throw e
      if (e instanceof OpenError) return null
      throw e
    }
    // `--page` is always given: without it Orca closes another tab.
    try {
      await orca('tab close', ['tab', 'close', '--page', mine.pageId, ...target(path)], c)
    } catch (e) {
      // Closed already is the same as closed now.
      if (!(e instanceof OrcaFailure && e.orcaCode === NOT_FOUND)) throw e
    }
    loaded.delete(mine.pageId)
    await forget(path)
    return 'Closed the serpiff Review tab.'
  }

  async function run1(ws: Workspace, c: Ctx): Promise<Done> {
    const { path } = ws
    const closed = await tryClose(path, c)
    if (closed !== null) return { text: closed, notice: false }
    const found = await findSession(ws, c)
    if ('notice' in found) {
      const shown = await lastTab(path, found.reason, c)
      return shown === null ? { text: found.notice, notice: true } : { text: shown, notice: false }
    }
    const url = await sessionUrl(found.id, c)
    know(url.searchParams.get('token'))
    const reused = await reuse(path, url, found.id, c)
    const said = found.note ? ` serp said: ${found.note}` : ''
    if (reused === 'switched') return { text: `Switched to the serpiff Review tab.${said}`, notice: false }
    if (reused === 'reloaded') return { text: `Reopened the serpiff Review in its tab.${said}`, notice: false }
    await create(path, url, found.id, await openMode(), c)
    return { text: `Opened the serpiff Review in a new tab.${said}`, notice: false }
  }

  /** Shows `text` in a dialog (with the workspace's name on the first line). True when it came up. */
  async function show(text: string, workspace: string | undefined, copy?: string): Promise<boolean> {
    const where = workspace === undefined ? '' : `Workspace: ${safe(workspace)}\n\n`
    try {
      return await deps.dialog({ title: 'serpiff Review', message: where + safe(text), ...(copy === undefined ? {} : { copy }) })
    } catch {
      return false
    }
  }

  async function open(signal?: AbortSignal): Promise<string> {
    const startedAt = deps.now()
    const c: Ctx = { signal, startedAt, deadline: startedAt + COMMAND_BUDGET_MS }
    let workspace: string | undefined
    let failure: OpenError
    try {
      const ws = await activeWorkspace(c)
      workspace = ws.path.split('/').filter((p) => p !== '').at(-1)
      if (busy.has(ws.path)) return 'Already opening the serpiff Review of this workspace.'
      busy.add(ws.path)
      let done: Done
      try {
        done = await run1(ws, c)
      } finally {
        busy.delete(ws.path)
      }
      const text = safe(done.text)
      // A notice is returned whether or not the dialog came up: it is not a failure.
      if (done.notice) await show(text, workspace)
      return text
    } catch (e) {
      if (e instanceof CancelledError || (!(e instanceof OpenError) && signal?.aborted)) throw new OpenError('Cancelled.')
      if (e instanceof OpenError) {
        failure = new OpenError(safe(e.message), e.install)
      } else {
        const name = e instanceof Error ? e.name : typeof e
        log(`Unexpected ${name}.`)
        failure = new OpenError(`Unexpected error (${redact(name, secrets)}). See \`orca plugin logs\`.`)
      }
    }
    log(failure.message)
    if (await show(failure.message, workspace, failure.install?.command)) return failure.message
    throw failure
  }

  return { open }
}
