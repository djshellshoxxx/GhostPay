# GhostPay on GitHub Pages

GhostPay's EVM web app as a static site on GitHub Pages: React/Vite files only, running entirely in your browser. There is no GhostPay server, database, relayer or scheduled job behind it.

```
GitHub Pages (static files) -> your browser (keys, invoices, scanning, signing) -> your wallet / your RPC -> EVM testnet
```

**Status: pre-audit testnet beta. Not for real funds.** No external audit has been performed. A Pages build never enables a mainnet: the build refuses any mainnet deployment manifest.

## Release states

| State | Meaning | Current (`main` at `a9a42a256`, 2026-12-24) |
|---|---|---|
| `STATIC_BUILD_READY` | `scripts/pages/build-pages.sh` builds, verifies and hashes the static site | The hosted build and verify job passed on pull requests based on this commit. The browser journey on anvil in the same runs failed |
| `DEMO_DEPLOYED` | The site is published with payments disabled (no manifest) | Not done: GitHub Pages is not enabled. Needs [Owner checklist](#owner-checklist) A and B |
| `TESTNET_BETA_QUALIFIED` | A signed testnet manifest is bundled, and payment and sweep pass on the real testnet through the published site | Not done: nothing is deployed or signed. Needs [Owner checklist](#owner-checklist) C |
| `PRODUCTION_READY` | Real funds | Out of scope. Needs a separate owner decision, independent audit and the ADR-0015 gates |

## For users

### What the site contains

The lean EVM profile only: Seller keys, Create invoice, Pay, Scan and receive, Sweep, Public registry (ERC-6538, testnet), Settings and About. Bitcoin, Solana, TRON, the experimental policy account (scheme 2), the tag archive and merchant embedding are not part of this build.

The site also offers the two offline recovery readers as downloads under `recovery/`, built from the same commit. Help links to them on this copy only. Save them and open the saved copy with the network off.

Payment labels in the lean build stay encrypted in the browser profile. Clearing site data loses them. The seller keystore does not include labels. Only the full build offers encrypted tag archive export and import.

A yellow banner at the top says that you are on the GitHub Pages mirror and whether payments are enabled:

- **Demonstration build.** No deployment manifest is bundled, so every chain says "payments disabled". You can create keys, back them up, and create and open invoices, but you cannot pay, scan or sweep.
- **Testnet beta.** Payments work only on the testnets the banner names, with test assets.

### What stays in your browser

- Seller spending, viewing and signing keys are generated in the page and stored encrypted (passphrase-derived key, AEAD) in this browser's storage. They are never sent to GitHub, an RPC provider or a wallet.
- Scanning downloads public ERC-5564 announcements from your RPC and matches them locally, in a Web Worker, with your viewing key. The viewing key is not sent anywhere.
- A direct sweep signs a plain transfer with the one-time address's derived key inside the page and sends only the signed transaction to your RPC.
- Invoices travel in the link fragment (`#gpi=...`). Browsers do not send the fragment to GitHub Pages.

### What others can see

- **GitHub Pages** sees your IP address, browser and which files you load. It does not see the invoice fragment.
- **Your RPC provider** sees your IP address, the block ranges you scan, the transactions you send and their timing. While scanning, verifying a router payment asks for the one-time address's transfer logs or receipt, which can reveal which announcements matched your keys. If you turn on **Keep checking for new payments while this page is open**, the provider also sees the timing of those repeated requests (about every 60 to 90 seconds while the tab is visible). Plain HTTPS RPC traffic is not anonymous. Use your own node, or an RPC you trust, if this matters. No Tor transport is claimed for this site.
- **The blockchain** shows the payer, the amount, the token, the time and the router call. A sweep from a one-time address to a wallet you already use links the two on-chain.

Details: [privacy limits](../user/privacy-limits.md), [receive and scan](../user/receive-and-scan.md), [sweep and gas privacy](../user/sweep-and-gas-privacy.md).

### Settings you must make yourself

- **RPC URL per chain.** Enter an HTTPS JSON-RPC endpoint without a username, password or fragment. It must allow browser requests from your site origin via CORS. WebSocket URLs are rejected. **Test** checks the reported chain ID only. No provider is built in.
- **Save settings.** Choose **this session only** separately for each primary or second RPC you want to keep in page memory. Reloading clears these entries. Saved endpoints and scan overrides are otherwise stored in plaintext. Avoid keys in URLs.
- **Second RPC.** An optional second provider sees scan queries and can reveal disagreements. If a scan needs that provider and cannot open it, the scan stops. Replace an old WebSocket entry with HTTPS. The app uses no automatic fallback.
- **Scan privacy.** For a local proxy on Pages, use a trusted HTTPS JSON-RPC forwarder on `localhost`, `127.0.0.1` or `[::1]` with CORS configured. The Pages content security policy blocks cross-origin HTTP loopback requests. Choose **Require the private path** to block Direct mode and suppress the direct second RPC when using the proxy. Tor Browser mode uses the browser's existing route. See [Tor and RPC setup](tor-rpc-compatibility.md) for the limits of each mode.
- **Idle lock.** After inactivity, GhostPay locks tags and suspends signing and scanning. It clears seller keys from memory when a complete external copy has been verified or imported. With only a browser vault or an unverified download, the keys remain available for encrypted recovery. A device that slept past the deadline locks as soon as the page is visible or used again.

### Typical flow (testnet beta)

1. **Seller keys:** create keys, set a passphrase, then **back up** (encrypted file), **verify the backup** (pick the downloaded file and type its passphrase; the app decrypts it locally, compares it with the loaded keys and loads nothing) and keep the file somewhere else. Keys without a backup are lost if the tab closes; a download alone shows as "not verified".
2. **Create invoice:** choose the testnet, token, amount and expiry. Copy the link or show the QR code.
3. **Buyer (Pay):** open the link, review chain, token, amount and destination, connect a browser wallet on the right network, confirm. The wallet sends the transaction directly; no relayer is involved. Reloading during a pending payment keeps its hash and blocks a duplicate.
4. **Seller (Scan and receive):** set the RPC, start a scan. The checkpoint survives closing and reopening the browser; the next scan resumes from it.
5. **Sweep:** choose **Directly**. The one-time address pays its own gas:
   - **Native coin payments** can always be swept directly: the fee is deducted from the amount.
   - **ERC-20 payments** need native coin at the one-time address to pay its own gas. This build has no payer gas buffer: buffer-policy invoices (v2, ADR-0024) are made only by the full profile and refused by this one. To sweep an ERC-20 payment directly, first send a small amount of native coin to the one-time address yourself. That transfer links your funding wallet to the one-time address on-chain. The Sweep view says so when the gas is missing. A browser wallet cannot sign for a one-time address and is never asked to.
   - So the direct sweep supported end to end by this release is **native coin**. ERC-20 direct sweeps work with self-funded gas but are not covered by the local-chain acceptance run (the devnet tokens are not on the app's allowlist).
   - The optional relayed sweep needs a relayer URL that you configure yourself. None is provided or required.
6. **Receipt:** sign a receipt for a finalized payment. A receipt is a seller statement; the on-chain transaction is the settlement evidence.

### Verify the files you were served

The release hash on Home is computed by the page itself and proves nothing about a compromised host. Check from a separate machine:

```bash
base=https://djshellshoxxx.github.io/GhostPay
curl -fsS "$base/build-info.json"
```

Compare the commit with the release you expect, then download the `pages-site-<commit>` artifact of that workflow run (it contains `evidence/SHA256SUMS`) and compare each served file, for example:

```bash
curl -fsS "$base/index.html" | sha256sum
```

## For developers

### Build locally

Needs Node 22, `npm ci --ignore-scripts` and `npm run build:libs`.

```bash
GHOSTPAY_PAGES_DEV=1 bash scripts/pages/build-pages.sh "$PWD/../ghostpay-pages"
```

The output directory must not exist and must be outside `apps/web`. Without `GHOSTPAY_PAGES_DEV=1` the script makes a release build: it refuses a modified tree under `apps/web`, `packages` or `scripts`, and `GP_COMMIT` must equal `HEAD`. Build the workspace libraries from source first (`rm -rf packages/*/dist && npm run build:libs`); the script uses them as they are.

| Variable | Meaning |
|---|---|
| `GHOSTPAY_PAGES_ORIGIN` | The serving origin, `https://host[:port]` with no path. Compiled into the wallet gate and recorded in build-info.json and the evidence. A copied Pages build refuses wallet requests on a different scheme, host or port. Required when manifests are bundled. A `*.github.io` origin is treated as shared. |
| `GHOSTPAY_PAGES_ALLOW_SHARED_ORIGIN=testnet` | Accept a shared `*.github.io` origin for a build with testnet manifests. Without it such a build is refused (GP-PAGES-01). |
| `GHOSTPAY_PAGES_DEPLOYMENTS_DIR`, `GHOSTPAY_RELEASE_PUBKEYS` | Release-signed testnet manifests and their public keys. |
| `GHOSTPAY_PAGES_DEV=1` | Test build: a modified tree and a plain-http loopback origin are accepted; the banner and evidence say it is not a release. |

It produces:

- `site/`: exactly what is published. Relative asset references (`./assets/...`), so it works under `/GhostPay/` or any other path. Includes `.nojekyll` and the mirror banner. `_headers` and the public `deployments/` README are removed, because GitHub Pages ignores headers and manifests are compiled into the bundle.
- `evidence/`: `SHA256SUMS` of every published file, the lean module report, `pages-evidence.json` (commit, release or development build, serving origin and whether it is shared, enabled testnet chain ids, manifest digest, lockfile digest) and the build log.

What the build enforces (it stops on any failure):

| Check | Where |
|---|---|
| Lean profile; BTC, Solana, TRON, policy, pools, relayer service and Node built-ins are not rendered | `apps/web/scripts/localBuildProfile.mjs` during the build, re-checked from the module report by `scripts/pages/verify-pages-site.mjs` |
| TypeScript check | `build-pages.sh` |
| No dynamic code, inline script or style, unexpected origins or source maps in the bundle | `apps/web/scripts/scan-bundle.mjs` |
| Deployment manifests: schema, chain id, release signature; testnet chain ids only | `apps/web/scripts/validate-deployments.mjs`, `verify-pages-site.mjs` |
| Meta CSP on every HTML file (`script-src 'self'` or `'none'`; the two offline readers under `recovery/` instead allow only their own inline script and style, by SHA-256 hash), no inline handlers, only relative resource references, `rel=noopener` on new-tab links | `verify-pages-site.mjs` |
| No secret-shaped strings (tokens, PEM keys, RPC URLs with project keys) and no public anvil development keys | `verify-pages-site.mjs` |
| Only allowlisted file extensions (correct MIME types on Pages); no symlinks | `verify-pages-site.mjs` |
| Mirror banner present | `verify-pages-site.mjs` |
| Caller `VITE_*` switches are not inherited (no experimental policy view, no iframe embed mode) | `build-pages.sh` builds with `env -i` |

Serve it like GitHub Pages (no security headers, sub-path) and smoke-test it:

```bash
node scripts/pages/serve-pages.mjs "$PWD/../ghostpay-pages/site" --port 4180 --base /GhostPay/
```

```bash
node scripts/pages/smoke.mjs http://127.0.0.1:4180/GhostPay/ --loopback-preview --commit "$(git rev-parse HEAD)" --timeout-s 0
```

For a build with a configured origin, add `--approved-origin https://your-approved-host` to the local preview command. After publication use `--approved-origin` with the independently approved origin and omit `--loopback-preview`. Smoke then requires both the served URL and the artifact metadata to match the approval. Project paths such as `/GhostPay/` share the hosting origin.

### Real-chain browser acceptance of the Pages artifact

```bash
BROWSER_DEVNET_MODE=pages bash scripts/beta/browser-devnet.sh
```

Starts anvil, deploys the contracts, switches the chain to the Base Sepolia id (84532), signs an 84532 manifest with the public Playwright test key, builds the site with `build-pages.sh`, serves it under `/GhostPay/` without headers and runs `apps/web/e2e/pages-devnet.spec.ts` in Chromium. Public anvil keys only. Without `BROWSER_DEVNET_MODE` the script runs the existing full-profile journey unchanged.

### Workflow (`.github/workflows/pages.yml`)

| Trigger | Jobs |
|---|---|
| Pull request touching the app, packages or Pages tooling | `site` (Pages tooling tests, dependency tree, libraries built from source, `build-pages.sh`, source secret scan, artifact with SHA256SUMS) and `acceptance` (the real-chain Pages journey). Typecheck, lint, unit and mocked browser tests run in `ci.yml` for the same PR. |
| `workflow_dispatch` on `main` with `deploy: true` | Additionally `release-gates` (typecheck, lint, web unit tests with anvil, mocked lean browser suite), then `deploy` and the post-deployment `smoke` test. |

Nothing deploys automatically. Publishing jobs are never cancelled by a newer run. Permissions are `contents: read` except the deploy job (`pages: write`, `id-token: write`).

### Serving origin (read before publishing)

A GitHub project site is served at `https://<owner>.github.io/<repo>/`. Browsers isolate storage and scripts per **origin**, not per path, and this account publishes more than fifteen other project sites on `https://djshellshoxxx.github.io` (2026-11-12). Any of them, now or later, can open the GhostPay page in a same-origin window or frame, script it and read its local storage, including the encrypted vault and settings (GP-PAGES-01). Use one of these instead:

- a custom domain for this repository's Pages site (Settings > Pages > Custom domain, plus `GHOSTPAY_PAGES_ORIGIN=https://<domain>`), or
- a dedicated GitHub account or organization that publishes no other Pages site and has no `<owner>.github.io` user site.

The workflow defaults `GHOSTPAY_PAGES_ORIGIN` to the account's `github.io` origin. On that origin the demonstration build carries a warning in its banner, and a build with testnet manifests is refused unless the repository variable `GHOSTPAY_PAGES_ALLOW_SHARED_ORIGIN` is `testnet`.

### Owner checklist

Only the repository owner can do these. Each step names where it is done and what proves it worked.

State on 2026-12-24: the repository is public and hosted Actions jobs run; GitHub Pages is not enabled; no Actions variables are set; no contract deployment, release key or signed manifest is recorded.

Check these before you start:

- Publishing (B) needs the browser journey on anvil to pass on the commit you publish.
- Enabling payments (C): the web builds in `.github/workflows/ci.yml`, `hosting-kit.yml`, `nightly.yml` and `release.yml` read the repository variable `GHOSTPAY_RELEASE_PUBKEYS`, so set it (step 11) before you open the pull request that adds a signed manifest. A build with a manifest and no matching key fails.

**A. Protect the repository and decide hosting (once)**

- Protect `main` and the `v*` tags. The repository is public, so rulesets and branch protection are available. Follow [BRANCH_PROTECTION.md](../handoffs/consolidation-20261118/BRANCH_PROTECTION.md); its script prints the resulting settings. It stops without changing anything if a required check has not reported on the head of `main`, so re-run `CI` on `main` first (the jobs for `a9a42a256` never started).

1. Read and accept or reject [ADR-0029](../adr/ADR-0029-github-pages-static-beta.md). To accept: change its `Status:` line to `Accepted (<date>, <name>)` in a reviewed pull request. Until then ADR-0015 forbids publishing.
2. Choose a serving origin that no other site shares ([Serving origin](#serving-origin-read-before-publishing)):
   - **Custom domain (recommended):**
     - Settings > Pages > Custom domain: enter e.g. `pay.example.org` and save.
     - At your DNS provider, add `CNAME pay.example.org -> djshellshoxxx.github.io` (no path).
     - Once the certificate is issued, tick **Enforce HTTPS**.
     - Then verify the domain (profile Settings > Pages > Add a domain, TXT record), so nobody else can claim it for their Pages site.
   - **Or a dedicated organization:** create a GitHub organization with no other Pages site and no `<org>.github.io` repository, and transfer or fork this repository there.
3. Settings > Secrets and variables > Actions > **Variables**: set `GHOSTPAY_PAGES_ORIGIN` to the chosen origin, e.g. `https://pay.example.org` (no trailing slash, no path). Leave `GHOSTPAY_PAGES_ALLOW_SHARED_ORIGIN` unset.

**B. Publish the demonstration build (`DEMO_DEPLOYED`)**

4. Settings > Pages > Build and deployment > Source: **GitHub Actions**. The prototype's `gh-pages` branch is then unused; keep or delete it.
5. Settings > Environments > `github-pages`:
   - Deployment branches and tags: **Selected branches**, `main` only. Remove the `gh-pages` rule if it is listed.
   - Optional: Required reviewers, for a second approval before each deployment.
6. Check that `main` passes: the latest `CI` run on the commit you will publish is green, and so is a `Pages` run for it. `main` already contains the Pages build and workflow, so no branch stack needs merging. The deploy job runs only from `main`, after the browser journey and the release gates pass.
7. Actions > **Pages** > Run workflow > Branch `main`, tick **deploy**, Run. The run builds and verifies the site and runs the real-chain acceptance plus the release gates (typecheck, lint, unit tests, mocked browser suite). Then it deploys, and the `smoke` job checks the live site.
8. In the run summary, check:
   - `pages-evidence.json`: `release: true`, your origin, `sharedOrigin: false`, and status `DEMO: payments disabled …`;
   - the `SHA256SUMS` list;
   - that the `smoke` job passed.

   From another machine, compare what is served (see [Verify the files you were served](#verify-the-files-you-were-served)).

**C. Enable testnet payments (`TESTNET_BETA_QUALIFIED`)**

9. Deploy the contracts to one testnet, Base Sepolia (84532) or Ethereum Sepolia (11155111), with an authorized deployer key, following [`deployments/README.md`](../../deployments/README.md) "Procedure":
   - `packages/contracts/scripts/pre-deploy-check.sh router`;
   - `forge script script/Deploy.s.sol --rpc-url <rpc> --broadcast --account <keystore>` with `FEE_RECIPIENT` set;
   - verify the sources on the explorer and read back the immutables.
10. Make and sign the manifest, following steps 3 to 5 of [`deployments/README.md`](../../deployments/README.md#owner-steps-write-sign-and-stage-the-manifest):
    - `scripts/testnet/make-manifest.mjs` writes an unsigned `deployments/<chainId>.json`. Review every field.
    - `scripts/testnet/sign-manifest.mjs` signs it with your **offline** release key, checks the signature with the app's verification function and prints the compressed public key.
11. Settings > Secrets and variables > Actions > **Variables**: set `GHOSTPAY_RELEASE_PUBKEYS` to that public key: a 33-byte compressed secp256k1 key (66 hex digits starting with `02` or `03`); at most 8, comma separated, public keys only. Set it before step 12, because a build with a manifest and no matching key fails. A build with a manifest on a shared `github.io` origin is also refused ([Serving origin](#serving-origin-read-before-publishing)).
12. Copy the signed file to `apps/web/deployments/<chainId>.json`, commit both copies in a reviewed pull request, merge, then dispatch **Pages** with **deploy** again. `pages-evidence.json` must now list your chain id under `paymentsEnabledChainIds`, and the banner must say "Testnet beta".
13. Run the [external testnet qualification](#external-testnet-qualification) below and commit its record.

**D. Before calling the release done**

14. SonarCloud: the last recorded new-code security rating was D (November 2026), and no later accepted result is recorded. In SonarCloud > Issues, filter Type = Vulnerability and Security Hotspot, New code, and record each item in an issue or pull request so it can be fixed or dispositioned. Do not mark items as "won't fix" to reach a rating.
15. Arrange an independent security review of the exact release commit (the review in `RELEASE_MATRIX.md` was AI-assisted, not an audit).
16. Fill in the `[OWNER]` items in [`SECURITY.md`](../../SECURITY.md) (private vulnerability reporting is switched on; contacts and response targets are blank) and decide the licence (the repository is public and no licence has been chosen).

### External testnet qualification

`TESTNET_BETA_QUALIFIED` needs these, on the published site and the real testnet:
- chain id, contract addresses, manifest SHA-256;
- wallet type and version, and the RPC provider;
- the payment, announcement and sweep transaction hashes;
- scan and receipt results;
- at least one failure-and-recovery case (rejected wallet request, RPC outage during scan).

Record them in a dated file under `docs/handoffs/`. Local anvil results do not count as external testnet acceptance.

### Limits of a GitHub Pages host

- Only the `<meta>` CSP applies. `frame-ancestors`, `X-Frame-Options`, `X-Content-Type-Options`, `Permissions-Policy`, COOP/CORP and `Cache-Control` cannot be set, so the site can be framed (clickjacking) and the iframe embed mode is unavailable.
- `connect-src 'self' https: wss:` allows connections to user-chosen origins. The EVM RPC client accepts HTTPS endpoints only in the primary and second RPC fields.
- GitHub (and anyone who controls the repository or its Actions) controls the code you run. Compare served files with `SHA256SUMS` from the workflow run.
- ADR-0015 (hosting gating) and [ADR-0029](../adr/ADR-0029-github-pages-static-beta.md) record which hosting gates are met and which still need the owner.

### Working through a connection loss

| Operation | What happens in the Pages beta |
| --- | --- |
| Create a fixed-token invoice | An already loaded tab can sign the invoice and generate its link and QR with the seller keys loaded and the usual backup gate satisfied. |
| Read an invoice | An already loaded tab can open the original link or pasted fragment and check its signature locally. A valid signature covers the invoice contents only; payment status still needs chain evidence. |
| Keep unfinished edits | Select **Keep an encrypted draft in this tab** and wait for **Latest edits saved in this tab**. After reloading the app, load the same seller keys, open **Create invoice** and select **Resume encrypted draft**. Enter any invoice passphrase again. A successful creation removes the saved copy if the form has not changed since submission. |
| Open or reload Pages offline | The beta installs no offline copy, so loading the application again may need a connection to the static host. A failed navigation leaves a saved encrypted draft in the tab's session storage, subject to browser storage policy. |
| Verify, scan or settle | Live chain operations need the configured RPC. Checkout stays disabled while the browser reports it is offline; after reconnecting, select **Retry chain verification**. A wallet hash or a reconnection alone establishes neither inclusion nor finality. |
| Interrupted wallet request | Review the wallet attempt journal in **Pay** after reloading and connect the relevant wallet account and chain to reveal its entries. A request whose result was lost stays unknown; a returned hash is kept for checking. Reconnecting never resubmits a payment. |

Drafts are opt-in and tab-local (session storage), encrypted with a key derived from the loaded seller's viewing key. The storage slot's name is derived from that viewing key too, so the public meta-address and signing key alone cannot confirm that a tab holds a draft; a slot from the earlier format, named from those public keys, is never read and is deleted. They store editable invoice fields and protection choices, never seller keys, invoice passphrases or generated links; a minimal-metadata draft keeps no memo or line descriptions, while a normal draft keeps the memo and line text. A draft has no timer: it stays until the tab closes, the invoice is created, you remove it, or the seller keys are cleared (including an idle wipe), which removes the saved draft without needing the keys. Replacing the keys or an idle lock that keeps them does not. A draft the form cannot show unchanged (an unoffered chain or token, a fiat quote without a price feed, a gas buffer on the native coin, or fiat pricing or a gas buffer in the beta build) is not opened and stays saved until removed. A draft is not a backup of the seller keys, and closing the tab or clearing site data can remove it. Without a saved draft, reloading discards the form.
