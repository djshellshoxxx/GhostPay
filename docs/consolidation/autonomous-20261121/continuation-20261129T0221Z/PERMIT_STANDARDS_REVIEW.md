# Independent standards and source-preservation review — permit expiry regression

**Verdict: approved for the exact source and test scope below. No blocking source finding.** This is independent source review with inspection of the coordinator's execution evidence. It is not a hosted-check or merge approval.

Reviewed on 2026-11-29, with the final source proof recorded at 2026-11-29T02:58:00.282983+00:00.

## Source pins

| Object | Exact identity |
| --- | --- |
| Current main | `0934ea094cb1db90293b74d2d1e9d9324e09a883` |
| Qualified local product | `1dd5c9b84da89fc4d191980f9ad6199d82d74d27` |
| Qualified product tree | `958890b83bf90567dc0b160054499ccc1858ad25` |
| Final reviewed local commit | `6a90f67fa7c8a4ce5d5ab1ddb50e462d8734d37f` |
| Final reviewed tree | `a8fb2e953776bd128de8c3ce5467e02d9b610899` |
| Preserved donor | `371d235c3e5926014c00e027196b6aa567ea1b82` |
| Donor test blob | `e9463157d9628cba6027f7abb61f284127dfadaf` |
| Recovered test blob | `8014ef9b96edbccf1d9f37d3dc3361c2970b9618` |
| Unchanged production executor blob | `e7473ad7f691ff3ce40d4ce5896a6b0c21dbaffc` |

The generic GitHub ref endpoint independently returned main `0934ea...` at 2026-11-29T02:57:29.154Z. Current-main `AGENTS.md`, `docs/ai/STOP_WORK_20261125.md`, `WORKFLOW.md`, and `HANDOFF.md` were read. The sole repository instructions file is the root `AGENTS.md`.

The published claim commit `b2aa38a29fb13fab9c9a7a02c55c2f6c4aa5f754` has main as its parent and tree `03bd0c18d0174309a38d1a5d9cc8935aed31f861`, independently read at 2026-11-29T02:57:29.126Z. This exactly matches the local claim tree at `2fe0e6c9d7c29377b87900876f9cae88b585b945`, which is the tested product commit's parent. The differing local and remote claim commit IDs do not indicate different claim contents.

## Complete-tree and existing-source preservation

The final main-to-candidate comparison has exactly three paths:

| Path | Result |
| --- | --- |
| `apps/web/src/lib/payExec.test.ts` | One donor regression plus its optional asynchronous fixture hook; 46 additions and one replaced interface line. |
| `docs/ai/ACTIVE_WORK.md` | Main's complete contents remain an exact prefix; only the task claim is appended. |
| `docs/handoffs/PERMIT_POSTSIGN_EXPIRY_DONOR_20261129.md` | New bounded provenance/qualification handoff. |

Every one of main's **5,057 tree leaves** remains present. The final tree has **5,058 leaves**: the two modified paths above and one new handoff. All remaining main blobs and modes are unchanged. No production file, dependency, workflow, persisted format or excluded product changes.

A mechanical inverse of precisely the new test block, optional interface field and optional RPC hook reconstructs the entire current-main `payExec.test.ts` **byte for byte**. Its SHA-256 is `445c1bce2df710255cbecb0d4bcd8b260128ad777f9f141e6317a71e39f1457f`. This proves preservation of all existing test bodies, imports, helpers, setup and cleanup, beyond checking individual titles.

Both R04-3 tests are also independently byte-equal. The fixture retains `permitTransportFails` and its `ChainAdapterError('RPC_FAILURE', 'http 429')` branch before the new optional hook. Existing transport failures still reject before that hook; tests that omit it follow their original fixture path.

The qualified product is an ancestor of the final reviewed commit. The **only** change from qualified product `1dd5...` to final `6a90...` is the new handoff. Test and production bytes are identical, so the inspected product qualification continues to apply to those bytes.

## Donor behavior and assertions

The recovered case is `blocks final submission when invoice expiry passes during the post-sign permit preflight`. It retains the donor's existing synthetic signing account, token setup, mock RPC and clock arrangement. The optional gate pauses the static permit simulation after a signature has been produced. The test moves the clock to the invoice's expiry while that simulation remains held, then releases it and inspects the prepared result.

All **seven original donor assertions** remain text-identical and in order:

1. Exactly one permit signature has occurred at the held simulation.
2. The prepared method remains `payERC20WithPermit`.
3. Its deadline remains strictly below invoice expiry.
4. Final submission rejects with the invoice-expired contract.
5. The RPC call count does not grow after preparation.
6. No wallet `eth_sendTransaction` request is made.
7. No transaction is recorded as sent by the wallet fixture.

The added assertion checks that the in-memory attempt journal is empty after rejection. Precisely, this asserts that no persisted reservation remains; source inspection of unchanged `sendPayment` confirms the first expiry guard runs before further RPC, submission or attempt registration. It does not require changing the production executor.

This is preservation of a distinct regression boundary. No new production defect is claimed.

## Adaptation and cleanup review

The `Promise.race` adaptation makes a wrong fixture path fail promptly: preparation rejection propagates, and unexpected successful preparation before the gate throws a specific error. It does not replace or weaken the final-send oracle. When the entered gate wins, the race has already attached settlement handlers to its other promise, so the later losing rejection is handled.

The `finally` block releases the deferred simulation and awaits preparation settlement even when an earlier assertion fails. Releasing an already-resolved promise is harmless. Its cleanup-only `.catch(() => undefined)` does not swallow the error from the surrounding `try` block. Existing `afterEach` session and global-stub cleanup is preserved exactly. The fixture setup occurs before any held preparation is started, and the `try` begins immediately after preparation starts.

The hook remains optional and is placed after the existing explicit revert and transport-failure branches. This preserves the newer fixture behavior while recovering the old gate.

## Inspected execution evidence

**The coordinator executed these checks; this reviewer did not run product tests.** I inspected the actual execution records, JSON test results and log bytes under `run29/permit-review`, and independently verified every recorded log byte count and SHA-256.

All records identify product commit `1dd5c9b84da89fc4d191980f9ad6199d82d74d27` and tree `958890b83bf90567dc0b160054499ccc1858ad25`.

| Check | Observed result |
| --- | --- |
| Complete `payExec.test.ts` | 72 passed |
| Complete `payExec.acceptance.test.ts` | 2 passed |
| Combined Vitest JSON | 74 passed; zero failures, pending/skipped or todo tests |
| Changed-file typed ESLint | Exit 0 |
| Full web TypeScript check | Exit 0 |

Execution ran from 02:53:50Z through 02:54:13Z. The JSON specifically records the recovered case and both R04-3 tests as passed. The typecheck log contains an npm environment-configuration warning and a successful TypeScript invocation; no failure is hidden by the summary. Exact commands, timestamps, log identities and relevant test results are embedded in the accompanying proof JSON.

## Ownership, scope and handoff accuracy

The earlier independent review, preserved separately in `GUARD_AND_RECOVERY_RECONCILIATION.md` and its source proof, inspected the 174-open-PR snapshot at the payment test paths. It found no equivalent held-permit seam among 11 distinct executor test blobs and four additional acceptance test blobs. The named neighboring owners #773, #789 and #784 change neither executor path; the earlier permit-clock #744 was verified merged and ancestral to main. Root's additive claim now names this narrow extraction. Fresh overlap and ownership inspection remains necessary before integration.

The final handoff's source pins, preserved assertions, 74-test qualification, cleanup description and documentation-only limit match the reviewed objects and inspected execution evidence. Its cited `#380` evidence directory must contain the promised files when the publication claim is relied on; publishing that evidence is coordinator-owned. The handoff's current Mythril/hosted-check and generation-79 lease statements are coordinator-owned gate status, not separately refreshed or waived by this source review.

The change concerns ordinary invoice expiry and safe final payment submission, within the permitted shared core. All ten stopped products remain excluded; the donor's broader mixed source and all original/frozen refs remain preservation obligations. This narrow extraction does not classify the donor's other paths as integrated.

## Approval limits

Approval covers final local **`6a90f67fa7c8a4ce5d5ab1ddb50e462d8734d37f` / tree `a8fb2e953776bd128de8c3ce5467e02d9b610899`**, with tested product ancestor `1dd5...`.

A published counterpart still requires exact tree/ancestry readback. Hosted checks, current-main overlap, independent required reviews and an explicitly released integration lease remain normal merge gates. This review asserts no browser, emitted-artifact, deployed-service, real-funds, full-repository or release qualification. No source editing, remote mutation, lock operation or merge was performed by this reviewer.

The accompanying `PERMIT_STANDARDS_PROOF.json` contains the complete source identities, preservation checks, inspected execution evidence and remote readback pins.
