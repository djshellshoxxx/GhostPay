# Privacy observer matrix: who can observe what

Worker W5, 2026-12-16. Branch `tor/w5-privacy-audit`, base `main` `d428dffc57472149bf64bfced016965a972e3b7a`.
Companions: [PRIVACY_SECURITY_AUDIT.md](PRIVACY_SECURITY_AUDIT.md) (how to run the audit and its findings),
[W5_EVIDENCE.md](W5_EVIDENCE.md), `docs/privacy/network-egress-inventory.json`.

## What this document is, and is not

- It lists, per party and per layer, what that party can observe when GhostPay is used. It is an observer matrix, not a
  claim that any configuration is private.
- **Tor changes one thing: the network address that servers and RPC providers see.** It does not change what is on the
  public blockchain, what the wallet sees, what the browser stores, or what a recovery file contains. GhostPay payments are
  public blockchain transactions. Using Tor Browser does not make them anonymous, unlinkable or hidden from chain observers.
- Nothing here is native Tor Browser evidence. W5 did not start Tor Browser. Runtime facts tagged `[RT]` come from the W5
  Chromium capture with synthetic data (not Tor, not the live network). Statements about Tor Browser itself (security levels,
  New Identity, onion routing) come from Tor documentation as quoted by W1 and are tagged `[TOR-DOC]`, or are `UNVERIFIED`.

### Evidence tags

| Tag | Meaning |
|---|---|
| `[SRC file:line]` | Read directly from a source file at the base commit. |
| `[INV id]` | A row of `docs/privacy/network-egress-inventory.json` (`surfaces[].id`). |
| `[RT AUD-RT-x]` | Observed in the W5 Chromium runtime capture, 2026-12-16, built from commit `f480df0`, synthetic canary secrets. Not Tor Browser. |
| `[ST AUD-x]` | Observed by the W5 static audit of the built Pages artifact (19 files). |
| `[TOR-DOC]` | Tor Project documentation as cited in `COMPATIBILITY_MATRIX.md` on branch `tor/w1-runtime-compat`. Not re-tested. |
| `UNVERIFIED` | Inferred, or depends on something W5 did not run. Do not rely on it. |

## Parties

| Id | Party | Notes |
|---|---|---|
| P1 | Static host or CDN | Whoever serves the 19 files: GitHub Pages in the default deployment, or the operator of an onion mirror. GhostPay does not operate, bundle or require a Tor service (owner decision 2026-12-09), so an onion mirror is always run by a third party. |
| P2 | Exit relay | A Tor exit relay, present only on a path that leaves Tor (HTTPS to the static host, to the RPC provider or to a relayer). |
| P3 | RPC provider | The user-configured JSON-RPC endpoint (`https:` or `wss:` only) `[SRC apps/web/src/lib/settings.ts:43]`. |
| P4 | Wallet | An injected EIP-1193 wallet and the services the wallet chooses for itself `[INV external-wallet-provider]`. |
| P5 | Indexer or relayer | A user-configured scan indexer `[INV evm-scan-indexer]` or relayer `[INV evm-relayer-quote, evm-relayer-submit]`. Both are optional and off until the user configures them. |
| P6 | Blockchain observers | Anyone who reads the chain (nodes, explorers, analytics firms). |
| P7 | Local attacker with disk access | Someone with the browser profile or the downloads folder after the fact. |
| P8 | Shoulder surfer | Someone who sees the screen or a photographed QR code. |
| P9 | Malicious extension | A browser extension with page access. |

## Configurations

| Id | Configuration | What differs |
|---|---|---|
| C1 | Pages over HTTPS in Tor Browser, Standard | Page and chunks load over TLS through an exit relay from the static host. JavaScript runs. |
| C2 | Onion mirror over HTTP | The page loads from a third party's onion service. No exit relay for the page load. The page's RPC and relayer calls (HTTPS) still leave Tor through an exit relay. It is its own web origin. |
| C3 | Safer | Per Tor, JavaScript is disabled on pages not served over HTTPS `[TOR-DOC]`. C1 behaves as at Standard (UNVERIFIED natively). On an HTTP onion address the app is expected not to run. W1 recorded that JavaScript did run on an HTTP `.onion` at Safer in CI against that rule and did not explain it `[W1_EVIDENCE UNVERIFIED]`, so treat C2 at Safer as unknown. |
| C4 | Safest | JavaScript is off by default `[TOR-DOC]`, so the interactive app cannot run. The static `index.html`, `help.html` and `privacy.html` still load. No app request is made beyond those pages, their stylesheets and the icon. |

Native Tor Browser behaviour for every configuration is UNVERIFIED in this audit.

## Layer 1: network

What a network-position observer can learn from GhostPay's own requests. The runtime capture recorded 25 requests in a full
session: same-origin asset loads, the user-configured synthetic RPC POST, and one user-clicked external navigation
`[RT AUD-RT-NET]`. No WebSocket, popup, beacon or telemetry request was made `[RT AUD-RT-NET, AUD-RT-CHANNEL]`. The static
audit found 0 third-party origins in the HTML, CSS or JavaScript of the artifact `[ST AUD-ORIGIN-HTML, AUD-ORIGIN-CSS, AUD-ORIGIN-JS]`.

| Party | C1 Pages HTTPS | C2 onion HTTP | C3 Safer | C4 Safest |
|---|---|---|---|---|
| P1 static host | Sees the requesting address (an exit relay address under Tor), request timing, path, and user agent `[INV static-assets]`. Sees which pages and lazy chunks are fetched: locale chunks (`ar`, `es`, `ja`) and the scanner chunks (`jsqr`, `pngFrame`, `scanner.worker`) load on first use `[INV static-assets]`, so the host can infer a non-English locale and use of QR scanning (inference from the inventory row). Sees a fetch of the entry script (about 1.5 MB) on every Home mount `[INV release-hash]`. URL fragments are never sent: the invoice key lives in the fragment and no canary appeared in any request URL `[RT AUD-RT-URL]`. | Same as C1 for a third-party mirror operator. The operator sees an onion-service request, not a client address. UNVERIFIED natively. | As C1 on HTTPS (UNVERIFIED natively). | Sees requests for the three static pages and their stylesheets only (inference from [INV static-assets]). |
| P2 exit relay | Sees the TLS connection to the static host (destination host name, sizes, timing). Not the page contents or URL path over TLS. | Not on the page-load path. | As C1. | As C1 for the static pages. |
| P3 RPC provider | Sees every JSON-RPC call GhostPay makes to it: chain selection, block ranges and scan timing `[INV evm-scan-bulk]`, payer account, recipient and stealth destination, token and amount, calldata `[INV evm-payment-preflight]`, owner, destination and the signed raw transaction of a direct sweep `[INV evm-direct-sweep]`, transaction hashes and poll timing `[INV evm-payment-status, evm-sweep-status]`. Sees an exit relay address. Sees the access key if the user put one in the RPC URL path or query: the URL is stored and sent as typed `[SRC apps/web/src/lib/settings.ts:61]` `[RT AUD-RT-STORAGE]`. A key identifies the account to the provider whatever the network address is. | Same. The RPC call leaves Tor through an exit relay (UNVERIFIED natively). | As C1 where the app runs. | No app, so no RPC calls. |
| P5 indexer or relayer | A relayer sees chain, token, stealth owner, destination, amount, signed order, fee, nonce and permit, plus address and timing `[INV evm-relayer-quote, evm-relayer-submit]`. An indexer sees chain, block ranges and activity timing `[INV evm-scan-indexer]`. The relayer base URL has no query, so a token sits in the path and is stored in plaintext `[SRC apps/web/src/lib/settings.ts:52]` `[RT AUD-RT-STORAGE]`. | Same. | Same. | None. |
| P4 wallet | The page talks to the wallet over the in-page provider. The wallet's own network traffic is outside GhostPay's control `[INV external-wallet-provider]`. Tor Browser does not ship a wallet, so this row applies only to a wallet extension the user adds. | Same. | Same. | None. |
| P9 malicious extension | Can read page requests and responses in the extension's own scope. Not testable by GhostPay. | Same. | Same. | An extension may still read the static pages. |

Other network facts `[RT]`: every off-site request carried no `Referer` `[RT AUD-RT-REFERER]`; the page sets
`<meta name="referrer" content="no-referrer">` `[ST AUD-REFERRER]`; the content security policy allows `connect-src 'self' https: wss:`
`[ST AUD-CSP]`, so the page can contact any HTTPS or WSS host the user configures. There is no WebSocket client in the build.

Explicit user actions that leave the app: help-page links to GitHub and an external footer link open a new navigation to that
site, which then sees the user's network address and any `Referer` the browser adds `[INV external-navigation]`. GhostPay's
own links carry no `rel=noreferrer` on some help and privacy links `[INV external-navigation]`, so the browser's default
referrer policy for the destination applies there.

## Layer 2: browser

What the browser, the page's own scripts, and other origins can see or reach.

| Party | Observation | Evidence |
|---|---|---|
| P1 static host | Cannot read browser storage. Can serve different code on a later visit (see "Trust in the served code" below). | `[SRC]` general web model; nothing GhostPay can verify about its own host. |
| Other pages on the same origin | On GitHub Pages every site of one account shares one web origin, so those pages can read the same localStorage, IndexedDB and permissions as GhostPay. | `privacy.html#shared-origin` on branch `tor/w1-runtime-compat`; `[RT AUD-RT-FRAME]` shows the app renders inside a cross-origin iframe, so a hostile page can also frame it (clickjacking, finding BSB-04). The onion address is its own origin. A custom domain or dedicated account removes sharing. |
| Fingerprinting | Application code reads no `userAgent`, `platform`, screen, canvas pixels (except one opt-in QR-image check), WebGL, audio or time zone value. Reads limited to `navigator.languages`, `navigator.onLine`, `navigator.locks`, storage estimate and the Web Crypto, IndexedDB and `fetch` APIs. | `[RT AUD-RT-FINGERPRINT]`, `[ST AUD-BROWSER-API]`. Accepted reads and their callers are listed in `PRIVACY_SECURITY_AUDIT.md`. |
| Capability probe | A local self-check writes a random `__ghostpay_capability_*` key, opens an IndexedDB database, takes a Web Lock and runs one SHA-256 known-answer test, then removes them. Nothing is sent. | `[INV browser-capability-checks]`, `[SRC apps/web/src/lib/browserChecks.ts]`. |
| Cross-tab | A `BroadcastChannel` named `ghostpay.app-lock.v1` and a localStorage signal carry a lock event only, no key or content. | `[INV cross-tab-signals]`, `[RT AUD-RT-CHANNEL]`. |
| Fresh load identity | Two fresh loads leave empty storage and look identical to the page (no persistent identifier is created on first load). | `[RT AUD-RT-IDENTITY]`. |
| Error reporting | No error sink, telemetry endpoint or crash reporter. Error injection produced 0 requests. | `[RT AUD-RT-ERRSINK]`, `[ST AUD-TELEMETRY, AUD-ERROR-REPORTING]`. |
| P9 malicious extension | Full read of DOM, storage and typed input. A password field does not protect against it. | General web model. GhostPay cannot detect it. UNVERIFIED by test. |

### Trust in the served code

GhostPay is a static page. Whoever serves it (P1) controls the JavaScript every time it loads. The release hash shown on Home
is computed in the browser from the entry script the same origin served `[INV release-hash]`. It helps a user who compares it
with a value published somewhere else. It does not detect a host that serves different code. This is the main trust
assumption for P1 in every configuration, and Tor does not change it. W5 did not test whether the served files match a release.

## Layer 3: wallet metadata

| Party | Observation | Evidence |
|---|---|---|
| P4 wallet | Accounts, chain, typed data, signature requests, the complete transaction, and the page origin `[INV external-wallet-provider]`. The origin string reveals the account that hosts the page when served from `github.io` (public information). | `[INV external-wallet-provider]`. |
| P4 wallet | Can make its own network calls to its own backend or RPC node, outside the proxy or Tor setting GhostPay can influence. | `[INV external-wallet-provider]`: the app "cannot force the extension or wallet RPC through the app's proxy". |
| P3 RPC provider | Learns the wallet-relevant facts that GhostPay itself sends (payer account, destination). A wallet that uses a different RPC node shows that node a separate copy. | `[INV evm-payment-preflight]`. |
| P1, P2 | Nothing: wallet traffic does not pass through the static host. An exit relay sees only the wallet's own connections if the wallet routes through Tor, which GhostPay cannot know. | UNVERIFIED. |

If no wallet is injected, the page says the user can open the invoice "in a browser that provides your wallet". Following that
advice moves the invoice link, which holds the secret key fragment, to a different browser that may not use Tor. This is a
privacy cost of that advice (finding F-W4-03 in `W5_REVIEW_FINDINGS.md`, branch `tor/w4-network-ux`).

## Layer 4: blockchain transactions

Everything on chain is public to P6 whatever the network path. Tor does not hide it.

| Observed on chain | Notes | Evidence |
|---|---|---|
| Payer account, recipient stealth address, token, amount, time | Public transaction fields. | `[INV evm-payment-preflight]` lists these as the data a payment carries. |
| Announcement data for stealth scanning | Public, by protocol design. | `[INV evm-scan-bulk]`. |
| Sweep from a stealth address to a destination | Links the stealth owner and the destination address on chain. | `[INV evm-direct-sweep]`: owner, destination, token, amount and nonce are in the signed transaction. |
| Whether a relayer or a direct broadcast was used | Visible from the transaction sender and fee. | `[INV evm-relayer-submit]`, `[INV evm-direct-sweep]`. |
| Timing | The block timestamp shows when the transaction was included. Tor adds latency but does not remove timing correlation between the user's network activity and a block. | UNVERIFIED (general; not measured). |

P6 can combine these with anything P3 or P5 saw. Using Tor makes it harder for P3 and P5 to attach a network address to
those events. It does not stop P3 or P5 from attaching an account or an access key to them.

## Layer 5: recovery data

| Item | Where | Who can read it | Evidence |
|---|---|---|---|
| Seller keystore file `ghostpay-keystore.json` | A download the user saves | Anyone with the file and the passphrase. The file name identifies it as a GhostPay keystore to P7. Whether a cancelled download is detected: no. | `[RT AUD-RT-DOWNLOAD]` (file name observed); W1 `ST-OBS-1` (a cancelled download is not observable). |
| Encrypted seller vault `ghostpay-encrypted-seller-vault` | IndexedDB | P7 sees an encrypted record (`cipher`, `ciphertext`, `iv`, `kdf`, `kdfParams`, `meta`, `v`). No canary secret appeared in it. | `[RT AUD-RT-STORAGE]`, `[SRC apps/web/src/lib/keyVault.ts]`. |
| Payment attempt journal | IndexedDB `ghostpay-wallet-attempt-journal` and the sweep journal in localStorage `ghostpay.sweep-attempts.v1` | P7 can read it. The journal records payment attempts, not key material, but it names invoices and destinations. Contents with real payments are UNVERIFIED: the capture ran with an empty journal. | `[INV local-browser-storage]`, `[SRC apps/web/src/lib/sweepAttemptJournal.ts:8]`, `[RT AUD-RT-STORAGE]` (the IndexedDB store held `[]`). |
| Journal backup file | A download, passphrase protected | Anyone with the file and the passphrase. Payment-journal backups and the offline reader are on branches `tor/w2-journal-backup` and `tor/w3-offline-recovery`. | W2_EVIDENCE.md, W3_EVIDENCE.md (not re-run by W5 beyond reading). |
| Settings `ghostpay.settings.v1` | localStorage, plaintext JSON | P7 reads RPC and relayer URLs exactly as typed, including any provider key or relayer token. | `[RT AUD-RT-STORAGE]` (339 bytes, plaintext canary URLs), `[INV local-preferences-and-pins]`. |
| Encrypted tags `ghostpay-tags`, reconciliation `ghostpay-reconciliation-encrypted` | IndexedDB | Encrypted records. | `[SRC apps/web/src/lib/tags.ts:8]`, `[SRC apps/web/src/lib/reconciliationVault.ts:70]`. |
| Encrypted invoice draft | sessionStorage, opt-in | Encrypted draft; ends with the tab session. | `[SRC apps/web/src/lib/useInvoiceDraft.ts:17]`. |
| Legacy plaintext reconciliation ledger `ghostpay.reconciliation.records.v1` | localStorage | Read-only legacy. New plaintext writes are refused. | `[SRC apps/web/src/lib/reconciliationLedger.ts:54]`. |
| Preferences (`ghostpay.locale`, `ghostpay.privacy-mode.v1`, `ghostpay.destination-review.v1`, `ghostpay.scan.checkpoint.v4.*`) | localStorage or sessionStorage | P7 can read them. Contents were not inspected by W5 (UNVERIFIED), except that the capture left them empty. | `[INV local-browser-storage]`. |
| New Identity, private window, clear site data | Browser action | Erases everything above that lives in browser storage. Anything not saved to a file outside the browser is lost. Do not rely on browser storage for fund recovery. | `[TOR-DOC]` via `privacy.html` and `help.html` on branch `tor/w1-runtime-compat`. The real New Identity is UNVERIFIED (W3 emulated it). |

Recovery files carry no network request: the offline reader and the recovery scripts make none (W3 reports 0 socket
attempts under a network-denied sandbox, `W3_EVIDENCE.md`). That is W3's claim; W5 read the harness and did not re-run it.

## Party by layer summary

"Yes" means the party can observe that layer's data in the stated configurations. "No" means it cannot by GhostPay's design,
not that it is impossible.

| Party | Network | Browser | Wallet metadata | Blockchain | Recovery data |
|---|---|---|---|---|---|
| P1 static host | Yes (C1, C2, C4): page, chunk, timing, and address of the requester | Controls the served code | No | Only if the user also uses a public explorer | No |
| P2 exit relay | Yes (C1, and all RPC and relayer calls): destination host, size, timing; not content over TLS | No | No | No | No |
| P3 RPC provider | Yes: all RPC content and the access key | No | Only what GhostPay sends | Yes: public chain data plus the account that queried | No |
| P4 wallet | Its own traffic | Reads the page origin | Yes | Sees the transaction before broadcast | No |
| P5 indexer, relayer | Yes: its own request content, address, timing | No | No | Relayer sees the signed order | No |
| P6 chain observers | No | No | No | Yes, all of it, regardless of Tor | No |
| P7 local disk | No | Yes: storage per the table above | No | Public anyway | Yes if the file and passphrase are found; plaintext settings and journals directly |
| P8 shoulder surfer | No | Sees the screen, including typed text when a field is shown as text (a suggested passphrase is shown as text `[SRC apps/web/src/views/SellerKeys.tsx:619]`) | No | No | Sees a QR or link shown on screen. An invoice link carries its key in the fragment. |
| P9 extension | Possibly | Yes: all DOM, storage and typed input | Possibly | No | Possibly |

## UNVERIFIED in this document

1. All Tor Browser behaviour at Standard, Safer and Safest, including whether the app runs on an HTTP `.onion` at Safer.
2. Onion mirror behaviour of any kind, and whether RPC calls from an onion page succeed.
3. Behaviour on live `github.io` (the shared-origin claim rests on the web security model and on W1's text, not on a test on
   the live site).
4. What a real payment writes into the journals (the capture ran with an empty journal).
5. Contents of the preference keys listed under layer 5.
6. Wallet extension behaviour and its network traffic.
7. Any claim about timing correlation, and any claim about a specific exit relay, provider or host.
8. Whether the served files match a published release.

## Wording rule this document follows

GhostPay payments are public blockchain transactions. This document never says Tor makes them anonymous, and the product
text must not either. Tor can change the network address a server sees. It cannot change what the chain, the wallet, the RPC
provider (for account and key), or a local attacker can see.
