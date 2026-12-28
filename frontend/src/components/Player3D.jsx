import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store/useStore.js'
import { figureOf } from '../lib/exercises.ts'
import { getExercise3D } from '../lib/exercises3d.ts'
import { t } from '../lib/i18n.js'
import Icon from './Icon.jsx'
import { Button, Segmented } from './ui.jsx'
import './Player3D.css'

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2]

/**
 * Interactive Three.js TTF1 3D Exercise Viewer.
 * Initializes WebGL only while mounted, cancels stale clip fetches cleanly on exercise change,
 * and disposes renderer, geometries, materials, controls, textures, RAF, and observers on unmount.
 */
export default function Player3D({ exerciseId, exercise: initialExercise = null, compact = false }) {
  const S = useStore(s => s.S)
  const [exercise, setExercise] = useState(initialExercise)
  const [sex, setSex] = useState(() => (figureOf(S) === 'female' ? 'female' : 'male'))
  const [playing, setPlaying] = useState(true)
  const [speed, setSpeed] = useState(1)
  const [frame, setFrame] = useState(0)
  const [frames, setFrames] = useState(initialExercise?.frames || 1)
  const [selectedMuscle, setSelectedMuscle] = useState(0)
  const [mistake, setMistake] = useState(null)
  const [wrong, setWrong] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [webglUnsupported, setWebglUnsupported] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)

  const canvasRef = useRef(null)
  const playerRef = useRef(null)

  useEffect(() => {
    let gone = false
    if (initialExercise && initialExercise.id === exerciseId) {
      setExercise(initialExercise)
      return undefined
    }
    setExercise(null)
    getExercise3D(exerciseId)
      .then((ex) => { if (!gone) setExercise(ex) })
      .catch(() => { if (!gone) setError(t('Could not load 3D exercise details.')) })
    return () => { gone = true }
  }, [exerciseId, initialExercise])

  // Single WebGLRenderer & ExercisePlayer lifecycle bound strictly to component mount/unmount.
  useEffect(() => {
    let cancelled = false
    let instance = null
    async function mountPlayer() {
      const canvas = canvasRef.current
      if (!canvas) return
      const mod = await import('../lib/player3d/index.ts')
      if (cancelled || !canvasRef.current) return
      if (!mod.webglAvailable()) {
        setWebglUnsupported(true)
        setLoading(false)
        return
      }
      const dataBase = import.meta.env?.VITE_3D_BASE || undefined
      instance = new mod.ExercisePlayer(canvas, {
        data: dataBase,
        accent: 0xff5a4e,
        background: null,
        onFrame: (f) => { if (!cancelled) setFrame(f) },
        onMuscle: (hit) => {
          if (cancelled) return
          setSelectedMuscle((prev) => {
            const next = hit === prev ? 0 : hit
            instance?.select(next)
            return next
          })
        },
        onContextLost: () => { if (!cancelled) setError(t('3D graphics context was interrupted. Tap Try again to reload.')) },
      })
      playerRef.current = instance
      setReloadNonce((n) => n + 1)
    }
    void mountPlayer()
    return () => {
      cancelled = true
      playerRef.current = null
      instance?.dispose()
    }
  }, [])

  // Load clip + shared rig/skin/equipment whenever exercise, sex, or retry changes.
  useEffect(() => {
    const player = playerRef.current
    if (!player || !exercise || webglUnsupported) return undefined
    let active = true
    setLoading(true)
    setError('')
    setSelectedMuscle(0)
    setMistake(null)
    setWrong(false)
    setFrame(0)
    setFrames(exercise.frames || 1)
    setPlaying(true)
    player.speed = speed
    player.play()

    player
      .load(exercise.id, sex, exercise.muscles.map((m) => m.share))
      .then((ok) => {
        if (!active || !ok) return
        setFrames(player.frames || exercise.frames || 1)
        setLoading(false)
      })
      .catch((err) => {
        if (!active) return
        if (err instanceof DOMException && err.name === 'AbortError') return
        setLoading(false)
        setError(t('Could not download this 3D exercise. Check your connection and try again.'))
      })

    return () => { active = false }
  }, [exercise, sex, reloadNonce, webglUnsupported])

  const togglePlay = () => {
    const player = playerRef.current
    if (!player) return
    if (player.playing) {
      player.pause()
      setPlaying(false)
    } else {
      player.play()
      setPlaying(true)
    }
  }

  const seek = (nextFrame) => {
    const player = playerRef.current
    if (!player) return
    player.pause()
    player.seek(nextFrame)
    setPlaying(false)
    setFrame(player.frame)
  }

  const changeSpeed = (nextSpeed) => {
    setSpeed(nextSpeed)
    if (playerRef.current) playerRef.current.speed = nextSpeed
  }

  const pickMuscle = (idx) => {
    const next = idx === selectedMuscle ? 0 : idx
    setSelectedMuscle(next)
    playerRef.current?.select(next)
  }

  const showForm = (nextMistake, isWrong) => {
    setMistake(nextMistake)
    setWrong(Boolean(nextMistake) && isWrong)
    playerRef.current?.compare(nextMistake ? { id: nextMistake.id, region: nextMistake.region } : null, Boolean(nextMistake) && isWrong)
  }

  const toggleMistakeChip = (m) => {
    if (mistake?.id === m.id && wrong) {
      showForm(null, false)
    } else {
      showForm(m, true)
    }
  }

  if (webglUnsupported) {
    return (
      <div className="p3d-card" role="region" aria-label={t('3D exercise preview')}>
        <div className="empty" style={{ padding: 24 }}>
          <div className="ico"><Icon name="cube" /></div>
          <div className="tt">{t('3D view unavailable on this device')}</div>
          <div className="ss">{t('WebGL is required for interactive 3D exercise demonstrations.')}</div>
        </div>
      </div>
    )
  }

  return (
    <div className="p3d-card" role="region" aria-label={exercise ? exercise.name : t('3D exercise preview')}>
      <div className="p3d-top">
        <div className="p3d-eq">
          {(exercise?.equipment || []).map((eq) => (
            <span key={eq} className="tag">{eq}</span>
          ))}
        </div>
        <Segmented
          value={sex}
          onChange={(v) => setSex(v)}
          options={[
            { value: 'male', label: t('Male') },
            { value: 'female', label: t('Female') },
          ]}
        />
      </div>

      <div className="p3d-stage-wrap" style={compact ? { maxHeight: 320 } : undefined}>
        <canvas ref={canvasRef} className="p3d-canvas" aria-label={exercise ? `${exercise.name} 3D model` : '3D model'} />
        {!loading && !error && (
          <>
            <button type="button" className="p3d-reset" onClick={() => playerRef.current?.resetView()} aria-label={t('Reset camera angle')}>
              <Icon name="reset" />{t('Reset angle')}
            </button>
            <div className="p3d-hint" aria-hidden="true">{t('Drag to rotate · Pinch to zoom')}</div>
          </>
        )}
        {loading && (
          <div className="p3d-overlay" aria-live="polite">
            <div className="p3d-pulse" />
            <div className="small dim">{t('Loading 3D model…')}</div>
          </div>
        )}
        {error && !loading && (
          <div className="p3d-overlay" role="alert">
            <div className="small" style={{ maxWidth: 260 }}>{error}</div>
            <Button size="sm" variant="primary" onClick={() => setReloadNonce((n) => n + 1)}>
              {t('Try again')}
            </Button>
          </div>
        )}
      </div>

      <div className="p3d-transport">
        <button
          type="button"
          className="iconbtn"
          aria-label={playing ? t('Pause') : t('Play')}
          disabled={loading || !!error}
          onClick={togglePlay}
        >
          <Icon name={playing ? 'pause' : 'play'} />
        </button>
        <input
          type="range"
          className="p3d-scrub"
          min={0}
          max={Math.max(1, frames - 1)}
          value={Math.min(frame, Math.max(1, frames - 1))}
          disabled={loading || !!error}
          aria-label={t('Animation frame')}
          onChange={(e) => seek(Number(e.target.value))}
        />
        <span className="p3d-frame">{frame + 1} / {frames}</span>
        <select
          className="p3d-speed"
          value={speed}
          aria-label={t('Playback speed')}
          onChange={(e) => changeSpeed(Number(e.target.value))}
        >
          {SPEEDS.map((s) => (
            <option key={s} value={s}>{s}×</option>
          ))}
        </select>
      </div>

      {exercise && exercise.muscles.length > 0 && (
        <div className="p3d-section">
          <div className="p3d-row-head">
            <span className="p3d-label">{t('Muscles worked')}</span>
            {selectedMuscle > 0 && (
              <button type="button" className="chip nocap" style={{ padding: '2px 8px', fontSize: 'var(--fs-caption)' }} onClick={() => pickMuscle(0)}>
                {t('Show all')}
              </button>
            )}
          </div>
          <div className="p3d-chips">
            {exercise.muscles.map((m, i) => {
              const active = selectedMuscle === i + 1
              return (
                <button
                  key={`${m.name}-${i}`}
                  type="button"
                  className={'chip nocap' + (active ? ' on' : '')}
                  aria-pressed={active}
                  onClick={() => pickMuscle(i + 1)}
                >
                  {m.name} {Math.round(m.share * 100)}%
                </button>
              )
            })}
          </div>
        </div>
      )}

      {exercise && exercise.mistakes.length > 0 && (
        <div className="p3d-section">
          <div className="p3d-row-head">
            <span className="p3d-label">{t('Form check')}</span>
            <Segmented
              value={wrong ? 'wrong' : 'good'}
              onChange={(val) => {
                if (val === 'wrong') showForm(mistake || exercise.mistakes[0], true)
                else showForm(wrong ? mistake : null, false)
              }}
              options={[
                { value: 'good', label: t('Correct form') },
                { value: 'wrong', label: t('Mistake') },
              ]}
            />
          </div>
          <div className="p3d-chips">
            {exercise.mistakes.map((m) => {
              const active = mistake?.id === m.id
              return (
                <button
                  key={m.id}
                  type="button"
                  className={'chip nocap p3d-chip-mistake' + (active ? ' on' : '') + (!wrong && active ? ' good' : '')}
                  aria-pressed={active}
                  onClick={() => toggleMistakeChip(m)}
                >
                  {m.label}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </div>
  )
}
