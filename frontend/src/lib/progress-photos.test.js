// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  uploadProgressPhoto,
  useProgressPhotoSrc,
  newIdempotencyKey,
} from './progress-photos.js'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

function Harness({ photo }) {
  const { url, status } = useProgressPhotoSrc(photo)
  return React.createElement('div', { 'data-status': status, 'data-url': url || '' })
}

describe('progress-photos client privacy guarantees', () => {
  let host, root

  beforeEach(() => {
    localStorage.clear()
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    URL.createObjectURL = vi.fn(() => 'blob:ephemeral-drive-img')
    URL.revokeObjectURL = vi.fn()
    Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
  })

  afterEach(() => {
    act(() => root?.unmount())
    host?.remove()
    vi.restoreAllMocks()
  })

  it('fetches Drive progress photos with cache: no-store into memory-only ObjectURLs and revokes cleanly on unmount without touching localStorage or IndexedDB', async () => {
    const idbSpy = vi.fn()
    globalThis.indexedDB = { open: idbSpy }
    const cacheOpenSpy = vi.fn()
    globalThis.caches = { open: cacheOpenSpy, match: vi.fn() }
    const fetchSpy = vi.fn(async () => new Response(new Blob(['img'], { type: 'image/jpeg' }), { status: 200 }))
    globalThis.fetch = fetchSpy

    await act(async () => {
      root.render(React.createElement(Harness, { photo: { id: 'pp_abc12345', drivePhoto: true } }))
      await new Promise(r => setTimeout(r, 0))
    })

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/progress-photos/pp_abc12345/content',
      expect.objectContaining({ cache: 'no-store', credentials: 'same-origin' }),
    )
    expect(host.firstElementChild.dataset.status).toBe('ready')
    expect(host.firstElementChild.dataset.url).toBe('blob:ephemeral-drive-img')
    expect(localStorage.length).toBe(0)
    expect(idbSpy).not.toHaveBeenCalled()
    expect(cacheOpenSpy).not.toHaveBeenCalled()

    act(() => root.unmount())
    root = null
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:ephemeral-drive-img')
  })

  it('rejects upload cleanly when offline and generates unique idempotency keys', async () => {
    Object.defineProperty(navigator, 'onLine', { value: false, configurable: true })
    await expect(
      uploadProgressPhoto({
        blob: new Blob(['x'], { type: 'image/jpeg' }),
        category: 'front',
        captureDate: '2026-12-26',
      }),
    ).rejects.toMatchObject({ code: 'offline' })
    expect(newIdempotencyKey()).not.toBe(newIdempotencyKey())
  })
})
