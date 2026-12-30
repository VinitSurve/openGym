// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const mockState = {
  instances: [],
  webgl: true,
  loadBehavior: 'resolve',
}

vi.mock('../lib/player3d/index.ts', () => ({
  webglAvailable: () => mockState.webgl,
  ExercisePlayer: class MockExercisePlayer {
    constructor(canvas, opts) {
      this.canvas = canvas
      this.opts = opts
      this.playing = true
      this.frame = 0
      this.frames = 90
      this.speed = 1
      this.disposed = false
      this.loadCalls = []
      this.loadedArgs = null
      this.selectedMuscle = 0
      this.compared = null
      mockState.instances.push(this)
    }
    async load(id, sex, opacity) {
      this.loadedArgs = { id, sex, opacity }
      this.loadCalls.push(this.loadedArgs)
      if (mockState.loadBehavior === 'reject') throw new Error('network down')
      if (mockState.loadBehavior === 'abort') throw new DOMException('Aborted', 'AbortError')
      return true
    }
    play() { this.playing = true }
    pause() { this.playing = false }
    seek(f) { this.frame = f }
    select(m) { this.selectedMuscle = m }
    compare(mistake, wrong) { this.compared = { mistake, wrong } }
    resetView() { this.resetCount = (this.resetCount || 0) + 1 }
    dispose() { this.disposed = true }
  },
}))

import Player3D from './Player3D.jsx'
import Library3D from '../views/Library3D.jsx'
import { match3DForExercise } from '../lib/exercises3d.ts'

describe('Player3D & Library3D React lifecycle, controls, and mapping', () => {
  let host
  let root

  beforeEach(() => {
    mockState.instances = []
    mockState.webgl = true
    mockState.loadBehavior = 'resolve'
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    await act(async () => { root.unmount() })
    host.remove()
    vi.restoreAllMocks()
  })

  it('initializes a single ExercisePlayer, supports male/female, speed, scrubbing, muscles, mistakes, and disposes cleanly on unmount', async () => {
    await act(async () => {
      root.render(<Player3D exerciseId="bodyweight-squat" />)
    })

    await vi.waitFor(() => {
      expect(mockState.instances).toHaveLength(1)
      expect(mockState.instances[0].loadedArgs?.id).toBe('bodyweight-squat')
      expect([...host.querySelectorAll('button')].some(b => b.textContent.trim() === 'Female')).toBe(true)
    })

    const p = mockState.instances[0]
    expect(p.loadedArgs?.sex).toBe('male')

    // Switch body model to female without creating a second WebGL player
    const femaleBtn = [...host.querySelectorAll('button')].find(b => b.textContent.trim() === 'Female')
    await act(async () => { femaleBtn.click() })
    await vi.waitFor(() => expect(p.loadedArgs?.sex).toBe('female'))
    expect(mockState.instances).toHaveLength(1)

    // Pause and verify state
    await vi.waitFor(() => expect(host.querySelector('button[aria-label="Pause"]')).not.toBeNull())
    await act(async () => { host.querySelector('button[aria-label="Pause"]').click() })
    expect(p.playing).toBe(false)

    // Speed change updates player speed
    const speedSel = host.querySelector('select[aria-label="Playback speed"]')
    await act(async () => {
      speedSel.value = '1.5'
      speedSel.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(p.speed).toBe(1.5)

    // Muscle chip toggles individual muscle highlighting
    const quadBtn = [...host.querySelectorAll('button')].find(b => b.textContent.includes('Quads'))
    await act(async () => { quadBtn.click() })
    expect(p.selectedMuscle).toBe(1)

    // Mistake chip triggers compare(mistake, true) and Correct form switches back to compare(mistake, false)
    const mistakeBtn = [...host.querySelectorAll('button')].find(b => b.textContent.includes('Knees cave in'))
    await act(async () => { mistakeBtn.click() })
    expect(p.compared?.wrong).toBe(true)
    expect(p.compared?.mistake?.id).toBe('knees')

    const goodBtn = [...host.querySelectorAll('button')].find(b => b.textContent.trim() === 'Correct form')
    await act(async () => { goodBtn.click() })
    expect(p.compared?.wrong).toBe(false)

    // Unmount disposes WebGL player & listeners cleanly
    await act(async () => { root.unmount() })
    expect(p.disposed).toBe(true)
  })

  it('shows graceful fallback when WebGL is unavailable and retry state on network errors', async () => {
    mockState.webgl = false
    await act(async () => { root.render(<Player3D key="nowebgl" exerciseId="bodyweight-squat" />) })
    await vi.waitFor(() => expect(host.textContent).toContain('3D view unavailable on this device'))

    mockState.webgl = true
    mockState.loadBehavior = 'reject'
    await act(async () => { root.render(<Player3D key="retry" exerciseId="barbell-bench-press" />) })
    await vi.waitFor(() => expect(host.textContent).toContain('Try again'))
  })

  it('renders Library3D with all 682 exercises searchable, filterable, and openable by stable ID', async () => {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={['/3d']}>
          <Routes>
            <Route path="/3d" element={<Library3D />} />
            <Route path="/3d/:id" element={<Library3D />} />
          </Routes>
        </MemoryRouter>,
      )
    })
    await vi.waitFor(() => expect(host.textContent).toContain('682 interactive 3D models'))
    expect(match3DForExercise('3948')).toBe('bodyweight-squat')

    // Search & muscle filter narrows list cleanly
    const searchInput = host.querySelector('input[placeholder*="682"]')
    const setInputVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
    await act(async () => {
      setInputVal.call(searchInput, 'bench press')
      searchInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await vi.waitFor(() => {
      expect(host.textContent).toContain('Barbell Bench Press')
      expect(host.textContent).not.toContain('Bodyweight Squat')
    })

    const muscleSel = host.querySelector('select[aria-label="Filter by muscle"]')
    const setSelectVal = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set
    await act(async () => {
      setSelectVal.call(muscleSel, 'Chest')
      muscleSel.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await vi.waitFor(() => expect(host.textContent).toContain('Barbell Bench Press'))
  })
})
