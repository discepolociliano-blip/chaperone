// Outbound throttling, per operator. PROJECT-PLAN.md §5.3, §11.7, §15.1.
//
// WHAT THIS IS FOR. Chaperone fans one query out to eighteen public APIs that
// nobody is paying for. §5.3 makes etiquette non-negotiable, and §11.7 has two
// measurements behind it rather than a worry:
//
//   · Reactome returned HTTP 429 after repeated probe runs (2026-11-06). It
//     advertises no RateLimit or Retry-After header and recovers in seconds,
//     so the limit is real, undocumented, and triggered by sustained load.
//   · ebi.ac.uk returned HTTP 404 for two IntAct record URLs under the
//     criteria run's own load (2026-11-09), serving 200 seconds later. EBI
//     sheds load as an absence, not as a refusal — which is why §11.7a now
//     confirms every absence before reporting it. Several of our sources sit
//     on that one host, so a single page already concentrates traffic there.
//
// Both were us. Neither was malice and neither broke the page, because the
// panels reported honestly; they are capacity findings, and this module is the
// answer to them.
//
// THE BUCKET IS THE OPERATOR, NOT THE SOURCE. This is the whole point. Five
// connectors sharing ebi.ac.uk would each be well-behaved on their own and
// collectively be the problem — a per-source limit would have prevented
// nothing we actually observed. Buckets are keyed by registrable domain, so
// `www.ebi.ac.uk` and `alphafold.ebi.ac.uk` queue together, as do
// `data.rcsb.org` and `search.rcsb.org`.
//
// WHAT IT HONESTLY IS NOT. This limiter lives in one process. On Vercel each
// instance has its own, so it bounds what ONE instance does and is not a
// global rate limit; two instances serving two researchers are two limiters.
// A genuine global cap needs a token bucket in the shared store, which costs a
// round trip per outbound request — see §15.1a for why that is written down as
// the remaining gap rather than silently implied to be closed here. What does
// cross instances is the shared cache (lib/cache.ts), which removes the
// duplicate fan-out instead of pacing it.
//
// Numbers below are CHOSEN CONSERVATIVELY, not measured, except where a source
// documents its own limit (NCBI) or where we have the evidence above. An
// invented precise limit would be the §5.5 failure applied to our own
// behaviour, so each one says which it is.

/** Hard ceiling on this process's concurrent outbound requests, all hosts. */
const GLOBAL_MAX_CONCURRENT = 8;

interface Rate {
  /** Simultaneous in-flight requests allowed to this operator. */
  maxConcurrent: number;
  /** Minimum gap between two request STARTS to this operator. */
  minIntervalMs: number;
  /** Why these numbers. Rendered nowhere; read by whoever changes them. */
  because: string;
}

const DEFAULT_RATE: Rate = {
  maxConcurrent: 2,
  minIntervalMs: 60,
  because:
    'Chosen, not measured. Two in flight with a small gap is well inside what any ' +
    'public API expects from one client, and no source outside the list below has ' +
    'been observed objecting.',
};

/**
 * NCBI documents its own limit: 3 requests/second without an API key, 10 with
 * one. The key is optional here (§6.2), so the rate follows whether it is
 * configured — the only entry in this table that is a published figure rather
 * than a conservative guess.
 */
function ncbiRate(): Rate {
  const keyed = Boolean(process.env.NCBI_API_KEY);
  return keyed
    ? { maxConcurrent: 2, minIntervalMs: 110, because: 'NCBI documents 10 req/s with an API key; 110ms spacing stays under it.' }
    : { maxConcurrent: 1, minIntervalMs: 350, because: 'NCBI documents 3 req/s without an API key; 350ms spacing stays under it.' };
}

const RATES: Record<string, Rate> = {
  'ebi.ac.uk': {
    maxConcurrent: 2,
    minIntervalMs: 200,
    because:
      'Measured: shed our traffic as 404 on 2026-11-09 under one criteria run. ' +
      'Several connectors share this host, and §11.7a adds a second request per ' +
      'absence on top, so this is the bucket most worth pacing.',
  },
  'reactome.org': {
    maxConcurrent: 1,
    minIntervalMs: 250,
    because: 'Measured: returned 429 under sustained load on 2026-11-06, with no Retry-After and recovery within seconds.',
  },
  'nih.gov': ncbiRate(),
};

/** Registrable domain, as an approximation of "one operator's capacity". */
export function bucketFor(url: string): string {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return 'invalid';
  }
  const parts = host.split('.');
  if (parts.length <= 2) return host;

  // Two-label public suffixes we actually meet (.ac.uk). Not a full public
  // suffix list: this decides queueing, and the cost of being wrong is a
  // bucket that is slightly too coarse or too fine, never a wrong answer.
  const lastTwo = parts.slice(-2).join('.');
  if (lastTwo === 'ac.uk' || lastTwo === 'co.uk' || lastTwo === 'org.uk' || lastTwo === 'gov.uk') {
    return parts.slice(-3).join('.');
  }
  return lastTwo;
}

function rateFor(bucket: string): Rate {
  return RATES[bucket] ?? DEFAULT_RATE;
}

/**
 * The rate that would apply to a URL. Exported for `verify:capacity`, which
 * cannot drive ebi.ac.uk or reactome.org from a local test server and so
 * checks the table as a value instead of inferring it from timings.
 */
export function rateForUrl(url: string): Rate & { bucket: string } {
  const bucketKey = bucketFor(url);
  return { bucket: bucketKey, ...rateFor(bucketKey) };
}

export { GLOBAL_MAX_CONCURRENT, DEFAULT_RATE };

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface Bucket {
  active: number;
  lastStart: number;
  /** Set by a 429 or 503 with Retry-After: nothing starts before this instant. */
  cooldownUntil: number;
  queue: Waiter[];
}

const buckets = new Map<string, Bucket>();
let globalActive = 0;

/** Queue depth beyond which we stop queueing and say so (see `acquire`). */
const MAX_QUEUE_PER_BUCKET = 24;

function bucket(key: string): Bucket {
  let b = buckets.get(key);
  if (!b) {
    b = { active: 0, lastStart: 0, cooldownUntil: 0, queue: [] };
    buckets.set(key, b);
  }
  return b;
}

/** Thrown when a slot could not be had in time. Mapped to Unavailable by the caller. */
export class Throttled extends Error {
  constructor(public readonly bucketKey: string, public readonly waitedMs: number) {
    super(`throttled locally: no slot for ${bucketKey} within ${waitedMs}ms`);
    this.name = 'Throttled';
  }
}

/** When, at the earliest, this bucket may start another request. */
function readyAt(b: Bucket, rate: Rate): number {
  return Math.max(b.cooldownUntil, b.lastStart + rate.minIntervalMs);
}

function canStart(b: Bucket, rate: Rate, now: number): boolean {
  return b.active < rate.maxConcurrent && globalActive < GLOBAL_MAX_CONCURRENT && now >= readyAt(b, rate);
}

/**
 * Hand the next waiter a slot when one is due.
 *
 * Deliberately a single timer per pump rather than a poll: a queued request
 * waits on the exact instant it becomes eligible, so spacing is honoured
 * without a busy loop.
 */
function pump(key: string): void {
  const b = buckets.get(key);
  if (!b || b.queue.length === 0) return;

  const rate = rateFor(key);
  const now = Date.now();

  if (canStart(b, rate, now)) {
    const next = b.queue.shift();
    if (!next) return;
    clearTimeout(next.timer);
    b.active++;
    globalActive++;
    b.lastStart = now;
    next.resolve();
    // Another slot may also be free (maxConcurrent > 1).
    if (b.queue.length > 0) pump(key);
    return;
  }

  // Not eligible yet. If it is spacing or cooldown holding us back, wake at
  // that instant; if it is concurrency, `release` will pump us.
  const wait = readyAt(b, rate) - now;
  if (wait > 0 && b.active < rate.maxConcurrent && globalActive < GLOBAL_MAX_CONCURRENT) {
    setTimeout(() => pump(key), wait);
  }
}

export interface Slot {
  readonly bucket: string;
  readonly queuedMs: number;
  release(): void;
  /** Report what the source answered, so a refusal can pause the bucket. */
  report(status: number, retryAfter?: string | null): void;
}

/**
 * Wait for permission to make one outbound request.
 *
 * `maxWaitMs` exists so a queue can never silently spend a connector's whole
 * timeout budget: a request that cannot get a slot in time raises `Throttled`,
 * which the caller maps to `unavailable`. That is the honest state — we did
 * not ask, so we do not know — and it is emphatically not `empty`, which would
 * be §5.4 running backwards for the second time in this project's history.
 */
export async function acquire(url: string, maxWaitMs: number): Promise<Slot> {
  const key = bucketFor(url);
  const b = bucket(key);
  const rate = rateFor(key);
  const started = Date.now();

  const mkSlot = (): Slot => {
    let released = false;
    return {
      bucket: key,
      queuedMs: Date.now() - started,
      release() {
        if (released) return;
        released = true;
        b.active--;
        globalActive--;
        pump(key);
      },
      report(status: number, retryAfter?: string | null) {
        if (status !== 429 && status !== 503) return;
        // Honour Retry-After when the source sends one; Reactome does not,
        // which is why there is a floor rather than only a header read.
        const secs = retryAfter ? Number(retryAfter) : NaN;
        const fromHeader = Number.isFinite(secs) && secs > 0 ? Math.min(secs, 60) * 1000 : 0;
        const pause = Math.max(fromHeader, 2000);
        b.cooldownUntil = Math.max(b.cooldownUntil, Date.now() + pause);
        throttleEvents++;
      },
    };
  };

  const now = Date.now();
  if (b.queue.length === 0 && canStart(b, rate, now)) {
    b.active++;
    globalActive++;
    b.lastStart = now;
    return mkSlot();
  }

  // A queue this deep means the page is asking for more than the bucket can
  // deliver inside anybody's timeout. Refusing here is cheaper than accepting
  // work we know will expire, and it is visible rather than silent.
  if (b.queue.length >= MAX_QUEUE_PER_BUCKET) {
    throw new Throttled(key, 0);
  }

  await new Promise<void>((resolve, reject) => {
    const waiter: Waiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const i = b.queue.indexOf(waiter);
        if (i >= 0) b.queue.splice(i, 1);
        reject(new Throttled(key, Date.now() - started));
      }, Math.max(1, maxWaitMs)),
    };
    b.queue.push(waiter);
    pump(key);
  });

  return mkSlot();
}

let throttleEvents = 0;

/** Diagnostics only (/api/diag). Not part of the product. */
export function limiterStats() {
  return {
    globalActive,
    globalMax: GLOBAL_MAX_CONCURRENT,
    throttleEvents,
    buckets: [...buckets.entries()]
      .map(([key, b]) => ({
        bucket: key,
        active: b.active,
        queued: b.queue.length,
        cooldownMs: Math.max(0, b.cooldownUntil - Date.now()),
        rate: rateFor(key),
      }))
      .filter((b) => b.active > 0 || b.queued > 0 || b.cooldownMs > 0),
  };
}

/** Tests only. */
export function reset(): void {
  for (const b of buckets.values()) {
    for (const w of b.queue) {
      clearTimeout(w.timer);
      w.reject(new Throttled('reset', 0));
    }
  }
  buckets.clear();
  globalActive = 0;
  throttleEvents = 0;
}
