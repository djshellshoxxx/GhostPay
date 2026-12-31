# Deviations, assumptions and open items (apps/web)

The implementation in `packages/*` defines the supported behavior. Earlier notes below cover broader historical
plans. For the current scope, source pins and remaining checks, see the
[standard-payment tracker](../../docs/beta/CORE_BETA_COMPLETION_TRACKER.md). Browser fixtures and local Anvil
transactions exercise different paths. Public testnet configuration, wallet checks and release signing need separate evidence.

## Local recovery and scan limits

The accepted [D3 decisions](https://github.com/djshellshoxxx/GhostPay/blob/d57edadaf8f98a9ea32d4d65333d5501afff0843/docs/engineering/OWNER_DECISIONS_20261203.md#L38-L45)
replace the earlier presence-marker proposal. [Encrypted scan checkpoints](../../docs/developer/private-scan-checkpoints.md)
keep a cursor and bounded observations together. A stale writer cannot overwrite a newer committed copy.
Legacy v1–v4 bookmarks are ignored and removed by name on a best-effort basis. Resuming reveals historical block
requests to the selected RPC providers. An outright storage refusal permits an explicitly temporary scan with no saved
progress or invoice reconciliation. A damaged existing store or a failed write still blocks durable progress.
Private-window qualification in both Firefox and Tor Browser remains a release requirement.

Wallet history retains its 128-record and 100,000-character active snapshot limits. Diagnostics describe copy
health without revealing records. Only a confirmed individual recovery can temporarily consider a 129th record while
merging valid copies. Ambiguous outcomes, conflicts and unreadable history continue to block payment.
Keep original files and browser data until the restored identity and history have been checked independently.

## Dependencies
1. The web workspace and lockfile pin `@noble/hashes` 2.4.0 for scrypt.
2. The app resolves `@ghostpay/*` through their built `dist/` (their `main`/`types`). Build those packages first on a clean checkout.

## Not implemented (and why)
3. **ERC-6538 registry publish**: the deployment manifest has no registry address, and publishing associates the meta-address with a
   wallet publicly. The Seller keys page says so and shares the meta-address directly instead.
4. **Fiat-priced (`fiat_quote`) invoices cannot be paid yet**: `chain-adapters` ships `FEEDS` entries only for testnets (ETH/USD and
   USDC/USD on Sepolia and Base Sepolia, `packages/chain-adapters/src/quote.ts`; see its `TODO-VERIFY.md`) and none for other chains. The code path exists (`createPayContext` -> `readPrice` -> `fiatToTokenAmount`, round up for the
   payer) and is unit-tested with an injected feed; with no feed for the chain and pair it fails closed with a plain message. The Create page warns about this.
5. **Manifest signatures are not verified.** `DeploymentManifest.signature` is optional and no release key exists. The UI shows
   "carries no signature" / "whose signature this app does not verify" next to the fee recipient instead of implying verification.
6. **Embed SDK.** `public/ghostpay-embed-v1.js` is frozen and popup-only (takes a full `data-invoice` link, no `postMessage`, so pinned
   hashes stay valid). `public/ghostpay-embed-v2.js` adds the optional sandboxed iframe mode, a `postMessage` completion protocol
   (`src/lib/embedProtocol.ts`, `embedHost.ts`) and a signed merchant profile (`@ghostpay/invoice-schema` `merchantProfile`). Popup stays the
   default. Iframe mode only works on a header-capable host: the checkout answers the handshake only when built with
   `VITE_EMBED_IFRAME=1`, served with the opt-in `deploy/nginx/security-headers-embed.conf` (explicit `frame-ancestors` allowlist), and
   given a profile whose `origins` contains the embedding origin. **The profile is not a security gate yet:** `verifyMerchantProfile`
   (`invoice-schema` `merchantProfile.ts`) checks the signature only against the `signer` key embedded in the profile itself, so anyone
   can sign a profile listing any origin. The `frame-ancestors` allowlist is the only gate today; the profile must be bound to the invoice
   signer before it can authorize anything (audit L3-F7). GitHub Pages cannot send `frame-ancestors`, so the flag is
   off there (a test enforces it), the checkout never answers, and the SDK falls back to the popup after 4 s. Still open: the SDK takes
   an invoice link, not `data-amount/currency/token/chain/merchant-id`. The full-profile merchant panel now shows the signed
   name, full signer key, fingerprint and templates; `data-template` selects presentation only and never creates or changes
   an invoice. `data-profile-url` prefills an HTTPS URL; the payer must explicitly choose Load profile after the network
   disclosure. Requests have no cookies/referrer/cache/redirects, a 10-second limit and an 8192-byte stream limit.
   A fetched profile must list its HTTPS source origin. The payer can remember a full key for that source origin only
   after entering the independently verified full key; a changed key is shown without replacing the saved key. Inline
   profiles remain unpinned because they have no authenticated source origin. Pins are public browser preferences,
   refreshed on storage/focus events. Mutations use nonwaiting Web Locks and refuse unavailable/busy locks; stale
   profiles are checked inside the lock. Pins do not authorize any invoice, payment, merchant business identity or iframe.
   Profile expiry is checked after loading and before pinning; presentation and the embed channel stop after expiry.
   Remote-profile SDK links always open a popup in the user gesture, including when iframe mode was requested.
   Matching loaded merchant keys can now explicitly issue a new invoice from a selected template through the existing
   signing path. Verified recoverable backup or prior waiver, exact profile/asset/signature/expiry checks and stale-session
   guards apply. Fiat minor units never become token units; the merchant chooses a separate fixed token amount and fee
   policy. Signed `allowAmount` permits decimal fiat requests for this new invoice only. Existing payer invoices stay
   unchanged. The SDK still requires `data-invoice`: unattended profile-only checkout lacks a signed destination and
   fee/pricing authority model (see spec 14). Lean Pages excludes the merchant panel and SDKs. See `docs/user/merchant-profiles.md`.

7. WalletConnect-style adapters (optional in the playbook) are not built. Wallet paths: EIP-6963 discovery and a labelled
   `window.ethereum` EIP-1193 fallback.
8. No network-reachable "light indexer" (Feature 5); scanning uses the user's RPC through `chain-adapters`.

## Behaviour choices the specs left open
9. **Relayer wire format.** The client speaks the format `apps/relayer` parses (`src/validate.ts`):
   `POST /v1/quote {chainId, token, owner, destination, amount}` -> `{fee, feeTo, expiresAt, quoteToken}` and
   `POST /v1/sweep {chainId, sweep, sweepSig, permit, quoteToken}` -> `{txHash}`. The top-level `chainId` on the sweep is
   required by the relayer (relayer DEVIATIONS item 1) although APP_AND_RELAYER_SPEC section 3 omits it. All uint256 values are
   decimal strings. `permit` is `{value, deadline, v, r, s}` (the `sweepWithPermit` tuple). Errors are `{error: {code}}`.
   `src/lib/relayerContract.test.ts` runs this client against the relayer's real parsers and HTTP server, so a change on one side
   alone fails CI. The client rejects a quote above the 3 % published cap before signing anything.
10. **Relayed sweeps need an ERC-2612 token** (the router sweep contract pulls with a permit). Other cases use the **direct sweep**: the
    stealth key signs a plain EIP-1559 transfer (ERC-20 `transfer` or native) that the stealth address pays gas for. The signed transaction
    is checked to carry the hash returned by the RPC.
11. **Local tags**: `chain-adapters` does not keep the transaction hash of an announcement, so the tag payload stores
    `announcementId = blockHash:logIndex` instead of `transactionHash`. The per-profile HKDF salt lives in one `meta` record rather than
    in every record; each record has its own fresh 96-bit IV. Unlocked tag keys belong to the seller keys that unlocked them: any key
    change locks the tag vault (audit L1-04). **Idle lock** (Settings, default 15 minutes without a click or key press): it always
    locks the tag vault and clears key hex and passphrases typed into Seller keys (its tag archive form included) and Sweep (audit
    G2-05, review C-R11). Session authority is suspended immediately. Only a verified external copy permits automatic
    wiping. A keystore download must be opened and checked against the loaded keys. A browser vault alone cannot prove
    an external backup because browser storage can disappear, especially in a private session. When unlocking, GhostPay
    checks the exact ciphertext again after decryption. A deleted, replaced or unreadable record leaves the keys loaded
    and unsaved, with the original step-up still armed. Manual wipe checks the vault again before relying on it.
    Create invoice, the meta-address text, QR and copy button on Seller keys, registry publishing and the experimental
    policy form require a verified backup or a typed waiver. When a hex import generated a new signing key, the payment
    keys still exist outside GhostPay and the meta-address can be shown. The sole signer remains protected. A suspended
    or replaced session cannot grant a waiver. Unlocking over unsaved keys and wiping them ask for confirmation, naming
    what would be lost. Keys unlocked from, saved to or found in the vault keep that record's passphrase as a step-up for sweeps,
    keystore export and a new vault for the rest of the session, also if the saved record is deleted; deleting a vault that names
    the loaded meta-address needs its passphrase, any other vault is deleted after its meta-address is shown (audit L1-02). Keys
    that were never in a vault have no step-up passphrase.
12. **Gas buffer sizing** (Feature 1, spec 13): `calculateBuffer` over `max(100 000, eth_estimateGas of the token transfer + 25 %)`
    (fails closed when the simulation fails), the max fee of `sweepFeeFields` as for the direct sweep (`2 x eth_gasPrice`, raised to `eth_gasPrice + tip` when a chain's minimum priority fee is above the price), `DEFAULT_BUFFER_SAFETY_BPS` (20 %), a hard cap of 0.01
    native coin, and a 60 s quote lifetime, re-checked before the wallet is asked. On OP Stack chains the quote and the re-check add the
    L1 data and operator fee reserve the direct sweep demands (2 x the GasPriceOracle quote for an ERC-20 transfer at the buffer's gas
    limit, `src/lib/opStackFee.ts`, shared with `directSweep`); an unreadable oracle refuses the quote. It needs the user's RPC. Buffer payments go through
    approval (permit + buffer needs a deferred router change). Invoice v2 `bufferPolicy` (ADR-0024): declined hides the buffer; accepted
    bounds it by `min(maxWei, cap)` and raises a smaller estimate to `minWei` (shown); `buildFinal` re-checks the bounds. The Create page
    has no control for the policy yet (v2 invoices can only be produced through `buildInvoiceLink({ bufferPolicy })`). The fiat
    estimate stays hidden while no feed exists for the chain and pair. `payERC20WithBuffer` is verified by an app-level guard in
    `src/lib/txGuard.ts` (`guardRouterPayment`) because `@ghostpay/tx-review` intentionally refuses the buffer selector (`L-04`).
    The gas-buffer quote is re-estimated before the wallet is asked and refused once it is 60 seconds old. A gas-price rise after
    that point, including while the wallet prompt is open (which can wait up to the 20-minute router deadline), can leave the seller's
    later sweep underfunded; the payment itself is unaffected and no funds are lost.
13. **Permit domain version** is probed as `"2"` then `"1"`; each candidate is accepted only if the locally computed domain separator equals
    the token's on-chain `DOMAIN_SEPARATOR`. The wallet's permit signature is verified to recover to the payer before it is used.
    Spec 04 post-sign: `classifyPermit` (`chain-adapters/src/permit.ts`) re-reads allowance, nonce and domain and runs a static `permit`
    call. A front-run permit (allowance now covers) takes the allowance path; `nonce_consumed`/`sig_invalid`/`expired` raise
    `PermitRejectedError` with a per-state message, nothing is sent, and only the next user-pressed Prepare switches to an exact approval.
    A reverted static `permit` call is reported as `sig_invalid` even if an RPC fault caused it (fail closed). Option C (`PermitSkipped`
    event) is a contract change and is not done.
14. **Independent verification needs the user's RPC.** After `eth_sendTransaction`, the app fetches the transaction from the user's own
    RPC and compares sender, target, calldata, value and chain id with the preview (this is what catches a provider that mutates the
    transaction or lies about the chain). With no RPC configured the payment still works but the result says it could not be verified.
    A provider that lies consistently about everything AND has no independent RPC cannot be detected by a web page.
15. **Delay (Feature 6)** uses `performance.now()` for the due time and re-reads the invoice/quote/manifest state when it ends; the wall
    clock only decides invoice expiry. The page must stay open (closing the tab cancels; nothing is persisted, nothing is signed while waiting).
16. **Invoice link in the address bar** is cleared with `history.replaceState` right after it is read (default on, switchable in Settings,
    with a manual "Remove link" button otherwise). The invoice stays in memory only; "Forget this invoice" drops it.
17. The Create page cross-checks totals as `sum(qty x unit) + tax` and the Pay page recomputes them (`invoice-schema` leaves that to the UI).
    A mismatch blocks payment. Tax is rounded half-up from the percentage.
18. Settings (incl. RPC URLs that may contain provider keys) are stored in `localStorage` as plain text and the Settings page says so. No key
    material is ever stored; an e2e test inspects localStorage, sessionStorage, IndexedDB and cookies.

## Hardening notes
19. `public/_headers` is the real header policy. Neither `vite preview` nor the unit tests apply it, so e2e exercises the **meta** CSP (same
    directives minus `frame-ancestors`, which browsers ignore in a meta tag). `scripts/scan-bundle.mjs` asserts the `_headers` file still
    contains the key directives and that the built `index.html` has no inline script/style/handler.
20. `connect-src` is `'self' https:` because RPC and relayer origins are user data (spec section 1); the RPC adapter allows only https (and
    opted-in `.onion` or loopback http). The spec text says `https: wss:`; `wss:` is left out of every header source because no transport in the
    app, the Privacy Pools V1 build included, opens a WebSocket (`scripts/tests/csp-header-parity.test.mjs` keeps the sources identical). The
    Privacy Pools SDK bundle contains ethers' `WebSocketProvider` classes; no code calls them. `https:` still allows any HTTPS origin.
    **Opt-in narrowing (S3-11).** `npm run build` ends with `scripts/apply-csp.mjs`. Only when `GHOSTPAY_CONNECT_ORIGINS` is set, it
    replaces that directive in `dist/index.html` and `dist/_headers` with `'self'` plus the listed origins (`scripts/csp.mjs`), and fails if
    there is nothing to replace. It runs after the bundle scan, which would report those origins as unexpected hosts. The Pages build refuses
    the variable, and the header files under `deploy/` and `infra/` are not rewritten. The meta policy does not reach network-loaded
    workers (the scanners): they follow their own response headers, so those files must be narrowed by hand, and a host that sends no
    policy header leaves workers unrestricted. The origin parser is strict (PR #836 salvage): it
    refuses wildcards, quotes, `;`, whitespace and credentials, and its error never echoes the rejected value. The default stays broad.
    **Still open: audit S3-10, and S3-11 apart from the opt-in narrowing** (the default stays broad; meta-only hosting,
    HSTS in `_headers` and Trusted Types are unchanged). `scripts/embed-sri.mjs` (content-addressed SDK copy, `embed-sri.json` with the SHA-384 SRI value, immutable
    `_headers` rule) is unit-tested (`src/buildScripts.test.ts`) but **not wired into `npm run build`**: `dist/` has no content-addressed SDK
    file and no SRI value.
21. **Bundle scan allowlist.** The scan fails on `eval`, `new Function`, `Function()`, string timers, `document.write`, `insertAdjacentHTML`,
    `outerHTML=`, `importScripts`, stray `Math.random`, any `innerHTML=` outside two React DOM fingerprints, any
    `dangerouslySetInnerHTML:`/`=` use, source maps, `@font-face`, remote CSS, inline HTML, shipped manifests and any URL host not in
    `ALLOWED_URLS`. React DOM and viem legitimately contain inert strings: SVG/XLink/MathML namespace identifiers (`w3.org`), React's
    error-decoder text (`react.dev/errors/`), and viem error-message hints (`viem.sh`, `4byte.sourcify.dev`). None is ever fetched; each is
    listed with its reason in the script. Every built HTML page gets the inline-code, CSP, referrer and host checks. Pages other than `index.html`
    may also contain plain `https:` links, and `help.html` may show one fixed origin as text (`ALLOWED_PAGE_TEXT`). React DOM's own `innerHTML` uses (creating a `<script>` element through a div, and applying the
    `dangerouslySetInnerHTML` prop) are matched by exact fingerprints; the app source is separately scanned and ESLint-forbidden from using them.
    Release boundary (audit L8-04): the scan also fails on fixed strings of preserved code (PIR client and scan sources, light-client,
    quorum, scan-mode claims, `groth16`, `privacy-pools`), and ESLint forbids importing `createScanSource`, `createPir2Source`,
    `createLightSource`, `createQuorumSource`, `describeScanMode` and `SCAN_MODE_CLAIMS` from `@ghostpay/scan-source` in apps/web.
22. No inline `style=` attributes are used anywhere (the CSP has no `'unsafe-inline'`): the QR code is an SVG built from React elements and CSS classes.
23. **Bitcoin view header chain (full build profile only; `features/btc` stays rejected by the lean profile guard).**
    `src/features/btc/headers.ts` anchors `HeaderChain` (`@ghostpay/btc-silent-payments`) at the selected test network's
    pinned genesis header and syncs it from the configured Esplora server (`GET /blocks/:height`, 10 headers per request,
    falling back to `/block-height/:h` + `/block/:hash/header`). This is **header-chain validation against the chain the
    source claims is best, with most-work selection. It is NOT SPV, NOT full validation and NOT trustless.**
    Checked on this device: header linkage, proof of work against each header's nBits and the network limit, the exact
    nBits the difficulty rules require, median-time-past and the 2-hour future limit, BIP-34/66/65 versions, most cumulative
    work (strictly more) among the branches seen. Every scanned block must equal the checked chain's hash at its height
    (`HeaderAnchoredTweakSource`); a block's transactions are bound to that header by the txid Merkle root and the BIP-141
    witness commitment (`esplora.ts`). **Not checked / trusted:** transactions, scripts and amounts of the
    outputs being spent (earlier blocks), optional provider spent-status reports, signet block signatures, Core checkpoints/assumevalid; the server
    is trusted for availability and can withhold a heavier chain or eclipse the device (only one source can be configured
    today; `syncHeaders` accepts several and fails closed if any fails); test-network proof of work is cheap, so a server
    can mine a heavier fork. A first sync starts at genesis (no later checkpoint is pinned): slow on testnet4/signet
    (~10 requests per 100 headers). One "Update headers"/scan call runs at most 25 rounds of 4032 headers (~100 000) and
    says when more remain; progress is saved every 5 rounds and at the end of every call (also before a failure), so it
    resumes. While headers are behind (for example after a forget and a capped resync), results from blocks above the
    checked tip are "not yet checked": they are kept, never treated as reorged, but cannot be selected for a sweep (the
    view says so), and a new scan never goes above the checked tip.
    Memory (measured, `packages/btc-silent-payments/scripts/bench-headerchain-memory.mjs`: node --expose-gc, regtest
    headers connected in 2016-header batches, GC'd `heapUsed + arrayBuffers` with the chain alive minus after dropping it):
    before the compact store ~2 040 bytes per header (100 000 headers = 204 MB; review measured ~2.1 KB); now 147 B/header
    at 100 000 and 196 B/header at 300 000 (the arrays grow by doubling): ~59 MB for 300 000 (at 400 000: ~59 MB of data at 147 B/header, plus up to ~29 MB transient while the arrays double). The
    chain keeps 80 raw bytes + 32 hash bytes per header in typed arrays and cumulative work every 2016 headers; parsed
    headers are built only on demand. A vitest guard (`headerchain.memory.test.ts`, 20 000 headers) fails above 250 B.
    Loading also holds the stored text (160 B/header, one flat hex string; released right after `JSON.parse`) and the
    parsed copy while re-validating: about +64 MB transient at 400 000. Size limit: `MAX_HEADERS` = 400 000 per network; a
    saved chain above it is deleted on load and a sync past it fails closed (`UNSUPPORTED`): nothing above checked headers
    is scanned. Ceiling: signet grows ~52 600 headers a year and is near 325 000 now (2026-11), so it reaches the limit
    around 2028; testnet4 (from 2024) is far below. Re-validation yields to the event loop every 2016 headers and shows
    progress (seconds of main-thread CPU for ~300 000 headers, but no freeze).
    Competing branches: once the server disagrees, the package streams its branch in chunks of 1000 into a compact
    validation context (any invalid header stops it at once), adopts it as soon as its cumulative work is strictly
    greater, and extends it in later rounds; "no more work" is reported only after the branch was compared up to the
    source tip. The budget is what would be replaced: more than 10 080 checked headers above the exact fork point is not
    evaluated ("would replace more than 10080 checked headers"); separately, a branch that has not overtaken within
    one round (4032 headers) past the checked tip while the server claims more is "not evaluated" (`FORK_UNRESOLVED`,
    its own message). Nothing changes in either case. A shallow reorg is followed however far ahead the server is.
    Persistence: IndexedDB `ghostpay-btc-headers` / store `chains`; key `headers:v1:<network>` holds JSON
    `{version: 2, network, checkpoint, headersHex}` (all active headers as one hex string) and `headers:v1:<network>:work`
    its cumulative work. Public chain data only: no key, address, amount or scan result. A save reads the stored work and
    writes in one transaction and never replaces a chain with strictly more work; a refused save says another tab or
    window holds a heavier chain. A save reports success only after the transaction commits (`oncomplete`). Load
    re-validates every header with the pinned genesis as the **required** checkpoint (`HeaderChain.fromJSON` no longer
    accepts a call without one); any failure (bad JSON, old record format, wrong network, a substituted self-consistent
    anchor, a tampered header, over the size limit) deletes the record and resyncs from genesis. Without IndexedDB (or
    when a save fails) the view says headers are not kept. Private Bitcoin `ScanState` metadata has separate opt-in
    encrypted continuity; spend tweaks remain in memory and historical matches must be re-derived (item 25).
    Saved headers are keyed by network only, so they pin whichever server first filled them: after a deliberate server
    change the new server may look like a lighter fork (or its blocks are refused with `REORG_DETECTED`). The view then
    says so and offers **"Forget saved headers for this network"**, behind a confirmation, which deletes the record and the
    in-memory chain; the next check starts at genesis from the configured server. It is never done automatically.
    Forgetting cancels a running check and bumps a generation counter: a sync started before it may not save (its
    fail-closed save is skipped) or change scan results.
    Failure handling: any failure fails the header check, keeps (and has saved) only the valid prefix, and blocks the
    scan. The reason shown depends on the error: a header that breaks a chain rule (linkage, difficulty, timestamps,
    version) says "a header the server sent failed validation, so the server's chain could not be evaluated"; a
    malformed answer or a header without valid proof of work (both found while parsing) says "The server returned data
    this app cannot trust"; an unreachable server or HTTP error says "The server could not be reached or refused the
    request" (a server without `/blocks/:height` is first retried one header at a time); a fork too deep, or a longer
    branch that did not overtake within the round ("not evaluated", `FORK_UNRESOLVED`), and the size limit have their
    own messages. An extension chunk that does not build on the current tip is refused (it is never connected as a
    silent reorg), and the fork point is found exactly (doubling probe, then binary search), so the 10 080 budget
    counts the real depth. When a competing branch hits an invalid header, its valid prefix is still adopted if it
    already has more work; the error is reported after.
    Sweeping needs checked inputs: a review, signature or broadcast is allowed only while no check or scan is running
    (the header chain is updated in place during a check, before the view's state catches up) and every input's block
    is at or below the checked tip with the hash the live checked chain has at that height. Forget clears the review,
    approval, signed transaction and every selection; a checked tip that drops below a reviewed input clears the review
    and the selections that cannot be swept. These gates are layered on purpose: the buttons render disabled from the
    busy state and the reviewed inputs; the click handlers check the busy state through a ref (set together with the
    state) and the inputs against the live chain; a clearing effect drops a review whose inputs are no longer checked.
    Tests pin the button gates mid-check (chain still unchanged) and the handler gates by calling the real handlers
    (React props) mid-check and after a fork check. The clearing effect remains a backstop (results are reconciled
    first), not pinned on its own. A chain loaded from storage (after a
    forget, or another tab's) is always compared with the results on screen, even when the sync does not move its tip.
    A forget during a check ends the busy state at once; a check started before it may not save, set the checked tip,
    keep its loaded chain or change results. A branch with no more work is ignored and its blocks are
    refused (`REORG_DETECTED`). A branch with more work is adopted; scan results from checked blocks above the fork are
    removed (spend tweaks wiped), the result is cut back to the fork height (or discarded) and the view says so. This
    happens whenever the chain changed, also when a later round of the same sync fails or the action went stale (review
    H2): the shared chain is updated in place, so results are invalidated before anything else is reported.
    `scanForPayments` without `headers` still exists (unit tests and per-block checks); the view never calls it that way.
    Not done (review L-d): parsed context is not limited to the last 2016 + 11 headers in the sense of dropping old ones:
    fork evaluation, reorg checks of scan results (`hashAt` at any scanned height), the probe and persistence read old
    active headers, so all are kept, but compactly (above). A cut-back scan now clears the orphan-sensitive
    `spentCount` and reports unknown spentness until rescanned. Known costs, not fixed: each save builds the whole record in memory (one hex
    string from `hexRange` plus its JSON copy, ~128 MB temporary at 400 000 headers); without IndexedDB the in-memory
    store keeps one more copy of that text (so memory roughly doubles); `HeaderChain.toJSON` (a package API the view
    no longer uses for storage) still creates one string per header. The size limit is enforced before every round:
    a round never fetches past it, and a check at the limit fails closed every time instead of growing the chain. Unverified: the
    `/blocks/:height` field mapping follows the electrs/Esplora API and is exercised only against the test mock (no live
    server is contacted by tests); a mismatch fails closed (each rebuilt header must hash to the summary's `id`).

24. **Spec 05 (announcer spam, privacy set).** The spec's prefilter order ("view-tag compare before ECDH") cannot exist: per EIP-5564 the tag is a
    byte of the hash of the ECDH shared secret. The spec text and CPU target are corrected with measured numbers (`docs/specs/05-announcer-spam-anonymity-set.md`
    sections 2A, 5 and 7). Deliberate choices: (a) the scanner worker memoises exact replays per session (`REPLAY_MEMO_LIMIT` 4096, keyed on ephemeral key,
    announced tag byte, announced address and scan mode; cleared on cancel, dispose and when full), which changes no result, only the work; (b) the same-token
    transfer estimate is opt-in and bounded (2,000 blocks, 10,000 logs, 8 requests, no sender/recipient in the query) and fails closed to `unknown`; it never
    changes the privacy-set level; (c) lane options live under their own key `ghostpay.scanLanes.v1` (not in `ScanPrivacySettings` or the settings exchange
    format) and the Settings "Save scan privacy" button saves both; (d) the 1M-spam acceptance test replaces only `fetchAnnouncements` with a page generator
    (chain-adapters validates every log with an on-curve decode, ~115 us each on the development container, which alone would take ~2 minutes) and runs in the
    nocov pass with the 120 s deadline already used there; the real fetch is covered by the smaller "(A5)" floods. Not done: the Pay-view amount-hygiene hint
    (another stream's file) and a published endpoint list.

25. **Spec 12 local spend tracking (Bitcoin view, 2026-11-18).** PR #219's `getSpends` interface is retained:
    complete Esplora block transactions supply the consumed outpoints without additional requests. Coinbase identity
    comes from the reserialized transaction's null prevout, and contradictory JSON `is_coinbase` metadata is refused.
    Header-anchored and cross-checked sources bind spends to the agreed block hash. The scanner compares inputs with
    new and persisted matches and stores the earliest observed `match.spent` block evidence.

    `ScanResult.spentStatus` remains `local`, `provider` or `unknown`. Local results require applicable continuous
    input coverage through the captured provider tip. `ScanState.spendsFromHeight` is a compatible optional marker;
    legacy records and gaps created by light-mode scanning do not acquire coverage merely by resuming. Newly
    rediscovered historical outputs cannot inherit evidence from periods in which their outpoints were not watched.
    Incomplete history is displayed as unknown and cannot be selected for sweeping. A fresh scan from the birth
    height, continued through the tip, or an explicitly authorized provider check refreshes the answer.

    Provider spent checks default off. Light mode requires explicit consent because it has no block inputs; the
    main-thread bridge independently refuses unauthorized outpoint requests. Revocation cancels the current scan,
    closes its bridge and clears stale results; already dispatched requests cannot be recalled. No retries or cached
    clients can bypass an aborted scan's dispatch guard. Source/network/mode/lock changes reject stale results.

    Reorganizations remove orphaned spent evidence and roll back continuous coverage. A retained discovery whose
    scanned suffix is replaced becomes unknown and its old spent count is cleared. A checked-tip extension also
    invalidates local spentness until the additional block inputs are scanned. Mempool spends are not detected
    locally; broadcasting can fail if an output was spent there. Provider answers may include mempool state but
    remain untrusted reports. These are scan-time evidence labels, not guarantees of spendability or full consensus.

    Security disclosures use reviewed English fallback in all catalogs until native review. Existing full/lean
    profile boundaries remain: the full profile includes Bitcoin, the lean Pages profile intentionally excludes it.
    Exact tests, independent AI-assisted review and remaining qualification limits are recorded in
    `docs/handoffs/btc-spent-20261118/README.md`.

26. **Bundle scan exception for the opt-in RAILGUN view (GP-1230-S8-RAILGUN).** `scripts/scan-bundle.mjs` refuses the
    strings `groth16` and `privacy-pools` in every emitted script. The settlement packages contain both words as names
    of a proof system and of a provider family. The scan therefore accepts these two strings, and nothing else, in files
    named `assets/RailgunView-<hash>.js`. This holds only if `VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN` is exactly `1`, the
    build profile is not lean, and the build records no commit (`GP_COMMIT` is empty). `scripts/release-build.sh` always
    records a commit, so it writes no tarball with this chunk. Every other rule of the scan stays active for the chunk.
    In every profile the scan also refuses files under `railgun-runtime/`, `railgun-local.json`, and any file that starts
    like WebAssembly, a proving key, a constraint file or a witness. The runtime is built and served from its own folder on
    the user's machine and is not part of a web build.

## RAILGUN app storage (experimental, testnet only)

- The app keeps its RAILGUN data in the IndexedDB database `ghostpay-railgun`. Records are encrypted with AES-GCM. The key is wrapped with a key derived from the passphrase (PBKDF2-SHA256, 600000 iterations). Someone who copies the database or a backup file can guess a weak passphrase offline.
- An older copy of the database is noticed with a counter in localStorage. A copy of the whole browser profile holds the older counter too. The app cannot notice that.
- The browser can write that counter to disk up to a minute after the database. If the whole browser stops in between, the counter on disk is an older one. A vault with an import that was not accepted is still noticed, because the database shows it. An older copy of the database is not noticed when the app wrote to it, up to the counter on disk, right before such a stop. This was not tried in a browser.
- After a rollback, a lost counter or an import, the journal takes no new payment. The user first runs a restore without the old journal and accepts that payments may be missing. The vault stores that acceptance and the new inventory in one transaction. Spends stay refused after that unless `allowAcceptedJournalLoss` is set (open owner decision OD-18).
- Accepting a loss skips generations, so no lost copy can look newer than the accepted state. A missing counter is reported for a new vault too.
- The backup file does not contain the recovery words or the keys that open the vault. It does contain the key of the payment tags. This departs from the design, which kept every store key out. Without it, a payment that is confirmed in the file could not be recognized when it is made again. The key opens no data. Whoever opens the file can use it to link tags to payment contents.
- Payments made after the backup file was written are not in it. The app cannot warn about paying them again. The invoice link check covers only payments in the file, and only where the payment flow checks the links.
- If the counter cannot be written, for example because localStorage is full, the vault opens for reading and for a backup only.
- "Delete all RAILGUN data" removes the app database, the worker database and the counter. If another tab or a running worker holds a database open, it reports a failure after five seconds. The data is then not fully removed. Close the other tabs and try again.
- The browser can delete this data by itself when space is low, unless it agreed to keep it. The recovery section shows what the browser says and has a button that asks for it. The app does not ask by itself. The answer changes nothing in the app: a refusal stops no action.
- The storage was checked in Chromium (`e2e/railgun-storage.spec.ts`). Firefox and Safari were not checked. The specs also kill the page in the middle of a write of a payment and of an import. A stop of the whole browser was tried once in a review, for the import of a backup file, and is not part of the specs.

## RAILGUN view (experimental, local test chain only)

- The view is in the build only with `VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN=1`. The flag is written out in `App.tsx`, so a default build has no RAILGUN chunk and no navigation entry. The text catalogs in `locales/` are one file per language, so the default bundle still contains the texts of the view. The lean build removes them (`scripts/stoppedProducts.mjs`); only the message ids stay in it. The texts hold no secret and no address.
- The app page does not run the support probe of the runtime. Its policy forbids to compile WebAssembly and to start a worker from a blob, so that probe would always say no. The runtime frame has its own policy and checks these features at each start. The policy of the app page was not changed.
- Before the runtime starts, the provider details leave out the line with the SDK versions. A test pins that this is the only difference to the details of the provider.
- A restored wallet can only be viewed, with or without a backup file: balances are visible and every operation is blocked. The policy value `allowAcceptedJournalLoss` is `false` while owner decision OD-18 is open. The view says so on the restore form, with the recovery words, at the backup file and at the deletion. A test ties these texts to the value.
- Paying from a restored wallet would need another RAILGUN wallet app that accepts the 12 words. This was not tested.
- Some texts of `@ghostpay/settlement-railgun` in the review and in the recovery checklist are replaced by texts of this app (`flow/this-app.ts`), because the package texts name items that this app does not have or does not show.
- A new vault first stores whether it was made for a new wallet or for a restore. A restore that was stopped before the address was stored cannot go on. The user deletes the remains and starts the restore again.
- A wallet with payment records that cannot be read still opens. Every operation stays closed until the records are repaired.
- The invoice form of the app does not offer the local test chain (31337), and only an invoice for that chain works with a request. Such an invoice is made with the CLI of this repository and the same invoice-signing key that is loaded as the seller keys: `ghostpay invoice create --in spec.json --key-file sign.hex --out inv.json` with `"chainId": 31337`, then `ghostpay invoice link --in inv.json --base https://pay.example/ --out link.txt`, and `ghostpay invoice verify --in link.txt --expected-chain 31337`. The app reads only the part of the link after `#`, so the address before it does not matter. An `http` address of this computer needs `--allow-insecure-localhost`.
- An invoice is paid only once per browser vault. After a deletion or on another device the links between invoices and payments are gone, and only the checks of the provider and of the restore remain.
- If a wallet names a wrong transaction hash, or replaces the transaction that it named (a speed-up), the chain check still finds the payment, and the page then shows the hash of the transaction on the chain. Before that it shows the hash that the wallet named. This was tested with a scripted wallet, not with a real speed-up.
- The same for the token approval of a deposit: when the hash that the wallet named gets no receipt of this approval, the app reads the allowance of the token for the RAILGUN contract. It goes on only when the allowance covers the amount. The app first waits about 40 seconds for a receipt. If it sees no approval that covers the amount by then, it asks for no deposit and says that the approval is not confirmed yet. Once the approval is on the chain, the user presses "Ask the wallet again". The page keeps the hash that the wallet named for the approval, although that transaction is not on the chain. This was tested in Chromium with a scripted wallet that replaced its approval on the local chain, not with a real wallet.
- The app also reads that allowance after the approval has a successful receipt, because a wallet lets the user lower the amount. When it covers less than the deposit, the app sends no deposit and says so. The user stops waiting and starts a new deposit, or raises the allowance and presses "Ask the wallet again". This was tested in Chromium with a scripted wallet, not with a real wallet. When the user raised the amount in the wallet, the deposit goes on and the rest of the approval stays in the token contract. After a confirmed deposit the app does not say so.
- Where the wallet can only be viewed, the view does not speak of accepting the loss. It shows its own text instead of the block "The loss cannot be accepted now" of the package. After the restore and in the open wallet it offers no other restore.
- A wallet that was restored with a backup file does not open for viewing at once after a reload. At each unlock the view says that the stored data is older than before and asks for the 12 words, because the vault counts imported records as possibly incomplete until the loss is accepted. After that the wallet opens for viewing. A wallet from the words alone opens directly.
- The view shows when a review ends, but no countdown. The time left stood still on the page, so it was wrong after a moment.
- A deposit that stops after its token approval was sent leaves that approval in the token contract. The view says so. It does not offer to take the approval back.
- Shielding stays possible while the recovery words are not confirmed, and the form warns then. Shielded transfers and unshielding are blocked.
- While an action runs, the button of an action that leaves the page in place (refresh, find, connect, disconnect, save the backup file, make or open a request, confirm the words, the network check and the question about browser storage) is marked with `aria-disabled` and ignores the press. It keeps the keyboard focus this way. The buttons that open an operation or another page, and "Delete all RAILGUN data", are `disabled` while an action runs.
- "Delete all RAILGUN data" is the only action that deletes this data. It works too when the runtime does not start or this browser is not supported, so that nobody needs a working runtime to remove the data. Records of wallet requests, which the app keeps for all payment types, stay after it.
- The backup file and the payment request are saved under fixed names (`src/lib/downloadNames.ts`).
- The guard for the wallet disclosure (`src/lib/walletDisclosure.callsites.test.ts`) skips one call by exact file and name: `controller.connectWallet(` in `panels/WalletPanel.tsx`. It is an action of the flow. The wallet connection behind it is tested in `flow/payments.test.ts`.
- Safety texts in Spanish, Arabic and Japanese are shown in English until a native speaker has reviewed the translation, and the view says so in the chosen language. Texts of the settlement packages are English only.
- Checked in Chromium only, with a local chain, a scripted wallet and synthetic invoices. Not checked: Firefox, Safari, real phones, a real wallet extension and any public test network.

## Privacy Pools V1: opt-in local build only
The view in `src/features/privacypools/` follows `docs/qualification/privacy-pools-v1/DESIGN.md` (testnet, default off).
- Only `npm run build:privacy-pools -w @ghostpay/web` mounts it (`VITE_GHOSTPAY_PRIVACY_POOLS_V1=1`, output
  `dist-privacypools/`). That output is never deployed, uploaded or released: its circuit files and prover are GPL-3.0.
  Lean and full builds do not contain the view, the SDK or the circuit files. Lean also strips its `privacyPools.`
  catalog keys; the full build keeps those strings.
- The local build runs no `postbuild` bundle scan, which rejects pool markers by design.
- `assert` is aliased to `assert-shim.ts` for the SDK's browser build.
- The tracked CSP (`index.html`, `public/_headers`) is not changed. Proving runs in a same-origin module worker, which
  takes its policy from its own script's response headers, so this build's copy `dist-privacypools/_headers` alone gets
  `script-src 'self' 'wasm-unsafe-eval'` (`scripts/privacy-pools/hosting-headers.mjs`). The page also enforces the
  unchanged meta policy, so WebAssembly stays refused there. A server that sends `public/_headers` itself cannot prove.
- An SDK dependency compiles an unused WebAssembly module when imported. The page policy refuses it and the console
  shows one unhandled rejection per load.
- `npm run test:e2e:privacy-pools -w @ghostpay/web` (`e2e-privacypools/`) checks the built output under those headers
  against a local chain. Its phone projects are emulation on desktop engines; no real device, public relayer or public
  approval list is used.
- A note rebuilt from the seed has no stored signer reference. Returning it needs the seller keys that received the
  payment and a Sepolia scan in the same session; the view says so.
- A review shows the highest fee per gas a signature may offer (half as much again as the fee at that moment). Signing
  refuses above it. Before a token approval the sender also asks for ETH for the deposit that follows, at a set
  1,200,000 gas, because that call cannot be estimated before the approval is mined.
- Unlocking the pool vault reconciles unfinished notes and deposits, which reads the approval list without a further
  click. The private-path consent text and the egress inventory say so.
- Restoring a backup over an existing vault copies the old records to a separate IndexedDB database
  (`ghostpay-privacy-pools-v1-aside-<time>`) before removing them from the working one. No screen opens or deletes
  that database; clearing the site's data removes it.
- A relayed withdrawal quote shows the EP-LINT-1 warnings (`lintExit`, EP-UX-4) before the Withdraw button. They never
  block it. `linkedAddresses` is not passed: no history of which addresses dealt with the depositing address or the
  seller wallet is kept. `usedDestinations` is not passed either: neither the vault nor a note records where it was
  withdrawn to, so two notes sent to one address get no reuse warning and the view says reuse is not checked. GhostPay
  addresses come from a signed Sepolia manifest in the bundle, so there are none without one. The deposit time is
  counted back from the head block at 12 s a block, so that no read names the deposit's block; without the head block,
  read with a 3 s limit so that a silent node cannot hold the quote while it expires, timing is shown as not checked. The minimum delay is one hour.

## Coverage exclusions (thresholds 90/85/90/90 are NOT lowered)
`npm test` runs two passes: one with coverage, then one without it (`vitest.nocov.config.ts`). Every test file runs in exactly one of
them, every time `npm test` runs (`scripts/tests/test-passes.test.mjs` checks this). The second pass runs two groups:
- Files named `*.nocov.test.*`: fuzz, stress and performance tests. V8 block coverage deoptimises scrypt ~10x (the 150-case
  `src/lib/tagArchive.fuzz.nocov.test.ts` measured 13.9 s uncovered vs >120 s covered). Cases, deadlines and KDF cost are unchanged.
- The files listed as `keyDerivationTests` in `vite.config.ts`: ordinary tests that spend most of their time in scrypt. Under coverage
  they took 1,547 s of the 3,915 s of test time in a hosted run that ended 16 s before the job's 30 minute limit. All their tests still
  run; they no longer add to the coverage figures, and their source files are still covered by other tests. A plain
  `vitest run <file> --coverage=false` also still runs them. The list was extended on 2026-12-30: on the slowest hosted runners the first
  pass alone took 25 minutes, so the job reached its 30 minute limit before the second pass had finished.
Excluded from the coverage denominator, each with its own evidence instead:
- `src/main.tsx`: bootstraps React with real globals (exercised by every e2e test).
- `src/lib/scanner.worker.ts`: a 10-line `onmessage` forwarder; all logic is in `scannerCore.ts` (tested in-process, including a source scan
  asserting no network/storage API) and the real worker runs in the e2e scan test under the CSP.
- `src/lib/workerFactory.ts`: one `new Worker(new URL(...))` line (e2e).
- `src/lib/idbStore.ts`: the IndexedDB `TagStore`; jsdom has no IndexedDB and no fake is installed. `tags.ts` is tested against `MemoryTagStore`; the
  real store is covered by the e2e test that inspects the real IndexedDB for ciphertext only and deletes it.
- `src/lib/defaultServices.ts`: wires real `fetch`, IndexedDB, `Worker` and wallet discovery into the `Services` interface (e2e).
- `src/test/**`, `*.test.*`, `*.testutil.*`, `src/vite-env.d.ts`: test code and ambient types.
Everything else under `src/` (all views, components and `lib/` logic) is measured.

## Unverified (be explicit)
- No real wallet, browser extension, mobile wallet, chain, RPC provider or relayer was used. Wallets and RPC are mocks; the manifest used in
  tests is a clearly fake placeholder in `src/test/fakeManifest.ts` and is never served by the app.
- CI runs Chromium. The separate `mobile-browser-qualification.yml` workflow adds Playwright WebKit with iPhone and iPad profiles, only on
  manual runs or pull requests that touch its listed paths. Playwright's Firefox and WebKit builds were run by hand with `playwright.native.config.ts` and
  `e2e/experience/`; Safari itself, Tor Browser and real devices are untested. No screen-reader audit was run; axe-core runs in `e2e/accessibility.spec.ts` (`e2e/accessibility-audit.ts`): accessibility is by
  construction (labels, roles, live regions, focus management, 44 px targets, contrast ratio check in e2e) plus a few Playwright checks.
- The embed SDK was verified against a second local origin only; it was not tested inside real merchant pages.
- No external audit. `README`-level claims of privacy are bounded by `docs/threat-model/THREAT_MODEL.md`.
