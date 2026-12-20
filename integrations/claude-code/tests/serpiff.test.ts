import { expect, mock, test } from 'claude-code/testing'
import { redact } from '../hooks/redact'

type Run = { exitCode: number; stdout: string; stderr: string }

const done = (r: Run) => ({
  value: { ...r, isStdoutTruncated: false, isStderrTruncated: false },
})

// `defaults read -g AppleLanguages` is the mod's OS-language question: English here.
const onRun = (on: any, f: (e: any) => any, os = 'en-US') =>
  on('process.run', (_$: any, e: any) =>
    e.argv[0] === 'defaults'
      ? done({ exitCode: 0, stdout: `(\n    "${os}"\n)\n`, stderr: '' })
      : f(e),
  )

const PREVIEW = 'mcp__Claude_Browser__preview_start'
const SHOW = 'mcp__ccd_view__show_pane'
const URL_OK = 'http://127.0.0.1:4455/?token=sEcReT%2Bx&only=review#/s/7\n'
const SESSION = JSON.stringify({ id: 7, kind: { type: 'pull_request', number: 12 }, develop: false })
const DEVELOP = JSON.stringify({ id: 7, kind: { type: 'local_branch', name: 'feat/x' }, develop: true })

type Setup = {
  add?: (argv: string[]) => Run
  url?: () => Run
  opener?: (argv: string[]) => Run
  tools?: string[]
  pane?: (tool: string) => any
  platform?: string
  os?: string
  // Make a hook throw or reject instead of answering.
  throws?: ('list' | 'call' | 'info')[]
}

// Everything `/serpiff` touches: serp (add / url), the opener, the desktop surface and the pane tool.
const setup = (on: any, initial: Setup = {}) => {
  // `o` is read at every call, so a test may change it between runs (hooks register only once).
  const o: Setup = { ...initial }
  // The pane's 15 s limit runs on the engine's clock.
  const clock = mock.clock(on)
  const adds: { argv: string[]; init: any }[] = []
  const urls: { argv: string[]; init: any }[] = []
  const openers: { argv: string[]; init: any }[] = []
  const panes: any[] = []
  on('session.cwd', () => ({ value: '/repo/wt' }))
  on('session.info', () => {
    if (o.throws?.includes('info')) throw new Error('info down')
    return { value: { transcriptPath: '', platform: o.platform ?? 'macos' } }
  })
  on('tool.list', () => {
    if (o.throws?.includes('list')) throw new Error('list down')
    return { value: (o.tools ?? []).map(name => ({ name, description: '', mcp: true })) }
  })
  on('tool.call', (_$: any, e: any) => {
    panes.push(e)
    if (o.throws?.includes('call')) throw new Error('call down')
    return o.pane ? o.pane(e.tool) : { result: 'ok', text: 'ok' }
  })
  onRun(on, e => {
    const [cmd, sub, verb] = e.argv
    if (cmd === 'serp' && sub === 'session' && verb === 'add') {
      adds.push({ argv: e.argv, init: e.init })
      return done((o.add ?? (() => ({ exitCode: 0, stdout: SESSION, stderr: '' })))(e.argv))
    }
    if (cmd === 'serp' && sub === 'session' && verb === 'url') {
      urls.push({ argv: e.argv, init: e.init })
      return done((o.url ?? (() => ({ exitCode: 0, stdout: URL_OK, stderr: '' })))())
    }
    if (cmd === 'serp') return done({ exitCode: 0, stdout: '', stderr: '' }) // the footer's status run
    openers.push({ argv: e.argv, init: e.init })
    return done((o.opener ?? (() => ({ exitCode: 0, stdout: '', stderr: '' })))(e.argv))
  }, o.os)
  // Starts the next case of a loop: new settings, empty records.
  const next = (change: Setup) => {
    for (const key of Object.keys(o)) delete (o as any)[key]
    Object.assign(o, change)
    for (const list of [adds, urls, openers, panes]) list.length = 0
  }
  return { adds, urls, openers, panes, next, clock }
}

const run = ($: any, args = '') => $.command.run({ command: 'serpiff', args })

test('no args uses the session cwd as the target', async ($, on) => {
  const { adds } = setup(on)

  await run($, '')
  await run($, '   \t ')

  expect(adds.map(c => c.argv)).toEqual([
    ['serp', 'session', 'add', '/repo/wt', '--json'],
    ['serp', 'session', 'add', '/repo/wt', '--json'],
  ])
})

test('args become one trimmed argv element with a 60 s timeout', async ($, on) => {
  const { adds } = setup(on)

  await run($, '  main...feature/x  ')
  await run($, '#12; rm -rf x')

  expect(adds[0].argv).toEqual(['serp', 'session', 'add', 'main...feature/x', '--json'])
  expect(adds[1].argv).toEqual(['serp', 'session', 'add', '#12; rm -rf x', '--json'])
  expect(adds[0].init.timeoutMs).toBe(60_000)
  expect(adds[0].init.cwd).toBeUndefined()
})

test('the URL comes from serp session url with the id and a 30 s timeout', async ($, on) => {
  const { urls } = setup(on)

  await run($, '#12')

  expect(urls.map(c => c.argv)).toEqual([['serp', 'session', 'url', '7', '--type', 'id', '--review-only']])
  expect(urls[0].init.timeoutMs).toBe(30_000)
})

test('a string id of digits is accepted', async ($, on) => {
  const { urls } = setup(on, { add: () => ({ exitCode: 0, stdout: '{"id":"42"}', stderr: '' }) })

  const out = await run($, '')

  expect(urls[0].argv[3]).toBe('42')
  expect(out.text).toBe('Opened the serpiff Review in the browser.')
})

test('opens the external browser and adds the add stderr on the next line', async ($, on) => {
  const { openers } = setup(on, {
    add: () => ({ exitCode: 0, stdout: SESSION, stderr: 'Using the existing worktree\n' }),
  })

  const out = await run($, '')

  expect(out.text).toBe('Opened the serpiff Review in the browser.\nUsing the existing worktree')
  expect(out.context).toBeUndefined()
  expect(openers.length).toBe(1)
  expect(openers[0].init.timeoutMs).toBe(10_000)
})

test('the opener argv per platform', async ($, on) => {
  const seen: Record<string, string[]> = {}
  const { openers, next } = setup(on)
  for (const platform of ['macos', 'windows', 'linux', 'wsl']) {
    next({ platform })
    await run($, '')
    seen[platform] = openers.at(-1)!.argv
  }
  const href = 'http://127.0.0.1:4455/?token=sEcReT%2Bx&only=review#/s/7'
  expect(seen).toEqual({
    macos: ['open', href],
    windows: ['rundll32', 'url.dll,FileProtocolHandler', href],
    linux: ['xdg-open', href],
    wsl: ['xdg-open', href],
  })
})

test('an unknown platform cannot open and says so without the URL', async ($, on) => {
  const { openers } = setup(on, { platform: 'unknown' })

  const out = await run($, '')

  expect(openers.length).toBe(0)
  expect(out.text).toBe('Could not open the browser: platform unknown')
})

test('an opener that exits non-zero is openFailed, with the URL scrubbed from its stderr', async ($, on) => {
  setup(on, {
    opener: () => ({
      exitCode: 3,
      stdout: '',
      stderr: 'cannot open http://127.0.0.1:4455/?token=sEcReT%2Bx&only=review#/s/7 sEcReT+x\n',
    }),
  })

  const out = await run($, '')

  expect(out.text).toStartWith('Could not open the browser: cannot open <url>')
  expect(out.text).not.toContain('sEcReT')
  expect(out.text).not.toContain('127.0.0.1')
})

test('an opener that cannot start is openFailed, with the URL scrubbed', async ($, on) => {
  setup(on, {
    opener: () => {
      throw new Error('spawn failed: open http://127.0.0.1:4455/?token=sEcReT%2Bx&only=review#/s/7')
    },
  })

  const out = await run($, '')

  expect(out.text).toStartWith('Could not open the browser: ')
  expect(out.text).not.toContain('sEcReT')
  expect(out.text).not.toContain('127.0.0.1')
})

test('with the preview tool the pane is opened and shown, with no surface asked', async ($, on) => {
  const { panes, openers } = setup(on, {
    tools: ['Read', PREVIEW, SHOW],
  })

  const out = await run($, '')

  expect(out.text).toBe('Opened the serpiff Review in the browser pane.')
  expect(panes.length).toBe(2)
  expect(panes[0].tool).toBe(PREVIEW)
  expect(panes[0].url).toBe('http://127.0.0.1:4455/?token=sEcReT%2Bx&only=review#/s/7')
  expect(panes[1].tool).toBe(SHOW)
  expect(panes[1].pane).toBe('preview')
  expect(openers.length).toBe(0)
})

test('without the preview tool falls back to the browser', async ($, on) => {
  const { panes, openers } = setup(on, { tools: ['Read'] })

  const out = await run($, '')

  expect(out.text).toBe('Opened the serpiff Review in the browser.')
  expect(panes.length).toBe(0)
  expect(openers.length).toBe(1)
})

test('a pane call that errors or is denied falls back to the browser', async ($, on) => {
  const { panes, openers, next } = setup(on)
  for (const pane of [
    () => ({ isError: true, result: 'boom', text: 'boom http://127.0.0.1:4455/?token=sEcReT%2Bx' }),
    () => ({ deny: 'no' }),
  ]) {
    next({ tools: [PREVIEW, SHOW], pane })
    const out = await run($, '')
    expect(panes.length).toBe(1)
    expect(openers.length).toBe(1)
    expect(out.text).toBe('Opened the serpiff Review in the browser.')
  }
})

test('develop worktree: asks again with --type pr and opens that session', async ($, on) => {
  const { adds, urls } = setup(on, {
    add: argv =>
      argv.includes('--type')
        ? { exitCode: 0, stdout: '{"id":9,"kind":{"type":"pull_request"}}', stderr: 'pr note\n' }
        : { exitCode: 0, stdout: DEVELOP, stderr: 'first note\n' },
  })

  const out = await run($, '')

  expect(adds.map(c => c.argv)).toEqual([
    ['serp', 'session', 'add', '/repo/wt', '--json'],
    ['serp', 'session', 'add', '/repo/wt', '--type', 'pr', '--json'],
  ])
  expect(adds[1].init.timeoutMs).toBe(60_000)
  expect(urls[0].argv[3]).toBe('9')
  expect(out.text).toBe('Opened the serpiff Review in the browser.\npr note')
})

test('develop worktree without a PR says so and opens nothing', async ($, on) => {
  const { urls, openers } = setup(on, {
    add: argv =>
      argv.includes('--type')
        ? { exitCode: 1, stdout: '', stderr: 'no PR for feat/x\n' }
        : { exitCode: 0, stdout: DEVELOP, stderr: '' },
  })

  const out = await run($, '')

  expect(out.text).toBe(
    'No open pull request was found for this Develop worktree, so there is no Review to open. The changes before a pull request are in Develop in the serpiff app.\nno PR for feat/x',
  )
  expect(urls.length).toBe(0)
  expect(openers.length).toBe(0)
})

test('develop worktree: a failing --type pr that is not exit 1 is reported as an exit', async ($, on) => {
  setup(on, {
    add: argv =>
      argv.includes('--type')
        ? { exitCode: 3, stdout: '', stderr: 'weird\n' }
        : { exitCode: 0, stdout: DEVELOP, stderr: '' },
  })

  expect((await run($, '')).text).toBe('serp exited with 3\nweird')
})

test('an explicit target is never asked again for a PR', async ($, on) => {
  const { adds } = setup(on, { add: () => ({ exitCode: 0, stdout: DEVELOP, stderr: '' }) })

  const out = await run($, 'feat/x')

  expect(adds.length).toBe(1)
  expect(out.text).toBe('Opened the serpiff Review in the browser.')
})

test('a non-develop local branch is not asked again either', async ($, on) => {
  const { adds } = setup(on, {
    add: () => ({
      exitCode: 0,
      stdout: '{"id":7,"kind":{"type":"local_branch"},"develop":false}',
      stderr: '',
    }),
  })

  await run($, '')

  expect(adds.length).toBe(1)
})

test('serp session url exit 2 means a too old serp', async ($, on) => {
  const { openers } = setup(on, { url: () => ({ exitCode: 2, stdout: '', stderr: 'unknown subcommand' }) })

  const out = await run($, '')

  expect(out.text).toBe('This serp is too old to print a session URL. Update serpiff to 0.5.6 or later.')
  expect(openers.length).toBe(0)
})

test('a URL that is not the local http one is not opened', async ($, on) => {
  const { openers, panes, next } = setup(on)
  for (const stdout of [
    'http://localhost:4455/?token=t\n',
    'https://127.0.0.1:4455/?token=t\n',
    'http://127.0.0.2:4455/\n',
    'not a url\n',
    '',
    '\n',
  ]) {
    next({ url: () => ({ exitCode: 0, stdout, stderr: '' }) })
    const out = await run($, '')
    expect(out.text).toBe('serp did not print a URL to the local serpiff, so nothing was opened.')
    expect(openers.length).toBe(0)
    expect(panes.length).toBe(0)
  }
})

test('only the first line of serp session url is read', async ($, on) => {
  const { openers } = setup(on, {
    url: () => ({ exitCode: 0, stdout: `${URL_OK}extra\n`, stderr: '' }),
  })

  await run($, '')

  expect(openers[0].argv[1]).toBe('http://127.0.0.1:4455/?token=sEcReT%2Bx&only=review#/s/7')
})

test('output that is not the expected JSON is unexpected', async ($, on) => {
  const { urls, next } = setup(on)
  for (const stdout of ['', 'not json', '[]', 'null', '{}', '{"id":"abc"}', '{"id":1.5}', '{"id":-3}', '{"id":true}']) {
    next({ add: () => ({ exitCode: 0, stdout, stderr: '' }) })
    const out = await run($, '')
    expect(out.text).toBe('serp printed something this mod does not understand. Update serpiff.')
    expect(urls.length).toBe(0)
  }
})

test('other non-zero exits print the code and stderr (or stdout)', async ($, on) => {
  const { next } = setup(on)
  next({ add: () => ({ exitCode: 2, stdout: 'ignored', stderr: 'no such PR\n' }) })
  const withStderr = await run($, '#99')
  expect(withStderr.text).toBe('serp exited with 2\nno such PR')
  expect(withStderr.context).toBeUndefined()

  next({ add: () => ({ exitCode: 1, stdout: 'something\n', stderr: '' }) })
  expect((await run($, '')).text).toBe('serp exited with 1\nsomething')

  next({ add: () => ({ exitCode: 1, stdout: '', stderr: '' }) })
  expect((await run($, '')).text).toBe('serp exited with 1')

  next({ url: () => ({ exitCode: 1, stdout: '', stderr: 'no server\n' }) })
  expect((await run($, '')).text).toBe('serp exited with 1\nno server')
})

test('serp that cannot start is reported', async ($, on) => {
  on('session.cwd', () => ({ value: '/repo/wt' }))
  onRun(on, () => {
    throw new Error('spawn serp ENOENT')
  })

  const out = await run($, '')

  // A throwing test hook is skipped, so the plugin's call rejects with the engine's error.
  expect(out.text).toStartWith('Could not run serp: ')
})

test('the URL and the token never appear in any output', async ($, on) => {
  const cases: Setup[] = [
    {},
    { tools: [PREVIEW, SHOW] },
    { tools: [PREVIEW] },
    { opener: () => ({ exitCode: 1, stdout: '', stderr: 'bad http://127.0.0.1:4455/?token=sEcReT%2Bx' }) },
    { add: () => ({ exitCode: 0, stdout: SESSION, stderr: 'note\n' }) },
    { url: () => ({ exitCode: 3, stdout: '', stderr: `failed ${URL_OK}` }) },
  ]
  const { next } = setup(on)
  for (const c of cases) {
    next(c)
    const out = await run($, '')
    expect(out.text).not.toContain('sEcReT')
    expect(out.text).not.toContain('127.0.0.1')
    expect(out.text).not.toContain('token=')
  }
})

const PANE = { tools: [PREVIEW, SHOW] }
const OPENED = 'Opened the serpiff Review in the browser.'

test('a pane call that rejects falls back to the browser', async ($, on) => {
  const { openers } = setup(on, { ...PANE, throws: ['call'] })
  expect((await run($)).text).toBe(OPENED)
  expect(openers.length).toBe(1)
})

test('tool.list that throws falls back to the browser', async ($, on) => {
  const { openers } = setup(on, { ...PANE, throws: ['list'] })
  expect((await run($)).text).toBe(OPENED)
  expect(openers.length).toBe(1)
})

test('a pane that does not answer in 15 seconds falls back to the browser', async ($, on) => {
  const { openers, panes, clock } = setup(on, { ...PANE, pane: () => (clock as any).sleep(60_000).then(() => ({ result: 'ok', text: 'ok' })) })

  let text: string | undefined
  const running = run($).then((out: { text: string }) => {
    text = out.text
  })
  await clock.advance(14_999)
  expect(text).toBeUndefined()
  expect(openers.length).toBe(0)
  await clock.advance(1)
  await running
  expect(panes.length).toBe(1)
  expect(openers.length).toBe(1)
  expect(text).toBe(OPENED)
})

test('a pane that answers in time does not wait for the limit', async ($, on) => {
  const { openers, clock } = setup(on, PANE)
  expect((await run($)).text).toBe('Opened the serpiff Review in the browser pane.')
  await clock.settle()
  expect(openers.length).toBe(0)
})

const HINT_MAC = ' If the browser pane is not shown, press Cmd+Shift+B.'
const PANE_OPENED = 'Opened the serpiff Review in the browser pane.'

test('show_pane that is missing adds the hint on the same line, before the add stderr', async ($, on) => {
  const { openers, panes } = setup(on, {
    tools: [PREVIEW],
    add: () => ({ exitCode: 0, stdout: SESSION, stderr: 'note\n' }),
  })
  expect((await run($)).text).toBe(`${PANE_OPENED}${HINT_MAC}\nnote`)
  expect(panes.length).toBe(1)
  expect(openers.length).toBe(0)
})

test('show_pane that rejects, errors or is denied adds the hint and never opens the browser', async ($, on) => {
  const { openers, panes, next } = setup(on)
  const fails: Setup[] = [
    { pane: (tool: string) => (tool === SHOW ? { isError: true, result: 'x', text: 'x' } : { result: 'ok', text: 'ok' }) },
    { pane: (tool: string) => (tool === SHOW ? { deny: 'no' } : { result: 'ok', text: 'ok' }) },
    { pane: (tool: string) => { if (tool === SHOW) throw new Error('down'); return { result: 'ok', text: 'ok' } } },
  ]
  for (const f of fails) {
    next({ ...PANE, ...f })
    expect((await run($)).text).toBe(`${PANE_OPENED}${HINT_MAC}`)
    expect(panes.length).toBe(2)
    expect(openers.length).toBe(0)
  }
})

test('the hint names Ctrl+Shift+B on Windows', async ($, on) => {
  setup(on, { tools: [PREVIEW], platform: 'windows' })
  expect((await run($)).text).toBe(`${PANE_OPENED} If the browser pane is not shown, press Ctrl+Shift+B.`)
})

test('the hint is Japanese in Japanese', async ($, on) => {
  setup(on, { tools: [PREVIEW], platform: 'windows', os: 'ja-JP' })
  expect((await run($)).text).toBe('serpiffのReviewをブラウザのペインで開きました。ブラウザのペインが表示されていなければ、Ctrl+Shift+Bで表示できます。')
})

test('a show_pane that does not answer by the limit gives the hint, not the browser', async ($, on) => {
  const { openers, clock } = setup(on, {
    ...PANE,
    pane: (tool: string) => (tool === SHOW ? (clock as any).sleep(60_000).then(() => ({ result: 'ok' })) : { result: 'ok', text: 'ok' }),
  })
  let text: string | undefined
  const running = run($).then((out: { text: string }) => {
    text = out.text
  })
  await clock.advance(14_999)
  expect(text).toBeUndefined()
  await clock.advance(1)
  await running
  expect(text).toBe(`${PANE_OPENED}${HINT_MAC}`)
  expect(openers.length).toBe(0)
})

test('session.info that throws is platform unknown', async ($, on) => {
  const { openers } = setup(on, { throws: ['info'] })
  expect((await run($)).text).toBe('Could not open the browser: platform unknown')
  expect(openers.length).toBe(0)
})

test('an opener that times out (rejects) is openFailed', async ($, on) => {
  const { next } = setup(on)
  next({
    opener: () => {
      throw new Error('timed out after 10000 ms')
    },
  })
  expect((await run($)).text).toStartWith('Could not open the browser: ')
})

test('a --type pr answer that cannot be read is unexpected', async ($, on) => {
  const { urls } = setup(on, {
    add: argv => (argv.includes('--type') ? { exitCode: 0, stdout: 'garbage', stderr: '' } : { exitCode: 0, stdout: DEVELOP, stderr: '' }),
  })
  expect((await run($)).text).toBe('serp printed something this mod does not understand. Update serpiff.')
  expect(urls.length).toBe(0)
})

test('noPr with an empty stderr is one line', async ($, on) => {
  setup(on, {
    add: argv => (argv.includes('--type') ? { exitCode: 1, stdout: '', stderr: ' \n' } : { exitCode: 0, stdout: DEVELOP, stderr: '' }),
  })
  const out = await run($)
  expect(out.text).toStartWith('No open pull request was found')
  expect(out.text).not.toContain('\n')
})

test('the add stderr after opening is redacted', async ($, on) => {
  setup(on, {
    add: () => ({
      exitCode: 0,
      stdout: SESSION,
      stderr: 'see http://127.0.0.1:4455/?token=sEcReT%2Bx&only=review and sEcReT+x\n',
    }),
  })
  const out = await run($)
  expect(out.text).toBe(`${OPENED}\nsee <url> and <hidden>`)
})

test('Japanese sentences', async ($, on) => {
  const { next } = setup(on, { ...PANE, os: 'ja-JP' })
  expect((await run($)).text).toBe('serpiffのReviewをブラウザのペインで開きました。')
  next({ os: 'ja-JP', url: () => ({ exitCode: 2, stdout: '', stderr: '' }) })
  expect((await run($)).text).toBe('このserpは古いため、セッションのURLを出せません。serpiffを0.5.6以降に更新してください。')
  next({ os: 'ja-JP', url: () => ({ exitCode: 0, stdout: 'x\n', stderr: '' }) })
  expect((await run($)).text).toBe('serpが手元のserpiffのURLを出さなかったため、何も開きませんでした。')
  next({ os: 'ja-JP', platform: 'unknown' })
  expect((await run($)).text).toBe('ブラウザを開けませんでした（platform unknown）')
  next({
    os: 'ja-JP',
    add: argv => (argv.includes('--type') ? { exitCode: 1, stdout: '', stderr: '' } : { exitCode: 0, stdout: DEVELOP, stderr: '' }),
  })
  expect((await run($)).text).toStartWith('このDevelopのワークツリーには開いているPull Request')
})

test('a whitespace-only stderr falls through to stdout (serp exit and opener)', async ($, on) => {
  const { next } = setup(on)
  next({ add: () => ({ exitCode: 2, stdout: 'from stdout\n', stderr: ' \n' }) })
  expect((await run($)).text).toBe('serp exited with 2\nfrom stdout')
  next({ opener: () => ({ exitCode: 1, stdout: 'opener said\n', stderr: '  \n' }) })
  expect((await run($)).text).toBe('Could not open the browser: opener said')
})

test('redact keeps lines, packs space per line and limits each line', () => {
  expect(redact('first   line\n\n  second\tline  \r\nthird')).toBe('first line\nsecond line\nthird')
  const long = 'x'.repeat(400)
  expect(redact(`${long}\nshort`)).toBe(`${'x'.repeat(300)}...\nshort`)
  expect(redact('see http://127.0.0.1:4455/?token=abcdef&only=review\nnext', ['abcdef'])).toBe('see <url>\nnext')
})

test('redact: URLs to the local serpiff, tokens and JSON; other links stay', () => {
  expect(redact('開けません http://127.0.0.1:4455/?token=abcdef&only=review です')).toBe('開けません <url> です')
  expect(redact('see 127.0.0.1:4455/?token=abcdef now')).toBe('see <url> now')
  expect(redact('http://localhost:3939/x failed')).toBe('<url> failed')
  expect(redact('see https://github.com/serpiff/serpiff/issues/1 ok')).toBe('see https://github.com/serpiff/serpiff/issues/1 ok')
  expect(redact('{"token": "abcdef"}')).toBe('{"token": "<hidden>"}')
  expect(redact('start_token=abcdef x')).toBe('start_token=<hidden> x')
  expect(redact('known sEcReT%2Bx and sEcReT+x', ['sEcReT+x'])).toBe('known <hidden> and <hidden>')
  expect(redact('GitHub token: not found.')).toBe('GitHub token: not found.')
})

test('the command is registered on session start', async ($, on) => {
  const registered: unknown[] = []
  on('session.start', () => ({ cwd: '/from-next' }))
  on('command.register', (_$, e) => {
    registered.push(e)
    return { value: { command: 'serpiff' } }
  })

  const started = await $.session.start({ cwd: '/repo/wt', surface: null, isInteractive: false })

  // The hook passes the event on with next(e).
  expect(started.cwd).toBe('/from-next')

  expect(registered).toEqual([
    {
      name: 'serpiff',
      description: 'Open the serpiff Review of this worktree (or a PR / branch) in the browser',
      argumentHint: '[<pr>|<branch>|<base>...<head>]',
    },
  ])
})
