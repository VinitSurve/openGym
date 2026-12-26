// D1-backed rate limiting and exponential backoff across stateless Cloudflare Worker isolates.

export async function windowTake(db, key, max, windowMs, now = Date.now()) {
  const row = await db.prepare('SELECT count, window_start FROM rate_limits WHERE key = ?').bind(key).first();
  if (!row || now - row.window_start >= windowMs) {
    await db.prepare(
      'INSERT INTO rate_limits (key, kind, count, window_start, locked_until, last_at) VALUES (?, ?, 1, ?, 0, ?) ' +
      'ON CONFLICT(key) DO UPDATE SET count = 1, window_start = excluded.window_start, last_at = excluded.last_at'
    ).bind(key, 'window', now, now).run();
    return 0;
  }
  const next = row.count + 1;
  await db.prepare('UPDATE rate_limits SET count = ?, last_at = ? WHERE key = ?').bind(next, now, key).run();
  if (next > max) {
    return Math.max(1, Math.ceil((row.window_start + windowMs - now) / 1000));
  }
  return 0;
}

export async function backoffRetryAfter(db, key, now = Date.now()) {
  const row = await db.prepare('SELECT locked_until FROM rate_limits WHERE key = ?').bind(key).first();
  if (!row || row.locked_until <= now) return 0;
  return Math.ceil((row.locked_until - now) / 1000);
}

export async function backoffFail(db, key, { free = 5, baseMs = 60000, maxMs = 3600000, forgetMs = 86400000 } = {}, now = Date.now()) {
  const row = await db.prepare('SELECT count, locked_until, last_at FROM rate_limits WHERE key = ?').bind(key).first();
  const fresh = row && now - Math.max(row.last_at, row.locked_until) <= forgetMs;
  const n = fresh ? row.count + 1 : 1;
  let lock = 0;
  let until = fresh ? row.locked_until : 0;
  if (n > free) {
    lock = Math.min(maxMs, baseMs * 2 ** Math.min(30, n - free - 1));
    until = now + lock;
  }
  await db.prepare(
    'INSERT INTO rate_limits (key, kind, count, window_start, locked_until, last_at, calm_until) VALUES (?, ?, ?, 0, ?, ?, NULL) ' +
    'ON CONFLICT(key) DO UPDATE SET count = excluded.count, locked_until = excluded.locked_until, last_at = excluded.last_at, calm_until = NULL'
  ).bind(key, 'backoff', n, until, now).run();
  return Math.ceil(lock / 1000);
}

export async function backoffAttempt(db, key, opts = {}, now = Date.now()) {
  const { free = 5, baseMs = 60000, maxMs = 3600000, forgetMs = 86400000 } = opts;
  const row = await db.prepare('SELECT count, locked_until, last_at, calm_until FROM rate_limits WHERE key = ?').bind(key).first();
  const fresh = row && now - Math.max(row.last_at, row.locked_until) <= forgetMs;
  const prevCount = fresh ? row.count : 0;
  const prevUntil = fresh ? row.locked_until : 0;
  const n = prevCount + 1;
  let lock = 0;
  let until = prevUntil;
  let calm = fresh ? row.calm_until : null;
  if (n > free) {
    if (n === free + 1) calm = prevUntil;
    lock = Math.min(maxMs, baseMs * 2 ** Math.min(30, n - free - 1));
    until = now + lock;
  }
  await db.prepare(
    'INSERT INTO rate_limits (key, kind, count, window_start, locked_until, last_at, calm_until) VALUES (?, ?, ?, 0, ?, ?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET count = excluded.count, locked_until = excluded.locked_until, last_at = excluded.last_at, calm_until = excluded.calm_until'
  ).bind(key, 'backoff', n, until, now, calm).run();
  let open = true;
  return {
    lock: Math.ceil(lock / 1000),
    async undo() {
      if (!open) return;
      open = false;
      const cur = await db.prepare('SELECT count, locked_until, calm_until FROM rate_limits WHERE key = ?').bind(key).first();
      if (!cur) return;
      const nextCount = Math.max(0, cur.count - 1);
      let nextUntil = cur.locked_until;
      let nextCalm = cur.calm_until;
      if (nextCount <= free && cur.calm_until != null) {
        nextUntil = cur.calm_until;
        nextCalm = null;
      }
      if (nextCount <= 0 && nextUntil <= Date.now()) {
        await db.prepare('DELETE FROM rate_limits WHERE key = ?').bind(key).run();
      } else {
        await db.prepare('UPDATE rate_limits SET count = ?, locked_until = ?, calm_until = ? WHERE key = ?')
          .bind(nextCount, nextUntil, nextCalm, key).run();
      }
    },
  };
}

export async function backoffClear(db, key) {
  await db.prepare('DELETE FROM rate_limits WHERE key = ?').bind(key).run();
}

export async function sweepRateLimits(db, now = Date.now()) {
  const cut = now - 24 * 3600 * 1000;
  await db.prepare('DELETE FROM rate_limits WHERE locked_until <= ? AND last_at < ?').bind(now, cut).run();
}
