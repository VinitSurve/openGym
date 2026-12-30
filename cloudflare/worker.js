// openGym Cloudflare Worker — full API + Static Assets + Cron Scheduler.
import { originHint } from '../api/verify-error.js';
import { currentConsent } from '../api/consent.js';
import { buildConfig, getServerSecret, ConfigError } from './src/config.js';
import {
  HttpError, json, withCors, handleOptions, csrfOk,
} from './src/http.js';
import { sweepRateLimits } from './src/rate-limit.js';
import { pruneAudit } from './src/audit.js';
import { sessionOf, bearerAuthenticates } from './src/session.js';
import { authRoutes, throttleCheck } from './src/auth.js';
import { oidcRoutes } from './src/oidc.js';
import { dataRoutes } from './src/data.js';
import { tokenRoutes, wellKnownPath } from './src/tokens.js';
import { mediaRoutes, mediaConfig, MediaError, noteMediaState, sweepAllMedia } from './src/media.js';
import { createAppStorage, StorageError } from './src/storage.js';
import { driveRoutes, driveConfig, DriveError } from './src/drive.js';
import { pushRoutes, processDuePushTimersAndReminders } from './src/push.js';
import { adminRoutes } from './src/admin.js';
import { watchRoutes } from './src/watch.js';
import { integrationRoutes, enqueueIntegrationEvents, processIntegrationOutbox, getProviders } from './src/integrations.js';
import { libraryRoutes, publicLibraryConfig } from './src/library.js';
import { trainerRoutes } from './src/trainers.js';
import { coachRoutes, publicCoachConfig } from './src/coach.js';

const OIDC_ONLY_SIGNUPS = new Set([
  'POST /api/register/options',
  'POST /api/register/verify',
  'POST /api/register/password',
]);

async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const sent = request.url.split('?')[0];
  // Reject malformed paths with backslashes/dot-segments if passed raw.
  try {
    const rawPath = new URL(request.url).pathname;
    if (sent.includes('\\') || rawPath !== url.pathname) {
      return json(400, { error: 'bad request' });
    }
  } catch {
    return json(400, { error: 'bad request' });
  }

  const db = env.DB;
  const kv = createAppStorage(env, { requestUrl: request.url });
  const cfg = buildConfig(env, request.url);
  let secret;
  try {
    secret = await getServerSecret(env, db, request.url);
  } catch (e) {
    if (e instanceof ConfigError) {
      console.error('worker config error:', e.code);
      return json(e.status || 503, { ok: false, error: 'server misconfigured', code: e.code });
    }
    throw e;
  }

  const onAfterWrite = async (uid, cur, next, extra = {}) => {
    if (cfg.mediaLimits.enabled) {
      try { await noteMediaState(db, uid, next); } catch (e) { console.error('media noteState', e?.message || e); }
    }
    try { await enqueueIntegrationEvents(db, env, cfg, uid, cur, next, extra); } catch (e) { console.error('integrations onStateWrite', e?.message || e); }
  };

  let key = request.method + ' ' + (cfg.mcpOn ? wellKnownPath(url.pathname, cfg) : url.pathname);
  const params = {};

  const mm = /^\/api\/media\/([0-9a-f]{64})$/.exec(url.pathname);
  if (mm) { key = request.method + ' /api/media/{hash}'; params.mediaHash = mm[1]; }
  const lm = /^\/api\/shared\/media\/([0-9a-f]{64})$/.exec(url.pathname);
  if (lm) { key = request.method + ' /api/shared/media/{hash}'; params.mediaHash = lm[1]; }
  const li = /^\/api\/(admin\/)?shared\/(s_[a-z2-7]{16})(\/import|\/report)?$/.exec(url.pathname);
  if (li && !(li[1] && li[3])) {
    key = `${request.method} /api/${li[1] || ''}shared/{id}${li[3] || ''}`;
    params.itemId = li[2];
  }
  const lc = /^\/api\/calendar\/(ogt_[A-Za-z0-9_-]{43})\.ics$/.exec(url.pathname);
  if (lc) { key = request.method + ' /api/calendar/{token}.ics'; params.calToken = lc[1]; }
  const lu = /^\/api\/admin\/users\/([A-Za-z0-9_-]{1,64})\/sharing$/.exec(url.pathname);
  if (lu) { key = request.method + ' /api/admin/users/{uid}/sharing'; params.targetUid = lu[1]; }
  const ppc = /^\/api\/progress-photos\/(pp_[A-Za-z0-9_-]{8,64})\/content$/.exec(url.pathname);
  if (ppc) { key = request.method + ' /api/progress-photos/{id}/content'; params.photoId = ppc[1]; }
  const pp = /^\/api\/progress-photos\/(pp_[A-Za-z0-9_-]{8,64})$/.exec(url.pathname);
  if (pp) { key = request.method + ' /api/progress-photos/{id}'; params.photoId = pp[1]; }

  const routes = {
    'GET /api/health': async () => {
      try {
        const r = await db.prepare('SELECT COUNT(*) AS c FROM users').first();
        return json(200, { ok: true, users: Number(r?.c || 0), writable: true });
      } catch (e) {
        console.error('health db error:', e?.message || e);
        return json(503, { ok: false, writable: false });
      }
    },

    'GET /api/config': async req => {
      const s = await sessionOf(req, db, secret, cfg);
      const user = s?.user || null;
      const providers = getProviders(env, cfg);
      const intgPublic = Object.keys(providers).length ? { providers: Object.keys(providers) } : null;
      let coachPub = null;
      if (user) coachPub = await publicCoachConfig(db, cfg);

      let trainerInfo = null;
      if (cfg.trainers && user) {
        const free = await db.prepare('SELECT 1 FROM free_trainers WHERE user_id = ? AND until IS NULL LIMIT 1').bind(user.id).first();
        const { results: staff } = await db.prepare('SELECT gym_id, role FROM gym_staff WHERE user_id = ? AND until IS NULL').bind(user.id).all();
        const activeGyms = new Set(((await db.prepare('SELECT id FROM gyms WHERE disabled = 0').all()).results || []).map(g => g.id));
        trainerInfo = {
          on: true,
          leadAccess: cfg.trainersLeadAccess,
          roles: {
            trainer: !!free || (staff || []).some(x => x.role === 'trainer' && activeGyms.has(x.gym_id)),
            lead: (staff || []).some(x => x.role === 'lead' && activeGyms.has(x.gym_id)),
          },
        };
      }

      return json(200, {
        invite_only: cfg.inviteOnly,
        allow_guest: cfg.allowGuest,
        signed_in: !!user,
        ...(cfg.passwordLogin ? { password_login: true } : {}),
        ...(user ? { gzip_body: true } : {}),
        ...(cfg.apiTokens && user ? { api_tokens: true, ...(cfg.mcpOn ? { mcp: true } : {}) } : {}),
        ...(cfg.oidc.enabled ? { oidc: { label: cfg.oidc.label, ...(cfg.oidc.only ? { only: true } : {}) } } : {}),
        ...(cfg.defaultLang ? { default_lang: cfg.defaultLang } : {}),
        ...(cfg.mediaLimits.enabled ? { media: mediaConfig(cfg.mediaLimits) } : {}),
        ...(user ? {
          progress_photos: {
            enabled: true,
            provider: 'google-drive',
            drive_configured: driveConfig(env, cfg).configured,
          },
        } : {}),
        ...(user ? { coach: coachPub } : {}),
        ...(cfg.library.on && user ? { shared: publicLibraryConfig(cfg.library, currentConsent('library')) } : {}),
        ...(user && intgPublic ? { integrations: intgPublic } : {}),
        ...(trainerInfo ? { trainers: trainerInfo } : {}),
      });
    },

    ...authRoutes({ db, kv, secret, cfg, env, fetchImpl: env?.__driveFetch || fetch }),
    ...oidcRoutes({ db, secret, cfg }),
    ...dataRoutes({ db, secret, cfg, onAfterWrite }),
    ...tokenRoutes({ db, secret, cfg, onAfterWrite }),
    ...mediaRoutes({ db, kv, secret, cfg }),
    ...driveRoutes({ db, env, secret, cfg, fetchImpl: env?.__driveFetch || fetch }),
    ...pushRoutes({ db, env, secret, cfg }),
    ...adminRoutes({ db, kv, secret, cfg, env, fetchImpl: env?.__driveFetch || fetch }),
    ...watchRoutes({ db, secret, cfg }),
    ...integrationRoutes({ db, env, secret, cfg }),
    ...libraryRoutes({ db, kv, secret, cfg }),
    ...trainerRoutes({ db, kv, env, secret, cfg, onAfterWrite }),
    ...coachRoutes({ db, env, secret, cfg, ctx }),
  };

  const handler = routes[key];
  if (!handler) {
    // Allow static .well-known files (e.g., apple-app-site-association, assetlinks.json)
    // when not overridden by an MCP OAuth metadata route.
    if (url.pathname.startsWith('/.well-known/') && (request.method === 'GET' || request.method === 'HEAD') && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return json(404, { error: 'not found' });
  }

  if (OIDC_ONLY_SIGNUPS.has(key) && cfg.oidc.enabled && cfg.oidc.only) {
    return json(403, { error: `sign in with ${cfg.oidc.label} instead`, code: 'oidc-only' });
  }

  const bearerValid = await bearerAuthenticates(request, db, secret, cfg);
  if (!csrfOk(request, key, cfg, bearerValid)) {
    const auth = request.headers.get('authorization') || '';
    if (auth.startsWith('Bearer ') && !bearerValid) {
      return json(401, { error: 'not signed in' });
    }
    console.warn(originHint(key, request.headers.get('origin'), cfg.origin, request.headers.get('sec-fetch-site')));
    return json(403, { error: 'cross-origin request refused', code: 'origin-mismatch', expected: cfg.origin });
  }

  const throttled = await throttleCheck(db, request, key);
  if (throttled) return throttled;

  try {
    return await handler(request, params);
  } catch (e) {
    if (e instanceof HttpError) return json(e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) });
    if (e instanceof MediaError || e instanceof StorageError || e instanceof DriveError) {
      return json(e.status, { error: e.message, code: e.code, ...(e.extra || {}) }, e.headers || {});
    }
    console.error(key, e?.stack || e);
    return json(500, { error: 'server error' });
  }
}

async function cleanupExpiredRows(db, now = Date.now()) {
  await db.batch([
    db.prepare('DELETE FROM auth_challenges WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM pairings WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM device_links WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM watch_codes WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM oauth_requests WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM oauth_codes WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM oidc_flows WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM oidc_handoffs WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM oidc_tickets WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM integration_nonces WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM drive_oauth_states WHERE expires_at < ?').bind(now),
    db.prepare('DELETE FROM presence WHERE updated_at < ?').bind(now - 120000),
  ]);
}

async function fetchStaticAsset(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  if ((request.method === 'GET' || request.method === 'HEAD') && (path === '/site' || path === '/site/')) {
    return Response.redirect(url.origin + '/site.html' + url.search, 302);
  }
  let res = null;
  if ((request.method === 'GET' || request.method === 'HEAD') && path !== '/') {
    const lastSeg = path.split('/').pop() || '';
    if (!lastSeg.includes('.')) {
      const idxUrl = new URL(path.replace(/\/+$/, '') + '/index.html', url.origin);
      const hit = await env.ASSETS.fetch(new Request(idxUrl.toString(), request));
      if (hit.status !== 404) res = hit;
    }
  }
  if (!res) res = await env.ASSETS.fetch(request);
  if (path === '/demo' || path.startsWith('/demo/')) {
    const h = new Headers(res.headers);
    h.set('X-Frame-Options', 'SAMEORIGIN');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }
  return res;
}

export default {
  async fetch(request, env, ctx) {
    const cfg = buildConfig(env, request.url);
    if (request.method === 'OPTIONS') return handleOptions(request, cfg);
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/.well-known/')) {
      const res = await handleApi(request, env, ctx);
      return withCors(request, res, cfg);
    }
    return fetchStaticAsset(request, env);
  },

  async scheduled(event, env, ctx) {
    const db = env.DB;
    const cfg = buildConfig(env, env.ORIGIN || 'https://opengym.workers.dev');
    let secret;
    try {
      secret = await getServerSecret(env, db, cfg.origin);
    } catch (e) {
      if (e instanceof ConfigError) {
        console.error('cron aborted due to config error:', e.code);
        return;
      }
      throw e;
    }

    ctx.waitUntil((async () => {
      await processDuePushTimersAndReminders(db, env, cfg).catch(e => console.error('cron push:', e));
      await processIntegrationOutbox(db, env, cfg, secret).catch(e => console.error('cron outbox:', e));
      if (new Date(event.scheduledTime || Date.now()).getUTCMinutes() === 0) {
        const storage = createAppStorage(env, { requestUrl: cfg.origin });
        await sweepAllMedia(db, storage, cfg).catch(e => console.error('cron media sweep:', e));
        await pruneAudit(db, cfg).catch(e => console.error('cron audit prune:', e));
        await sweepRateLimits(db).catch(e => console.error('cron rate prune:', e));
        await cleanupExpiredRows(db).catch(e => console.error('cron cleanup:', e));
      }
    })());
  },
};
