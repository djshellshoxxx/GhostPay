# `@ghostpay/ux-connect` Deviations & Verification Boundaries

This record documents intentional deviations from the draft package layout in `docs/remote/usability/specs/{smart-wallet-compat,hw-signer,wallet-connect}.md` and explicit verification limits.

1. **Consolidated single package (`@ghostpay/ux-connect`) vs three draft package names.**
   - The original draft specs named three separate packages (`@ghostpay/wallet-compat`, `@ghostpay/signer-abstraction`, `@ghostpay/wallet-connect-adapter`). GhostPay consolidated their pure logic into `@ghostpay/ux-connect` to share strict validators (`hex.ts`) and keep zero runtime dependencies.
2. **Zero external runtime dependencies (`viem` / WalletConnect SDK / Ledger DMK not imported).**
   - Per `docs/research/reuse/hw-signer.md` and `docs/research/reuse/wallet-adapter.md`, third-party hardware/relay SDKs carry licensing, deprecation, or network-surface risks. `createInMemorySigner` and `createWcProvider` therefore use dependency-injected signing and relay transport interfaces rather than bundling vendor SDKs.
   - `apps/web` wiring remains deferred (`docs/remote/usability/wiring/ux-connect.md`) so this package stays dormant and non-overlapping with active web-app workstreams (`C01`–`C13`, `#906`).
3. **EIP-7702 zero-address delegation classified as `invalid` (fail-closed).**
   - Live `eth_getCode` clears delegation when targeting `0x0000...0000` and returns `0x`. Receiving `0xef0100` + 20 zero bytes indicates a malformed/synthetic RPC response and falls back to the safe `approve` path with `invalid-code` rather than `delegated-eoa`.
4. **Hardware clear-signing and EIP-55 checksum scope.**
   - `describeTx` and `describeTypedData` strip control, newline, BiDi, private-use, and Unicode tag characters to mitigate display-line spoofing and print full lowercase 20-byte addresses (no truncation). Cryptographic `ecrecover` and EIP-55 checksum formatting remain host responsibilities (supported via the optional `recoverAddress` hook in `createGuardedSigner`).
5. **Unverified external environments (explicitly not claimed as verified).**
   - Physical hardware wallets (Ledger, Trezor, Keystone) and device status-word strings (`0x6985`, `0x5515`, `0x6a80`, `0x6e00`, `0x6d00`, `0x6511`) were not exercised on physical hardware.
   - Live Safe / ERC-4337 / EIP-7702 wallets, live WalletConnect v2 relays, live mobile wallets, and Tor Browser were not exercised.
   - Internal AI-assisted security and correctness reviews do not substitute for an independent professional third-party security audit.
