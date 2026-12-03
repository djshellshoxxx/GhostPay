# Handoff: metadata-hardening, Bitcoin verification and five-lens review (2026-12-03)

- PR: #813, draft, branch `claude/dazzling-johnson-6g96er`. It supersedes #643, which is its ancestor.
- Worker: session `01KtKj8ipU5363ybTuSpgJZK`. Lead integration: session `01KtKj8js7qBC4HdfskFxjiV`.
- Merge decision: the lead's. This worker did not merge, close PRs or touch the lock branch.

## What changed

- **Package `packages/metadata-hardening` only.**
  - Plus its docs: `docs/remote/privacy-specs/{metadata-hardening,audit-metadata-hardening}.md`, `docs/remote/privacy-specs/wiring/metadata-hardening.md`, this handoff, and the `docs/ai/ACTIVE_WORK.md` status line.
  - The package stays **dormant**: nothing in `apps/*` or any other workspace imports it.
  - No contract, relayer or app change. Shared files touched by this PR:
    - `.github/workflows/ci.yml`: the `metadata-hardening-smoke` job, the `changes.metadata_hardening` output, and the `typescript` aggregate `needs`;
    - `packages/metadata-hardening/package.json`: devDependencies only;
    - `package-lock.json`: a one-line devDependency link;
    - `THIRD_PARTY.md`;
    - `.claude/skills/ghostpay-package-map/PACKAGE_MAP.md`.
- **Review.** Five read-only AI review lenses produced 18 confirmed findings, and the re-verifier found two more (WEB-5, WEB-6). All are fixed test-first.
  - Report: [`packages/metadata-hardening/docs/audit-20261203.md`](../../packages/metadata-hardening/docs/audit-20261203.md).
  - Regression tests: `src/audit-20261203.test.ts`.
- **Re-verification.** A separate agent, which wrote none of the fixes, re-checked them over four rounds.
  - Its bypasses of the first fixes were confirmed against Chromium and fixed with new red-then-green tests:
    - tx fields inherited through a nested null-prototype object or via `dataSuffix`;
    - getter-based check-then-send in log filters;
    - foreign-content and noscript anchor-lint misses;
    - a quadratic noscript scan;
    - `<base target>` and `<area>`;
    - `toJSON` on filter arrays;
    - named and whitespace-padded targets.
- **Bitcoin.** The items the PR left open (BIP-326, silent-payment ordering, PSBT round trip) were done in `bf6278f4`, and the Bitcoin lens confirmed them correct.
- **Light fuzz and stress.** `src/fuzz-stress.test.ts`.
- **Lead review of `a3f44296`.** Security was clean. The follow-up fixes are in the audit report under "Lead review":
  - the silent-payment change address;
  - the CSP wiring doc;
  - derivation known-answer vectors and a decision note (`docs/DERIVATION.md`);
  - getter TOCTOU fixes;
  - lint gaps;
  - topic offsets;
  - MH-WEB-1 wording;
  - CI gating and the aggregate check;
  - `THIRD_PARTY.md`.

## API changes (additive or stricter)

- **New exports:** `pickAllowedTxFields` and `pickLogFilter`. Callers must send these frozen copies, not their own objects.
- **New `UnsafeAnchor.reason` values:** `UNMODELLED_CONTENT` and `BASE_TARGET`.
- **`buildCsp`** emits ten directives. It adds `object-src 'none'`, `base-uri 'none'`, `form-action 'none'` and `worker-src 'self'`.
- **Stricter inputs:** the full list is in the README under "Behaviour changes".

## Verification

Run in `packages/metadata-hardening` unless noted.

| Command | Result |
|---|---|
| `npm ci --ignore-scripts && npm run build:libs` (root) | exit 0 |
| `npm test` (vitest + coverage) | 34 files, 527 passed, 0 failed, 0 skipped. Coverage: statements 99.57 %, branches 98.80 %, functions 100 %, lines 100 %. Thresholds 95/90/95/95 unchanged. |
| `npm run typecheck`, `npm run lint`, `npm run build` | clean |
| `node scripts/browser-smoke.mjs --browser chromium` with `MH_SMOKE_EXECUTABLE_PATH=/opt/pw-browsers/chromium` | exit 0, `failures: []` |
| Firefox and WebKit smoke | not installed in this container; CI job `metadata-hardening-smoke` runs them |
| `node scripts/agent/package-map.mjs --check` (root) | current |
| `bash scripts/check-actions-pinned.sh`; `node --test scripts/tests/workflows.test.mjs …` (root) | all pinned; 46/46 workflow tests pass |
| `bash scripts/scan-secrets.sh` (root) | clean |
| Fail-before evidence | Round 1: 19 of 24 fail on `bf6278f4`. Round 2: 4 of 4 fail on `870b946f`. Round 3: 3 of 3 fail on `3b828f43`. Round 4: 2 of 2 fail on `cd316834`. Lead review: 6 of 6 fail on `a3f44296`. |

## Remaining and open (not blockers for a dormant package)

- **Not run:** anvil, e2e, or any real wallet, RPC provider, relayer or chain-analytics test. Effectiveness is unmeasured.
- **Not reviewed by a cryptographer:** the key-derivation scheme in `derive.ts` (see `packages/metadata-hardening/docs/DERIVATION.md`; it is pinned by known-answer vectors). Every review so far is AI-assisted.
- **Pending:** the `AT-MH-*` acceptance tests and the cross-engine smoke (Firefox, WebKit) on the final head, which runs in CI.
- **Anchor lint:**
  - Sticky foreign mode is noisy on pages with inline SVG.
  - Script double-escape, `srcdoc` and early stops inside `<noscript>` are reported as `UNMODELLED_CONTENT`, not modelled. Character references in `target` are not decoded (they count as a new context).
- **Proxy limit:** a `Proxy` can answer validation checks differently from later reads. That is why the `pick*` copies exist.
- **Accepted open items:** the "Not confirmed or accepted" list in the audit report.
- **Integration:** still required, per `docs/remote/privacy-specs/wiring/metadata-hardening.md`. Nothing is activated.

## Second pass and its re-verification (lead session `01Tj2Ycy7wPgFdvtV3S2yjZm`, 2026-12-03)

- **Same PR, same branch:** #813, branch `claude/dazzling-johnson-6g96er`. This builds on top of the five-lens review above; nothing in it was rewritten.
- **Second pass:** four AI lenses (cryptography, EVM, web and settings). 21 code and test findings were fixed test-first; overlaps with the first pass were kept as tests. Details: "Second pass" in `packages/metadata-hardening/docs/audit-20261203.md`.
- **Independent re-verification, two rounds:** a separate agent that wrote none of the fixes re-checked them.
  - Round 1 found six bypasses (one Medium: SRI token separators), four claim mismatches and two nits, fixed in `68956b2c`..`db17c199`.
  - Round 2 confirmed those closed except the meta referrer lint, and found three more Low issues and three Info items, fixed in `f9ba466c` and `496cf669`.
  - See "Independent re-verification of the second pass" and "Second re-verification" in the same report.
- **Verification at `496cf669`:**
  - 50 test files, 659 tests, coverage 99.69/99.11/100/100.
  - Typecheck, lint and build clean; derive vectors current.
  - Chromium smoke exit 0 (B 51, C 24).
  - Secret scan, package map, action pins and agent script tests clean.
  - Firefox and WebKit run in the hosted `metadata-hardening-smoke` job.
- **Behaviour changes for callers:** README "2026-12-03 second pass". New exports: `pruneSeen`, `coarsenQuoteExpiry`. New lint reason: `FORM_TARGET`. `requireInput` and `resolveRng` are no longer exported.
- **Still open:**
  - CR-4: the invoice does not carry the tag mode.
  - I-3: there is no view-only derivation.
  - `formtarget` is not matched to its form's `rel`.
  - Host separation is a text check only.
  - No cryptographer review of `derive.ts`.
  - The package is not wired into any app.
- **Merge:** per `docs/engineering/PR_CONSOLIDATION_LEDGER_20261203.md`, #813 is W-A "finish-then-merge", and the consolidation lead holds the integration lease. The merge needs green hosted CI on the exact head and either the lead or the owner's go; the PR records the outcome.

