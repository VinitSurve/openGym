// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ base: 'https://opengym-staging.survevinit56.workers.dev', mobile: false }))
vi.mock('./app-base.js', () => ({ configuredApiBase: () => state.base }))
vi.mock('./mobile.js', () => ({ MOBILE: state.mobile }))

import { WEB_TOKEN_KEY, getWebSessionToken, setWebSessionToken, clearWebSessionToken, webAuthHeaders } from './web-session.js'
import { api } from './api.js'

describe('cross-origin web session Bearer fallback', () => {
  beforeEach(() => {
    localStorage.clear()
    state.base = 'https://opengym-staging.survevinit56.workers.dev'
    state.mobile = false
  })
  afterEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('stores and attaches Bearer token when VITE_API_BASE is configured', () => {
    expect(getWebSessionToken()).toBeNull()
    expect(webAuthHeaders()).toEqual({})

    setWebSessionToken('tok_cross_origin_123')
    expect(localStorage.getItem(WEB_TOKEN_KEY)).toBe('tok_cross_origin_123')
    expect(getWebSessionToken()).toBe('tok_cross_origin_123')
    expect(webAuthHeaders()).toEqual({ Authorization: 'Bearer tok_cross_origin_123' })

    clearWebSessionToken()
    expect(getWebSessionToken()).toBeNull()
    expect(webAuthHeaders()).toEqual({})
  })

  it('never stores or reads web session tokens on same-origin builds without VITE_API_BASE', () => {
    state.base = ''
    setWebSessionToken('tok_should_ignore')
    expect(localStorage.getItem(WEB_TOKEN_KEY)).toBeNull()
    expect(getWebSessionToken()).toBeNull()
    expect(webAuthHeaders()).toEqual({})
  })

  it('sends Bearer only to configuredApiBase with credentials: include, never to /api/login/* or /api/health, and clears on 401', async () => {
    setWebSessionToken('u1:9999999999999:0:w.sigval')
    const calls = []
    globalThis.fetch = vi.fn(async (url, init) => {
      calls.push({ url: String(url), init })
      if (String(url).endsWith('/api/revoked')) {
        return new Response(JSON.stringify({ error: 'not signed in' }), { status: 401 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })

    await api('/api/me')
    await api('/api/login/password', { method: 'POST', body: '{}' })
    await api('/api/health')

    expect(calls[0].url).toBe('https://opengym-staging.survevinit56.workers.dev/api/me')
    expect(calls[0].init.credentials).toBe('include')
    expect(calls[0].init.headers.Authorization).toBe('Bearer u1:9999999999999:0:w.sigval')
    expect(calls[1].init.headers.Authorization).toBeUndefined()
    expect(calls[2].init.headers.Authorization).toBeUndefined()

    await expect(api('/api/revoked')).rejects.toThrow()
    expect(getWebSessionToken()).toBeNull()
  })
})
