import { assert, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { APP_SERP, RunError, type Cmd, type RunOptions, type RunResult } from './opener'
import { activateWith } from './worker'
import type { DialogSpec } from './dialog'

const TOKEN = 'sekret-token-123'
const PATH = '/ws/a'

type Tab = { url: string; loadError?: unknown; active?: boolean }
type Worktree = { path: string; isActive: boolean; hostId: string; branch?: string; workspaceKind?: string }

const ok = (stdout = '', code = 0): RunResult => ({ code, stdout, stderr: '' })
const orcaOk = (result: unknown): RunResult => ok(JSON.stringify({ ok: true, result }))
const orcaFail = (code: string, message: string): RunResult =>
  ok(JSON.stringify({ ok: false, error: { code, message } }), 1)

/** A scripted `serp` and `orca`: what they answer and what they were asked, in order. */
class Env {
  calls: string[] = []
  worktrees: Worktree[] = [{ path: PATH, isActive: true, hostId: 'local', branch: 'refs/heads/topic', workspaceKind: 'git' }]
  port = 3939
  token = TOKEN
  session: unknown = { id: 7, develop: false, kind: { type: 'pull_request' } }
  prSession: RunResult | null = null
  urlResult: RunResult | null = null
  tabs = new Map<string, Tab>()
  next = 1
  hideCreatedId = false
  /** Called before each command; may throw a `RunError` or return a result to answer with. */
  hook: ((line: string) => RunResult | Promise<RunResult | void> | void) | null = null
  gate: Promise<void> | null = null
  clock = 1_000_000
  platform = 'darwin'
  /** Programs that are not found (ENOENT). */
  missing = new Set<string>()
  /** The program of each serp call. */
  serpVia: string[] = []
  now = (): number => this.clock
  timeouts: { line: string; timeoutMs: number }[] = []
  /** stderr that `serp session add` prints with its success. */
  addNote = ''
  /** What `window.__serpiffReview.prepareHide` answers ('unsupported' is a web without it); or a result to answer with. */
  prepare: string | RunResult = 'unsupported'
  /** The origin the page reports with its answer; the tab's own origin when null. */
  evalOrigin: string | null = null
  /** The expressions `orca eval` was given. */
  evals: string[] = []
  /** The lines of `orca tab close`. */
  closes: string[] = []
  closeResult: RunResult | null = null
  /** What `window.__serpiffReview.status` answers; or a result to answer with. */
  statusAnswer: string | RunResult = 'unsupported'
  /** The dialogs asked for. Failing keeps the older tests on the throwing path; nothing is ever shown for real. */
  dialogs: DialogSpec[] = []
  dialogShown = false

  urlFor(id: string): string {
    return `http://127.0.0.1:${this.port}/?token=${this.token}&session=${id}&only=review`
  }
  get url(): string {
    return this.urlFor('7')
  }

  run = async (cmd: Cmd, args: readonly string[], options?: RunOptions): Promise<RunResult> => {
    // The serp in the app is the same program as the one on the PATH.
    const line = `${cmd === APP_SERP ? 'serp' : cmd} ${args.join(' ')}`
    this.calls.push(line)
    if (cmd !== 'orca') this.serpVia.push(cmd)
    if (this.missing.has(cmd)) throw new RunError('enoent')
    this.timeouts.push({ line, timeoutMs: options?.timeoutMs ?? -1 })
    const hooked = await this.hook?.(line)
    if (hooked) return hooked
    if (line.startsWith('orca worktree ps')) return orcaOk({ worktrees: this.worktrees })
    if (line.startsWith('serp session add') && line.includes('--type pr')) {
      return this.prSession ?? ok(JSON.stringify(this.session))
    }
    if (line.startsWith('serp session add')) return { ...ok(JSON.stringify(this.session)), stderr: this.addNote }
    if (line.startsWith('serp session url')) {
      if (this.gate) await this.gate
      return this.urlResult ?? ok(this.urlFor(/session url (\d+)/.exec(line)![1]) + '\n')
    }
    if (line.startsWith('orca tab list')) {
      return orcaOk({
        tabs: [...this.tabs].map(([browserPageId, t]) => ({ browserPageId, url: t.url, loadError: t.loadError ?? null, loaded: true, active: t.active ?? true })),
      })
    }
    const page = /--page (\S+)/.exec(line)?.[1]
    if (line.startsWith('orca eval')) {
      const tab = page ? this.tabs.get(page) : undefined
      this.evals.push(/--expression (.*) --json$/.exec(line)?.[1] ?? line)
      if (!tab) return orcaFail('browser_tab_not_found', 'No such tab')
      const answer = line.includes('prepareHide({') ? this.prepare : this.statusAnswer
      if (typeof answer !== 'string') return answer
      return orcaOk({ result: answer, origin: `${this.evalOrigin ?? new URL(tab.url).origin}/` })
    }
    if (line.startsWith('orca tab close')) {
      this.closes.push(line)
      if (this.closeResult) return this.closeResult
      if (page) this.tabs.delete(page)
      return orcaOk({ closed: true })
    }
    if (line.startsWith('orca tab switch')) {
      return page && this.tabs.has(page) ? orcaOk({ switched: true }) : orcaFail('browser_tab_not_found', 'No such tab')
    }
    if (line.startsWith('orca goto')) {
      const tab = page ? this.tabs.get(page) : undefined
      if (!tab) return orcaFail('browser_tab_not_found', 'No such tab')
      tab.url = /--url (\S+)/.exec(line)![1]
      delete tab.loadError
      return orcaOk({ url: tab.url })
    }
    if (line.startsWith('orca tab create')) {
      const id = `page-${this.next++}`
      this.tabs.set(id, { url: /--url (\S+)/.exec(line)![1] })
      return orcaOk(this.hideCreatedId ? {} : { browserPageId: id })
    }
    throw new Error(`unexpected command: ${line}`)
  }

  count(prefix: string): number {
    return this.calls.filter((c) => c.startsWith(prefix)).length
  }
  orcaCalls(): string[] {
    return this.calls.filter((c) => c.startsWith('orca tab') || c.startsWith('orca goto'))
  }
}

async function mount(env: Env, settings: Record<string, string> = {}, storage: Record<string, never> = {}, sameHost?: ReturnType<typeof mockHost>) {
  const host = sameHost ?? mockHost({ settings, storage })
  const worker = await mountWorker({ default: (orca) => activateWith(orca, env.run, env.now, env.platform, async (spec) => {
    env.dialogs.push(spec)
    return env.dialogShown
  }) }, { host })
  return { worker, host }
}

/** Nothing the worker said, stored or was asked to show may hold the token or a URL. */
function assertNoSecrets(parts: { worker: { logs: readonly string[]; refusals: readonly unknown[]; host: { data(): unknown } } }, ...more: unknown[]) {
  const text = JSON.stringify([parts.worker.logs, parts.worker.host.data(), more])
  assert.ok(!text.includes(TOKEN) && !text.includes(encodeURIComponent(TOKEN)), 'the token leaked')
  assert.ok(!/token=(?!<hidden>)/.test(text), 'a URL leaked')
  assert.ok(!/127\.0\.0\.1:\d+\//.test(text), 'a URL leaked')
  assert.deepEqual(parts.worker.refusals, [])
}

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
  throw new Error('expected a failure')
}

test('first open creates a split-right tab and remembers it without the token', async () => {
  const env = new Env()
  const m = await mount(env)
  const result = await m.worker.command('review.open')
  assert.match(String(result), /new tab/)
  const create = env.calls.find((c) => c.startsWith('orca tab create'))!
  assert.ok(create.includes('--split right'))
  assert.ok(create.includes(`--worktree path:${PATH}`))
  assert.ok(env.calls.includes('orca worktree ps --limit 10000 --json'))
  assert.ok(env.calls.includes('serp session url 7 --type id --review-only'))
  const stored = Object.values(m.host.data().storage as Record<string, unknown>)
  assert.deepEqual(stored, [{ pageId: 'page-1', origin: 'http://127.0.0.1:3939', session: '7', mode: 'split-right' }])
  assertNoSecrets(m)
})

test('the setting full makes a full-width tab', async () => {
  const env = new Env()
  const m = await mount(env, { openMode: 'full' })
  await m.worker.command('review.open')
  const create = env.calls.find((c) => c.startsWith('orca tab create'))!
  assert.ok(!create.includes('--split'))
})

test('the second open only switches (a web without prepareHide cannot be closed)', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  env.calls.length = 0
  const result = await m.worker.command('review.open')
  assert.match(String(result), /Switched/)
  assert.deepEqual(env.orcaCalls().map((c) => c.split(' ').slice(0, 3).join(' ')), ['orca tab list', 'orca tab list', 'orca tab switch'])
  assert.ok(env.calls.some((c) => c.includes('--page page-1') && c.includes('--focus')))
  assert.equal(env.count('orca goto'), 0)
  assertNoSecrets(m)
})

test('a changed token goes through goto in the same tab', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  env.token = 'another-token'
  env.calls.length = 0
  await m.worker.command('review.open')
  assert.equal(env.count('orca goto --page page-1'), 1)
  assert.equal(env.count('orca tab switch --page page-1'), 1)
  assert.equal(env.count('orca tab create'), 0)
  // The new token is remembered by the worker: the next open only switches.
  env.calls.length = 0
  await m.worker.command('review.open')
  assert.equal(env.count('orca goto'), 0)
  assert.ok(!JSON.stringify([m.worker.logs, m.host.data()]).includes('another-token'))
})

test('a changed origin goes through goto and the new origin is stored', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  env.port = 4040
  env.calls.length = 0
  await m.worker.command('review.open')
  // The tab still points at the remembered origin, so it is reused with a goto.
  assert.equal(env.count('orca goto --page page-1'), 1)
  assert.equal(env.count('orca tab create'), 0)
  const stored = Object.values(m.host.data().storage as Record<string, unknown>)
  assert.deepEqual(stored, [{ pageId: 'page-1', origin: 'http://127.0.0.1:4040', session: '7', mode: 'split-right' }])
})

test('the first open after the worker starts goes through goto (the page may have lost its token)', async () => {
  const env = new Env()
  const first = await mount(env)
  await first.worker.command('review.open')
  const data = first.host.data().storage as Record<string, never>
  await first.worker.deactivate()
  // A new worker (Orca restarted) with the same storage and the same tab.
  const second = await mount(env, {}, data)
  env.calls.length = 0
  await second.worker.command('review.open')
  assert.equal(env.count('orca goto --page page-1'), 1)
  assert.equal(env.count('orca tab create'), 0)
  env.calls.length = 0
  await second.worker.command('review.open')
  assert.equal(env.count('orca goto'), 0)
})

test('a closed tab or one on another site is not used', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  env.tabs.delete('page-1')
  env.calls.length = 0
  await m.worker.command('review.open')
  assert.equal(env.count('orca tab create'), 1)
  assert.equal(env.count('orca goto') + env.count('orca tab switch'), 0)

  env.tabs.get('page-2')!.url = 'https://example.com/'
  env.calls.length = 0
  await m.worker.command('review.open')
  assert.equal(env.count('orca tab create'), 1)
  assert.equal(env.count('orca goto') + env.count('orca tab switch'), 0)
  assertNoSecrets(m)
})

test('a tab closed in the middle (not found) is replaced by a new one', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  env.hook = (line) => {
    if (line.startsWith('orca tab switch')) {
      env.tabs.delete('page-1')
    }
  }
  env.calls.length = 0
  const result = await m.worker.command('review.open')
  assert.match(String(result), /new tab/)
  assert.equal(env.count('orca tab create'), 1)
  const stored = Object.values(m.host.data().storage as Record<string, unknown>)
  assert.deepEqual(stored, [{ pageId: 'page-2', origin: 'http://127.0.0.1:3939', session: '7', mode: 'split-right' }])
})

test('a tab with a load error goes through goto', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  env.tabs.get('page-1')!.loadError = { code: -102 }
  env.calls.length = 0
  await m.worker.command('review.open')
  assert.equal(env.count('orca goto --page page-1'), 1)
  assert.equal(env.count('orca tab switch --page page-1'), 1)
})

test('when create does not report the page id, it is found from the difference of tab lists', async () => {
  const env = new Env()
  env.hideCreatedId = true
  env.tabs.set('manual', { url: 'https://example.com/' })
  const m = await mount(env)
  await m.worker.command('review.open')
  const stored = Object.values(m.host.data().storage as Record<string, unknown>)
  assert.deepEqual(stored, [{ pageId: 'page-1', origin: 'http://127.0.0.1:3939', session: '7', mode: 'split-right' }])
})

test('when the page id cannot be found, nothing is remembered and the open still succeeds', async () => {
  const env = new Env()
  env.hideCreatedId = true
  const m = await mount(env)
  env.hook = (line) => {
    // A second tab appearing at the same time makes the difference ambiguous.
    if (line.startsWith('orca tab create')) env.tabs.set('other', { url: 'https://example.com/' })
  }
  const result = await m.worker.command('review.open')
  assert.match(String(result), /new tab/)
  assert.deepEqual(Object.values(m.host.data().storage as Record<string, unknown>), [])
  assertNoSecrets(m)
})

test('a broken store is the same as nothing remembered', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  for (const bad of [12, 'junk', { pageId: 5 }, { pageId: 'page-1' }, null]) {
    m.host.respond('storage.get', { value: bad })
    env.calls.length = 0
    await m.worker.command('review.open')
    assert.equal(env.count('orca tab create'), 1)
  }
})

test('a failing storage write does not fail the open', async () => {
  const env = new Env()
  const m = await mount(env)
  m.host.respond('storage.set', hostError('action_failed', `disk full ${env.url}`))
  const result = await m.worker.command('review.open')
  assert.match(String(result), /new tab/)
  assert.ok(m.worker.logs.some((l) => /Could not save/.test(l)))
  assertNoSecrets(m)
})

test('two opens at the same time open once; another workspace goes on in parallel', async () => {
  const env = new Env()
  let release!: () => void
  env.gate = new Promise<void>((r) => (release = r))
  const m = await mount(env)
  const a = m.worker.command('review.open')
  const b = m.worker.command('review.open')
  // Let both reach the gate, then free them.
  await new Promise((r) => setTimeout(r, 20))
  release()
  const results = (await Promise.all([a, b])).map(String).sort()
  assert.equal(env.count('orca tab create'), 1)
  assert.ok(results.some((r) => /Already/.test(r)))

  // A different workspace is not held back by one in progress.
  const env2 = new Env()
  let release2!: () => void
  env2.gate = new Promise<void>((r) => (release2 = r))
  const m2 = await mount(env2)
  const first = m2.worker.command('review.open')
  await new Promise((r) => setTimeout(r, 20))
  env2.worktrees = [{ path: '/ws/b', isActive: true, hostId: 'local' }]
  const second = m2.worker.command('review.open')
  await new Promise((r) => setTimeout(r, 20))
  release2()
  const both = (await Promise.all([first, second])).map(String)
  assert.ok(both.every((r) => /new tab/.test(r)))
  assert.equal(env2.count('orca tab create'), 2)
  // The busy mark is released: a later open goes through.
  env2.gate = null
  assert.match(String(await m2.worker.command('review.open')), /Switched|Reopened/)
})

test('the busy mark is released after a failure', async () => {
  const env = new Env()
  const m = await mount(env)
  env.urlResult = { code: 3, stdout: '', stderr: 'boom' }
  await failure(m.worker.command('review.open'))
  env.urlResult = null
  assert.match(String(await m.worker.command('review.open')), /new tab/)
})

test('no active workspace, more than one, or an SSH workspace is an error that says why', async () => {
  const env = new Env()
  const m = await mount(env)
  env.worktrees = [{ path: PATH, isActive: false, hostId: 'local' }]
  assert.match(await failure(m.worker.command('review.open')), /no active workspace/)
  env.worktrees = [
    { path: PATH, isActive: true, hostId: 'local' },
    { path: '/ws/b', isActive: true, hostId: 'local' },
  ]
  assert.match(await failure(m.worker.command('review.open')), /more than one/)
  env.worktrees = [{ path: PATH, isActive: true, hostId: 'ssh-1' }]
  assert.match(await failure(m.worker.command('review.open')), /only workspaces on this Mac/)
  assert.equal(env.count('serp'), 0)
  assert.equal(env.count('orca tab create'), 0)
})

test('a Develop workspace with no PR gets a notice and no tab', async () => {
  const env = new Env()
  env.session = { id: 3, develop: true, kind: { type: 'local_branch' } }
  env.prSession = { code: 1, stdout: '', stderr: `no open pull request for the branch (see http://127.0.0.1:3939/?token=${TOKEN})` }
  const m = await mount(env)
  const result = String(await m.worker.command('review.open'))
  assert.match(result, /No open pull request was found/)
  assert.match(result, /in Develop in the serpiff app/)
  assert.match(result, /no open pull request for the branch/)
  assert.equal(env.count('orca tab'), 0)
  assert.equal(env.count('serp session url'), 0)
  assertNoSecrets(m, result)
})

test('a Develop workspace with a PR opens the PR session', async () => {
  const env = new Env()
  env.session = { id: 3, develop: true, kind: { type: 'local_branch' } }
  env.prSession = ok(JSON.stringify({ id: 9, develop: true, kind: { type: 'pull_request' } }))
  const m = await mount(env)
  await m.worker.command('review.open')
  assert.ok(env.calls.includes(`serp session add ${PATH} --type pr --json`))
  assert.ok(env.calls.includes('serp session url 9 --type id --review-only'))
  assert.equal(env.count('orca tab create'), 1)
})

test('a non-Develop branch session opens without asking for a PR', async () => {
  const env = new Env()
  env.session = { id: 4, develop: false, kind: { type: 'local_branch' } }
  const m = await mount(env)
  await m.worker.command('review.open')
  assert.ok(!env.calls.some((c) => c.includes('--type pr')))
  assert.ok(env.calls.includes('serp session url 4 --type id --review-only'))
})

test('a failed PR lookup other than exit 1 is an error', async () => {
  const env = new Env()
  env.session = { id: 3, develop: true, kind: { type: 'local_branch' } }
  env.prSession = { code: 4, stdout: '', stderr: 'internal' }
  const m = await mount(env)
  assert.match(await failure(m.worker.command('review.open')), /exit 4/)
})

test('an old serp (exit 2 from session url) asks for an update', async () => {
  const env = new Env()
  env.urlResult = { code: 2, stdout: '', stderr: `unrecognized subcommand 'url'` }
  const m = await mount(env)
  assert.match(await failure(m.worker.command('review.open')), /Update serpiff/)
  assert.equal(env.count('orca tab'), 0)
})

test('a URL that is not the local serpiff is refused without showing it', async () => {
  const env = new Env()
  env.urlResult = ok(`https://evil.example/?token=${TOKEN}\n`)
  const m = await mount(env)
  const message = await failure(m.worker.command('review.open'))
  assert.ok(!message.includes('evil') && !message.includes(TOKEN))
  assert.equal(env.count('orca tab'), 0)
  env.urlResult = ok('not a url\n')
  assert.ok(!(await failure(m.worker.command('review.open'))).includes('not a url'))
  assertNoSecrets(m)
})

test('a missing serp or orca, a timeout and a cancel each have a plain message', async () => {
  for (const [kind, pattern] of [
    ['enoent', /Could not find `serp`/],
    ['timeout', /did not finish in time/],
    ['aborted', /Cancelled/],
  ] as const) {
    const env = new Env()
    env.hook = (line) => {
      if (line.startsWith('serp session add')) throw new RunError(kind)
    }
    const m = await mount(env)
    assert.match(await failure(m.worker.command('review.open')), pattern)
    assertNoSecrets(m)
  }
  const env = new Env()
  env.hook = (line) => {
    if (line.startsWith('orca worktree ps')) throw new RunError('enoent')
  }
  const m = await mount(env)
  assert.match(await failure(m.worker.command('review.open')), /Could not find `orca`/)
})

test('an orca failure is reported by its code, with the message redacted', async () => {
  const env = new Env()
  env.hook = (line) => {
    if (line.startsWith('orca tab create')) {
      return orcaFail('browser_unavailable', `cannot open http://127.0.0.1:3939/?token=${TOKEN}&x=1 token=${TOKEN} now`)
    }
  }
  const m = await mount(env)
  const message = await failure(m.worker.command('review.open'))
  assert.match(message, /browser_unavailable/)
  assert.ok(!message.includes(TOKEN) && !message.includes('127.0.0.1'))
  assertNoSecrets(m, message)
})

test('serp stderr is redacted in errors', async () => {
  const env = new Env()
  env.urlResult = { code: 5, stdout: '', stderr: `failed for http://127.0.0.1:3939/?token=${TOKEN}` }
  const m = await mount(env)
  const message = await failure(m.worker.command('review.open'))
  assert.match(message, /exit 5/)
  assert.ok(!message.includes(TOKEN) && !message.includes('127.0.0.1'))
  assertNoSecrets(m, message)
})

test('an unexpected exception is not shown with its message', async () => {
  const env = new Env()
  env.hook = () => {
    throw new TypeError(`bad ${env.url}`)
  }
  const m = await mount(env)
  const message = await failure(m.worker.command('review.open'))
  assert.ok(!message.includes(TOKEN))
  assertNoSecrets(m, message)
})

test('a failed GitHub lookup is not called "no PR"; the reason is shown and no tab is made', async () => {
  const env = new Env()
  env.session = { id: 3, develop: true, kind: { type: 'local_branch' } }
  env.prSession = { code: 1, stdout: '', stderr: 'could not query GitHub: bad credentials' }
  const m = await mount(env)
  const result = String(await m.worker.command('review.open'))
  assert.match(result, /No open pull request was found/)
  assert.match(result, /serp said: could not query GitHub: bad credentials/)
  assert.ok(!/has no open pull request yet/.test(result))
  assert.equal(env.count('orca tab'), 0)
})

test('a note on stderr of a successful session add is shown, for a new tab and for a switch', async () => {
  const env = new Env()
  env.addNote = `note: could not look up the pull request (see http://127.0.0.1:3939/?token=${TOKEN})\n`
  const m = await mount(env)
  const first = String(await m.worker.command('review.open'))
  assert.match(first, /new tab\. serp said: note: could not look up the pull request/)
  const second = String(await m.worker.command('review.open'))
  assert.match(second, /^Switched to the serpiff Review tab\. serp said: note:/)
  assertNoSecrets(m, first, second)
})

test('goto worked but switch failed: the next run reuses the tab and makes no second one', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  env.port = 4040
  env.hook = (line) => {
    if (line.startsWith('orca tab switch')) return orcaFail('action_failed', 'the window went away')
  }
  assert.match(await failure(m.worker.command('review.open')), /action_failed/)
  env.hook = null
  env.calls.length = 0
  await m.worker.command('review.open')
  assert.equal(env.count('orca tab create'), 0)
  assert.equal(env.count('orca goto --page page-1'), 1)
  assert.equal(env.count('orca tab switch --page page-1'), 1)
})

test('the whole command gets 25 s and each child gets what is left', async () => {
  const env = new Env()
  env.hook = (line) => {
    if (line.startsWith('serp session add')) env.clock += 20_000
  }
  const m = await mount(env)
  await m.worker.command('review.open')
  const url = env.timeouts.find((t) => t.line.startsWith('serp session url'))!
  assert.equal(url.timeoutMs, 5_000)
  const ps = env.timeouts.find((t) => t.line.startsWith('orca worktree ps'))!
  assert.equal(ps.timeoutMs, 25_000)
})

test('with less than 5 s left, tab create is not started', async () => {
  const env = new Env()
  env.hook = (line) => {
    if (line.startsWith('serp session url')) env.clock += 21_000
  }
  const m = await mount(env)
  const message = await failure(m.worker.command('review.open'))
  assert.match(message, /did not finish in time.*run the command again/)
  assert.equal(env.count('orca tab create'), 0)
  // The next run starts with a new 25 s.
  env.hook = null
  assert.match(String(await m.worker.command('review.open')), /new tab/)
})

test('a spent budget stops before the next child starts', async () => {
  const env = new Env()
  env.hook = (line) => {
    if (line.startsWith('serp session add')) env.clock += 26_000
  }
  const m = await mount(env)
  assert.match(await failure(m.worker.command('review.open')), /did not finish in time/)
  assert.equal(env.count('serp session url'), 0)
})

test('a token with odd characters is replaced in every form, even where redact would not know it', async () => {
  const env = new Env()
  env.token = 'a+b/c=d e'
  const odd = encodeURIComponent(env.token)
  env.urlResult = null
  env.hook = (line) => {
    if (line.startsWith('orca tab create')) return orcaFail('browser_unavailable', `raw ${env.token} and ${odd} here`)
  }
  env.urlResult = ok(`http://127.0.0.1:3939/?token=${odd}\n`)
  const m = await mount(env)
  const message = await failure(m.worker.command('review.open'))
  assert.ok(!message.includes(env.token) && !message.includes(odd) && !message.includes('b/c'))
  assert.ok(!JSON.stringify(m.worker.logs).includes(odd))
})

const prCall = (id: number) => ok(JSON.stringify({ id, develop: true, kind: { type: 'pull_request' } }))
const developBranch = { id: 3, develop: true, kind: { type: 'local_branch' } }

test('a different session id goes through goto in the same tab; the same id only switches', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  env.session = { id: 8, develop: false, kind: { type: 'pull_request' } }
  env.calls.length = 0
  const result = String(await m.worker.command('review.open'))
  assert.match(result, /Reopened/)
  assert.equal(env.count('orca goto --page page-1'), 1)
  assert.ok(env.calls.some((c) => c.startsWith('orca goto') && c.includes('session=8')))
  assert.equal(env.count('orca tab create'), 0)
  assert.deepEqual(Object.values(m.host.data().storage as Record<string, unknown>), [
    { pageId: 'page-1', origin: 'http://127.0.0.1:3939', session: '8', mode: 'split-right' },
  ])
  env.calls.length = 0
  assert.match(String(await m.worker.command('review.open')), /Switched/)
  assert.equal(env.count('orca goto'), 0)
})

test('a value stored without a session id still reuses the tab', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  m.host.respond('storage.get', { value: { pageId: 'page-1', origin: 'http://127.0.0.1:3939' } })
  env.calls.length = 0
  await m.worker.command('review.open')
  assert.equal(env.count('orca tab create'), 0)
  assert.equal(env.count('orca tab switch --page page-1'), 1)
})

test('Develop with no PR found shows the remembered tab again, with the reason', async () => {
  const env = new Env()
  env.session = developBranch
  env.prSession = prCall(9)
  const m = await mount(env)
  await m.worker.command('review.open')
  env.prSession = { code: 1, stdout: '', stderr: 'the pull request is merged' }
  env.calls.length = 0
  const result = String(await m.worker.command('review.open'))
  assert.match(result, /^Switched to the serpiff Review tab\. serp said: the pull request is merged/)
  assert.ok(env.calls.includes('serp session url 9 --type id --review-only'))
  assert.equal(env.count('orca tab create'), 0)
  assertNoSecrets(m, result)
})

test('Develop with no PR found and no usable tab gives the notice and makes no tab', async () => {
  const env = new Env()
  env.session = developBranch
  env.prSession = prCall(9)
  const m = await mount(env)
  await m.worker.command('review.open')
  env.prSession = { code: 1, stdout: '', stderr: 'merged' }

  env.tabs.delete('page-1')
  env.calls.length = 0
  assert.match(String(await m.worker.command('review.open')), /No open pull request was found/)
  assert.equal(env.count('orca tab create'), 0)
  assert.equal(env.count('serp session url'), 0)

  // The tab is back but its session is gone: the notice, not a new tab.
  env.tabs.set('page-1', { url: 'http://127.0.0.1:3939/' })
  env.hook = (line) => {
    if (line.startsWith('serp session url')) return { code: 1, stdout: '', stderr: 'no such session' }
  }
  env.calls.length = 0
  assert.match(String(await m.worker.command('review.open')), /No open pull request was found/)
  assert.equal(env.count('orca tab create'), 0)

  // A tab on another site is not used either.
  env.hook = null
  env.tabs.get('page-1')!.url = 'https://example.com/'
  assert.match(String(await m.worker.command('review.open')), /No open pull request was found/)
  assert.equal(env.count('orca tab create'), 0)
})

test('the fallback does not hide a timeout or a cancel', async () => {
  const env = new Env()
  env.session = developBranch
  env.prSession = prCall(9)
  const m = await mount(env)
  await m.worker.command('review.open')
  env.prSession = { code: 1, stdout: '', stderr: 'merged' }
  env.hook = (line) => {
    if (line.startsWith('serp session url')) throw new RunError('timeout')
  }
  assert.match(await failure(m.worker.command('review.open')), /did not finish in time/)
  env.hook = (line) => {
    if (line.startsWith('serp session url')) throw new RunError('aborted')
  }
  assert.match(await failure(m.worker.command('review.open')), /Cancelled/)
})

test('a token that crosses the 300 character cut is hidden whole', async () => {
  const env = new Env()
  const m = await mount(env)
  await m.worker.command('review.open')
  env.hook = (line) => {
    if (line.startsWith('orca tab switch')) return orcaFail('action_failed', `${'a'.repeat(296)} ${TOKEN} end`)
  }
  const message = await failure(m.worker.command('review.open'))
  assert.ok(!message.includes('sekr'), message)
  assertNoSecrets(m, message)
})

test('a missing serp shows the install command whole, and a missing orca does not', async () => {
  const command = 'gh release download -R serpiff/serpiff -p install.sh -O - | sh'
  const env = new Env()
  env.hook = (line) => {
    if (line.startsWith('serp session add')) throw new RunError('enoent')
  }
  const m = await mount(env)
  const message = await failure(m.worker.command('review.open'))
  assert.ok(message.split('\n').includes(command), message)
  assert.match(message, /not installed/)
  assert.match(message, /somewhere else/)
  assert.equal(env.count('orca tab'), 0)
  assert.ok(!m.worker.host.calls.some((c) => JSON.stringify(c).includes('install.sh')))

  const env2 = new Env()
  env2.hook = (line) => {
    if (line.startsWith('orca worktree ps')) throw new RunError('enoent')
  }
  const m2 = await mount(env2)
  const message2 = await failure(m2.worker.command('review.open'))
  assert.match(message2, /Could not find `orca`/)
  assert.ok(!message2.includes('install.sh'))
})

test('off macOS a missing serp only says that serpiff is for Apple Silicon Macs', async () => {
  for (const platform of ['linux', 'win32']) {
    const env = new Env()
    env.platform = platform
    env.hook = (line) => {
      if (line.startsWith('serp session add')) throw new RunError('enoent')
    }
    const m = await mount(env)
    const message = await failure(m.worker.command('review.open'))
    assert.match(message, /only on Macs with Apple Silicon/)
    assert.ok(!message.includes('install.sh') && !message.includes('PATH of your login shell'), message)
  }
  // On a Mac the command is there, together with the same statement.
  const env = new Env()
  env.hook = (line) => {
    if (line.startsWith('serp session add')) throw new RunError('enoent')
  }
  const message = await failure((await mount(env)).worker.command('review.open'))
  assert.match(message, /install\.sh/)
  assert.match(message, /only on Macs with Apple Silicon/)
})

test('serp missing from the PATH is run from /Applications/serpiff.app, for the whole run', async () => {
  const env = new Env()
  env.missing.add('serp')
  const m = await mount(env)
  assert.match(String(await m.worker.command('review.open')), /new tab/)
  // One failed try on the PATH, then the app's serp for every call, with the same arguments.
  assert.deepEqual(env.serpVia[0], 'serp')
  assert.ok(env.serpVia.slice(1).length >= 2 && env.serpVia.slice(1).every((v) => v === APP_SERP))
  assert.ok(env.calls.includes('serp session url 7 --type id --review-only'))
  assert.ok(!env.calls.some((c) => c.includes('install.sh')))

  // The next run looks on the PATH again.
  env.missing.clear()
  env.serpVia.length = 0
  await m.worker.command('review.open')
  assert.ok(env.serpVia.length >= 2 && env.serpVia.every((v) => v === 'serp'))
})

test('serp missing from the PATH and from the app gives the install command', async () => {
  const env = new Env()
  env.missing.add('serp').add(APP_SERP)
  const m = await mount(env)
  const message = await failure(m.worker.command('review.open'))
  assert.ok(message.split('\n').includes('gh release download -R serpiff/serpiff -p install.sh -O - | sh'))
  assert.match(message, /\/Applications\/serpiff\.app/)
  assert.deepEqual(env.serpVia, ['serp', APP_SERP])
  assert.equal(env.count('orca tab'), 0)
})

test('only ENOENT switches to the app: a failing PATH serp does not', async () => {
  for (const code of [1, 2, 3]) {
    const env = new Env()
    env.hook = (line) => {
      if (line.startsWith('serp session add')) return { code, stdout: '', stderr: 'broken' }
    }
    const m = await mount(env)
    assert.match(await failure(m.worker.command('review.open')), new RegExp(`exit ${code}`))
    assert.deepEqual(env.serpVia, ['serp'])
  }
  for (const kind of ['timeout', 'aborted', 'failed'] as const) {
    const env = new Env()
    env.hook = (line) => {
      if (line.startsWith('serp session add')) throw new RunError(kind)
    }
    const m = await mount(env)
    await failure(m.worker.command('review.open'))
    assert.deepEqual(env.serpVia, ['serp'])
  }
})

test('off macOS the serp in the app is not tried', async () => {
  for (const platform of ['linux', 'win32']) {
    const env = new Env()
    env.platform = platform
    env.missing.add('serp')
    const m = await mount(env)
    await failure(m.worker.command('review.open'))
    assert.deepEqual(env.serpVia, ['serp'])
  }
})

// The dialog: failures and notices are shown in it, successes are not.

const INSTALL = 'gh release download -R serpiff/serpiff -p install.sh -O - | sh'

test('a failure shows the dialog with the reason and returns it instead of throwing', async () => {
  const env = new Env()
  env.dialogShown = true
  env.urlResult = { code: 2, stdout: '', stderr: '' }
  const m = await mount(env)
  const result = String(await m.worker.command('review.open'))
  assert.match(result, /Update serpiff/)
  assert.equal(env.dialogs.length, 1)
  assert.equal(env.dialogs[0].title, 'serpiff Review')
  assert.ok(env.dialogs[0].message.startsWith('Workspace: a\n\n'))
  assert.match(env.dialogs[0].message, /Update serpiff/)
  assert.equal(env.dialogs[0].copy, undefined)
  assert.equal(env.count('orca tab'), 0)
  assertNoSecrets(m, result, env.dialogs)
})

test('a notice with no PR shows the dialog and is returned', async () => {
  const env = new Env()
  env.dialogShown = true
  env.session = { id: 3, develop: true, kind: { type: 'local_branch' } }
  env.prSession = { code: 1, stdout: '', stderr: `no open pull request (see http://127.0.0.1:3939/?token=${TOKEN})` }
  const m = await mount(env)
  const result = String(await m.worker.command('review.open'))
  assert.match(result, /No open pull request was found/)
  assert.equal(env.dialogs.length, 1)
  assert.match(env.dialogs[0].message, /No open pull request was found/)
  assert.equal(env.count('orca tab'), 0)
  assertNoSecrets(m, result, env.dialogs)
})

test('a notice is returned, and a failure thrown as before, when the dialog cannot be shown', async () => {
  const env = new Env()
  env.session = { id: 3, develop: true, kind: { type: 'local_branch' } }
  env.prSession = { code: 1, stdout: '', stderr: 'none' }
  const m = await mount(env)
  assert.match(String(await m.worker.command('review.open')), /No open pull request was found/)
  assert.equal(env.dialogs.length, 1)

  const env2 = new Env()
  env2.urlResult = { code: 2, stdout: '', stderr: '' }
  const m2 = await mount(env2)
  assert.match(await failure(m2.worker.command('review.open')), /Update serpiff/)
  assert.equal(env2.dialogs.length, 1)
})

test('a dialog that throws is the same as one that could not be shown', async () => {
  const env = new Env()
  env.urlResult = { code: 2, stdout: '', stderr: '' }
  const host = mockHost({})
  const worker = await mountWorker({ default: (orca) => activateWith(orca, env.run, env.now, env.platform, async () => { throw new Error('boom') }) }, { host })
  assert.match(await failure(worker.command('review.open')), /Update serpiff/)
})

test('a missing serp gives the dialog the install command to copy, and does not run it', async () => {
  const env = new Env()
  env.dialogShown = true
  env.hook = (line) => {
    if (line.startsWith('serp session add')) throw new RunError('enoent')
  }
  const m = await mount(env)
  const result = String(await m.worker.command('review.open'))
  assert.ok(result.split('\n').includes(INSTALL))
  assert.equal(env.dialogs[0].copy, INSTALL)
  assert.ok(env.dialogs[0].message.split('\n').includes(INSTALL))
  assert.ok(!env.calls.some((c) => c.includes('install.sh')))
})

test('off macOS the dialog gets no install command', async () => {
  const env = new Env()
  env.platform = 'linux'
  env.hook = (line) => {
    if (line.startsWith('serp session add')) throw new RunError('enoent')
  }
  const m = await mount(env)
  await failure(m.worker.command('review.open'))
  assert.equal(env.dialogs[0].copy, undefined)
  assert.match(env.dialogs[0].message, /Apple Silicon/)
})

test('a detached HEAD gets its own sentence when serp session add exits 1, with serp\'s reason', async () => {
  const env = new Env()
  env.dialogShown = true
  env.worktrees[0].branch = ''
  env.hook = (line) => {
    if (line.startsWith('serp session add')) return { code: 1, stdout: '', stderr: `ブランチがありません (http://127.0.0.1:3939/?token=${TOKEN})` }
  }
  const m = await mount(env)
  const result = String(await m.worker.command('review.open'))
  assert.match(result, /detached HEAD/)
  assert.match(result, /workspace that has a branch/)
  assert.match(result, /serp said: ブランチがありません/)
  assert.equal(env.dialogs.length, 1)
  assertNoSecrets(m, result, env.dialogs)
})

test('a detached HEAD does not stop serp: it is used only to pick the sentence for exit 1', async () => {
  const env = new Env()
  env.worktrees[0].branch = ''
  const m = await mount(env)
  assert.match(String(await m.worker.command('review.open')), /new tab/)
  const env2 = new Env()
  env2.worktrees[0].branch = ''
  env2.hook = (line) => {
    if (line.startsWith('serp session add')) return { code: 4, stdout: '', stderr: 'boom' }
  }
  const message = await failure((await mount(env2)).worker.command('review.open'))
  assert.match(message, /exit 4/)
  assert.ok(!/detached/.test(message))
  const env3 = new Env()
  env3.hook = (line) => {
    if (line.startsWith('serp session add')) return { code: 1, stdout: '', stderr: 'nope' }
  }
  const message3 = await failure((await mount(env3)).worker.command('review.open'))
  assert.match(message3, /exit 1/)
  assert.ok(!/detached/.test(message3))
  // A folder workspace has no branch either, but is not a detached HEAD.
  const env4 = new Env()
  env4.worktrees[0].branch = ''
  env4.worktrees[0].workspaceKind = 'folder'
  env4.hook = env3.hook
  assert.ok(!/detached/.test(await failure((await mount(env4)).worker.command('review.open'))))
})

test('a success shows no dialog, also with a serp note', async () => {
  const env = new Env()
  env.dialogShown = true
  env.addNote = 'a note'
  const m = await mount(env)
  assert.match(String(await m.worker.command('review.open')), /new tab.*serp said: a note/)
  assert.match(String(await m.worker.command('review.open')), /Switched/)
  assert.equal(env.dialogs.length, 0)
})

test('a cancel and an open already in progress show no dialog', async () => {
  const env = new Env()
  env.dialogShown = true
  env.hook = (line) => {
    if (line.startsWith('serp session add')) throw new RunError('aborted')
  }
  const m = await mount(env)
  assert.match(await failure(m.worker.command('review.open')), /Cancelled/)
  assert.equal(env.dialogs.length, 0)

  const env2 = new Env()
  env2.dialogShown = true
  let release!: () => void
  env2.gate = new Promise<void>((r) => (release = r))
  const m2 = await mount(env2)
  const first = m2.worker.command('review.open')
  await new Promise((r) => setTimeout(r, 20))
  assert.match(String(await m2.worker.command('review.open')), /Already opening/)
  release()
  await first
  assert.equal(env2.dialogs.length, 0)
})

test('the dialog is still shown after the 25 s are spent', async () => {
  const env = new Env()
  env.dialogShown = true
  env.hook = (line) => {
    if (line.startsWith('serp session add')) env.clock += 26_000
  }
  const m = await mount(env)
  assert.match(String(await m.worker.command('review.open')), /did not finish in time/)
  assert.equal(env.dialogs.length, 1)
})

test('nothing in the dialog holds the token or a URL', async () => {
  const env = new Env()
  env.dialogShown = true
  env.hook = (line) => {
    if (line.startsWith('serp session add')) return { code: 3, stdout: '', stderr: `failed at http://127.0.0.1:3939/?token=${TOKEN} token=${TOKEN}` }
  }
  const m = await mount(env)
  const result = String(await m.worker.command('review.open'))
  assertNoSecrets(m, result, env.dialogs)
})

test('an exception from a child is not shown with its message, in the dialog too', async () => {
  const env = new Env()
  env.dialogShown = true
  env.hook = (line) => {
    if (line.startsWith('serp session add')) throw new TypeError(`secret ${TOKEN}`)
  }
  const m = await mount(env)
  const result = String(await m.worker.command('review.open'))
  assert.ok(!result.includes('secret'))
  assert.ok(!JSON.stringify(env.dialogs).includes('secret'))
  assertNoSecrets(m, result, env.dialogs)
})

test('the dialog has no workspace line when the workspace was not known', async () => {
  const env = new Env()
  env.dialogShown = true
  env.worktrees[0].isActive = false
  const m = await mount(env)
  await m.worker.command('review.open')
  assert.ok(!env.dialogs[0].message.includes('Workspace:'))
  assert.match(env.dialogs[0].message, /no active workspace/)
})

// Running the command again closes the Review tab.

const expressionOf = (env: Env, i = 0): string => env.evals[i]

async function opened(env: Env, settings: Record<string, string> = {}) {
  const m = await mount(env, settings)
  await m.worker.command('review.open')
  env.calls.length = 0
  return m
}

test('a split tab that the page lets go is closed, with no serp call and no dialog', async () => {
  const env = new Env()
  const m = await opened(env)
  env.prepare = 'ok'
  const result = String(await m.worker.command('review.open'))
  assert.match(result, /Closed/)
  assert.equal(env.closes.length, 1)
  assert.ok(env.closes[0].includes('--page page-1'))
  assert.ok(env.closes[0].includes(`--worktree path:${PATH}`))
  assert.equal(env.count('serp'), 0)
  assert.equal(env.count('orca worktree ps'), 1)
  assert.equal(env.dialogs.length, 0)
  // A split tab is closed by `active` alone: the page is not asked about the focus.
  assert.match(expressionOf(env), /focusedSince: null/)
  assert.deepEqual(m.host.data().storage, {})
  assertNoSecrets(m, result)
  // The run after that opens a new tab.
  assert.match(String(await m.worker.command('review.open')), /new tab/)
  assert.equal(env.count('orca tab create'), 1)
})

test('a full-width tab is asked with focusedSince, 3 s before the command', async () => {
  const env = new Env()
  const m = await opened(env, { openMode: 'full' })
  env.prepare = 'ok'
  const before = env.clock
  assert.match(String(await m.worker.command('review.open')), /Closed/)
  assert.match(expressionOf(env), new RegExp(`focusedSince: ${before - 3000}`))
})

test('the mode the tab was opened with decides, not the setting now', async () => {
  const env = new Env()
  const m = await opened(env, { openMode: 'full' })
  m.host.respond('settings.get', 'split-right')
  env.prepare = 'unfocused'
  await m.worker.command('review.open')
  assert.match(expressionOf(env), /focusedSince: \d+/)
})

test('a value stored without a mode uses the setting now, and a reuse keeps the mode', async () => {
  const env = new Env()
  const m = await mount(env)
  m.host.respond('storage.get', { value: { pageId: 'page-1', origin: 'http://127.0.0.1:3939', session: '7' } })
  env.tabs.set('page-1', { url: env.url })
  env.prepare = 'ok'
  assert.match(String(await m.worker.command('review.open')), /Closed/)
  assert.match(expressionOf(env), /focusedSince: null/)
  // Reuse after a changed token: the stored mode survives the rewrite.
  const env2 = new Env()
  const m2 = await mount(env2, { openMode: 'full' })
  await m2.worker.command('review.open')
  env2.token = 'another-token'
  await m2.worker.command('review.open')
  const kept = Object.values(m2.host.data().storage)[0] as { mode?: string }
  assert.equal(kept.mode, 'full')
})

test('unfocused, disconnected, unknown answers and an old web go the usual way', async () => {
  for (const answer of ['unfocused', 'disconnected', 'unsupported', 'surprise', '']) {
    const env = new Env()
    const m = await opened(env)
    env.prepare = answer
    assert.match(String(await m.worker.command('review.open')), /Switched/)
    assert.equal(env.closes.length, 0)
    assert.ok(env.count('serp') > 0)
  }
})

test('a draft only switches to the tab, with no serp call', async () => {
  const env = new Env()
  const m = await opened(env)
  env.prepare = 'draft'
  assert.match(String(await m.worker.command('review.open')), /not saved.*Switched/)
  assert.equal(env.closes.length, 0)
  assert.equal(env.count('orca tab switch'), 1)
  assert.equal(env.count('serp'), 0)
  assert.equal(env.dialogs.length, 0)
})

test('a failing eval, or an answer from another origin, goes the usual way', async () => {
  const env = new Env()
  const m = await opened(env)
  env.prepare = orcaFail('browser_error', 'evaluation failed')
  assert.match(String(await m.worker.command('review.open')), /Switched/)
  env.prepare = ok('not json')
  assert.match(String(await m.worker.command('review.open')), /Switched/)
  env.prepare = 'ok'
  env.evalOrigin = 'https://elsewhere.example'
  assert.match(String(await m.worker.command('review.open')), /Switched/)
  assert.equal(env.closes.length, 0)
})

test('a tab that is not the last used, on another site, or with a load error is not closed', async () => {
  for (const change of [
    (t: { url: string; loadError?: unknown; active?: boolean }) => (t.active = false),
    (t: { url: string; loadError?: unknown; active?: boolean }) => (t.url = 'https://elsewhere.example/'),
    (t: { url: string; loadError?: unknown; active?: boolean }) => (t.loadError = { code: -102 }),
  ]) {
    const env = new Env()
    const m = await opened(env)
    env.prepare = 'ok'
    change(env.tabs.get('page-1')!)
    await m.worker.command('review.open')
    assert.equal(env.closes.length, 0)
    assert.equal(env.evals.length, 0)
  }
})

test('with no remembered tab nothing extra is asked of orca', async () => {
  const env = new Env()
  const m = await mount(env)
  env.prepare = 'ok'
  await m.worker.command('review.open')
  assert.equal(env.evals.length, 0)
  assert.equal(env.closes.length, 0)
  assert.equal(env.count('orca tab list'), 1)
})

test('a close that fails is a failure and does not open anything; a tab already gone counts as closed', async () => {
  const env = new Env()
  const m = await opened(env)
  env.prepare = 'ok'
  env.closeResult = orcaFail('action_failed', 'could not close')
  env.dialogShown = true
  const result = String(await m.worker.command('review.open'))
  assert.match(result, /could not close/)
  assert.equal(env.dialogs.length, 1)
  assert.equal(env.count('serp'), 0)
  assert.equal(env.count('orca tab create'), 0)
  assert.equal(env.count('orca goto'), 0)

  env.closeResult = orcaFail('browser_tab_not_found', 'No such tab')
  env.dialogs.length = 0
  assert.match(String(await m.worker.command('review.open')), /Closed/)
  assert.equal(env.dialogs.length, 0)
  assert.equal(env.count('serp'), 0)
})

test('repeated presses while it is closing close once', async () => {
  const env = new Env()
  const m = await opened(env)
  env.prepare = 'ok'
  let release!: () => void
  const gate = new Promise<void>((r) => (release = r))
  env.hook = async (line) => {
    if (line.startsWith('orca eval')) await gate
  }
  const first = m.worker.command('review.open')
  await new Promise((r) => setTimeout(r, 20))
  assert.match(String(await m.worker.command('review.open')), /Already opening/)
  assert.match(String(await m.worker.command('review.open')), /Already opening/)
  release()
  assert.match(String(await first), /Closed/)
  assert.equal(env.closes.length, 1)
})

test('a page that does not answer in 3 s is passed over; the command running out of time or being cancelled still stops it', async () => {
  const env = new Env()
  const m = await opened(env)
  env.hook = (line) => {
    if (line.startsWith('orca eval')) throw new RunError('timeout')
  }
  assert.match(String(await m.worker.command('review.open')), /Switched/)
  assert.equal(env.closes.length, 0)
  assert.equal(env.timeouts.find((t) => t.line.startsWith('orca eval'))!.timeoutMs, 3_000)

  // With less than 3 s of the command left, the rest is the limit, and running out of it ends the command.
  const env2 = new Env()
  const m2 = await opened(env2)
  env2.hook = (line) => {
    if (line.startsWith('orca worktree ps')) env2.clock += 23_000
    if (line.startsWith('orca eval')) throw new RunError('timeout')
  }
  assert.match(await failure(m2.worker.command('review.open')), /did not finish in time/)
  assert.equal(env2.timeouts.filter((t) => t.line.startsWith('orca eval')).at(-1)!.timeoutMs, 2_000)

  const env3 = new Env()
  const m3 = await opened(env3)
  env3.hook = (line) => {
    if (line.startsWith('orca eval')) throw new RunError('aborted')
  }
  assert.match(await failure(m3.worker.command('review.open')), /Cancelled/)
  assert.equal(env3.count('serp'), 0)
})

// A worker that was stopped and started again has loaded nothing: the page is asked before it is reloaded.

/** A new worker on the same storage: what it remembers about loaded pages is gone. */
async function restarted(env: Env, first: Awaited<ReturnType<typeof mount>>) {
  await first.worker.deactivate()
  return await mount(env, {}, {}, first.host)
}

test('after a restart, an unfocused tab of the same session is only switched to, with no second question', async () => {
  const env = new Env()
  const m = await opened(env)
  const m2 = await restarted(env, m)
  env.prepare = 'unfocused'
  env.calls.length = 0
  env.evals.length = 0
  assert.match(String(await m2.worker.command('review.open')), /Switched/)
  assert.equal(env.count('orca goto'), 0)
  assert.equal(env.evals.length, 1)
  assert.match(env.evals[0], /prepareHide/)
})

test('after a restart, a tab that was not the last used asks status, and keeps a connected one of the same session', async () => {
  const env = new Env()
  const m = await opened(env)
  const m2 = await restarted(env, m)
  env.tabs.get('page-1')!.active = false
  env.statusAnswer = 'connected'
  env.evals.length = 0
  assert.match(String(await m2.worker.command('review.open')), /Switched/)
  assert.equal(env.count('orca goto'), 0)
  assert.equal(env.evals.length, 1)
  assert.match(env.evals[0], /status\(\)/)
  assert.ok(!/prepareHide\(\{/.test(env.evals[0]))
})

test('after a restart, another session is kept only for unsent text', async () => {
  for (const [answer, goto] of [['draft', 0], ['connected', 1], ['disconnected', 1], ['unsupported', 1]] as const) {
    const env = new Env()
    const m = await opened(env)
    const m2 = await restarted(env, m)
    env.session = { id: 9, develop: false, kind: { type: 'pull_request' } }
    env.tabs.get('page-1')!.active = false
    env.statusAnswer = answer
    env.calls.length = 0
    const result = String(await m2.worker.command('review.open'))
    assert.equal(env.count('orca goto'), goto, answer)
    assert.match(result, goto === 0 ? /Switched/ : /Reopened/)
    if (goto === 0) {
      // The page still shows the old session, and the store says so.
      assert.equal((Object.values(m2.host.data().storage)[0] as { session: string }).session, '7')
    }
  }
})

test('after a restart, unfocused with another session still asks whether there is unsent text', async () => {
  const env = new Env()
  const m = await opened(env)
  const m2 = await restarted(env, m)
  env.session = { id: 9, develop: false, kind: { type: 'pull_request' } }
  env.prepare = 'unfocused'
  env.statusAnswer = 'draft'
  env.evals.length = 0
  assert.match(String(await m2.worker.command('review.open')), /Switched/)
  assert.equal(env.count('orca goto'), 0)
  assert.equal(env.evals.length, 2)
  assert.match(env.evals[1], /status\(\)/)
})

test('after a restart, a disconnected page and a web without status are reloaded', async () => {
  for (const [prepare, status] of [['disconnected', 'connected'], ['unsupported', 'connected'], ['unfocused', 'x'], ['surprise', 'disconnected'], ['surprise', 'unsupported']] as const) {
    const env = new Env()
    const m = await opened(env)
    const m2 = await restarted(env, m)
    env.prepare = prepare
    env.statusAnswer = status
    env.calls.length = 0
    env.evals.length = 0
    const result = String(await m2.worker.command('review.open'))
    if (prepare === 'unfocused') {
      // Unfocused says connected; the same session is kept whatever `status` would say.
      assert.match(result, /Switched/)
      continue
    }
    assert.match(result, /Reopened/, `${prepare}/${status}`)
    assert.equal(env.count('orca goto'), 1)
    // What the page said to prepareHide is not asked again.
    if (prepare !== 'surprise') assert.equal(env.evals.length, 1)
  }
})

test('a tab with a load error, or at another origin, is reloaded without asking the page', async () => {
  const env = new Env()
  const m = await opened(env)
  env.tabs.get('page-1')!.loadError = { code: -102 }
  env.evals.length = 0
  assert.match(String(await m.worker.command('review.open')), /Reopened/)
  assert.equal(env.evals.length, 0)

  const env2 = new Env()
  const m2 = await opened(env2)
  env2.port = 4040
  assert.match(String(await m2.worker.command('review.open')), /Reopened/)
  assert.ok(env2.evals.every((e) => !/status\(\)/.test(e)))
})

test('the remembered tab of a Develop worktree with no PR is checked the same way after a restart', async () => {
  const env = new Env()
  const m = await opened(env)
  const m2 = await restarted(env, m)
  env.session = { id: 3, develop: true, kind: { type: 'local_branch' } }
  env.prSession = { code: 1, stdout: '', stderr: 'merged' }
  env.statusAnswer = 'draft'
  env.tabs.get('page-1')!.active = false
  env.calls.length = 0
  assert.match(String(await m2.worker.command('review.open')), /Switched.*serp said: merged/)
  assert.equal(env.count('orca goto'), 0)
})
