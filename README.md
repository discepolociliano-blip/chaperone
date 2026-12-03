# Chaperone

One query surface over the public molecular biology APIs. Type a gene symbol, a
variant, or an accession once; read every source on one page.

**The plan, the rules and the data-source inventory live in [PROJECT-PLAN.md](PROJECT-PLAN.md).**
This file only covers how to run it.

## Requirements

Node 20 or newer. No database, no accounts, no API keys needed.

## Run

```bash
npm install
npm run dev
```

Open http://localhost:3000.

## Optional API keys

Everything works without them. Copy the template and fill in only what you want:

```bash
cp .env.example .env.local
```

A missing key makes exactly one panel show "not configured" naming the variable.
Nothing else changes.

Keys here belong to the deployment, not to a user. Chaperone never accepts,
stores or forwards anyone's credentials for a third-party database — for
login-gated resources it links you to that database's own site
(PROJECT-PLAN.md §3.1).

## Check the upstream APIs

```bash
npm run verify:sources
```

Calls every endpoint in the inventory with a real query and prints pass/fail
with latency. Worth running when a panel misbehaves: these are third-party
services and they change. The GWAS Catalog retired its v1 API and PharmGKB's
API host stopped resolving, both caught by this script.

Two more checks need no network at all — they run against local servers so that
behaviour under load and under failure can be staged on demand:

```bash
npm run verify:absence
```

```bash
npm run verify:capacity
```

The third, `npm run verify:criteria`, checks each §7 criterion one per line and
needs `npm run dev` running in another terminal.

## Layout

| Path | What lives there |
|---|---|
| `app/api/` | Route handlers. The only code that talks to upstream APIs. |
| `components/SourceCatalogue.tsx` | The Databases tab (§11.10) — the inventory, generated from the registry and the deep-link list. |
| `lib/connectors/` | One file per data source. Identifiers in, panel data out. |
| `lib/registry.ts` | The single list of connectors. Adding a source touches this plus one new file. |
| `components/` | Rendering only. No fetching. |
| `lib/limiter.ts` | The per-operator outbound throttle (§15.1). Buckets are registrable domains, so sources sharing a host queue together. |
| `scripts/` | The endpoint verification harness. |

## Status

**Live at <https://chaperone-cyan.vercel.app>** — public, no login.

M0–M8 are done, plus the surfaces added after M8 (the filter catalogue, the
structure door, and the database inventory). M9 deployed on 2026-11-11. That
means: 18 connectors, the resolver, the rules layer (3 presets, 22 deep links,
10 suggestion rules), the interface in four tabs, and all 21 §7 criteria met —
18 machine-checked by `npm run verify:criteria`, `npm run verify:absence` and
`npm run verify:capacity`, three induced by hand.

Every licence condition is met. The HPO logo is deliberately not displayed
(§15.4, decided 2026-12-03): the HPO licence's three conditions are all met,
and the logo is something it *requests* rather than requires.

One thing is still open, in PROJECT-PLAN.md §15:

- **§15.1a a global, cross-instance rate limit.** The outbound limiter below is
  per process, so it bounds one instance rather than the deployment. Closing
  that needs a token bucket in the shared store — one extra round trip per
  outbound request — and is deliberately not built yet.

**§15.1 is built** (2026-12-01): requests are throttled per operator, and the
cache has a shared tier. Set `CHAPERONE_KV_REST_API_URL` and
`CHAPERONE_KV_REST_API_TOKEN` to switch the shared tier on — until then each
process caches alone, which is correct locally and wasteful on a deployment.
Any Upstash-compatible Redis REST endpoint works, including the one Vercel's KV
integration provisions. It fails open: a dead store degrades to the in-process
cache and shows up in the error counts at `/api/diag`.

§15.2 — whether the Vercel plan permits a public commercial deployment — needs
the owner's eyes on the billing page, not a code change.

The milestone table and the full record of what was decided and why are in
PROJECT-PLAN.md §14 and §13. **Read it before changing anything here:** the
conversations that built this project were deleted on 2026-11-25, so that
document is the only remaining record of the reasoning.
