import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { buildServiceWorker } from '../vite-plugin-pwa.ts'

const { sw, hash } = buildServiceWorker(path.resolve(import.meta.dirname, '..'))

describe('buildServiceWorker', () => {
  it('puts the decision in', () => {
    expect(sw).toContain('function decideAnswer(')
  })

  it('leaves no import, export or marker', () => {
    expect(sw).not.toMatch(/^\s*(import|export)\b/m)
    expect(sw).not.toContain('__DECISION__')
    expect(sw).not.toContain('__OFFLINE_HASH__')
    expect(sw).toContain(`serpiff-offline-${hash}`)
  })

  it('is a script that parses (only built, never run)', () => {
    expect(() => new Function(sw)).not.toThrow()
  })

  describe('push (docs/design.md §97)', () => {
    type Handler = (event: unknown) => void
    function load(clients: { url: string; focused?: boolean; navigate?: (u: string) => Promise<unknown>; focus: () => Promise<unknown> }[]) {
      const handlers: Record<string, Handler> = {}
      const shown: [string, Record<string, unknown>][] = []
      const opened: string[] = []
      const self = {
        location: { origin: 'https://mac.tail1.ts.net' },
        addEventListener: (type: string, fn: Handler) => (handlers[type] = fn),
        registration: { showNotification: async (t: string, o: Record<string, unknown>) => void shown.push([t, o]) },
        clients: { matchAll: async () => clients, openWindow: async (u: string) => void opened.push(u), claim: async () => {} },
      }
      new Function('self', sw)(self)
      return { handlers, shown, opened }
    }
    async function run(handler: Handler, event: Record<string, unknown>) {
      const waits: Promise<unknown>[] = []
      handler({ ...event, waitUntil: (p: Promise<unknown>) => waits.push(p) })
      expect(waits).toHaveLength(1)
      await Promise.all(waits)
    }

    it('shows the payload', async () => {
      const { handlers, shown } = load([])
      const data = { json: () => ({ title: 'CI failed', body: 'Fix it', url: '/?session=3', tag: 'ci:1' }) }
      await run(handlers.push!, { data })
      expect(shown).toEqual([['CI failed', { icon: '/pwa-192.png', data: { url: '/?session=3' }, body: 'Fix it', tag: 'ci:1' }]])
    })

    it('shows a plain serpiff notification when the payload cannot be read', async () => {
      const { handlers, shown } = load([])
      await run(handlers.push!, { data: { json: () => { throw new Error('no') } } })
      await run(handlers.push!, { data: null })
      expect(shown.map(([title]) => title)).toEqual(['serpiff', 'serpiff'])
    })

    it('navigates and focuses a window of the same origin', async () => {
      const navigate = vi.fn(async (u: string) => ({ focus: vi.fn(async () => {}), u }))
      const other = { url: 'https://example.com/', focus: vi.fn(async () => {}) }
      const mine = { url: 'https://mac.tail1.ts.net/x', navigate, focus: vi.fn(async () => {}) }
      const { handlers, opened } = load([other, mine])
      const close = vi.fn()
      await run(handlers.notificationclick!, { notification: { close, data: { url: '/?pr=abc' } } })
      expect(close).toHaveBeenCalled()
      expect(navigate).toHaveBeenCalledWith('https://mac.tail1.ts.net/?pr=abc')
      expect(opened).toEqual([])
      expect(other.focus).not.toHaveBeenCalled()
    })

    it('takes the focused window of the origin first', async () => {
      const back = { url: 'https://mac.tail1.ts.net/a', navigate: vi.fn(async () => ({ focus: vi.fn(async () => {}) })), focus: vi.fn(async () => {}) }
      const front = { url: 'https://mac.tail1.ts.net/b', focused: true, navigate: vi.fn(async () => ({ focus: vi.fn(async () => {}) })), focus: vi.fn(async () => {}) }
      const { handlers } = load([back, front])
      await run(handlers.notificationclick!, { notification: { close: () => {}, data: { url: '/?session=3' } } })
      expect(front.navigate).toHaveBeenCalled()
      expect(back.navigate).not.toHaveBeenCalled()
    })

    it('opens a new window when navigate is missing, answers null or rejects', async () => {
      const cases: Record<string, (u: string) => Promise<unknown>> = {
        null: async () => null,
        reject: async () => { throw new Error('no') },
      }
      for (const navigate of [undefined, cases.null, cases.reject]) {
        const { handlers, opened } = load([{ url: 'https://mac.tail1.ts.net/x', navigate, focus: async () => {} }])
        await run(handlers.notificationclick!, { notification: { close: () => {}, data: { url: '/?session=3' } } })
        expect(opened).toEqual(['https://mac.tail1.ts.net/?session=3'])
      }
    })

    it('opens the start page when the url is of another origin', async () => {
      const { handlers, opened } = load([])
      await run(handlers.notificationclick!, { notification: { close: () => {}, data: { url: 'https://evil.example/x' } } })
      await run(handlers.notificationclick!, { notification: { close: () => {}, data: { url: 'http://[bad' } } })
      expect(opened).toEqual(['https://mac.tail1.ts.net/', 'https://mac.tail1.ts.net/'])
    })

    it('opens a window when there is none', async () => {
      const { handlers, opened } = load([{ url: 'https://example.com/', focus: async () => {} }])
      await run(handlers.notificationclick!, { notification: { close: () => {}, data: { url: '/?session=3' } } })
      expect(opened).toEqual(['https://mac.tail1.ts.net/?session=3'])
    })
  })
})
