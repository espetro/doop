// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { websocketSessionMissing } from '../src/lib/websocketSession'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('confirms a missing session from an empty answer or an auth refusal', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json(null)),
  )
  await expect(websocketSessionMissing()).resolves.toBe(true)

  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 401 })),
  )
  await expect(websocketSessionMissing()).resolves.toBe(true)
})

it('does not treat a live session, a server error, or a network failure as missing', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ user: { id: 'u' } })),
  )
  await expect(websocketSessionMissing()).resolves.toBe(false)

  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 500 })),
  )
  await expect(websocketSessionMissing()).resolves.toBe(false)

  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Promise.reject(new Error('offline'))),
  )
  await expect(websocketSessionMissing()).resolves.toBe(false)
})
