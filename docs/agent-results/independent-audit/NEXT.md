# Next Unowned Tasks (Ordered Priority Queue)

1. **Fix 1 [P1]**: `packages/external-pools-railgun` — async `withEntropyAsync` + `assertArtifactHashes` in `RailgunAdapter`.
2. **Fix 2 [P1/P2]**: `packages/btc-payjoin` — sighash validation in `verifyProposal`, remove settled timeouts from receiver queue, stream-bounded `sendOriginal`, strict `uri.ts` & fee bounds.
3. **Fix 3 [P1/P3]**: `packages/core-crypto` — `isScalarBytes`/`Uint8Array` guards in `checkAnnouncement`, `deriveStealthSecret`, `unsafeRevealSecret`, `metadata.ts`.
4. **Fix 4A [P1/P2]**: `packages/payer-sponsor` — `{ validated: true }` breaker acquire, `LossBudget.reserve` in lane, `decodeRouterPay` in `checkUserOp`, streaming body cap & timeouts in `http.ts`.
5. **Fix 4B [P1/P2]**: `packages/relayer-guard` (`breaker.ts` only) + `packages/pool-relayer` — `validated` option on `breaker.run`, `LossBudget.reserve` + `receipt_timeout` settlement, re-read `gasPrice`/`blockTimestamp` in lane, `probeTimeoutMs`, catch `verifier` errors.
6. **Fix 5 [P1/P3]**: `packages/net-transport` — `host: bare` in `tls.connect` for IP URLs, strict quorum distinct-host check, probe cancellation.
7. **Fix 6A [P1/P3]**: `packages/scan-source` — testnet guard + coverage-shrink check + lowercase head hash in `quorum.ts`, non-spread `setHash` in `validate.ts`.
8. **Fix 6B [P2]**: `packages/pir-two-server` — trailing-dot DNS normalization, `createHttpLink` URL checks, `http.ts` crash/abort fixes.
9. **Fix 7 [P2/P3]**: `apps/web` unowned (`useInvoiceDraft.ts`, `sanitize.ts`, `ghostpay-embed-v2.js`, `walletDisclosure.ts`, `qrClassify.ts`, `features/policy/{withdrawalState,guard}.ts`).
10. **Fix 8A–8E [P2/P3]**: Remaining unowned workspace fixes (`address-safety`, `invoice-schema/merchantProfile`, `chain-adapters`, `ux-vault`, `plugin-api`/`hops`/`external-pools*`/`sdk`/`tron-adapter`/`amount-blur`/`hygiene`, `apps/relayer`/`ops-monitor`/`i18n`/`cli`/`merchant-billing`/`btc-silent-payments`/`chain-evm-extra`).
