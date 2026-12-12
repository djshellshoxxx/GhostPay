# GP-QR-OPTICAL-FINAL: qr-exchange optical, protocol, browser and security qualification

Source base `origin/main` `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` (2026-12-09). Branch `nodata/friendly-hamilton-m45ogz`.
Last code commit gated: `540e58ddb29eb0c7211af867f67dfbbf19b53a9d` (docs commits after it do not change code).
This is an AI-assisted qualification, not an independent professional audit. Synthetic images and desktop engines are not physical-device qualification.
No production file, wire format, dependency, workflow or backend was changed; every artifact is a new file (tests, test helpers, a qualification runner, docs).

## Index

| Doc | What |
|---|---|
| `SPEC_RECONCILIATION.md` | what is required vs documented limit vs future vs app integration vs owner approval |
| `LANE_A_OPTICAL.md` | seeded synthetic image corpus, per-condition rates, image-input boundary |
| `LANE_B_PROTOCOL.md`, `RESILIENCE_RESEARCH.md` | independent reference model, 50k fuzz, lifecycle stress, scheduling simulation |
| `LANE_C_BROWSER.md`, `evidence/browser/browser-matrix.md`, `PHYSICAL_DEVICE_CHECKLIST.md` | Chromium/Firefox/WebKit matrix, remaining physical-device acceptance |
| `SECURITY_AUDIT.md`, `INDEPENDENT_REVIEW.md` | findings, mutation controls, cross-check of lanes A/B/C |
| `defects/` | DEF-A-1..3, DEF-B-1, DEF-C-1, DEF-D-1 with repro, severity, owner, proposed patch |
| `evidence/` | raw JSON/logs per lane; `evidence/security/phase2/` independent mutation results |

## Results

**Browser matrix** (Playwright 1.64.1, Linux headless, virtual cameras; Chromium 158.0.8127.88, Firefox 157.0, WebKit 27.2): 40 checks x 3 engines = 107 pass, 3 fail (all DEF-C-1), 10 unavailable (native `BarcodeDetector` absent in all three, WebKit no-device, real Page Lifecycle freeze and real background tab). Unavailable is never counted as pass. 0 external network requests (guard positive control 3/3). 1,000 Chromium + 400 Firefox + 400 WebKit start-scan-stop cycles: 0 failed cycles, 0 live tracks. Firefox/WebKit camera frames are canvas `captureStream` SUBSTITUTES where the engine's fake device shows no QR.

**Optical corpus** (jsQR 1.4.0 vendored, synthetic, 23 conditions x 4 severities x 120 = 11,040 decodes, base seed in JSON): 7,691 exact, 3,349 null, **0 wrong payloads**, 0 throws; 552 multipart transfers (5,145 frames), 0 corrupt chunks accepted. Success at mild / moderate / strong / severe (of 120 each):

| Condition | mild | moderate | strong | severe |
|---|---|---|---|---|
| baseline | 120 | 120 | 120 | 120 |
| scale-down (nearest / bilinear) | 120 / 120 | 100 / 100 | 40 / 40 | 40 / 40 |
| scale-up (nearest / bilinear) | 120 / 120 | 120 / 120 | 40 / 120 | 0 / 20 |
| rotate | 120 | 119 | 115 | 117 |
| perspective | 119 | 115 | 105 | 97 |
| defocus disc / gaussian blur | 120 / 120 | 120 / 120 | 100 / 80 | 0 / 0 |
| motion blur | 120 | 120 | 118 | 4 |
| brightness | 120 | 120 | 120 | 56 |
| contrast | 120 | 20 | 0 | 0 |
| gaussian noise / salt-pepper | 120 / 112 | 120 / 76 | 117 / 0 | 79 / 0 |
| obstruction data / finder | 119 / 45 | 114 / 4 | 89 / 0 | 19 / 0 |
| JPEG-like | 120 | 120 | 120 | 120 |
| illumination gradient / vignette / shadow / glare | 120 / 120 / 120 / 120 | 120 / 120 / 120 / 99 | 112 / 120 / 97 / 34 | 98 / 0 / 44 / 0 |
| screen-capture | 120 | 120 | 16 | 0 |
| camera-like composite | 118 | 111 | 43 | 0 |

Failures return `null` (3 of 5,145 multipart frames returned `''`, filtered by every in-repo consumer: DEF-A-3). Severity ladders are synthetic, not calibrated to any phone.

**Protocol:** independent reference model (own parser, bitwise CRC, external python vectors) vs the real `Assembler`: 50,000 seeded sequences / 2,001,457 operations, 0 mismatches; 22,130 lifecycle operations / 1,013,796 frames, interleaved, 64-frame, 32 KiB, concurrent assemblers; rejected input never mutates state or extends expiry (clock-injected check). Resilience simulation: scheduling advice that needs no protocol change in `RESILIENCE_RESEARCH.md`; fountain/erasure coding is a future option only.

**Fuzz/stress counts (actual):** malformed frames 100,000 (seed `0x5ec0d1`, 0 failures); multipart transitions 50,000; image-input boundary 25,000 (0 leaks); session isolation 10,000 (525,216 adds, 26,782 completions, 0 failures); lifecycle 22,130 + 1,800 browser. Mutation controls: lane-run 14/14 (A), 30/34 (B), 15/15 (C), 23/23 (D); independent re-check 18/22, the 2 real survivors (session/integrity compared on a 32-bit prefix) are closed by the new `security-qual.prefix-gap.test.ts`, 1 equivalent, 1 covered by existing tests. Mutations are never committed.

**Security (full table in `SECURITY_AUDIT.md`):** 0 critical/high/medium; low: F-D-01 (non-finite/backward injected clock), F-D-03 and DEF-A-2 (`maxBytes`/`maxDim` NaN skips the cap, caller-only), DEF-A-1 (raw exceptions from platform calls), DEF-A-3, DEF-B-1, DEF-C-1; info: DEF-D-1 and a `THIRD_PARTY.md` wording row. Vendored decoder hashes match; no network API reachable; CRC-32 and the 64-bit SHA-256 prefix are not described as authentication anywhere checked; no memory-erasure claim. Memory wording adopted from the review: "no unbounded growth attributable to the library observed" (Chromium PSS warm-up of about 460 MiB reproduces with a no-library `drawImage(video)` loop), not "no leak".

**Defects repaired:** 0 in production. Every defect is in a file owned by open #890 (`assembler.ts`, `readers.ts`, `camera.ts`, `multipart.ts`); proposed diffs are verified on a mutation copy and listed in `defects/`. #890 already fixes F-D-01, F-D-02/DEF-B-1 and F-D-03/DEF-A-2. One test gap was repaired (prefix compares). The lane tests were made tolerant of #890 and verified green on main and on a #890 overlay (558 tests).

**Package gates at `540e58dd`:** `eslint src`, `tsc --noEmit`, `tsc -p tsconfig.build.json` clean; `npm test -w @ghostpay/qr-exchange` 23 files / 558 tests, coverage 98.47 / 95.91 / 100 / 99.64 (thresholds 95/90/95/95 unchanged); `scripts/scan-secrets.sh` OK; package map current; `native-browser.test.mjs` 10/10. Full tiers (`QR_OPTICAL_FULL=1`, `QR_PROTO_FULL=1`, `QR_SEC_FULL=1`, runner `node packages/qr-exchange/qualification/native-browser.mjs`) are opt-in and long-running (optical full tier about 12 min, browser runner about 11 min as recorded by the lanes). Hosted CI: see the PR.

## Remaining (not done, do not call the QR feature complete)

- Physical devices: iOS Safari, Android Chrome, Firefox Android, Samsung Internet; real cameras, glare, low light, 16/32 KiB transfers at 2-4 fps: `PHYSICAL_DEVICE_CHECKLIST.md` (all UNVERIFIED). Native `BarcodeDetector` decode never exercised (absent in all three desktop engines). Native decoder accuracy on the corpus not measured.
- Apply the proposed patches in `defects/` through #890's owner (DEF-C-1 needs a `camera.ts` change; wording `CAMERA_UNAVAILABLE` to the app's `CameraImporter.tsx`).
- Application integration (DEVIATIONS 1): outside this mission.
- Owner-approval items: any wire change (erasure/fountain frames, authenticity tags), a maintained decoder replacing jsQR, multi-transfer assembler.

## Ownership preflight (2026-12-09)

Open PRs: 234 inventoried (3 pages of 100). Open PRs whose diff touches `packages/qr-exchange`:

| PR | State | qr-exchange files | Disposition |
|---|---|---|---|
| #890 GP-INPUT-QA | open, ready | `assembler.ts`, `base64url.ts`, `camera.ts`, `multipart.ts`, `readers.ts`, `seller.ts`, `settings-exchange.ts`, `qualification/browser-qa.mjs`, `qualification/stress-input-qa.mjs`, `input-qa.*.test.ts` | OWNED by input-QA worker. Production files + those qualification scripts untouched here. Tests here assert invariants, not strings #890 may change. |
| #906 consolidation batch 3 | open, ready | `*.fuzz-r2.*`, `fuzz-r2.testutil.ts`, `settings-exchange.{ts,test.ts}` | OWNED. Untouched; new fuzz files use distinct names. |
| #294 | open draft | `assembler.ts`, `assembler.test.ts` | Fix (rejected chunk keeps idle deadline) is ALREADY on main (`assembler.ts` comment "Rejected chunks leave the idle deadline unchanged"). Not duplicated: model test only checks the invariant. |
| #302, #307 | open draft consolidations | `assembler.{ts,test.ts}` | Superseded donor copies; not touched. |
| #850, #372, #278, #264, #262, #238, #87 | dependabot/consolidation | `package.json` only | `package.json` not edited here. |
| #326, #372 | evidence logs | `build-qr-exchange.log.json` | Not relevant. |
| #380, #907, #894, #934, #290, #916, #925 | no `packages/qr-exchange` file | #380 integration lease (respected); #290/#934 app QR classification; #894 web hardening; #916 Tor QA; #925 system invariants | No overlap. |

`docs/ai/ACTIVE_WORK.md` has no active claim on optical/multipart-model/native-browser qualification of this package (earlier QR claims are 2026-11 and merged/closed). Mission is not wholly owned: proceed with NEW package-local files only.
