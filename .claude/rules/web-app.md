---
paths:
  - "apps/web/**"
---

# Web app (`apps/web`) scoped rules

- **Static GitHub Pages beta:** Do not add hosted relayers, server jobs, remote fonts, third-party scripts, identifying telemetry, or undocumented network egress.
- **Fail closed:** Payment stays disabled without an authenticated manifest; unknown chains and tokens fail closed; review preview must byte-equal signed calldata.
- **Key isolation:** Spend, view, and invoice-signing keys stay in `SecretBox`/`SecretScalar`; never log, serialize, `structuredClone`, or leak into error messages.
- **Stopped products remain dormant:** Keep all ten excluded products ([STOP_WORK_20261125.md](../../docs/ai/STOP_WORK_20261125.md)) unrouted and excluded from lean builds while preserving shared-core privacy mechanisms.
- **Deviations:** Check [apps/web/DEVIATIONS.md](../../apps/web/DEVIATIONS.md) (and `node scripts/agent/negative-knowledge.mjs --for-files <path>`) before treating intentional limitations as bugs; update `DEVIATIONS.md` when behavior changes.
- **Targeted tests:**
  - Unit tests (no coverage while iterating): `npm exec -w apps/web -- vitest run src/<path>.test.ts --coverage=false`
  - Browser specs (`apps/web/e2e/*.spec.ts`): run with Playwright (`npm run test:e2e -w @ghostpay/web`), not Vitest.
  - Locale edits: `node scripts/i18n/check.mjs`.
  - After changing a dependent `@ghostpay/*` library, rebuild it (`npm run build -w packages/<dep>`) first because `apps/web` imports built `dist/`.
