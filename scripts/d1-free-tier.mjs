#!/usr/bin/env node
// D1 usage vs the Cloudflare free tier — built on MEASURED per-request costs.
//
// The per-endpoint numbers below are not estimates: they were measured by
// running the real Worker (worker/src/index.ts) inside Miniflare against a
// seeded local D1 and recording every statement's meta.rows_read /
// meta.rows_written — the same counters D1 bills on, index writes included.
// Re-measure with:
//   cd worker && npx vitest run --config vitest.cost.config.ts
// and update the constants here if a hot path changes.
//
// Usage: node scripts/d1-free-tier.mjs [dau] [minutesPerDay]

// ── Cloudflare limits (checked 2026-08) ────────────────────────────────────
const FREE = { readsPerDay: 5_000_000, writesPerDay: 100_000, requestsPerDay: 100_000 };
const PAID = { readsPerMonth: 25e9, writesPerMonth: 50e6, readPerMillion: 0.001, writePerMillion: 1.0, base: 5 };

// ── Measured costs (5,000 rows in `scores`; see the header) ────────────────
const M = {
  // PUT /save — the 60s checkpoint. Writes are FLAT; reads are 13 + one row per
  // audit row this account has since SUBMIT_ENFORCE_SINCE (isBarredFromBoard).
  saveWrites: 10,
  saveReadsFixed: 13,
  // POST /submit — a board open. Same audit scan, plus 4 writes.
  submitWrites: 4,
  submitReadsFixed: 6,
  // GET /save + GET /auth/me on load.
  loadReads: 6,
  // The score histogram: one grouped scan per board per isolate per 60s.
  // Measured 10,002 reads over 5,000 board rows → 2 rows read per board row.
  histogramReadsPerBoardRow: 2,
  // GET /boards on a cache miss (top-10 × 3 boards), at most once per 30s/isolate.
  boardsMissReads: 165,
};

// ── Behaviour assumptions (change these, the conclusions move) ─────────────
const A = {
  minutesPerDay: Number(process.argv[3]) || 30, // → checkpoints/day (one per 60s while dirty)
  loadsPerDay: 2,
  boardOpensPerDay: 3,
  boardsPollSeconds: 20,   // useChampionWatch polls GET /boards this often while visible
  auditRetentionDays: 30,  // AUDIT_RETENTION_MS
  warmIsolates: 1,         // per-colo; every extra isolate re-pays the cached scans
  registeredPerDau: 3,     // rows in `scores` ≈ this × DAU
};

const dau = Number(process.argv[2]) || 1000;
const P = A.minutesPerDay;
const auditRows = P * A.auditRetentionDays;         // per account, steady state
const boardRows = dau * A.registeredPerDau;

// Per active player, per day
const perPlayerWrites = M.saveWrites * P + M.submitWrites * A.boardOpensPerDay;
const perPlayerReads =
  P * (M.saveReadsFixed + auditRows) +                       // checkpoints
  A.boardOpensPerDay * (M.submitReadsFixed + auditRows) +    // board opens
  A.loadsPerDay * M.loadReads;
const perPlayerRequests =
  P +                                                        // checkpoints
  (P * 60) / A.boardsPollSeconds +                           // /boards polling
  A.loadsPerDay * 2 +                                        // /auth/me + GET /save
  A.boardOpensPerDay * 3;                                    // /submit + /top + /rank

// Fixed daily overheads (not per player)
const cronReads = 24 * dau * auditRows;                      // hourly sweep scans every ok=1 audit row
// The cached scans are refreshed at most once per TTL per isolate, and only
// when a request actually asks for them — so they are capped by traffic too.
const rankCalls = dau * A.boardOpensPerDay;                  // /submit + /rank both build histograms
const histogramReads =
  3 * M.histogramReadsPerBoardRow * boardRows * Math.min(1440, rankCalls) * A.warmIsolates;
const boardsPolls = dau * (P * 60) / A.boardsPollSeconds;
const boardsCacheReads = M.boardsMissReads * Math.min(2880, boardsPolls) * A.warmIsolates;

const reads = perPlayerReads * dau + cronReads + histogramReads + boardsCacheReads;
const writes = perPlayerWrites * dau;
const requests = perPlayerRequests * dau;

const pct = (v, lim) => `${((v / lim) * 100).toFixed(0)}% of free`;
const n = (v) => v.toLocaleString('en-US', { maximumFractionDigits: 0 });

console.log(`\nDAU ${n(dau)} · ${P} min/day · ${n(auditRows)} audit rows per account · ${n(boardRows)} board rows\n`);
console.log(`per player/day   reads ${n(perPlayerReads).padStart(9)}   writes ${n(perPlayerWrites).padStart(5)}   requests ${n(perPlayerRequests)}`);
console.log(`daily total      reads ${n(reads).padStart(9)}   writes ${n(writes).padStart(5)}   requests ${n(requests)}`);
console.log(`  of which cron  reads ${n(cronReads).padStart(9)}`);
console.log(`  of which hist. reads ${n(histogramReads).padStart(9)}  (worst case, ${A.warmIsolates} warm isolate/s)\n`);
console.log(`free tier        reads ${pct(reads, FREE.readsPerDay).padStart(12)}   writes ${pct(writes, FREE.writesPerDay).padStart(12)}   requests ${pct(requests, FREE.requestsPerDay)}`);

// Free-tier DAU ceilings (solve for dau; the cron term is linear in dau too)
// Ceiling: per-player reads + the cron's per-player share. The cached scans are
// traffic-capped (above) and small at this scale, so they are left out — which
// makes this ceiling the OPTIMISTIC one.
const readCeil = FREE.readsPerDay / (perPlayerReads + 24 * auditRows);
console.log(`\nfree-tier DAU ceiling   reads ~${n(readCeil)}   writes ~${n(FREE.writesPerDay / perPlayerWrites)}   requests ~${n(FREE.requestsPerDay / perPlayerRequests)}`);

// Paid plan
const rMo = reads * 30, wMo = writes * 30;
const cost = PAID.base +
  Math.max(0, rMo - PAID.readsPerMonth) / 1e6 * PAID.readPerMillion +
  Math.max(0, wMo - PAID.writesPerMonth) / 1e6 * PAID.writePerMillion;
console.log(`\npaid plan/month  reads ${n(rMo)} (incl ${n(PAID.readsPerMonth)})   writes ${n(wMo)} (incl ${n(PAID.writesPerMonth)})`);
console.log(`estimated bill   $${cost.toFixed(2)}/mo\n`);
