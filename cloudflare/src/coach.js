// AI Coach routes and HTTPS job execution for Cloudflare Workers + D1.
import * as payloadLib from '../../api/coach/core/payload.js';
import { runPipeline } from '../../api/coach/core/pipeline.js';
import { userMessageFor } from '../../api/coach/core/failure.js';
import { waitingProposal } from '../../api/coach/core/pending.js';
import { HTTP_PROVIDERS, baseUrlFor, validateBaseUrl, validateHeaders } from '../../api/coach/core/providers.js';
import { MAX_OUTPUT_TOKENS } from '../../api/coach/core/adapters/http.js';
import anthropicAdapter from '../../api/coach/core/adapters/anthropic.js';
import openaiAdapter from '../../api/coach/core/adapters/openai.js';
import geminiAdapter from '../../api/coach/core/adapters/gemini.js';
import openrouterAdapter from '../../api/coach/core/adapters/openrouter.js';
import compatibleAdapter from '../../api/coach/core/adapters/compatible.js';
import minimaxAdapter from '../../api/coach/core/adapters/minimax.js';
import { libraryHas, libraryName } from '../../api/coach/core/library.js';
import {
  deriveSealKey, sealText, openSealedText, randomBase64Url, sha256Hex,
} from './crypto.js';
import { json, readBody } from './http.js';
import { sessionOf, requireAdmin } from './session.js';
import { readState } from './data.js';
import { sendPush } from './push.js';

const MAX_MESSAGE_LEN_FLOOR = 200;
const MAX_MESSAGE_LEN_CEILING = 4000;
const MAX_OUTPUT_TOKENS_FLOOR = 1024;
const MAX_OUTPUT_TOKENS_CEILING = 65536;
const PENDING_DAYS = 14;
const HISTORY_MAX = 20;
const MIN_COHORT_PEOPLE = 3;
const MAX_COHORT_EXERCISES = 12;

const ADAPTERS = {
  anthropic: anthropicAdapter,
  openai: openaiAdapter,
  gemini: geminiAdapter,
  openrouter: openrouterAdapter,
  compatible: compatibleAdapter,
  minimax: minimaxAdapter,
};

const PROVIDERS = {
  fixture: { label: 'Fixture (testing)', runtime: 'Fixture', apiKeyEnv: null, oauthEnv: null },
  ...HTTP_PROVIDERS,
};

const DEFAULTS = {
  enabled: false,
  provider: 'fixture',
  authMode: 'instance',
  auth: {},
  models: {},
  providerOptions: {},
  boundUid: {},
  caps: { perProfileDaily: 10, instanceDaily: 0 },
  daily: null,
  community: false,
  web: false,
  maxMessageLen: 1000,
  maxOutputTokens: MAX_OUTPUT_TOKENS,
  log: [],
};

const todayISO = () => new Date().toISOString().slice(0, 10);

function fixtureAdapter() {
  return {
    spawns: false,
    check: async () => ({ ok: true, version: 'fixture-1.0' }),
    invoke: async ({ prompt }) => {
      const m = /"kind":\s*"([^"]+)"/.exec(prompt);
      const kind = m ? m[1] : 'ask';
      if (kind === 'ask') {
        return { code: 0, text: JSON.stringify({ coach_contract: payloadLib.CONTRACT, answer: 'Keep your form crisp and stay consistent with your planned sessions.' }) };
      }
      if (kind === 'review') {
        return { code: 0, text: JSON.stringify({ coach_contract: payloadLib.CONTRACT, nochange: true, reading: 'Training is progressing steadily; keep the current plan.' }) };
      }
      if (kind === 'debrief') {
        return { code: 0, text: JSON.stringify({ coach_contract: payloadLib.CONTRACT, summary: 'Solid session completed.', highlights: ['Consistent effort across sets'] }) };
      }
      return { code: 1, stderr: 'fixture unsupported kind' };
    },
  };
}

function adapterFor(providerId) {
  if (providerId === 'fixture') return fixtureAdapter();
  return ADAPTERS[providerId] || null;
}

export async function loadCoachConfig(db, envCfg) {
  const row = await db.prepare('SELECT config_json FROM coach_config WHERE id = 1').first();
  const stored = row ? JSON.parse(row.config_json) : {};
  const merged = {
    ...DEFAULTS,
    ...stored,
    caps: { ...DEFAULTS.caps, ...(stored.caps || {}) },
    auth: { ...(stored.auth || {}) },
    models: { ...(stored.models || {}) },
    providerOptions: { ...(stored.providerOptions || {}) },
    boundUid: { ...(stored.boundUid || {}) },
    log: Array.isArray(stored.log) ? stored.log : [],
  };
  if (envCfg.coachDisabled) merged.enabled = false;
  return merged;
}

async function saveCoachConfig(db, next) {
  await db.prepare(
    'INSERT INTO coach_config (id, config_json, updated_at) VALUES (1, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET config_json = excluded.config_json, updated_at = excluded.updated_at'
  ).bind(JSON.stringify(next), Date.now()).run();
}

export async function publicCoachConfig(db, envCfg) {
  if (envCfg.coachDisabled) return null;
  const c = await loadCoachConfig(db, envCfg);
  if (!c.enabled) return null;
  const meta = PROVIDERS[c.provider];
  if (!meta) return null;
  if ((meta.apiKeyEnv || meta.oauthEnv) && !meta.keyOptional && !c.auth?.[c.provider]?.data) return null;
  return {
    on: true,
    provider: c.provider,
    providerLabel: meta.label,
    model: c.models?.[c.provider] || meta.defaultModel || null,
    community: !!c.community,
    web: !!c.web && !!meta.web,
    ...(c.routinesUrl ? { routinesUrl: c.routinesUrl } : {}),
  };
}

async function decryptAuth(secret, rec) {
  if (!rec?.data) return null;
  const key = await deriveSealKey(secret);
  const plain = await openSealedText(key, rec.data, 'coach-auth');
  if (!plain) return null;
  try { return JSON.parse(plain); } catch { return null; }
}

async function encryptAuth(secret, obj) {
  const key = await deriveSealKey(secret);
  return sealText(key, JSON.stringify(obj), 'coach-auth');
}

function envForCredential(c, credObj) {
  const meta = PROVIDERS[c.provider];
  if (!meta || !credObj?.token) return {};
  if (meta.apiKeyEnv) return { [meta.apiKeyEnv]: credObj.token };
  if (meta.oauthEnv) return { [meta.oauthEnv]: credObj.token };
  return {};
}

async function readUserCoach(db, uid) {
  const [jobsRes, pendingRow, cohortRow] = await Promise.all([
    db.prepare('SELECT * FROM coach_jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT ?').bind(uid, HISTORY_MAX).all(),
    db.prepare('SELECT pending_json FROM coach_pending WHERE user_id = ?').bind(uid).first(),
    db.prepare('SELECT sharing FROM coach_cohort WHERE user_id = ?').bind(uid).first(),
  ]);
  const jobs = (jobsRes.results || []).map(r => ({
    id: r.id,
    kind: r.kind,
    status: r.status,
    result: r.result_json ? JSON.parse(r.result_json) : null,
    error: r.error_json ? JSON.parse(r.error_json) : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
  const current = jobs.find(j => j.status === 'queued' || j.status === 'running') || null;
  const history = jobs.filter(j => j.status === 'done' || j.status === 'failed').map(j => ({
    id: j.id,
    kind: j.kind,
    trigger: 'manual',
    outcome: j.status === 'done' ? (j.result?.nochange ? 'nochange' : 'ready') : 'failed',
    errorClass: j.error?.errorClass || null,
    at: j.updatedAt,
    ...(j.error?.message ? { message: j.error.message } : {}),
    ...(j.result?.reading ? { reading: j.result.reading } : {}),
  }));
  let pending = pendingRow ? JSON.parse(pendingRow.pending_json) : null;
  if (pending && pending.expiresAt && pending.expiresAt < Date.now()) {
    await db.prepare('DELETE FROM coach_pending WHERE user_id = ?').bind(uid).run();
    pending = null;
  }
  return { current, pending, history, sharing: !!cohortRow?.sharing };
}

export function coachRoutes({ db, env, secret, cfg, ctx }) {
  const USER_ERROR = {
    off: 'the Coach is not set up on this instance',
    busy: 'the Coach is already thinking about your training',
    cap: 'the Coach is taking a rest day, try again tomorrow',
    consent: 'the Coach needs your go-ahead first',
    unprivileged: 'the Coach is switched off on this instance for safety reasons',
  };
  const HTTP_FOR = { off: 503, busy: 409, cap: 429, consent: 403, unprivileged: 503 };

  async function guard(request) {
    const s = await sessionOf(request, db, secret, cfg);
    if (!s) return { error: json(401, { error: 'not signed in' }) };
    const pub = await publicCoachConfig(db, cfg);
    if (!pub) return { error: json(503, { error: USER_ERROR.off, code: 'off' }) };
    return { user: s.user, coachCfg: await loadCoachConfig(db, cfg) };
  }

  async function capState(uid, coachCfg) {
    const today = todayISO();
    const row = await db.prepare('SELECT count(*) AS c FROM coach_jobs WHERE user_id = ? AND created_at >= ?')
      .bind(uid, Date.parse(today + 'T00:00:00Z')).first();
    return { used: Number(row?.c || 0), limit: coachCfg.caps?.perProfileDaily || 0 };
  }

  async function enqueueJob(user, coachCfg, opts) {
    const S = await readState(db, user.id);
    if (!S?.coach?.consent?.agreedAt) {
      throw Object.assign(new Error(USER_ERROR.consent), { status: 403, code: 'consent' });
    }
    const uc = await readUserCoach(db, user.id);
    if (uc.current) {
      throw Object.assign(new Error(USER_ERROR.busy), { status: 409, code: 'busy' });
    }
    const cap = await capState(user.id, coachCfg);
    if (cap.limit > 0 && cap.used >= cap.limit) {
      throw Object.assign(new Error(USER_ERROR.cap), { status: 429, code: 'cap' });
    }
    const today = todayISO();
    const instCount = coachCfg.daily?.date === today ? coachCfg.daily.count : 0;
    if (coachCfg.caps?.instanceDaily > 0 && instCount >= coachCfg.caps.instanceDaily) {
      throw Object.assign(new Error(USER_ERROR.cap), { status: 429, code: 'cap' });
    }
    const adapter = adapterFor(coachCfg.provider);
    if (!adapter) throw Object.assign(new Error(USER_ERROR.off), { status: 503, code: 'off' });

    const jobId = 'cj_' + randomBase64Url(9);
    const now = Date.now();
    await db.prepare(
      'INSERT INTO coach_jobs (id, user_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(jobId, user.id, opts.kind, 'running', now, now).run();

    coachCfg.daily = { date: today, count: instCount + 1 };
    await saveCoachConfig(db, coachCfg);

    const runJob = async () => {
      try {
        const credObj = await decryptAuth(secret, coachCfg.auth?.[coachCfg.provider]);
        const jobEnv = envForCredential(coachCfg, credObj);
        const handle = await sha256Hex('coach-handle:' + user.id).then(h => h.slice(0, 16));
        const useWeb = opts.kind === 'ask' && !!coachCfg.web && !!PROVIDERS[coachCfg.provider]?.web && S.coach?.web === true;
        const payload = payloadLib.build(S, {
          handle,
          kind: opts.kind,
          intake: opts.intake || null,
          note: opts.note || null,
          refine: opts.refine || null,
          previous: opts.refine ? uc.pending?.bundle || null : null,
          workoutId: opts.workoutId || null,
          today: opts.today || null,
          focus: opts.focus || null,
          vitals: opts.vitals || null,
          routines: opts.routines || null,
          web: useWeb,
          lang: opts.lang || (S.langAuto === true ? payloadLib.langTag(cfg.defaultLang) : null),
          cohort: null,
        });
        const attempt = await runPipeline({
          adapter,
          cfg: coachCfg,
          kind: opts.kind,
          payload,
          model: coachCfg.models?.[coachCfg.provider] || PROVIDERS[coachCfg.provider]?.defaultModel || null,
          timeoutMs: 25000,
          invokeOpts: { env: jobEnv, fetch: (...a) => fetch(...a), maxTokens: coachCfg.maxOutputTokens || MAX_OUTPUT_TOKENS, ...(useWeb ? { web: true } : {}) },
        });
        const doneAt = Date.now();
        if (!attempt.ok) {
          const msg = userMessageFor(attempt.errorClass, attempt.detail);
          await db.prepare('UPDATE coach_jobs SET status = ?, error_json = ?, updated_at = ? WHERE id = ?')
            .bind('failed', JSON.stringify({ errorClass: attempt.errorClass, message: msg }), doneAt, jobId).run();
          return;
        }
        const effectiveKind = attempt.kind || opts.kind;
        if (attempt.nochange) {
          await db.prepare('UPDATE coach_jobs SET status = ?, result_json = ?, updated_at = ? WHERE id = ?')
            .bind('done', JSON.stringify({ nochange: true, reading: attempt.reading || '' }), doneAt, jobId).run();
          return;
        }
        if (effectiveKind === 'create' || effectiveKind === 'review') {
          const pending = {
            id: jobId,
            kind: effectiveKind,
            createdAt: doneAt,
            expiresAt: doneAt + PENDING_DAYS * 86400000,
            ...attempt.result,
          };
          await db.prepare('INSERT OR REPLACE INTO coach_pending (user_id, pending_json, updated_at) VALUES (?, ?, ?)')
            .bind(user.id, JSON.stringify(pending), doneAt).run();
          const n = (pending.changes || []).length;
          if (n) {
            await sendPush(db, env, cfg, user.id, {
              title: 'Your Coach has been reading',
              body: n === 1 ? '1 suggestion after this week' : `${n} suggestions after this week`,
              tag: 'coach-proposal',
              url: '#/coach',
            }).catch(() => {});
          }
        }
        await db.prepare('UPDATE coach_jobs SET status = ?, result_json = ?, updated_at = ? WHERE id = ?')
          .bind('done', JSON.stringify(attempt.result || {}), doneAt, jobId).run();
      } catch (e) {
        await db.prepare('UPDATE coach_jobs SET status = ?, error_json = ?, updated_at = ? WHERE id = ?')
          .bind('failed', JSON.stringify({ errorClass: 'internal', message: userMessageFor('internal') }), Date.now(), jobId).run();
      }
    };

    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(runJob());
    else await runJob();
    return { id: jobId };
  }

  return {
    'GET /api/coach/disclosure': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      const c = await loadCoachConfig(db, cfg);
      const base = baseUrlFor(c.provider, c);
      let host = null;
      try { host = base ? new URL(base).host : null; } catch { host = null; }
      return json(200, {
        provider: c.provider,
        providerLabel: PROVIDERS[c.provider]?.label || c.provider,
        host,
        categories: payloadLib.DATA_CATEGORIES,
        version: 1,
      });
    },

    'GET /api/coach/status': async request => {
      const g = await guard(request);
      if (g.error) return g.error;
      const uc = await readUserCoach(db, g.user.id);
      const cap = await capState(g.user.id, g.coachCfg);
      const last = uc.history[0] || null;
      return json(200, {
        job: uc.current ? { id: uc.current.id, kind: uc.current.kind, state: uc.current.status, startedAt: uc.current.createdAt } : null,
        pending: uc.pending,
        cap,
        last,
        maxMessageLen: g.coachCfg.maxMessageLen,
      });
    },

    'POST /api/coach/plan': async request => {
      const g = await guard(request);
      if (g.error) return g.error;
      const body = await readBody(request);
      try {
        const job = await enqueueJob(g.user, g.coachCfg, {
          kind: 'create',
          intake: body.intake || null,
          lang: body.lang,
          refine: body.refine ? String(body.refine).slice(0, MAX_MESSAGE_LEN_CEILING) : null,
        });
        return json(202, { job });
      } catch (e) {
        if (e.code) return json(e.status || 400, { error: e.message, code: e.code });
        throw e;
      }
    },

    'POST /api/coach/review': async request => {
      const g = await guard(request);
      if (g.error) return g.error;
      const body = await readBody(request);
      try {
        const job = await enqueueJob(g.user, g.coachCfg, {
          kind: 'review',
          lang: body.lang,
          note: body.note ? String(body.note).slice(0, MAX_MESSAGE_LEN_CEILING) : null,
          vitals: body.vitals && typeof body.vitals === 'object' && !Array.isArray(body.vitals) ? body.vitals : null,
        });
        return json(202, { job });
      } catch (e) {
        if (e.code) return json(e.status || 400, { error: e.message, code: e.code });
        throw e;
      }
    },

    'POST /api/coach/debrief': async request => {
      const g = await guard(request);
      if (g.error) return g.error;
      const body = await readBody(request);
      try {
        const job = await enqueueJob(g.user, g.coachCfg, {
          kind: 'debrief',
          lang: body.lang,
          workoutId: body.workoutId ? String(body.workoutId).slice(0, 40) : null,
        });
        return json(202, { job });
      } catch (e) {
        if (e.code) return json(e.status || 400, { error: e.message, code: e.code });
        throw e;
      }
    },

    'POST /api/coach/ask': async request => {
      const g = await guard(request);
      if (g.error) return g.error;
      const body = await readBody(request);
      const q = typeof body.text === 'string' ? body.text.trim() : '';
      if (!q) return json(400, { error: 'a question is required', code: 'invalid' });
      try {
        const job = await enqueueJob(g.user, g.coachCfg, {
          kind: 'ask',
          lang: body.lang,
          note: q.slice(0, MAX_MESSAGE_LEN_CEILING),
          today: body.today && typeof body.today === 'object' && !Array.isArray(body.today) ? body.today : null,
          vitals: body.vitals && typeof body.vitals === 'object' && !Array.isArray(body.vitals) ? body.vitals : null,
          routines: Array.isArray(body.routines) ? body.routines.slice(0, 8) : null,
        });
        return json(202, { job });
      } catch (e) {
        if (e.code) return json(e.status || 400, { error: e.message, code: e.code });
        throw e;
      }
    },

    'POST /api/coach/adapt': async request => {
      const g = await guard(request);
      if (g.error) return g.error;
      const body = await readBody(request);
      const today = body.today && typeof body.today === 'object' && !Array.isArray(body.today) ? body.today : null;
      const entry = Number.isInteger(body.entry) ? body.entry : -1;
      if (!today || !Array.isArray(today.entries) || entry < 0 || entry >= today.entries.length) {
        return json(400, { error: 'a running workout and one of its exercises are required', code: 'invalid' });
      }
      try {
        const job = await enqueueJob(g.user, g.coachCfg, {
          kind: 'adapt',
          lang: body.lang,
          note: typeof body.text === 'string' && body.text.trim() ? body.text.trim().slice(0, MAX_MESSAGE_LEN_CEILING) : null,
          today,
          focus: { entry, reason: typeof body.reason === 'string' ? body.reason.slice(0, 16) : 'other' },
          activeId: typeof body.activeId === 'string' ? body.activeId.slice(0, 64) : null,
        });
        return json(202, { job });
      } catch (e) {
        if (e.code) return json(e.status || 400, { error: e.message, code: e.code });
        throw e;
      }
    },

    'GET /api/coach/cohort': async request => {
      const g = await guard(request);
      if (g.error) return g.error;
      if (!g.coachCfg.community) return json(200, { ok: false, enabled: false });
      const row = await db.prepare('SELECT sharing FROM coach_cohort WHERE user_id = ?').bind(g.user.id).first();
      if (!row?.sharing) return json(200, { ok: false, enabled: true, sharing: false });
      const { results } = await db.prepare('SELECT user_id FROM coach_cohort WHERE sharing = 1').all();
      const people = (results || []).length;
      if (people < MIN_COHORT_PEOPLE) return json(200, { ok: false, enabled: true, sharing: true, people, minPeople: MIN_COHORT_PEOPLE });
      return json(200, { ok: true, enabled: true, sharing: true, people, exercises: [], sessionsPerWeek: null, rankPct: null });
    },

    'POST /api/coach/cohort/share': async request => {
      const g = await guard(request);
      if (g.error) return g.error;
      const body = await readBody(request);
      const sharing = !!body.share;
      await db.prepare('INSERT OR REPLACE INTO coach_cohort (user_id, sharing, updated_at) VALUES (?, ?, ?)').bind(g.user.id, sharing ? 1 : 0, Date.now()).run();
      return json(200, { ok: true, sharing });
    },

    'POST /api/coach/pending/resolve': async request => {
      const g = await guard(request);
      if (g.error) return g.error;
      const body = await readBody(request);
      const row = await db.prepare('SELECT pending_json FROM coach_pending WHERE user_id = ?').bind(g.user.id).first();
      if (!row) return json(200, { pending: null });
      const pending = JSON.parse(row.pending_json);
      if (body.dismissed || (body.id && body.id !== pending.id)) {
        if (body.dismissed) await db.prepare('DELETE FROM coach_pending WHERE user_id = ?').bind(g.user.id).run();
        return json(200, { pending: body.dismissed ? null : pending });
      }
      const next = waitingProposal(pending, { accepted: body.accepted || [], rejected: body.rejected || [] });
      if (!next) await db.prepare('DELETE FROM coach_pending WHERE user_id = ?').bind(g.user.id).run();
      else await db.prepare('UPDATE coach_pending SET pending_json = ?, updated_at = ? WHERE user_id = ?').bind(JSON.stringify(next), Date.now(), g.user.id).run();
      return json(200, { pending: next });
    },

    'POST /api/coach/forget': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      await db.batch([
        db.prepare('DELETE FROM coach_pending WHERE user_id = ?').bind(s.user.id),
        db.prepare('DELETE FROM coach_cohort WHERE user_id = ?').bind(s.user.id),
      ]);
      return json(200, { ok: true });
    },

    'GET /api/coach/account': async request => {
      const s = await sessionOf(request, db, secret, cfg);
      if (!s) return json(401, { error: 'not signed in' });
      return json(200, { mode: 'instance', owner: true });
    },

    'GET /api/admin/coach': async request => {
      const a = await requireAdmin(request, db, secret, cfg, null);
      if (a.error) return a.error;
      const c = await loadCoachConfig(db, cfg);
      const adapter = adapterFor(c.provider);
      const cred = await decryptAuth(secret, c.auth?.[c.provider]);
      const envMap = envForCredential(c, cred);
      const check = !adapter ? { ok: false, error: 'unknown provider' }
        : await adapter.check(c, envMap, (...args) => fetch(...args)).catch(e => ({ ok: false, error: e?.message || 'check failed' }));
      const today = todayISO();
      const meta = PROVIDERS[c.provider];
      const rec = c.auth?.[c.provider];
      const authState = (!meta?.oauthEnv && !meta?.apiKeyEnv) ? { state: 'not-required' }
        : (!rec || !rec.data) ? { state: meta.keyOptional ? 'optional' : 'none' }
        : !cred ? { state: 'unreadable' }
        : { state: 'connected', type: rec.type || null, account: rec.account || null, connectedAt: rec.connectedAt || null };

      return json(200, {
        disabledByEnv: cfg.coachDisabled,
        enabled: !!c.enabled,
        provider: c.provider,
        providers: Object.entries(PROVIDERS).map(([id, p]) => ({
          id, label: p.label, runtime: p.runtime, http: !!p.http, baseUrl: !!p.baseUrl,
          apiKey: !!p.apiKeyEnv, keyOptional: !!p.keyOptional, keyPlaceholder: p.keyPlaceholder || null,
          defaultModel: p.defaultModel || null, keyUrl: p.keyUrl || null, signIn: p.signIn || null,
          web: !!p.web, oauth: !!p.oauthEnv,
          connected: !!(c.auth?.[id] && c.auth[id].data),
        })),
        model: c.models?.[c.provider] || meta?.defaultModel || null,
        models: c.models,
        baseUrl: meta?.http ? baseUrlFor(c.provider, c) : null,
        headers: meta?.http ? (c.providerOptions?.[c.provider]?.headers || null) : null,
        knownModels: check.models || null,
        caps: c.caps,
        maxMessageLen: c.maxMessageLen,
        maxOutputTokens: c.maxOutputTokens,
        community: !!c.community,
        web: !!c.web,
        routinesUrl: c.routinesUrl || null,
        runtime: { ok: !!check.ok, version: check.version || null, error: check.error || null, needsKey: !!check.needsKey },
        authMode: c.authMode,
        boundUid: null,
        auth: authState,
        unprivileged: { ok: true, dropped: false, why: 'runs via Cloudflare Workers HTTPS fetch' },
        jobsToday: c.daily?.date === today ? c.daily.count : 0,
        lastSuccess: null,
        lastError: null,
        recent: (c.log || []).slice(-20).reverse(),
      });
    },

    'POST /api/admin/coach/config': async request => {
      const a = await requireAdmin(request, db, secret, cfg, null);
      if (a.error) return a.error;
      const body = await readBody(request);
      const cur = await loadCoachConfig(db, cfg);
      if (body.enabled !== undefined) cur.enabled = !!body.enabled;
      if (body.provider !== undefined) {
        if (!PROVIDERS[body.provider]) return json(400, { error: 'unknown provider' });
        cur.provider = body.provider;
      }
      const target = cur.provider;
      if (body.model !== undefined) {
        if (body.model) cur.models[target] = String(body.model).slice(0, 80);
        else delete cur.models[target];
      }
      if (body.baseUrl !== undefined) {
        if (!PROVIDERS[target].baseUrl) return json(400, { error: `${target} has a fixed endpoint` });
        const v = validateBaseUrl(body.baseUrl);
        if (!v.ok) return json(400, { error: v.error });
        if (!v.value && !PROVIDERS[target].defaultBase) return json(400, { error: `${target} has no default endpoint, enter one` });
        cur.providerOptions[target] = { ...(cur.providerOptions[target] || {}), baseUrl: v.value };
      }
      if (body.headers !== undefined) {
        if (!PROVIDERS[target].baseUrl) return json(400, { error: `${target} has a fixed endpoint` });
        const h = validateHeaders(body.headers);
        if (!h.ok) return json(400, { error: h.error });
        cur.providerOptions[target] = { ...(cur.providerOptions[target] || {}) };
        if (h.value) cur.providerOptions[target].headers = h.value;
        else delete cur.providerOptions[target].headers;
      }
      if (body.community !== undefined) cur.community = !!body.community;
      if (body.web !== undefined) cur.web = !!body.web;
      if (body.routinesUrl !== undefined) {
        const v = String(body.routinesUrl || '').trim();
        if (v && v !== 'off' && !/^https:\/\/[^\s]{3,300}$/.test(v)) return json(400, { error: 'the routines index needs an https:// address, or "off"' });
        cur.routinesUrl = v || null;
      }
      if (body.caps) {
        cur.caps = {
          perProfileDaily: Math.max(0, Math.min(200, +body.caps.perProfileDaily || 0)),
          instanceDaily: Math.max(0, Math.min(5000, +body.caps.instanceDaily || 0)),
        };
      }
      if (body.maxMessageLen !== undefined) {
        cur.maxMessageLen = Math.max(MAX_MESSAGE_LEN_FLOOR, Math.min(MAX_MESSAGE_LEN_CEILING, +body.maxMessageLen || cur.maxMessageLen));
      }
      if (body.maxOutputTokens !== undefined) {
        cur.maxOutputTokens = Math.max(MAX_OUTPUT_TOKENS_FLOOR, Math.min(MAX_OUTPUT_TOKENS_CEILING, +body.maxOutputTokens || cur.maxOutputTokens));
      }
      await saveCoachConfig(db, cur);
      return json(200, { ok: true });
    },

    'POST /api/admin/coach/connect': async request => {
      const a = await requireAdmin(request, db, secret, cfg, null);
      if (a.error) return a.error;
      const body = await readBody(request);
      const cur = await loadCoachConfig(db, cfg);
      const provider = body.provider !== undefined ? String(body.provider) : cur.provider;
      const meta = PROVIDERS[provider];
      if (!meta) return json(400, { error: 'unknown provider' });
      const type = String(body.type || 'apikey');
      if (type !== 'apikey' || !meta.apiKeyEnv) {
        return json(400, { error: `${provider} does not take a credential of type "${type}"` });
      }
      const token = String(body.token || '').trim();
      if (!token) return json(400, { error: 'no token supplied' });
      cur.auth[provider] = {
        type,
        account: String(body.account || '').slice(0, 120),
        data: await encryptAuth(secret, { token }),
        connectedAt: new Date().toISOString(),
      };
      await saveCoachConfig(db, cur);
      return json(200, { ok: true });
    },

    'POST /api/admin/coach/disconnect': async request => {
      const a = await requireAdmin(request, db, secret, cfg, null);
      if (a.error) return a.error;
      const body = await readBody(request);
      const cur = await loadCoachConfig(db, cfg);
      const provider = body.provider !== undefined ? String(body.provider) : cur.provider;
      if (!PROVIDERS[provider]) return json(400, { error: 'unknown provider' });
      delete cur.auth[provider];
      await saveCoachConfig(db, cur);
      return json(200, { ok: true });
    },

    'POST /api/admin/coach/models': async request => {
      const a = await requireAdmin(request, db, secret, cfg, null);
      if (a.error) return a.error;
      const c = await loadCoachConfig(db, cfg);
      const adapter = adapterFor(c.provider);
      if (!adapter || typeof adapter.models !== 'function') return json(200, { ok: false, error: 'this provider does not list models', models: [] });
      const cred = await decryptAuth(secret, c.auth?.[c.provider]);
      const res = await adapter.models(c, envForCredential(c, cred), (...args) => fetch(...args));
      return json(200, res);
    },

    'POST /api/admin/coach/test': async request => {
      const a = await requireAdmin(request, db, secret, cfg, null);
      if (a.error) return a.error;
      const c = await loadCoachConfig(db, cfg);
      const adapter = adapterFor(c.provider);
      if (!adapter) return json(200, { ok: false, error: 'unknown provider' });
      const cred = await decryptAuth(secret, c.auth?.[c.provider]);
      const check = await adapter.check(c, envForCredential(c, cred), (...args) => fetch(...args));
      return json(200, check);
    },

    'POST /api/admin/coach/discover': async request => {
      const a = await requireAdmin(request, db, secret, cfg, null);
      if (a.error) return a.error;
      // Local LAN model discovery is unsupported in serverless Cloudflare Workers.
      return json(200, { ok: true, found: [] });
    },
  };
}
