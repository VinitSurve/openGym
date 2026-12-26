// Application media storage provider: Supabase Storage REST API + strict progress-photo exclusion.
import { isLocalDevEnv } from './config.js';

const FORBIDDEN_PROGRESS_RE = /(?:^|[/:_])progress(?:[-_]?photos?)?(?:$|[/:_])|^drive:/i;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export class StorageError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Map internal media key (`media:<uid>:<hash>` or `shared:<hash>`) to bucket object path while blocking progress photos. */
export function objectPathForKey(key) {
  const raw = String(key || '').trim();
  if (!raw || FORBIDDEN_PROGRESS_RE.test(raw)) {
    throw new StorageError(403, 'forbidden-storage-scope', 'personal progress photos must use Google Drive, never Supabase');
  }
  const parts = raw.split(':').filter(Boolean);
  if (!parts.length || parts.some(p => p === '.' || p === '..' || !SAFE_SEGMENT_RE.test(p))) {
    throw new StorageError(400, 'invalid-storage-key', 'invalid media object key');
  }
  return parts.join('/');
}

function encodeObjectPath(objPath) {
  return objPath.split('/').map(encodeURIComponent).join('/');
}

function toUint8Array(value) {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return new TextEncoder().encode(String(value ?? ''));
}

async function isSupabaseNotFound(res) {
  if (res.status === 404) return true;
  if (res.status === 400) {
    const body = await res.text().catch(() => '');
    return /not[_\s-]?found|"statusCode"\s*:\s*"404"/i.test(body);
  }
  return false;
}

function wrapKvWithScopeGuard(kv) {
  return {
    provider: 'memory',
    async get(key, type = 'arrayBuffer') {
      objectPathForKey(key);
      return kv.get(key, type);
    },
    async getWithMetadata(key, type = 'stream') {
      objectPathForKey(key);
      return kv.getWithMetadata(key, type);
    },
    async put(key, value, opts = {}) {
      objectPathForKey(key);
      return kv.put(key, value, opts);
    },
    async delete(key) {
      objectPathForKey(key);
      return kv.delete(key);
    },
  };
}

const localMemoryBuckets = new Map();

function createLocalMemoryStorage(bucket) {
  let store = localMemoryBuckets.get(bucket);
  if (!store) {
    store = new Map();
    localMemoryBuckets.set(bucket, store);
  }
  return {
    provider: 'memory',
    async get(key, type = 'arrayBuffer') {
      const objPath = objectPathForKey(key);
      const rec = store.get(objPath);
      if (!rec) return null;
      if (type === 'arrayBuffer') return rec.bytes.slice().buffer;
      return new TextDecoder().decode(rec.bytes);
    },
    async getWithMetadata(key, type = 'stream') {
      const objPath = objectPathForKey(key);
      const rec = store.get(objPath);
      if (!rec) return { value: null, metadata: null };
      if (type === 'stream') {
        const value = new ReadableStream({
          start(c) {
            c.enqueue(rec.bytes.slice());
            c.close();
          },
        });
        return { value, metadata: rec.metadata };
      }
      return { value: await this.get(key, type), metadata: rec.metadata };
    },
    async put(key, value, opts = {}) {
      const objPath = objectPathForKey(key);
      store.set(objPath, { bytes: new Uint8Array(toUint8Array(value)), metadata: opts?.metadata || null });
    },
    async delete(key) {
      const objPath = objectPathForKey(key);
      store.delete(objPath);
    },
  };
}

/**
 * Create the application-media storage adapter backed by Supabase Storage (`env.SUPABASE_URL` + `env.SUPABASE_SERVICE_ROLE_KEY`).
 * Personal progress photos are explicitly excluded and rejected here.
 */
export function createAppStorage(env, { requestUrl = '', fetchImpl = fetch } = {}) {
  const baseUrl = String(env?.SUPABASE_URL || '').trim().replace(/\/+$/, '');
  const serviceKey = String(env?.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const bucket = String(env?.SUPABASE_BUCKET || 'opengym-media').trim() || 'opengym-media';

  if (baseUrl && serviceKey) {
    const authHeaders = extra => ({
      Authorization: `Bearer ${serviceKey}`,
      apikey: serviceKey,
      ...extra,
    });
    const objectUrl = objPath => `${baseUrl}/storage/v1/object/${encodeURIComponent(bucket)}/${encodeObjectPath(objPath)}`;

    return {
      provider: 'supabase',
      bucket,
      async get(key, type = 'arrayBuffer') {
        const objPath = objectPathForKey(key);
        const res = await fetchImpl(objectUrl(objPath), {
          method: 'GET',
          headers: authHeaders(),
        });
        if (await isSupabaseNotFound(res)) return null;
        if (!res.ok) throw new StorageError(502, 'storage-upstream', `Supabase storage read failed (${res.status})`);
        if (type === 'arrayBuffer') return res.arrayBuffer();
        return res.text();
      },
      async getWithMetadata(key, type = 'stream') {
        const objPath = objectPathForKey(key);
        const res = await fetchImpl(objectUrl(objPath), {
          method: 'HEAD',
          headers: authHeaders(),
        });
        if (res.status === 404 || res.status === 400) return { value: null, metadata: null };
        if (!res.ok) throw new StorageError(502, 'storage-upstream', `Supabase storage head failed (${res.status})`);
        const metadata = {
          mime: res.headers.get('content-type') || null,
          size: Number(res.headers.get('content-length') || 0) || null,
        };
        if (type === 'stream') {
          const stream = new ReadableStream({ start(c) { c.close(); } });
          return { value: stream, metadata };
        }
        return { value: true, metadata };
      },
      async put(key, value, opts = {}) {
        const objPath = objectPathForKey(key);
        const bytes = toUint8Array(value);
        const mime = opts?.metadata?.mime || 'application/octet-stream';
        const res = await fetchImpl(objectUrl(objPath), {
          method: 'POST',
          headers: authHeaders({
            'Content-Type': mime,
            'x-upsert': 'true',
          }),
          body: bytes,
        });
        if (!res.ok) {
          throw new StorageError(502, 'storage-upload-failed', `Supabase storage write failed (${res.status})`);
        }
      },
      async delete(key) {
        const objPath = objectPathForKey(key);
        const res = await fetchImpl(objectUrl(objPath), {
          method: 'DELETE',
          headers: authHeaders(),
        });
        if (await isSupabaseNotFound(res)) return;
        if (!res.ok) {
          throw new StorageError(502, 'storage-delete-failed', `Supabase storage delete failed (${res.status})`);
        }
      },
    };
  }

  if (env?.MEDIA_KV) return wrapKvWithScopeGuard(env.MEDIA_KV);

  if (isLocalDevEnv(env, requestUrl)) {
    return createLocalMemoryStorage(bucket);
  }

  const unconfigured = () => {
    throw new StorageError(503, 'storage-not-configured', 'Application media storage is not configured');
  };
  return {
    provider: 'unconfigured',
    get: async key => { objectPathForKey(key); unconfigured(); },
    getWithMetadata: async key => { objectPathForKey(key); unconfigured(); },
    put: async key => { objectPathForKey(key); unconfigured(); },
    delete: async key => { objectPathForKey(key); unconfigured(); },
  };
}
