# P12 vault record store: real-browser QA

Scope: `EncryptedAtomicRecordStore` + `IndexedDbCasBackend` + `DurableReplayStore` + `DurableReceiptIssuanceRegistry`
in real browsers. Synthetic keys only (root key = deterministic test bytes from the runner). Library code in `src/` untouched.

## Run

```bash
npm ci --ignore-scripts
node packages/selective-disclosure/scripts/browser-qa/run.mjs [--engines=chromium,firefox,webkit] [--out=res.json]
```

- Bundles `scripts/browser-qa/harness-entry.ts` with `rolldown` (transitive dep of vite, no new dep), serves on 127.0.0.1
  (one origin), drives Playwright. Exits non-zero on any failure; prints JSON summary.
- Playwright resolved from the global install first (matches preinstalled browser revisions); falls back to the repo copy
  (1.64.1 expects newer browser builds than `/opt/pw-browsers` holds).
- Scripts live outside `src/`: not linted by `npm run lint -w packages/selective-disclosure`, not in `tsconfig.json`
  include. Lint and typecheck verified still green.

## Engines

| Engine | Result |
|---|---|
| chromium 158.0.8127.88 (headless shell) | ran |
| firefox | not installed (`/opt/pw-browsers` has chromium only); launch fails, runner records skip |
| webkit | not installed; same |

Cross-engine behaviour (Firefox, Safari IDB quirks) is UNTESTED.

## Results (chromium)

| # | Scenario | Result | Numbers |
|---|---|---|---|
| 1 | 2 tabs, 300 rounds simultaneous CAS same key | PASS | 300/300 rounds exactly one winner, final value = winner's in both tabs; wins A/B 178/122 (run 2; 232/68 run 1) |
| 2 | Replay, 200 keys x 4 tabs, 20-way concurrency per tab | PASS | 200 consumed, 600 already-consumed, 0 unavailable. After closing all pages, new page: 200/200 already-consumed |
| 3 | Registry issued/exported, 2 tabs + 50 contested addrs | PASS | 100 issued-only, 100 exported-only recorded; each contested addr exactly one winner (opposite side told already-*); all survive reload with same verdicts |
| 4 | Tamper (flip 1 bit at byte 0, 3, 40, 200, last) | PASS | get/CAS(expected value)/CAS(null) all throw `RECORD_STORE_CORRUPT`; raw blob bytes identical after |
| 5 | Sweep: 5000 replay (bounds 1001..2000) + 500 registry + 20 corrupt, sweep at 1500 | PASS | deleted 2490 (= expected, boundary bound==now deleted), kept 2990, skipped 20; sweep ~3.8-5.1 s; 2nd sweep deleted 0 (~1.0-1.5 s); limit=100 rejected; IDB count 5500 -> 3010; live key still already-consumed, swept key consumable again. Seeding 5500 records via 2 tabs ~5-7 s |
| 6 | 2000 sequential CAS | PASS | ms/op p50 0.7, p95 1.5 (run 1: 3.4), p99 3.8, max 8.3; 2000 ops in ~1.6-2.2 s. Blob length for 60 values of length 0..177: all 285 bytes |
| 7 | versionchange | FAIL (finding below) | no hang; recovery does not happen |
| 8 | Quota | SKIPPED | no portable way to shrink quota in Playwright; `QuotaExceededError` path untested |

Contention note (2): with 4 tabs no `unavailable` appeared, but `DurableReplayStore.consume` caps at 4 CAS attempts, so heavier
contention could return `unavailable` (fail closed, never a double consume). Not observed.

## Finding: backend never recovers after another tab upgrades the DB version (scenario 7a)

Repro (scenario 7a): tab A uses the backend (opens v1). Tab B runs `indexedDB.open(sameName, 2)`.
A's `onversionchange` closes its connection and clears `dbPromise` (`src/idbCasBackend.ts:79-82`). Next A call re-runs
`db()` which opens with the hardcoded `DB_VERSION = 1` (`src/idbCasBackend.ts:25`, used at `:60`); the browser answers
`VersionError` (`open.onerror`, `:93-95`) and the backend rejects `IndexedDB unavailable`. Every later call repeats it:
`get`, `compareAndSwap`, `keys` all rejected until page reload (and still after reload while code stays at v1).
Probe in run: raw `indexedDB.open(db, 1)` on the v2 DB = `VersionError`. No hang.

Impact: fail closed (consumers return `unavailable` / throw), so no safety break, but the store is permanently dead for that
profile once any newer-schema code (a future release, or a stale tab) has upgraded the DB. Also the error is generic, hiding
the cause. Possible fixes (not applied): open without a version argument (use the existing version) and verify the
`records` store exists, or surface a distinct error for `VersionError`. Pick consciously: opening unversioned also
needs a plan for a schema where `records` is missing.

Related observation (7b, not a failure): if another tab calls `deleteDatabase` (user clears site data), tab A's next `get`
returns `null` and `compareAndSwap(null, ...)` succeeds on a freshly recreated empty DB. The replay/registry marks are
silently gone with no signal. Inherent to browser storage clearing; worth a line in the threat notes (replay protection
resets when site data is cleared).

## Limits

- Chromium only; headless; Playwright non-persistent contexts (storage lives for the context, so "reload" = close pages and
  open new ones in the same context, not a browser restart). Browser restart durability NOT tested.
- Strict-durability fsync behaviour under power loss not testable here.
- "Simultaneous" CAS relies on two `page.evaluate` calls dispatched together; real interleaving varied (win ratios differ per run).
- Timings are from a shared sandbox VM, indicative only.
- Fixed clock per tab (`setNow`), no real time passing.

## Re-run after review fixes (2026-12-10, lead)

Head after `e694968ce` (F-01 Buffer copy, F-02 VersionError diagnostic) plus lead fixes F-03 (sweep refuses a millisecond
clock) and F-04 (sweep skips foreign storage keys). Scenario 7 criteria changed to the intended policy: after another
tab upgrades the database, code that knows schema v1 must refuse without hanging and name the cause; it must not reopen
a newer schema (same rule as `apps/web/src/lib/idbStore.ts`). Recovery without reload is not a goal.

Command: `node packages/selective-disclosure/scripts/browser-qa/run.mjs --engines=chromium`, exit 0. Chromium
158.0.8127.88: s1-s7 pass, s8 skipped (quota). Scenario 7a every call rejects with
`IndexedDB record store: upgraded by a newer version; reload`; 7b (database deleted by another tab) recreates an empty
store, recorded as a DESIGN.md residual. Firefox and WebKit were not run (not installed here).
