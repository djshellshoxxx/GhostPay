# P12 vault record store: security review

Scope: `git diff ff5588a69..HEAD -- packages/selective-disclosure` (vaultRecordStore.ts, idbCasBackend.ts, tests, DESIGN.md
sec 7). Dormant library code. Method: ToB differential-review + sharp-edges + zeroize-audit passes scoped to the diff;
fp-check (each finding has a concrete scenario). The ToB insecure-defaults plugin has no skills directory here, so it was
not run (no key/config defaults exist in the diff beyond the fixed default DB name, covered by F-05).
ADR check: ADR-0004 bans extra crypto *libraries*; ADR-0005 already mandates platform Web Crypto AES-GCM and
`ux-vault/envelope.ts` uses `crypto.subtle`. WebCrypto here is allowed. fake-indexeddb 6.2.9 is dev-only, pinned, in THIRD_PARTY.md and the lockfile.
zeroize: root key copy is lent by `useAsync` and wiped; derived keys are non-extractable CryptoKeys; decrypted `plain`
(registry/replay marks, non-secret) is not wiped (acceptable, F-09).

## Findings

| id | sev | where | scenario | status |
|---|---|---|---|---|
| F-01 | Low (bug) | idbCasBackend.ts compareAndSwap (`nxt.slice().buffer`) | Caller passes a small Node `Buffer`: `Buffer.slice()` is a view of the 8 KiB shared pool, so `.buffer` is the whole pool. IDB stores 8192 bytes of unrelated process memory and the record becomes permanently unreadable (`oversize record`). Browser `Uint8Array` unaffected; the store itself passes plain Uint8Array. | FIXED, test fails first |
| F-02 | Low (bug, QA) | idbCasBackend.ts open.onerror | DB upgraded to v2 by another tab/build: every open(name,1) fails with generic "unavailable" forever. Refusal is correct (old writer must not reopen). | FIXED (diagnostic only: distinct message `upgraded by a newer version; reload`), test fails first |
| F-03 | Medium (sharp edge, design) | vaultRecordStore.ts sweepExpiredReplayRecords | `nowSec` is only checked to be a safe integer. Passing `Date.now()` (ms) makes every replay bound `<= nowSec`, so one sweep deletes ALL replay marks and re-opens replay. Suggest rejecting `nowSec` above a sane ceiling (e.g. year 2200 in seconds) or taking a clock callback shared with `DurableReplayStore`. | FIXED by lead: `nowSec > 2^32 - 1` is `BAD_INPUT` (test "refuses a millisecond clock (F-03)") |
| F-04 | Low (design) | sweepExpiredReplayRecords + IdbBackend | Any foreign string key in the DB (not `sdr1.` prefix, or length over 64) makes `backend.get` throw, so sweep aborts every time (sweep DoS; consume/get unaffected). Needs same-origin write, so XSS-class. Suggest sweep treat non-`sdr1.` keys as skipped. | FIXED by lead (sweep half): keys not matching `^sdr1\.[A-Za-z0-9_-]{43}$` count as `skipped` and are never read (test "skips storage keys that are not this format (F-04)"). Non-string IDB keys still make `IndexedDbCasBackend.keys` reject. |
| F-05 | Low (design) | idbCasBackend.ts default dbName | Fixed default DB name shared by all profiles; isolation relies on `namespace`. Other namespaces' records count toward sweep `limit` (limit-exceeded makes sweep refuse for all). Document: use per-account dbName or a limit with headroom. | REPORTED |
| F-06 | Low (residual) | idbCasBackend.ts | `deleteDatabase` or clear-site-data from another tab silently wipes all replay and registry marks; the tab then writes into a fresh empty DB. Not detectable by this layer. | DOCUMENTED (DESIGN.md sec 7 residuals) |
| F-07 | Info | sweep | Sweep clock must equal the replay store clock; skew ahead of another tab can delete a mark that tab still treats live. Already documented MUST. | none |
| F-08 | Info | encode | Random 96-bit IV under one AES key per namespace, no rotation; bound 2^32 writes, far beyond expected use. Already documented. | none |
| F-09 | Info | encode/decode | Decrypted plaintext buffers are not zeroed; contents are replay/registry marks, not key material. | accepted |
| F-10 | Info | create() | If `crypto.subtle` is undefined (insecure context) a raw TypeError escapes instead of a typed error. No secret in it. | accepted |

Checked and dropped as false positives: HKDF/AAD ambiguity with NUL in namespace (storage key is fixed length and NUL-free,
so AAD parse is unambiguous); onerror+onabort double reject (second settle is a no-op); InvalidStateError on closed db
(onversionchange/onclose clear the cached promise synchronously, next call reopens); CAS TOCTOU between get and swap
(swap compares exact old bytes inside one readwrite tx); minimum-length / alignment checks (defense in depth, see M17/M18).

## Mutation testing (hand mutants, script: apply one text change, run 3 test files, restore)

Command: `cd packages/selective-disclosure && npx vitest run src/vaultRecordStore.test.ts src/idbCasBackend.test.ts src/vaultRecordStore.fuzz.test.ts --coverage=false`

| mutant | first run | after new tests |
|---|---|---|
| M01 drop storage key from AAD | killed | killed |
| M02 drop namespace from AAD | killed | killed |
| M03 drop embedded-key check (get) | killed | killed |
| M04 drop HMAC/slot check (sweep) | SURVIVED | killed (new test) |
| M05 sweep `bound > now` to `>=` | killed | killed |
| M06 skip zero-padding check | killed | killed |
| M07 skip minimal-padding check | killed | killed |
| M08 CAS skip `current !== expected` | killed | killed |
| M09 IDB sameBytes always true | killed | killed |
| M10 IDB resolve early on request success | killed | killed |
| M11 drop `durability: 'strict'` | SURVIVED | killed (new test spies transaction opts) |
| M12 drop version byte check | killed | killed |
| M13 keep base64url padding | killed | killed |
| M14 keys `limit+1` to `limit` | killed | killed |
| M15 get key min 1 to 0 | killed | killed |
| M16 CAS key min 1 to 0 | killed | killed |
| M17 drop min blob length check | SURVIVED | equivalent (GCM/plaintext checks reject the same inputs) |
| M18 drop blob alignment check | SURVIVED | equivalent (minimal-padding check rejects the same inputs) |
| M19 sweep delete with wrong expected | killed | killed |
| M20 sweep non-canonical to kept | killed | killed |
| M21 constant IV | killed | killed |
| M22 HKDF enc/key same label | killed | killed |
| M23 drop vLen max check | SURVIVED | killed (new test: 1025-byte value forged with valid tag) |
| M24 drop kLen<1 check | SURVIVED | killed (new test: empty embedded key in HMAC(empty) slot) |
| M25 IDB CAS onabort resolves false | killed | killed |
| M26 drop sweep limit upper bound | killed | killed |
| M27 CAS delete becomes put | killed | killed |
| M28 allow non-string keys in keys() | SURVIVED | killed (new test plants numeric key) |

28 mutants: 21 killed first run, 7 survived; 5 killed by new tests, 2 equivalent. Final: 26 killed, 2 equivalent, 0 live. Source restored after each mutant.

## Tests added
vaultRecordStore.test.ts: 3 (vLen max forgery, sweep slot-hash mismatch with control, empty embedded key).
idbCasBackend.test.ts: 4 (strict durability, pooled Buffer, foreign key in keys(), newer-version error). Buffer and version tests were run red before their fixes.

## Commands and results
- `npm test -w packages/selective-disclosure` (from repo root): 19 files, 474 tests passed; coverage 97.04 stmts / 96.38 branches / 97.94 funcs / 98.83 lines, thresholds unchanged and met.
- `npm run typecheck -w packages/selective-disclosure`: clean.
- `npm run lint -w packages/selective-disclosure`: clean.
