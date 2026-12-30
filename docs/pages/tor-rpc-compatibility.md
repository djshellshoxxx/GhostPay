# Pages HTTPS, Tor and RPC compatibility

## Current setup for the lean EVM Pages client

Source review on 2026-12-20 at `a7639d9fa310e6695a371ae0531329df43ff8f6f`, including the changes from #847 and #836. This describes the code. It does not establish browser, wallet or network compatibility.

Use HTTPS for both RPC fields in Settings. WebSocket URLs are rejected. Replace any older WSS entry with HTTPS. An unusable stored second RPC blocks scans that need it. To avoid saving a URL in plaintext, select **this session only** for that endpoint and save the settings. The choice applies separately to the primary and second RPC. Scan overrides remain stored separately.

Opening a signed invoice and submitting a payment have different network requirements. A fresh browser can load, create and review invoices from the static site alone. Chain operations require an explicitly configured provider and a verified deployment. A buyer also needs a compatible wallet to authorize a transaction.

| Connection | When it occurs | What the operator can observe or influence |
| --- | --- | --- |
| Static HTTPS origin, or an operator's separately hosted onion mirror | Initial document, bundled JS/CSS, local icons/help, lazy assets and workers as needed. Home also reads its own entry bundle to display a hash. | File paths, timing and connecting address. An invoice fragment stays in the browser. The host controls the delivered code. An in-app hash cannot authenticate a compromised host. Sites under one GitHub Pages account share an origin. |
| Primary EVM JSON-RPC | Settings **Test**, deployment and payment checks, scan, Sweep, or opt-in polling as applicable. No default provider. Use an HTTPS endpoint that accepts the app origin's browser CORS requests. | Chain ID, block ranges, matched receipt/transaction lookups, addresses, amounts and timing as applicable. TLS protects the connection to the operator. Chain and manifest checks limit some false answers. A provider can still log, withhold, censor or delay data. |
| Second RPC, scan override, optional testnet announcement indexer | A configured second RPC cross-checks scan results. A scan override selects another path. An indexer supplies announcement data with block hashes checked against the RPC. | Additional operators learn query details. An indexer can omit announcements. A failing configured cross-check can stop a scan. Local proxy plus required private path suppresses the direct secondary. |
| User's wallet | Discovery is local to the browser. Connecting, signing or submitting discloses the account, chain and transaction details to the chosen wallet. | The wallet controls its transport and upstream provider. An extension or external wallet can use a separate network route. GhostPay cannot enforce Tor for it. |
| User-configured HTTPS relayer or external link | Optional relayed Sweep uses its configured provider. Direct Sweep uses Settings RPC. Following a help, explorer or source link navigates to its destination. | A relayer learns the sweep details it handles and can refuse service. A visited explorer can learn a transaction identifier. Chain observers retain public payment and sweep relationships. |

## Routing and failure behavior

- **Direct** uses the configured scan endpoint or the per-chain Settings RPC. The normal client verifies `eth_chainId`; a wrong chain is refused. Some transient errors are retried on the same endpoint. A second provider is a cross-check, not automatic failover. Failure to read a receipt leaves settlement uncertain.
- **Tor Browser** records the user's selected scan mode. The page uses the browser's ambient networking. It cannot start Tor, check a circuit or detect direct routing. With no scan override, this mode uses Settings RPC and can also use a configured second RPC. Choosing the setting in ordinary Chromium still uses Chromium's route.
- **Local proxy** expects a JSON-RPC forwarder on `localhost`, `127.0.0.1` or `[::1]`. A SOCKS port cannot serve JSON-RPC. The scan validator allows loopback HTTP, but the Pages content security policy blocks cross-origin HTTP requests. Use HTTPS with a certificate the browser trusts and allow the app origin via CORS. If using an indexer in this mode, it must also be on loopback. A missing or failed proxy blocks the scan. The page cannot verify the forwarder's upstream.
- **Require the private path** blocks scans in Direct mode. With Local proxy selected, it also skips the direct second RPC. With Direct or Local proxy selected, invoice checkout contacts the RPC in Settings only after you allow it for that invoice; with Direct selected, a configured second RPC is then contacted too. Sweep contacts it under the same rule, and shows a warning, when it cross-checks the contracts. Without that requirement, a configured second provider receives scan requests outside the proxy. Settings tests, payments and Sweep have separate network paths. The second RPC cross-checks scans and the contracts that checkout and Sweep use. A disagreement can prevent the scan checkpoint from advancing or stop a payment.
- The host, RPC and wallet are independent trust decisions. A clearnet HTTPS endpoint reached through Tor can see the exit address, request details and timing. An onion service has no exit hop. Hosting the files on an onion service alone says nothing about a wallet's route or on-chain linkability.

## Historical observations from 2026-11-23

These findings refer to `f76904301cff0b24d65ea4e31cbf37d470db4d95`. For current setup, use the instructions above.

| Published wording | Observed implementation and operator consequence |
| --- | --- |
| Pages setup and the user privacy guide suggest HTTPS or WSS for the primary RPC. | Settings accepts WSS syntax. The default web service calls `createClient` with the HTTP fetch transport, which rejects WSS. Supply HTTPS for a working EVM primary. CSP permission for WSS does not provide a WebSocket client. |
| Pages setup presents HTTP loopback as a working scan proxy on the mirror. | The scan URL validator accepts loopback HTTP. The shipped meta CSP permits connections to self, HTTPS and WSS. From a distinct HTTPS Pages origin, cross-origin plain HTTP is outside that policy. Use a trusted TLS loopback forwarder with suitable CORS for this profile. |
| The privacy guide says the scanning page has no network access. The bundled privacy page describes a second RPC as adding availability. | The matching worker handles the viewing key locally. The page fetches logs and can request receipts identifying matches. Requiring a second provider adds a verification dependency and can reduce availability. |
| The user guide describes fixed scan windows as off by default. | The initial transport is Direct and jitter is zero. The default scan window is 1,000 blocks, capped to the chain's supported log range. |

## Browser and release boundaries

Interactive use requires JavaScript, a secure context with Web Crypto and relevant storage/worker support. Local static help and privacy pages remain readable with JavaScript disabled. Private browsing, clearing site data and Tor Browser's New Identity can discard local state. Keep a verified backup outside the browser. No stock Tor Browser wallet or external-wallet proxy configuration is assumed. Tor Browser's Standard level enables JavaScript by default; higher levels can restrict site features. [Tor Browser security levels](https://support.torproject.org/tor-browser/features/security-levels/) · [Onion services](https://support.torproject.org/tor-browser/features/onion-services/)

On an HTTP onion mirror, select **Use a QR for import inside GhostPay on an onion mirror** when creating an invoice for another GhostPay user. The QR contains the signed invoice fragment. The recipient can read its image under **Pay** and review the invoice before opening it. The regular link remains available for opening directly in Tor Browser.

GhostPay relies on the browser for Tor routing. The project’s [Tor Browser qualification](https://github.com/djshellshoxxx/GhostPay/pull/916) uses a local SOCKS observer and synthetic HTTPS and onion origins. It does not establish live onion reachability or wallet routing.

Sources: [Pages build and release states](README.md), [user privacy guide](../user/privacy-limits.md), [shipped privacy page](../../apps/web/privacy.html), [network surface inventory](../privacy/network-egress-inventory.json), [scan planning](../../apps/web/src/lib/scanPrivacy.ts), [default services](../../apps/web/src/lib/defaultServices.ts), [EVM RPC transport](../../packages/chain-adapters/src/rpc.ts), [entry CSP](../../apps/web/index.html).
