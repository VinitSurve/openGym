#!/usr/bin/env node
/**
 * Generates compact 682-exercise 3D metadata + reviewed openGym EXDB <-> TalktoFit v2.2.4 mapping.
 *
 * Usage:
 *   node scripts/catalogue/build-3d.mjs --source /path/to/talktofit-3d-exercises
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXDB } from '../../frontend/src/lib/exercises-data.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const OUT = path.join(ROOT, 'frontend/src/lib/exercises3d-data.json')
const MAP_OUT = path.join(ROOT, 'frontend/src/lib/exercises3d-map.json')

const argIdx = process.argv.indexOf('--source')
const SOURCE = argIdx >= 0 && process.argv[argIdx + 1]
  ? path.resolve(process.argv[argIdx + 1])
  : '/Users/vinit/.gemini/antigravity/brain/af7bf497-276f-4f66-a3f5-497e799c4a02/scratch/talktofit-3d-exercises'

const catalog = JSON.parse(fs.readFileSync(path.join(SOURCE, 'data/catalog.json'), 'utf8'))
if (!Array.isArray(catalog) || catalog.length !== 682) {
  throw new Error(`Expected 682 upstream exercises, got ${catalog?.length}`)
}

function classifyEquipment(hdr, id) {
  const names = [
    hdr.prop,
    hdr.stationary,
    ...(hdr.pieces || []).map(p => p[0]),
    ...(hdr.rigid || []),
  ].filter(Boolean).map(s => String(s).toLowerCase())

  const tags = new Set()
  for (const n of names) {
    if (n.includes('smith-machine') || n.includes('smith')) tags.add('Smith Machine')
    else if (n.includes('cable')) tags.add('Cable')
    else if (n.startsWith('gym-')) tags.add('Machine')
    else if (n.includes('dumbbell') || id.includes('dumbbell')) tags.add('Dumbbell')
    else if (n.includes('kettlebell')) tags.add('Kettlebell')
    else if (n.includes('trapbar')) tags.add('Trap Bar')
    else if (n === 'ez' || n.includes('ez-bar') || id.includes('ez-bar')) tags.add('EZ Bar')
    else if (n.includes('bar') || n.includes('cambered') || n.includes('landmine')) tags.add('Barbell')
    else if (n.includes('plate')) tags.add('Plate')
    else if (n.includes('band')) tags.add('Band')
    else if (n.includes('ball')) tags.add('Stability Ball')
    else if (n.includes('bench')) tags.add('Bench')
    else if (n.includes('pullup') || n.includes('pull-up') || n.includes('dip')) tags.add('Pull-Up / Dip Bar')
    else if (n.includes('box') || n.includes('step')) tags.add('Box / Step')
  }
  if (!tags.size) {
    if (/\b(band|banded)\b/.test(id)) tags.add('Band')
    else if (/\btrx|suspension\b/.test(id)) tags.add('Suspension')
    else if (/\bbarbell\b/.test(id)) tags.add('Barbell')
    else if (/\bdumbbell\b/.test(id)) tags.add('Dumbbell')
    else if (/\bmachine\b/.test(id)) tags.add('Machine')
    else if (/\bcable\b/.test(id)) tags.add('Cable')
    else if (/\bkettlebell\b/.test(id)) tags.add('Kettlebell')
    else tags.add('Bodyweight')
  }
  return [...tags]
}

const norm = s => s.toLowerCase()
  .replace(/[’']/g, '')
  .replace(/\((male|female|side pov|v\.\s*\d+|version\s*\d+)\)/g, ' ')
  .replace(/\b(version|ver)\s*\d+\b/g, ' ')
  .replace(/\bv\.\s*\d+\b/g, ' ')
  .replace(/[-–—]/g, ' ')
  .replace(/[^a-z0-9\s]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim()

const singularWord = w => {
  if (w === 'triceps') return 'tricep'
  if (w === 'biceps') return 'bicep'
  if (w === 'ups') return 'up'
  if (w.endsWith('es') && /(ches|shes|xes|sses)$/.test(w)) return w.slice(0, -2)
  if (w.endsWith('s') && w.length > 3 && !/(ss|us|is)$/.test(w)) return w.slice(0, -1)
  return w
}

const bagKey = s => [...new Set(
  norm(s).split(' ').map(singularWord).filter(w => w && w !== 'with' && w !== 'on' && w !== 'the' && w !== 'a'),
)].sort().join(' ')

const CRITICAL_TOKENS = [
  'barbell', 'dumbbell', 'kettlebell', 'cable', 'smith', 'machine', 'band', 'bodyweight',
  'trx', 'suspension', 'plate', 'medicine', 'stability', 'swiss', 'bosu', 'landmine',
  'trap', 'ez', 'incline', 'decline', 'flat', 'seated', 'standing', 'lying', 'kneeling',
  'prone', 'supine', 'reverse', 'close', 'wide', 'single', 'alternating', 'alternate',
  'unilateral', 'overhead', 'bulgarian', 'romanian', 'sumo', 'front', 'back', 'high',
  'low', 'preacher', 'hammer', 'concentration', 'arnold',
]

// Reviewed aliases where upstream naming style differs reliably (same lift & equipment).
const EXPLICIT_3D_ALIASES = {
  '3948': 'bodyweight-squat',
  '0042': 'front-squat',
  '0127': 'zercher-squat',
  '0748': 'smith-machine-bench-press',
  '0757': 'smith-machine-incline-bench-press',
  '0753': 'smith-machine-decline-bench-press',
  '1359': 'smith-machine-bent-over-row',
  '3281': 'smith-machine-squat',
  '0027': 'barbell-bent-over-row-overhand',
  '2291': 'wide-grip-lat-pulldown',
  '4981': 'close-grip-barbell-curl',
  '0113': 'wide-grip-barbell-curl',
  '0110': 'reverse-grip-barbell-curl',
  '0194': 'cable-rope-overhead-tricep-extension',
  '6757': 'dumbbell-standing-single-arm-curl',
  '0414': 'standing-alternating-dumbbell-overhead-press',
  '1162': 'barbell-overhead-press',
  '0091': 'seated-barbell-military-press',
  '0739': 'machine-leg-press',
  '0585': 'machine-leg-extension',
  '0577': 'machine-chest-press',
  '0599': 'seated-leg-curl',
  '0586': 'lying-leg-curl',
  '1030': 'machine-pec-fly',
  '0447': 'ez-bar-curl',
  '0117': 'sumo-deadlift',
  '0652': 'pull-ups',
  '1326': 'chin-ups',
  '0201': 'cable-bar-pushdown',
  '4949': 'forward-lunge',
}

const byExact = new Map()
const byBag = new Map()
const exById = new Map()
for (const e of EXDB) {
  exById.set(e.id, e)
  const k = norm(e.n)
  if (!byExact.has(k)) byExact.set(k, e)
  const bk = bagKey(e.n)
  if (!byBag.has(bk)) byBag.set(bk, [])
  byBag.get(bk).push(e)
}

const ttfIds = new Set(catalog.map(c => c.id))
if (ttfIds.size !== 682) throw new Error('Duplicate upstream exercise ID found')

const rows = catalog.map(e => {
  const buf = fs.readFileSync(path.join(SOURCE, 'data/clips', `${e.id}-male.bin`))
  const start = buf.readUInt32LE(4)
  const hdr = JSON.parse(buf.subarray(8, start).toString('utf8').trim())
  return {
    id: e.id,
    n: e.name,
    m: (e.muscles || []).map(x => [x.name, x.share]),
    k: (e.mistakes || []).map(x => [x.id, x.region, x.label]),
    f: e.frames,
    fps: e.fps,
    eq: classifyEquipment(hdr, e.id),
  }
})

const map = {}
// 1. Exact matches across all EXDB variants sharing the normalized name
for (const e of EXDB) {
  const k = norm(e.n)
  const exactTtf = catalog.find(t => norm(t.name) === k)
  if (exactTtf) map[e.id] = exactTtf.id
}
// 2. Safe token-bag matches (strict critical equipment/stance/grip modifier agreement)
for (const t of catalog) {
  const bk = bagKey(t.name)
  const hits = byBag.get(bk) || []
  const tWords = new Set(norm(t.name).split(' ').map(singularWord))
  for (const h of hits) {
    if (map[h.id]) continue
    const hWords = new Set(norm(h.n).split(' ').map(singularWord))
    let ok = true
    for (const ct of CRITICAL_TOKENS) {
      if (tWords.has(singularWord(ct)) !== hWords.has(singularWord(ct))) { ok = false; break }
    }
    if (ok) map[h.id] = t.id
  }
}
// 3. Apply reviewed explicit aliases (override/fill guaranteed reliable matches)
for (const [openId, ttfId] of Object.entries(EXPLICIT_3D_ALIASES)) {
  if (!exById.has(openId)) throw new Error(`Unknown openGym EXDB ID in alias: ${openId}`)
  if (!ttfIds.has(ttfId)) throw new Error(`Unknown TalktoFit 3D ID in alias: ${ttfId}`)
  map[openId] = ttfId
}

const outPayload = {
  version: 'v2.2.4',
  commit: '61230a8e997d0199d31db7978fc77ba22f13c1dd',
  exercises: rows,
}
fs.writeFileSync(OUT, JSON.stringify(outPayload))
fs.writeFileSync(MAP_OUT, JSON.stringify(map))
const bytes = fs.statSync(OUT).size
const mapBytes = fs.statSync(MAP_OUT).size
console.log(JSON.stringify({
  out: path.relative(ROOT, OUT),
  mapOut: path.relative(ROOT, MAP_OUT),
  bytes,
  mapBytes,
  kb: (bytes / 1024).toFixed(1),
  total3D: rows.length,
  mappedOpenGymIds: Object.keys(map).length,
  mappedUnique3D: new Set(Object.values(map)).size,
}, null, 2))
