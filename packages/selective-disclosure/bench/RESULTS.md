# P12 selective-disclosure benchmark results

Date: 2026-12-03. Base commit d5803c72 plus uncommitted working-tree changes by a concurrent worker (src/ was being edited; dist rebuilt immediately before the final run). Single run each. Synthetic data only.

## Commands

```bash
cd /home/user/p12
npm run build -w packages/core-crypto -w packages/invoice-schema -w packages/selective-disclosure
node packages/selective-disclosure/bench/bench.mjs            # Node; JSON then markdown table on stdout
node packages/selective-disclosure/bench/browser.mjs          # bundles with rolldown, runs in headless Chromium
```

Browser bundling: esbuild is not installed; vite 8.3.5 ships rolldown 1.2.14, which is used instead. Playwright's expected headless-shell build (chromium_headless_shell-1248) is absent and `playwright install` was not run, so browser.mjs launches `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome` (override with `CHROMIUM_PATH`) with `--no-sandbox --enable-precise-memory-info`.

## Environment

| item | value |
|---|---|
| Node | v22.23.5 |
| CPU | Intel Xeon Processor @ 2.10GHz (lscpu), nproc 4 |
| Memory | 16473296 kB total (MemTotal) |
| Chromium | 158.0.8127.36 (UA: HeadlessChrome/158.0.0.0, Linux x86_64), hardwareConcurrency 4 |
| @noble/curves | 2.4.0 |
| @noble/hashes | 2.4.0 |
| bundler | rolldown 1.2.14 (via vite 8.3.5) |

## Method

- Warmup 20 iterations, then N=200 timed samples per row, `performance.now()`. Heap delta = heapUsed (Node) / `performance.memory.usedJSHeapSize` (Chromium) after minus before the 200 samples. No forced GC, so it is noisy and can be negative; treat it as indicative only.
- Fixed secrets (issuer 21, holder 22, S3 key = issuer) and fixed timestamps (now = 1800000000, VerificationContext `challengeIssuedAtSec` = now - 10).
- S1: real ERC-5564 scheme-1 payment from @ghostpay/core-crypto with a seeded RNG, `evidence: { mode: 'crypto-only' }` (no chain evidence port, so no network or evidence cost is measured). DLEQ aux fixed.
- S2: synthetic leaves (`field000`..), leaf counts 8, 32, 120, disclose 4. "attest" = issuer `createInvoiceFieldAttestation` (uses `globalThis.crypto` salts), "present" = holder `presentInvoiceFields`, "verify" = verify of the presentation. Envelope bytes are the presentation (verify input). The attestation alone is not sized separately.
- S3: `createKeyPossession` / verify.
- Every verify asserts `status === 'valid'` (throws otherwise). One tampered envelope per statement was verified once and asserted not valid: S1 `invalid/PROOF_INVALID`, S2 (all sizes) `invalid/COMMITMENT_MISMATCH`, S3 `invalid/SIGNATURE_INVALID`. Both scripts completed with all assertions passing.
- Replay policy `reusable-evidence`.

## Node results (ms)

| op | min ms | median ms | p95 ms | max ms | envelope bytes | heap delta bytes |
|---|---:|---:|---:|---:|---:|---:|
| S1 create | 7.898 | 8.582 | 12.349 | 16.898 | 1152 | 3584888 |
| S1 verify | 3.973 | 4.734 | 6.222 | 9.419 | 1152 | 1398488 |
| S2 L=8 attest (issuer) | 1.077 | 1.485 | 2.026 | 4.704 | - | -2844016 |
| S2 L=8 present k=4 (holder) | 0.927 | 1.082 | 1.449 | 4.501 | 2021 | 4125640 |
| S2 L=8 verify k=4 | 2.329 | 3.086 | 4.304 | 7.095 | 2021 | -1212904 |
| S2 L=32 attest (issuer) | 1.221 | 1.659 | 2.391 | 3.153 | - | 8507288 |
| S2 L=32 present k=4 (holder) | 0.829 | 0.934 | 1.548 | 2.125 | 3677 | 2205000 |
| S2 L=32 verify k=4 | 2.613 | 3.240 | 4.067 | 4.859 | 3677 | 5854208 |
| S2 L=120 attest (issuer) | 1.704 | 2.999 | 5.488 | 6.721 | - | 6751664 |
| S2 L=120 present k=4 (holder) | 0.857 | 1.052 | 1.449 | 2.140 | 9749 | -9311936 |
| S2 L=120 verify k=4 | 2.608 | 3.454 | 4.527 | 7.295 | 9749 | -8336728 |
| S3 create | 0.722 | 0.812 | 1.012 | 1.494 | 489 | 9139592 |
| S3 verify | 1.184 | 1.353 | 2.433 | 2.927 | 489 | 11484488 |

## Chromium results (ms)

| op | min ms | median ms | p95 ms | max ms | envelope bytes | heap delta bytes |
|---|---:|---:|---:|---:|---:|---:|
| S1 create | 2.700 | 3.300 | 4.900 | 5.800 | 1152 | 2311368 |
| S1 verify | 1.500 | 2.000 | 3.100 | 3.300 | 1152 | -2564305 |
| S2 L=8 attest (issuer) | 0.500 | 0.900 | 1.500 | 1.900 | - | -198466 |
| S2 L=8 present k=4 (holder) | 0.300 | 0.500 | 0.900 | 1.100 | 2021 | 687580 |
| S2 L=8 verify k=4 | 0.900 | 1.100 | 1.500 | 2.200 | 2021 | 906356 |
| S2 L=32 attest (issuer) | 0.800 | 1.000 | 2.100 | 2.600 | - | 3502169 |
| S2 L=32 present k=4 (holder) | 0.400 | 0.600 | 1.000 | 1.900 | 3677 | 14208515 |
| S2 L=32 verify k=4 | 1.000 | 1.200 | 1.700 | 2.100 | 3677 | -8739205 |
| S2 L=120 attest (issuer) | 1.700 | 2.100 | 6.600 | 7.900 | - | 26163843 |
| S2 L=120 present k=4 (holder) | 0.600 | 0.800 | 1.100 | 5.500 | 9749 | 23705087 |
| S2 L=120 verify k=4 | 1.400 | 1.600 | 2.200 | 4.000 | 9749 | -26191197 |
| S3 create | 0.200 | 0.400 | 0.500 | 1.100 | 489 | 621846 |
| S3 verify | 0.300 | 0.500 | 0.600 | 1.100 | 489 | -7890757 |

Chromium timings are quantized (about 0.1 ms) because the browser coarsens `performance.now()`; small values (S3) carry large relative error.

## Limitations

- Container VM with a shared virtual CPU (4 vCPU Xeon @ 2.10GHz); noisy neighbours possible. Absolute numbers are not representative of user hardware.
- Single run per environment; no repeated runs, no confidence intervals. The first Node run during development differed noticeably from the final one (for example S1 verify median 8.6 ms vs 4.7 ms), so run-to-run variance is large.
- No mobile device measured; no CPU throttling or low-end device emulation.
- Headless Chromium in the same VM, `--no-sandbox`; not headed, not other browsers (Firefox, Safari).
- Heap deltas are unforced-GC and unreliable.
- S1 excludes chain evidence lookups; S2 uses synthetic leaves rather than a real invoice; fixed DLEQ aux is used for S1 create.
- Why Chromium is faster than Node on several rows is not investigated here.

## Final-revision rerun (after review fix packet, 232 tests)

Same commands, same container, run by the coordinator after `npm run build` of the final source. Single run each; compare medians only loosely (see variance note above).

### Node

| op | min ms | median ms | p95 ms | max ms | envelope bytes | heap delta bytes |
|---|---:|---:|---:|---:|---:|---:|
| S1 create | 6.712 | 7.923 | 11.347 | 14.018 | 1152 | 3511624 |
| S1 verify | 3.378 | 4.426 | 6.208 | 7.381 | 1152 | 1337848 |
| S2 L=8 attest (issuer) | 0.915 | 0.995 | 1.537 | 2.066 | - | -2963664 |
| S2 L=8 present k=4 (holder) | 0.584 | 0.646 | 0.920 | 1.151 | 2021 | -4300816 |
| S2 L=8 verify k=4 | 2.090 | 2.845 | 3.395 | 6.838 | 2021 | 2489584 |
| S2 L=32 attest (issuer) | 1.384 | 1.558 | 2.399 | 3.397 | - | 8345424 |
| S2 L=32 present k=4 (holder) | 0.820 | 0.946 | 1.519 | 8.011 | 3677 | 2240328 |
| S2 L=32 verify k=4 | 2.612 | 2.897 | 3.868 | 11.525 | 3677 | 3016992 |
| S2 L=120 attest (issuer) | 1.800 | 2.356 | 4.411 | 5.463 | - | -9767784 |
| S2 L=120 present k=4 (holder) | 1.052 | 1.114 | 1.403 | 1.866 | 9749 | 7151720 |
| S2 L=120 verify k=4 | 2.887 | 3.052 | 3.847 | 5.388 | 9749 | 8646584 |
| S3 create | 0.689 | 0.742 | 0.859 | 1.445 | 489 | -7261464 |
| S3 verify | 1.090 | 1.183 | 1.577 | 1.939 | 489 | -5017952 |

### Headless Chromium

| op | min ms | median ms | p95 ms | max ms | envelope bytes | heap delta bytes |
|---|---:|---:|---:|---:|---:|---:|
| S1 create | 2.500 | 3.200 | 6.000 | 6.600 | 1152 | 2449680 |
| S1 verify | 1.400 | 1.800 | 2.800 | 11.000 | 1152 | -2494532 |
| S2 L=8 attest (issuer) | 0.500 | 0.800 | 1.400 | 1.800 | - | 4125164 |
| S2 L=8 present k=4 (holder) | 0.300 | 0.600 | 1.100 | 1.800 | 2021 | 755596 |
| S2 L=8 verify k=4 | 0.800 | 1.200 | 1.600 | 1.900 | 2021 | -372918 |
| S2 L=32 attest (issuer) | 0.600 | 1.100 | 2.100 | 2.900 | - | 3472646 |
| S2 L=32 present k=4 (holder) | 0.400 | 0.700 | 1.000 | 2.100 | 3677 | 14063815 |
| S2 L=32 verify k=4 | 0.900 | 1.400 | 1.900 | 2.800 | 3677 | 4796628 |
| S2 L=120 attest (issuer) | 1.900 | 3.150 | 7.800 | 11.400 | - | 26132208 |
| S2 L=120 present k=4 (holder) | 0.700 | 0.900 | 1.300 | 8.400 | 9749 | 23759951 |
| S2 L=120 verify k=4 | 1.400 | 2.500 | 3.400 | 4.100 | 9749 | 1938167 |
| S3 create | 0.300 | 0.400 | 0.500 | 1.200 | 489 | 619483 |
| S3 verify | 0.400 | 0.700 | 1.000 | 3.200 | 489 | -7867342 |
