# GP-QR-OPTICAL-FINAL (work in progress)

Source base: `origin/main` `1366f40c47fc4d61b10b6eb48916d1d34b628e5f` (2026-12-09). Branch `nodata/friendly-hamilton-m45ogz`.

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
