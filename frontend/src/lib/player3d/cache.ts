// Commit-pinned immutable CDN delivery + failover + bounded LRU CacheStorage for 3D exercise assets.
// Strictly isolated from app-shell caches and from private Google Drive progress photos.

export const TTF_VERSION = 'v2.2.4'
export const TTF_COMMIT = '61230a8e997d0199d31db7978fc77ba22f13c1dd'
export const TTF_CACHE_NAME = 'opengym-3d-v2.2.4'
export const TTF_META_URL = '/__opengym_3d_lru__'
export const TTF_MAX_ENTRIES = 120
export const TTF_MAX_BYTES = 48 * 1024 * 1024 // 48 MiB bounded client cache

export const TTF_CDN_PRIMARY = `https://cdn.jsdelivr.net/gh/cihataykas/talktofit-3d-exercises@${TTF_COMMIT}/data`
export const TTF_CDN_FALLBACK = `https://raw.githubusercontent.com/cihataykas/talktofit-3d-exercises/${TTF_COMMIT}/data`

interface MetaEntry {
  url: string
  bytes: number
  at: number
  pin?: boolean
}

export function resolveBases(customBase?: string): string[] {
  const custom = String(customBase ?? '').trim().replace(/\/+$/, '')
  if (custom) return [custom]
  return [TTF_CDN_PRIMARY, TTF_CDN_FALLBACK]
}

function isPinnedCore(relPath: string): boolean {
  return relPath.startsWith('rigs/') || relPath.startsWith('skins/')
}

async function openLruCache(): Promise<Cache | null> {
  try {
    if (typeof caches === 'undefined') return null
    return await caches.open(TTF_CACHE_NAME)
  } catch {
    return null
  }
}

async function readMeta(cache: Cache): Promise<Record<string, MetaEntry>> {
  try {
    const res = await cache.match(TTF_META_URL)
    if (!res) return {}
    const parsed = await res.json()
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, MetaEntry>) : {}
  } catch {
    return {}
  }
}

async function writeMeta(cache: Cache, meta: Record<string, MetaEntry>): Promise<void> {
  try {
    await cache.put(
      TTF_META_URL,
      new Response(JSON.stringify(meta), {
        headers: { 'Content-Type': 'application/json' },
      }),
    )
  } catch {
    // Ignore quota failure while saving metadata.
  }
}

async function evictIfNeeded(cache: Cache, meta: Record<string, MetaEntry>, incomingBytes: number): Promise<void> {
  const entries = Object.values(meta)
  let totalBytes = entries.reduce((sum, e) => sum + (e.bytes || 0), 0)
  if (entries.length < TTF_MAX_ENTRIES && totalBytes + incomingBytes <= TTF_MAX_BYTES) return

  // Evict least-recently-used unpinned clips/equipment first, then pinned rigs/skins only if still over budget.
  const ordered = entries.sort((a, b) => Number(!!a.pin) - Number(!!b.pin) || a.at - b.at)
  for (const item of ordered) {
    if (Object.keys(meta).length < TTF_MAX_ENTRIES && totalBytes + incomingBytes <= TTF_MAX_BYTES) break
    await cache.delete(item.url).catch(() => {})
    delete meta[item.url]
    totalBytes -= item.bytes || 0
  }
}

export async function clear3DCache(): Promise<void> {
  try {
    if (typeof caches !== 'undefined') await caches.delete(TTF_CACHE_NAME)
  } catch {
    // Ignore cleanup errors.
  }
}

export async function get3DCacheStats(): Promise<{ entries: number; bytes: number }> {
  const cache = await openLruCache()
  if (!cache) return { entries: 0, bytes: 0 }
  const meta = await readMeta(cache)
  const values = Object.values(meta)
  return {
    entries: values.length,
    bytes: values.reduce((s, e) => s + (e.bytes || 0), 0),
  }
}

export interface FetchAssetOptions {
  bases: string[]
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  responseType: 'arraybuffer' | 'json' | 'blob'
}

export async function fetchWith3DCache(
  relPath: string,
  options: FetchAssetOptions & { responseType: 'arraybuffer' },
): Promise<ArrayBuffer>
export async function fetchWith3DCache<T = unknown>(
  relPath: string,
  options: FetchAssetOptions & { responseType: 'json' },
): Promise<T>
export async function fetchWith3DCache(
  relPath: string,
  options: FetchAssetOptions & { responseType: 'blob' },
): Promise<Blob>
export async function fetchWith3DCache(
  relPath: string,
  { bases, signal, fetchImpl = fetch, responseType }: FetchAssetOptions,
): Promise<ArrayBuffer | unknown | Blob> {
  const cleanRel = relPath.replace(/^\/+/, '')
  const canonicalUrl = `${bases[0]}/${cleanRel}`
  const cache = await openLruCache()

  if (cache) {
    const hit = await cache.match(canonicalUrl).catch(() => undefined)
    if (hit) {
      const data =
        responseType === 'json'
          ? await hit.json()
          : responseType === 'blob'
            ? await hit.blob()
            : await hit.arrayBuffer()
      const meta = await readMeta(cache)
      const existing = meta[canonicalUrl]
      const bytes =
        existing?.bytes ||
        (data instanceof ArrayBuffer ? data.byteLength : data instanceof Blob ? data.size : 0)
      meta[canonicalUrl] = { url: canonicalUrl, bytes, at: Date.now(), pin: isPinnedCore(cleanRel) }
      void writeMeta(cache, meta)
      return data
    }
  }

  let lastError: unknown = null
  for (const base of bases) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
    const url = `${base}/${cleanRel}`
    try {
      const res = await fetchImpl(url, { signal, mode: 'cors' })
      if (!res.ok) {
        lastError = new Error(`HTTP ${res.status} for ${url}`)
        continue
      }
      const bytes = await res.arrayBuffer()
      const contentType = res.headers.get('content-type') || (
        cleanRel.endsWith('.json')
          ? 'application/json'
          : cleanRel.endsWith('.jpg')
            ? 'image/jpeg'
            : 'application/octet-stream'
      )

      if (cache && bytes.byteLength <= TTF_MAX_BYTES / 2) {
        try {
          const meta = await readMeta(cache)
          await evictIfNeeded(cache, meta, bytes.byteLength)
          await cache.put(
            canonicalUrl,
            new Response(bytes, { headers: { 'Content-Type': contentType } }),
          )
          meta[canonicalUrl] = {
            url: canonicalUrl,
            bytes: bytes.byteLength,
            at: Date.now(),
            pin: isPinnedCore(cleanRel),
          }
          await writeMeta(cache, meta)
        } catch {
          // QuotaExceededError or private browsing: clear oldest entries and proceed in memory.
          if (cache) {
            const meta = await readMeta(cache)
            const victim = Object.values(meta).sort((a, b) => a.at - b.at)[0]
            if (victim) {
              await cache.delete(victim.url).catch(() => {})
              delete meta[victim.url]
              await writeMeta(cache, meta)
            }
          }
        }
      }

      if (responseType === 'json') return JSON.parse(new TextDecoder().decode(bytes))
      if (responseType === 'blob') return new Blob([bytes], { type: contentType })
      return bytes
    } catch (err) {
      if ((err instanceof DOMException && err.name === 'AbortError') || signal?.aborted) throw err
      lastError = err
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${cleanRel}`)
}
