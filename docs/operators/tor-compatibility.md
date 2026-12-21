# End-to-End Tor Compatibility Guide

> Pre-audit software, testnet only. Routing GhostPay traffic over Tor hides your IP address from the endpoints you contact and prevents local clearnet DNS leaks, **not** on-chain linkability, timing correlation, or compromised endpoints. GhostPay is **not anonymous**.

This guide covers every GhostPay network surface, how to configure Tor SOCKS5h routing (CLI, relayer egress, relayer hidden service, and browser / `.onion` mirror hosting), and how to verify fail-closed behavior before exposing any service.

---

## 1. Network Surface Inventory

Every outbound and inbound network surface in GhostPay is mapped below:

| Component | Surface | Direction | Protocol | Tor Support | Failure Mode when Tor Enabled |
|---|---|---|---|---|---|
| `@ghostpay/net-transport` | `createTorTransportFactory` (`rpcTransport`, `fetch`, `selfTest`), `httpConnect` proxy tunnel | Outbound | SOCKS5h (`ATYP 0x03`, TCP CONNECT only) + HTTPS or v3 `.onion` HTTP/HTTPS | Native (`socks5h://` / `socks://`; RFC 1929 `IsolateSOCKSAuth`; `httpConnect` rejects local DNS lookups) | Fail-closed (`PROXY_LOCAL_DNS`, `PROXY_CONNECT`, `PROXY_AUTH`, `SOCKS_REPLY`, `PROFILE_SELFTEST`); zero clearnet fallback, 3xx redirects refused |
| `@ghostpay/cli` | `scan`, `reconcile`, `balance`, `sweep`, `status`, `pay`, `chain` (`--online`), `diagnostics tor` | Outbound | JSON-RPC over HTTPS or v3 `.onion` | `--tor`, `--tor-proxy`, `--tor-strict`, `--tor-isolate`, `--tor-timeout-ms`, `--tor-allow-non-loopback-proxy`, or `GHOSTPAY_TOR_*`; circuit-rotating resilient retries for read-only calls | Fail-closed; `.onion` RPCs require `--tor`; offline commands (`diagnostics`, `doctor`, `keygen`, etc.) never read `GHOSTPAY_TOR_*` or open sockets |
| `@ghostpay/relayer` (outbound) | Primary RPC (`publicClient`), secondary RPC (`sourceClients`), tx submission (`walletClient` / `submit.privateEndpoint`), signed alert webhooks, `ops` (`health` TCP/Tor/`--unix`, `reconcile-report`) | Outbound | JSON-RPC & HTTP POST over SOCKS5h (or local Unix socket for `ops health --unix`) | `upstream.transport.type = "socks5h"` or `GHOSTPAY_TOR_*`; v3 `.onion` RPC, submit, and webhook endpoints supported | Fail-closed startup `selfTest()`; zero `dns.lookup` in alert webhooks; `eth_sendRawTransaction` executes strictly once (never retried on Tor drop) |
| `@ghostpay/relayer` (inbound) | HTTP API (`/healthz`, `/v1/info`, `/v1/quote`, `/v1/sweep`) | Inbound | HTTP/1.1 over Unix socket (`listen.unix`) or loopback TCP (`listen.host`/`port`) | `listen.unix` (mode `0600`), `allowOnionOrigins: true`, `rateLimit.bucketBy: "owner+global"`, Tor-aware `headersTimeout` (20s) / `requestTimeout` (30s) | Refuses non-socket/symlink `listen.unix`; rejects v2/invalid `.onion` origins; global quote budget and per-owner sweep limits remain active |
| `@ghostpay/light-indexer` | Upstream RPC sync (`createTorChainReader`) & inbound HTTP API (`/v1/status`, `/v1/logs`) | Outbound & Inbound | JSON-RPC over SOCKS5h (egress); HTTP/1.1 over `GHOSTPAY_INDEXER_UNIX` (mode `0600`) or loopback TCP (inbound) | `GHOSTPAY_TOR_*` egress with circuit-rotating read retries & v3 `.onion` RPC support; `GHOSTPAY_INDEXER_UNIX`, v3 `.onion` `GHOSTPAY_INDEXER_CORS_ORIGINS`, Tor-aware timeouts (20s/30s) | Fail-closed startup `selfTest()`; rejects `.onion` RPC without Tor enabled; refuses non-socket/symlink `GHOSTPAY_INDEXER_UNIX`; rejects v2/malformed `.onion` CORS origins |
| `@ghostpay/web` (SPA) | Settings RPCs, secondary RPC, scan indexer, relayer client | Outbound (browser-managed) | `fetch` HTTPS / v3 `.onion` HTTP (only when page origin itself is `.onion`) | Tor Browser routes browser `fetch` over Tor; Tor-aware timeouts (30s) & read-only retries (3); `POST /v1/sweep` strictly single-attempt | Clearnet origins reject `http://*.onion`; browser cannot open raw SOCKS sockets or verify Tor Browser; `connect-src` controlled by host headers |
| External Wallets | Connected browser extensions / mobile wallets (`window.ethereum`, WalletConnect) | Outbound (outside GhostPay) | Wallet-controlled RPC | **Outside GhostPay's control** — configure the wallet's own network/Tor settings | Disclosed in the in-app **Review wallet disclosure** prompt before signing |
| Telemetry / Update Checks / P2P | None | None | N/A | GhostPay ships zero analytics, zero telemetry, zero auto-update calls, and zero P2P sockets | Enforced statically by `apps/web/scripts/scan-bundle.mjs` and offline CLI tests |

---

## 2. Configuration Reference

### 2.1 Environment Variables (`GHOSTPAY_TOR_*`)

Shared across `@ghostpay/net-transport`, `@ghostpay/cli` (online commands only), and `@ghostpay/relayer` (when `upstream.transport` is omitted in config JSON):

| Variable | Default | Valid Values | Notes |
|---|---|---|---|
| `GHOSTPAY_TOR_ENABLED` | `0` (`1` if `GHOSTPAY_TOR_PROXY` is set) | `0`, `1`, `true`, `false` | Enables Tor SOCKS5h routing. |
| `GHOSTPAY_TOR_PROXY` | `socks5h://127.0.0.1:9050` | `socks5h://<ip>:<port>` or `socks://<ip>:<port>` | **`socks5://`, `socks4://`, `socks4a://` are rejected (`PROXY_LOCAL_DNS`)** because they resolve DNS locally. Host must be an IP literal. |
| `GHOSTPAY_TOR_STRICT` | `1` when enabled (`0` when disabled) | `0`, `1`, `true`, `false` | Fail-closed mode. Setting `strict=1` with `enabled=0` is rejected. |
| `GHOSTPAY_TOR_ISOLATE` | `per-purpose` | `per-purpose`, `per-request`, `none` | RFC 1929 stream-isolation credential policy (`gp1-<purpose>-<random>`). |
| `GHOSTPAY_TOR_CONNECT_TIMEOUT_MS` | `30000` | Integer `100..120000` | SOCKS5h TCP connect + handshake deadline (ms). |
| `GHOSTPAY_TOR_REQUEST_TIMEOUT_MS` | `45000` | Integer `100..300000` | Overall per-request deadline over Tor (ms). |
| `GHOSTPAY_TOR_RETRIES` | `3` | Integer `0..5` | Retries for **strictly idempotent read-only requests only** (rotates circuit on retry). |
| `GHOSTPAY_TOR_BASE_DELAY_MS` | `500` | Integer `1..10000` | Initial exponential backoff delay with jitter (ms). |
| `GHOSTPAY_TOR_ALLOW_ONION` | `1` | `0`, `1`, `true`, `false` | Permits canonical Tor v3 `.onion` (`56` base32 chars + valid SHA3-256 checksum). |
| `GHOSTPAY_TOR_ALLOW_NON_LOOPBACK_PROXY` | `0` | `0`, `1`, `true`, `false` | Must be explicitly `1` to point at a non-loopback proxy IP (e.g., sidecar container IP). |

### 2.2 CLI Usage (`@ghostpay/cli`)

Start a local Tor client daemon using [`deploy/tor/torrc.client.example`](../../deploy/tor/torrc.client.example):

```bash
tor --verify-config -f deploy/tor/torrc.client.example
tor -f deploy/tor/torrc.client.example
```

Verify Tor connectivity and optional chain-ID match before scanning:

```bash
# Handshake + RFC 1929 stream-isolation probe only (contacts no external host)
ghostpay diagnostics tor --online --tor

# Handshake + eth_chainId probe through Tor against an HTTPS or v3 .onion RPC
ghostpay diagnostics tor --online --tor --rpc https://rpc.example.test --chain-id 84532
ghostpay diagnostics tor --online --tor --rpc http://<56-char-v3-address>.onion:8545 --chain-id 84532
```

Run online CLI commands over Tor:

```bash
ghostpay scan --online --tor --rpc https://rpc.example.test ...
# Or via environment variables:
GHOSTPAY_TOR_PROXY=socks5h://127.0.0.1:9050 ghostpay scan --online --rpc http://<v3>.onion:8545 ...
```

CLI Tor flags available on all `--online` commands:
- `--tor` — enable Tor SOCKS5h routing (defaults to `socks5h://127.0.0.1:9050`).
- `--tor-proxy <url>` — explicit `socks5h://` endpoint (implicitly enables `--tor`).
- `--tor-strict` / `--no-tor-strict` — fail-closed enforcement (default `true` when `--tor` is set).
- `--tor-isolate <per-purpose|per-request|none>` — stream-isolation mode.
- `--tor-timeout-ms <ms>` — request timeout over Tor.
- `--tor-allow-non-loopback-proxy` — opt in to a non-loopback SOCKS5h proxy IP.

Primary and secondary (`--second-rpc`) providers automatically use isolated circuits (`scan-bulk` vs `read-address`). Read-only JSON-RPC calls retry transient Tor circuit drops across freshly rotated RFC 1929 circuits using `GHOSTPAY_TOR_RETRIES` / `GHOSTPAY_TOR_BASE_DELAY_MS`, while non-idempotent broadcast calls never auto-retry.

---

## 3. Relayer Over Tor (Outbound Egress + Inbound Onion Service)

### 3.1 Outbound Tor Egress (`upstream.transport` + Private Submit + Alerts)

Run a dedicated egress Tor daemon using [`deploy/tor/torrc.relayer-egress.example`](../../deploy/tor/torrc.relayer-egress.example) (`SocksPort 127.0.0.1:9050 IsolateSOCKSAuth IsolateDestAddr IsolateDestPort`, `SafeSocks 1`).

Configure `relayer.config.json`:

```json
{
  "allowedOrigins": ["http://<web-mirror-56-base32>.onion"],
  "allowOnionOrigins": true,
  "listen": {
    "unix": "/run/ghostpay/relayer.sock"
  },
  "rateLimit": {
    "bucketBy": "owner+global",
    "ownerPerMinute": 6,
    "ownerBurst": 3,
    "quoteGlobalPerMinute": 600,
    "quoteGlobalBurst": 100
  },
  "upstream": {
    "transport": {
      "type": "socks5h",
      "url": "socks5h://127.0.0.1:9050",
      "isolate": "per-purpose",
      "connectTimeoutMs": 30000,
      "requestTimeoutMs": 45000,
      "retries": 3,
      "baseDelayMs": 500,
      "allowOnion": true
    }
  },
  "alertWebhookUrlEnv": "ALERT_WEBHOOK_URL",
  "state": { "file": "/var/lib/ghostpay/relayer-state.json" },
  "chains": [
    {
      "chainId": 84532,
      "rpcUrl": "https://rpc.example.test",
      "secondaryRpcUrl": "http://<secondary-node-56-base32>.onion:8545",
      "submit": {
        "privateEndpoint": "http://<private-submit-56-base32>.onion:8545",
        "fallbackPublic": false
      },
      "sweepRelayer": "0x...",
      "feeTo": "0x...",
      "tokens": [{ "address": "0x...", "usdStable": true }],
      "nativeUsdPrice": "2500",
      "gasUnits": { "sweep": "120000", "sweepWithPermit": "180000" },
      "maxGasLimit": "250000",
      "maxGasPriceWei": "50000000000",
      "dailyBudgetWei": "1000000000000000000",
      "minBalanceWei": "10000000000000000"
    }
  ]
}
```

Key relayer Tor behaviors:
- **Fail-closed startup:** `buildRelayer()` runs `tor.selfTest()` before accepting any HTTP traffic. If the Tor SOCKS5h daemon is unreachable or rejects RFC 1929 authentication, startup aborts cleanly.
- **Broadcast idempotency:** Read-only JSON-RPC calls (`eth_call`, `eth_getBalance`, `eth_gasPrice`, `eth_getTransactionReceipt`, etc.) retry with exponential backoff and fresh Tor circuit rotation (`rotateCircuit`). Broadcast calls (`eth_sendRawTransaction`) execute **strictly once**: a Tor circuit drop after signing surfaces `SendOutcomeUnknown` and enters the restart-safe reconciliation journal rather than re-broadcasting.
- **Private submission (`submit.privateEndpoint`):** Routes `eth_sendRawTransaction` on its own `submit` Tor circuit. `fallbackPublic` defaults to `false`; even if set `true`, fallback runs ONLY on an explicit pre-mempool JSON-RPC refusal (`SendRefused`), never on `SendOutcomeUnknown`.
- **Alert webhooks over Tor:** Signed HMAC (`x-gp-signature`) alert webhooks accept `https://` or canonical v3 `http://<v3>.onion` URLs (when Tor egress is active), skip local `dns.lookup`, use up to 30s timeout, and fail closed if no Tor `fetchImpl` is supplied for `.onion`.
- **Relayer `ops` CLI:**
  ```bash
  node apps/relayer/dist/ops.js check-config
  node apps/relayer/dist/ops.js health --url http://<relayer-v3>.onion --tor-proxy socks5h://127.0.0.1:9050
  node apps/relayer/dist/ops.js health --unix /run/ghostpay/relayer.sock
  # Or via environment variable (e.g., container healthcheck when bound to listen.unix):
  RELAYER_HEALTH_UNIX=/run/ghostpay/relayer.sock node apps/relayer/dist/ops.js health
  node apps/relayer/dist/ops.js reconcile-report --state /var/lib/ghostpay/relayer-state.json
  ```

### 3.2 Inbound Hidden Service Setup & Reverse-Proxy / ControlPort Notes

Use [`deploy/tor/torrc.relayer-onion.example`](../../deploy/tor/torrc.relayer-onion.example) to expose the relayer as a v3 onion service:

- **Unix socket binding (`listen.unix`):** Preferred when Tor and the relayer share a dedicated service UID or container pod user. The relayer verifies with `lstat` that any existing path is a socket (refusing regular files and symlinks), binds the socket with mode `0600` (owner-only), and removes it on graceful shutdown. Pair with `HiddenServicePort 80 unix:/run/ghostpay/relayer.sock`.
- **Loopback TCP alternative:** When running Tor (`debian-tor`) and the relayer under separate Linux users or separate containers, bind the relayer to `127.0.0.1:8787`, forward `HiddenServicePort 80 127.0.0.1:8787`, and explicitly set `"rateLimit": { "bucketBy": "owner+global" }` plus `"allowOnionOrigins": true`.
- **Rate limiting over Tor (`bucketBy: "owner+global"`):** Behind Tor, all clients arrive from the same loopback/Unix peer. Setting `bucketBy: "owner+global"` (automatic for `listen.unix`) disables IP bucketing so distinct users are not collapsed into one IP bucket, while keeping per-owner sweep limits, per-owner loss/abuse budgets, and the global `/v1/quote` DoS cap intact.
- **Tor Onion Service DoS / PoW defense:** `deploy/tor/torrc.relayer-onion.example` enables `HiddenServicePoWDefensesEnabled 1`, `HiddenServiceMaxStreams 64`, and `HiddenServiceMaxStreamsCloseCircuit 1` (verified with `tor --verify-config` on Tor `0.4.9.11`).
- **Reverse proxy (nginx/Caddy) in front of the web bundle:** If serving the static web bundle from an `.onion` mirror so Tor Browser users can connect to a v3 `.onion` RPC, indexer, or relayer, use [`deploy/nginx/security-headers-onion.conf`](../../deploy/nginx/security-headers-onion.conf) **only on the `.onion` virtual host** (`connect-src 'self' https: wss: http://*.onion`). Never apply `security-headers-onion.conf` to a clearnet HTTPS host — keep `deploy/nginx/security-headers.conf` on clearnet origins.
- **Tor ControlPort:** Keep `ControlPort 0` in all GhostPay `torrc` templates. GhostPay achieves circuit isolation and rotation purely via RFC 1929 `IsolateSOCKSAuth` credentials without ever requiring ControlPort access or `SIGNAL NEWNYM` privileges. If external supervision needs ControlPort, bind it strictly to a mode-`0600` Unix socket with `CookieAuthentication 1` and never expose it to the GhostPay process.

### 3.3 Light Indexer Over Tor (`@ghostpay/light-indexer`)

The optional testnet announcement indexer (`/v1/status`, `/v1/logs`) supports both outbound Tor SOCKS5h RPC syncing and inbound v3 onion service exposure:

- **Outbound RPC over Tor:** Set `GHOSTPAY_TOR_PROXY=socks5h://127.0.0.1:9050` (and optionally other `GHOSTPAY_TOR_*` variables). Startup runs a fail-closed `selfTest()` before serving traffic, routes all upstream JSON-RPC reads through SOCKS5h (`ATYP 0x03`, zero local DNS) with circuit-rotating retries, and accepts canonical v3 `http://<v3>.onion` `GHOSTPAY_INDEXER_RPC_URL` values only when Tor and `GHOSTPAY_TOR_ALLOW_ONION` are enabled.
- **Inbound onion service:** Set `GHOSTPAY_INDEXER_UNIX=/run/ghostpay/indexer.sock` (mutually exclusive with explicit `GHOSTPAY_INDEXER_HOST` / `GHOSTPAY_INDEXER_PORT`; socket created mode `0600`, refusing stale regular files or symlinks) and pair with [`deploy/tor/torrc.indexer-onion.example`](../../deploy/tor/torrc.indexer-onion.example). Set `GHOSTPAY_INDEXER_CORS_ORIGINS=http://<web-mirror-56-base32>.onion` to allow an `.onion` web mirror to query `/v1/logs` (v2 and malformed `.onion` origins are rejected at startup). Inbound onion mode automatically applies Tor-aware HTTP timeouts (20s headers / 30s request).

---

## 4. Browser / Tor Browser Behavior

A browser page cannot open raw SOCKS sockets or cryptographically verify that it is running inside Tor Browser. When using the GhostPay web app over Tor:

1. Open GhostPay in **Tor Browser** (either a clearnet HTTPS mirror or a self-hosted `.onion` mirror).
2. On an `.onion` page origin (`window.location.hostname` ending in `.onion`), GhostPay automatically:
   - Accepts canonical v3 `http://<56-base32>.onion` URLs for RPC, secondary RPC, scan indexer, and relayer endpoints (while continuing to reject v2 `.onion`, invalid checksums, trailing-dot `.onion.`, and clearnet `http://`).
   - Uses Tor-resilient client defaults: 30s RPC timeout, 3 read-only retries with 500ms base backoff, and 30s relayer timeout (keeping `POST /v1/sweep` strictly single-attempt).
3. On a clearnet HTTPS origin, plain `http://*.onion` URLs remain rejected by both GhostPay URL validation and the strict clearnet CSP (`connect-src 'self' https: wss:`).
4. **Wallet isolation reminder:** Browser wallet extensions and mobile wallets talk to their own RPC providers outside GhostPay's page fetches. Configure your wallet's own RPC/Tor settings independently.

---

## 5. Security & Privacy Model (Truthful Limits)

**What Tor compatibility enforces:**
- Remote DNS only (`ATYP 0x03`, TCP `CONNECT` `0x01` only — never local DNS, never UDP `ASSOCIATE`, never `BIND`).
- Fail-closed startup and runtime: no silent clearnet fallback on proxy down, auth mismatch, SOCKS refusal, or failed `selfTest`.
- Strict HTTP redirect refusal (`3xx` never followed to clearnet or another origin).
- Ambient/smuggling header stripping (`Cookie`, `Referer`, `Host`, `Proxy-Authorization`, CRLF values rejected).
- Fixed, secret-free error messages and `selfTest` details (hostnames, `.onion` addresses, API keys, paths, and SOCKS credentials are never echoed).
- Strict TLS (`TLSv1.2+`, SNI verification) for HTTPS targets tunneled through Tor; Tor v3 rendezvous authentication for `http://<v3>.onion` targets.

**What Tor compatibility does NOT guarantee:**
- It does **not** make on-chain payments anonymous, untraceable, or unlinkable. Amounts, timing, router usage, announcements, and sweep graphs remain public on-chain.
- Your chosen RPC provider and relayer still see the contents of every JSON-RPC query and signed sweep order you send them (without your IP address).
- Exit nodes see unencrypted metadata for clearnet endpoints (SNI hostname for HTTPS); prefer self-hosted v3 `.onion` RPCs or trusted nodes over Tor when minimizing exit-node visibility.
- Connected external wallets control their own network connections.

---

## 6. Troubleshooting

| Symptom / Error Code | Cause | Resolution |
|---|---|---|
| `PROXY_LOCAL_DNS` | Configured `socks5://`, `socks4://`, or `socks4a://` | Change scheme to `socks5h://` (e.g., `socks5h://127.0.0.1:9050`). |
| `PROXY_CONNECT` / `TOR_PROXY_UNREACHABLE` | Local Tor daemon is not running, wrong port, or slow circuit setup | Verify `tor` is running (`ss -tlnp \| grep 9050`), run `ghostpay diagnostics tor --online --tor`, or raise `GHOSTPAY_TOR_CONNECT_TIMEOUT_MS`. |
| `PROXY_AUTH` | Tor `SocksPort` rejected RFC 1929 username/password auth | Ensure `SocksPort 127.0.0.1:9050 IsolateSOCKSAuth` is set in `torrc` (standard in Tor; do not use a non-Tor proxy that rejects method `0x02`). |
| `ONION_URL` / `TOR_REQUIRED_FOR_ONION` | `.onion` endpoint used without Tor enabled, or v2 / bad checksum / trailing dot | Enable `--tor` / `upstream.transport.type = "socks5h"` and verify the 56-character lowercase v3 `.onion` address. |
| `PROFILE_SELFTEST` | Startup `selfTest()` failed, blocking subsequent requests | Fix the Tor proxy or RPC probe failure and restart (or re-run `selfTest()`). |
| `listen.unix target exists and is not a socket` | Stale regular file or symlink exists at `listen.unix` path | Remove the conflicting file manually or pick an empty path inside a mode-`0700` runtime directory (`/run/ghostpay/relayer.sock`). |
| `listen.unix` permission denied by Tor | Tor runs as `debian-tor` while relayer creates socket mode `0600` as another user | Run Tor and relayer under the same dedicated service UID/container user, OR switch to `HiddenServicePort 80 127.0.0.1:8787` with `bucketBy: "owner+global"`. |
| Browser blocks `http://<v3>.onion` RPC | Page is served from a clearnet HTTPS origin or uses clearnet nginx CSP | Open GhostPay from an `.onion` mirror using `deploy/nginx/security-headers-onion.conf`. |
