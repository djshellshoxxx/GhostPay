# PR #800: nine recovery regressions

## Scope and source

The owner's December 5 request was to complete #800's nine outstanding recovery
regressions: [H104's seven count cases](https://github.com/djshellshoxxx/GhostPay/pull/800#issuecomment-7443351256)
and [H107's two interruption cases](https://github.com/djshellshoxxx/GhostPay/pull/800#issuecomment-7448612702).
The starting commit is `3cd8e1d4265c5904cc366bbe58fbcc889f914a1a` on the existing
`test/journal-qa-i1-rev-i6-boundaries-20261129` branch. This work does not merge the
branch into main or qualify the rest of #800 for release.

## What changed

The new tests invoke the actual `clearAttemptLocked` and IndexedDB storage adapter,
using the repository's existing jsdom storage and `memoryIndexedDb` fixtures. The
original journal passed five controls and failed four recovery cases. It rejected
the combined 129-record view before a confirmed clear could bring the survivors
back within the stored limit; after restart, its special clear/migration path was
unavailable because the retained-outcome map was empty.

The repair routes a confirmed exact record ID through one clear-and-migration
transaction even with an empty retained map. It allows at most 129 records only
while validating that recovery union, checks every input and every conflict before
filtering, requires the selected durable ID to exist when the union exceeds 128,
and persists at most 128 records within the unchanged 100000-byte limit. Ordinary
admission, ordinary action-key clearing, returned-hash protection, and the storage
adapter remain unchanged. No reset or batch-clear exception is introduced.

| Required regression | Expected result |
| --- | --- |
| 128-record combined view | Confirmed exact ID clears; all 127 survivors remain. |
| 129 records across two stores | Confirmed exact ID recovers all 128 survivors. |
| 129 records across three stores | Confirmed exact ID preserves the legacy tail and all 128 survivors. |
| 130 records across three stores | Refusal preserves all three original byte strings. |
| 129 records with a conflicting selected digest in legacy storage | Conflict refuses before filtering, preserving every store. |
| 129 records selected by action key | Refusal preserves all evidence; no batch-clear exception. |
| 129 records selected by an absent record ID | Refusal preserves all evidence. |
| Mirror quota failure after the authoritative clear commits | Original mirror and legacy survive; explicit reconfirmation after module restart synchronizes all 128 survivors. |
| Legacy-only cleanup failure after an unchanged-snapshot transaction | No IndexedDB put or mirror write; explicit reconfirmation after module restart removes only the selected legacy record. |

Every unconfirmed clear refuses without modifying storage. The interruption cases
also assert no provider calls or new attempt-ID allocation. The no-put observer
wraps the real fixture adapter and first proves it observed the seed write.

## Verification

Qualification results are recorded in `docs/evidence/pr800-recovery-nine/results.json`.

| Check | Actual result |
| --- | --- |
| Locked dependency installation and `npm run build:libs` | Passed. |
| Nine requested tests on the original implementation | 5 passed / 4 failed. |
| Nine requested tests after the repair | 9 passed / 0 failed. |
| Related journal/wallet suite | 320 passed across 14 files. |
| Final policy file, including the additional byte-limit guard | 86 passed / 0 failed / 0 skipped. |
| Full web coverage run | 4862 passed / 2 existing failures / 49 skipped across 362 files. |
| Separate web no-coverage pass | 3 passed across 3 files. |
| Original-source compatibility/byte-guard baseline | Both existing compatibility failures and the new byte-guard failure reproduced independently. |
| Final web typecheck and changed-file ESLint | Passed. |

The full web run used the final product source and the nine new regressions. The
additional byte guard was then qualified in the final 86-test policy run; no
product code changed between those runs. The 49 existing skips comprise 48 Anvil
cases and one Bitcoin regtest case. This is not a passing whole-PR or hosted-CI
qualification, and no failing assertion or environment guard was removed.

All runs used Node 24.22.3, npm 11.19.1, and the branch lockfile's Vitest 5.0.5,
TypeScript 5.9.3 and jsdom 30.1.3. The repository permits Node >=22; hosted CI uses
Node 22 and still needs its own current-head qualification. Exact commands,
source blob hashes, selected-test baseline/results, and failure names are in the
JSON receipt. The supplemental byte guard also failed on the original source
before passing with the repair.

## Review and remaining integration boundaries

An independent agent reviewed the product diff and test instrumentation without
modifying either and found no blocking defect. Its one additional recommendation
was a cold 100001-byte union guard: action-key clearing must refuse while exact-ID
reconfirmation preserves the returned hash and digest.

The restart regressions reload the JavaScript module while retaining the same
synthetic IndexedDB, localStorage, and sessionStorage objects. They do not claim a
native browser process restart, browser crash/power-loss durability, the separate
older-tab compatibility gate, or a complete recovery UI qualification.

Two existing compatibility failures were independently reproduced in a detached
checkout of the original `3cd8e1d` implementation, whose journal blob was verified
as `1950fc7f44c92f35574c8dc288e5924667243649`:

- `wallet.finalAccount.test.ts`: the silent-account-change test expects zero local
  journal reads. The existing negative preflight performs one local read before
  provider verification; the refusal still precedes a send or journal write.
- `WalletPrivacy.lifecycle.test.tsx`: the unverified-approval test's second retry
  waits for a wallet disclosure dialog. The existing duplicate preflight refuses
  the already-recorded approval before opening that dialog. The failure occurs
  after the assertions that an approval must not be mislabeled as a payment.

Both also appear in the [historical #800 web job](https://github.com/djshellshoxxx/GhostPay/actions/runs/47022052023/job/143998492754).
Neither test calls the changed exact-ID clear path. The assertions are preserved
for the separately allocated D3c compatibility decision; this work does not turn
those failures into passing results or claim full-PR qualification.

The integration coordinator must compose the branch with current main, preserve
main's #851 cancellation and #795 expiry safeguards, and resolve #800's existing
draft/hold and compatibility gates. No integration lease, main merge, release,
deployment, provider contact, or feature activation occurred in this work.

## Next worker

Start from this branch's published head, read the evidence receipt and current
coordinator status, and do not recreate these tests. Keep the 128/100000 persisted
limits and exact-ID-only recovery boundary. Resolve only the remaining allocated
#800 compatibility, native-browser, and combined-main gates; preserve all existing
assertions and obtain exact-head CI and independent combined review before merge.
