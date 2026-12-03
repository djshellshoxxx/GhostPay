# Handoff: metadata-hardening, Bitcoin verification and five-lens review (2026-12-03)

- PR: #813, draft, branch `claude/dazzling-johnson-6g96er`. It supersedes #643, which is its ancestor.
- Worker: session `01KtKj8ipU5363ybTuSpgJZK`. Lead integration: session `01KtKj8js7qBC4HdfskFxjiV`.
- Merge decision: the lead's. This worker did not merge, close PRs or touch the lock branch.

## What changed

- **Package `packages/metadata-hardening` only.**
  - Plus its docs: `docs/remote/privacy-specs/{metadata-hardening,audit-metadata-hardening}.md`, `docs/remote/privacy-specs/wiring/metadata-hardening.md`, this handoff, and the `docs/ai/ACTIVE_WORK.md` status line.
  - The package stays **dormant**: nothing in `apps/*` or any other workspace imports it.
  - No contract, relayer, app, lockfile, CI or dependency change in this round.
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
| `npm test` (vitest + coverage) | 33 files, 518 passed, 0 failed, 0 skipped. Coverage: statements 99.57 %, branches 98.78 %, functions 100 %, lines 100 %. Thresholds 95/90/95/95 unchanged. |
| `npm run typecheck`, `npm run lint`, `npm run build` | clean |
| `node scripts/browser-smoke.mjs --browser chromium` with `MH_SMOKE_EXECUTABLE_PATH=/opt/pw-browsers/chromium` | exit 0, `failures: []` |
| Firefox and WebKit smoke | not installed in this container; CI job `metadata-hardening-smoke` runs them |
| `node scripts/agent/package-map.mjs --check` (root) | current |
| `bash scripts/scan-secrets.sh` (root) | clean |
| Fail-before evidence | Round 1: 19 of 24 fail on `bf6278f4`. Round 2: 4 of 4 fail on `870b946f`. Round 3: 3 of 3 fail on `3b828f43`. Round 4: 2 of 2 fail on `cd316834`. |

## Remaining and open (not blockers for a dormant package)

- **Not run:** anvil, e2e, or any real wallet, RPC provider, relayer or chain-analytics test. Effectiveness is unmeasured.
- **Not reviewed by a cryptographer:** the key-derivation scheme in `derive.ts`. Every review so far is AI-assisted.
- **Anchor lint:**
  - Sticky foreign mode is noisy on pages with inline SVG.
  - Script double-escape is not modelled, and character references in `target` are not decoded (they count as a new context).
- **Proxy limit:** a `Proxy` can answer validation checks differently from later reads. That is why the `pick*` copies exist.
- **Accepted open items:** the "Not confirmed or accepted" list in the audit report.
- **Integration:** still required, per `docs/remote/privacy-specs/wiring/metadata-hardening.md`. Nothing is activated.
