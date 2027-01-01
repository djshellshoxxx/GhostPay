# Privacy limits

> Pre-audit software, testnet only. GhostPay is **not anonymous**. Read this page before you rely on it for anything.

GhostPay reduces **address reuse**: customers never pay the same address twice, and a stranger cannot tell from your invoice which on-chain address is yours. It does not make payments private. For the detailed analysis see the [privacy threat model](../threat-model/PRIVACY_THREAT_MODEL.md) and the [metadata exposure matrix](../threat-model/metadata-exposure-matrix.md).

## What GhostPay hides

- Your receiving address is not on the invoice, and every payment goes to a new one-time address. Someone who only reads your invoice or your public meta-address cannot see your payments on the chain.
- The scan worker matches announcements locally using your viewing key. The page requests public logs and checks matches with the provider. These requests can identify payments without sending the private viewing key.
- There are no accounts, no analytics, no tracking scripts, no remote fonts and no GhostPay server. The app does not phone home. (The test suite checks this: a build that adds an analytics or tracking call fails.)
- The invoice link's secret part (after the `#`) is not sent to the website that serves the app. The app removes it from the address bar after reading it (you can turn that off).
- Your saved notes, labels and keys are encrypted in your browser with your passphrase or viewing key.
- In the lean Pages build, payment labels stay in this browser profile. Clearing site data loses them. The seller keystore does not contain labels. Encrypted tag archives are available only in the full build.
- An opt-in, default-off, testnet-only **0xbow Privacy Pools V1** integration (`#1293`, `npm run build:privacy-pools -w @ghostpay/web`) lives outside the lean beta. It is not enabled on hosted builds and has its own RPC exposure (nullifier reads can link deposits and exits), recovery limits, and licence gate; see `docs/qualification/privacy-pools-v1/COMPLETION_REPORT.md` and `LICENCES.md`.

## What stays public, forever

- Payer address, token, amount, time, and that a GhostPay router was used.
- The fee flow to the fee recipient.
- The announcement: one-time address, ephemeral key, view tag.
- The sweep: from the one-time address to your destination, with the amount. Anyone can follow it.

All routed EVM payments on a chain go through one configured router with the same fee/announcement shape, so an analyst can list them. Your anonymity set is "GhostPay users on that chain", not "everyone". Direct payments and other network families take different paths; none of these mechanisms hides the public transaction graph.

## What the services you choose can see

GhostPay needs an RPC provider (a server that reads the blockchain for you). You must pick one; the app does not choose for you. **That provider sees more than the blockchain does.**

| Who | What they learn |
|---|---|
| **Scan provider and any second RPC used for the scan** | The connecting IP address, timing, block ranges and requests that can reveal **which payments matched your keys**. The opt-in cover lookups below add receipt queries for other payments. |
| **Primary RPC in Settings** | The requests sent to it, including the one-time address and any token contract when you choose **Read balance from the Settings RPC** in Sweep. It sees the destination and amount of a direct sweep and every transaction sent through it. A relayer sweep also reads the GhostPay deployment and the token's permit details from it directly, with the one-time address and the token, even when your scan settings require the private path. Cover lookups do not cover these actions. |
| **A Bitcoin (Esplora) server** | Every block you scan, each output that matched you (it is asked whether it was spent), and what you broadcast. |
| **A Solana or TRON node** (experimental) | The balance check for each address that matched you. |
| **The relayer operator**, if you use one | The one-time address, your destination, token, amount, fee, your internet address (stored only as a short-lived hash for rate limiting) and the timing. It can refuse or delay your request. It cannot change the destination or amount you signed. |
| **The website host or CDN** | That your internet address opened GhostPay, when, and which files. Not the part of the link after `#`, not your keys, not your RPC traffic. A compromised host can serve altered code, which can read unlocked contents. |
| **Your internet provider or Wi-Fi network** | Which sites your device talks to (the app host, your RPC provider, the relayer), when and how much. Not the content. |
| **The payer** | The one-time address they paid, so they can watch it and see where you sweep it. Not your keys. |
| **Anyone with your invoice link** | The whole invoice (it is a bearer link). Anyone with two of your invoices can tell they come from one seller. |
| **Anyone with a payment receipt** | Payer-side facts, the one-time address, amount and your signing key. Share receipts only with who needs them. |
| **Public chain analyst** | Everything in "What stays public", plus any link you create by sweeping carelessly. |
| **Anyone using your computer or phone later** | Your RPC and relayer addresses (stored unencrypted, including any key you put in an RPC web address), which chains you scan and how far, possibly your invoice links in browser history, and, if you paid from this browser, the unencrypted wallet addresses and transaction hashes of payment attempts. Clearing a payment from active history retains its record to block duplicates. Restoring an encrypted wallet attempts file also stores these records in the browser profile. Not your encrypted keys or notes without your passphrase. |
| **Wallet provider or extension** | Transaction requests, chain, connected accounts. |
| **Fee recipient (project owner)** | Aggregate fees on-chain; nothing beyond public chain data. |

## What GhostPay does NOT protect

1. **Timing.** A payment at one moment and a sweep soon after look connected. The optional payment delay is only a waiting period on the payer's side; no cover transactions are made.
2. **Amounts.** The amount is public. If the same amount shows up at your destination, it points back to the payment.
3. **Sweeping.** Moving funds from a one-time address to a wallet you already use shows everyone that the wallet is yours and who paid it. Sweeping several one-time addresses to one destination links them all. The app recommends a fresh destination and warns locally only if the destination matches another one-time address from the current scan or a repeat sweep destination in this tab's session storage (see [Repeated EVM destinations](#repeated-evm-destinations)); it does **not** check on-chain history or other browsers and devices, so no warning does not mean an address is unused.
4. **Gas funding.** Putting gas into a one-time address from another wallet links the two. The payer's optional gas buffer is public and links payer and one-time address.
5. **Address reuse at the destination.** If your destination already has history, everyone can see it.
6. **Which payments are yours, from your RPC provider.** See the table above.
7. **The payer following the funds.** The payer knows the one-time address.
8. **Publishing in the registry** permanently ties your meta-address to your wallet address.
9. **A compromised website, browser extension, wallet or device.** That defeats everything. There is no external audit, no signed release and no official host yet.
10. **View tags** save work; they do not hide anything.

## How to reduce your exposure

Do these in roughly this order; each helps with one named risk and none gives anonymity.

1. **Sweep to a fresh destination every time** (a new address you do not use for anything else). Sweep in batches, not immediately after each payment, knowing this only blurs timing.
2. **Do not fund a one-time address with gas from a wallet you use elsewhere.** Use the relayer path or the payer's buffer, knowing the relayer sees the sweep.
3. **Use your own RPC node** if you can run one. Enter an HTTPS URL in Settings. WebSocket URLs are rejected. Your endpoint must allow requests from the app's origin. Otherwise use a provider you trust, and a different one for sweeping than for scanning if you can.
4. **Do not put an API key in an RPC address** you are not willing to leave unencrypted in your browser.
5. **Use Tor Browser or a trusted VPN** if you want to hide your internet address from the RPC provider and the website host. The page cannot make you use it or check that you do, and Tor does not hide what you send or anything on-chain. The optional onion service in `deploy/TOR.md` covers only the app files, not your RPC calls, and has not been tested. The command-line tool can send its RPC requests through a local Tor client (`--tor`), refusing to fall back to a direct connection; see [Tor compatibility](../operators/tor-compatibility.md).
6. **Self-host** the app if you do not want the host to see you open it.
7. **Treat invoice links and receipts as secrets.** Paste links into the Pay page or use a private window; do not post them publicly. A passphrase-protected invoice is much safer than the default; the "encrypt" checkbox keeps the key inside the same link and only deters casual viewers.
8. **Use a private window** or clear site data on a shared computer.
9. **Run a relayer yourself** if you sweep through one often.
10. Only use test funds. Report problems privately ([SECURITY.md](../../SECURITY.md)).

## Opt-in privacy features and what is still library-only

Scans start in **Direct** mode with fixed 1,000-block announcement windows capped at the chain's log limit.
Window order is randomized. Added delays and the optional announcement indexer are off by default.
If you use the indexer, the app checks its block hashes against your RPC. When you resume a scan with saved
payments, the app can request the same ranges from the indexer again. A range that also covers the point where
you resume may be requested twice in one scan. These repeats can reveal which ranges contain your saved payments.

**Tor Browser** uses your browser's existing network route.
GhostPay cannot start Tor or check the circuit. **Local proxy** expects a loopback JSON-RPC forwarder. On Pages,
use a trusted HTTPS forwarder because the page blocks cross-origin HTTP, even on loopback. See
[Tor and RPC setup](../pages/tor-rpc-compatibility.md).

Decoy-batched reads, per-invoice keys, request padding and
amount rounding exist as libraries but are **not switched on in the web app or the relayer**, so do not assume they
protect you. See the [threat model](../threat-model/PRIVACY_THREAT_MODEL.md#8-mitigations-available-today-honestly-rated)
and [seller privacy](seller-privacy.md).

### What the scan privacy settings cover, and what they do not

- **Require the private path** blocks scans in Direct mode. With Local proxy selected, it also skips the second RPC.
  Otherwise a configured second RPC can receive scan queries outside the local proxy.
- They apply to the requests GhostPay sends while scanning: to the scan RPC or your local proxy, the optional indexer
  and the second RPC. Before each of those requests, and again when its answer arrives, the app checks that the saved
  scan privacy settings and the RPC addresses the scan started with are unchanged. If you change them, in this tab or
  another one, the scan stops: nothing more goes out on the old route and late answers from it are ignored. Start the
  scan again. Requests that were already sent cannot be recalled.
- If the saved settings cannot be read exactly as saved (for example, after a manual edit, or because the browser
  refused to read site storage), GhostPay does not guess and does not fall back to Direct. Scanning stays blocked, the
  second RPC is not contacted, and Sweep reads a balance and invoice checkout contacts the RPC in Settings only when
  you ask, until you review and save the settings.
- Sweep, paying an invoice and checking a receipt use the RPC in Settings directly, not the scan path (see the table
  above). Before each sweep quote, review or signature, a configured second RPC is also contacted directly to cross-check
  the contracts. It learns your IP address, the chain and when you check, not the one-time address. It is skipped
  with **Require the private path** and Local proxy selected, and while the saved scan settings cannot be read.
- With **Require the private path** and Direct or Local proxy selected, invoice checkout does not contact the RPCs in Settings on
  its own. It shows a direct-connection warning and checks the chain, prepares, sends or revokes only after you choose
  **Use the Settings RPC for this invoice** (**Connect directly for this invoice** if a second RPC will be contacted
  too). That choice is not saved. It is asked again for another invoice, after a
  reload, after the RPC or scan privacy settings change and after the connected wallet changes. It does not send the
  requests through your proxy. With Direct selected, a configured second RPC is then also contacted directly to
  cross-check the contracts: it learns your IP address, the chain and when you check, and the warning says so. With Local
  proxy selected, the second RPC is still not contacted. **Check status** on a recorded wallet request
  asks the RPC in Settings directly when you press it, without this warning.
- **Your wallet's own traffic is outside them.** A browser wallet or wallet app that you connect to pay, sign or
  publish talks to its own RPC provider and services, with its own network settings. GhostPay's transport, local proxy,
  Tor Browser setting, second RPC and request checks do not apply to that traffic, and GhostPay can neither see nor
  check it. The wallet and its provider can see your accounts, the chain, each request you approve and, unless you hide
  it yourself, your IP address. Use the wallet's own network and privacy settings to control this. Before GhostPay
  hands a request to your wallet, its **Review wallet disclosure** dialog says the same.
- **Which announcement was yours.** Checking a matched router payment asks your RPC (and the second RPC, if set) for
  that payment's block, receipt and transaction. By default no other announcement gets these lookups, so the provider
  can tell which public announcement matched your keys and how many did. The opt-in **Blur which payments matched
  among other lookups** setting (Settings, scan lanes) makes every scan also check about half of the other
  router payments in supported tokens that it reads, whether or not any payment matched, the same way and in chain
  order, and discard their results; your payments are verified exactly as before. Which others are checked is decided
  by a key derived from your viewing key and by each announcement's content, so a rescan, a resumed scan or a scan
  after a reorg checks the same ones. A check that fails or is still pending moves the saved scan position the same way
  for your payments and for cover. This is aimed at a provider that records your requests: from the lookups alone it
  cannot tell your payments from the cover. Limits:
  - a provider that alters, withholds or fails its answers can still find out which payment matched; the cover is not
    designed against it;
  - after a reorg report, the blocks of your payments found in this scan and of your saved ledger records are read
    again, and a ledger retry reads saved invoice records; these reads are made only for your payments, so they point at
    them;
  - a copy of an announcement sent again on chain gets its own cover decision, while router copies of your payments are
    all checked;
  - with the similar-transfer estimate also on, its token log query names the token of your latest payment;
  - reading a balance in Sweep, exporting a payment key or sweeping through the same RPC sends the matched address or
    transaction and undoes the cover for that payment, as does re-checking one payment from the result list (for
    example accepting a late payment);
  - a decoy that fails its check (for example a smart-wallet payment) is followed by fewer requests than a payment that
    passes, and is not sent to the second RPC;
  - cover is drawn only from router payments in supported tokens, so with few of them there is little or none;
  - a third party who posts many cheap router payments in supported tokens can increase the number of extra RPC lookups
    a cover-enabled scan makes, which is a cost of turning the setting on;
  - the list of blocks that were read for router payments only because announcer spam exceeded a response cap
    (`routerOnlyBlocks`, shown after a scan) is capped at 1000 entries, so the list can be incomplete on a very noisy
    scan;
  - the provider still sees when you scanned, how far back and your IP address.
  It costs many more RPC requests, in proportion to how busy the chain is, and a provider's rate limit can then be
  reached sooner. A scan stops if this setting changes while it runs, and does not start while the saved scan lane
  settings cannot be read.

## Specific limits to remember

1. **Links carrying their decryption key are bearer secrets and may persist in browser history.** Passphrase mode keeps the passphrase separate. The app clears the address bar after reading the link, but that cannot guarantee deletion from history, clipboard, screenshots or extensions.
2. **Your meta-address is a stable public identifier.** If you publish it in the registry, it is tied to the publisher's wallet.
3. **Fiat prices are quotes**, not guaranteed settlement values.
4. **Direct payments bypass the router,** so no fee, but also none of the router's checks on the announcement shape.
5. **Deployment authentication is implemented, but requires approved configuration.** The ordinary web path checks a bundled manifest's signature against configured release keys and compares deployed code and configuration on-chain. Missing keys, invalid signatures or inconsistent readback keep the flow unavailable. These checks do not protect against replacement of the entire app or compromise of its trusted build. See [deployment verification](../DEPLOYMENT_MANIFEST.md).

**Funding hygiene.** Never send gas or anything else to a one-time address from a wallet that identifies you: that one
transfer links the one-time address, the payment and you on-chain, and no later sweep undoes it. Use the gas buffer the
payer can add or a relayer instead, sweep to destinations that do not already carry your name, and avoid moving many
one-time addresses into one wallet at once. See [Sweep funds and gas privacy](sweep-and-gas-privacy.md) and
[Seller privacy](seller-privacy.md) for the scanner's privacy-set notice, its lanes and budget, and what a scan reveals
to your RPC provider.

## Other chains

- **Bitcoin silent payments** (web app, testnet only): the Esplora server you choose sees block heights, the blocks you scan and the outputs you check. The payer sees the output they paid. No GhostPay router or relayer is involved. See [Bitcoin silent payments](bitcoin-silent-payments.md).
- **Stablecoins and ETH** follow the EVM rules above: transfers, amounts and the router address are public. See [Stablecoin payments](stablecoin-payments.md) and [Ether and EVM native payments](ethereum-payments.md).
- **Solana and TRON** are experimental proofs of concept (the web app has views for them, mainnet disabled; other user guides may still say "no UI"). Their announcements, memos and transfers are public on-chain. See [Solana payments](solana-payments.md) and [TRON payments](tron-payments.md).

## Local records and providers

Saved settings are plaintext, including any credentials embedded in an endpoint path or query. To keep a primary
or second RPC in page memory, select **this session only** for that endpoint and save. Reloading clears it.
This option does not cover scan overrides. Settings exchange omits session-only URLs and URLs that look like
credentials. The check can miss secrets, so review the export. Optional key,
tag and reconciliation vaults encrypt stored contents; scope identifiers, existence and ciphertext sizes remain
observable. Unlocked contents are available to the running page. Locking does not delete saved data, and exported
files must be deleted separately from site storage.

Downloaded files get fixed names such as `ghostpay-keystore.json`, `ghostpay-receipt.json` or `ghostpay-tags.gpa`. A
name never contains an address, amount, transaction hash, date or invoice detail, so two downloads of the same kind
share a name (the browser may add a number) and the contents identify the file on import. The name and the browser's
download history still show that a GhostPay file was saved. The contents are what you chose to export: an encrypted
backup stays encrypted, a receipt or public record does not. Screen-reader announcements and error alerts say what
happened without reading out a transaction hash, amount or address; the value stays visible on the page.

A second RPC cross-checks scans. An outage or disagreement can stop scanning. It does not substitute for the
primary provider or verify payment submission. Explorer lookups also
reveal the requested address or transaction. A valid receipt signature is a field attestation, and restored history
is not fresh payment verification. See the [shipped privacy page](../../apps/web/privacy.html) and
[reconciliation guide](reconciliation-and-receipts.md).

### Repeated EVM destinations

A seller can issue many invoices with the same meta-address. The checkout compares the actual derived destination when you choose **Prepare payment**. It distinguishes reviewing the same signed invoice again from seeing that address on a different invoice. Each preparation derives a new random one-time address, so in normal use neither checkout notice appears. A repeat points to a faulty or tampered random number source in the payer's browser; a seller cannot cause it. Funds sent to the repeated address still reach the seller, but payments to one address can be linked on-chain, so reloading or switching browsers before sending is the safer choice.

On the seller side, the sweep form checks the destination you enter in three ways, all local:

- **Another one-time address of these keys.** If the destination is a one-time address that received a different payment in the current scan, sweeping into it links both payments on-chain, and the payer of that other payment can see the funds arrive.
- **Another seller profile.** If a different seller profile in this tab already submitted a sweep to the destination on the same network, sweeping again links those profiles on-chain.
- **The same seller profile.** If this profile already submitted a sweep to the destination, the transfers can be linked.

A repeat can be intentional. These notices never block or authorize a transaction, and the existing signing and duplicate-payment checks stay in force.

The history checks use the current tab's recent history, scoped to the payer wallet (checkout) or to the EVM chain with the seller profile kept as a salted suffix (sweep). The tab keeps up to 128 salted fingerprint records across those scopes in session storage. Reloading the same tab preserves that history. Clearing the tab's session storage removes it. A tab opened with an opener can inherit an initial copy. A miss cannot establish that an address is fresh on-chain. No RPC request, explorer query or telemetry is used for the comparison.

The seller's **Scan and receive** screen also flags distinct router announcements that name the same address in the current scan. Each announcement still requires its own receipt and amount checks. Two announcements do not establish two successful payments.

For wallets with account-change events, checkout drops the advisory when the account or network changes or the wallet disconnects. For request-only wallets the comparison uses the account confirmed at connection. Leaving the page ends that snapshot. Reopen the invoice and reconnect to compare again.
