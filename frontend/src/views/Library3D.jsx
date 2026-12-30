import { useDeferredValue, useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { equipmentNames3D, filterExercises3D, loadCatalog3D, muscleNames3D } from '../lib/exercises3d.ts'
import { fmtNum } from '../lib/format.ts'
import { t } from '../lib/i18n.js'
import { useAutoMore } from '../lib/use-auto-more.js'
import Icon from '../components/Icon.jsx'
import Player3D from '../components/Player3D.jsx'
import { Button } from '../components/ui.jsx'

export default function Library3D() {
  const nav = useNavigate()
  const { id: routeId } = useParams()
  const [all, setAll] = useState(null)
  const [loadErr, setLoadErr] = useState(false)
  const [q, setQ] = useState('')
  const [muscle, setMuscle] = useState('')
  const [equipment, setEquipment] = useState('')
  const [shown, setShown] = useState(40)
  const moreRef = useAutoMore(() => setShown((s) => s + 40))

  useEffect(() => {
    let gone = false
    loadCatalog3D()
      .then((list) => { if (!gone) setAll(list) })
      .catch(() => { if (!gone) setLoadErr(true) })
    return () => { gone = true }
  }, [])

  const muscles = useMemo(() => (all ? muscleNames3D(all) : []), [all])
  const equipments = useMemo(() => (all ? equipmentNames3D(all) : []), [all])
  const qDeferred = useDeferredValue(q)

  const filtered = useMemo(
    () => (all ? filterExercises3D(all, { query: qDeferred, muscle, equipment }) : []),
    [all, qDeferred, muscle, equipment],
  )

  const selected = useMemo(
    () => (routeId && all ? all.find((e) => e.id === routeId) || null : null),
    [all, routeId],
  )

  const stepExercise = (by) => {
    const pool = filtered.length ? filtered : (all || [])
    if (!pool.length || !selected) return
    const at = pool.findIndex((e) => e.id === selected.id)
    const next = pool[(at < 0 ? 0 : (at + by + pool.length) % pool.length)]
    if (next) nav(`/3d/${next.id}`, { replace: true })
  }

  if (loadErr) {
    return (
      <div className="empty" style={{ marginTop: 32 }}>
        <div className="ico"><Icon name="cube" /></div>
        <div className="tt">{t('Could not load the 3D exercise catalogue.')}</div>
        <Button size="sm" variant="primary" style={{ marginTop: 8 }} onClick={() => nav('/library')}>{t('Back to Exercises')}</Button>
      </div>
    )
  }

  if (routeId) {
    if (!all) {
      return <div className="empty" style={{ marginTop: 40 }}><div className="small dim">{t('Loading 3D exercise…')}</div></div>
    }
    if (!selected) {
      return (
        <div className="empty" style={{ marginTop: 32 }}>
          <div className="ico"><Icon name="cube" /></div>
          <div className="tt">{t('Exercise not found')}</div>
          <Button size="sm" variant="primary" style={{ marginTop: 8 }} onClick={() => nav('/3d')}>{t('All 3D exercises')}</Button>
        </div>
      )
    }
    return <>
      <div className="hdr">
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <button type="button" className="iconbtn" aria-label={t('Back to 3D library')} onClick={() => nav('/3d')}>
            <Icon name="chevronLeft" />
          </button>
          <div className="grow">
            <h1 style={{ fontSize: 'var(--fs-title2)', margin: 0 }}>{selected.name}</h1>
            <div className="sub">{selected.muscles.map((m) => m.name).join(' · ')}</div>
          </div>
          <div className="row" style={{ gap: 4 }}>
            <button type="button" className="iconbtn" aria-label={t('Previous exercise')} onClick={() => stepExercise(-1)}>
              <Icon name="chevronLeft" />
            </button>
            <button type="button" className="iconbtn" aria-label={t('Next exercise')} onClick={() => stepExercise(1)}>
              <Icon name="chevronRight" />
            </button>
          </div>
        </div>
      </div>
      <Player3D exerciseId={selected.id} exercise={selected} />
    </>
  }

  const narrowed = !!(q.trim() || muscle || equipment)
  return <>
    <div className="hdr">
      <div className="row" style={{ gap: 8, alignItems: 'center' }}>
        <button type="button" className="iconbtn" aria-label={t('Back to Exercises')} onClick={() => nav('/library')}>
          <Icon name="chevronLeft" />
        </button>
        <div className="grow">
          <h1>{t('3D Exercise Library')}</h1>
          <div className="sub">{all ? t('{0} interactive 3D models · male & female · form checks', all.length) : t('Loading 682 exercises…')}</div>
        </div>
      </div>
    </div>

    <div className="search-row" style={{ marginBottom: 10 }}>
      <div className={'search' + (narrowed ? ' has-count' : '') + (q ? ' has-clear' : '')}>
        <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="m21 21-4.3-4.3" /></svg>
        <input
          className="input"
          placeholder={t('Search 682 3D exercises…')}
          value={q}
          onChange={(e) => { setQ(e.target.value); setShown(40) }}
        />
        {narrowed && <span className="search-count" role="status">{fmtNum(filtered.length)}</span>}
        {q && <button className="clear" onClick={() => { setQ(''); setShown(40) }} aria-label={t('Clear')}><Icon name="xmark" /></button>}
      </div>
    </div>

    {all && (
      <>
        <div className="chips lib-filters" style={{ marginBottom: 8 }}>
          <select
            className="chip nocap"
            aria-label={t('Filter by muscle')}
            value={muscle}
            onChange={(e) => { setMuscle(e.target.value); setShown(40) }}
          >
            <option value="">{t('All muscles')}</option>
            {muscles.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
          {equipments.map((eq) => (
            <button
              key={eq}
              type="button"
              className={'chip nocap' + (equipment === eq ? ' on ichip' : '')}
              aria-pressed={equipment === eq}
              onClick={() => { setEquipment(equipment === eq ? '' : eq); setShown(40) }}
            >
              {eq}{equipment === eq && <Icon name="xmark" />}
            </button>
          ))}
        </div>

        <div className="list">
          {filtered.slice(0, shown).map((e) => (
            <button
              key={e.id}
              type="button"
              className="item tap-host"
              style={{ width: '100%', textAlign: 'start', background: 'var(--surface)' }}
              onClick={() => nav(`/3d/${e.id}`)}
            >
              <div className="thumb thumb-x"><Icon name="cube" /></div>
              <div className="grow">
                <div className="tt"><bdi>{e.name}</bdi></div>
                <div className="ss">
                  {e.muscles.map((m) => m.name).slice(0, 3).join(', ')} · {e.equipment.join(', ')}
                  {e.mistakes.length ? ` · ${e.mistakes.length} ${t('form checks')}` : ''}
                </div>
              </div>
              <Icon name="chevronRight" className="chev" />
            </button>
          ))}
          {filtered.length === 0 && (
            <div className="empty"><div className="ico"><Icon name="magnifier" /></div>{t('No match')}</div>
          )}
          {filtered.length > shown && (
            <div ref={moreRef} style={{ padding: '12px 0', textAlign: 'center' }}>
              <Button size="sm" variant="tinted" onClick={() => setShown((s) => s + 60)}>
                {t('Show more')} ({filtered.length - shown})
              </Button>
            </div>
          )}
        </div>
      </>
    )}
  </>
}
