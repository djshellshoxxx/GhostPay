# Guard and recovery source reconciliation — 2026-11-29

## Result

One bounded **test-only recovery candidate** remains from the canonical recovery checkpoint: the held post-sign permit RPC / invoice-expiry regression in `apps/web/src/lib/payExec.test.ts`. Current production already rejects the final expired send. This is preservation of a useful regression oracle, not a demonstrated production defect.

The historical guard pair has no identified remaining implementation port. Its deadline, scanner regrowth and descriptor-bound secret guards are retained; operator-fee fallback is superseded by a stricter positive classification. Original source refs must remain preserved.

This review made no product edits, remote writes, tests, browser runs, lock changes, merges or deployments. The checks below are static source comparisons. Historical test outcomes were not counted as new qualification.

## Source and ownership pins

The direct ref readback at **2026-11-29T02:39:27Z** returned:

| Ref | Exact head | Tree |
| --- | --- | --- |
| `main` | `0934ea094cb1db90293b74d2d1e9d9324e09a883` | `1ffed94d3568537da2d0d370136b53f3bb116b9d` |
| `codex/ghostpay-security-audit-20261030` | `63994db6cff8b3b3ca698427eee9e95904230546` | `77e62cc909a1614bbaa4417783fe413d5e7f6674` |
| `claude/gifted-planck-115x2k` | `1d28f24d86f40c7af5d4187f5d0b3b0d0bf79c78` | `527461344789c2fd4d55e28f895047b8d13e0a1e` |
| `codex/ghostpay-recovered-lean-checkpoint-20261028` | `371d235c3e5926014c00e027196b6aa567ea1b82` | `9c59d22cce360311f15b868368601c408b9b59f6` |

The two guard heads share merge base `dfd5cbdd94d982985c73551355906723ac70a97e` with current main. `63994db6` has `1d28f24d` as its parent. Their absence from main ancestry is not evidence of missing behavior.

Current-main instructions were read before the review: `AGENTS.md` blob `a3511246951e3ac6878ba385b82238e7d6ea1f67`, `docs/ai/STOP_WORK_20261125.md` blob `f4f0a656e0488813f7d19e74e573458515e9fd71`, plus WORKFLOW and HANDOFF. All ten stopped/deferred products remain excluded. No source ref or frozen snapshot was moved.

Ownership evidence reuses the complete **174-open-PR / 886-ref** census collected at 02:27Z; it does not recreate the earlier census. The ledger's `9bd649af752380714423125b3732898f734d7bf2` evidence-only #616/scanner/full-census scope, root's sweep-consent review and held generation-79 lease were left to their owners.

Fresh API reads confirmed recovery #773 at `03c13775a488e8dc40b063deaefd9fbc10b0a3ad`, owner-priority composition #789 at `8ce1298ffe1aeec26525e8da42921593b489e6af`, and scanner/recovery #784 at `3f3e69cb0d21033e149d4a0f56852ca874929408`. All are open and none changes either `payExec.ts` or `payExec.test.ts` relative to its current-main merge base. The old permit-clock claim on `claude/a11y-reflow-checkvisibility-20261126` is #744 at `67d1a50f4cad6f87ee3c01ca29f98740205b856d`, freshly confirmed merged on 2026-11-27T10:43:26Z and an ancestor of current main. Its current-main registry entry is historical. The separate grantApproval notification claim concerns another function.

## Guard pair: actual changes and retention

| Original change | Current-main evidence | Disposition |
| --- | --- | --- |
| `363bb43ae47fcecaf01c2c4f6ba20cdb0373a9fd`: D3 queued deadline before order/permit/final simulation work | `apps/relayer/src/service.ts` still checks the requested deadline before pending reconciliation and simulation. New source-agreement checking occurs earlier, so this report does not claim it is the first operation. The original D3 test is byte-identical in `apps/relayer/src/api.test.ts`. | Retained, with later surrounding guards. |
| `97787665d316395f54b3f3dbd1ef70d4beaa2959`: AR2 regrowth resets served-window evidence | `packages/chain-adapters/src/logs.ts` resets `served` on actual growth and preserves evidence at the cap. The original AR2 test body is byte-identical; current source adds a cap-regrowth regression. | Retained with a cap-aware successor. No scanner tests were executed. |
| `8daa03cf3dda60c60864a134ecb3bc5e658e1010` and `1d28f24d`: plain-revert-only operator fee fallback | `ChainAdapterError.executionReverted` is a positive sanitized classification. `rpc.ts` requires recognized revert text and refuses halt text; `opStackFee.ts` returns zero only for that positive flag. `rpc.test.ts` and `sweep.test.ts` explicitly identify the PR39/8daa port. Bare code 3 without identified revert text now fails closed. | Superseded by stricter main behavior. Do not restore the old negative `!halted` logic. |
| `63994db6`: descriptor-bound secret read, symlink refusal, bounded growth read | `apps/relayer/src/secrets.ts` reexports the shared module. The full `loadSecret` function and all three original `secret file identity` cases are byte-identical in `packages/relayer-guard/src/secrets{,.test}.ts`. | Retained through a module move. The old app test pathname's absence is not lost coverage. |

Static block identities are saved in `guard-source-proof.json`:

| Compared block | Equal bytes | SHA-256 |
| --- | ---: | --- |
| Descriptor-bound `loadSecret` | 2,613 | `5132fe406f281df3305571dce83e36a3154bc0439dd99057ce4e19f61d1e0f0b` |
| D3 queued-deadline test | 1,194 | `31a96713f431a13865290a8bb5914865de5085fc857757de297e2d62d02ccb45` |
| AR2 original regrowth test | 1,760 | `06542d45fd95cea446fff8cfdb10191594fe5b0974c94eae7bd1acd33884aaf5` |
| Original three secret-file tests | 951 | `475379b0fd20b3e1296dc17b912dfb7ccf59406d723350f664442d177a32e000` |

These are source-equality results, not execution results. The proof includes exact original/current blob IDs and extracted bytes. `guard-original.diff` preserves the complete 15-path historical diff. The 12-path parent and 15-path child both remain valuable historical provenance, without a demonstrated new beta implementation obligation.

## Canonical recovery checkpoint

The checkpoint has 19 own commits and 188 changed paths relative to merge base `edb0051eb89bd135c73733d9db14569aa000662d`. The complete path map records 22 exact current-main blobs and 11 absent current-main paths. These mechanical counts do not mean 166 missing changes. The absent paths are historical evidence/handoffs, old vendor artifacts and the vendor-specific SBOM test.

The focused core reconciliation found:

- **Seller recovery lifetime and retry:** controlled-decryption cancellation, unmount, session-replacement wiping and same-file retry cases remain in `SellerKeys.recovery.test.tsx`. Completion ownership and actual-store refresh are retained and expanded in the completion/storage tests and current SellerKeys operations.
- **Vault-passphrase identity change:** donor `c0d1c5c` expected both unsaved fields to become empty. Main's session effect invokes `forgetTyped` → `suggestVaultPass`, replaces typed text with a fresh generated suggestion and clears confirmation. Main tests cover generated suggestions and removal of typed secrets on idle lock. The old empty/empty literal oracle conflicts with this newer UI; no missing clearing implementation was found. This review does not claim the exact old scenario still exists as an identical test.
- **Payment acceptance:** `payExec.acceptance.test.ts` keeps the token/amount preview-to-wallet assertions and adds current journal setup, returned-hash retention and no-second-wallet-request checks.
- **Sweep signing lifetime:** `c729f5e9`'s held-gas-price, cleared-session oracle remains in `Sweep.test.tsx`, with additional zero-further-RPC and empty-journal assertions and wrapper cleanup.
- **Sweep attempt races:** the old in-memory `tryRecordSweepAttempt` design is superseded by `onBeforeHandoff` → `beginSweepAttempt`, which rechecks the current unresolved lock and persists before handoff. `resolveSweepAttempt` retains the compare-and-swap check for late status responses. `state.sweep.test.ts` covers the stale status/CAS cases; current view tests cover reload and storage-refusal outcomes. Old callback names and view titles are not an adequate uniqueness test.
- **Late approval expiry:** the donor's single invoice case is covered by the current invoice/buffer expiry matrix, retaining the confirmed approval hash, refusing payment and preserving honest outcome text. Later unknown-outcome cases are also present.
- **Recovery browser source:** the original independent-profile restore/re-encrypt and damaged/occupied-vault cases remain, with explicit current backup/step-up flows, KDF-aware waits and added wrong-passphrase retry. No browser was run.
- **Worker/receipt source:** the real CSP Worker journey remains and is expanded with signed-invoice reconciliation, receipt consent and exported-byte import checks; lean receipt behavior is more restricted. No scanner fixture or execution was duplicated.
- **Lean build evidence:** `localBuildProfile.mjs` explicitly names the 371d235 selection/public-copy basis and retains report containment, exclusive writes, bounded public copying and module evidence. Later code adds stronger actual Worker/output and stopped-product exclusion checks. Restoring the old helper would lose those guards.
- **Vendor dependency repair and excluded programs:** the old vendored dependency strategy and optional product paths are not recovery candidates. The checkpoint is mixed historical work; no blanket merge or feature resumption is recommended.

This focused review does **not** claim every one of the checkpoint's 188 paths has received a fresh semantic audit. Its general historical disposition remains mixed/partially reconciled, with the one specific eligible regression below separated for the coordinator.

## Specific recovery candidate: held permit-RPC expiry

Source: [canonical payExec test](https://github.com/djshellshoxxx/GhostPay/blob/371d235c3e5926014c00e027196b6aa567ea1b82/apps/web/src/lib/payExec.test.ts), blob `e9463157d9628cba6027f7abb61f284127dfadaf`. The reconstructed source first carries it in `71cd067d414888c3a69dace367187b94d74bdf93`.

The test is titled **“blocks final submission when invoice expiry passes during the post-sign permit preflight”**. Its fixture adds `TokenState.beforePermitSimulation?: () => Promise<void>` and waits at the static permit call. It observes one signature, advances the clock while that RPC is held, then proves the final send rejects without another RPC, without `eth_sendTransaction`, and without `wallet.sent`.

The current `preparePayment` success path can still return the preview using its earlier timestamp, while `sendPayment` independently re-reads expiry before RPC or wallet dispatch. Existing tests cover late signatures, ordinary expiry, RPC failure, nonce consumption and fallback behavior, but not this held post-sign RPC continuation.

The bounded overlap audit inspected all **174 current open PR heads**, reduced their `payExec.test.ts` files to **11 distinct blobs**, and found no donor title or fixture hook. More substantially, 10 of those blobs contain the same 118-line permit section as main (SHA-256 `e69d4d435fc9a1f817a12637799d128a6bc9de0f68679c47d5875d8d25f4f584`); the remaining older blob lacks that section. Four extra `payExec.acceptance.test.ts` blobs have no comparable permit seam. The shared permit section and the current production path were reviewed, so the finding does not rest on a missing title alone.

No active owner for this exact regression seam was found. The isolated test-only port can proceed under root coordination after its fresh claim check. Preserve current journal fixtures and R04-3 transport-failure assertions; do not replace the donor file wholesale. Release the held gate during cleanup if an intermediate assertion fails. Production behavior needs no change for this recovery.

Deliverables:

- `permit-donor-test.txt`: exact 33-line donor test; excerpt SHA-256 `c1cae67aebfc9f29e63bbe66cc6098a88e8261497d4990e6baed1ace197ecc58` before the artifact's final newline.
- `permit-donor-fixture.txt`: exact enclosing fixture excerpt; SHA-256 `bd4070d1fdf310dfe3a31542137d77e89cc9a3a75cf13b08dc58f285d1fd7ac1`.
- `permit-test-candidate.json`: full pins, source boundaries, preserved assertions, ownership and qualification limits.
- `permit-path-ownership.json`: all 174 target-path rows, current-source section proof and additional test blobs.

The candidate remains **unqualified by this review**. Root must qualify the exact resulting source, obtain independent review and observe normal integration gates. This report establishes source provenance and a bounded recovery opportunity only.

