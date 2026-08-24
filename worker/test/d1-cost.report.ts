// D1 cost measurement — NOT a pass/fail test.
//
// Runs the REAL worker (src/index.ts) inside Miniflare against a seeded local
// D1, wrapping env.DB so every statement's `meta.rows_read` / `meta.rows_written`
// is recorded. Miniflare's SQLite reports the same counters D1 bills on
// (index updates included — an INSERT into `scores` costs 5 rows written:
// the row plus its 4 indexes), so these are measurements, not estimates.
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { expect, it } from 'vitest';
import worker from '../src/index';

(env as { ALLOW_PASSWORD_AUTH?: string }).ALLOW_PASSWORD_AUTH = '1';
(env as { MIN_SAVE_INTERVAL_MS?: string }).MIN_SAVE_INTERVAL_MS = '0';

// ── D1 usage recorder ──────────────────────────────────────────────────────
interface Usage { read: number; written: number; per: { sql: string; read: number; written: number }[] }
let usage: Usage = { read: 0, written: 0, per: [] };
let recording = false;

function record(sql: string, meta: { rows_read?: number; rows_written?: number } | undefined) {
  if (!recording) return;
  const read = meta?.rows_read ?? 0;
  const written = meta?.rows_written ?? 0;
  usage.read += read;
  usage.written += written;
  usage.per.push({ sql: sql.replace(/\s+/g, ' ').trim().slice(0, 72), read, written });
}

function wrapStmt(stmt: D1PreparedStatement, sql: string): D1PreparedStatement {
  return new Proxy(stmt, {
    get(t, p) {
      if (p === 'bind') return (...a: unknown[]) => wrapStmt(t.bind(...a), sql);
      if (p === 'run') return async () => { const r = await t.run(); record(sql, r.meta); return r; };
      if (p === 'all') return async () => { const r = await t.all(); record(sql, r.meta); return r; };
      // first() exposes no meta, so measure it as all() — same statement, same scan.
      if (p === 'first') return async (col?: string) => {
        const r = await t.all();
        record(sql, r.meta);
        const row = (r.results as Record<string, unknown>[] | undefined)?.[0] ?? null;
        return col != null && row ? row[col] : row;
      };
      const v = Reflect.get(t, p);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  }) as D1PreparedStatement;
}

const wrappedDB = new Proxy(env.DB, {
  get(t, p) {
    if (p === 'prepare') return (sql: string) => wrapStmt(t.prepare(sql), sql);
    const v = Reflect.get(t, p);
    return typeof v === 'function' ? v.bind(t) : v;
  },
}) as D1Database;

const wrappedEnv = new Proxy(env as Record<string, unknown>, {
  get(t, p) { return p === 'DB' ? wrappedDB : Reflect.get(t, p); },
});

async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const request = new Request(`http://worker.example${path}`, init);
  const ctx = createExecutionContext();
  const res = await worker.fetch(request, wrappedEnv as never, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

/** Measure one request's D1 usage. */
async function measure(label: string, fn: () => Promise<Response>): Promise<{ label: string; read: number; written: number; per: Usage['per'] }> {
  usage = { read: 0, written: 0, per: [] };
  recording = true;
  const res = await fn();
  recording = false;
  if (res.status >= 400) console.log(`  !! ${label} → HTTP ${res.status} ${await res.text()}`);
  return { label, read: usage.read, written: usage.written, per: usage.per };
}

const rows: { label: string; read: number; written: number }[] = [];
function report(r: { label: string; read: number; written: number; per: Usage['per'] }, detail = false) {
  rows.push({ label: r.label, read: r.read, written: r.written });
  console.log(`${r.label.padEnd(46)} read=${String(r.read).padStart(7)}  written=${String(r.written).padStart(5)}`);
  if (detail) for (const q of r.per) console.log(`      ${String(q.read).padStart(6)}r ${String(q.written).padStart(4)}w  ${q.sql}`);
}

// ── Seeding ────────────────────────────────────────────────────────────────
const PLAYERS = 5_000; // rows in `scores` — the leaderboard population

async function seedScores(n: number) {
  for (let i = 0; i < n; i += 500) {
    const vals: string[] = [];
    for (let j = i; j < Math.min(i + 500, n); j++) {
      const goo = Math.pow(10, 1 + (j % 90) / 10);
      vals.push(`('seed${j}','p${j}',${(j * 37) % 100000},${goo},${(j * 7) % 600},1,1)`);
    }
    await env.DB.prepare(`INSERT OR IGNORE INTO scores (code,name,clicks,goo,cpm,created,updated) VALUES ${vals.join(',')}`).run();
  }
}

async function seedAudit(userId: string, n: number, now: number) {
  for (let i = 0; i < n; i += 500) {
    const vals: string[] = [];
    for (let j = i; j < Math.min(i + 500, n); j++) {
      // Honest history: ok = 1, spread over the last 30 days (the retention window).
      const created = now - Math.floor((j / n) * 30 * 24 * 3600 * 1000);
      vals.push(`('${userId}',${j + 1},${created},60,1000,1e9,1e-6,50,'',1)`);
    }
    await env.DB.prepare(
      `INSERT INTO save_audit (user_id,rev,created,elapsed_sec,goo_gain,max_gain,ratio,click_gain,flags,ok) VALUES ${vals.join(',')}`,
    ).run();
  }
}

function savePayload(rev: number) {
  return JSON.stringify({
    baseRev: rev,
    // Identical numbers on every checkpoint: under the first-save caps, and a
    // zero delta so the rate audit stays clean (a barred account would take a
    // SHORTER path — the point is to measure the honest one).
    save: { version: 14, lifetimeGoo: 900_000, goo: 450_000, clicks: 4_000, bestCpm: 250, lastSeen: 1 },
  });
}

it('measures D1 rows read/written per endpoint', async () => {
  const now = Date.now();
  await seedScores(PLAYERS);

  // A real account, through the real endpoints.
  const reg = await call('/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: `cost-${now}@example.com`, password: 'hunter22' }),
  });
  expect(reg.status).toBe(201);
  const cookie = (reg.headers.get('Set-Cookie') ?? '').split(';')[0];
  const userId = (await env.DB.prepare(`SELECT id FROM users WHERE email = ?1`).bind(`cost-${now}@example.com`).first<{ id: string }>())!.id;
  const H = { 'Content-Type': 'application/json', Cookie: cookie };

  // First save (creates the row), then a nickname submit (creates the board row).
  await call('/save', { method: 'PUT', headers: H, body: savePayload(0) });
  const sub = await call('/submit', { method: 'POST', headers: H, body: JSON.stringify({ name: 'מדידה' }) });
  expect(sub.status).toBe(200);

  console.log(`\n── measured with ${PLAYERS} players on the board ──`);

  // The checkpoint save, at several audit-history depths.
  let rev = 1;
  for (const depth of [0, 100, 500, 900, 1800]) {
    const have = (await env.DB.prepare('SELECT COUNT(*) AS c FROM save_audit WHERE user_id = ?1').bind(userId).first<{ c: number }>())!.c;
    if (depth > have) await seedAudit(userId, depth - have, now);
    const r = await measure(`PUT /save (checkpoint, ${depth} audit rows)`, () =>
      call('/save', { method: 'PUT', headers: H, body: savePayload(rev) }));
    rev += 1;
    report(r, depth === 900);
  }

  report(await measure('GET /save (once per load)', () => call('/save', { headers: { Cookie: cookie } })), true);
  report(await measure('GET /auth/me (once per load)', () => call('/auth/me', { headers: { Cookie: cookie } })), true);

  // /boards — polled every 20s by useChampionWatch; in-isolate cached 30s.
  report(await measure('GET /boards (cache miss)', () => call('/boards')), true);
  report(await measure('GET /boards (cache hit)', () => call('/boards')));

  // /rank — histogram + total are cached 60s in-isolate.
  (env as { RANK_HISTOGRAM_TTL_MS?: string }).RANK_HISTOGRAM_TTL_MS = '0';
  report(await measure('GET /rank?by=goo (histogram miss)', () => call('/rank?by=goo', { headers: { Cookie: cookie } })), true);
  (env as { RANK_HISTOGRAM_TTL_MS?: string }).RANK_HISTOGRAM_TTL_MS = '60000';
  await new Promise((r) => setTimeout(r, 5100)); // clear the 5s /rank throttle
  report(await measure('GET /rank?by=goo (histogram hit)', () => call('/rank?by=goo', { headers: { Cookie: cookie } })));

  report(await measure('GET /top?by=goo&limit=20', () => call('/top?by=goo&limit=20')), true);

  await new Promise((r) => setTimeout(r, 10_100)); // clear MIN_SUBMIT_INTERVAL_MS
  report(await measure('POST /submit (board open)', () => call('/submit', { method: 'POST', headers: H, body: JSON.stringify({ name: 'מדידה' }) })), true);

  // /submit with COLD rank caches — rankPayload builds all three histograms.
  (env as { RANK_HISTOGRAM_TTL_MS?: string }).RANK_HISTOGRAM_TTL_MS = '0';
  await new Promise((r) => setTimeout(r, 10_100));
  report(await measure('POST /submit (cold histograms)', () => call('/submit', { method: 'POST', headers: H, body: JSON.stringify({ name: 'מדידה' }) })), true);
  (env as { RANK_HISTOGRAM_TTL_MS?: string }).RANK_HISTOGRAM_TTL_MS = '60000';

  // The hourly housekeeping cron (sessions + audit/ad/activity retention).
  usage = { read: 0, written: 0, per: [] };
  recording = true;
  const cronCtx = createExecutionContext();
  await worker.scheduled!({ cron: '0 * * * *', scheduledTime: Date.now(), noRetry() {} } as never, wrappedEnv as never, cronCtx);
  await waitOnExecutionContext(cronCtx);
  recording = false;
  report({ label: 'cron: hourly housekeeping (nothing to sweep)', read: usage.read, written: usage.written, per: usage.per }, true);

  console.log('\nJSON:' + JSON.stringify(rows));
  expect(rows.length).toBeGreaterThan(0);
}, 120_000);
