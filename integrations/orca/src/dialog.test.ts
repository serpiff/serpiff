import { assert, test } from 'orca/testing'
import { COPY_BUTTON, dialogArgs, OSASCRIPT } from './dialog'
import { createDialog, type DialogChild, type Spawn } from './worker'

test('the script is fixed and the title, text and command are arguments after --', () => {
  const texts = [
    'line one\nline two\n\nline four',
    `a "double" and 'single' quote and a backslash \\ and a tab\t`,
    '-e display dialog "injected"',
    '--help',
    '日本語の文と English と絵文字',
    'tell application "Finder" to quit',
  ]
  for (const message of texts) {
    const args = dialogArgs({ title: 'serpiff Review', message })
    const dash = args.indexOf('--')
    assert.deepEqual(args.slice(dash), ['--', 'serpiff Review', message])
    // Everything before `--` is the same script whatever the text is, and holds none of it.
    assert.deepEqual(args.slice(0, dash), dialogArgs({ title: 'x', message: 'y' }).slice(0, dash))
    assert.ok(!args.slice(0, dash).join('\n').includes(message))
    assert.ok(args.slice(0, dash).every((a, i) => (i % 2 === 0 ? a === '-e' : a !== '-e')))
  }
})

test('the Copy button exists only when there is something to copy, and the command is the third argument', () => {
  const without = dialogArgs({ title: 't', message: 'm' })
  assert.deepEqual(without.slice(without.indexOf('--')), ['--', 't', 'm'])
  const withCopy = dialogArgs({ title: 't', message: 'm', copy: '-n gh | sh' })
  assert.deepEqual(withCopy.slice(withCopy.indexOf('--')), ['--', 't', 'm', '-n gh | sh'])
  const script = withCopy.slice(0, withCopy.indexOf('--')).join('\n')
  assert.ok(script.includes(COPY_BUTTON))
  assert.ok(script.includes('set the clipboard to (item 3 of argv)'))
  assert.ok(script.includes('giving up after 300'))
  assert.ok(script.includes('activate'))
})

type Fake = DialogChild & { killed: boolean; emit(event: 'error' | 'exit', code?: number | null): void; unrefed: boolean }

function fakes() {
  const children: Fake[] = []
  const calls: { file: string; args: readonly string[]; options: unknown }[] = []
  const spawn: Spawn = (file, args, options) => {
    calls.push({ file, args, options })
    const handlers: Record<string, (a?: never) => void> = {}
    const child: Fake = {
      killed: false,
      unrefed: false,
      kill() {
        this.killed = true
        return true
      },
      unref() {
        this.unrefed = true
      },
      on(event: string, listener: (...a: never[]) => void) {
        handlers[event] = listener as never
        return this
      },
      emit(event, code) {
        if (event === 'exit') (handlers.exit as unknown as (c: number | null) => void)(code ?? null)
        else (handlers.error as unknown as (e: Error) => void)(new Error('spawn failed'))
      },
    } as Fake
    children.push(child)
    return child
  }
  return { spawn, children, calls }
}

test('a dialog counts as shown when its process is still there after the settle time', async () => {
  const f = fakes()
  const d = createDialog(f.spawn, 'darwin', 20)
  assert.equal(await d.show({ title: 't', message: 'm' }), true)
  assert.equal(f.calls[0].file, OSASCRIPT)
  assert.deepEqual(f.calls[0].options, { stdio: 'ignore', detached: true })
  assert.ok(f.children[0].unrefed)
  assert.ok(!f.children[0].killed)
})

test('a process that fails soon after the start (exit not 0, or cannot start) did not show it', async () => {
  const f = fakes()
  const d = createDialog(f.spawn, 'darwin', 200)
  const a = d.show({ title: 't', message: 'm' })
  f.children[0].emit('exit', 1)
  assert.equal(await a, false)
  const b = d.show({ title: 't', message: 'm' })
  f.children[1].emit('error')
  assert.equal(await b, false)
  const c = d.show({ title: 't', message: 'm' })
  f.children[2].emit('exit', 0)
  assert.equal(await c, true)
})

test('the dialog from before is ended before a new one, and only that one', async () => {
  const f = fakes()
  const d = createDialog(f.spawn, 'darwin', 10)
  await d.show({ title: 't', message: '1' })
  await d.show({ title: 't', message: '2' })
  assert.ok(f.children[0].killed)
  assert.ok(!f.children[1].killed)
  d.dispose()
  assert.ok(f.children[1].killed)
  // A dialog that is already over is not killed again.
  const g = fakes()
  const e = createDialog(g.spawn, 'darwin', 10)
  const p = e.show({ title: 't', message: '1' })
  g.children[0].emit('exit', 0)
  await p
  await e.show({ title: 't', message: '2' })
  assert.ok(!g.children[0].killed)
})

test('off macOS nothing is started', async () => {
  const f = fakes()
  assert.equal(await createDialog(f.spawn, 'linux', 10).show({ title: 't', message: 'm' }), false)
  assert.equal(f.calls.length, 0)
})

test('a spawn that throws is not shown', async () => {
  const d = createDialog(() => {
    throw new Error('x')
  }, 'darwin', 10)
  assert.equal(await d.show({ title: 't', message: 'm' }), false)
})

test('a dialog that this worker ended for a newer one, within the settle time, counts as shown', async () => {
  const f = fakes()
  const d = createDialog(f.spawn, 'darwin', 500)
  const first = d.show({ title: 't', message: '1' })
  const second = d.show({ title: 't', message: '2' })
  // The first child dies from the kill; its exit is a signal, not a code.
  f.children[0].emit('exit', null)
  assert.equal(await first, true)
  assert.ok(f.children[0].killed)
  f.children[1].emit('exit', 1)
  assert.equal(await second, false)
})
