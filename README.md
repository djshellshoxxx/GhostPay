# GhostPay

<a href="https://djshellshoxxx.github.io/circuitdriftlabs/"><img src="apps/web/public/cdl-mark.svg" alt="Circuit Drift Labs" width="48" height="48"></a>

[Explore Circuit Drift Labs](https://djshellshoxxx.github.io/circuitdriftlabs/) · [Project index](https://djshellshoxxx.github.io/circuitdriftlabs/#projects)

Experimental **software artwork** exploring client-side invoices and stealth-address payments. The functional descriptions, development status, risks, licensing and acceptance gates below remain applicable.

GhostPay is an open-source project for client-side invoice creation and stealth-address payments on EVM networks. A seller publishes one stealth meta-address; every payment goes to a fresh one-time address that only the seller can find and spend from.

The goal is to reduce address reuse and limit routine exposure of invoice details. Blockchain transactions and much of their metadata remain public, so GhostPay does **not** claim anonymity or unlinkability. See [what it does not hide](docs/user/privacy-limits.md).

## Owner beta scope — 2026-11-25

The owner has stopped GhostStore, GhostTeams, GhostTips, merchant dashboard/analytics, GhostID, GhostPOS, GhostBridge/P2P-Offramp integration, fiat conversion and P07 device synchronization, each archived or deferred; the earlier multi-chain-routing stop also remains in force. Preserve existing work and keep integrated code dormant. These are excluded from beta and v1.0 and must not be restarted automatically. The core protections those products shared stay in scope, including one-time receiving addresses, encrypted invoices and backups, independent recovery, and disclosure of what RPC providers and other external services can see. See [the binding scope and preserved-core boundaries](docs/ai/STOP_WORK_20261125.md) and [the privacy-payment beta proposal](docs/product/PRIVACY_PAYMENT_BETA.md). The scope decision does not claim a qualified or published release; dated records in [the status archive](docs/archive/README_STATUS_2026-11.md) are historical evidence.

## Owner scope update — 2026-12-15

The owner selected an established-cryptography-first policy: Privacy Pools v2 is the selected future confidential settlement protocol, and its integration is **paused** until official SDK access exists (no reimplementation, no substitute). RAILGUN is deferred, custom P14 shielded-pool circuits, settlement and contracts are frozen, and FHE and hybrid FHE are canceled. Existing code, tests and evidence are preserved and dormant. The beta targets standard payments, recovery and release qualification; GhostPay still does not offer confidential settlement. See the [owner scope](docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md) and the [scope reconciliation](docs/ai/SCOPE_RECONCILIATION_20261216.md).

## Status (read this first)

Snapshot of `main` at `a9a42a256`, written 2026-12-24. GhostPay is pre-audit testnet software in source form. Nothing is deployed, hosted or released.

| Question | Honest answer |
|---|---|
| Is it audited? | **No.** Only self-run and AI-assisted reviews exist ([`docs/audits/`](docs/audits/)). There is no independent third-party audit. |
| What is the current target? | A static GitHub Pages browser beta on testnets ([scope and limits](docs/pages/README.md)). CLI, relayer, server and native app releases are not part of it. |
| Are contracts deployed? | **No** public-chain deployment is recorded. [`deployments/`](deployments/) holds only an unsigned local anvil record, [`apps/web/deployments/`](apps/web/deployments/) bundles no manifest and no release key is configured, so the web app disables ordinary payment. |
| Is the site published? | **No.** The Pages build and a manual deploy workflow are on `main`, but GitHub Pages is not enabled for the repository and there is no release or tag. |
| Which chains are enabled in code? | Seven testnets are enabled in [`chains.ts`](packages/chain-adapters/src/config/chains.ts): Ethereum Sepolia, Base Sepolia, OP Sepolia and Arbitrum Sepolia, Polygon Amoy, BNB Smart Chain Testnet and Avalanche Fuji. Mainnets remain disabled. |
| Does hosted CI pass? | **Not established for `a9a42a256`.** The repository is public and hosted jobs run. The last passing `CI` run on `main` was on `26af59111` (2026-12-20). Later runs on `main`, including `a9a42a256`, stopped before any job started (account billing). On 2026-12-24, on three unrelated pull requests based on `a9a42a256`, the Pages build and verification passed, but both browser journeys on a local anvil chain (`Beta acceptance` and the `Pages` acceptance job) failed with the same tests. |
| What else has been run? | Local build, typecheck, lint, unit, anvil and browser runs are recorded with their limits in [the handoff](docs/ai/HANDOFF.md). They do not qualify real wallets, funded public-chain operations, Safari or physical devices. |
| Can I use it with real money? | **No.** Do not. Contracts are immutable once deployed and the audit round has open findings. |

**Remaining owner steps**, in order (details in the [owner checklist](docs/pages/README.md#owner-checklist)):

1. Protect `main` and the `v*` tags.
2. Accept or reject [ADR-0029](docs/adr/ADR-0029-github-pages-static-beta.md) and choose a serving origin.
3. Publish the demonstration build, with payments disabled.
4. Deploy to one testnet, create the release key, set the repository variables and sign the manifest ([procedure](deployments/README.md#procedure)).
5. Run the external testnet qualification and record it.
6. Before calling anything released: complete the [security reporting](SECURITY.md) details, decide the [licence](#licence) and arrange an independent review.

Before steps 3 and 4: `CI` and both local-chain browser journeys (`Beta acceptance` and the `Pages` acceptance job) must pass on the commit you publish. The web builds in `ci.yml`, `hosting-kit.yml`, `nightly.yml` and `release.yml` read the `GHOSTPAY_RELEASE_PUBKEYS` repository variable, so set it (step 4) before you open the pull request that adds a signed manifest.

Open findings are tracked in the audits: [completion gates](docs/audits/08-completion-gates.md), [completeness audit](docs/audits/01-completeness-audit.md), [contracts review](docs/audits/02-security-review-contracts.md), [client and relayer review](docs/audits/03-security-review-client-relayer.md) and [design analysis](docs/audits/04-independent-design-analysis.md). The dated CI records that were in this section are kept in [the status archive](docs/archive/README_STATUS_2026-11.md).

## Screenshots

Captured from the Vite dev server (`npm run dev --workspace @ghostpay/web`) on a clean checkout, with no deployment manifest loaded, so payment is disabled. The app currently ships with minimal, largely unstyled markup.

| Seller keys (keys stay in memory by default) | About and privacy (who learns what) |
|---|---|
| ![Seller keys page of the GhostPay web app](docs/screenshots/seller-keys.png) | ![About and privacy page listing what GhostPay does not hide](docs/screenshots/privacy.png) |

## Package map

| Path | What it is |
|---|---|
| `packages/contracts` | Foundry project: `GhostPayRouter` (checkout, 25 bps fee, ERC-5564 announcement), `GhostPaySweepRelayer` (gas-sponsored sweep via EIP-712 + ERC-2612 permit), `PolicyAccount` and `PolicyAccountFactory` (experimental; see [ADR-0014](docs/adr/ADR-LOG.md)), and `GhostPayPolicyRouter` (see below). No owner, proxy, pause or admin. Not deployed. |
| `packages/core-crypto` | Scheme-1 stealth key derivation, view-tag check, metadata builders, non-serialisable secrets. |
| `packages/invoice-schema` | Invoice schema, strict parser, signing, AES-GCM envelope, `#gpi=v1.` link format. |
| `packages/chain-adapters` | Chain and token allowlists, fee maths, deployment-manifest validation, RPC, log scanning, router and sweep builders, quote reading. |
| `packages/btc-silent-payments` | BIP-352 Silent Payments: keys, addresses, sender derivation, scanning, spend-key derivation, Bitcoin `ChainAdapter`, and signed PSBT/raw-tx sweeps (`buildSpendTransaction`, software keys only). Used by the web app's Bitcoin view. Official vectors pass; mainnet stays disabled. |
| `packages/policy-scheme` | Client side of the policy-account scheme `0x47500002` (policy hash, limits tree, scheme-2 meta-address, derivation, EIP-712 and calldata). Used by the web app's disabled experimental testnet feature; not ordinary invoices or the relayer. See [ADR-0027](docs/adr/ADR-0027-policy-end-to-end-gates.md). |
| `packages/relayer-guard` | Relayer abuse controls: circuit breaker, trusted-proxy client IP, token-bucket limiter, loss budget, and a challenge module (HMAC question challenge; raises bot cost only). The relayer uses the guard controls; challenge storage is optional and is not proof of identity. |
| `packages/secret-box` | Closure-held secret bytes with scoped wiping (guardrail, not a security boundary). Used for web session secret handling. |
| `packages/tx-review` | Pre-sign decoder and reviewer for transactions and EIP-712 payloads. Used by web sweep transaction review. |
| `packages/address-safety` | Address and display-text safety checks (strict parse, lookalikes, fingerprints, payee trust, text sanitising). Used by web sweep and display-text flows. |
| `packages/ops-monitor` | Operator-run, read-only chain-side probes (manifest drift, fee-recipient health, release integrity, hot key, announcement rate, RPC disagreement). **Not wired in anywhere; never run against a live network.** |
| `apps/web` | React 19 + Vite static app: seller keys, invoice creation, pay, scan, sweep, receipt verification, public device pairing, local reconciliation, backups and settings. Full and lean builds intentionally expose different optional features; see the [product guide](docs/user/product-guide.md). |
| `apps/relayer` | Node gas-sponsorship relay service for sweeps (stateless quotes, simulation, budgets, circuit breaker). |
| `deployments/` | Manifest schema and format notes. No real manifests yet. See [`docs/DEPLOYMENT_MANIFEST.md`](docs/DEPLOYMENT_MANIFEST.md). |
| `test-vectors/` | Pinned scheme-1 vectors and their provenance. |
| `scripts/`, `.github/workflows/` | Release build, verification and CI scripts (being added; see [`docs/operators/release-and-verify.md`](docs/operators/release-and-verify.md)). |
| `docs/` | Specifications, ADRs, threat model, audits, user guides, operator runbooks, feature reviews. |

**Further workspaces** (all pre-audit; most are testnet proofs of concept or pure-logic libraries; each has a README with its own limits). The list above is not exhaustive: `ls packages` is authoritative.

- Product and CLI: `packages/cli` (`ghostpay` binary: invoices, webhooks, schedules, splits, batch payouts, exports, sandbox, doctor; offline by default), `sdk`, `plugin-api`, `payment-uri`, `qr-exchange`, `i18n`, `donation`, `sandbox`.
- Merchant: `merchant-billing`, `merchant-hooks`, `merchant-ledger`, `merchant-multisig`.
- Other chains: `btc-family`, `btc-payjoin`, `chain-evm-extra` (config-only manifests), `chain-solana` / `solana-stealth`, `chain-tron` / `tron-adapter`.
- Privacy options (testnet PoC; **dormant or paused under the 2026-12-15 owner scope**, see above): `amount-blur`, `hops`, `hygiene`, `metadata-hardening`, `payer-sponsor`, `payer-hiding-contracts`, `privacy-pipeline`, `privacy-profiles`, `confidential-amounts`, `confidential-contracts`, `external-pools*`, `pool-*` (shielded pool; the circuits use an INSECURE DEV CEREMONY; `pool-prover` and `pool-circuits` are GPL-3.0 toolchain packages, licence is an open owner decision), `net-transport`, `net-harness`, `pir-two-server`, `scan-source`.
- Usability logic (pure, no UI): the `ux-*` packages.

Several of these (for example `cli`, `payment-uri`, `qr-exchange`) are built by `npm run build:libs`.

Workspace wiring is checked by `@ghostpay/*` imports. The web app (`apps/web/src`) imports `address-safety`, `btc-silent-payments`, `chain-adapters`, `core-crypto`, `invoice-schema`, `net-transport`, `payment-uri`, `policy-scheme`, `qr-exchange`, `scan-source`, `secret-box`, `solana-stealth`, `tron-adapter`, `tx-review` and `ux-vault`; the relayer (`apps/relayer/src`) imports `chain-adapters` and `relayer-guard`. Other packages remain standalone unless their package-specific documentation says otherwise.

Each package has its own README and a `DEVIATIONS.md` listing where the code differs from the specs. Where a README and the code disagree, the code wins and the discrepancy is a bug in the README.

## Build and test

Requirements: Node >= 22 (`engines` in `package.json`; CI uses 22), Foundry 1.8.5 for the contracts.

```bash
npm ci --ignore-scripts      # install exactly what package-lock.json says, run no install scripts (the CI form)
npm run build:libs           # REQUIRED before typecheck/test/build: workspaces resolve each other through dist/
npm run typecheck
npm run lint
npm test                     # vitest with coverage thresholds in every workspace that has a test script
npm run build --workspace @ghostpay/web    # also runs the bundle scan (`apps/web/scripts/scan-bundle.mjs`, run as `postbuild`)
npm run test:e2e --workspace @ghostpay/web # Playwright; needs a Chromium build (not run by `npm test`)
npm run ci:scan-secrets      # scripts/scan-secrets.sh
npm run ci:check-actions     # scripts/check-actions-pinned.sh
npm run release:build        # scripts/release-build.sh
npm run release:repro        # scripts/repro-check.sh
```

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs these jobs; docs-only pull requests (only `docs/` or `*.md` changed) skip the heavy ones:

- `ts-typecheck` (`npm run typecheck`), `ts-lint` (`npm run lint`) and `ts-check` (`npm run build`, the build-profile and example guard tests, `node scripts/i18n/check.mjs`, `npm audit --omit=dev --audit-level=high`) run in parallel.
- `ts-test` (seven shards: `core-crypto`, `btc-silent-payments`, `web`, `confidential-contracts`, `rest-0`, `rest-1`, `rest-2`): `npm test` per workspace; the `rest-N` shards split the other workspaces except `apps/relayer`.
- `ts-test-relayer`: `forge build` in `packages/contracts`, then `npm test -w apps/relayer` with `REQUIRE_ANVIL=1` (anvil e2e).
- `e2e`: `npx playwright install --with-deps chromium`, then `npm run test:e2e --workspace @ghostpay/web`.
- `contracts-test` (`forge build --sizes`, `forge test`), `contracts-coverage` (`forge coverage --ir-minimum --report summary --report lcov --report-file lcov.info`), `contracts-static` (`forge fmt --check`, `bash scripts/check-natspec.sh`, `forge snapshot --check`), `contracts-slither` (slither 0.11.6, solc 0.8.28, `--fail-medium`).
- `secrets-and-egress`: `scripts/scan-secrets.sh`, `scripts/check-actions-pinned.sh`, `scripts/check-tx-origin.sh`.
- Required-check gates: `typescript` (needs `ts-typecheck`, `ts-lint`, `ts-check`, `ts-test`, `ts-test-relayer`) and `contracts` (needs `contracts-test`, `contracts-coverage`, `contracts-static`, `contracts-slither` and `contracts-extra`). `e2e`, `ghostid-native` and `lean-candidate` are not part of either gate.

The commands above describe the available gates. Executed checks, source revisions and unavailable
checks for this assignment are recorded in the [product completion ledger](docs/handoffs/PRODUCT_COMPLETION_HANDOFF.md).
Do not interpret a listed command as a passing result. The following October results are retained as
historical evidence; their earlier failures and skips do not establish the current branch's status.

Re-checked 2026-11-11 (Node 22.22.0, sandbox without Foundry or internet): `npm ci --ignore-scripts` and `npm run build:libs` succeed and the apps/web dev server serves the app. A full `npm test` was not completed: it stops at `@ghostpay/confidential-contracts` (`hardhat test` needs to download a Solidity compiler, which the sandbox could not reach) and later workspaces, including `apps/web`, did not finish within the time cap. Every workspace that ran before that point passed. The older snapshot below predates many added packages.

Full `npm test` on integration SHA `1ca74abb`, 2026-11-14: 11532 passed, 1 failed, 80 skipped across the workspace totals in that run. `@ghostpay/confidential-contracts` (hardhat) printed no totals there (compiler download blocked). The one failure (`apps/web` `Settings.test.tsx`) was fixed in `1f57b167`. Per-workspace counts: [`docs/remote/STATUS.md`](docs/remote/STATUS.md).

Verified on a clean checkout of an earlier `HEAD` on 2026-10-21 (Node 22.22.0, npm 10.9.4): `npm ci --ignore-scripts`, `npm run build:libs` and `npm test` succeed. Test counts at that time: btc-silent-payments 286, chain-adapters 216, core-crypto 54, invoice-schema 174, relayer 192 passed + 1 skipped, web 320. The skipped relayer test is the anvil end-to-end test; it skips when `anvil` or `packages/contracts/out` is missing (set `ANVIL_BIN`, run `forge build` first). The newer [`docs/remote/STATUS.md`](docs/remote/STATUS.md) records per-package counts and coverage from the latest local run (2026-10-21: e.g. btc-silent-payments 299, policy-scheme 60, relayer 193, forge 377 tests in 23 suites) and its failures (one `forge coverage --ir-minimum` test fails). Counts change as work lands; treat them as a snapshot, not a guarantee. Note: `apps/relayer/src/e2e.anvil.test.ts` reads `REQUIRE_ANVIL=1` (and `CI=true`) and fails, rather than skipping, when anvil or the contract artifacts are missing. CI sets `REQUIRE_ANVIL=1`.

Contracts (from `packages/contracts`):

```bash
forge build
forge fmt --check
forge test                                  # default profile: 10 000 fuzz runs, invariants 256 x 50
FOUNDRY_PROFILE=dev forge test              # quick loop
bash scripts/check-natspec.sh
```

`packages/contracts/foundry.toml` pins portable `solc_version = "0.8.28"`. For offline development,
use the same compiler in Foundry's cache or set `FOUNDRY_SOLC` to its local path; no configuration edit
is needed. Run the complete test suite, including the adversarial cases under `test/audit/`.

Forge result when this README was first written: 231 tests passed without `test/audit/`, plus 43 audit PoC tests. [`docs/remote/STATUS.md`](docs/remote/STATUS.md) (2026-10-21 run) records 377 passing in 23 suites, `forge fmt --check` and `forge snapshot --check` passing, and one test failing only under `forge coverage --ir-minimum`.

This product work does not establish public-chain acceptance, Firefox/Safari coverage or physical-wallet
qualification. Echidna and mutation results below belong to their linked local-run reports.

### GhostPayPolicyRouter

`packages/contracts/src/GhostPayPolicyRouter.sol` is the scheme-2 checkout router. Like `GhostPayRouter` it takes the 25 bps floor fee, forwards the net amount and emits an ERC-5564 announcement with the 57-byte metadata, but it only pays policy accounts: the caller passes `(owner, policyHash)` and the router requires `stealth == FACTORY.predictAddress(owner, policyHash)`. The announcement uses scheme id `0x47500002` (this addresses audit finding M-02 for the router path). Entry points: `payERC20`, `payERC20WithPermit`, `payNative`, `payERC20WithBuffer`; announcer, fee recipient and factory are immutable; no owner, pause or upgrade path. Deploy script: `packages/contracts/script/DeployPolicyRouter.s.sol`; client calldata in `packages/policy-scheme/src/router.ts`. It is not deployed and not enabled in the app or relayer (ADR-0014 gates still apply).

### Echidna and mutation testing (local runs only)

- Echidna harnesses: `packages/contracts/test/echidna/Echidna{Router,Sweep,Policy}.sol` with shared config `packages/contracts/echidna.yaml` (property mode, 300 000 calls each). Results and limits: [`docs/remote/contracts-assurance.md`](docs/remote/contracts-assurance.md). `echidna_canary_*` properties are expected to fail by design.
- Mutation testing (gambit, 582 mutants over the five contracts): 565 killed before new tests, 573/577 (99.3 %) after adding `packages/contracts/test/mutation_local/` (4 files); the 4 survivors were triaged as equivalent mutants. Details and limits (dev-profile fuzz runs): [`docs/remote/mutation-results-local.md`](docs/remote/mutation-results-local.md).
- Neither is in CI. These are the authors' local results, not independently reproduced, and not an audit.

### BTC spending

`@ghostpay/btc-silent-payments` powers the web app's Bitcoin view. It can sweep detected Silent Payment outputs: `buildSpendTransaction` derives the BIP-352 spend key per output, builds and signs a key-path PSBT/raw transaction (software keys only; hardware wallets out of scope) and self-verifies the signatures. It is verified against the official BIP-352 vectors and noble schnorr, not against Bitcoin Core or a network; mainnet remains disabled.

### Pages prototype

A prototype static build of `apps/web` sits on an orphan `gh-pages` branch; GitHub Pages is not enabled for the repository, so it is not served (procedure, CSP limits, theme overlay): [`docs/remote/pages-prototype.md`](docs/remote/pages-prototype.md). It carries no deployment manifest; it is not a hardened production host and does not change the [Hosting](#hosting) position.

## Documentation

Start with these, in order:

0. [Documentation index](docs/INDEX.md) and [remote-extensions check status](docs/remote/STATUS.md)
1. [Spec review and corrections](docs/SPEC_REVIEW.md) (resolves conflicts between the older documents; read first)
2. [Fee schedule and revenue architecture](docs/FEE_SCHEDULE.md)
3. [Contracts specification](docs/CONTRACTS_SPEC.md), [Web app and relayer specification](docs/APP_AND_RELAYER_SPEC.md), [Multi-chain specification](docs/MULTICHAIN_SPEC.md)
4. [Architecture decision records](docs/adr/ADR-LOG.md) (ADR-0011..0015 cover chains/tokens, quotes, fees, policy accounts, hosting)
5. [Threat model](docs/threat-model/THREAT_MODEL.md) and [Security policy](SECURITY.md)
6. [Deployment manifest](docs/DEPLOYMENT_MANIFEST.md) and [third-party register](THIRD_PARTY.md)

For users (plain language): the [product guide](docs/user/product-guide.md), [merchant setup](docs/guides/getting-started-merchants.md), [technology attribution](docs/user/technology-attribution.md), and [user-guide index](docs/user/README.md). The built website includes local Help and Privacy pages. For operators: [docs/operators/](docs/operators/) (relayer runbook, deployment runbook, mirror hosting, local scanner and RPC, chain-enablement checklist, release and verification). Per-feature security reviews: [docs/reviews/](docs/reviews/).

Older, broader planning documents (partly superseded; stale parts are annotated in place):

- [Post-Launch Feature Expansion and Advanced Security Roadmap](docs/POST_LAUNCH_FEATURES_SECURITY_ROADMAP.md)
- [Security, QA, DevOps, and Feature Expansion Playbook](docs/SECURITY_QA_DEVOPS_PLAYBOOK.md)
- [Developer Specification and Execution Blueprint](docs/DEVELOPER_SPECIFICATION.md)
- [Master Blueprint](docs/MASTER_BLUEPRINT.md)

Standards:

- [EIP-5564: Stealth Addresses](https://eips.ethereum.org/EIPS/eip-5564)
- [EIP-6538: Stealth Meta-Address Registry](https://eips.ethereum.org/EIPS/eip-6538)
- [ERC-4337: Account Abstraction](https://eips.ethereum.org/EIPS/eip-4337)

## Fees (summary)

Full text: [docs/FEE_SCHEDULE.md](docs/FEE_SCHEDULE.md) and the user-facing [fees guide](docs/user/fees.md).

- **Checkout fee: 0.25 % (25 bps), rounded down**, charged by `GhostPayRouter` on payments routed through it. Payments below 400 base units pay no fee. The fee recipient and rate are immutable per deployment and are shown in the app from the deployment manifest.
- **Paying the stealth address directly costs no GhostPay fee.** The fee is only enforceable where funds pass through GhostPay's contract; a payer can bypass it and forks of the client can remove it. This is by design and disclosed.
- **Gas-sponsored sweep:** a relayer fee of `max(gas cost x 1.10, 50 bps)`, capped at 300 bps, taken from the swept token amount and fixed inside the seller's signature. Policy-account creation has a flat fee (contracts only; no UI).
- The owner's wallet is never hard-coded in source. The fee recipient address is a deployment-time value that the owner still has to decide (SPEC_REVIEW section D).

## Security limitations (summary)

Full text: [privacy limits](docs/user/privacy-limits.md) and the [threat model](docs/threat-model/THREAT_MODEL.md).

- Pre-audit software. Nothing here is a guarantee.
- Payer, amount, token, timing and the use of the GhostPay router are public on-chain.
- **A sweep can undo the privacy:** the payer knows the stealth address, so the payer (and anyone) can follow the funds to your destination wallet. Use a fresh destination. A relayer sees owner, destination, amount and timing. Gasless is not unlinkable (audit D1, D8).
- An invoice link is a bearer secret: anyone with it can read the invoice. Browsers may keep the link in their history database even though the app clears the address bar (audit S3-03).
- A compromised frontend can steal keys. The ordinary payment path checks manifest signatures against bundled release keys and verifies deployment readback. Real release trust roots and deployment evidence remain prerequisites. The in-app release-hash widget cannot detect a tampered host.
- Announcement discovery is separate from verified payment evidence. Unverified payer-supplied metadata, imported history and seller-signed receipts must not establish payment. The disabled scheme-2 flow has its own remaining acceptance gates.
- The fee recipient is immutable: if it is blacklisted by a token issuer or cannot receive ETH, checkout for that asset stops until a new router is deployed (audit D5 / contracts M-01).
- Fiat-priced invoices are disabled in practice: no oracle feed addresses are configured (ADR-0012).
- Policy accounts (scheme `0x47500002`) have an experimental testnet client behind a disabled feature flag. The complete supported flow and lost-key recovery remain unqualified; see [ADR-0027](docs/adr/ADR-0027-policy-end-to-end-gates.md).

## Hosting

**Hosting is intentionally not configured yet.** There is no deployment target, domain, `ghostpay.eth` record, IPFS pin, Tor mirror or Pages setup, and the release workflow deliberately stops at a draft release. See [ADR-0015](docs/adr/ADR-LOG.md) for the gating decision.

What must happen first:

1. **Deployment manifests exist and are verified:** contracts deployed on a testnet with a throw-away recipient, then a reviewed manifest, bytecode hashes read back from the chain, and the manifest compiled into the hashed bundle (see [DEPLOYMENT_MANIFEST.md](docs/DEPLOYMENT_MANIFEST.md); implementation in progress).
2. **Fee recipient decided by the owner:** a hardware wallet or multisig that accepts ETH and is unlikely to be blacklisted ([deployment runbook](docs/operators/deployment-runbook.md)).
3. **Signed releases:** signed tag, `SHA256SUMS`, SBOM, reproducible build, and a verification procedure users can follow from a separate machine ([release and verify](docs/operators/release-and-verify.md)). The fingerprint of the signing key has not been published.
4. **Legal review and terms:** the fee model, sanctions and compliance position (ADR-0006), a terms page and a privacy notice for any hosted frontend or relayer. This is an owner action and has not happened.
5. **A host with header control** (Cloudflare Pages `_headers`) as the primary target; GitHub Pages only as a degraded mirror ([mirror hosting](docs/operators/mirror-hosting.md)).

## Licence

No licence has been chosen. All packages are marked `UNLICENSED`; this is an open owner decision (SPEC_REVIEW section D). Third-party licences are listed in [THIRD_PARTY.md](THIRD_PARTY.md).
