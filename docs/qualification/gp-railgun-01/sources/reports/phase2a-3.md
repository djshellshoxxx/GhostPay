TASK | GP-RAILGUN-01 Worker 5: (A) RAILGUN UI view-models, (B) dormant React UI, (C) real-SDK browser compatibility and performance measurement.

SCOPE (only owned paths were touched; nothing was committed or pushed and no branch was changed)
- /home/user/wt/w5-ui/packages/settlement-railgun/src/ui-model*.ts (new)
- /home/user/wt/w5-ui/apps/web/src/features/future/railgun-settlement/** (new)
- /home/user/wt/w1-sdk/tools/railgun-qualification/browser/** (new). No other file in w1-sdk was touched. Exact-pinned devDependencies live only in browser/package.json and its own lockfile: esbuild 0.28.2 (MIT) and level-js 6.1.0 (MIT).
- No package-lock.json outside browser/ was edited. apps/web/package.json was not changed. packages/* got no new runtime dependencies.
- Someone else ran `npm ci` at the w1-sdk root around 07:37. It put playwright 1.64.1 there, whose browser build is missing. I pinned the harness to the pre-installed /opt/node-tools Playwright 1.63.0, which uses Chromium 158.0.8127.88. I did not change that root install.

RESULT
- A: done. Pure TypeScript, no DOM, uses only settlement-provider types. All tests pass and coverage meets the thresholds.
- B: done. The UI is dormant and not imported anywhere (a static-scan test proves it), with axe checks and keyboard tests.
- C: done. The real pinned SDK (wallet 11.3.5, engine 9.9.1, snarkjs 0.7.6) was bundled with esbuild using level-js storage. In headless Chromium the full flow ran on anvil 31337 against the unmodified upstream contracts: shield, then a 01x02 transfer proof, then submit. The transfer was confirmed on-chain (receipt status 1, balances exact).
- The GhostPay production CSP blocks the SDK. The `--noexpose_wasm` flag named in the brief does nothing in Chromium 158; `--jitless` was used instead to disable WebAssembly.

EVIDENCE
Part A, in packages/settlement-railgun:
- `npx vitest run src/ui-model --coverage --coverage.include='src/ui-model*.ts'`: 2 files, 34/34 passed.
  - Coverage: statements 100, branches 92.41, functions 100, lines 100 (threshold 95/90/95/95).
  - Tests use fast-check properties: exact amount round-trip (500 runs), fee formatting with no float or exponent output (400 runs), eligibilityView always agrees with authorizes() (1000 runs), progress always an integer 0..100 (500 runs).
- `npm test` for the package: 34/34 passed.
- `npx tsc -p tsconfig.json --noEmit`: exit 0.
- `npx eslint --config ../../eslint.config.js src/ui-model*.ts`: exit 0.

Part B, in apps/web:
- `npx vitest run src/features/future/railgun-settlement --coverage=false`: 2 files, 16/16 passed. Folder coverage: 100 / 98.46 / 100 / 100.
- `npm run typecheck -w @ghostpay/web`: exit 0.
- `npx eslint --config ../../eslint.config.js src/features/future/railgun-settlement`: exit 0.
- Full `npx vitest run --coverage` in apps/web: 378 files passed, 2 skipped; 4996 tests passed, 49 skipped. Global coverage 94.05 / 90.72 / 95.86 / 97.71.
- privacyInvariants and system-invariants tests: 7 files, 85/85 passed.
- A scratch `tsc --strict --exactOptionalPropertyTypes` check confirmed all 9 view-model output types fit the local prop types.

Part C: `STEP_TIMEOUT_MS=90000 node src/measure.mjs` wrote browser/evidence/browser-perf.json; whole run 286,349 ms.
- Setup: headless Chromium 158.0.8127.88, Playwright 1.63.0, 4 vCPU Xeon @ 2.30 GHz, 16.9 GB RAM, anvil 1.8.5.
- During the baseline run: no outbound requests outside the local mirror (0 refused), 0 console errors, 0 POI-node requests.

Bundle sizes (raw / gzip-9 / brotli-11), 0 build warnings, build 796 ms:

| File | Raw | Gzip | Brotli |
|---|---|---|---|
| rg-sdk.js | 10,114,245 | 2,740,003 | 2,105,533 |
| rg-prove-worker.js | 313,475 | 69,419 | 58,109 |
| poseidon_hash_wasm_bg.wasm | 1,936,566 | 886,867 | 793,049 |
| curve25519_scalarmult_wasm_bg.wasm | 29,793 | 13,717 | 11,560 |
| SDK total (js + 2 wasm) | 12,080,604 | 3,640,587 | 2,910,142 |

Largest bundled inputs: wallet 11.08 MB, circomlibjs 2.70 MB, ethers 1.70 MB, engine 1.48 MB.

Circuit files for 01x02, served from the local mirror (no real network): 4,429,517 bytes (vkey 3,256 + zkey.br 3,534,304 + wasm.br 891,957). They take 9,132,186 bytes decompressed in IndexedDB.

Baseline step times:
- SDK load (dynamic import) 484 ms; engine start 2 ms; provider load 148 ms
- Wallet creation 133 / 59 ms
- Circuit file fetch (decompress, SHA-256 check, store) 420 ms
- Shield 176 ms; scan 144 / 114 ms; gas estimate about 220 ms; submit 57 ms

Baseline 01x02 transfer proof (generateTransferProof):

| Mode | Samples (ms) | Median | snarkjs fullProve median | Long tasks | Heartbeat max gap | Peak JS heap (CDP) | Peak Chromium RSS |
|---|---|---|---|---|---|---|---|
| Main thread (default snarkjs worker pool) | 1202 / 1127 / 1169 | 1169 | 1022 | 1 each, max 81 ms | 143 / 127 / 125 ms | 55.9 MB | 1.45 GB |
| Own Web Worker | 1465 / 1142 / 1236 | 1236 | 1012 | 2–3 each, max 128 ms | 79 / 100 / 137 ms | 39.3 MB | 1.03 GB |
| Main thread, snarkjs singleThread | 2776 / 2650 / 2844 | 2776 | – | – | 2527 / 2389 / 2609 ms | 59.2 MB | – |

- The single-thread heartbeat gaps mean the page is frozen for about 2.5 s per proof. The long-task API under-reported this, so use the heartbeat numbers.
- The submitted transfer used a single-thread proof and was accepted on-chain: gas 1,079,198, payee 250,000, payer change 747,500.
- The shield fee went to the treasury: 2,500 of 1,000,000, i.e. 25 bps.

Mobile viewport + CPU throttling, EMULATION ONLY (not a phone):

| Scenario | Main-thread proof | Worker proof | Single-thread proof | SDK load | Circuit fetch |
|---|---|---|---|---|---|
| 4x throttle | 2531 ms (heartbeat gap 501 ms) | 2395 ms (394 ms) | not run | 1454 ms | 1409 ms |
| 6x throttle | 3919 ms (887 ms) | 3093 ms (584 ms) | 18,805 ms (17,112 ms) | 2825 ms | 2409 ms |

The full flow was verified on-chain in both throttled runs.

CSP runs (the production GhostPay CSP, with the anvil origin added to connect-src):
- Exact production CSP: engine start fails with "WebAssembly.instantiateStreaming(): Compiling or instantiating WebAssembly module violates the following Content Security policy directive because 'unsafe-eval' is not an allowed source of script in the following Content Security Policy directive: "script-src 'self'"."
- With `'wasm-unsafe-eval'` added: init, wallet creation, shield and scan all work. Both proof modes hang with no error until the 90 s harness timeout. Chromium logs 4 violations: "Creating a worker from 'blob:…' violates … worker-src 'self'".
- With `'wasm-unsafe-eval'` and `worker-src 'self' blob:`: proofs succeed (main thread 1264 ms, worker 1461 ms).

WebAssembly-disabled runs:
- `--js-flags=--noexpose_wasm`: no effect. `typeof WebAssembly` is 'object' in the page and in a worker, and compiling a module works.
- `--js-flags=--jitless`: WebAssembly is undefined in the page and in workers. Engine start fails with "WebAssembly is not defined" (2 uncaught page errors), and the SDK has no JS fallback.
- settlement-provider runtime detection reports this correctly: webassembly false, assertRuntime returns RUNTIME_UNSUPPORTED with the plain-language explanation.

FINDINGS
1. HIGH: The production CSP (apps/web/index.html, public/_headers) cannot run the RAILGUN SDK. Running it needs `'wasm-unsafe-eval'` in script-src and `blob:` in worker-src (ffjavascript builds its thread pool from Blob URLs). Evidence: the CSP runs above.
2. HIGH: With WASM allowed but worker-src left at 'self', proving hangs forever without rejecting. Any integration needs its own watchdog that turns this into a failure. snarkjs 0.7.6 `groth16Verify(_vk_verifier, _publicSignals, _proof, logger)` takes no options, so the engine's own self-check also uses the multi-thread curve. Stock snarkjs therefore cannot meet `worker-src 'self'` (based on reading the source; not instrumented).
3. HIGH (policy): snarkjs 0.7.6 src/groth16_prove.js passes the full witness, private inputs included, to `curve.G1/G2.multiExpAffine` (lines 85–97). ffjavascript 0.2.63 threadman.js then posts the work to Web Workers (line 179) unless singleThread is set.
   - So default in-browser proving, even from the main thread, sends secret-derived data to workers. That conflicts with the GhostPay rule against posting secrets to workers beyond the documented scan hand-off.
   - My worker mode posts the circuit inputs to a same-origin worker.
   - singleThread avoids worker hand-off but freezes the UI about 2.5 s (17 s at 6x emulation).
   - Needs an ADR.
4. MEDIUM: settlement-provider `detectRuntime` gives a false positive under CSP: it reported webassembly true and assertRuntime ok while instantiation was blocked. Suggested fix: an async compile probe. That the probe would catch this is [UNVERIFIED]. settlement-provider is not my package; this needs its owner.
5. MEDIUM: The SDK's proof progress is driven by a timer, not by proving work. Engine 9.9.1 uses ProgressService 0→95 over 1500 ms; observed callbacks were [142,5] [400,33] [657,45] [912,58] [1168,70] [1409,99] [1509,100]. The view-model marks this stage as estimated and says "about".
6. MEDIUM: Download weight is 2.91 MB brotli of SDK plus about 4.4 MB of circuit files per circuit shape. GPL-3.0 code goes into the bundle: snarkjs 0.7.6, ffjavascript 0.2.63 and @railgun-community/circomlibjs 0.0.8, all per their package.json. This falls under licence decision D7.
7. LOW: CDP CPU throttling was applied to the page target only. Worker timings barely change with the rate, so workers likely ran unthrottled [UNVERIFIED], and the emulated mobile proof times are optimistic.
8. LOW: level-js 6.1.0 is deprecated upstream ("Superseded by browser-level"), but engine 9.9.1 needs its abstract-leveldown 7 API. The wallet's CommonJS build sets `exports.default = {}`, so a bundle must use `import * as W`.
9. FIXED in my own code: a property test found the proof progress bar could show 100% before the proof was done; it is now capped at 99 until done. I also replaced an unmeasured "over a minute" duration claim in the progress text with "about a second on a fast computer and longer on slower devices".

UNVERIFIED / NOT TESTED
- NOT TESTED: Firefox, WebKit/Safari, Tor Browser, physical mobile devices, headed Chromium.
- Tor facts are cited in ui-model-status.ts. Sources: support.torproject.org/security-settings (Safer turns JavaScript off on non-HTTPS sites; Safest turns it off by default on all sites; WebAssembly is not mentioned) and the tor-commits "BB 44242" change of 2025-10-15, which hands WebAssembly control to NoScript at Safer and Safest. Which shipped release uses which mechanism is [UNVERIFIED].
- Not measured: download time over a real network (only the local mirror), worker-mode singleThread, and Sepolia in a browser.

BLOCKERS: none.

OWNER DECISIONS NEEDED
1. CSP: add `'wasm-unsafe-eval'` and `worker-src blob:`, or accept that RAILGUN cannot run in the production build.
2. An ADR on sending witness or circuit inputs to Web Workers, versus single-thread proving with a frozen UI.
3. GPL prover code in the bundle (D7), plus lazy loading for the 2.9 MB bundle.
4. The settlement-provider owner fixes the detectRuntime WebAssembly false positive.
5. W3 or the coordinator adds `export * from './ui-model.js'` to packages/settlement-railgun/src/index.ts. I did not edit it because W3 owns it.
6. Keep level-js or move to browser-level, which needs engine compatibility.
7. i18n is not wired into the dormant UI; the strings are English from the view-models.

FILES CHANGED (all new)
/home/user/wt/w5-ui/packages/settlement-railgun/src/:
- ui-model.ts
- ui-model-status.ts
- ui-model-text.ts
- ui-model.test.ts
- ui-model-status.test.ts
- ui-model.testutil.ts

/home/user/wt/w5-ui/apps/web/src/features/future/railgun-settlement/:
- ProviderSelector.tsx
- FeeAuthorizationReview.tsx
- SettlementProgressPanel.tsx
- SettlementStatus.tsx
- StatusBadge.tsx
- RecoveryChecklist.tsx
- RuntimeSupportNotice.tsx
- types.ts
- railgun-settlement.css
- fixtures.testutil.ts
- railgunSettlement.test.tsx
- dormant.test.ts

/home/user/wt/w1-sdk/tools/railgun-qualification/browser/:
- .gitignore
- README.md
- package.json
- package-lock.json
- evidence/browser-perf.json
- src/build.mjs
- src/entry.mjs
- src/measure.mjs
- src/prove-worker.mjs
- src/runtime-probe.mjs
- src/shims.mjs
- src/empty-module.mjs
- src/index.html
- src/page.mjs

Generated and gitignored, not for commit: browser/dist/, browser/.cache/ (holds the circuit-file mirror and smoke runs), browser/node_modules/.