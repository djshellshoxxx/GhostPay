# `@ghostpay/ux-connect` Deviations & Verification Boundaries

This record documents intentional deviations from the draft package layout in `docs/remote/usability/specs/{smart-wallet-compat,hw-signer,wallet-connect}.md`, security trade-offs, and explicit verification limits.

1. **Consolidated single package (`@ghostpay/ux-connect`) vs three draft package names.**
   - The original draft specs named three separate packages (`@ghostpay/wallet-compat`, `@ghostpay/signer-abstraction`, `@ghostpay/wallet-connect-adapter`). GhostPay consolidated their pure logic into `@ghostpay/ux-connect` to share strict validators (`hex.ts`) and keep zero runtime dependencies.
2. **Zero external runtime dependencies (`viem` / WalletConnect SDK / Ledger DMK not imported).**
   - Per `docs/research/reuse/hw-signer.md` and `docs/research/reuse/wallet-adapter.md`, third-party hardware/relay SDKs carry licensing, deprecation, or network-surface risks. `createInMemorySigner` and `createWcProvider` therefore use dependency-injected signing and relay transport interfaces rather than bundling vendor SDKs.
   - `apps/web` wiring remains deferred (`docs/remote/usability/wiring/ux-connect.md`) so this package stays dormant and non-overlapping with active web-app workstreams (`C01`–`C13`, `#906`).
3. **WalletConnect `eth_requestAccounts` vs `WALLE-1` strict 5-method allowlist.**
   - `WALLE-1` limits forwarded WalletConnect methods strictly to `eth_chainId`, `eth_accounts`, `eth_sendTransaction`, `eth_signTypedData_v4`, and `wallet_switchEthereumChain`. When wiring `createWcProvider` into `apps/web/src/lib/wallet.ts`, `connectWallet` must read already-settled WalletConnect session accounts via `eth_accounts` rather than forwarding `eth_requestAccounts` over the relay.
4. **EIP-7702 zero-address delegation classified as `invalid` (fail-closed).**
   - Live `eth_getCode` clears delegation when targeting `0x0000...0000` and returns `0x`. Receiving `0xef0100` + 20 zero bytes indicates a malformed/synthetic RPC response and falls back to the safe `approve` path with `invalid-code` rather than `delegated-eoa`.
5. **Hardware clear-signing, EIP-712 `Permit` nesting, and EIP-55 checksum scope.**
   - `describeTx` and `describeTypedData` strip control, newline, Unicode line/paragraph separator (`U+2028`/`U+2029`), BiDi, unpaired-surrogate, private-use, and Unicode tag characters to mitigate display-line spoofing and print full lowercase 20-byte addresses (no truncation).
   - `describeTypedData` preserves legacy baseline compatibility where nested structures inside `primaryType: 'Permit'` emit `warnings: ['nested-structure']` with `blind: false`, while `createGuardedSigner` enforces mandatory `blindSigningAcked: true` whenever `display.blind || display.warnings.includes('nested-structure')`.
   - Cryptographic `ecrecover` and EIP-55 checksum formatting remain host responsibilities (supported via the optional `recoverAddress` hook in `createGuardedSigner`).
6. **Peer-origin pinning & JavaScript secret lifetime limits.**
   - `settleSession` retains backward-compatible `peerOrigin: null` when `peerUrl` is omitted or non-HTTPS; callers requiring strict peer-origin enforcement at response time should pass `requirePeerUrl: true` to `acceptResponse`.
   - JavaScript strings (`pairingUri`) are immutable on the V8/SpiderMonkey/JSC heap; `close()` clears references best-effort and `createInMemorySigner.destroy()` performs best-effort `Uint8Array.fill(0)` zeroization.
7. **Unverified external environments (explicitly not claimed as verified).**
   - Physical hardware wallets (Ledger, Trezor, Keystone) and device status-word strings (`0x6985`, `0x5515`, `0x6a80`, `0x6e00`, `0x6d00`, `0x6511`) were not exercised on physical hardware.
   - Live Safe / ERC-4337 / EIP-7702 wallets, live WalletConnect v2 relays, live mobile wallets, and Tor Browser were not exercised.
   - Internal AI-assisted security and correctness reviews do not substitute for an independent professional third-party security audit.
