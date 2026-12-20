import type { Hook, Register } from 'claude-code'
import { redact } from './redact'
import { fromAppleLanguages, fromCode, t, type Language } from './messages'

type Engine = Parameters<Hook<'session.start'>>[0]

type Kind = { type: 'pull_request'; number: number } | { type: 'local_branch'; name: string }

// What the footer shows for the session: the parts of the text, so the render hook can
// color each one.
type Progress = {
  label: string
  state: 'progress' | 'all' | 'none'
  viewed: number
  total: number
  filesViewed: number
  filesTotal: number
}

// The footer parts for `serp session status --json`, or undefined when the output is not
// the shape we know (nothing is added then).
const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0

const statusProgress = (data: unknown): Progress | undefined => {
  if (typeof data !== 'object' || data === null) return undefined
  const { kind, total, viewed, files_total: filesTotal, files_viewed: filesViewed } = data as {
    kind?: Kind
    total?: unknown
    viewed?: unknown
    files_total?: unknown
    files_viewed?: unknown
  }
  if (!isCount(total) || !isCount(viewed) || !isCount(filesTotal) || !isCount(filesViewed)) return undefined
  let label: string
  if (kind?.type === 'pull_request' && Number.isInteger(kind.number)) {
    label = `PR #${kind.number}`
  } else if (kind?.type === 'local_branch' && typeof kind.name === 'string' && kind.name !== '') {
    label = kind.name
  } else {
    return undefined
  }
  const counts = { viewed, total, filesViewed, filesTotal }
  if (total === 0) return { label, state: 'none', ...counts }
  // Green only when both the units and the files are done; a broken invariant (29/30 files
  // with every unit Viewed) stays blue, like the web header's file-based completion.
  if (viewed >= total && filesViewed >= filesTotal) return { label, state: 'all', ...counts }
  return { label, state: 'progress', ...counts }
}

const isSame = (a: Progress | undefined, b: Progress | undefined) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.label === b.label &&
    a.state === b.state &&
    a.viewed === b.viewed &&
    a.total === b.total &&
    a.filesViewed === b.filesViewed &&
    a.filesTotal === b.filesTotal)

// Module state: a reload starts these over, together with the timers.
let isRunning = false
let isPending = false
let isTimerStarted = false

// What the footer shows now. A module variable is enough: only the SessionMode hook reads
// it, and a reload starts it over (session.start comes again and refreshes it).
let progress: Progress | undefined

// The language of the mod's texts. English until the first refresh decides; after that it is
// what `session status` said, or the OS language when that run could not say.
// `isLanguageKnown` is true only while the last run got it from `session status`.
let language: Language = 'en'
let isLanguageKnown = false
// The language the `/serpiff` command was registered with.
let registeredLanguage: Language | undefined

// The OS language, asked once per module load (concurrent askers share the Promise).
// A failure is English.
let osLanguage: Promise<Language> | undefined
const askOsLanguage = ($: Engine): Promise<Language> => {
  osLanguage ??= (async () => {
    try {
      const result = await $.process.run(['defaults', 'read', '-g', 'AppleLanguages'], {
        timeoutMs: 5_000,
      })
      return result.exitCode === 0 ? fromAppleLanguages(result.stdout) : 'en'
    } catch {
      return 'en'
    }
  })()
  return osLanguage
}

// The language a registration is in flight for. A registration that never returns must not
// pile up one more with every refresh: the same language is not started twice.
let registeringLanguage: Language | undefined

const registerCommand = async ($: Engine) => {
  const wanted = language
  if (registeringLanguage === wanted) return
  registeringLanguage = wanted
  try {
    await $.command.register({
      name: 'serpiff',
      description: t(wanted, 'command.description'),
      argumentHint: '[<pr>|<branch>|<base>...<head>]',
    })
    registeredLanguage = wanted
  } catch {
    // A failed (re)registration must not break the footer. `registeredLanguage` stays as it was,
    // so every later refresh tries again until it succeeds.
  } finally {
    if (registeringLanguage === wanted) registeringLanguage = undefined
  }
}

// What one `session status` run told: the language (undefined when unknown) and the progress.
type Status = { language: Language | undefined; progress: Progress | undefined }

const readStatus = (stdout: string): Status => {
  const data: unknown = JSON.parse(stdout)
  const code =
    typeof data === 'object' && data !== null ? (data as { language?: unknown }).language : undefined
  return {
    language: typeof code === 'string' ? fromCode(code) : undefined,
    progress: statusProgress(data),
  }
}

// Ask serp for the Viewed progress of the session's cwd and keep it for the footer.
// Anything that goes wrong removes the mode; the language then falls back to the OS's.
const refreshOnce = async ($: Engine) => {
  let status: Status = { language: undefined, progress: undefined }
  try {
    const cwd = await $.session.cwd()
    const result = await $.process.run(['serp', 'session', 'status', cwd, '--json'], {
      timeoutMs: 10_000,
    })
    if (result.exitCode === 0) status = readStatus(result.stdout)
  } catch {
    // unknown language, no mode
  }
  try {
    const nextLanguage = status.language ?? (await askOsLanguage($))
    // With no mode before and after, nothing is drawn, so a language change alone is no change.
    const isChanged =
      !isSame(status.progress, progress) ||
      (nextLanguage !== language && status.progress !== undefined)
    language = nextLanguage
    isLanguageKnown = status.language !== undefined
    progress = status.progress
    // Draw the footer again, only when what it shows changed.
    if (isChanged) $.ui.invalidate('ui.render')
    // Not awaited: a stuck `$.command.register` must not hold the one-at-a-time refresh.
    // Runs may overlap and finish out of order, leaving `registeredLanguage` behind the
    // engine's registration; the next refresh sees the mismatch and registers again (this assumes
    // the engine applies the registration called later after the one called earlier).
    if (language !== registeredLanguage) void registerCommand($)
  } catch {
    // nothing more to do
  }
}

// Only one run at a time. A request that arrives during a run only marks it pending;
// when the run ends, one more run covers all of them.
const refresh = async ($: Engine) => {
  if (isRunning) {
    isPending = true
    return
  }
  isRunning = true
  try {
    do {
      isPending = false
      await refreshOnce($)
    } while (isPending)
  } finally {
    isRunning = false
  }
}

export const register: Register = on => {
  // The footer's mode labels: draw the engine's own as it does (dim, joined by " & "), then
  // ours. `modes` is strings only and cannot carry a color, so the tree is drawn here.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const current = progress
    if (current === undefined) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const lead = [...e.props.modes, ''].join(' & ')
    if (current.state === 'none') {
      return (
        <Box flexDirection="row" flexWrap="nowrap">
          <Text dimColor>{`${lead}${current.label} · ${t(language, 'footer.none')}`}</Text>
        </Box>
      )
    }
    const isAll = current.state === 'all'
    return (
      <Box flexDirection="row" flexWrap="nowrap">
        <Text dimColor>{`${lead}${current.label} · `}</Text>
        <Text color={isAll ? 'success' : 'suggestion'}>
          {t(language, 'footer.progress', current)}
        </Text>
      </Box>
    )
  })

  on('session.start', async ($, e, next) => {
    await registerCommand($)
    // One timer per module load, even if session.start fires again.
    if (!isTimerStarted) {
      isTimerStarted = true
      $.clock.every(30_000, () => {
        void refresh($)
      })
    }
    // Not awaited: session.start is awaited before the first prompt, and serp may hang.
    void refresh($)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    // Subagent turns are not the main loop's.
    if (e.agentId === undefined) void refresh($)
    return next(e)
  })

  on('command.run', { command: 'serpiff' }, async ($, e) => {
    const out = await runSerpiff($, e.args)
    // The output is unchanged and not held back. `session add --json` returns only once the
    // session exists, so one refresh right away is enough.
    void refresh($)
    return out
  })
}

// The language of `/serpiff`'s sentences: the one `session status` gave. Before any run has
// decided, the OS's, as `serp`'s own stderr is written in it when it cannot read serpiff's.
// The OS question starts before `serp` runs, but is only awaited after it: a status run that
// decides meanwhile wins, and the wait never delays `serp`.
//
// What it does (design.md §35 "/serpiff"): `serp session add --json` for the session, the
// Review-only URL from `serp session url`, then the URL is opened in Claude Desktop's browser
// pane when that is there, else in the OS's browser. The URL carries serpiff's launch token, so
// it never reaches the output: every foreign text in the output goes through `redact`.
type Run = { exitCode: number; stdout: string; stderr: string }

type Session = { id: string; isDevelop: boolean; kind: string }

class Stop extends Error {
  constructor(readonly text: string) {
    super(text)
  }
}

const PANE_TOOL = 'mcp__Claude_Browser__preview_start'

const parseSession = (stdout: string): Session | undefined => {
  let data: unknown
  try {
    data = JSON.parse(stdout)
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || data === null) return undefined
  const { id, kind, develop } = data as { id?: unknown; kind?: unknown; develop?: unknown }
  const text = typeof id === 'number' || typeof id === 'string' ? String(id) : ''
  if (!/^\d+$/.test(text)) return undefined
  const type =
    typeof kind === 'object' && kind !== null ? (kind as { type?: unknown }).type : undefined
  return { id: text, isDevelop: develop === true, kind: typeof type === 'string' ? type : '' }
}

// The first line of `serp session url`, if it is the local serpiff's http URL.
const parseLocalUrl = (stdout: string): URL | undefined => {
  const line = stdout.trim().split('\n')[0]?.trim() ?? ''
  try {
    const url = new URL(line)
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' ? url : undefined
  } catch {
    return undefined
  }
}

// The command that opens `url` in the OS's browser, by platform. No shell: `cmd /c start`
// would read the `&` of a URL, so Windows goes through `rundll32`.
const browserArgv = (platform: string | undefined, url: string): string[] | undefined => {
  switch (platform) {
    case 'macos':
      return ['open', url]
    case 'windows':
      return ['rundll32', 'url.dll,FileProtocolHandler', url]
    case 'linux':
    case 'wsl':
      return ['xdg-open', url]
    default:
      return undefined
  }
}

const PANE_TIMEOUT_MS = 15_000

const SHOW_PANE_TOOL = 'mcp__ccd_view__show_pane'

// What the pane did: not opened (the caller opens the external browser), or opened with the
// pane shown or not (the tab is open either way, so the browser is never opened after that).
type PaneResult = 'none' | 'shown' | 'hidden'

const isOk = (result: { deny?: unknown; isError?: unknown }) =>
  result.deny === undefined && result.isError !== true

// Opens the URL in Claude Desktop's browser pane and brings the pane up beside the chat. Any
// trouble before the tab is open (no preview tool, a rejection, an error result, a deny, no answer
// in 15 seconds) is `none`. After that, trouble with showing the pane (no tool, a failure, no
// answer in the time left) is `hidden`. A late answer cannot be taken back, so a slow pane may
// open as well as the browser. The surfaces are not asked: a Code session in Claude Desktop
// answers `[]`.
const openInPane = async ($: Engine, url: string): Promise<PaneResult> => {
  const abort = new AbortController()
  let state: PaneResult = 'none'
  try {
    const pane = (async (): Promise<PaneResult> => {
      const tools = (await $.tool.list()).map(tool => tool.name)
      if (!tools.includes(PANE_TOOL)) return 'none'
      if (!isOk(await $.tool.call({ tool: PANE_TOOL, url }))) return 'none'
      state = 'hidden'
      if (!tools.includes(SHOW_PANE_TOOL)) return 'hidden'
      try {
        if (isOk(await $.tool.call({ tool: SHOW_PANE_TOOL, pane: 'preview' }))) state = 'shown'
      } catch {
        // the tab is open; only the hint is added
      }
      return state
    })()
    // Not awaited again if the timer wins: its rejection must not go unhandled.
    pane.catch(() => undefined)
    const timeout = $.clock.sleep(PANE_TIMEOUT_MS, { signal: abort.signal }).then(() => state)
    return await Promise.race([pane, timeout])
  } catch {
    // A rejection before the tab was open leaves `state` at `none`.
    return state
  } finally {
    abort.abort()
  }
}

const runSerpiff = async ($: Engine, args: string): Promise<{ text: string }> => {
  const asked = isLanguageKnown ? undefined : askOsLanguage($)
  const decide = async () => (isLanguageKnown || asked === undefined ? language : await asked)
  const secrets: string[] = []
  const red = (text: string) => redact(text, secrets)
  const finish = (text: string) => ({ text })
  const exited = async (r: Run) => {
    const detail = red(r.stderr) || red(r.stdout)
    const head = t(await decide(), 'run.exited', { code: r.exitCode })
    return new Stop(detail ? `${head}\n${detail}` : head)
  }
  try {
    // The target is one argv element: no shell, no splitting.
    const given = args.trim()
    const target = given || (await $.session.cwd())

    let added = await $.process.run(['serp', 'session', 'add', target, '--json'], { timeoutMs: 60_000 })
    if (added.exitCode !== 0) throw await exited(added)
    let session = parseSession(added.stdout)
    if (session === undefined) throw new Stop(t(await decide(), 'run.unexpected'))

    // A Develop worktree's branch session has no Review to open: ask for its PR (without
    // `--type pr`, serp does not look for one). Exit 1 is "no PR".
    if (given === '' && session.isDevelop && session.kind === 'local_branch') {
      added = await $.process.run(['serp', 'session', 'add', target, '--type', 'pr', '--json'], {
        timeoutMs: 60_000,
      })
      if (added.exitCode === 1) {
        const note = red(added.stderr)
        const head = t(await decide(), 'run.noPr')
        throw new Stop(note ? `${head}\n${note}` : head)
      }
      if (added.exitCode !== 0) throw await exited(added)
      session = parseSession(added.stdout)
      if (session === undefined) throw new Stop(t(await decide(), 'run.unexpected'))
    }

    const printed = await $.process.run(
      ['serp', 'session', 'url', session.id, '--type', 'id', '--review-only'],
      { timeoutMs: 30_000 },
    )
    if (printed.exitCode === 2) throw new Stop(t(await decide(), 'run.tooOld'))
    if (printed.exitCode !== 0) throw await exited(printed)
    const url = parseLocalUrl(printed.stdout)
    if (url === undefined) throw new Stop(t(await decide(), 'run.badUrl'))
    const token = url.searchParams.get('token')
    if (token) secrets.push(token)

    const note = red(added.stderr)
    const withNote = (head: string) => (note ? `${head}\n${note}` : head)

    let platform: string | undefined
    try {
      platform = (await $.session.info()).platform
    } catch {
      platform = undefined
    }
    const pane = await openInPane($, url.href)
    if (pane !== 'none') {
      const lang = await decide()
      let head = t(lang, 'run.openedPane')
      if (pane === 'hidden') {
        const keys = platform === 'windows' ? 'Ctrl+Shift+B' : 'Cmd+Shift+B'
        head += (lang === 'ja' ? '' : ' ') + t(lang, 'run.paneHint', { keys })
      }
      return finish(withNote(head))
    }

    const argv = browserArgv(platform, url.href)
    if (argv === undefined) {
      throw new Stop(t(await decide(), 'run.openFailed', { reason: `platform ${platform ?? 'unknown'}` }))
    }
    let opened: Run
    try {
      opened = await $.process.run(argv, { timeoutMs: 10_000 })
    } catch (error) {
      // The reason may carry the URL (the command line).
      const reason = red(error instanceof Error ? error.message : String(error))
      throw new Stop(t(await decide(), 'run.openFailed', { reason }))
    }
    if (opened.exitCode !== 0) {
      const reason = red(opened.stderr) || red(opened.stdout) || `exit ${opened.exitCode}`
      throw new Stop(t(await decide(), 'run.openFailed', { reason }))
    }
    return finish(withNote(t(await decide(), 'run.openedBrowser')))
  } catch (error) {
    if (error instanceof Stop) return finish(error.text)
    const reason = red(error instanceof Error ? error.message : String(error))
    return finish(t(await decide(), 'run.failed', { reason }))
  }
}
