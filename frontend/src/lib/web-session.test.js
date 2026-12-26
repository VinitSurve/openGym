// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ base: 'https://opengym-staging.survevinit56.workers.dev', mobile: false }))
vi.mock('./app-base.js', () => ({ configuredApiBase: () => state.base }))
vi.mock('./mobile.js', () => ({ MOBILE: state.mobile }))

import { WEB_TOKEN_KEY, getWebSessionToken, setWebSessionToken, clearWebSessionToken, webAuthHeaders } from './web-session.js'

describe('cross-origin web session Bearer fallback', () => {
  beforeEach(() => {
    localStorage.clear()
    state.base = 'https://opengym-staging.survevinit56.workers.dev'
    state.mobile = false
  })
  afterEach(() => {
    localStorage.clear()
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
})
