// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStore, DEF } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'

vi.mock('../components/PhotoCamera.jsx', () => ({
  default: ({ onTaken, close }) => (
    <div>
      <button type="button" onClick={() => {
        onTaken(new File(['jpeg-bytes'], 'capture.jpg', { type: 'image/jpeg' }))
        close()
      }}>
        shoot-confirm
      </button>
    </div>
  ),
}))

import ProgressPhotos from './ProgressPhotos.jsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

let host, root
let xhrCalls = []
let xhrResponder = null

class MockXHR {
  constructor() {
    this.headers = {}
    this.upload = {}
  }
  open(method, url) {
    this.method = method
    this.url = url
  }
  setRequestHeader(k, v) {
    this.headers[k] = v
  }
  send(body) {
    const rec = { method: this.method, url: this.url, headers: { ...this.headers }, body, xhr: this }
    xhrCalls.push(rec)
    if (xhrResponder) xhrResponder(rec)
  }
}

const flush = async () => {
  await act(async () => {
    await new Promise(r => setTimeout(r, 0))
  })
}

const mount = async (online = true) => {
  Object.defineProperty(navigator, 'onLine', { value: online, configurable: true })
  globalThis.fetch = vi.fn(async url => {
    const u = String(url)
    if (u.startsWith('/api/progress-photos/drive/status')) {
      return new Response(JSON.stringify({
        configured: true,
        connected: true,
        status: 'connected',
        googleEmail: 'athlete@gmail.com',
        folderRoot: 'openGym/Progress Photos/User/u1',
      }), { status: 200 })
    }
    if (u.startsWith('/api/progress-photos')) {
      return new Response(JSON.stringify({ photos: [] }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  })

  useStore.setState({ S: { ...structuredClone(DEF), workouts: [] }, user: { id: 'u1', name: 'Athlete' }, ready: true })
  host = document.createElement('div')
  document.body.appendChild(host)
  root = createRoot(host)
  await act(async () => { root.render(<MemoryRouter><ProgressPhotos /></MemoryRouter>) })
  await flush()
}

beforeEach(() => {
  localStorage.clear()
  xhrCalls = []
  xhrResponder = null
  globalThis.XMLHttpRequest = MockXHR
  URL.createObjectURL = vi.fn(() => 'blob:temp-preview')
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  useUI.getState().closeAll?.()
  vi.restoreAllMocks()
})

const btn = label => [...host.querySelectorAll('button')].find(b => b.textContent === label)

describe('Private Progress Camera -> Google Drive workflow & Privacy', () => {
  it('captures photo in memory, uploads to /api/progress-photos with selected category, revokes preview URL, and persists nothing locally', async () => {
    await mount(true)
    const poseButtons = [...host.querySelectorAll('.pp-cat-group')][0].querySelectorAll('.pp-cat-pill')
    act(() => { [...poseButtons].find(b => b.textContent === 'Side').click() })
    act(() => btn('Take photo').click())

    const sheet = useUI.getState().sheets.at(-1)
    const view = document.createElement('div')
    document.body.appendChild(view)
    const r = createRoot(view)
    act(() => r.render(sheet.render(() => useUI.getState().closeAll())))

    xhrResponder = ({ xhr }) => {
      xhr.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 })
      xhr.status = 201
      xhr.responseText = JSON.stringify({
        ok: true,
        photo: {
          id: 'pp_uploaded01',
          captureDate: '2026-12-26',
          capturedAt: Date.now(),
          category: 'side',
          size: 10,
          mime: 'image/jpeg',
          status: 'uploaded',
          folderPath: 'openGym/Progress Photos/User/u1/2026/12',
        },
      })
      xhr.onload?.()
    }

    await act(async () => {
      [...view.querySelectorAll('button')].find(b => b.textContent === 'shoot-confirm').click()
    })

    expect(xhrCalls).toHaveLength(1)
    expect(xhrCalls[0].url).toBe('/api/progress-photos')
    expect(xhrCalls[0].headers['X-Capture-Category']).toBe('side')
    expect(xhrCalls[0].headers['X-Idempotency-Key']).toMatch(/^ppk_/)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:temp-preview')
    expect(localStorage.length).toBe(0)
    expect(host.querySelector('input[type="file"]')).toBeNull()
    expect(host.querySelector('a[download]')).toBeNull()

    act(() => r.unmount())
    view.remove()
  })

  it('retains temporary photo in memory on upload failure and retries with the same idempotency key', async () => {
    await mount(true)
    act(() => btn('Take photo').click())
    const sheet = useUI.getState().sheets.at(-1)
    const view = document.createElement('div')
    document.body.appendChild(view)
    const r = createRoot(view)
    act(() => r.render(sheet.render(() => useUI.getState().closeAll())))

    // First attempt fails (503 Drive unavailable)
    xhrResponder = ({ xhr }) => {
      xhr.status = 503
      xhr.responseText = JSON.stringify({ error: 'Drive temporarily unavailable', code: 'drive-upstream' })
      xhr.onload?.()
    }
    await act(async () => {
      [...view.querySelectorAll('button')].find(b => b.textContent === 'shoot-confirm').click()
    })
    expect(view.textContent).toContain('Drive temporarily unavailable')
    const retryBtn = [...view.querySelectorAll('button')].find(b => b.textContent === 'Retry upload')
    expect(retryBtn).toBeTruthy()
    const firstIdem = xhrCalls[0].headers['X-Idempotency-Key']

    // Retry succeeds using identical idempotency key
    xhrResponder = ({ xhr }) => {
      xhr.status = 201
      xhr.responseText = JSON.stringify({ ok: true, photo: { id: 'pp_retry_ok', captureDate: '2026-12-26', category: 'front', size: 10, mime: 'image/jpeg', status: 'uploaded' } })
      xhr.onload?.()
    }
    await act(async () => { retryBtn.click() })
    expect(xhrCalls).toHaveLength(2)
    expect(xhrCalls[1].headers['X-Idempotency-Key']).toBe(firstIdem)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:temp-preview')

    act(() => r.unmount())
    view.remove()
  })

  it('shows clear offline explanation and blocks camera capture upload when offline', async () => {
    await mount(false)
    expect(host.textContent).toContain('You are offline')
    expect(btn('Take photo').disabled).toBe(true)
  })
})
