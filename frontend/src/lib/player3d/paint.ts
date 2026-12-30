/** Muscle activation and mistake region painting (upstream TalktoFit player). */
import type { Skin } from './skin.ts'

/**
 * How strongly each vertex of the seamless skin takes the muscle colour, from 0 to 1.
 * `opacity` has one number per muscle of the clip. `selected` is 0 for all muscles.
 */
export function paintMuscles(skin: Skin, opacity: number[], selected = 0): Float32Array {
  const { triangles } = skin
  const count = skin.points.length / 3
  const weights = new Float32Array(count)
  const share = new Float32Array(count)
  let start = 0
  skin.clip.header.counts.forEach((size, group) => {
    const visible = group > 0 && (selected === 0 || selected === group)
    const t = Math.min(1, Math.max(0, (visible ? (opacity[group - 1] ?? 0) : 0) / 0.8))
    const level = t === 0 ? 0 : 0.5 - Math.sin(Math.asin(1 - 2 * t) / 3)
    for (let i = start; i < start + size; i++) {
      const vert = triangles[i] ?? 0
      weights[vert] = (weights[vert] ?? 0) + level
      share[vert] = (share[vert] ?? 0) + 1
    }
    start += size
  })
  for (let i = 0; i < count; i++) {
    const s = 1 / Math.max(1, share[i] ?? 0)
    share[i] = s
    weights[i] = (weights[i] ?? 0) * s
  }
  const next = new Float32Array(count)
  for (let pass = 0; pass < 6; pass++) {
    for (let i = 0; i < triangles.length; i += 3) {
      const t0 = triangles[i] ?? 0
      const t1 = triangles[i + 1] ?? 0
      const t2 = triangles[i + 2] ?? 0
      const sum = ((weights[t0] ?? 0) + (weights[t1] ?? 0) + (weights[t2] ?? 0)) / 3
      next[t0] = (next[t0] ?? 0) + sum
      next[t1] = (next[t1] ?? 0) + sum
      next[t2] = (next[t2] ?? 0) + sum
    }
    for (let i = 0; i < count; i++) weights[i] = (next[i] ?? 0) * (share[i] ?? 0)
    next.fill(0)
  }
  return weights
}

/** Fades out from the marked spot of a mistake, measured along the skin of the current pose. */
export function paintSpot(skin: Skin, region: string, radius: number): Float32Array | null {
  const { points: p, triangles, clip } = skin
  const count = p.length / 3
  const distance = new Float32Array(count).fill(Infinity)
  let frontier: number[] = []
  for (const side of ['L', 'R']) {
    if (clip.has(region + side)) frontier.push(...clip.array(region + side, Uint16Array))
  }
  if (!frontier.length) return null
  for (const i of frontier) distance[i] = 0
  const edges = Array.from({ length: count }, (): number[] => [])
  for (let i = 0; i < triangles.length; i += 3) {
    const a = triangles[i] ?? 0
    const b = triangles[i + 1] ?? 0
    const c = triangles[i + 2] ?? 0
    edges[a]!.push(b)
    edges[b]!.push(c)
    edges[c]!.push(a)
  }
  while (frontier.length) {
    const next: number[] = []
    for (const a of frontier) {
      const distA = distance[a] ?? 0
      for (const b of edges[a] ?? []) {
        const d =
          distA +
          Math.hypot(
            (p[3 * a] ?? 0) - (p[3 * b] ?? 0),
            (p[3 * a + 1] ?? 0) - (p[3 * b + 1] ?? 0),
            (p[3 * a + 2] ?? 0) - (p[3 * b + 2] ?? 0),
          )
        if (d < radius && d < (distance[b] ?? Infinity)) {
          distance[b] = d
          next.push(b)
        }
      }
    }
    frontier = next
  }
  return distance.map((d) => Math.max(0, 1 - d / radius))
}
