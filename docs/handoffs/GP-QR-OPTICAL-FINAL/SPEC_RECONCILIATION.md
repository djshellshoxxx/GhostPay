# Specification reconciliation (source `1366f40c`)

Inputs read: `packages/qr-exchange/README.md`, `DEVIATIONS.md` (9 items), `vendor/PROVENANCE.md`, `src/{assembler,multipart,readers,camera}.ts`, existing tests (14 files / 277 tests green at base), `apps/web/e2e/qr-*.spec.ts` (app-owned, read only), `docs/ai/ACTIVE_WORK.md`.
Wire format `GPQ1/<session>/<i>/<n>/<crc32>/<base64url>` is **unchanged** by this mission.

| Class | Item | Status at base | This mission |
|---|---|---|---|
| Required existing | Strict parse, canonical decimals, CRC-32, 64-bit SHA-256 session id, n<=64, payload<=32 KiB, order-independent assembly, duplicates ignored, conflict/mismatch leave state unchanged, idle expiry (rejected chunks do not extend it; #294 fix already on main) | Implemented, example-tested | Independent reference model + differential fuzz (Lane B) |
| Required existing | Camera start/stop/cleanup, native detector with jsQR fallback, image decode caps (10 MiB, 40 MP, 1600 px) | Implemented, tested with fakes only | Real Chromium/Firefox/WebKit where available (Lane C); boundary fuzz (Lane A) |
| Required existing | Vendored jsQR 1.4.0 integrity | Provenance test exists | Re-verified (Lane D) |
| Documented limitation | DEV-1 partial app integration | Open | Out of scope (apps/web owned by others) |
| Documented limitation | DEV-2 real-device behaviour untested; jsQR tested on perfect renders only | Open | Synthetic degraded corpus measured; physical devices still required -> `PHYSICAL_DEVICE_CHECKLIST.md` |
| Documented limitation | DEV-3 no erasure coding, loop display, 64-frame cap | Open | Scheduling simulation on existing protocol; fountain/erasure = future design only (owner approval) |
| Documented limitation | DEV-4 CRC/64-bit hash not authentication; DEV-5 session id leaks 64 bits | Open | Wording audit + tests asserting the documented limit (Lane D) |
| Documented limitation | DEV-6 BarcodeDetector availability, jsQR unmaintained | Open | Feature detection verified per engine (Lane C) |
| Documented limitation | DEV-7 single transfer per Assembler, no secure wipe | Open | Retention behaviour tested; no erasure claim |
| Documented limitation | DEV-8 byte mode L/M only | Open | Unchanged |
| Optional future | Fountain/erasure coding, multi-transfer assembler, ECC H | - | Documented option only; protocol change requires explicit owner approval |
| App integration | Camera UI, import views, QR classification (#290/#934), payment URI/input (#890), session handling | Other workers | Not touched; handoff notes only |
| Needs owner approval | Any wire change (frame schema, erasure frames, authentication tags), dependency change, new decoder | - | None implemented |
