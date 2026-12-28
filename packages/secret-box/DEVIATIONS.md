# Deviations and open points (@ghostpay/secret-box)

1. **Different behaviour from `core-crypto` `SecretScalar`:** string/inspect paths return a redacted marker instead of throwing (S3-08 noted throwing hooks can crash a logging process); `JSON.stringify` still throws. Adopting this in `core-crypto` is an API change that needs an ADR.
2. **No `Symbol.dispose`** (`using` declarations): `tsconfig.base.json` targets ES2022 libs without `esnext.disposable`; `dispose()` and `withScope` cover the same need.
3. **No GC-driven wiping** (`FinalizationRegistry`): timing is engine-defined (MDN), so it would give false assurance.
4. `equals` avoids early exit but JavaScript gives no constant-time guarantee.
5. `random()` fills raw bytes; it is not a scalar generator (use `core-crypto` `randomScalar` for secp256k1 scalars).
6. Behaviour in browsers (structured clone into a real Worker / IndexedDB) is asserted only in Node 22 (`structuredClone`, `MessageChannel`); no Playwright run.
7. `wipe()` skips detached views, tries each remaining view and reports the first fill failure after cleanup. A detached view cannot clear bytes transferred to another owner. An out-of-bounds view still reports failure, even when its attached buffer has shrunk to zero. On engines without `ArrayBuffer.prototype.detached`, a zero-length view at offset zero distinguishes these cases.
8. `use()` and `withScope()` handle late rejections from genuine promises across realms through the captured `Promise.prototype.then`. They cannot cancel work already running. They never call a returned thenable's own method, so the caller remains responsible for work hidden behind a wrapper.
9. `random()` throws `SecretBoxError` with code `INVALID_INPUT` when the selected source lacks `getRandomValues`. No alternative generator is used.
