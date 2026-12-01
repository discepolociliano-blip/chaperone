// §15.1 — outbound throttling and the shared cache, verified.
// PROJECT-PLAN.md §5.3, §5.4, §11.7, §15.1. Run: npm run verify:capacity
//
// WHY THIS IS A LOCAL-SERVER SCRIPT, like verify-absence.mjs. Everything being
// checked here is about how Chaperone behaves under load, and the only honest
// way to measure that against real sources would be to generate the load that
// §11.7 exists to prevent. So the source is a local server that can be told to
// be slow, to count its own concurrency, or to answer 429 with a Retry-After,
// and the shared cache is a local stub speaking the same REST dialect. No
// external traffic, and every branch reachable on demand.
//
// WHAT WOULD MAKE A CHECK HERE MEANINGLESS, and how each is avoided:
//
//   · A concurrency assertion passes trivially if the requests never overlap
//     in the first place. So every timing case is run a second time WITHOUT
//     the limiter — raw fetch against the same server — and the measurement
//     must report a violation there. A detector that cannot see the bad case
//     proves nothing about the good one (the lesson of criterion 10 and
//     criterion 14, both of which passed while testing nothing).
//   · A shared-cache assertion passes trivially if the value was still in the
//     process cache. So L1 is dropped between the two reads, which is what
//     standing in for a second serverless instance means, and the control runs
//     the same sequence with L2 unconfigured and must see the upstream request
//     that sharing is supposed to remove.
//   · The §5.4 case is the one that matters most: a request our own limiter
//     refused must surface as `unavailable`, never as `empty`. "We did not ask"
//     and "the source has no record" are different claims, and this project has
//     already been bitten twice by the second one arriving through a side door.

import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const C = {
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

// ── compile the modules under test ────────────────────────────────────────
const OUT = join('node_modules', '.cache', 'chaperone-capacity');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const tsc = spawnSync(
  'npx',
  [
    'tsc',
    'lib/http.ts',
    'lib/limiter.ts',
    'lib/cache.ts',
    '--target',
    'es2022',
    '--module',
    'commonjs',
    '--strict',
    '--skipLibCheck',
    '--outDir',
    OUT,
  ],
  { encoding: 'utf8' },
);
if (tsc.status !== 0) {
  console.error(C.red('could not compile the modules under test'));
  console.error(tsc.stdout || tsc.stderr);
  process.exit(1);
}
writeFileSync(join(OUT, 'package.json'), '{"type":"commonjs"}');

const require = createRequire(import.meta.url);
const abs = (m) => join(process.cwd(), OUT, m);
const http = require(abs('http.js'));
const limiter = require(abs('limiter.js'));
const cache = require(abs('cache.js'));

// ── the source under load ─────────────────────────────────────────────────
// Records, per request: when it started, and how many were in flight at that
// moment. `max` is therefore the real observed concurrency, not an average.
let inFlight = 0;
let maxInFlight = 0;
let starts = [];
let served = 0;
let nextStatus = null; // one-shot override, e.g. [429, '1']
let delayMs = 0;

const source = createServer(async (req, res) => {
  inFlight++;
  maxInFlight = Math.max(maxInFlight, inFlight);
  starts.push(Date.now());
  served++;

  if (nextStatus) {
    const [status, retryAfter] = nextStatus;
    nextStatus = null;
    inFlight--;
    res.writeHead(status, retryAfter ? { 'retry-after': retryAfter } : {});
    res.end('{}');
    return;
  }

  if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
  inFlight--;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: true, n: served }));
});

// ── the shared cache stub ─────────────────────────────────────────────────
// Upstash's REST dialect, which is what Vercel KV provisions: GET /get/<key>
// returns {result}, POST /set/<key>?EX=<seconds> stores the body.
const kv = new Map();
let kvFailing = false;

const kvServer = createServer((req, res) => {
  if (kvFailing) {
    res.writeHead(500);
    res.end('{}');
    return;
  }
  const url = new URL(req.url, 'http://x');
  const [, verb, rawKey] = url.pathname.split('/');
  const key = decodeURIComponent(rawKey ?? '');

  if (verb === 'get') {
    const hit = kv.get(key);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ result: hit ?? null }));
    return;
  }
  if (verb === 'set') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      kv.set(key, body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: 'OK' }));
    });
    return;
  }
  res.writeHead(404);
  res.end('{}');
});

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

// ── assertions ────────────────────────────────────────────────────────────
let pass = 0;
let fail = 0;

function check(label, ok, detail) {
  if (ok) {
    pass++;
    console.log(`  ${C.green('✓')} ${label}${detail ? C.dim(` — ${detail}`) : ''}`);
  } else {
    fail++;
    console.log(`  ${C.red('✗')} ${label}${detail ? C.red(` — ${detail}`) : ''}`);
  }
}

function resetMeasurement() {
  inFlight = 0;
  maxInFlight = 0;
  starts = [];
  served = 0;
  nextStatus = null;
  delayMs = 0;
  limiter.reset();
  cache.clear();
  cache.resetStats();
}

/** Largest gap-free run: the smallest interval between two consecutive starts. */
function minGap() {
  if (starts.length < 2) return Infinity;
  const sorted = [...starts].sort((a, b) => a - b);
  let min = Infinity;
  for (let i = 1; i < sorted.length; i++) min = Math.min(min, sorted[i] - sorted[i - 1]);
  return min;
}

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const port = await listen(source);
  const kvPort = await listen(kvServer);
  const base = `http://127.0.0.1:${port}`;
  const other = `http://localhost:${port}`; // a DIFFERENT bucket: different hostname
  const DEFAULT = limiter.DEFAULT_RATE;

  console.log(C.bold('\n§15.1 — outbound throttling and the shared cache\n'));

  // ── 1. the bucket is the operator, not the source ───────────────────────
  // This is the §11.7 claim: five connectors on one host were each
  // well-behaved and collectively the problem. If grouping were per source
  // (or per hostname), nothing we actually measured would be prevented.
  console.log(C.bold('1. Buckets group by operator'));
  const b = (u) => limiter.bucketFor(u);
  check(
    'www.ebi.ac.uk and alphafold.ebi.ac.uk queue together',
    b('https://www.ebi.ac.uk/x') === b('https://alphafold.ebi.ac.uk/y'),
    b('https://www.ebi.ac.uk/x'),
  );
  check(
    'data.rcsb.org and search.rcsb.org queue together',
    b('https://data.rcsb.org/x') === b('https://search.rcsb.org/y'),
    b('https://data.rcsb.org/x'),
  );
  check(
    'eutils.ncbi… and www.ncbi… queue together',
    b('https://eutils.ncbi.nlm.nih.gov/x') === b('https://www.ncbi.nlm.nih.gov/y'),
    b('https://eutils.ncbi.nlm.nih.gov/x'),
  );
  check(
    'a two-label public suffix is not mistaken for a domain',
    b('https://www.ebi.ac.uk/x') === 'ebi.ac.uk',
    `got ${b('https://www.ebi.ac.uk/x')}`,
  );
  check(
    'unrelated operators stay apart',
    new Set([
      b('https://reactome.org/a'),
      b('https://www.ebi.ac.uk/b'),
      b('https://rest.uniprot.org/c'),
      b('https://string-db.org/d'),
    ]).size === 4,
  );

  // ── 2. the rate table says which numbers are evidence ───────────────────
  console.log(C.bold('\n2. The rate table'));
  const ebi = limiter.rateForUrl('https://www.ebi.ac.uk/intact/ws/x');
  const reactome = limiter.rateForUrl('https://reactome.org/ContentService/x');
  const ncbi = limiter.rateForUrl('https://eutils.ncbi.nlm.nih.gov/entrez/x');
  check('EBI is paced more tightly than the default', ebi.minIntervalMs > DEFAULT.minIntervalMs, `${ebi.minIntervalMs}ms`);
  check('Reactome is held to one at a time', reactome.maxConcurrent === 1, `after the 2026-11-06 429`);
  check(
    'NCBI follows its own documented limit',
    process.env.NCBI_API_KEY ? ncbi.minIntervalMs <= 150 : ncbi.minIntervalMs >= 300,
    process.env.NCBI_API_KEY ? '10 req/s, key configured' : '3 req/s, keyless',
  );
  check('every rate records why it is what it is', [ebi, reactome, ncbi, DEFAULT].every((r) => r.because?.length > 20));

  // ── 3. concurrency is actually bounded ──────────────────────────────────
  console.log(C.bold('\n3. Concurrency, with a positive control'));
  resetMeasurement();
  delayMs = 120;
  await Promise.allSettled(
    Array.from({ length: 10 }, (_, i) => http.fetchJson(`${base}/a?i=${i}`, { timeoutMs: 8000 })),
  );
  const limited = maxInFlight;
  check(
    `never more than ${DEFAULT.maxConcurrent} in flight to one operator`,
    limited <= DEFAULT.maxConcurrent,
    `peak ${limited} of 10 requests`,
  );
  check('all ten still completed', served === 10, `${served} served`);

  // The control: the same ten requests, same server, no limiter. If this does
  // not exceed the cap, the measurement above was not measuring anything.
  resetMeasurement();
  delayMs = 120;
  await Promise.allSettled(Array.from({ length: 10 }, (_, i) => fetch(`${base}/raw?i=${i}`)));
  check(
    'the measurement can see a violation (raw fetch, no limiter)',
    maxInFlight > DEFAULT.maxConcurrent,
    `peak ${maxInFlight} — so the ${limited} above is the limiter, not the test`,
  );

  // ── 4. spacing between starts ───────────────────────────────────────────
  console.log(C.bold('\n4. Spacing'));
  resetMeasurement();
  delayMs = 0;
  await Promise.allSettled(
    Array.from({ length: 6 }, (_, i) => http.fetchJson(`${base}/b?i=${i}`, { timeoutMs: 8000 })),
  );
  // One tick of tolerance: timers fire on or after their deadline, and the
  // assertion is about etiquette, not about millisecond precision.
  const gap = minGap();
  check(
    `starts are at least ${DEFAULT.minIntervalMs}ms apart`,
    gap >= DEFAULT.minIntervalMs - 15,
    `smallest gap ${gap === Infinity ? 'n/a' : `${gap}ms`}`,
  );

  // ── 5. independent operators are not serialised against each other ──────
  console.log(C.bold('\n5. Independence'));
  resetMeasurement();
  delayMs = 150;
  const t0 = Date.now();
  await Promise.allSettled([
    http.fetchJson(`${base}/c?i=1`, { timeoutMs: 8000 }),
    http.fetchJson(`${base}/c?i=2`, { timeoutMs: 8000 }),
    http.fetchJson(`${other}/c?i=3`, { timeoutMs: 8000 }),
    http.fetchJson(`${other}/c?i=4`, { timeoutMs: 8000 }),
  ]);
  const elapsed = Date.now() - t0;
  check(
    'two operators run in parallel, not one after the other',
    elapsed < 4 * 150,
    `${elapsed}ms for 4 × 150ms across 2 buckets`,
  );

  // ── 6. a refusal pauses the bucket ──────────────────────────────────────
  // Two separate behaviours, and the first version of this case conflated
  // them: a floor applies to every refusal, and a longer Retry-After is
  // obeyed on top of it. Checking only a 1-second header proved the floor and
  // left the header-reading code untested, which is the shape of a check that
  // passes for the wrong reason.
  console.log(C.bold('\n6. A 429 pauses the whole bucket'));

  resetMeasurement();
  nextStatus = [429, null]; // Reactome's case: a 429 with no Retry-After at all
  await http.fetchJson(`${base}/d?i=1`, { timeoutMs: 20000 }).catch(() => {});
  let afterRefusal = Date.now();
  await http.fetchJson(`${base}/d?i=2`, { timeoutMs: 20000 }).catch(() => {});
  let waited = Date.now() - afterRefusal;
  check('a bare 429 still pauses the bucket', waited >= 1900, `next request waited ${waited}ms`);

  resetMeasurement();
  nextStatus = [429, '4']; // longer than the floor, so only the header explains it
  await http.fetchJson(`${base}/d2?i=1`, { timeoutMs: 20000 }).catch(() => {});
  afterRefusal = Date.now();
  await http.fetchJson(`${base}/d2?i=2`, { timeoutMs: 20000 }).catch(() => {});
  waited = Date.now() - afterRefusal;
  check(
    'a Retry-After longer than the floor is obeyed',
    waited >= 3900,
    `asked for 4s, waited ${waited}ms — the floor alone would have been 2s`,
  );
  check('the pause is recorded', limiter.limiterStats().throttleEvents >= 1);

  // ── 7. §5.4 — a request we never sent is never an absence ───────────────
  // The one that matters. A connector whose request our own queue refused
  // must report `unavailable`. Reporting `empty` would mean a panel claiming a
  // source has no record of something we never asked it about.
  console.log(C.bold('\n7. Throttled is unavailable, never empty'));
  resetMeasurement();
  delayMs = 900; // slower than the queue budget allows anyone to wait
  const outcomes = await Promise.allSettled(
    Array.from({ length: 12 }, (_, i) =>
      // timeoutMs 600 → queue budget 300ms, so most of these cannot get a slot
      http.fetchJson(`${base}/e?i=${i}`, { timeoutMs: 600, emptyOn: [404] }),
    ),
  );
  const rejections = outcomes.filter((o) => o.status === 'rejected').map((o) => o.reason);
  const throttledOnes = rejections.filter((e) => /throttled locally/.test(e?.message ?? ''));
  check('some requests were refused a slot', throttledOnes.length > 0, `${throttledOnes.length} of 12`);
  check(
    'every refusal is Unavailable',
    throttledOnes.every((e) => e instanceof http.Unavailable),
    throttledOnes.length ? 'all of them' : 'none to check',
  );
  check(
    'not one refusal became NoEntry',
    rejections.every((e) => !(e instanceof http.NoEntry)),
    'an unasked question has no answer',
  );

  // ── 8. the shared cache crosses instances ───────────────────────────────
  console.log(C.bold('\n8. The shared cache'));
  process.env.CHAPERONE_KV_REST_API_URL = `http://127.0.0.1:${kvPort}`;
  process.env.CHAPERONE_KV_REST_API_TOKEN = 'test-token';
  resetMeasurement();
  kv.clear();
  kvFailing = false;

  const before = http.outboundAttemptCount();
  const first = await http.fetchJson(`${base}/f?x=1`, { timeoutMs: 8000 });
  await settle(); // the L2 write is deliberately not awaited by set()
  check('the first lookup went upstream', http.outboundAttemptCount() === before + 1);
  check('it was written to the shared store', kv.size === 1, `${kv.size} key`);

  // Standing in for a second serverless instance: same shared store, empty
  // process cache.
  cache.clearLocalOnly();
  const mid = http.outboundAttemptCount();
  const second = await http.fetchJson(`${base}/f?x=1`, { timeoutMs: 8000 });
  check(
    'a second instance makes ZERO upstream requests',
    http.outboundAttemptCount() === mid,
    `criterion 12, across instances`,
  );
  check('it is reported as cached', second.cached === true);
  check(
    'and carries the ORIGINAL fetch time, not now',
    second.fetchedAt === first.fetchedAt,
    `§5.4 — a value another instance fetched is as old as that fetch`,
  );

  // The control: with no shared store, the same sequence must go upstream
  // again. Otherwise the three checks above would pass on an L1 that was
  // never actually cleared.
  delete process.env.CHAPERONE_KV_REST_API_URL;
  delete process.env.CHAPERONE_KV_REST_API_TOKEN;
  resetMeasurement();
  await http.fetchJson(`${base}/g?x=1`, { timeoutMs: 8000 });
  cache.clearLocalOnly();
  const unshared = http.outboundAttemptCount();
  await http.fetchJson(`${base}/g?x=1`, { timeoutMs: 8000 });
  check(
    'the test can see the absence of sharing (control)',
    http.outboundAttemptCount() === unshared + 1,
    'unconfigured → the second instance pays the request',
  );

  // ── 9. the shared cache fails open ──────────────────────────────────────
  console.log(C.bold('\n9. A broken shared cache breaks nothing'));
  process.env.CHAPERONE_KV_REST_API_URL = `http://127.0.0.1:${kvPort}`;
  process.env.CHAPERONE_KV_REST_API_TOKEN = 'test-token';
  resetMeasurement();
  kv.clear();
  kvFailing = true;

  let ok = true;
  let err = null;
  try {
    const r = await http.fetchJson(`${base}/h?x=1`, { timeoutMs: 8000 });
    ok = r.json?.ok === true;
  } catch (e) {
    ok = false;
    err = e;
  }
  check('the lookup still succeeds', ok, err ? String(err.message) : 'degraded to the in-process cache');
  await settle();
  const s = cache.stats();
  check('the failure is counted, not swallowed', s.shared.errors > 0, `${s.shared.errors} errors`);
  check('and the last one is readable at /api/diag', Boolean(s.shared.lastError), s.shared.lastError ?? '');
  kvFailing = false;

  // ── done ────────────────────────────────────────────────────────────────
  console.log(
    `\n${fail === 0 ? C.green(C.bold(`${pass}/${pass + fail} passing`)) : C.red(C.bold(`${fail} FAILED, ${pass} passing`))}\n`,
  );

  if (fail === 0) {
    console.log(
      C.dim(
        'What this does NOT establish: the limiter is per process. On a serverless\n' +
          'deployment each instance has its own, so this bounds one instance and is not\n' +
          'a global rate limit. §15.1a records that gap and what closing it would cost.\n',
      ),
    );
  }

  limiter.reset();
  source.close();
  kvServer.close();
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => {
  console.error(C.red(`harness failed: ${e?.stack ?? e}`));
  source.close();
  kvServer.close();
  process.exit(1);
});
