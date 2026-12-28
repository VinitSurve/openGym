// 682-exercise 3D catalogue metadata, lazy chunk loader, search/filtering, and reliable EXDB mapping.
import MAP_3D from './exercises3d-map.json' with { type: 'json' }
import { canonicalExId, isCustomEx } from './exercises.ts'

export interface Muscle3D {
  name: string
  share: number
}

export interface Mistake3D {
  id: string
  region: string
  label: string
}

export interface Exercise3D {
  id: string
  name: string
  muscles: Muscle3D[]
  mistakes: Mistake3D[]
  frames: number
  fps: number
  equipment: string[]
}

interface RawRow3D {
  id: string
  n: string
  m: [string, number][]
  k: [string, string, string][]
  f: number
  fps: number
  eq: string[]
}

interface RawCatalog3D {
  version: string
  commit: string
  exercises: RawRow3D[]
}

const MAPPED_IDS = MAP_3D as Record<string, string>

let catalogPromise: Promise<Exercise3D[]> | null = null
let byIdCache: Map<string, Exercise3D> | null = null

function expandRow(r: RawRow3D): Exercise3D {
  return {
    id: r.id,
    name: r.n,
    muscles: r.m.map(([name, share]) => ({ name, share })),
    mistakes: r.k.map(([id, region, label]) => ({ id, region, label })),
    frames: r.f,
    fps: r.fps,
    equipment: r.eq,
  }
}

/** Lazy-loads the full 682-exercise 3D catalogue chunk only when 3D features open. */
export async function loadCatalog3D(): Promise<Exercise3D[]> {
  if (!catalogPromise) {
    catalogPromise = import('./exercises3d-data.json').then((mod) => {
      const raw = (mod.default ?? mod) as RawCatalog3D
      const list = raw.exercises.map(expandRow)
      byIdCache = new Map(list.map((e) => [e.id, e]))
      return list
    })
  }
  return catalogPromise
}

export async function getExercise3D(id: string): Promise<Exercise3D | null> {
  if (!byIdCache) await loadCatalog3D()
  return byIdCache?.get(id) ?? null
}

/** Resolves a reliable TalktoFit 3D exercise ID for a built-in (or copied-from-built-in) openGym exercise. */
export function match3DForExercise(
  ex: { id?: string; custom?: unknown; mediaFrom?: string | null } | string | null | undefined,
): string | null {
  if (!ex) return null
  if (typeof ex === 'string') {
    const canon = canonicalExId(ex)
    return typeof canon === 'string' ? (MAPPED_IDS[canon] ?? null) : null
  }
  if (isCustomEx(ex as Parameters<typeof isCustomEx>[0])) {
    const from = typeof ex.mediaFrom === 'string' ? canonicalExId(ex.mediaFrom) : null
    return typeof from === 'string' ? (MAPPED_IDS[from] ?? null) : null
  }
  if (typeof ex.id !== 'string') return null
  const canon = canonicalExId(ex.id)
  return typeof canon === 'string' ? (MAPPED_IDS[canon] ?? null) : null
}

export function muscleNames3D(all: readonly Exercise3D[]): string[] {
  return [...new Set(all.flatMap((e) => e.muscles.map((m) => m.name)))].sort()
}

export function equipmentNames3D(all: readonly Exercise3D[]): string[] {
  const counts = new Map<string, number>()
  for (const e of all) {
    for (const eq of e.equipment) counts.set(eq, (counts.get(eq) ?? 0) + 1)
  }
  return [...counts.keys()].sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || a.localeCompare(b))
}

export interface Filter3DOptions {
  query?: string
  muscle?: string
  equipment?: string
}

export function filterExercises3D(all: readonly Exercise3D[], opts: Filter3DOptions = {}): Exercise3D[] {
  const words = String(opts.query ?? '')
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  const muscle = opts.muscle || ''
  const equipment = opts.equipment || ''

  const list = all.filter((e) => {
    if (muscle && !e.muscles.some((m) => m.name === muscle)) return false
    if (equipment && !e.equipment.includes(equipment)) return false
    if (!words.length) return true
    const hay = `${e.name} ${e.muscles.map((m) => m.name).join(' ')} ${e.equipment.join(' ')}`.toLowerCase()
    return words.every((w) => hay.includes(w))
  })

  if (muscle) {
    const shareOf = (e: Exercise3D) => Math.max(0, ...e.muscles.filter((m) => m.name === muscle).map((m) => m.share))
    list.sort((a, b) => shareOf(b) - shareOf(a))
  }
  return list
}
