// Two-tier TTL cache. PROJECT-PLAN.md §5.3, §11.7, §15.1.
//
// §5.3: an identical lookup inside the TTL must not reach upstream again.
// Criterion 12 proves that by counting outbound attempts, not by trusting this
// module's own report of itself.
//
// WHY THIS GREW A SECOND TIER. The in-process Map was honest for a single dev
// server and wrong for the deployment: on Vercel each serverless instance
// holds its own, so the same query from two researchers on two instances is
// two full fan-outs across eighteen public APIs. Every hit rate this project
// ever measured was measured against one process and overstates what a
// deployment achieves. §15.1 recorded that as owed before the audience is
// wider than people you can name.
//
//   L1 — in-process Map. Unchanged behaviour, microseconds, bounded.
//   L2 — a shared key/value store over HTTP, OPTIONAL. Configured by
//        environment variable; absent, this module behaves exactly as it did
//        before, which is what keeps local development and the existing
//        verification scripts honest.
//
// THE RULE THAT MATTERS, and it is a §5.4 rule rather than a performance one:
// a value's `fetchedAt` is the instant the UPSTREAM FETCH happened, and it
// survives the trip through L2. A value another instance fetched forty minutes
// ago is reported as forty minutes old, not as fresh because this instance
// just read it. Panels display that timestamp, so getting it wrong would
// present stale data as live — the exact fabrication §5.4 exists to forbid,
// arriving through a new door.
//
// L2 FAILS OPEN, ALWAYS. A shared cache that can break a lookup is worse than
// no shared cache: it would turn somebody else's outage into our panels going
// dark. Every L2 call is wrapped, bounded by its own short timeout, and
// counted; a failure degrades this module to L1 and nothing else. The counters
// are readable through /api/diag so "the shared cache is quietly dead" is a
// visible state rather than an invisible one.

import { createHash } from 'node:crypto';

interface Entry {
  value: unknown;
  /** When the upstream fetch happened, so panels can say how stale a value is. */
  fetchedAt: number;
  expiresAt: number;
}

const store = new Map<string, Entry>();

/** Hard ceiling so a long-running process cannot grow without bound. */
const MAX_ENTRIES = 2000;

export const TTL = {
  /** Reference data that changes on a release cadence, not daily. */
  long: 24 * 60 * 60 * 1000,
  /** Default for most lookups (§5.3). */
  standard: 60 * 60 * 1000,
  /** Anything we expect to move. */
  short: 5 * 60 * 1000,
} as const;

// ── L2: the shared tier ───────────────────────────────────────────────────
//
// Speaks the Upstash Redis REST dialect, which is what Vercel's own KV
// integration provisions and what every compatible provider exposes: a GET or
// SET is one HTTPS request, so it works in a serverless function with no
// connection pool to keep alive.
//
// Two variable names are accepted on purpose. `CHAPERONE_*` is ours and wins;
// `KV_REST_API_*` is what the Vercel integration injects automatically, and
// refusing to read it would mean a correctly-provisioned deployment sitting
// there with the shared cache switched off for no reason the operator can see.

const L2_TIMEOUT_MS = 1200;
const L2_PREFIX = 'chaperone:v1:';

function l2Config(): { url: string; token: string } | null {
  const url = process.env.CHAPERONE_KV_REST_API_URL || process.env.KV_REST_API_URL;
  const token = process.env.CHAPERONE_KV_REST_API_TOKEN || process.env.KV_REST_API_TOKEN;
  if (!url || !token) return null;
  return { url: url.replace(/\/$/, ''), token };
}

export function sharedCacheConfigured(): boolean {
  return l2Config() !== null;
}

/**
 * Cache keys are URLs, sometimes with a JSON body appended. Hashed so the key
 * is a fixed, safe length in a store with its own opinions about key syntax —
 * and so no query string ends up in somebody else's logs verbatim.
 */
function l2Key(key: string): string {
  return L2_PREFIX + createHash('sha256').update(key).digest('hex');
}

/** What L2 holds: the value, plus the two instants that make it honest. */
interface Wire {
  v: unknown;
  /** fetchedAt */
  f: number;
  /** expiresAt */
  e: number;
}

let l2Hits = 0;
let l2Misses = 0;
let l2Errors = 0;
let lastL2Error: string | null = null;

function noteL2Error(e: unknown): void {
  l2Errors++;
  lastL2Error = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
}

async function l2Get(key: string): Promise<Wire | null> {
  const cfg = l2Config();
  if (!cfg) return null;
  try {
    const res = await fetch(`${cfg.url}/get/${encodeURIComponent(l2Key(key))}`, {
      headers: { authorization: `Bearer ${cfg.token}` },
      signal: AbortSignal.timeout(L2_TIMEOUT_MS),
      cache: 'no-store',
    });
    if (!res.ok) {
      noteL2Error(new Error(`HTTP ${res.status}`));
      return null;
    }
    const body = (await res.json()) as { result?: string | null };
    if (!body?.result) {
      l2Misses++;
      return null;
    }
    const wire = JSON.parse(body.result) as Wire;
    if (typeof wire?.f !== 'number' || typeof wire?.e !== 'number') {
      // Something else wrote this key, or the shape changed under us. Treat it
      // as a miss rather than guessing at provenance we cannot establish.
      noteL2Error(new Error('malformed entry'));
      return null;
    }
    if (Date.now() >= wire.e) {
      l2Misses++;
      return null;
    }
    l2Hits++;
    return wire;
  } catch (e) {
    noteL2Error(e);
    return null;
  }
}

/**
 * Write-behind: deliberately NOT awaited by `set`.
 *
 * The caller is a researcher waiting for a panel, and they should not wait on
 * a cache write that only benefits the next reader. Errors are counted, never
 * thrown — an unhandled rejection here would take down a request that had
 * already succeeded.
 */
function l2SetDetached(key: string, wire: Wire, ttlMs: number): void {
  const cfg = l2Config();
  if (!cfg) return;
  const seconds = Math.max(1, Math.round(ttlMs / 1000));
  void (async () => {
    try {
      const res = await fetch(`${cfg.url}/set/${encodeURIComponent(l2Key(key))}?EX=${seconds}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cfg.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(wire),
        signal: AbortSignal.timeout(L2_TIMEOUT_MS),
        cache: 'no-store',
      });
      if (!res.ok) noteL2Error(new Error(`HTTP ${res.status}`));
    } catch (e) {
      noteL2Error(e);
    }
  })();
}

// ── the interface the rest of the app uses ────────────────────────────────

function l1Set(key: string, value: unknown, fetchedAt: number, expiresAt: number): void {
  if (store.size >= MAX_ENTRIES && !store.has(key)) {
    // Evict oldest-inserted. Map preserves insertion order.
    const oldest = store.keys().next();
    if (!oldest.done) store.delete(oldest.value);
  }
  store.set(key, { value, fetchedAt, expiresAt });
}

/**
 * Async since 2026-12-01, because a shared tier cannot be anything else.
 *
 * §11.7 said "swap this module's internals, not its interface". The interface
 * had to move after all: a network round trip is not expressible as a
 * synchronous read, and pretending otherwise would have meant either a
 * background refresh that serves known-stale values, or an in-process mirror
 * that is the problem this tier exists to solve. Three call sites in
 * lib/http.ts were affected; nothing else in the codebase calls get or set.
 */
export async function get<T>(key: string): Promise<{ value: T; fetchedAt: number } | null> {
  const hit = store.get(key);
  if (hit) {
    if (Date.now() <= hit.expiresAt) {
      return { value: hit.value as T, fetchedAt: hit.fetchedAt };
    }
    store.delete(key);
  }

  const wire = await l2Get(key);
  if (!wire) return null;

  // Populate L1 with the REMAINING life, not a fresh TTL, so an entry cannot
  // be extended indefinitely by being read on a new instance each time.
  l1Set(key, wire.v, wire.f, wire.e);
  return { value: wire.v as T, fetchedAt: wire.f };
}

/**
 * Stores the value and returns the instant recorded as its `fetchedAt`.
 *
 * The return value is the point: the caller must report THIS instant as the
 * response's timestamp rather than reading the clock again. Measured during
 * M3 — a second `Date.now()` after `set` put the fresh response 1ms ahead of
 * the cache entry, so the next (cached) read appeared to move time backwards.
 * One clock read, used in both places, makes that impossible.
 */
export async function set(key: string, value: unknown, ttlMs: number = TTL.standard): Promise<number> {
  const now = Date.now();
  const expiresAt = now + ttlMs;
  l1Set(key, value, now, expiresAt);
  l2SetDetached(key, { v: value, f: now, e: expiresAt }, ttlMs);
  return now;
}

/** Test and diagnostics only. */
export function stats() {
  return {
    entries: store.size,
    max: MAX_ENTRIES,
    shared: {
      configured: sharedCacheConfigured(),
      hits: l2Hits,
      misses: l2Misses,
      errors: l2Errors,
      lastError: lastL2Error,
    },
  };
}

export function clear(): void {
  store.clear();
}

/** Tests only: drop L1 to stand in for a different serverless instance. */
export function clearLocalOnly(): void {
  store.clear();
}

/** Tests only. */
export function resetStats(): void {
  l2Hits = 0;
  l2Misses = 0;
  l2Errors = 0;
  lastL2Error = null;
}
