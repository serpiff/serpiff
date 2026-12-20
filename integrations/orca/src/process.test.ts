import { assert, test } from 'orca/testing'
import { envFor, execCommand } from './worker'
import { RunError } from './opener'

const node = (script: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
  execCommand(process.execPath, ['-e', script], { timeoutMs: 10_000, ...options })

async function kind(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (e) {
    assert.ok(e instanceof RunError)
    // The error carries only its kind, never the command line.
    assert.ok(!String(e.message).includes('SECRETARG') && !String(e.message).includes(process.execPath))
    return e.kind
  }
  return 'resolved'
}

test('exit codes and output come back as a result, also when not 0', async () => {
  assert.deepEqual(await node('process.stdout.write("hi")'), { code: 0, stdout: 'hi', stderr: '' })
  const r = await node('process.stderr.write("bad"); process.exit(3) // SECRETARG')
  assert.equal(r.code, 3)
  assert.equal(r.stderr, 'bad')
})

test('a missing command is enoent', async () => {
  assert.equal(await kind(execCommand('/nonexistent/SECRETARG', ['SECRETARG'], { timeoutMs: 1000 })), 'enoent')
})

test('a child that runs too long is a timeout', async () => {
  assert.equal(await kind(node('setTimeout(() => {}, 20000) // SECRETARG', { timeoutMs: 200 })), 'timeout')
})

test('an abort is aborted, before and during the run', async () => {
  const early = new AbortController()
  early.abort()
  assert.equal(await kind(node('1', { signal: early.signal })), 'aborted')
  const late = new AbortController()
  const p = node('setTimeout(() => {}, 20000) // SECRETARG', { signal: late.signal })
  setTimeout(() => late.abort(), 100)
  assert.equal(await kind(p), 'aborted')
})

test('serp is run with SERPIFF_START_HIDDEN=1 on top of the environment, orca as it is', async () => {
  assert.deepEqual(envFor('serp', { PATH: '/bin' }), { PATH: '/bin', SERPIFF_START_HIDDEN: '1' })
  assert.deepEqual(envFor('/Applications/serpiff.app/Contents/MacOS/serp', {}), { SERPIFF_START_HIDDEN: '1' })
  assert.equal(envFor('orca', { PATH: '/bin' }), undefined)
  const r = await execCommand(process.execPath, ['-e', 'process.stdout.write(process.env.SERPIFF_START_HIDDEN ?? "none")'], { timeoutMs: 10_000, env: envFor('serp', process.env) })
  assert.equal(r.stdout, '1')
})
