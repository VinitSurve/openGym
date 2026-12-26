// Client API & ephemeral in-memory media hooks for Private Progress Photos (Google Drive + D1).
// Strict privacy: never persists captured blobs or previews to IndexedDB, localStorage, filesystem, or Cache Storage.
import { useEffect, useState } from 'react';
import { useMediaUrl } from '../components/CustomMedia.jsx';
import { webAuthHeaders, clearWebSessionToken } from './web-session.js';
import { configuredApiBase } from './app-base.js';

const apiUrl = path => configuredApiBase() + path;
const fetchCreds = () => (configuredApiBase() ? 'include' : 'same-origin');
const authHdrs = () => (typeof webAuthHeaders === 'function' ? webAuthHeaders() : {});

export const PROGRESS_CATEGORIES = [
  { id: 'front', label: 'Front' },
  { id: 'side', label: 'Side' },
  { id: 'back', label: 'Back' },
];

export class ProgressPhotoError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function newIdempotencyKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'ppk_' + crypto.randomUUID().replace(/-/g, '');
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return 'ppk_' + [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function apiJson(url, opts = {}) {
  const hdrs = { ...authHdrs(), ...(opts.headers || {}) };
  const res = await fetch(apiUrl(url), {
    credentials: fetchCreds(),
    cache: 'no-store',
    ...opts,
    ...(Object.keys(hdrs).length ? { headers: hdrs } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && hdrs.Authorization && data?.error === 'not signed in') {
      clearWebSessionToken?.();
    }
    throw new ProgressPhotoError(
      res.status,
      data.code || 'request-failed',
      data.error || `Request failed (${res.status})`,
      data,
    );
  }
  return data;
}

export function fetchDriveStatus() {
  return apiJson('/api/progress-photos/drive/status');
}

export function requestDriveConnect(redirectTo) {
  const target = redirectTo || (configuredApiBase() && typeof window !== 'undefined'
    ? `${window.location.origin}/#/progress-photos`
    : '/#/progress-photos');
  return apiJson('/api/progress-photos/drive/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ redirectTo: target }),
  });
}

export function disconnectDrive() {
  return apiJson('/api/progress-photos/drive/disconnect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
}

export function listProgressPhotos({ category = '', from = '', to = '' } = {}) {
  const q = new URLSearchParams();
  if (category && category !== 'all') q.set('category', category);
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  const qs = q.toString();
  return apiJson('/api/progress-photos' + (qs ? `?${qs}` : ''));
}

export function deleteProgressPhoto(id) {
  return apiJson(`/api/progress-photos/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function reconcileProgressPhotos() {
  return apiJson('/api/progress-photos/reconcile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
}

/**
 * Upload an in-memory photo Blob directly to `/api/progress-photos` (Drive + D1) with byte progress.
 * Never writes the photo to localStorage, IndexedDB, Cache Storage, or disk.
 */
export function uploadProgressPhoto({
  blob,
  category,
  captureDate,
  capturedAt = Date.now(),
  width = null,
  height = null,
  note = '',
  idempotencyKey = newIdempotencyKey(),
  onProgress = null,
}) {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return Promise.reject(
      new ProgressPhotoError(0, 'offline', 'Offline: an internet connection is required to upload private progress photos to Google Drive.'),
    );
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', apiUrl('/api/progress-photos'), true);
    xhr.withCredentials = true;
    const ah = authHdrs();
    for (const [k, v] of Object.entries(ah)) xhr.setRequestHeader(k, v);
    xhr.setRequestHeader('Content-Type', blob.type || 'image/jpeg');
    xhr.setRequestHeader('X-Capture-Category', String(category || 'front'));
    xhr.setRequestHeader('X-Capture-Date', String(captureDate));
    xhr.setRequestHeader('X-Captured-At', String(capturedAt));
    xhr.setRequestHeader('X-Idempotency-Key', String(idempotencyKey));
    if (width) xhr.setRequestHeader('X-Photo-Width', String(width));
    if (height) xhr.setRequestHeader('X-Photo-Height', String(height));
    if (note) xhr.setRequestHeader('X-Photo-Note', encodeURIComponent(String(note).slice(0, 200)));

    xhr.upload.onprogress = e => {
      if (typeof onProgress === 'function' && e.lengthComputable && e.total > 0) {
        onProgress(Math.min(99, Math.round((e.loaded / e.total) * 100)));
      }
    };
    xhr.onload = () => {
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (typeof onProgress === 'function') onProgress(100);
        resolve(data);
        return;
      }
      reject(
        new ProgressPhotoError(
          xhr.status,
          data.code || 'upload-failed',
          data.error || `Upload failed (${xhr.status})`,
          data,
        ),
      );
    };
    xhr.onerror = () => {
      reject(new ProgressPhotoError(0, 'network-error', 'Network error while uploading to Google Drive. Your photo remains in temporary memory for retry.'));
    };
    xhr.onabort = () => {
      reject(new ProgressPhotoError(0, 'aborted', 'Upload cancelled.'));
    };
    xhr.send(blob);
  });
}

/**
 * Ephemeral in-memory image loader for ProgressPhoto entries (Drive proxy OR legacy MediaRef).
 * Always uses `cache: 'no-store'` and immediately revokes temporary ObjectURLs on cleanup.
 */
export function useProgressPhotoSrc(photo) {
  const isDrive = Boolean(photo && !photo.m && photo.id);
  const legacy = useMediaUrl(!isDrive ? photo?.m || null : null);
  const [state, setState] = useState({ url: null, status: isDrive ? 'loading' : 'idle' });

  useEffect(() => {
    if (!isDrive || !photo?.id) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      setState({ url: null, status: 'offline' });
      return;
    }
    const ac = new AbortController();
    let objUrl = null;
    setState({ url: null, status: 'loading' });

    const ah = authHdrs();
    fetch(apiUrl(`/api/progress-photos/${encodeURIComponent(photo.id)}/content`), {
      credentials: fetchCreds(),
      cache: 'no-store',
      ...(Object.keys(ah).length ? { headers: ah } : {}),
      signal: ac.signal,
    })
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (ac.signal.aborted) return;
        objUrl = URL.createObjectURL(blob);
        setState({ url: objUrl, status: 'ready' });
      })
      .catch(err => {
        if (ac.signal.aborted) return;
        setState({ url: null, status: navigator?.onLine === false ? 'offline' : 'error', error: err?.message });
      });

    return () => {
      ac.abort();
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [isDrive, photo?.id]);

  return isDrive ? state : legacy;
}
