/** Official TTF1 binary reader + shared Library cache adapted for openGym strict TypeScript & LRU CDN delivery. */
import { fetchWith3DCache, resolveBases } from './cache.ts'

export type Sex = 'male' | 'female'
export type Vec3 = [number, number, number]

export interface Framing {
  center: Vec3
  from: Vec3
  height: number
  width: number
  radius?: number
}

export interface Header {
  layout: Record<string, [offset: number, bytes: number]>
  counts: number[]
  colors: number[]
}

export interface ClipHeader extends Header {
  rig: string
  rigHash: string
  fps: number
  steps: number[][]
  paths: Record<string, string>
  offsets?: string[]
  timings?: Record<string, string>
  overheadSwitch?: string
  prop?: string
  propJoints?: string[]
  stationary?: string
  pieces?: [string, number, number, number, number, number, number, number][]
  rigid?: string[]
  parts?: number[][]
  water?: number
  shadows?: [number, number, number, number][]
  bounds?: [Vec3, Vec3]
  camera: Framing
  guides?: Record<string, Framing>
}

export interface RigHeader extends Header {
  joints: string[]
}

type Numbers = Float32Array | Uint16Array | Uint8Array
type Maker<T extends Numbers> = {
  new (buffer: ArrayBuffer, offset: number, length: number): T
  BYTES_PER_ELEMENT: number
}

export class Asset<H extends Header = Header> {
  readonly header: H
  private readonly bytes: ArrayBuffer
  private readonly start: number

  constructor(header: H, bytes: ArrayBuffer, start = 0) {
    this.header = header
    this.bytes = bytes
    this.start = start
  }

  has(key: string): boolean {
    return key in this.header.layout
  }

  array<T extends Numbers>(key: string, Type: Maker<T>): T {
    const span = this.header.layout[key]
    if (!span) throw new Error(`Missing section "${key}"`)
    const [offset, size] = span
    const from = this.start + offset
    if (offset < 0 || from + size > this.bytes.byteLength || size % Type.BYTES_PER_ELEMENT) {
      throw new Error(`Damaged section "${key}"`)
    }
    return new Type(this.bytes, from, size / Type.BYTES_PER_ELEMENT)
  }

  floats(key: string): Float32Array {
    return this.array(key, Float32Array)
  }
}

/** A clip is one file: "TTF1", the payload offset, a JSON header, the payload. */
export function readClip(bytes: ArrayBuffer): Asset<ClipHeader> {
  const view = new DataView(bytes)
  if (bytes.byteLength < 16 || view.getUint32(0) !== 0x54544631) throw new Error('Not a TTF1 clip')
  const start = view.getUint32(4, true)
  if (start < 16 || start % 16 || start >= bytes.byteLength) throw new Error('Damaged TTF1 clip')
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 8, start - 8))) as ClipHeader
  return new Asset(header, bytes, start)
}

/** Fetches clips, and keeps the rigs and equipment that many clips share in memory + bounded LRU CacheStorage. */
export class Library {
  readonly base: string
  readonly bases: string[]
  private readonly fetchImpl?: typeof fetch
  private readonly shared = new Map<string, Promise<Asset>>()

  constructor(base?: string, fetchImpl?: typeof fetch) {
    this.bases = resolveBases(base)
    this.base = this.bases[0] ?? ''
    this.fetchImpl = fetchImpl
  }

  async clip(id: string, sex: Sex, signal?: AbortSignal): Promise<Asset<ClipHeader>> {
    const bytes = await fetchWith3DCache(`clips/${id}-${sex}.bin`, {
      bases: this.bases,
      signal,
      fetchImpl: this.fetchImpl,
      responseType: 'arraybuffer',
    })
    return readClip(bytes)
  }

  rig(name: string, signal?: AbortSignal): Promise<Asset<RigHeader>> {
    return this.pair('rigs', name, signal) as Promise<Asset<RigHeader>>
  }

  equipment(name: string, signal?: AbortSignal): Promise<Asset> {
    return this.pair('equipment', name, signal)
  }

  skin(sex: Sex): string {
    return `${this.base}/skins/${sex}.jpg`
  }

  skinBlob(sex: Sex, signal?: AbortSignal): Promise<Blob> {
    return fetchWith3DCache(`skins/${sex}.jpg`, {
      bases: this.bases,
      signal,
      fetchImpl: this.fetchImpl,
      responseType: 'blob',
    })
  }

  private pair(folder: string, name: string, signal?: AbortSignal): Promise<Asset> {
    const rel = `${folder}/${name}`
    let asset = this.shared.get(rel)
    if (!asset) {
      asset = Promise.all([
        fetchWith3DCache<Header>(`${rel}.json`, {
          bases: this.bases,
          signal,
          fetchImpl: this.fetchImpl,
          responseType: 'json',
        }),
        fetchWith3DCache(`${rel}.bin`, {
          bases: this.bases,
          signal,
          fetchImpl: this.fetchImpl,
          responseType: 'arraybuffer',
        }),
      ]).then(([header, bytes]) => new Asset(header, bytes))
      // A failed or aborted download may be retried cleanly.
      asset.catch(() => this.shared.delete(rel))
      this.shared.set(rel, asset)
    }
    return asset
  }
}
