# Tor compatibility (CLI and browser)

> Pre-audit software, testnet only. Routing GhostPay traffic over Tor hides your IP address from the RPC endpoints you
> contact and keeps hostname lookups off your local resolver. It does **not** hide on-chain links, amounts or timing,
> and the endpoint still sees every request you send it. See [privacy limits](../user/privacy-limits.md).

This guide covers the beta surfaces: the `@ghostpay/cli` online commands and the static web app. There is no backend or
relayer in the beta, so nothing here configures one.

## 1. Network surfaces

| Component | Surface | Tor support | When Tor is enabled |
|---|---|---|---|
| `@ghostpay/net-transport` | `createTorTransportFactory` (`rpcTransport`, `fetch`, `selfTest`, `rotateCircuit`) | SOCKS5h only (`socks5h://` or `socks://`), TCP `CONNECT`, hostnames sent to the proxy (`ATYP 0x03`), RFC 1929 stream-isolation credentials | No clearnet fallback; `socks5://` refused (`PROXY_LOCAL_DNS`); 3xx never followed; only verified read-only JSON-RPC is retried |
| `@ghostpay/cli` | Every command that takes `--online` with `--rpc-file`/`--rpc-env` (for example `diagnostics rpc`, `chain deployment verify`, `registry lookup`, `payment verify`/`status`, `scan run`, `receipt create`, `reconcile propose`/`confirm`/`record`) and `diagnostics tor` | `--tor` and related flags, or `GHOSTPAY_TOR_*` | Proxy self-test before the first request; a failed test stops the command (`TOR_PROXY_UNREACHABLE`). A `.onion` endpoint without Tor is refused (`TOR_REQUIRED_FOR_ONION`). Offline commands never read `GHOSTPAY_TOR_*` and open no sockets |
| `@ghostpay/web` | Settings RPCs, second RPC, private-scan endpoint and indexer | Browser-managed: use Tor Browser. The page cannot open SOCKS sockets or check that it runs in Tor Browser | On a canonical v3 `.onion` page origin only: canonical v3 `http://*.onion` RPC/scan/indexer URLs are accepted, with 30 s RPC timeouts and up to 3 read-only retries. Clearnet pages keep https-only validation |
| External wallets | The wallet's own RPC connections | Outside GhostPay | Configure the wallet's own network or Tor settings |
| Telemetry, update checks | None | Not applicable | The web build is checked by `apps/web/scripts/scan-bundle.mjs` |

## 2. CLI

### 2.1 Start a local Tor client

Use [`deploy/tor/torrc.client.example`](../../deploy/tor/torrc.client.example) (loopback `SocksPort` with
`IsolateSOCKSAuth`, `SafeSocks 1`, `ControlPort 0`):

```bash
tor --verify-config -f deploy/tor/torrc.client.example
tor -f deploy/tor/torrc.client.example
```

### 2.2 Check the proxy

```bash
# SOCKS5h handshake and stream-isolation probe; contacts only the local proxy
ghostpay diagnostics tor --online --tor-proxy socks5h://127.0.0.1:9050 --json

# Same, plus an eth_chainId probe through Tor against a private endpoint (https or canonical v3 http .onion)
ghostpay diagnostics tor --online --chain 84532 --rpc-file rpc.txt --json
```

`diagnostics tor` never contacts an IP-check service. `providerTrustEstablished` is always `false`: a responding
endpoint is not a trustworthy one. The `eth_chainId` probe uses `--tor-timeout-ms` (default 45000) as its time limit, so
`--tor-timeout-ms 1000` makes a hanging endpoint fail the probe after about one second.

### 2.3 Run online commands over Tor

```bash
ghostpay diagnostics rpc --chain 84532 --online --rpc-file rpc.txt --tor --json
GHOSTPAY_TOR_PROXY=socks5h://127.0.0.1:9050 ghostpay scan run ... --online --rpc-file rpc.txt
```

`rpc.txt` holds the endpoint (private file, 0600 on POSIX), for example `https://rpc.example.test` or
`http://<56-character-v3-address>.onion:8545`.

Flags accepted by every `--online` command:

- `--tor`: route RPC through `socks5h://127.0.0.1:9050`.
- `--tor-proxy URL`: explicit `socks5h://IP:PORT` proxy (also enables Tor). The host must be an IP literal or `localhost`, with an explicit port.
- `--tor-strict`: enables Tor. The CLI is fail-closed whenever Tor is enabled; there is no fallback mode.
- `--tor-isolate per-purpose|per-request|none`: stream-isolation credential policy (default `per-purpose`).
- `--tor-timeout-ms MS`: time limit for each attempt of a request over Tor (1000 to 120000, default 45000).
- `--tor-allow-non-loopback-proxy`: allow a proxy IP that is not loopback (for example a sidecar container).

With a second provider (`--secondary-rpc-file`/`--secondary-rpc-env`), the secondary uses its own isolation
credentials, so the two providers do not share a Tor circuit. `scan run` uses the `scan-bulk` isolation purpose; the
other commands use `read-address` (`diagnostics` uses `health`).

Retries over Tor (all RPC, both providers): a read-only JSON-RPC request that fails with a transient error is retried
`GHOSTPAY_TOR_RETRIES` more times (default 3, so up to 4 attempts), waiting a jittered, doubling backoff that starts at
`GHOSTPAY_TOR_BASE_DELAY_MS` (default 500) and dialing each retry on a fresh Tor circuit (new isolation
credentials). Transient means: a proxy connection error or timeout, an upstream 429 or 5xx, or a SOCKS reply for
general failure, network or host unreachable, connection refused, TTL expired, or an onion service whose descriptor
could not be found, whose introduction failed or timed out, or whose rendezvous failed. Never retried: permanent SOCKS
replies (ruleset denial, unsupported command or address type, invalid onion address, invalid descriptor, client
authorization missing or wrong, any unlisted reply), redirects, 4xx responses, invalid or disabled `.onion` URLs and
aborts. Every attempt gets its own `--tor-timeout-ms` limit, so one hung attempt (a request-level timeout counts as
transient) is abandoned and retried on a fresh circuit instead of using up the whole request. A single request is
still bounded: at most `--tor-timeout-ms` times the number of attempts plus the backoff waits, and an abort ends it at
once. A request counts once against the per-command call and byte budget however many attempts it took. The command's
overall time budget (the larger of 60 seconds and six times `--tor-timeout-ms`, so 270 seconds by default) is a hard
limit: it is checked before each request starts, and every attempt and backoff wait of a retried request is cut to
what is left of it, so no attempt starts after it and no request runs past it. The command clock counts whole seconds,
so the limit holds to about one second.
Over Tor the client no longer retries JSON-RPC error
responses (for example the rate-limit codes `-32005` and `-32097`); run the command again if a provider rate-limits
you. Transaction submissions are never retried, and the CLI does not broadcast transactions.

### 2.4 Environment variables (`GHOSTPAY_TOR_*`)

Read only inside explicitly online CLI commands. Flags win over variables. Any other non-empty `GHOSTPAY_TOR` or
`GHOSTPAY_TOR_*` name is refused (`INVALID_CONFIG`), with or without a Tor flag, so a misspelt name cannot leave you on a
direct connection without a warning. The two container image names in `deploy/docker-compose.yml` are ignored.

| Variable | Default | Values | Used by the CLI |
|---|---|---|---|
| `GHOSTPAY_TOR_ENABLED` | `0` (`1` when `GHOSTPAY_TOR_PROXY` is set) | `0`, `1`, `true`, `false` | Yes |
| `GHOSTPAY_TOR_PROXY` | `socks5h://127.0.0.1:9050` | `socks5h://IP:PORT` or `socks://IP:PORT`; `socks5://`, `socks4://` and `socks4a://` are refused (`PROXY_LOCAL_DNS`) | Yes |
| `GHOSTPAY_TOR_STRICT` | `1` when enabled | `0`, `1`, `true`, `false`; `1` with Tor otherwise disabled is refused (a Tor flag, `--tor`, `--tor-proxy` or `--tor-strict`, or `diagnostics tor` enables Tor and wins) | Reported only; the CLI is always fail-closed with Tor on |
| `GHOSTPAY_TOR_ISOLATE` | `per-purpose` | `per-purpose`, `per-request`, `none` | Yes |
| `GHOSTPAY_TOR_CONNECT_TIMEOUT_MS` | `30000` | 100 to 120000 | Yes (capped by the request timeout) |
| `GHOSTPAY_TOR_REQUEST_TIMEOUT_MS` | `45000` | 100 to 300000 | Yes |
| `GHOSTPAY_TOR_RETRIES` | `3` | 0 to 5 | Yes: retries after the first attempt of a read-only request |
| `GHOSTPAY_TOR_BASE_DELAY_MS` | `500` | 1 to 10000 | Yes: first backoff delay between attempts |
| `GHOSTPAY_TOR_ALLOW_ONION` | `1` | `0`, `1`, `true`, `false` | Yes: canonical v3 `.onion` endpoints (56 base32 characters, valid SHA3-256 checksum) |
| `GHOSTPAY_TOR_ALLOW_NON_LOOPBACK_PROXY` | `0` | `0`, `1`, `true`, `false` | Yes |

## 3. Browser

1. Open GhostPay in Tor Browser. The page cannot force or verify this.
2. On a clearnet page (including the GitHub Pages build), RPC, scan and indexer URLs stay https-only, and the clearnet
   CSP (`connect-src 'self' https: wss:` in `apps/web/index.html` and `apps/web/public/_headers`) also blocks plain
   `http:`. Your RPC provider sees a Tor exit address and the content of your requests.
3. Only when the page origin is itself a canonical v3 `.onion` address does the app accept canonical v3
   `http://*.onion` RPC, second-RPC, private-scan and indexer URLs (v2 addresses, bad checksums, uppercase,
   percent-encoding, userinfo and a trailing dot are refused). Such a page also uses 30 s RPC timeouts and up to 3
   read-only retries with 500 ms base backoff. Serving the app from an onion address is an operator choice outside the
   beta (see [`deploy/TOR.md`](../../deploy/TOR.md)); that server's own `connect-src` decides whether the browser may
   reach another `.onion` host. In the default build the meta CSP shipped in `apps/web/index.html` (`connect-src 'self'
   https: wss:`) also blocks cross-origin plain `http:`, so those `http://*.onion` URLs are reachable only where the
   serving policy allows them; `apps/web/scripts/csp.mjs` can tighten the policy further at build time.
4. Browser wallets and mobile wallets use their own RPC connections, outside the page.

## 4. What this enforces, and what it does not

Enforced by `@ghostpay/net-transport` when Tor is enabled:

- Hostnames go to the proxy (`ATYP 0x03`); the proxy dial itself refuses local DNS; only `CONNECT`, never UDP
  `ASSOCIATE` or `BIND`.
- No silent clearnet fallback when the proxy is down, refuses authentication or a request, or the self-test fails.
- Requests that would use Node's own network stack (Tor off) refuse `.onion` hosts before any lookup, so the name never
  reaches your local DNS resolver. This also applies on a system that routes everything through Tor. It covers the RPC
  transports, the default OHTTP relay request, `ops-monitor` (mirrors, metrics, webhooks), the relayer (RPC URLs, alert
  webhook, `ops health`), the `chain-evm-extra` CLI, the RPC clients of `light-indexer`, `solana-stealth` and
  `tron-adapter`, the `sdk` merchant client, `scripts/testnet/make-manifest.mjs`, and the `btc-payjoin` v1 sender, whose
  `pj=` URL comes from the payee. The libraries accept `.onion` when you inject a `fetch` that goes through Tor
  (`solana-stealth`, `tron-adapter` and the `sdk` merchant client take only `https://` onion URLs).
- The paths below have no such check and can send an `.onion` name to your local DNS resolver. Do not give them
  `.onion` URLs:
  - The `pool-sdk` relayer client and the `pool-prover` default artifact loader, when you inject no `fetch` or loader.
  - The viem transports of `pool-relayer` (frozen) and of the `confidential-amounts` encryption backend.
  - The shell scripts that hand `RPC_URL` to Foundry (`cast`, `forge`): `scripts/testnet/deploy.sh` and
    `packages/contracts/scripts/pre-deploy-check.sh`.
  - The Privacy Pools scripts `verify-sepolia-deployment.mjs` (`PP_SEPOLIA_RPC_A`, `PP_SEPOLIA_RPC_B`) and
    `sepolia-fork-e2e.mjs` (`--fork-url` or `PP_FORK_URL`) in `scripts/privacy-pools/`.
- Redirects (3xx) are refused. `Cookie`, `Referer`, `Host`, `Proxy-Authorization` and CR/LF header values are refused.
- Error messages and self-test details do not echo hostnames, `.onion` addresses, paths, keys or SOCKS credentials.
- TLS 1.2 or newer with certificate and hostname verification for `https` targets, also when
  `NODE_TLS_REJECT_UNAUTHORIZED=0` is set; `http://*.onion` relies on Tor's v3 onion
  authentication.
- Only read-only JSON-RPC methods (`isIdempotentJsonRpcBody`) are retried, each retry on a fresh circuit and only for
  transient failures (see 2.3); `eth_sendRawTransaction` and other writes run once.
- Listed local and private destinations are refused before any SOCKS traffic (`URL_REJECTED`): `localhost`,
  single-label names, names ending in `.localhost`, `.local`, `.internal`, `.lan`, `.localdomain`, `.home.arpa`,
  `.intranet`, `.corp` or `.home`, and loopback, private, link-local, carrier-grade NAT, multicast and reserved IP
  literals (including IPv4-mapped IPv6, NAT64 `64:ff9b::/96`, 6to4 `2002::/16` and IPv4-translated `::ffff:0:0:0/96` literals that carry a
  non-public IPv4 address, and alternate spellings such as `https://2130706433/`; Teredo and ISATAP forms are not decoded). The
  check reads only the URL and does no DNS lookup, so it cannot detect internal hostnames under other domains (for example
  `vault.acme.example` or `git.company.net`): those are still sent to the Tor exit as SOCKS destinations. Use a public
  `https` endpoint or an onion service, never an internal hostname.

Not provided:

- On-chain privacy: amounts, timing, announcements and sweep graphs stay public.
- Request privacy: the RPC or indexer sees every query you send, just not your IP address.
- For clearnet endpoints, the Tor exit sees the destination hostname (TLS SNI). Prefer an RPC node you run yourself,
  reached as a v3 onion service.

## 5. Troubleshooting (CLI)

| Code | Cause | Fix |
|---|---|---|
| `PROXY_LOCAL_DNS` | `socks5://`, `socks4://` or `socks4a://` proxy URL | Use `socks5h://127.0.0.1:9050`. |
| `INVALID_CONFIG` | Malformed proxy URL, missing port, host not an IP literal (or `localhost`), or not loopback | Use `socks5h://IP:PORT`; add `--tor-allow-non-loopback-proxy` only for a proxy you control. |
| `TOR_PROXY_UNREACHABLE`, `PROXY_CONNECT` | Tor is not running, wrong port, slow circuit setup | Start Tor, run `ghostpay diagnostics tor --online --tor`, or raise `--tor-timeout-ms`. |
| `PROXY_AUTH` | The proxy rejected RFC 1929 username/password | Use Tor's `SocksPort ... IsolateSOCKSAuth`; other proxies may refuse method `0x02`. |
| `TOR_REQUIRED_FOR_ONION` | `.onion` endpoint without Tor | Add `--tor` or set `GHOSTPAY_TOR_PROXY`. |
| `ONION_URL`, `RPC_URL_REJECTED` | v2 address, bad checksum, uppercase, trailing dot, or `GHOSTPAY_TOR_ALLOW_ONION=0` | Use the exact 56-character lowercase v3 address. |
| `TOR_UNAVAILABLE` | Runtime without the Tor transport | Use the Node CLI build; it never falls back to clearnet. |
| `SOCKS_REPLY` | The proxy refused the connection. The message names the reply; transient replies are retried, permanent ones are not | Onion replies (descriptor, introduction, rendezvous, client authorization, invalid address) come from Tor's SOCKS extensions and need `ExtendedErrors` in C Tor, otherwise Tor reports a plain general failure. Check the address, client authorization and Tor's reachability. |
| `URL_REJECTED` | Redirect, malformed endpoint URL, or a local or private destination | Use a public `https://` endpoint or a v3 `.onion` address; run a local node as an onion service instead of `localhost`. |
