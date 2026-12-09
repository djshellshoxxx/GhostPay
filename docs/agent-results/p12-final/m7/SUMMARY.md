# GP-P12-FINAL M7: stress, reliability and soak (unit U4)

## M5 recheck corrections (2026-12-09, independent U4 recheck + review R4-09)

The recheck re-ran the negative control, a small campaign and a short soak from the committed runner and re-aggregated the committed
checkpoints. It confirmed every headline safety number (0 violations, 0 deadlocks, 0 unexpected errors, 128 lost acks exactly attributed,
194 final checks) and verdict ACCEPT_WITH_NOTES. Corrections to this report:
- **Outcome units.** The original runner counted an import's outcome once per key (4 receipts + 2 records = 6), so `okOps` and some
  conflict counts below mix units. Corrected: S6 ok operations are about 17,243 (not 18,438); the S6 outcome table sums to 43,804 against
  39,914 operations for the same reason; S2-A "564 of 1,020 ops surfaced changed-in-another-tab" is 464 operations; the S2 import figure
  "120/156" is 20 of 26 operations (77%). The `executed_cases` figure 65,324 is an undercount (it omits S2-B, S5 mutants, junk and
  envelopes), not an inflation. The safety oracle is per key and is unaffected.
- **Runner fixes** (`scripts/p12-final/stress/engine.mjs`, `run.mjs`): outcomes are now counted once per operation; an unclassified error
  is recorded as an `unexpected-error` violation (previously only listed); `run.mjs` sets exit code 1 when the run-end total of violations,
  stage errors and deadlocks is non-zero. Check run after the change (`--stages S2,S6 --s2 15 --s2b 5 --s6 45`, scratch directory):
  exit 0, 0 violations, import outcomes now single-counted; negative control still detects (5 dropped acked writes, 14 data-loss
  violations). The exit-1 path is verified by inspection only.
- **Lint reason.** `eslint.config.js` ignores `**/*.mjs` (not `scripts/**`); the files were not linted either way.
- **F-M7-1** is wider than reported: a throwing getter on a field `ux-receipts` reads (e.g. `v`) and a throwing `getPrototypeOf` trap
  (`parse.ts:48`) also reject instead of resolving `invalid`. Still nit/info (no JSON input reaches it). Ledger P12F-025.
- **F-M7-3** downgraded to PLAUSIBLE for the memory part: the 625 MB peak is a 100 ms `heapUsed` sample including uncollected garbage and
  harness allocations, not the vault's live set. The latency figures stand. Ledger P12F-027.
- `commitWhileSessionDown` tests the guard wiring into `compareAndSwap` (RP:728-729, 864), not real IndexedDB transaction timing.

Scope: the ux-vault reconciliation vault (`createReconciliationApi().ReconciliationVault`, built `packages/ux-vault/dist`), `verifyReceipt` from `packages/invoice-schema/dist` and `packages/ux-receipts/dist`. Synthetic keys and data only (seller key id `aaaa...`, vault key fill 7, signing key fill 9). No source, dependency or contract file was changed.

## Result

No correctness failure in any stage: 0 data loss, 0 resurrected or phantom keys, 0 duplicates, 0 cap breaches, 0 cross-scope or wrong-key acceptance, 0 commits while the session guard was down, 0 deadlocks (120 s per-op watchdog). Three findings (all low or informational, none a data-integrity defect) are listed at the end. Evidence is JSONL under `checkpoints/` (appended per stage and per soak epoch).

| Run | Stages | Wall | Ops | Violations | Checkpoint |
|---|---|---|---|---|---|
| `campaign-S1-S5` | S1..S5 staged | 540 s (S1 221, S2 121, S3 91, S4 67, S5 40) | 25,410 | 0 | `checkpoints/campaign-S1-S5.jsonl` |
| `soak-S6` | S6 soak | **1,502 s actually achieved (25.0 min)** (97 epochs; configured 1,500 s) | 39,914 | 0 | `checkpoints/soak-S6.jsonl` |
| `negative-control` | harness self-check | 12 s | n/a | 18 detected (expected, see below) | `checkpoints/negative-control.out` |

Campaign and soak ran sequentially in one background `nohup sh -c` chain (soak started after the campaign ended); the 12 s negative control overlapped soak epoch 0 only.

## Commands and seeds (exact)

```
# from repo root, Node v22.23.5, 4 cores, 16 GB
node --expose-gc scripts/p12-final/stress/run.mjs --run campaign-S1-S5 --seed 20261209 --stages S1,S2,S3,S4,S5 \
  --s1-cycles 5 --s1-batch 25 --s1-ramp 100 --s2 90 --s2b 30 --s3 90 --s4 60
node --expose-gc scripts/p12-final/stress/run.mjs --run soak-S6 --seed 20261209 --stages S6 \
  --s6 1500 --s6-epoch 15 --s6-wipe 5
node scripts/p12-final/stress/negative-control.mjs
node scripts/p12-final/stress/summarize.mjs docs/agent-results/p12-final/m7/checkpoints/<run>.jsonl   # renders tables
```

Seeds: base 20261209. Stage seeds are base+1..+6 (workload RNG per worker `seed*1000 + worker*7919 + epoch*104729`; chaos RNG `seed*31+5+epoch`; store jitter and failure injection have their own seeds; fast-check seed for S5 junk is 20261215, numRuns 30000). Seeds fix the operation sequences and injected faults, not the thread-pool/event-loop interleavings of WebCrypto, so a rerun reproduces workload shape but not the exact schedule.

## Method

- Engine (`engine.mjs`): 3-4 simulated tabs, each a `ReconciliationVault` over a shared in-memory CAS store (`CasStore`, byte budget, abort / lost-ack / quota injection, seeded jitter, per-handle view). 2 workers per tab. Each worker exclusively owns a key partition (receipt index `i%W==w`, record index `n%W==w`) so a per-key model is exact even with random interleavings.
- Commit attribution: every operation runs in an `AsyncLocalStorage` context; the store counts that operation's own commits. A thrown error with commits>0 (lost ack, post-commit guard) is modelled as applied, commits==0 as not applied. This makes the model exact (no "either" slack), so lost updates are detectable in real time: owners re-read their keys (`read`, `exportReceipts`, `exportEnc` via a scratch import) mid-run and again, quiesced, with a clean handle at the end (`verifyFinal`).
- Final check per scope: every definite key present, every definite-absent key absent, no unknown/foreign key, no duplicate signature/record id, counts at or below caps, export then import round trip lossless.
- Harness validation: `negative-control.mjs` silently drops every 50th acknowledged write; the engine flagged 18 `data-loss` violations (4 dropped writes), so the model can fail.
- Operation mix (weights): archive 30, remove 14, saveRec 16, read 8, exportReceipts 3, exportEnc 2, import (preview then activate, 4 receipts + 2 records) 3, crossScope archive 1 (must be rejected), wrongKey archive 1 (must be rejected).

## Per-stage metrics

Latency in ms. Heap = `heapUsed` after forced GC at start / end, and sampled peak (100 ms interval). CPU = process user+sys over the stage (includes WebCrypto thread-pool time).

| Stage | wall s | ops | heap MB start / end / peak | CPU s | failure / conflict | duplicates | data loss | deadlocks | recovery vs model |
|---|---|---|---|---|---|---|---|---|---|
| S1 caps + cycles | 221.2 | 470 | 18.9 / 20.1 / **625.1** | 232.6 | 0 CAS conflicts, 0 failures | 0 | 0 | 0 | exact; 5 export/import cycles at 500 receipts + 2000 records |
| S2 concurrent tabs (A: 4 tabs x 2 workers, 90 s; B: 4 tabs shared keys, 30 s) | 120.8 | 1,020 (A) + 2,482 (B) | 20.1 / 21.0 / 77.6 | 127.0 | A: 354 commits vs 2,116 CAS conflicts; 564 of 1,020 ops surfaced "changed in another tab". B: 38.7% (960/2,482) surfaced | 0 | 0 | 0 | A exact; B final state equals commit-log replay |
| S3 session switch / lock-unlock (3 tabs x 2, 2 scopes, 90 s) | 90.8 | 3,038 | 21.0 / 21.3 / 54.2 | 96.0 | 673 commits, 691 CAS conflicts; most failed ops are stale/locked/session-switched | 0 | 0 | 0 | exact; 427 session flips, 392 lock probes (all 392 rejected), 189 scope switches, 0 commits while session down |
| S4 storage exhaustion + interrupted ops (60 s + 3 quota rounds) | 66.8 | 882 | 21.3 / 21.3 / 78.1 | 68.7 | 144 quota refusals, 61 aborts, 8 lost acks (injected 4% abort + 4% lost ack; budget 250,000 chars) | 0 | 0 | 0 | exact; lost-ack writes counted as applied |
| S5 verification + malformed | 39.8 | 20,000 valid + 20,000 mutants + 30,000 junk + 3,000 envelopes | 21.3 / 21.9 / 78.0 | 39.9 | see below | n/a | n/a | 0 | store byte-identical after 3,000 rejected imports |
| S6 soak (25.0 min) | 1,502.0 | 39,914 (18,438 ok) | 18.9 / 21.4 / 82.3 | 1,547.1 | 12,485 commits, 18,058 CAS conflicts, 308 aborts, 128 lost acks | 0 | 0 | 0 | 194 quiesced model checks (97 epochs x 2 scopes), 19 store wipes, 0 violations |

### Latency (p50 / p95 / max ms)

| Stage | operation (n) |
|---|---|
| S1 at caps (3,883,695 stored chars) | remove (125) 660 / 815 / 1,218; archive (125) 649 / 850 / 932; exportReceipts (5) 1,332 / 1,580 / 1,580; exportEncrypted (5) 444 / 448 / 448; previewImport (10) 835 / 1,148 / 1,148; activateImport (10) 1,090 / 1,258 / 1,258. Ramp: one archive+save pair costs 18 ms at 25 items, 36 at 50, 54 at 75, 75 at 100 (linear in document size) |
| S2 A | archive (380) 595 / 1,875 / 2,816; remove (164) 526 / 1,836 / 2,744; saveRec (248) 688 / 1,934 / 2,657; read (118) 84 / 245 / 516; exportReceipts (47) 323 / 653 / 942; exportEnc (21) 618 / 1,096 / 1,098; import (26) 2,851 / 4,715 / 4,738. B: 31 / 101 / 156 (small documents) |
| S3 | archive (1,168) 86 / 535 / 1,196; remove (554) 67 / 501 / 1,128; saveRec (581) 88 / 467 / 1,449; read (338) 43 / 151 / 607; import (118) 808 / 1,756 / 2,539; crossScope (41) 1.8 / 2.7 / 4.7; wrongKey (45) 48 / 143 / 438 |
| S4 | archive (352) 281 / 1,017 / 2,035; remove (167) 320 / 1,041 / 1,352; saveRec (160) 279 / 957 / 1,470; import (33) 1,790 / 2,552 / 2,684 |
| S5 | `invoice-schema` verifyReceipt valid: 664/s, 1.46 / 1.81 / 5.23 (n=20,000); mutants 0.01 / 1.56 / 7.63; vault malformed import 0.08 / 0.57 / 8.9 (n=3,000) |
| S6 (weighted over 97 epochs) | archive (15,333) 133 / 585 / 2,372; remove (7,242) 129 / 593 / 2,275; saveRec (8,294) 131 / 573 / 2,774; read (3,982) 62 / 190 / 658; exportReceipts (1,485) 298 / 487 / 1,525; exportEnc (996) 294 / 616 / 1,608; import (1,570) 855 / 1,587 / 3,346 |

### Stored bytes growth

- S1: ciphertext at both caps is 3,883,695 chars (limit 8,000,000). Five cycles of remove 25 / archive 25 / export / import into a fresh vault / second hop / self-import left stored bytes at exactly 3,883,695 each cycle (spread 0.00%); `clearReceipts` + `clearRecords` returned the store to 563 chars (no residue). Receipt cap rejected the 501st with `error.reconciliationVault.receiptCapacity` and the 2001st record with `invalidReconciliationDocumentOrRecordLimit`; neither wrote.
- S2: peak 390,769. S3: 646,038. S4 peak 249,079 (budget 250,000). S6: store bytes 287,866..708,852, bounded by the 5-epoch wipe (19 wipes), no unbounded growth.
- S4 quota rounds (3x): a record save is refused at 181 records (`QuotaExceededError`), the store value is byte-identical to before the refusal, readState count equals 181, and after `clearRecords` writes succeed again. A receipt archive while at quota is also refused; writable again after freeing.

### Outcome accounting (S6, 39,914 ops)

ok 18,438; refused or not applied with exact attribution: conflict 1,764, aborted 353, expected-reject (cross-scope, wrong key) 1,012, session-guard/lock/stale (ambiguous label, but commits==0 verified) 22,089; applied despite thrown error (lost ack) 148. Unexpected error classes: 0. The high failure share in S3/S6 is the intended chaos (lock or session flip every <=150 ms), not product failure.

### S5 detail

- `invoice-schema.verifyReceipt`: 20,000 valid verifications all true; 20,000 seeded mutants (10 kinds: hex flip, case change, field drop, extra field, type change, amount, chainId, issuedAt, `__proto__` own key, signature swap) all rejected, 0 throws. fast-check (`fc.anything`, `fc.object`, `fc.jsonValue`, `fc.string`; seed 20261215, 30,000 runs) against `invoice-schema.verifyReceipt` and `ux-receipts.verifyReceipt`: 0 throws, 0 accepted.
- 12 hostile structures (cyclic, throwing getter, 2 MB string, depth 5000, inherited signature, array, symbol, bigint, function, Date, null-prototype valid receipt): `invoice-schema` never throws or mis-accepts (null-prototype copy of a valid receipt correctly verifies). `ux-receipts.verifyReceipt` returns `invalid` for all but a Proxy with throwing `ownKeys` (finding F-M7-1).
- Vault import: 3,000 malformed envelopes (bit flips in text, ciphertext, iv, salt; truncation; foreign chainId; random Unicode; JSON of wrong shape; `__proto__`; trailing junk) plus an 8,000,010-char text: 2,913 rejected with `PortableVaultError`, oversize rejected, 87 accepted all being the byte-identical export with only trailing whitespace; 0 non-user-facing error classes; store unchanged; vault still usable.

## Limits of this evidence

- Node in-memory CAS store, not browser IndexedDB: no transaction commit latency, no real storage quota, no cross-process or cross-tab event ordering, no `BroadcastChannel`/lock interplay. Real-browser stress is U5.
- Simulated tabs are separate handles in one event loop, so true parallel JS is not exercised; WebCrypto runs on the libuv thread pool.
- Heap and latency are Node/V8 on 4 shared cores; latency numbers at caps are dominated by whole-document decrypt, validate, re-encrypt per operation.
- Caps (500 receipts, 2000 records) were reached by sealing a synthetic v3 document with the vault key (`sealDocument`), after a 100-item organic ramp; an organic ramp to 2000 records is O(n^2) and was not run. The vault then reads, validates and rewrites it normally.
- Invoice registrations (cap 500) and reorg invalidation (`invalidateFrom`, tombstones, cutoff) are not stressed here.
- Lint: `eslint --config eslint.config.js` ignores `scripts/**` (warning "File ignored"), and `--no-ignore` fails with "not found by the project service". Files were instead checked with `node --check` and exercised by the runs. No `.ts` files were added.
- A local `smoke*` set of checkpoints from tuning runs was deleted; only the two campaign runs and the negative control remain.

## Findings (owner-aware, none fixed here)

1. **F-M7-1, nit, owner C10 #898 (`packages/ux-receipts/src/parse.ts:77`, reached from `verify.ts` `verifyReceipt`)**: `verifyReceipt` documents that failures degrade, but a hostile object whose `ownKeys` trap throws escapes as an exception. Input `await verifyReceipt(new Proxy({}, { ownKeys() { throw new Error('keys'); } }))`. Expected `{ verdict: 'invalid', ... }` (as for a throwing getter, which is handled). Actual: rejects with `Error: keys` from `Object.keys(r)`. Not reachable from JSON/text input; only from in-process hostile objects.
2. **F-M7-2, informational, owner #873 `packages/ux-vault/src/reconciliation-portable.ts:857` (`change()` retries `attempt < 4`)**: under 8 concurrent writers on one scope with ~0.6 s operations, 39-77% of operations surfaced `reconciliationDataChangedInAnotherTab...` (S2 A: archive 217 of 380 attempted, import 120 of 156 conflicted; S2 B tight loop: 38.7%). No data loss and no partial write (all conflicts exact `notcommitted`), but starvation of large writes (imports) is likely with 3+ active tabs. Expected behaviour is spec-defined; flagged as UX/reliability risk only.
3. **F-M7-3, informational, owner #873 same file**: at both caps every mutation rewrites a 3.9 MB ciphertext: p50 about 650 ms per archive/remove, 1.1 s per import activation, peak Node heap 625 MB during S1 (about 28x the idle heap). On a low-memory browser tab this is the likeliest real-world stress failure; U5 should measure it in Chromium.

Files: `scripts/p12-final/stress/{lib,engine,run,summarize,args,negative-control}.mjs`, `docs/agent-results/p12-final/m7/SUMMARY.md`, `docs/agent-results/p12-final/m7/checkpoints/{campaign-S1-S5,soak-S6}.{jsonl,log}`, `checkpoints/negative-control.out`.
