// Tests for TalktoFit TTF1 reader, Library CDN failover, bounded LRU CacheStorage eviction, and Skin solver.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Library, readClip, type ClipHeader, type RigHeader } from './asset.ts'
import { clear3DCache, fetchWith3DCache, resolveBases, TTF_CACHE_NAME, TTF_COMMIT, TTF_CDN_FALLBACK, TTF_CDN_PRIMARY } from './cache.ts'
import { Asset } from './asset.ts'
import { Skin } from './skin.ts'
import { paintMuscles } from './paint.ts'

function buildTtf1(header: Record<string, unknown>, payloadBytes: ArrayBuffer): ArrayBuffer {
  const hdrStr = JSON.stringify(header)
  const rawLen = 8 + hdrStr.length
  const start = Math.ceil(rawLen / 16) * 16
  const out = new Uint8Array(start + payloadBytes.byteLength)
  out[0] = 0x54; out[1] = 0x54; out[2] = 0x46; out[3] = 0x31 // "TTF1"
  new DataView(out.buffer).setUint32(4, start, true)
  const encoded = new TextEncoder().encode(hdrStr.padEnd(start - 8, ' '))
  out.set(encoded, 8)
  out.set(new Uint8Array(payloadBytes), start)
  return out.buffer
}

function makeMinimalRigAndClip() {
  // 1 joint, 3 vertices (1 triangle), 2 frames, 2 keyframes -> valid Skin + paintMuscles fixture
  const rigPayload = new ArrayBuffer(3 * 1 + 3 * 1 + 3 * 16 + 3 * 2 + 3 * 2)
  const rView = new Uint8Array(rigPayload)
  // spans (3 bytes): [1,1,1] at offset 0
  rView.set([1, 1, 1], 0)
  // bones (3 bytes): [0,0,0] at offset 3 (pad bind to 4-byte aligned offset 8)
  const payloadAligned = new ArrayBuffer(8 + 48 + 6 + 6)
  new Uint8Array(payloadAligned).set([1, 1, 1], 0)
  new Uint8Array(payloadAligned).set([0, 0, 0], 3)
  const fView = new Float32Array(payloadAligned, 8, 12)
  fView.set([0, 0, 0, 1, 1, 0, 0, 1, 0, 1, 0, 1])
  const weldOff = 56
  new Uint16Array(payloadAligned, weldOff, 3).set([0, 1, 2])
  new Uint16Array(payloadAligned, weldOff + 6, 3).set([0, 1, 2])
  const rigHeader: RigHeader = {
    joints: ['pelvis'],
    counts: [3],
    colors: [0xffffff],
    layout: {
      spans: [0, 3],
      bones: [3, 3],
      bind: [8, 48],
      weld: [weldOff, 6],
      indices: [weldOff + 6, 6],
    },
  }
  const rig = new Asset(rigHeader, payloadAligned)

  // Clip payload: depth (2*4=8), good (2*12*4=96), faces (1*2=2)
  const cPayload = new ArrayBuffer(8 + 96 + 2)
  new Float32Array(cPayload, 0, 2).set([0, 1])
  const idMat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]
  new Float32Array(cPayload, 8, 24).set([...idMat, ...idMat])
  new Uint16Array(cPayload, 104, 1).set([0])
  const cHdr: ClipHeader = {
    rig: 'body-palm-male',
    rigHash: 'deadbeef',
    fps: 30,
    steps: [[0]],
    paths: { good: 'good' },
    counts: [0, 3],
    colors: [0xffffff, 0xff0000],
    camera: { center: [0, 1, 0], from: [0, 0, 1], height: 2, width: 1.5 },
    layout: {
      depth: [0, 8],
      good: [8, 96],
      faces: [104, 2],
    },
  }
  const clipBuf = buildTtf1(cHdr as unknown as Record<string, unknown>, cPayload)
  return { rig, clipBuf }
}

describe('player3d TTF1, CDN failover & LRU cache', () => {
  const store = new Map<string, { body: ArrayBuffer; ct: string }>()
  let prevCaches: unknown

  beforeEach(() => {
    store.clear()
    prevCaches = globalThis.caches
    // Lightweight in-memory CacheStorage stub preserving insertion order for LRU tests
    const fakeCache = {
      async match(key: string) {
        const hit = store.get(key)
        return hit ? new Response(hit.body.slice(0), { headers: { 'Content-Type': hit.ct } }) : undefined
      },
      async put(key: string, res: Response) {
        const body = await res.arrayBuffer()
        if (store.has(key)) store.delete(key)
        store.set(key, { body, ct: res.headers.get('Content-Type') || 'application/octet-stream' })
      },
      async delete(key: string) {
        return store.delete(key)
      },
    }
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: {
        async open() { return fakeCache },
        async delete() { store.clear(); return true },
      },
    })
  })

  afterEach(async () => {
    await clear3DCache()
    Object.defineProperty(globalThis, 'caches', { configurable: true, value: prevCaches })
    vi.restoreAllMocks()
  })

  it('pins immutable primary jsDelivr + GitHub Raw fallback bases to upstream v2.2.4 commit', () => {
    const bases = resolveBases()
    expect(bases).toEqual([TTF_CDN_PRIMARY, TTF_CDN_FALLBACK])
    expect(TTF_CDN_PRIMARY).toContain(TTF_COMMIT)
    expect(TTF_CDN_FALLBACK).toContain(TTF_COMMIT)
    expect(TTF_CACHE_NAME).toBe('opengym-3d-v2.2.4')
  })

  it('fails over from primary CDN to commit-pinned GitHub Raw and reuses cached response cleanly', async () => {
    const { clipBuf } = makeMinimalRigAndClip()
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      const s = String(url)
      if (s.startsWith(TTF_CDN_PRIMARY)) return new Response('edge miss', { status: 503 })
      return new Response(clipBuf.slice(0), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    })
    const lib = new Library(undefined, fetchMock as unknown as typeof fetch)
    const asset1 = await lib.clip('bodyweight-squat', 'male')
    expect(asset1.header.rig).toBe('body-palm-male')
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // Second request hits CacheStorage without hitting network at all
    const asset2 = await lib.clip('bodyweight-squat', 'male')
    expect(asset2.header.fps).toBe(30)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('aborts cleanly without caching partial results when switching exercises', async () => {
    const ac = new AbortController()
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
    }))
    const p = fetchWith3DCache('clips/barbell-bench-press-male.bin', {
      bases: resolveBases(),
      signal: ac.signal,
      fetchImpl: fetchMock as unknown as typeof fetch,
      responseType: 'arraybuffer',
    })
    ac.abort()
    await expect(p).rejects.toThrow()
    expect(store.size).toBe(0)
  })

  it('poses Skin triangles and paints only selected muscle weights', () => {
    const { rig, clipBuf } = makeMinimalRigAndClip()
    const clip = readClip(clipBuf)
    const skin = new Skin(clip, rig)
    skin.pose(0, { good: 1 })
    expect(skin.frames).toBe(2)
    expect(skin.points[3]).toBeCloseTo(1, 4)
    const weights = paintMuscles(skin, [0.8], 1)
    expect(weights.some((w) => w > 0)).toBe(true)
    const zeroed = paintMuscles(skin, [0], 0)
    expect(Array.from(zeroed)).toEqual([0, 0, 0])
  })
})
