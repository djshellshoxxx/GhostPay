# GhostPay Threat Model (v2)

Status: **pre-audit, nothing deployed.** This document replaces the 29-line baseline. It complements the matrices in MASTER_BLUEPRINT.md section 3 and DEVELOPER_SPECIFICATION Section 3, and the revenue-path threats introduced by FEE_SCHEDULE.md. It is a design-level model written from the code and the audits; it is not a test result and not a guarantee. Evidence sources: [audit 01](../audits/01-completeness-audit.md), [02 (contracts)](../audits/02-security-review-contracts.md), [03 (client and relayer)](../audits/03-security-review-client-relayer.md), [04 (design)](../audits/04-independent-design-analysis.md), [Slither triage](../audits/00-slither-triage.md).

Status vocabulary used below: **Open** (no fix in the tree), **In progress** (another contributor is changing code or docs for it; not verified by this document), **Mitigated** (control exists and is tested; residual risk named), **Accepted** (inherent, disclosed), **Owner** (business or legal decision).

## 1. Scope, assets and assumptions

Assets, in order of harm if lost: (1) seller spending keys (funds in every one-time address); (2) payer funds in flight; (3) seller viewing key and local tags (payment history; the viewing key plus the private key of any one one-time address yields the spending key, so a leaked or exported one-time key upgrades a viewing-key leak to asset 1; the same holds for BTC silent payments, where the scan key plus one output's private key recovers the spend key; see audit B-1 in `docs/audits/security-remediation-20261118.md`); (4) the integrity of the addresses a payer is told to pay (router, fee recipient, one-time address); (5) invoice contents (bearer link); (6) fee revenue; (7) relayer hot-key balance and availability.

Assumptions (if any is false, much of this model is void): the user's browser, OS and wallet are not compromised; noble, viem and OpenZeppelin releases are authentic and correct (note: two noble majors are installed, see [THIRD_PARTY.md](../../THIRD_PARTY.md) section 1); the canonical ERC-5564 announcer is deployed at the stated address; token contracts behave per the allowlist; the host serves the released files unmodified (this is exactly what is **not** guaranteed today).

Trust boundaries: browser tab (keys live here) | wallet extension | static host/CDN | user-chosen RPC provider | relayer operator | public chain | release pipeline and maintainers' machines.

## 2. Observer table: who learns what

(Kept from the baseline; extended with the payer and invoice-link holders, matching the in-app table.)

| Observer | Learns | Does not learn |
|---|---|---|
| Public chain analyst | Payer address, token, gross/net amounts, fee flow to `FEE_RECIPIENT`, router use, announcement (stealth address, ephemeral key, view tag), timing, sweep source/destination if swept in the clear | Seller identity from the stealth address alone, invoice contents |
| **The payer** | The one-time address they paid, so they can follow it to wherever it is swept (D1) | Seller keys |
| Static host / CDN | Client IP, user agent, which app assets were fetched, timing | The URL fragment, keys, invoice contents |
| RPC provider | Client IP, queried block ranges and addresses (including a one-time address checked before sweeping, D8), submitted transactions | Viewing/spending keys (never sent), invoice contents |
| Relayer operator | IP address (the reference relayer hashes it for rate limits; the operator and any proxy can see it raw), owner stealth address, destination, token, amount, fee, timing; can censor or delay | Keys |
| Wallet provider | Transaction requests, chain, addresses connected | Keys of the stealth wallet |
| Anyone holding the invoice link | Entire invoice (bearer link) | Seller keys |
| Anyone holding two invoices of one seller | They share a seller (stable meta-address, D3) | Keys |
| Fee recipient (project owner) | Aggregate fees on-chain only | Payer or seller identity beyond public chain data |
| Browser profile / device owner | The invoice link, if the browser's history database stored it (S3-03); settings and RPC URLs in `localStorage`; checkpoint progress as plaintext public block data under v4 names derived from the private viewing key, so public seller keys alone do not derive the checkpoint slot name; legacy checkpoint names are purged best effort but can remain after storage failures or be recreated by older tabs; that this browser was used with a given seller identity through the encrypted scan history (IndexedDB), whose naming still uses an unsalted SHA-256 of the public spending and viewing keys computable from the meta-address and remains after keys are wiped from memory (audit I-1); if the optional encrypted seller vault is saved, its meta-address and invoice-signing public key in clear and a ciphertext open to offline passphrase guessing; the count, chain ids and timestamps of local tags; any plaintext reconciliation ledger an older build left in `localStorage` | Keys, unless the browser/OS is compromised or the vault passphrase is guessed; tag and scan-history contents |

## 3. Data-flow diagrams

Diagrams show trust boundaries as subgraphs and name the data on each edge. They describe the designed system; flows that are not built are marked.

### 3.1 Invoice link flow (seller creates, payer opens)

```mermaid
flowchart LR
  subgraph SellerBrowser["Seller browser (trusted by the user)"]
    K["Keys in memory: spend, view, invoice-signing"]
    C["Create invoice: build, sign, optional AES-GCM envelope"]
    K --> C
  end
  C -- "link with #gpi=v1.[base64url]; QR rendered locally" --> CH["Out-of-band channel: chat, email, site, print"]
  CH -- "bearer link (AES key inside fragment)" --> PB
  subgraph PayerBrowser["Payer browser"]
    PB["Parse: size cap, strict schema, signature check, decrypt"]
    PB --> RV["Review screen (fail closed on any error)"]
    HR[("Browser history DB: may keep full link (S3-03)")]
  end
  PB -. "navigation by click" .-> HR
  Host["Static host / CDN"] -- "app files only (fragment never sent)" --> PB
```

Trust boundaries crossed: the link leaves the seller's browser through an untrusted channel; the host sees only file requests. The fragment is invisible to the server but visible to page scripts, extensions, history and clipboard managers.

### 3.2 Payment flow

```mermaid
flowchart LR
  subgraph PayerBrowser["Payer browser"]
    RV["Review + derive one-time address"]
    TX["Build tx; decode calldata; assert equals preview"]
    RV --> TX
  end
  M["Deployment manifest (router, fee recipient). TODAY: fetched from host, unauthenticated (S3-01)"] --> RV
  TX -- "eth_sendTransaction" --> W["Wallet extension"]
  W -- "signed tx" --> RPC["RPC provider"]
  RPC --> Chain[("Chain")]
  subgraph OnChain["On-chain"]
    R["GhostPayRouter"] -- "fee (floor 25 bps)" --> FR["Fee recipient (immutable)"]
    R -- "net" --> S["One-time stealth address"]
    R -- "announce(1, stealth, ephemeral key, 57-byte metadata)" --> A["ERC-5564 announcer"]
  end
  Chain --- OnChain
  RPC -. "independent re-read of the tx (user RPC)" .-> TX
```

The payer may instead transfer to the stealth address directly (no router, no fee, no metadata checks).

### 3.3 Scan flow

```mermaid
flowchart LR
  RPC["RPC provider (user-chosen)"] -- "announcement logs by block range" --> AD["chain-adapters: paginated, reorg-safe, hostile-log skipping"]
  AD -- "public logs only" --> WK["Scanner worker (no network API, tested)"]
  VK["Viewing key (in memory)"] -- "only during scan" --> WK
  WK -- "matches (stealth address, metadata CLAIM)" --> UI["Scan view"]
  UI --> TV[("Tag vault: IndexedDB ciphertext, HKDF from viewing key")]
  UI -. "should verify balance / transfer before showing amount (S3-02, D4: not yet)" .-> RPC
```

Everything in an announcement except the match itself is attacker-controlled when the announcement did not come through the router.

### 3.4 Sweep and relayer flow

```mermaid
flowchart LR
  subgraph SellerBrowser["Seller browser"]
    SK["Derive stealth key in memory"] --> SG["Sign EIP-712 Sweep (+ permit) or a plain transfer"]
  end
  SG -- "direct path: signed tx" --> RPC["RPC provider"]
  SG -- "relayed path: sweep, sig, permit, quoteToken" --> RL["Relayer (hot key)"]
  QT["POST /v1/quote: owner, destination, amount"] --> RL
  RL -- "simulate, then send, pays gas" --> RPC
  RPC --> SR["GhostPaySweepRelayer"]
  SR -- "amount minus fee" --> D["Destination (seller wallet)"]
  SR -- "fee" --> F["feeTo"]
  RPC -- "balance and nonce reads of the one-time address (D8)" --> SG
  Payer["Payer / any observer"] -. "watches the one-time address" .-> D
```

The relayer cannot change destination, amount, fee or `feeTo` (enforced on-chain by the signature). It sees all of them and the timing. The dotted edge is D1: the payer can follow the funds.

### 3.5 Release and hosting flow

```mermaid
flowchart LR
  Dev["Maintainer machine, signing key"] -- "signed tag" --> Repo["Git repository"]
  Repo --> CI["GitHub Actions: verify, deterministic build, SBOM, SHA256SUMS, release manifest, attestation (drafted, never run on GitHub)"]
  CI -- "draft release; manual publish" --> Rel["Release artifacts"]
  Rel -. "NOT ENABLED: ADR-0015" .-> Host["Host: Cloudflare Pages / GitHub Pages / IPFS / Tor"]
  Host --> User["User browser"]
  User -. "verify SHA-256 from a separate machine" .-> Rel
  Man["deployments/chainId.json"] -- "TODAY: served beside the bundle, not hashed. TARGET: compiled in" --> Host
```

## 4. STRIDE per flow

Legend: S spoofing, T tampering, R repudiation, I information disclosure, D denial of service, E elevation of privilege.

### 4.1 Invoice link flow

| | Threat | Control today | Residual / status |
|---|---|---|---|
| S | Attacker sends a link of their own that looks like the seller's | Signature shows consistency only; "trusted seller" requires a pinned signer key (ADR-0002) | A bare link authenticates nobody; payers must know the seller out of band. Accepted, UI wording enforced |
| T | Link edited in transit (amount, destination) | Strict parser, size cap 16 KiB, signature over the full canonical invoice, AES-GCM with AAD (chain, signer) | An attacker who re-signs with their own key produces a valid link for their own meta-address. Same as S |
| R | Seller denies issuing an invoice | Signature by invoice-signing key | Only meaningful if the key was pinned |
| I | Link read by a third party | AES-GCM envelope option; key in fragment; "bearer link" label | Anyone with the link reads it. Persisted in browser history DB (S3-03, **Open**), clipboard managers, messengers' link previews |
| I | Same meta-address in every invoice | None | D3 **Open** (per-client meta-address is backlog) |
| D | Oversized or hostile payload | 16 KiB cap, depth limit, no duplicate keys, fail closed, fuzz tests; invoice and quote times capped at 9999-12-31T23:59:59Z, so a validly signed link with a huge time is rejected instead of crashing the review render (G1-01); total time formatting in the web app | Mitigated. A view-level `ErrorBoundary` component exists; wrapping the view switch in `App.tsx` with it (so any other render error shows an error panel, not a blank app) is pending integration |
| E | Hostile text becomes script (XSS) | React text rendering, no `innerHTML`, CSP `script-src 'self'`, lint bans, bundle scan, e2e "hostile text is rendered inert" | S3-12 (Low, Narrowed 2027-01-01): invoice/profile issuing refuses bidi/format controls (except visible prepended marks), private-use chars, noncharacters, `U+2800`, and 3,743 additional non-variation `Default_Ignorable_Code_Point`s via Batch 13A (`#1357`, `packages/invoice-schema/src/schema.ts`); variation selectors (`U+180B`–`U+180D`, `U+180F`, `U+FE00`–`U+FE0F`, `U+E0100`–`U+E01EF`), Khmer inherent vowels (`U+17B4`–`U+17B5`), and receipt-memo variation selectors on read remain open (see `LEDGER.md` follow-up backlog) |

### 4.2 Payment flow

| | Threat | Control today | Residual / status |
|---|---|---|---|
| S | Poisoned manifest names an attacker router and recipient | Manifest validator (format only); preview-equals-calldata compares against the same manifest | **S3-01 High, In progress**: no signature verification, no on-chain read-back, manifest not in the hashed bundle. Until done, a one-file host change redirects all payments |
| S | Malicious wallet or provider alters the tx | App decodes final calldata; independent re-read through the user RPC; refuses on mismatch (tests) | Needs a user RPC to verify; a provider lying about everything with no second path is undetectable |
| T | Payer-controlled metadata or view tag | Router enforces 57-byte layout, 33-byte key; cannot verify tag or key | D4 / contracts L-02: undetectable payment possible. **Open** |
| T | Fee-on-transfer, rebasing, reentrant tokens | Balance-delta checks, reentrancy guard, mocks and invariants | Mitigated; tokens with blacklists can still revert payments |
| R | Payer denies paying | Chain record; seller can verify a claimed hash in one step | Mitigated |
| I | Payment details public by design | Disclosed in app ("What becomes public") | Accepted. Router is a fingerprint (D2) |
| I | Gas buffer links payer to stealth address | Off by default; notice | Accepted |
| D | Fee recipient blacklisted or rejects ETH | None on-chain (immutable) | D5 / M-01 **Open**; runbook, monitoring, migration only |
| D | Expired or stale quote | Deadline in the router; client expiry checks | Mitigated |
| E | Token approval left open | Approval limited to the gross amount | Approval is sent before the final preview and stays after an abort (S3-19, Low, Open) |

### 4.3 Scan flow

| | Threat | Control today | Residual / status |
|---|---|---|---|
| S | Forged announcement with attacker-chosen amount/token | Match is key-based only | **S3-02 Medium, In progress**: seller UI shows claimed amounts for non-router announcements. Check balances |
| S | Malicious RPC injects, drops or reorders logs | Chain-id check, hostile-log skipping, reorg cursor | Single-provider trust; fallback reconciliation unused (S3-14, G-21). **Open** |
| T | Tag vault records spliced | AES-GCM with chain id in AAD, tamper detection tests | Record ciphertexts can be swapped between ids (S3-16, Low, Open) |
| I | RPC learns IP and queried ranges | Own node / Tor guidance | D8; the app has no Tor mode |
| I | Viewing key leakage | Worker has no network API (test + bundle scan), secrets non-serialisable | Redaction wrappers are guardrails not a boundary (S3-08). A compromised page defeats it |
| D | Log flooding, spam announcements | Pagination, caps, view-tag fast path | Cost grows with announcement volume |
| E | Tag vault XSS while unlocked | Lock on idle/tab close; caveat in UI | No XSS-while-locked test (F4 gap) |

### 4.4 Sweep and relayer flow

| | Threat | Control today | Residual / status |
|---|---|---|---|
| S | Relayer impersonates the signer | EIP-712 signature checked on-chain (ECDSA, low-s), nonce bitmap, domain binds chain and contract | Mitigated |
| T | Relayer changes destination, amount, fee | Impossible on-chain (inside signature) | Mitigated (Slither `arbitrary-send-erc20` triaged as by design) |
| T | Front-run permit | Permit in `try/catch`; sweep still succeeds | Mitigated |
| T | Direct sweep to attacker-chosen contract / uncapped fee fields | Destination validation | S3-09 (Low, Open) |
| R | Dispute about a sweep | On-chain event `Swept` | Mitigated |
| I | **Sweep links one-time address to destination; payer can follow** | Generic linkability notice in UI | **D1 High, In progress**: sharper copy, destination-history warning; fresh destination is the user's job |
| I | Relayer sees owner, destination, amount, timing, IP | Hashed IP, no persistence, no bodies in logs (PRIVACY.md) | Inherent. D8 |
| D | Relayer censors, delays, runs out of gas funds | Deadline <= 30 min; direct path exists | Availability only |
| D | Griefing: reverted sweeps, breaker poisoning, XFF spoofing | Simulation before send, budgets, breaker, limits | S3-05 (stuck half-open), S3-06, S3-07: **In progress**; see [relayer runbook](../operators/relayer-runbook.md) |
| E | Hot-key theft | Low balance, file mode 600, systemd sandbox | Bounded by balance; contracts never hold user funds |
| E | Silent sweep signed by a compromised page | No wallet confirmation on the sweep path | D7: total compromise |

### 4.5 Release and hosting flow

| | Threat | Control today | Residual / status |
|---|---|---|---|
| S | Fake site or mirror | None; no official host exists | Do not trust any host (ADR-0015) |
| T | Host or CDN serves modified bundle | Static hash widget (same origin), CSP | **S3-04 Medium**: widget cannot detect the threat. Real check is external (SHA256SUMS from a separate machine) once signed releases exist |
| T | Compromised dependency / CI | Exact pins, lockfile, `npm ci --ignore-scripts`, SHA-pinned actions, `npm audit` | Two noble majors installed (THIRD_PARTY.md); CI never observed running on GitHub (S3-17); no provenance verification by users yet |
| T | Poisoned manifest | See 4.2 | **In progress** |
| R | Who released what | Signed tag requirement drafted (presence check only in CI) | Key and fingerprint do not exist |
| I | Host logs IP / user agent | Disclosure in privacy table | Accepted |
| D | Host takedown / DNS or account compromise | IPFS/Tor mirrors planned | Not built |
| E | Maintainer account takeover | Required reviewers on the `release` environment (to be configured) | Owner action |

### 4.6 Permit griefing

**Attack.** The stealth key signs an ERC-2612 permit that is outside the sweep signature and the quote MAC. Anyone who sees it can submit it first (the contract tolerates this), and the owner can also revoke the allowance or sweep first. The relayer pays gas for a sweep that then reverts or earns no fee; repeating this drains the hot key's gas balance.

**Mitigations in the relayer (`apps/relayer/src/service.ts`).**
- When the owner's allowance already covers the amount, the permit is dropped and plain `sweep` is used, so a front-run permit still succeeds (counter `relayer_permit_skipped_total`).
- A short allowance with a permit whose deadline is before the sweep deadline or already past is refused as `permit_expired` before any simulation.
- With the permit still in use, a generic `simulation_reverted` or `token_transfer_failed` is reported as `permit_failed` and nothing is broadcast.
- The sweep is simulated before broadcast and again immediately before sending.
- Per-owner failure counter (`FailureBudgets`, owner key only): 3 costly user-attributable failures per hour, then sweeps are refused up front; counter `relayer_owner_failures_total`. `nonce_used` is not a strike. These are constants, not config.
- A sweep that passes simulation but reverts when mined (owner drains first) is charged to the loss budget and counted as a strike (`relayer_mined_reverts_total`; `relayer_loss_budget_denied_total` when the budget refuses).
- `gas.griefReserveBps` (0 to 5000) raises the gas term of the quoted fee; `quoteTtlSeconds` is capped at 60.

**Residual risk** (`apps/relayer/DEVIATIONS.md`). The relayer cannot rebuild the token's EIP-712 domain, so `sig_invalid` and `nonce_consumed` are both reported as `permit_failed`. `gas.griefReserveBps` defaults to 0 (UNVERIFIED, to be tuned per chain), so by default no margin is priced in. The `PermitSkipped` event (spec 04 option C) needs a contract change and is not done, and the anvil owner-drains-first and front-run e2e was not run for this change. Losses are bounded, not eliminated.

## 5. LINDDUN privacy view

| Category | Where it appears | Status |
|---|---|---|
| **Linking** | Sweep links one-time address to destination (D1); same meta-address across invoices (D3); router traffic is enumerable by fee recipient (D2); gas buffer links payer to stealth address; RPC joins IP with address (D8) | D1 In progress, D2 Accepted (disclosed), D3 Open, D8 Open |
| **Identifying** | Registry publication ties meta-address to a wallet (not built, warned); link-holder reads invoice | Open |
| **Non-repudiation** (unwanted) | Invoice signature proves the key signed it; chain records everything | Accepted |
| **Detecting** | Observer can tell GhostPay payments by `caller == router` and fixed metadata shape | Accepted (D2) |
| **Data disclosure** | Bearer links in history DB, clipboards; `localStorage` holds RPC URLs in plain text | S3-03 Open; settings caveat shown |
| **Unawareness** | Users may not realise payer can follow sweeps; docs now say so | [Sweep guide](../user/sweep-and-gas-privacy.md); app copy In progress |
| **Non-compliance** | Operator duties for relayer and fee collection (sanctions, money transmission, GDPR-style notices) | Owner (D10, ADR-0006) |

## 6. Attack trees

Text trees: `OR` = any child suffices, `AND` = all required. Leaves carry the current control or gap.

### 6.1 Compromised frontend (goal: steal keys or redirect funds)

```
Steal seller keys or redirect payer funds via the frontend
OR 1. Serve a malicious bundle
   OR 1.1 Compromise the host account / CDN / DNS                     gap: no signed release, no mirror comparison (S3-04, ADR-0015)
   OR 1.2 Malicious mirror or lookalike domain                         gap: no official host; users cannot tell
   OR 1.3 Compromise the build: CI, maintainer, dependency            ctl: exact pins, ignore-scripts, SHA-pinned actions, bundle scan; gap: CI unobserved, two noble majors, no provenance check by users
   OR 1.4 Browser extension injects script into the page               ctl: none possible from the app; D7
 2. AND the malicious code acts
   OR 2.1 Derive attacker stealth addresses for payers                 effect: payments go to the attacker
   OR 2.2 Sign sweeps to attacker destination                          effect: no wallet prompt on this path
   OR 2.3 Exfiltrate viewing/spending keys                            ctl: worker has no network; gap: page itself can fetch (CSP connect-src https:)
   OR 2.4 Swap the manifest                                           gap: S3-01
   OR 2.5 Strip protections (fail-open parser, fake "verified")      ctl: tests; gap: attacker controls the tests' subject
Mitigations to build: signed releases + external verification, manifest compiled in + on-chain read-back, optional offline signer/hardware path for sweeps, narrower connect-src when the RPC set is known.
```

### 6.2 Poisoned manifest (goal: payers send to an attacker router/recipient)

```
Make the app pay an attacker contract
OR 1. Alter deployments/<chainId>.json at the host                    gap: S3-01 (served no-store, outside the hash)
OR 2. Poison a mirror or CDN edge with a stale/modified copy         gap: no mirror comparison
OR 3. Submit a reviewed-looking PR that changes one address           ctl: review; gap: no CI check comparing addresses with the chain
OR 4. Substitute a lookalike deployment on the right chain           gap: bytecode hash is format-checked only
AND, in all cases, the app's checks still pass because preview and calldata are compared with the same manifest value.
Target controls (in progress): manifest in the hashed bundle; read-back of FEE_RECIPIENT(), FEE_BPS(), ANNOUNCER() and code hash from two RPCs; show on-chain values; detached signature with an out-of-band key.
Residual after those: a user on a compromised device/RPC pair; users who never update from an old build.
```

### 6.3 Relayer abuse (goal: drain the operator or deny service)

```
Harm the relayer or its users
OR 1. Drain gas funds
   OR 1.1 Front-run own signed sweep so the relayer's tx reverts       gap: S3-06; ctl: simulation, daily budget, gas caps
   OR 1.2 Mint many owner addresses to dodge per-owner limits          gap: S3-06 (in progress: per-destination/owner failure caps)
   OR 1.3 Exploit an under-priced quote (stale nativeUsdPrice)         ctl: operator-set numbers; gap: no oracle (G-26)
 2. Deny service
   OR 2.1 Open the breaker with induced failures                       gap: S3-06
   OR 2.2 Leave it latched in half_open while /healthz says ok         gap: S3-05 (fix in progress)
   OR 2.3 Spoof X-Forwarded-For / IPv6 /64 rotation to evade limits   gap: S3-07
   OR 2.4 Flood /v1/quote (unauthenticated, RPC call per request)      gap: IP limit only
 3. Surveil users
   OR 3.1 Operator logs bodies/IPs                                     ctl: logger cannot emit them; gap: operator can modify the code or proxy
   OR 3.2 RPC provider sees simulations                                inherent
 4. Steal user funds                                                    blocked on-chain: destination, amount, fee, feeTo are signed
```

### 6.3a Permit griefing (spec 04)

Assets: relayer gas, owner funds, honest error reporting. The ERC-2612 permit is outside the sweep signature and the
quote MAC; only `permit.value >= amount` couples it to the order, and the contract swallows a failed permit.

```
Waste relayer gas or mislead the owner through the permit
OR 1. Front-run the owner's permit (ERC-2612 text)          ctl: allowance re-read in-lane; covered -> permit dropped, plain sweep (anvil e2e)
OR 2. Submit a permit that is bad (wrong sig/nonce/domain)  ctl: simulation before send; failure classified from nonces()/DOMAIN_SEPARATOR()
                                                                 (permit_nonce_consumed / permit_signature_invalid / permit_unsupported_token);
                                                                 counts against the owner (3 per hour, then owner_failure_limit)
OR 3. Permit that lapses before the sweep deadline           ctl: permit_expired unless permit.deadline >= sweep.deadline (L5-01)
OR 4. Owner drains or revokes between simulation and mining  ctl: two simulations next to the send, deadline margin; residual: one mined
                                                                 revert per attempt, charged to the loss budget and the owner, and bounded by
                                                                 the persisted daily budget; griefReserveBps prices a margin (default 0, UNVERIFIED)
OR 5. DAI-style / non-standard permit token                  ctl: token allowlist permit flag; usdStable only; unsupported -> 422 before broadcast
OR 6. Cross-chain permit replay                              ctl: token domain includes chainId (UNVERIFIED for fork rebuild of vendored OZ)
Residual: option C (on-chain PermitSkipped event) deferred; clients get no automatic fallback (owner chooses direct sweep or approve).
```

### 6.3b Relayer restart and state loss

```
Spend more than the daily budget or double-use a hot-key nonce through a restart
OR 1. Crash/restart to reset the daily budget                ctl: state journal persists day + spent wei; corrupt file = startup error
OR 2. Clock stepped back to re-open yesterday's budget       ctl: the budget day only moves forward
OR 3. Crash between broadcast and acknowledgement            ctl: hash journaled before broadcast; restart blocks the lane until a receipt
                                                                 or the node's pending nonce settles it; never a new nonce on a lost answer
OR 4. Two processes with one hot key and one state file      ctl: exclusive heartbeat lock with a per-process token; every journal write is
                                                                 fenced by it (a process that lost the lock cannot write or start a send);
                                                                 the lock is released only after the shutdown drain
OR 5. Two processes with one hot key on separate storage     gap: unsupported, not detected (no distributed coordination)
OR 6. Disk full / unwritable journal                         ctl: refusal before signing (state_unavailable); after broadcast the change is
                                                                 applied in memory, alerted, /healthz degraded, and the next full-snapshot write
                                                                 persists it (removals are never lost, so no double release on restart)
OR 7. Wall clock far ahead once, flapping, then corrected     ctl: a new day needs both wall and monotonic clocks past midnight; a saved day more
                                                                 than one day ahead keeps its spending on today's day; residual: the wall clock
                                                                 is trusted at each process start (restart + clock flap grants a budget)
Not persisted (bounded by the persisted daily budget): rate limits, per-key loss budget, owner failure counter, breaker window.
Privacy: the journal holds nonces, tx hashes and wei only; records are deleted on settlement (apps/relayer/PRIVACY.md).
```

### 6.4 Oracle failure (goal: payer overpays/underpays, or payment blocked)

```
Price is wrong or unavailable
OR 1. Stale answer accepted                                            ctl: maxAge check, round integrity; FEEDS empty so unused today
OR 2. Zero/negative/oversized answer                                   ctl: rejected, fail closed
OR 3. Wrong feed address or decimals configured                        ctl: FEEDS table reviewed; gap: no verified addresses (ADR-0012), so fiat is disabled
OR 4. L2 sequencer down or just restarted                              gap: no sequencer-uptime check designed yet
OR 5. Feed paused / deprecated                                         result: payment blocked (fail closed)
OR 6. Manipulated source (TWAP not built; Chainlink only)              n/a today
OR 7. Relayer uses an operator constant, not an oracle                 gap: price risk on gas; USD stables only mitigates the token side
Policy: fiat-priced invoices stay disabled until feeds are verified per chain (ADR-0012).
```

## 7. Named risks D1-D10 (design analysis) with status

Ratings are those of [audit 04](../audits/04-independent-design-analysis.md). "Status" is the state of the repository when this document was written; nothing here has been retested.

| ID | Risk | Severity | User-facing statement | Status |
|---|---|---|---|---|
| D1 | Sweep destroys the privacy the product sells: payer follows stealth address to the destination | High | Use a fresh destination; payer can follow; relayer sees X; gasless is not unlinkable ([guide](../user/sweep-and-gas-privacy.md)) | Docs done. App: generic notice exists; sharper copy and destination-history warning **In progress** |
| D2 | Single-router anonymity set and fingerprint | Medium | GhostPay payments are enumerable; anonymity set is GhostPay users | Accepted; now in the user privacy page |
| D3 | Seller meta-address is a stable public identifier | Medium | Two invoices prove one seller; registry makes it public | Open; documented; per-client mode is backlog |
| D4 | Payer-controlled view tag lets a payment go undetected | Medium | Payer can hide a payment from a tag-filtered scan; ask for a tx hash | Open; deep-scan mode built (opt-in: router announcements are checked without the view tag, a wrong tag is marked, and the payment can be swept); proof flow not built |
| D5 | Immutable fee recipient vs token blacklist / non-payable recipient | Medium | Checkout for an asset can stop until a new router ships | Open; operator requirements and migration written ([runbook](../operators/deployment-runbook.md), ADR-0013) |
| D6 | Policy account: stolen-key resistance is bounded, no recovery | Medium | Do not market as theft-proof; destination becomes public | Open; ADR-0014 marks it experimental, contracts only |
| D7 | Frontend compromise is total compromise | High (inherent) | Verify releases from a separate machine; no official host | Open; release pipeline drafted; signing, manifest pinning **In progress**; hosting gated (ADR-0015) |
| D8 | RPC and relayer metadata joins | Medium | Public RPC sees your IP and the address you check; relayer sees everything | Open; guidance in [local scanner and RPC](../operators/local-scanner-and-rpc.md); on-screen warnings In progress |
| D9 | Revenue-path integrity: one recipient per chain; fees avoidable | Low-Medium | Fee bypassed by direct payment; recipient key loss loses revenue not user funds | Accepted; hardware/multisig requirement documented |
| D10 | Compliance and operator exposure | Business | Operators may have legal duties | Owner action; relayer `PolicyGate` hook only |

Other audit findings that change user-facing statements: S3-01 (manifest unauthenticated, High), S3-02 (forged scanner amounts), S3-03 (history DB), S3-04 (hash widget), S3-05/06/07 (relayer availability), contracts M-01/M-02/M-03 (recipient bricking, scheme id, factory fee-token freeze).

## 8. Revenue-path threats (carried over and updated)

| Threat | Mitigation | Residual |
|---|---|---|
| Fee recipient key compromise (attacker redirects nothing, but receives all future fees; owner loses revenue) | Recipient is a multisig/hardware address; immutable per deployment; monitoring | Replacing it requires a redeploy and a new release |
| Fee recipient blacklisted or unable to receive ETH | Requirements and migration in the deployment runbook | Payments of the affected asset revert until migration (D5) |
| Router abused as a laundering/mixing front | Fee path is public; no custody; compliance gating belongs to hosted frontend/relayer (ADR-0006) | Owner carries operator obligations |
| Malicious frontend swaps recipient/fee | Preview-equals-calldata check; **manifest authentication and external release verification are not done yet** (the earlier version of this table listed release hash verification and manifest signature as mitigations; they were not effective, S3-01, S3-04) | Compromised release remains full compromise |
| Relayer quote tampering | Fee, feeTo, destination inside the stealth key's EIP-712 signature | Relayer can refuse service |
| Relayer drain via griefing | Simulation before send, per-owner and per-IP quotas, daily budget, gas cap, circuit breaker | Reverted-sweep griefing and breaker poisoning (S3-05/06) **In progress**; sustained spam degrades availability |
| Client-side fee stripped by a fork | Not preventable; contract-level fee only on routed payments | Disclosed in FEE_SCHEDULE.md and ADR-0013 |
| Direct payment bypasses fee | Not preventable | Disclosed |

## 9. What this model does not cover

Post-quantum assumptions; side channels in the user's device; legal analysis; the Bitcoin tier (`packages/btc-silent-payments` is not integrated); Feature 3 escrow (not built); Feature 5 beyond local scanning (not built); anything in code that changed after the audited commits; any real-world measurement of what each observer actually sees on a public testnet (not performed, audit D-13).
