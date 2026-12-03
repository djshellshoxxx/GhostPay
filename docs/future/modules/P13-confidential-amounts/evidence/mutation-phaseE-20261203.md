# Mutation re-qualification after the phase E fixes (2026-12-03)

Scope: the same assertions as `mutation-20261203.md` (CT-1 proof checks, their wiring, `calldata.ts`, `zama-sdk.ts`, `terms.ts`, `modes.ts`) plus the phase E code of `DEVIATIONS.md` P13-25 to P13-30: decrypt-only sessions, the key read-back, the gateway verifying contracts, the open and loader deadlines, session close, the verified terms snapshot, settlement availability, the transaction claims in the record store and the forbidden-wording alternative in `src/copy.ts`. Synthetic fixtures only; no network access. The earlier evidence files are unchanged.

Source HEAD 91f07e1f (phase E fixes). The worktree was cut at f9c81d54, which differs from 91f07e1f in a handoff document only (`git diff --stat 91f07e1f f9c81d54 -- packages` is empty). Node v22.23.5, vitest 5.0.5. Harness `packages/confidential-amounts/scripts/mutate-security.mjs` (mutant table extended; harness logic unchanged), run from the main checkout against a detached worktree with `node_modules` symlinked, with `--killers`. Raw output: `mutation-phaseE-20261203.json`.

| Run | mutants | killed | survived | invalid | error | score (killed / valid) |
|---|---|---|---|---|---|---|
| Mapped tests only, no killer files | 314 | 246 | 68 | 0 | 0 | 78.34% |
| Killer files as committed at HEAD | 314 | 287 | 26 | 0 | 1 (see notes) | 91.40% |
| Killer files after this task (final) | 314 | 301 | 13 | 0 | 0 | 95.86% (100% excluding the 13 equivalent survivors) |

314 mutants = 233 existing (15 of them re-anchored) + 81 new phase E mutants.

## Anchors repaired

The phase E edits moved or rewrote the code that 15 mutants matched, so the first harness listing reported them invalid (`find matched 0 times`). All 15 now match exactly once and ran as `killed`. Mutant ids and meaning are unchanged; only the find text changed.

| Mutant | Result in the final run |
|---|---|
| S11-pinned-not-loaded | killed (security.mutants.test.ts) |
| S39-key-copy | killed (zama-sdk.pins.test.ts) |
| S46-nohandle | killed (security.mutants.test.ts) |
| T04-verify-sigshape | killed (future/p13/terms.test.ts) |
| T07-verify-result | killed (future/p13/security.mutants.test.ts) |
| T08-verify-const-true | killed (future/p13/terms.test.ts) |
| T10-bind-verify | killed (future/p13/terms.test.ts) |
| T12-bind-signer | killed (future/p13/terms.test.ts) |
| T13-bind-digest | killed (future/p13/terms.test.ts) |
| T14-bind-chain | killed (future/p13/terms.test.ts) |
| T16-bind-digest-flip | killed (future/p13/terms.test.ts) |
| T40-parse-verify | killed (future/p13/terms.test.ts) |
| T41-export-verify | killed (future/p13/terms.test.ts) |
| T48-settle-available | killed (future/p13/security.mutants.test.ts) |
| T49-settle-available-offered | killed (future/p13/terms.test.ts) |
S46 now expects `BACKEND_UNAVAILABLE` (P13-26); T04 to T16, T40 and T41 read the verified snapshot `t` / `verifiedTerms` instead of the caller object; T48 and T49 match the combined caller-list and catalogue check.

## Gaps found in the phase E code and closed

13 mutants survived the tests and killer files at HEAD and are not equivalent. Each killer was written against the surviving mutant and passes on the unmodified source (the harness baseline is green with the killers, and the mutant fails them).

| Mutant | What it showed | Killer |
|---|---|---|
| S36-bytes-type | After the P13-25 copy rewrite, `instanceof Uint8Array` was the only guard on the loader's key bytes. Strings, arrays, an `ArrayBuffer` and an object with a `byteLength` gave a digest mismatch or a raw `RangeError` mapped to the generic session failure, not the fixed shape message. This was a regression: the rewrite closed one hole and a missing test hid the guard. | `src/security.mutants.test.ts` S36 |
| S69, S70 | The default key-loader deadline (240 000 ms) was never asserted: 1 ms and 40 minutes both passed. | S69 S70 (fake timers: pending at 239 999 ms, refused at 240 000 ms) |
| Z17 | `encryptAmount` could stop naming the `encrypt` purpose to the port; only `decrypt` was asserted. | Z17 (port receives `{ chainId, purpose: 'encrypt' }`) |
| T17-bind-validate | Earlier evidence called this equivalent. With the P13-28 snapshot rule it is not: without `validateInvoice` the signer, chain and digest are read from the caller's invoice after verification, so a get-trap object that answers differently on a later read changes what is bound. | `src/future/p13/security.mutants.test.ts` T17 (read budget counted with `validateInvoice` itself, lying from the next read on) |
| T59, T61 | Re-reading the signer key from the caller's terms object in the bind result or in the signer comparison. The existing snapshot tests only lied about the mode and the asset. | T59 T61 (get trap lies about signer key, digest and chain) |
| ST04 | No claim re-check when a verdict is filed for a hash already on the record (history from before claims existed, another record now holds the hash). | ST04 ST06 |
| ST06 | A claim attempted on every transition that carries a hash would block a reorg rollback while another record holds the hash. | ST04 ST06 (rollback with the hash named in the patch evidence) |
| ST10, ST11 | The claim key shape (`<namespace>/tx-` plus a sha256 of domain, namespace and hash) was not pinned: the digest could drop the namespace, or the key could drop the namespace prefix. | ST10 ST11 (exact expected key) |
| ST14 | A claim that vanishes between the compare-and-set and the read was refused by the code but nothing checked it. | ST14 (kv that loses every claim race) |
| ST16 | The claim value was not tested as bound to its key: a claim sealed for another namespace's key counted as held. | ST16 (value planted under the other namespace's key for the same hash) |

## New phase E mutants (81)

Mapping to test files follows the harness format: `T_SDK` for `zama-sdk.ts`, `T_ZAMA` for `zama.ts`, `T_TERMS` for `terms.ts`, `T_STORE` (`store.test.ts`, `settlement-claims.test.ts`) for `store.ts`, `T_COPY` (`misc.test.ts`) for `copy.ts`; the killer file of the area is added by `--killers`. "Killed by" names the first failing file.

| Mutant | Change | Result |
|---|---|---|
| S47-decrypt-only-false | decryptOnly always false (a decrypt session loads the key and may encrypt) | killed by zama.manifest.test.ts |
| S48-decrypt-only-true | decryptOnly always true (no session loads the key or encrypts) | killed by security.mutants.test.ts |
| S49-decrypt-only-default | an absent or unknown purpose is read as decrypt-only (not fail closed) | killed by security.mutants.test.ts |
| S50-decrypt-only-refusal | drop the 'session was opened for decryption only' refusal | killed by zama-sdk.pins.test.ts |
| S51-keyinuse-call | encrypt: key read-back (assertKeyInUse) never called | killed by zama-sdk.pins.test.ts |
| S52-keyinuse-pub-drop | assertKeyInUse: drop public-key digest compare | killed by zama-sdk.pins.test.ts |
| S53-keyinuse-crs-drop | assertKeyInUse: drop CRS digest compare | killed by zama-sdk.pins.test.ts |
| S54-keyinuse-pub-flip | assertKeyInUse: flip public-key digest compare | killed by zama.manifest.test.ts |
| S55-keyinuse-crs-flip | assertKeyInUse: flip CRS digest compare | killed by zama.manifest.test.ts |
| S56-keyinuse-pub-uses-crs | assertKeyInUse: public key compared against the CRS pin | killed by zama.manifest.test.ts |
| S57-keyinuse-crs-uses-pub | assertKeyInUse: CRS compared against the public-key pin | killed by zama.manifest.test.ts |
| S58-keyinuse-sticky | key read-back: a failed check is remembered (later encrypts reuse the failure) | killed by zama-sdk.pins.test.ts |
| S59-keyinuse-every-time | key read-back repeated before every encrypt (not once per session) | killed by zama-sdk.pins.test.ts |
| S60-keyinuse-shape | assertKeyInUse: read-back shape unchecked | killed by zama-sdk.pins.test.ts |
| S61-keyinuse-fetch-error | assertKeyInUse: raw read-back failure surfaced | killed by zama-sdk.pins.test.ts |
| S62-gateway-decryption | preset: gateway decryption verifying contract unchecked | killed by zama-sdk.pins.test.ts |
| S63-gateway-inputverification | preset: gateway input-verification verifying contract unchecked | killed by zama-sdk.pins.test.ts |
| S64-gateway-decryption-swap | preset: decryption verifying contract compared against the input-verification pin | killed by security.mutants.test.ts |
| S65-gateway-inputverification-swap | preset: input-verification verifying contract compared against the decryption pin | killed by zama.manifest.test.ts |
| S66-loader-deadline | key loader without a deadline | killed by security.mutants.test.ts |
| S67-loader-expired-passthrough | loader deadline reported as the generic load failure | killed by security.mutants.test.ts |
| S68-loader-timeout-unchecked | loadTimeoutMs not validated | killed by zama-sdk.pins.test.ts |
| S69-loader-timeout-default | default loader deadline of 1 ms | killed by the new killer (survived the tests at HEAD) |
| S70-loader-timeout-const | default loader deadline 4 min -> 40 min | killed by the new killer (survived the tests at HEAD) |
| S71-keyid-checked-after | loader result: key ids unchecked | killed by zama-sdk.pins.test.ts |
| Z17-purpose-encrypt | encryptAmount: purpose not stated (the default SDK port reads an absent purpose as encrypt, but a port is told what the session is for) | killed by the new killer (survived the tests at HEAD) |
| Z18-purpose-encrypt-decrypt | encryptAmount opens a decrypt-only session | killed by security.mutants.test.ts |
| Z19-purpose-userdecrypt | userDecrypt opens an encrypting session (loads the FHE key) | killed by zama.manifest.test.ts |
| Z20-purpose-userdecrypt-drop | userDecrypt: purpose not stated (loads the FHE key) | killed by zama.manifest.test.ts |
| Z21-purpose-finalize | finalizeUnwrap opens an encrypting session (loads the FHE key) | killed by zama.manifest.test.ts |
| Z22-purpose-finalize-drop | finalizeUnwrap: purpose not stated (loads the FHE key) | killed by zama.manifest.test.ts |
| Z23-open-deadline | port.open without a deadline | killed by zama.test.ts |
| Z24-open-late-close | a session that opens after its deadline is not closed | killed by zama.test.ts |
| Z25-close-not-awaited | withSession: closeQuietly not awaited | killed by zama.test.ts |
| Z26-close-async-not-awaited | closeQuietly: asynchronous close not awaited (its rejection is unhandled) | killed by zama.test.ts |
| Z27-close-deadline | a close that never settles is never abandoned | killed by zama.test.ts |
| Z28-close-swallow | closeQuietly: close failure surfaced | killed by zama.manifest.test.ts |
| Z29-open-timeout-default | openTimeoutMs option ignored | killed by zama.test.ts |
| Z30-open-timeout-unchecked | openTimeoutMs not validated | killed by zama.test.ts |
| Z31-timeout-max | assertTimeoutMs: no upper bound (a timer above 2^31-1 ms fires at once) | killed by zama.test.ts |
| Z32-timeout-zero | assertTimeoutMs: 0 accepted | killed by zama.test.ts |
| Z33-timeout-finite | assertTimeoutMs: isFinite dropped (v > 0 and v <= MAX_TIMEOUT_MS already refuse NaN and both infinities: expected equivalent) | survived (equivalent) |
| Z34-deadline-late | withDeadline: a late result is not handed to `late` | killed by zama.test.ts |
| Z35-deadline-expired-flag | withDeadline: a late result is also treated as in time (late handler never runs) | killed by zama.test.ts |
| T54-settle-catalogue | settlement: catalogue availability check dropped (caller list decides) | killed by future/p13/security.mutants.test.ts, future/p13/terms.test.ts |
| T55-settle-caller-list | settlement: caller list ignored (it can no longer narrow) | killed by future/p13/terms.test.ts |
| T56-settle-catalogue-offered | settlement: catalogue availability checked for the offered mode | killed by future/p13/terms.test.ts |
| T57-bind-reread-mode | bind: the mode is re-read from the caller object after verification | killed by future/p13/terms.test.ts |
| T58-bind-reread-asset | bind: the asset is re-read from the caller object after verification | killed by future/p13/security.mutants.test.ts |
| T59-bind-reread-signer | bind: the signer key is re-read from the caller object after verification | killed by the new killer (survived the tests at HEAD) |
| T60-bind-reread-all | bind: mode, asset and signer re-read from the caller object after verification | killed by future/p13/security.mutants.test.ts |
| T61-bind-reread-checks | bind: the signer compare reads the caller object, not the snapshot | killed by the new killer (survived the tests at HEAD) |
| T62-verified-returns-input | verifiedTerms returns the caller object, not the snapshot | killed by future/p13/security.mutants.test.ts |
| T63-snapshot-freeze | snapshot not frozen | killed by future/p13/security.mutants.test.ts |
| T64-snapshot-asset-copy | snapshot asset is not a separate frozen copy | killed by future/p13/security.mutants.test.ts |
| T65-snapshot-payload-copy | snapshot: payload validated from the caller object, not from the captured fields | killed by future/p13/security.mutants.test.ts |
| T66-snapshot-digest-input | snapshot: signature checked over a digest of the caller object | killed by future/p13/security.mutants.test.ts |
| T67-resolve-uses-bound | resolve: mode read from the caller object, terms never bound | killed by future/p13/terms.test.ts |
| ST01-update-verdict-hash | update: verified or reverted without a transaction hash accepted | killed by future/p13/settlement-claims.test.ts |
| ST02-update-claim-ignored | update: claim result ignored (another record may settle the same hash) | killed by future/p13/settlement-claims.test.ts |
| ST03-update-claim-never | update: the transaction is never claimed | killed by future/p13/settlement-claims.test.ts |
| ST04-update-claim-first-only | update: no claim check when a verdict is filed | killed by the new killer (survived the tests at HEAD) |
| ST05-update-claim-verdict-only | update: no claim when the hash is first recorded | killed by future/p13/settlement-claims.test.ts |
| ST06-update-claim-always | update: claim re-checked on every transition that carries a hash (blocks a reorg rollback) | killed by the new killer (survived the tests at HEAD) |
| ST07-import-claim-insert | importBackup: no claim when a record is inserted | killed by future/p13/settlement-claims.test.ts |
| ST08-import-claim-replace | importBackup: no claim when an older record is replaced | killed by future/p13/settlement-claims.test.ts |
| ST09-import-verdict-hash | importBackup: a verdict without a transaction hash imported | killed by future/p13/settlement-claims.test.ts |
| ST10-claim-key-namespace-digest | claim key digest not bound to the namespace | killed by the new killer (survived the tests at HEAD) |
| ST11-claim-key-namespace-prefix | claim key without the namespace prefix (claims shared across profiles) | killed by the new killer (survived the tests at HEAD) |
| ST12-claim-holder-compare | claim: any readable claim counts as held by this record | killed by future/p13/settlement-claims.test.ts |
| ST13-claim-unreadable | claim: an unreadable claim counts as held by this record | killed by future/p13/settlement-claims.test.ts |
| ST14-claim-vanished | claim: a claim that vanished counts as won | killed by the new killer (survived the tests at HEAD) |
| ST15-claim-cas | claim: not written (the first record never holds the hash) | killed by future/p13/settlement-claims.test.ts |
| ST16-claim-aad | claim value not bound to its key (a claim can be moved to another hash) | killed by the new killer (survived the tests at HEAD) |
| ST17-create-no-hash | create: a new record may carry a transaction hash (recorded without a claim) | killed by future/p13/settlement-claims.test.ts |
| ST18-settles-verified-only | settles(): reverted is not a verdict | killed by future/p13/settlement-claims.test.ts |
| ST19-settles-reverted-only | settles(): verified is not a verdict | killed by future/p13/settlement-claims.test.ts |
| W01-forbidden-link | FORBIDDEN: the "break(s/ing) the (on-chain) link" alternative dropped | killed by misc.test.ts |
| W02-forbidden-link-onchain | FORBIDDEN: "breaks the on-chain link" no longer matched | killed by misc.test.ts |
| W03-forbidden-link-inflect | FORBIDDEN: only "breaks" matched (not "break" or "breaking") | killed by misc.test.ts |
| W04-forbidden-link-hyphen | FORBIDDEN: "onchain" and "on chain" spellings no longer matched | killed by misc.test.ts |
## Surviving mutants (all equivalent)

| Mutant | Change | Why equivalent |
|---|---|---|
| P08-input-index-gt | index !== 0 -> index > 0 | the index is one unsigned byte, so `!== 0` and `> 0` accept and refuse the same values. |
| P11-computed-index-lt | index !== 0xff -> < 0xff | one unsigned byte with maximum 255, so the two comparisons agree on every value. |
| P53-sig-dup-case | duplicate-signature check case-sensitive | `assertSignatures` is not exported and only receives strings produced by `toHex` (always lower case), so `.toLowerCase()` never changes a key. |
| S08-keyrequired-cleartext | `keyRequired` ignores the runtime | the cleartext runtime is refused on every chain except 31337 before `openSession` runs (S29), so the `runtime` term never changes an outcome. |
| S24-relayer-https | relayer protocol unchecked | the next conjunct `url.origin === DISCLOSED_RELAYER_ORIGIN` contains the `https:` scheme. |
| T06-verify-extra-keys | every key optional in the snapshot decode | unknown keys are still refused; a missing payload key becomes `undefined` in the captured copy, which `validatePayload` refuses for every field, and a missing signature fails the string check. The outcome (not verified) is the same. |
| T15-bind-signer-case | invoice signer compared case-sensitively | `validateInvoice` accepts only a lower-case signer, so `.toLowerCase()` never changes it. |
| T26-asset-keys | asset keys all optional | a missing key reaches `matchString` as `undefined` and is refused; unknown keys are still refused. |
| T34-pubkey-regex | signer key prefix 04 accepted by the regex | a 33-byte key with prefix 04 is refused by the next step, `secp256k1.Point.fromHex` (T33), with the same code `P13_TERMS_INVALID`; only the fixed message differs. |
| T52-settle-return | settlement returns the offered mode | after `offered === bound` is enforced the two values are identical. |
| M09-known-key | `line()` does not refuse an unknown copy key | `line()` is only called with keys from the typed SPECS table; `modeDisclosureDigest` has its own check (M12). Unreachable through the public API. |
| M10-isid-typeof | `isPrivacyModeId` without the string check | `Array.prototype.includes` uses SameValueZero without coercion, so a non-string is never found among the string ids. |
| Z33-timeout-finite | `assertTimeoutMs` without `Number.isFinite` | `v > 0` refuses NaN and negative infinity and `v <= 2147483647` refuses positive infinity, so every non-finite value is still refused. |

## Notes and limits

- One harness flake: in the run with the killer files as committed at HEAD, C08-proof-prefix ended as `error` once (vitest printed only a summary, so the harness found no failed test). Three reruns of the same mutant were `killed`, and C08 is `killed` in the final run. The harness classifies such a run as `error` and exits 1, as designed; the final run has no error and no invalid mutant and exited 0.
- A killed mutant means a mapped test failed; it is not proof that the behaviour is right. The mutant list covers the assertions named above and the phase E code listed in the scope, not every line of the package.
- Z17 is killed on the port protocol (the backend tells the port what the session is for). With the default SDK port, an absent purpose already means `encrypt`.
- The new killers use fake timers, get-trap objects and a key-value port that loses claims. Nothing here ran against a real relayer, RPC or key host.
- AI-assisted mutation testing, not an independent professional audit.

## Addendum: re-qualification fixes R3-01 and R3-03 (2026-12-03)

Scope: the claim salt in `src/future/p13/store.ts` (R3-01) and the open abort signal in `src/backends/zama.ts` and `src/backends/zama-sdk.ts` (R3-03). Source HEAD f96b4658 plus the working-tree fixes, run in a detached worktree with `node_modules` symlinked, harness `--killers`; the worktree is removed. Synthetic fixtures only; no network access. This addendum does not change the tables above, which describe HEAD 91f07e1f.

23 new mutants (ST20 to ST30, Z36 to Z42, S72 to S76), mapped like the phase E mutants (`T_STORE`, `T_ZAMA`, `T_SDK` plus the killer files). Two earlier mutants were re-anchored because the fixes moved their code: Z23 and Z24 (the open now goes through `openWithDeadline` and `settleLateOpen`; ids and meaning of Z24 unchanged: a late session is not closed), and Z28 and ST10 (their `find` text moved; meaning unchanged). Full harness run over all 337 mutants: 323 killed, 14 survived (the 13 equivalent survivors above plus ST30), 0 invalid, 0 error (three mutants, P40, S05 and S19, ended as `error` once in the full run, the known one-line-summary flake; rerun together with the two re-anchored ones they were all `killed`). Score 323 / 337 = 95.85%, 100% excluding the 14 equivalent survivors. Raw text and JSON of these runs are in the session scratchpad only; `mutation-phaseE-20261203.json` is not regenerated.

Fail-first: every new test was written and run before the fix and failed on the unfixed source (15 failures in `settlement-claims.test.ts` and `security.mutants.test.ts` for R3-01; 8 in `zama.test.ts`, `zama-sdk.pins.test.ts` and `security.mutants.test.ts` for R3-03), then passed after it. Existing tests that asserted the old behaviour were adjusted, not weakened: the claim-key killer (ST10, ST11) now includes the salt, claim keys are told apart from the salt key, the open-deadline tests now allow the bounded extra wait (10 s) and the late session is asserted closed before the call rejects, and the port receives an abort signal in addition to chain and purpose.

| Mutant | Change | Result |
|---|---|---|
| ST20-claim-salt-unused | claim key digest does not cover the claim salt | killed by settlement-claims.test.ts |
| ST21-salt-cas-ignored | salt compare-and-set result ignored (the tab that lost keeps its own salt) | killed by settlement-claims.test.ts (two stores racing) |
| ST22-salt-key-listed | salt key included in record listing, counts, export and the cap | killed by settlement-claims.test.ts |
| ST23-salt-not-cached | salt not cached per store | killed by settlement-claims.test.ts (one compare-and-set, no re-read) |
| ST24-salt-aad | salt value not bound to its key | killed by settlement-claims.test.ts (salt moved from another namespace) |
| ST25-salt-length | salt of the wrong length accepted | killed by settlement-claims.test.ts |
| ST26-salt-failure-remembered | a failed salt load is remembered | killed by settlement-claims.test.ts |
| ST27-import-salt-late | importBackup reads the salt only at the first claim (half-written import) | killed by settlement-claims.test.ts |
| ST28-salt-size | salt 32 to 16 bytes | killed by settlement-claims.test.ts |
| ST29-salt-failure-open | an unopenable salt replaced by a constant | killed by settlement-claims.test.ts |
| ST30-salt-vanished | explicit refusal of a salt that vanished after a lost compare-and-set dropped | survived (equivalent) |
| Z36-abort-not-signalled | the signal handed to `port.open` is never aborted | killed by zama.test.ts |
| Z37-no-wait-late-open | the call rejects without waiting for the late open (key scope ends first) | killed by zama.test.ts |
| Z38-late-wait-unbounded | the wait for a late open that never settles is never abandoned | killed by zama.test.ts |
| Z39-late-wait-short | no extra wait | killed by zama.test.ts |
| Z40-late-after-wait-not-closed | a session that opens after the extra wait is not closed | killed by zama.test.ts |
| Z41-signal-not-passed | `port.open` is not given the signal | killed by zama.test.ts |
| Z42-signal-lost-on-timeout | the timeout is not recorded (no wait, no close) | killed by zama.test.ts |
| S72-signal-never-checked | `assertLive` never refuses | killed by zama-sdk.pins.test.ts |
| S73-signal-after-load | no check after the SDK modules load | killed by zama-sdk.pins.test.ts (the pinned key loader must not start) |
| S74-signal-after-pinned-key | no check after the pinned key loads | killed by zama-sdk.pins.test.ts |
| S75-signal-at-open | no check before anything starts | killed by zama-sdk.pins.test.ts |
| S76-signal-not-threaded | `open` does not pass the signal on to `openSession` | killed by zama-sdk.pins.test.ts |

Surviving, equivalent: ST30 removes the explicit `held !== undefined` check. `open(aad, undefined)` then throws inside the same `try`/`catch`, which refuses with the same code and fixed text, so no input changes the outcome (the check only narrows the type). S73 first survived: the unconditional check after the pinned-key step already stops the account derivation, so the missing check only showed as the pinned key loader (a large read and hash) still starting for an abandoned open. The test now asserts that the loader is not called, which kills it.

Limits: the abort signal is cooperative. `createZamaSdkPort` honours it, but the key is a JavaScript string already handed to `port.open`, so the signer's wipe never covered that copy (unchanged); what the fix guarantees is that the port does not use the key after the abort and that the signer's key scope ends only after the open has settled or after 10 s. A third-party `ZamaSdkPort` that ignores the signal keeps the old exposure for at most that 10 s. A call whose open never settles now rejects 10 s after its open deadline instead of at it.

## Addendum: ST31 (removed claim salt)

After the R3 review, a missing salt while claim keys exist fails closed (`DEVIATIONS.md` P13-32). Mutant
`ST31-salt-removed-claims` (drop that check) was run at `cc939038` in a detached worktree with
`node scripts/mutate-security.mjs <worktree> --killers --only ST31-salt-removed-claims,ST30-salt-vanished`:
ST31 killed by `src/future/p13/settlement-claims.test.ts`; ST30 survived as before (equivalent).
