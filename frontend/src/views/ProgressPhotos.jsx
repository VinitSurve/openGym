// Private Progress Photos gallery + Private Progress Camera (Google Drive + D1 metadata).
// Photos captured here go exclusively to Google Drive via `/api/progress-photos` and are NEVER
// saved to the device gallery, IndexedDB, localStorage, Cache Storage, or Supabase.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useStore } from '../store/useStore.js'
import { useUI } from '../store/useUI.js'
import { t, tn } from '../lib/i18n.js'
import { fmtDate, todayISO } from '../lib/format.ts'
import { workoutMediaOf } from '../lib/media-refs.js'
import { removeWorkoutMedia, restoreWorkoutMedia } from '../lib/workout-media.js'
import { removeDayPhoto, restoreDayPhoto, serverTakesDayPhotos, dayPhotosOf, moveProgressPhoto } from '../lib/day-photos.js'
import DateField, { datePickerSheet } from '../components/DateField.jsx'
import { photoNudge, monthGroups, photoCounts } from '../lib/photo-gallery.js'
import { byDate, COMPARE_MAX } from '../lib/photo-compare.js'
import { dateLocale } from '../lib/i18n-core.ts'
import { sameWorkout } from '../lib/workout-date.ts'
import {
  PROGRESS_CATEGORIES,
  deleteProgressPhoto,
  disconnectDrive,
  fetchDriveStatus,
  listProgressPhotos,
  newIdempotencyKey,
  requestDriveConnect,
  uploadProgressPhoto,
  useProgressPhotoSrc,
} from '../lib/progress-photos.js'
import { CustomThumb, MediaView } from '../components/CustomMedia.jsx'
import { Button } from '../components/ui.jsx'
import { signInAgain, canSignIn } from '../components/ServerSync.jsx'
import Icon from '../components/Icon.jsx'
import Heatmap from '../components/Heatmap.jsx'
import PhotoCamera from '../components/PhotoCamera.jsx'
import PhotoCompare from '../components/PhotoCompare.jsx'

const CAT_LABEL = { front: 'Front', side: 'Side', back: 'Back' }

function normalizeCategory(c) {
  const s = String(c || '').toLowerCase()
  return CAT_LABEL[s] ? s : 'front'
}

export function todaysWorkout(S) {
  const today = todayISO()
  let best = null
  for (const w of S?.workouts || []) {
    if (w && w.d === today && (!best || (w.start || 0) >= (best.start || 0))) best = w
  }
  return best
}

/** Legacy MediaRef progress entries from `S.workouts` and `S.dayPhotos` (kept for pure compatibility). */
export function progressPhotosOf(S) {
  const out = []
  for (const w of S?.workouts || []) {
    if (!w || !w.d) continue
    for (const m of workoutMediaOf(w)) {
      if (m.kind !== 'image' && m.kind !== 'gif') continue
      out.push({ key: `${w.id}:${m.hash}`, d: w.d, start: w.start || 0, w, day: false, m })
    }
  }
  for (const p of dayPhotosOf(S)) out.push({ key: 'day:' + p.hash, d: p.d, start: 0, w: null, day: true, m: p.m })
  out.sort((a, b) => (a.d !== b.d ? (a.d < b.d ? 1 : -1) : (b.start || 0) - (a.start || 0)))
  return out
}

/** Groups an already-sorted list into `{ d, items }[]` buckets by date. */
export function groupByDate(photos) {
  const days = []
  for (const p of photos) {
    const d = p.d || p.captureDate
    const last = days[days.length - 1]
    if (last && last.d === d) last.items.push(p)
    else days.push({ d, items: [p] })
  }
  return days
}

export function daysBetween(a, b) {
  const ms = new Date(b + 'T00:00:00') - new Date(a + 'T00:00:00')
  return Math.abs(Math.round(ms / 86400000))
}

function toCompareEntry(p) {
  if (p?.m) return p
  return {
    id: p.id,
    key: 'drive:' + p.id,
    d: p.captureDate,
    category: p.category,
    drivePhoto: true,
    start: p.capturedAt || 0,
  }
}

function DrivePhotoImage({ p, cls }) {
  const { url, status } = useProgressPhotoSrc(p)
  if (url) return <img className={cls} src={url} alt={`${CAT_LABEL[p.category] || 'Progress'} ${p.captureDate}`} draggable={false} />
  if (status === 'offline') return <div className="pp-tile-ph">{t('Offline')}</div>
  if (status === 'error') return <div className="pp-tile-ph">{t('Unavailable')}</div>
  return <div className="pp-tile-ph" aria-hidden="true" />
}

export function PhotoView({ p, close, onDeleteDrive }) {
  const toast = useUI(s => s.toast)
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const isDrive = Boolean(p?.drivePhoto || (!p?.m && p?.id))
  const dateStr = p?.captureDate || p?.d || ''

  const remove = async () => {
    if (isDrive) {
      if (!onDeleteDrive || busy) return
      setBusy(true)
      try {
        await onDeleteDrive(p)
        close()
      } catch (e) {
        toast(e?.message || t('Could not delete progress photo'))
        setBusy(false)
      }
      return
    }

    const st = useStore.getState()
    if (p.day) {
      const entry = st.S.dayPhotos?.[p.m.hash]
      let removed = false
      st.update(s => { removed = removeDayPhoto(s, p.m.hash) })
      close()
      if (removed) toast(t('Photo removed'), {
        action: t('Undo'),
        onAction: () => { if (entry) useStore.getState().update(s => { restoreDayPhoto(s, p.m.hash, entry) }) },
      })
      return
    }
    const rec = (st.S.workouts || []).find(w => w && sameWorkout(w, p.w)) || p.w
    const at = Array.isArray(rec?.media) ? rec.media.findIndex(x => x && x.hash === p.m.hash) : -1
    const ref = at >= 0 ? rec.media[at] : p.m
    let removed = false
    st.update(s => { removed = removeWorkoutMedia(s, p.w, p.m.hash) })
    close()
    if (!removed) return
    toast(t('Photo removed'), {
      action: t('Undo'),
      onAction: () => useStore.getState().update(s => { restoreWorkoutMedia(s, p.w, ref, at) }),
    })
  }
  const redate = () => datePickerSheet({
    value: p.d, max: todayISO(), label: t('Which day is this photo from?'),
    onPick: d => {
      const st = useStore.getState()
      const canDay = serverTakesDayPhotos(st.user, st.config)
      let res
      st.update(s => { res = moveProgressPhoto(s, p, d, { canDay }) })
      if (res === 'workout' || res === 'day') { close(); toast(t('Moved to {0}', fmtDate(d, true, true))) }
      else if (res === 'no-room') toast(t('Your server keeps photos only on days with a workout. An update lets it keep them for any day.'))
    },
  })

  return (
    <div className="mviewer" role="dialog" aria-modal="true" aria-label={t('Photo')}>
      <div className="mviewer-bar">
        <button type="button" className="iconbtn" onClick={close} aria-label={t('Close')}>
          <Icon name="x" />
        </button>
        {isDrive
          ? <div className="mviewer-count">{`${t(CAT_LABEL[p.category] || 'Progress')} · ${fmtDate(dateStr)}`}</div>
          : (
            <button type="button" className="mviewer-count pp-redate" aria-label={t('Change the day')} onClick={redate}>
              {fmtDate(dateStr, true, true)}
            </button>
          )}
        <div className="mviewer-acts">
          <button type="button" className="iconbtn" onClick={() => setAsking(true)} aria-label={t('Remove')} disabled={busy}>
            <Icon name="trash" />
          </button>
        </div>
      </div>

      <div className="mviewer-stage">
        {isDrive
          ? <div className="exmedia viewer"><DrivePhotoImage p={p} /></div>
          : <MediaView m={p.m} cls="exmedia viewer" />}
      </div>

      {isDrive && (
        <div className="pp-drive-foot">
          {t('Stored privately in Google Drive')} ({p.folderPath || 'openGym/Progress Photos'})
        </div>
      )}

      {asking && (
        <div className="mviewer-ask">
          <div className="mviewer-ask-t">
            {isDrive ? t('Delete this progress photo from Google Drive?') : t('Remove this photo or video?')}
          </div>
          <div className="mviewer-ask-b">
            <Button variant="plain" onClick={() => setAsking(false)} disabled={busy}>{t('Cancel')}</Button>
            <Button variant="danger" onClick={remove} disabled={busy}>{busy ? t('Deleting…') : t('Remove')}</Button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Opens the comparison of two to nine entries, oldest first whatever the order given. */
export function openProgressCompare(...list) {
  const flat = list.flat().filter(Boolean).map(toCompareEntry)
  const photos = byDate(flat).slice(0, COMPARE_MAX)
  if (photos.length < 2) return
  const toast = m => useUI.getState().toast(m)
  useUI.getState().openSheet(close => <PhotoCompare photos={photos} close={close} toast={toast} />, { kind: 'viewer' })
}

export function PrivateCameraSheet({ initialCategory = 'front', overlayPhotos = [], onUploaded, close }) {
  const [category, setCategory] = useState(normalizeCategory(initialCategory))
  const [pending, setPending] = useState(null) // { blob, previewUrl, width, height, idempotencyKey, captureDate, capturedAt, status, progress, error }
  const takeLockRef = useRef(false)

  useEffect(() => () => {
    if (pending?.previewUrl) URL.revokeObjectURL(pending.previewUrl)
  }, [pending?.previewUrl])

  const clearPendingAndClose = useCallback(() => {
    setPending(cur => {
      if (cur?.previewUrl) URL.revokeObjectURL(cur.previewUrl)
      return null
    })
    close()
  }, [close])

  const startUpload = useCallback(async (item) => {
    setPending(cur => (cur ? { ...cur, status: 'uploading', progress: 0, error: null } : cur))
    try {
      const res = await uploadProgressPhoto({
        blob: item.blob,
        category: item.category,
        captureDate: item.captureDate,
        capturedAt: item.capturedAt,
        width: item.width,
        height: item.height,
        idempotencyKey: item.idempotencyKey,
        onProgress: pct => setPending(cur => (cur ? { ...cur, progress: pct } : cur)),
      })
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl)
      setPending(null)
      onUploaded?.(res.photo)
      close()
    } catch (err) {
      setPending(cur => (cur
        ? {
            ...cur,
            status: 'error',
            error: err?.message || t('Upload failed. You can retry without losing your capture.'),
          }
        : cur))
    }
  }, [close, onUploaded])

  const handleTaken = useCallback(file => {
    takeLockRef.current = true
    const previewUrl = URL.createObjectURL(file)
    const item = {
      blob: file,
      previewUrl,
      category,
      captureDate: todayISO(),
      capturedAt: Date.now(),
      width: null,
      height: null,
      idempotencyKey: newIdempotencyKey(),
      status: 'uploading',
      progress: 0,
      error: null,
    }
    setPending(item)
    startUpload(item)
  }, [category, startUpload])

  const handleCameraClose = useCallback(() => {
    if (takeLockRef.current) {
      takeLockRef.current = false
      return
    }
    clearPendingAndClose()
  }, [clearPendingAndClose])

  if (!pending) {
    return (
      <div className="pp-cam-wrap">
        <div className="pp-cam-catbar" role="group" aria-label={t('Pose category')}>
          {PROGRESS_CATEGORIES.map(c => (
            <button
              key={c.id}
              type="button"
              className={`pp-cat-pill ${category === c.id ? 'on' : ''}`}
              aria-pressed={category === c.id}
              onClick={() => setCategory(c.id)}
            >
              {t(c.label)}
            </button>
          ))}
        </div>
        <PhotoCamera
          photos={overlayPhotos.filter(p => !p.category || p.category === category)}
          onTaken={handleTaken}
          close={handleCameraClose}
        />
      </div>
    )
  }

  return (
    <div className="mviewer pp-upload-view" role="dialog" aria-modal="true" aria-label={t('Uploading progress photo')}>
      <div className="mviewer-bar">
        <button type="button" className="iconbtn" onClick={clearPendingAndClose} aria-label={t('Cancel upload')}>
          <Icon name="x" />
        </button>
        <div className="mviewer-count">{t(CAT_LABEL[pending.category] || 'Front')} · {fmtDate(pending.captureDate)}</div>
        <span />
      </div>

      <div className="mviewer-stage pp-upload-stage">
        <img className="pp-cam-shot" src={pending.previewUrl} alt={t('Temporary capture preview')} draggable={false} />
      </div>

      <div className="pp-upload-panel">
        <div className="pp-upload-status">
          {pending.status === 'uploading'
            ? t('Uploading privately to Google Drive… {0}%', pending.progress)
            : pending.error}
        </div>
        <div className="pp-upload-bar" role="progressbar" aria-valuenow={pending.progress} aria-valuemin={0} aria-valuemax={100}>
          <div className="pp-upload-fill" style={{ width: `${pending.progress}%` }} />
        </div>
        {pending.status === 'error' && (
          <div className="pp-cam-actions" style={{ position: 'static', marginTop: 12 }}>
            <Button variant="tinted" onClick={clearPendingAndClose}>{t('Discard')}</Button>
            <Button variant="primary" onClick={() => startUpload(pending)}>{t('Retry upload')}</Button>
          </div>
        )}
      </div>
    </div>
  )
}

export default function ProgressPhotos() {
  const nav = useNavigate()
  const S = useStore(s => s.S)
  const user = useStore(s => s.user)
  const syncStatus = useStore(s => s.sync?.status)
  const toast = useUI(s => s.toast)

  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine !== false))
  const [driveStatus, setDriveStatus] = useState(null)
  const [drivePhotos, setDrivePhotos] = useState([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(null)
  const [authNeeded, setAuthNeeded] = useState(false)
  const [filterCat, setFilterCat] = useState('all')
  const [captureCat, setCaptureCat] = useState('front')
  const [comparing, setComparing] = useState(false)
  const [picked, setPicked] = useState([])

  useEffect(() => {
    const onUp = () => setOnline(true)
    const onDown = () => setOnline(false)
    window.addEventListener('online', onUp)
    window.addEventListener('offline', onDown)
    return () => {
      window.removeEventListener('online', onUp)
      window.removeEventListener('offline', onDown)
    }
  }, [])

  const refresh = useCallback(async () => {
    if (!user || !online) return
    setLoading(true)
    setLoadError(null)
    setAuthNeeded(false)
    try {
      const [st, list] = await Promise.all([fetchDriveStatus(), listProgressPhotos()])
      setDriveStatus(st)
      setDrivePhotos((list.photos || []).map(p => ({ ...p, key: 'drive:' + p.id, d: p.captureDate, drivePhoto: true })))
    } catch (e) {
      if (e?.status === 401) {
        setAuthNeeded(true)
        setLoadError(t('Session expired. Sign in again to access your Google Drive progress photos.'))
      } else {
        setLoadError(e?.message || t('Could not load Google Drive progress photos'))
      }
    } finally {
      setLoading(false)
    }
  }, [online, user])

  useEffect(() => {
    refresh()
  }, [refresh, syncStatus])

  useEffect(() => {
    const sp = new URLSearchParams(window.location.search)
    const driveEvt = sp.get('drive')
    if (!driveEvt) return
    if (driveEvt === 'connected') toast(t('Google Drive connected'))
    else if (driveEvt === 'error') {
      const reason = sp.get('reason') || 'oauth-error'
      toast(t('Google Drive connection failed: {0}', reason))
    }
    try {
      const clean = new URL(window.location.href)
      clean.searchParams.delete('drive')
      clean.searchParams.delete('reason')
      window.history.replaceState({}, '', clean.pathname + clean.search + clean.hash)
    } catch { /* ignore */ }
  }, [toast])

  useEffect(() => {
    try {
      const u = new URL(window.location.href)
      const driveParam = u.searchParams.get('drive')
      if (!driveParam) return
      const reason = u.searchParams.get('reason')
      if (driveParam === 'connected') toast(t('Google Drive connected'))
      else if (driveParam === 'error') toast(t('Google Drive connection failed') + (reason ? `: ${reason}` : ''))
      u.searchParams.delete('drive')
      u.searchParams.delete('reason')
      window.history.replaceState(null, '', u.pathname + u.search + u.hash)
    } catch { /* ignore */ }
  }, [toast])

  const allPhotos = useMemo(() => {
    if (filterCat === 'all') return drivePhotos
    return drivePhotos.filter(p => p.category === filterCat)
  }, [drivePhotos, filterCat])

  const counts = useMemo(() => photoCounts(allPhotos.map(p => ({ d: p.captureDate }))), [allPhotos])
  const months = useMemo(() => monthGroups(allPhotos), [allPhotos])
  const monthLabel = ym => {
    try {
      return new Intl.DateTimeFormat(dateLocale(), { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(ym + '-01T00:00:00Z'))
    } catch {
      return ym
    }
  }
  const days = useMemo(() => {
    const s = new Set()
    for (const p of allPhotos) s.add(p.captureDate)
    return s.size
  }, [allPhotos])
  const nudge = useMemo(() => photoNudge(allPhotos.map(p => ({ d: p.captureDate })), todayISO()), [allPhotos])

  const pickedSet = useMemo(() => new Set(picked.map(p => p.key)), [picked])
  const pickedIndex = p => picked.findIndex(x => x.key === p.key)

  const toggle = p => {
    if (pickedSet.has(p.key)) {
      setPicked(cur => cur.filter(x => x.key !== p.key))
      return
    }
    if (picked.length >= COMPARE_MAX) {
      toast(t('Up to {0} photos at once.', COMPARE_MAX))
      return
    }
    setPicked(cur => [...cur, p])
  }

  const exitCompare = () => { setComparing(false); setPicked([]) }
  const startCompare = () => {
    const list = picked
    exitCompare()
    openProgressCompare(list)
  }

  const handleConnectDrive = async () => {
    try {
      const { authUrl } = await requestDriveConnect()
      window.location.assign(authUrl)
    } catch (e) {
      toast(e?.message || t('Could not start Google Drive connection'))
    }
  }

  const handleDisconnectDrive = async () => {
    try {
      await disconnectDrive()
      toast(t('Google Drive disconnected'))
      refresh()
    } catch (e) {
      toast(e?.message || t('Could not disconnect Google Drive'))
    }
  }

  const handleDeleteDrive = async p => {
    await deleteProgressPhoto(p.id)
    setDrivePhotos(cur => cur.filter(x => x.id !== p.id))
    toast(t('Progress photo deleted from Google Drive'))
  }

  const openCamera = () => {
    if (!online) {
      toast(t('Connect to the internet to capture and upload progress photos to Google Drive.'))
      return
    }
    if (!user) {
      toast(t('Sign in to store private progress photos in Google Drive.'))
      return
    }
    if (!driveStatus?.connected) {
      toast(t('Connect Google Drive first before taking a private progress photo.'))
      return
    }
    useUI.getState().openSheet(
      close => (
        <PrivateCameraSheet
          initialCategory={captureCat}
          overlayPhotos={drivePhotos}
          onUploaded={photo => {
            if (photo) {
              setDrivePhotos(cur => [{ ...photo, key: 'drive:' + photo.id, d: photo.captureDate, drivePhoto: true }, ...cur.filter(x => x.id !== photo.id)])
            }
            toast(t('Saved to Google Drive'))
          }}
          close={close}
        />
      ),
      { kind: 'viewer' },
    )
  }

  const jumpTo = d => {
    const list = months.flatMap(m => m.items)
    const p = list.find(x => x.d === d) || list.find(x => x.d <= d) || list[0]
    if (p) document.querySelector(`[data-photo="${p.key}"]`)?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }

  const sub = allPhotos.length === 0
    ? t('Stored exclusively in your Google Drive')
    : `${tn('{0} photo', '{0} photos', allPhotos.length)} · ${t('{0} days', days)}`

  return (
    <>
      <div className="hdr"><button className="iconbtn" data-back="/stats" onClick={() => nav('/stats')} aria-label={t('Stats')}><Icon name="chevronLeft" /></button>
        <div style={{ flex: 1, marginInlineStart: 12 }}><h1>{t('Progress photos')}</h1>
          <div className="sub">{sub}</div>
        </div>
      </div>

      {!online && (
        <div className="card pp-drive-card pp-warn" role="status">
          <strong>{t('You are offline')}</strong>
          <div className="pp-drive-note">
            {t('Private progress photos live in your Google Drive and are never cached on this device. Connect to the internet to capture, upload, view, or delete them.')}
          </div>
        </div>
      )}

      {(!user || authNeeded) && (
        <div className="card pp-drive-card pp-warn" role="status">
          <strong>{authNeeded ? t('Sign in again') : t('Sign in required')}</strong>
          <div className="pp-drive-note">
            {authNeeded
              ? t('Your session expired. Sign in again to load your private Google Drive progress photos without losing local changes.')
              : t('Sign in to connect Google Drive. Private progress photos are never saved to the phone gallery, IndexedDB, localStorage, or app media storage.')}
          </div>
          {canSignIn() && (
            <div style={{ marginTop: 10 }}>
              <Button variant="primary" onClick={() => signInAgain()}>{t('Sign in')}</Button>
            </div>
          )}
        </div>
      )}

      {user && online && !authNeeded && (driveStatus !== null || !loadError) && (
        <div className="card pp-drive-card">
          <div className="pp-drive-row">
            <div>
              <strong>{t('Google Drive Private Storage')}</strong>
              <div className="pp-drive-note">
                {driveStatus?.connected
                  ? `${t('Connected')}: ${driveStatus.googleEmail || t('Google Account')} · ${driveStatus.folderRoot}`
                  : driveStatus?.configured === false
                    ? t('Google Drive OAuth client credentials are not configured on the server yet.')
                    : driveStatus?.status === 'revoked'
                      ? t('Google Drive access was revoked. Reconnect Drive to continue.')
                      : t('Connect Google Drive to capture Front, Side, and Back photos without saving them on your phone.')}
              </div>
            </div>
            <div className="pp-drive-btn">
              {driveStatus?.connected
                ? <Button variant="tinted" onClick={handleDisconnectDrive}>{t('Disconnect')}</Button>
                : driveStatus?.configured !== false && (
                  <Button variant="primary" onClick={handleConnectDrive}>{t('Connect Google Drive')}</Button>
                )}
            </div>
          </div>
        </div>
      )}

      {nudge && (
        <div className="pp-nudge">
          {nudge.days === 0
            ? t('Last photo: today.')
            : nudge.days === 1
              ? t('Last photo: yesterday.')
              : t('Last photo: {0} days ago.', nudge.days)}
        </div>
      )}

      {allPhotos.length > 0 && (
        <div className="card pp-activity">
          <div className="card-t">{t('Photo days (last 12 months)')}</div>
          <Heatmap
            S={S}
            counts={counts}
            onDay={jumpTo}
            formatDay={(d, n) => (n ? `${fmtDate(d)} · ${n}` : fmtDate(d))}
            legendLess={t('Less')}
            legendMore={t('More')}
          />
        </div>
      )}

      <div className="pp-cat-bar" role="group" aria-label={t('Capture and filter category')}>
        <div className="pp-cat-group">
          <span className="pp-cat-lbl">{t('Pose')}:</span>
          {PROGRESS_CATEGORIES.map(c => (
            <button
              key={c.id}
              type="button"
              className={`pp-cat-pill ${captureCat === c.id ? 'on' : ''}`}
              aria-pressed={captureCat === c.id}
              onClick={() => setCaptureCat(c.id)}
            >
              {t(c.label)}
            </button>
          ))}
        </div>
        <div className="pp-cat-group">
          <span className="pp-cat-lbl">{t('Filter')}:</span>
          {[{ id: 'all', label: 'All' }, ...PROGRESS_CATEGORIES].map(c => (
            <button
              key={c.id}
              type="button"
              className={`pp-cat-pill ${filterCat === c.id ? 'on' : ''}`}
              aria-pressed={filterCat === c.id}
              onClick={() => setFilterCat(c.id)}
            >
              {t(c.label)}
            </button>
          ))}
        </div>
      </div>

      {comparing ? (
        <div className="pp-actions stick">
          <Button variant="primary" disabled={picked.length < 2} onClick={startCompare}>{t('Confirm')}</Button>
          <Button variant="tinted" onClick={exitCompare}>{t('Cancel')}</Button>
        </div>
      ) : (
        <div className="pp-actions">
          <Button variant="primary" onClick={openCamera} disabled={!online || !user || !driveStatus?.connected}>
            {t('Take photo')}
          </Button>
          {allPhotos.length >= 2 && (
            <Button variant="tinted" onClick={() => { setComparing(true); setPicked([]) }}>{t('Compare')}</Button>
          )}
        </div>
      )}

      {comparing && (
        <div className="pp-cap">
          {picked.length < 2
            ? t('Tap {0} photos to compare.', 2 - picked.length)
            : `${picked.length} · ${t('Tap Confirm when ready.')}`}
        </div>
      )}

      {loadError && !authNeeded && (
        <div className="card pp-drive-card pp-warn" role="alert">
          {loadError}
          <Button variant="tinted" onClick={refresh}>{t('Retry')}</Button>
        </div>
      )}

      {loading && drivePhotos.length === 0 ? (
        <div className="empty"><p>{t('Loading private progress photos from Google Drive…')}</p></div>
      ) : allPhotos.length === 0 ? (
        <div className="empty">
          <Icon name="camera" size={40} />
          <h3>{t('No progress photos yet')}</h3>
          <p>{t('Select Front, Side, or Back above and tap Take photo to capture directly to Google Drive without saving to your phone gallery.')}</p>
        </div>
      ) : (
        months.map(m => (
          <section key={m.month} className="pp-month">
            <h3 className="pp-month-h">{monthLabel(m.month)}</h3>
            <div className="pp-grid">
              {m.items.map(p => {
                const idx = pickedIndex(p)
                const sel = idx >= 0
                return (
                  <button
                    key={p.key}
                    type="button"
                    data-photo={p.key}
                    className={`pp-tile ${sel ? 'pp-selected' : ''}`}
                    aria-pressed={comparing ? sel : undefined}
                    onClick={() => (comparing ? toggle(p) : useUI.getState().openSheet(close => <PhotoView p={p} close={close} onDeleteDrive={handleDeleteDrive} />, { kind: 'viewer' }))}
                  >
                    {p.m ? <CustomThumb ex={{ custom: true, media: p.m }} /> : <DrivePhotoImage p={p} />}
                    <span className="pp-tile-date">{fmtDate(p.d, true)} · {t(CAT_LABEL[p.category] || 'Front')}</span>
                    {comparing && <span className={`pp-check ${sel ? 'on' : ''}`}>{sel ? idx + 1 : ''}</span>}
                  </button>
                )
              })}
            </div>
          </section>
        ))
      )}
    </>
  )
}
