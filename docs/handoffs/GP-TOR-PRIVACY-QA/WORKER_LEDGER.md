# Worker ledger

Lead: Claude Code session `session_01KtKj8m5n8B6F6YsLiRw2jf` (architecture, coordination, security decisions, integration of this
lane only). Branch `nodata/vibrant-volta-lwbndz`, PR #916. Workers run as subagents in workflows; none commits or pushes. Each worker
owns disjoint new paths. Integration and merge authority stay with coordinators #380 and #907.

| Worker | Model tier | Scope | Owned paths | Status |
|---|---|---|---|---|
| inv:donor-tor-prs | Haiku | Donor Tor PRs #308/#320/#363/#835/#436 | read-only | done |
| inv:native-e2e | Haiku | Real-browser/network specs on main, #843 | read-only | done |
| inv:static-artifact | Haiku | CSP, headers, SRI, SW, lean vs full build | read-only | done |
| inv:consent-code | Haiku | Consent, cancellation, disclosure code; fuzz targets | read-only | done |
| inv:owners | Haiku | Open PRs, ACTIVE_WORK claims, I2P/Tor scope material | read-only | done |
| reconcile | session default | Spot-check of 8 load-bearing claims | read-only | done (5 corrections applied) |
| build:torbrowser-harness | Sonnet | Tor Browser harness, SOCKS observer, strace detector, three security levels | `scripts/qa/tor-privacy/lib/**`, `tor-browser-qualify.mjs`, README | running |
| verify:torbrowser-harness | session default | Adversarial check of detection power and results | fixes in the same paths only | queued |
| build:fuzz-stress | Sonnet | Seeded fast-check fuzz + model stress | `apps/web/src/lib/*.torqa.test.ts` | running |
| build:artifact-audit | Sonnet | Full vs lean artifact audit | `scripts/qa/tor-privacy/artifact-audit*.mjs` | running |
| verify:fuzz-artifact | session default | Mutation re-check, evidence check | same paths | queued |

Lead-run setup (2026-12-09): Tor Browser 16.0.4 and Tor Project geckodriver 16.0.4 downloaded from dist.torproject.org and
verified with gpg (primary `EF6E 286D DA85 EA2A 4BA7 DE68 4E2C 6E87 9329 8290`, signing subkey `022D A248 432D 2A0E 0F54 E65E
316C 1FAC D62D 07D9`, "Good signature" on both archives and `sha256sums-signed-build.txt`); archive sha256 `8c2a2a21…121855`,
geckodriver `edb94517…739d7c`. Lean Pages artifact built with `scripts/pages/build-pages.sh` (EXIT 0; 18 files; release exclusions
verified for 383 modules). Context7 documentation lookup was unavailable (connector needs sign-in); APIs were checked against
installed source instead.

Live owners whose runtime files this lane must not edit (2026-12-09): #880 (net-transport, updated 05:17Z), #894
(walletDisclosure.ts), #854/#838/#836 (scanPrivacy.ts, csp.mjs), #847 (net-transport fetchTransport), #821 (journals), ACTIVE_WORK
claims on wallet.ts (2026-12-04) and clipboardPrivacy.ts (2026-12-07). New test files import their exports only.
