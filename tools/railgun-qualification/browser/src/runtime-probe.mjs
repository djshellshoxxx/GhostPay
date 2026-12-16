// Runs as a classic script BEFORE the SDK bundle, with no SDK code and no WebAssembly use beyond the probe itself,
// so the result exists even when the SDK cannot load. Uses @ghostpay/settlement-provider's own runtime detection
// (packages/settlement-provider/src/runtime.ts, bundled from source) to check what GhostPay would report.
import { assertRuntime, detectRuntime, explainMissing } from '../../../../packages/settlement-provider/src/runtime.ts';

/** Features in-browser RAILGUN proving needs (WASM prover, worker threads, IndexedDB storage, WebCrypto, BigInt). */
const RAILGUN_PROVING = ['bigint', 'crypto-random', 'crypto-subtle', 'webassembly', 'web-worker', 'indexeddb'];

let assertResult;
const report = detectRuntime();
try {
  assertRuntime(RAILGUN_PROVING, report);
  assertResult = { ok: true };
} catch (err) {
  assertResult = { ok: false, code: err?.code ?? null, message: String(err?.message ?? err) };
}
globalThis.__runtimeProbe = {
  report,
  required: RAILGUN_PROVING,
  missingExplanations: explainMissing(RAILGUN_PROVING, report),
  assertRuntime: assertResult,
  typeofWebAssembly: typeof globalThis.WebAssembly,
  hardwareConcurrency: globalThis.navigator?.hardwareConcurrency ?? null,
  userAgent: globalThis.navigator?.userAgent ?? null,
  crossOriginIsolated: globalThis.crossOriginIsolated === true,
};
