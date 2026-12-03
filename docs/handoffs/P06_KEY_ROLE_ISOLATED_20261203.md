# P06 isolated key-role separation: handoff (2026-12-03)

## Pins

- Branch: `future/p06-key-role-isolated`, based on origin/main `09af80e3412f94eda138c331cc270cfe7b6de1aa`.
- Code head: `98ac0c0b`. The docs-only handoff commit sits on top of it; the PR shows the exact tip SHA.
- Not modified:
  - PR #558 branch (`d2429260`);
  - spec branch `future/p06-key-role-separation` (`db5b5cda`);
  - `main`;
  - P04, P05 and P14;
  - `apps/*`, `core-crypto`, `invoice-schema`, `secret-box` and `ux-vault`.
- Changed outside the owned workspace:
  - `docs/ai/ACTIVE_WORK.md` (claim);
  - additive `package-lock.json` workspace entries;
  - the regenerated `PACKAGE_MAP.md`.

## Delivered

| Deliverable | Path |
|---|---|
| Standalone implementation (dormant, not imported anywhere) | `packages/key-roles/` |
| Requirement matrix and evidence, with findings and dispositions | `docs/future/modules/P06-key-role-separation/REQUIREMENTS.md` |
| Threat model | `.../THREAT_MODEL.md` |
| Boundary and compatibility matrix (source-pinned to `09af80e3`) | `.../COMPATIBILITY.md` |
| Integration contract (`KeyMaterialPort`) and proposal | `.../INTEGRATION.md`, `packages/key-roles/src/port.ts` |

## Commits

| Commit | Change |
|---|---|
| `35faeb0d` | Claim |
| `ef7941ce` | Provider, descriptors and docs |
| `b5da711c` | View binding |
| `1364b122` | Package map |
| `d41aa0da` | Public surface |
| `489a3871` | Chromium harness |
| `fcb7a37e` | Bug-hunt repairs H01–H20 |
| `f5ff4422` | Review repairs F1–F4 |
| `fa82f759` | Compile-time roles |
| `f02f8ed2` | Requirement matrix |
| `98ac0c0b` | Proxy-signal repair |

## Results at `98ac0c0b` (run in this session)

- Package checks, all passing:
  - `npm test -w @ghostpay/key-roles`: 201 tests in 15 files, coverage 98.46 / 98.37 / 100 / 99.26 against thresholds 95/90/95/95;
  - typecheck, which includes the type-level misuse tests and the browser harness;
  - lint, covering `src` and `browser`;
  - build.
- `npm run test:browser -w @ghostpay/key-roles`: PASS on local Chromium 158.0.8127.36, with zero foreign requests.
- Root checks:

  | Command | Result |
  |---|---|
  | `node --test scripts/agent/*.test.mjs` | 12/12 |
  | lean-core-reachability and release-exclusions tests | 23/23 |
  | `bash scripts/scan-secrets.sh` | OK |
  | `bash scripts/check-actions-pinned.sh` | OK, 120 references |
  | `node scripts/agent/package-map.mjs --check` | up to date |

- The full 70-workspace CI suite was not run locally; the draft PR's CI is the authority.

## Evidence limits

- **Production does not implement P06.** `apps/web` still passes all three secrets to every `withSessionSecrets`
  callback.
- **Tests are simulated, not production qualification.** They are package unit, property and type tests and a local
  browser harness.
- **Reviews are AI-assisted, not an audit.** Implementation, bug hunt, security review and re-verification were done
  by separate model sessions.
- **The first packet was not test-first.** `ef7941ce` was written with its tests alongside. Every later packet was
  regression-first, with RED counts in REQUIREMENTS.md section 3.

## Open items (owner decisions or separate lanes)

1. **Production adapter.** Add `withSessionRoleSecrets` and `sessionKeyEpoch` in `session.ts`, then migrate consumers
   one PR at a time: invoice, then receipt, then scheme-2, then sweep (INTEGRATION.md). This needs session-lane
   ownership and integration approval.
2. **P06-F1.** The viewing key also keys local drafts, scan cursors, the reconciliation vault and the tag archive.
   Any view delegation needs a P05 re-key migration or a disclosure first.
3. **Spend gate.** Spend operations sign nothing yet; a reviewed sweep-signing operation is future work. The explicit
   user action before a spend grant is a consumer obligation.
4. **Reserved roles.** identity-sign, device-auth and service-authorize need separate specs.
5. **New domain labels.** Any new cryptographic domain labels are an owner decision (spec section 11).
6. **A01 is partial.** P06 generates no keys.

## Next actions

- Watch the draft PR's CI and repair failures on this branch only.
- Then ask for review from the session or keystore owner before any integration work.
