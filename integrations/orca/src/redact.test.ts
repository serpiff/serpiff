import { assert, test } from 'orca/testing'
import { redact, scrub } from './redact'

test('redact removes URLs and token values', () => {
  const out = redact('open http://127.0.0.1:3939/?token=abc123&x=1 failed; token=abc123; --token abc123; Bearer abc123')
  assert.ok(!out.includes('abc123'))
  assert.ok(!out.includes('127.0.0.1'))
  assert.match(out, /^open <url> failed;/)
})

test('redact keeps ordinary text, squeezes whitespace and cuts long text', () => {
  assert.equal(redact('no  open\n pull request'), 'no open pull request')
  assert.equal(redact('x'.repeat(1000)).length, 303)
})

test('redact takes only the ASCII URL, so text after it stays', () => {
  assert.equal(redact('https://127.0.0.1:3939/?token=abc を開けません'), '<url> を開けません')
})

test('redact does not break ordinary prose about a token', () => {
  assert.equal(redact('GitHub token: not found.'), 'GitHub token: not found.')
})

test('redact hides JSON, percent-encoded and prefixed token forms', () => {
  assert.ok(!redact('{"token":"abc123","x":1}').includes('abc123'))
  assert.ok(!redact('{"start_token": "abc123"}').includes('abc123'))
  assert.ok(!redact('q=1&token%3Dabc123').includes('abc123'))
  assert.ok(!redact('start_token=abc123 next').includes('abc123'))
  assert.match(redact('start_token=abc123 next'), / next$/)
})

test('scrub replaces known values and their encoded forms', () => {
  const out = scrub('a b/c d | a%20b%2Fc%20d', ['a b/c d'])
  assert.equal(out, '<hidden> | <hidden>')
})

test('redact hides known secrets before it cuts, so a half token cannot stay', () => {
  const secret = 'sekret-token-123'
  const out = redact(`${'a'.repeat(295)}${secret}${'b'.repeat(50)}`, [secret])
  assert.ok(!out.includes('sekr'))
  assert.ok(out.length <= 303)
})
