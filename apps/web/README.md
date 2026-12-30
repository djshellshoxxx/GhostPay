# @ghostpay/web

Static React 19 + Vite app. Client-side only: there is no server-side state. Invoice data lives in the URL fragment (`#gpi=v1.`), which the browser does not send to the host.

**Status: pre-audit, testnet only.** Wallet, RPC and relayer interactions are mocked in automated tests. Payment is disabled on every chain until a deployment manifest is loaded, and none ships (see `public/deployments/README.md`). Known deviations from the spec and open items: [`DEVIATIONS.md`](./DEVIATIONS.md).

## Views

Defined in `src/App.tsx` and `src/views/`:

| View | Purpose |
|---|---|
| Home | Entry point: "What do you want to do?" |
| Seller keys (`SellerKeys.tsx`) | Create or load the stealth meta-address keys |
| Create invoice (`CreateInvoice.tsx`) | Build a signed invoice link |
| Pay (`Pay.tsx`) | Review an invoice and pay it through the router |
| Scan (`Scan.tsx`) | Find payments with the viewing key |
| Sweep (`Sweep.tsx`) | Move a one-time address balance to a destination |
| Bitcoin (`src/features/btc/`) | Silent payments on testnet4, signet and regtest; mainnet disabled |
| Solana (`src/features/solana/`) | Solana view, mounted by `src/App.tsx` in the full build profile |
| TRON (`src/features/tron/`) | TRON view, mounted by `src/App.tsx` in the full build profile |
| Policy (`src/features/policy/`) | Experimental; added only when `VITE_GHOSTPAY_EXPERIMENTAL_POLICY=1` |
| RAILGUN (`src/features/railgun/`) | Experimental, testnet only, default off; `VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN=1` in the full profile, refused by lean |
| Public registry (`src/features/registry/`) | ERC-6538 registry flow (testnet) |
| Settings (`Settings.tsx`) | RPC URL per chain, relayer URL (https only), payment delay range, idle lock (locks local tags; wipes seller keys only when they can be loaded again, never keys with no backup; hex keys imported without their signing key are wiped, and the signing key generated for them is lost with a notice), theme, pinned seller signing keys |
| About (`About.tsx`) | Project status and limits |

## Workspace dependencies

Imported from the other packages (non-test files only):

- `@ghostpay/chain-adapters`, `@ghostpay/core-crypto`, `@ghostpay/invoice-schema`: EVM invoices, keys, signing and router transactions.
- `@ghostpay/btc-silent-payments`: the Bitcoin view (`src/features/btc/BtcView.tsx`, `src/features/btc/*.ts`).
- `@ghostpay/secret-box`: `src/lib/session.ts`.
- `@ghostpay/tx-review`: `src/lib/sweep.ts`, `src/lib/txGuard.ts`.
- `@ghostpay/address-safety`: `src/lib/sweep.ts`, `src/lib/displayText.ts`.

Workspace packages resolve through their built `dist/`, so run `npm run build:libs` from the repository root before building or testing this app.

## Scripts (`package.json`)

```bash
npm run dev -w @ghostpay/web         # vite
npm run build -w @ghostpay/web       # tsc --noEmit && vite build; postbuild runs scripts/scan-bundle.mjs
npm run preview -w @ghostpay/web
npm run typecheck -w @ghostpay/web
npm run lint -w @ghostpay/web
npm test -w @ghostpay/web            # vitest run --coverage && vitest run --config vitest.nocov.config.ts
npm run test:e2e -w @ghostpay/web    # Playwright (e2e/), needs Chromium
```

The Bitcoin regtest end-to-end test (`src/features/btc/regtest.e2e.test.ts`) needs a local regtest node and is not part of the default run.

## Embed script

`public/ghostpay-embed-v1.js` is the popup embed SDK (frozen); `public/ghostpay-embed-v2.js` adds the optional iframe mode. Their
behaviour is covered by `src/embed.test.ts` and `src/embedV2.test.ts`. No SRI value is published yet (audit S3-10 and S3-11 are open:
`scripts/embed-sri.mjs` and `scripts/csp.mjs` are not wired into the build, see [DEVIATIONS.md](DEVIATIONS.md) items 6 and 20).
Merchants who pin the SDK compute the SHA-384 of the exact file they embed; a changed file then fails closed.

## Hosting

GitHub Pages static beta (lean profile, demonstration build unless a signed testnet manifest is bundled, CSP and header limits, verification): [`docs/pages/README.md`](../../docs/pages/README.md), built by `scripts/pages/build-pages.sh` and published only by a manual run of `.github/workflows/pages.yml` on `main`. This is not a hardened production host; see ADR-0015 and the proposed ADR-0029.

## User-facing guides

Read the [user guides](../../docs/user/README.md) before using the app. They describe what each view does and what it reveals.
