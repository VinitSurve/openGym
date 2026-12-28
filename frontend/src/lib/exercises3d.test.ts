import { describe, expect, it } from 'vitest'
import { EXIDX } from './exercises.ts'
import { equipmentNames3D, filterExercises3D, getExercise3D, loadCatalog3D, match3DForExercise, muscleNames3D } from './exercises3d.ts'
import MAP_3D from './exercises3d-map.json' with { type: 'json' }

describe('3D exercise catalogue and EXDB mapping', () => {
  it('loads all 682 unique exercises with complete muscle, mistake, and equipment metadata', async () => {
    const all = await loadCatalog3D()
    expect(all.length).toBe(682)
    expect(new Set(all.map((e) => e.id)).size).toBe(682)
    expect(all.every((e) => e.frames > 0 && e.fps > 0 && e.equipment.length > 0)).toBe(true)
    expect(all.every((e) => e.mistakes.length > 0)).toBe(true)
    const squat = await getExercise3D('bodyweight-squat')
    expect(squat?.name).toBe('Bodyweight Squat')
    expect(squat?.muscles[0]?.name).toBe('Quads')
  })

  it('maps only valid EXDB IDs to valid 3D exercise IDs with zero custom leaks', async () => {
    const all = await loadCatalog3D()
    const valid3d = new Set(all.map((e) => e.id))
    const entries = Object.entries(MAP_3D as Record<string, string>)
    expect(entries.length).toBeGreaterThan(200)
    for (const [openId, ttfId] of entries) {
      expect(EXIDX[openId]).toBeTruthy()
      expect(valid3d.has(ttfId)).toBe(true)
    }
    expect(match3DForExercise('3948')).toBe('bodyweight-squat')
    expect(match3DForExercise({ id: 'custom-user-lift', custom: true })).toBeNull()
    expect(match3DForExercise({ id: 'custom-copy', custom: true, mediaFrom: '3948' })).toBe('bodyweight-squat')
    expect(match3DForExercise('nonexistent-id')).toBeNull()
  })

  it('filters by name, muscle group (sorted by workload share), and equipment cleanly', async () => {
    const all = await loadCatalog3D()
    expect(muscleNames3D(all)).toContain('Chest')
    expect(equipmentNames3D(all)).toContain('Barbell')
    const bench = filterExercises3D(all, { query: 'bench press', muscle: 'Chest', equipment: 'Barbell' })
    expect(bench.some((e) => e.id === 'barbell-bench-press')).toBe(true)
    const chestFiltered = filterExercises3D(all, { muscle: 'Chest' })
    expect(chestFiltered.length).toBeGreaterThan(30)
    const share0 = Math.max(...chestFiltered[0]!.muscles.filter((m) => m.name === 'Chest').map((m) => m.share))
    const shareLast = Math.max(...chestFiltered.at(-1)!.muscles.filter((m) => m.name === 'Chest').map((m) => m.share))
    expect(share0).toBeGreaterThanOrEqual(shareLast)
  })
})
