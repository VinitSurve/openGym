// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useStore, DEF } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import ProgressPhotos from './ProgressPhotos.jsx'
import { isoOf } from '../lib/format.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const ago = n => { const d = new Date(); d.setDate(d.getDate() - n); return isoOf(d) }

let host, root
const makeDrivePhotos = () =>
  Array.from({ length: 11 }, (_, idx) => {
    const i = idx + 1
    return {
      id: `pp_photo_${String(i).padStart(8, '0')}`,
      captureDate: ago(3 + i * 9),
      capturedAt: 1700000000000 - i * 1000,
      category: i % 3 === 0 ? 'back' : i % 2 === 0 ? 'side' : 'front',
      size: 1024,
      mime: 'image/jpeg',
      folderPath: 'openGym/Progress Photos/User/u1/2026/12',
      status: 'uploaded',
    }
  })

const flush = async () => {
  await act(async () => {
    await new Promise(r => setTimeout(r, 0))
  })
}

const mount = async (photos = makeDrivePhotos()) => {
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
    if (u === '/api/progress-photos' || u.startsWith('/api/progress-photos?')) {
      return new Response(JSON.stringify({ photos }), { status: 200 })
    }
    if (u.includes('/content')) {
      return new Response(new Blob(['jpegdata'], { type: 'image/jpeg' }), { status: 200 })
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
  URL.createObjectURL = vi.fn(() => 'blob:drive-preview')
  URL.revokeObjectURL = vi.fn()
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
})
afterEach(() => {
  act(() => root?.unmount())
  host?.remove()
  useUI.getState().closeAll?.()
  vi.restoreAllMocks()
})

const btn = label => [...host.querySelectorAll('button')].find(b => b.textContent === label || b.getAttribute('aria-label') === label)

describe('Private Progress Photos gallery (Google Drive)', () => {
  it('never renders a gallery file picker or Add photos button, and displays Drive connection status & pose filters', async () => {
    await mount()
    expect(host.querySelector('input[type="file"]')).toBeNull()
    expect(btn('Add photos')).toBeUndefined()
    expect(btn('Take photo')).toBeTruthy()
    expect(host.textContent).toContain('athlete@gmail.com')
    expect(host.querySelectorAll('.pp-tile')).toHaveLength(11)
    expect(host.querySelectorAll('.pp-tile .pp-tile-date')).toHaveLength(11)
    expect(host.querySelectorAll('.pp-month').length).toBeGreaterThanOrEqual(3)
    expect(host.textContent).toContain('Photo days (last 12 months)')

    // No photo bytes or metadata written into localStorage
    expect(localStorage.length).toBe(0)
  })

  it('filters by Front, Side, and Back categories', async () => {
    await mount()
    const total = host.querySelectorAll('.pp-tile').length
    expect(total).toBe(11)
    await act(async () => { btn('Back').click() }) // captures/filters: click the Filter Back button
    const filterBack = [...host.querySelectorAll('.pp-cat-group')][1].querySelectorAll('.pp-cat-pill')
    await act(async () => { [...filterBack].find(b => b.textContent === 'Back').click() })
    expect(host.querySelectorAll('.pp-tile').length).toBe(3)
    await act(async () => { [...filterBack].find(b => b.textContent === 'All').click() })
    expect(host.querySelectorAll('.pp-tile').length).toBe(11)
  })

  it('swaps to Confirm and Cancel while comparing, and picks up to nine numbered tiles', async () => {
    await mount()
    act(() => btn('Compare').click())
    const bar = host.querySelector('.pp-actions')
    expect(bar.classList.contains('stick')).toBe(true)
    expect([...bar.querySelectorAll('button')].map(b => b.textContent)).toEqual(['Confirm', 'Cancel'])
    expect(btn('Confirm').disabled).toBe(true)
    const tiles = [...host.querySelectorAll('.pp-tile')]
    act(() => tiles[0].click())
    for (let i = 1; i < 10; i++) act(() => tiles[i].click())
    expect(host.querySelectorAll('.pp-selected')).toHaveLength(9)
    expect(tiles[0].querySelector('.pp-check').textContent).toBe('1')
    expect(useUI.getState().toastMsg).toBe('Up to 9 photos at once.')
    act(() => btn('Confirm').click())
    expect(useUI.getState().sheets.at(-1).kind).toBe('viewer')
  })

  it('shows a Sign in prompt instead of Connect Google Drive when the session returns 401', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ error: 'not signed in' }), { status: 401 }))
    useStore.setState({
      S: { ...structuredClone(DEF), workouts: [] },
      user: { id: 'u1', name: 'Athlete' },
      config: { password_login: true, allow_guest: true },
      ready: true,
    })
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await act(async () => { root.render(<MemoryRouter><ProgressPhotos /></MemoryRouter>) })
    await flush()
    expect(host.textContent).toContain('Sign in again')
    expect(btn('Connect Google Drive')).toBeUndefined()
    expect(btn('Sign in')).toBeTruthy()
  })
})
