# Pages HTTPS, Tor and RPC compatibility

Scope: the lean EVM Pages client at `f76904301cff0b24d65ea4e31cbf37d470db4d95`. Opening a signed invoice and submitting a payment have different network requirements. A fresh browser can load, create and review invoices from the static site alone. Chain operations require an explicitly configured provider and a verified deployment. A buyer also needs a compatible wallet to authorize a transaction.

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
- **Local proxy** takes a loopback HTTP(S) **JSON-RPC forwarder**, not a SOCKS port. A missing or failed proxy blocks the scan. The page cannot verify the forwarder's upstream. A required proxy protects the scan path. Settings tests and other actions have their own network paths. Endpoint URLs, including any project key in a path or query, are stored in plaintext browser preferences.
- The host, RPC and wallet are independent trust decisions. A clearnet HTTPS endpoint reached through Tor can see the exit address, request details and timing. An onion service has no exit hop. Hosting the files on an onion service alone says nothing about a wallet's route or on-chain linkability.

## Documentation discrepancies on the reviewed commit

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
