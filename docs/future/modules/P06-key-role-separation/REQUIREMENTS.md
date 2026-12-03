# P06 requirement matrix and qualification evidence

**Scope:** the dormant `@ghostpay/key-roles` workspace on branch `future/p06-key-role-isolated`. **The production
application does not implement P06.** `apps/web` still passes all three secrets to every `withSessionSecrets` callback
(COMPATIBILITY.md section 2). Passing package tests do not show that any consumer is least-privilege.

All reviews below were AI-assisted (separate model sessions, each without the implementer's reasoning). None of them is
a professional cryptographic audit.

## Evidence classes

| Code | Meaning | Strength |
|---|---|---|
| U | vitest unit or property test in Node 22, with synthetic keys and the published `scheme1-001` vector | simulated; it checks the package contract |
| T | type-level test: `@ts-expect-error` cases that `npm run typecheck` must reject | compile time only; casts and untyped JS bypass it |
| B | `npm run test:browser`: a Vite bundle under a self-only CSP, run in local Chromium 158.0.8127.36 | a real browser engine, but a local harness, not the app |
| R | AI-assisted source review | reasoning, not proof |
| A | holds by absence: no code path exists, and `index.test.ts` pins the public surface | true only until code is added |

Status values:
- **Met (package):** U, T or B evidence passes at the head commit.
- **Partial:** part of the requirement is met; the rest is named.
- **By absence:** nothing implements the behaviour, so it cannot occur.
- **Open:** not done.

## 1. Spec acceptance cases (P06 SPEC.md section 9, branch `future/p06-key-role-separation`)

| ID | Requirement (short) | Status | Evidence | Gap / note |
|---|---|---|---|---|
| A01 | Generated keys are independent and match published vectors | Partial | U: `provider.test.ts` "vector parity" replays `scheme1-001` through `checkAnnouncementOp` and `verifyStealthControlOp`. U: `boxedPort.test.ts` and hardening H08/S5 refuse equal or negated keys across roles (`ROLE_KEY_REUSE`). | P06 generates no keys by design (no algorithm change). Independence at generation comes from the existing `core-crypto` `KEY_REUSE` check, not from P06. |
| A02 | Wrong-role use refuses before crypto; view handles never sign or spend | Met (package) | U: `provider.test.ts` A02 (port `calls` is empty, so no secret is lent). T: `types.compile.test.ts`. B: `viewHandleSignInvoice: ROLE_MISMATCH`. | Production consumers do not use handles yet. |
| A03 | Handles are not serializable, clonable or exportable as bytes | Met (package) | U: `handle.test.ts`. B: `JSON.stringify` throws TypeError; `structuredClone`, MessagePort, `history.replaceState` and IndexedDB `put` all throw DataCloneError; spread and assigned copies return `HANDLE_UNKNOWN`. | Same-realm code holding a genuine handle can still call `use` with it. |
| A04 | Replacement invalidates prior epochs, including late completions | Met (package) | U: `provider.test.ts` A04 and `provider.binding.test.ts` (a key swap that the port does not report still gives `EPOCH_MISMATCH`). U: review F2b and F3 (a run that started before `revokeAll`, or a result settling after it, gives `STALE_RESULT`). | The production epoch (`sessionKeyEpoch`) is proposed in INTEGRATION.md, not implemented. |
| A05 | Lock during async signing discards late output and wipes temporaries | Partial | U: `provider.test.ts` A05 checks that lent copies are zero after the run. U: review F3 (lock between `use()` and `await` withholds the signature). B: `acquireAfterLockStaleCtx: EPOCH_MISMATCH`. | Operations are synchronous. Wiping is best effort: JS engines may keep copies, and strings and bigints cannot be wiped. No erasure guarantee is claimed. |
| A06 | Purpose or domain substitution and expired grants refuse with secret-free codes | Met (package) | U: `provider.test.ts` A06, `grant.test.ts`, refusal-shape tests (frozen `{ok, code, retryable}` only). U: the "vector parity" test shows that an invoice signature placed in a receipt does not verify. Only that direction is tested. | Purpose labels are authorization tags, not cryptographic domains (`roles.ts`). |
| A07 | Local viewing delegation makes no network request or key upload | Met (package), by absence of delegation | U: `provider.test.ts` A07 stubs fetch, XHR, WebSocket and sendBeacon. B: `foreign: []`; the 2 requests are the same-origin page and bundle. | P06 offers no viewing delegation at all. Delegation is blocked on finding P06-F1. |
| A08 | Rotation preserves recovery and never silently transfers funds | By absence | A, R: no rotation, transaction or network API exists. | Rotation is not implemented. |
| A09 | Published-key identity checks reject mismatches without changing custody | Met (package) | U: `verifyDescriptorKey` returns `KEY_MISMATCH` (`descriptor.test.ts`). U: review F1, where an invoice that pays a foreign meta-address gives `KEY_MISMATCH` before anything is lent or consumed. U: view-handle binding. A: the package has no write or custody API. | |
| A10 | No guardian, publisher master key or default remote recovery | By absence | A, R. `index.test.ts` pins the exports. | |
| A11 | Service-authorize cannot transfer, sign arbitrarily, authenticate invoices or replay | Met (package) as refusal | U: `provider.test.ts` A11 (a reserved-role grant gives `ROLE_UNAVAILABLE`). T: `SecretHandle<'service-authorize'>` does not compile. | The role is reserved, with no keys and no operations. Fee consent does not exist in P06. |

## 2. Assignment requirements (section 3 of the P06 task)

| ID | Requirement | Status | Evidence |
|---|---|---|---|
| R1 | Explicit role separation | Met (package) | `roles.ts` frozen tables: `ROLE_PURPOSES`, `ROLE_SECRET_NEEDS`, `ROLE_PUBLIC_BINDING`. U: `roles.test.ts`. |
| R2 | Least-privilege interfaces | Met (package) | `KeyMaterialPort.lend(roles)` lends exactly `ROLE_SECRET_NEEDS[role]`; U checks the lent roles per operation. A view operation never receives the spend or invoice secret. Spend operations need both spend and view (ADR-0001 scheme 1). |
| R3 | Compile-time role validation | Met (package) | T: `types.compile.test.ts` covers `SecretHandle<R>`, `ScopedKeyOperation<T, P>`, `KeyGrantV1<R>` and `use()` with `NoInfer`. A mutation that loosens the handle type makes 9 directives unused, so the typecheck fails. Limit: casts, `any`, role-erased or union-typed handles, and operations with a union or default purpose type bypass it. Runtime checks stay authoritative; the re-verification confirmed that runtime refuses these cases. |
| R4 | Runtime role validation | Met (package) | U: role, purpose, operation-registry, profile, epoch and public-key binding checks happen before `lend`. B: `ROLE_MISMATCH`. |
| R5 | Domain separation only where a reviewed spec requires it | Met | R: no new cryptographic domain. `SIGNING_DOMAIN`, `RECEIPT_DOMAIN` and scheme 1 are reused unchanged; new labels are an open owner decision. |
| R6 | Reject cross-role misuse and unsupported formats | Met (package) | U: `ROLE_KEY_REUSE` (equal or negated x-coordinate), `PERSONA_KEY_REUSE`, `UNSUPPORTED_VERSION`, `INVALID_DESCRIPTOR`, `OVERSIZED`. Fuzz (below). |
| R7 | Safe public descriptors | Met (package) | U: `descriptor.test.ts` (public key, local labels and epoch only). Key ids are role-only, so the lock count is not encoded. `serializeDescriptor` validates first. |
| R8 | No secret serialization or logging | Met (package) | U and B (A03). Results go through `plainCopy`, which refuses typed arrays, functions and accessors with `SECRET_IN_RESULT`. Refusals are fixed codes with no message. R: no `console` or storage call in `src` (grep). |
| R9 | Malformed and corrupted input handled | Met (package), bounded | U: `fuzz.test.ts` (fast-check 4.10.2, seed `0x5eed06`, 600 runs per property: never throws, round trip, mutation) and hardening H04, H14 and S2–S7 (proxies, accessors, sparse or extra-property arrays, hostile clocks and ports). Fuzzing is bounded and not exhaustive. |
| R10 | Documented compatibility and recovery | Met | COMPATIBILITY.md sections 1–4. No persisted format changes. Rollback means deleting the unwired workspace. |
| R11 | Scan-only capability never grants spend authority | Met (package) | U: A02 and the binding tests. T: a view handle with a spend operation does not compile. B: `ROLE_MISMATCH`. Audit B-1 (viewing key plus a one-time key gives the spending key) is mitigated because spend operations never return one-time keys. |
| R12 | Isolated from production wallet and scanner | Met | PACKAGE_MAP lists "Used by: -". The diff against `09af80e3` touches only `packages/key-roles/**`, P06 docs, `ACTIVE_WORK.md`, additive lock entries and the generated map. |
| R13 | No change to wallet derivation or backup compatibility | Met | Same diff evidence: `core-crypto`, `invoice-schema`, `secret-box`, `ux-vault` and `apps/*` are untouched. |
| R14 | No unsupported memory-erasure guarantee | Met | README, THREAT_MODEL and this file state that erasure is best effort. |

## 3. Qualification record

Each regression file failed before its repair. The exception is the first implementation packet, recorded honestly in
the table.

| Packet | Commit | Review or source | Result |
|---|---|---|---|
| Initial provider, descriptors and docs | `ef7941ce` | Implementation by a separate worker | **Tests were written alongside the code, not first.** RED was simulated by moving the implementation out. |
| View binding, sweep deep scan | `b5da711c` | Coordinator review | 3 RED → green. A view handle silently matched against a swapped spend key; now `EPOCH_MISMATCH`. |
| Public surface | `d41aa0da` | Coordinator review | 1 RED → green. Snapshot helpers removed from the index. |
| Chromium qualification | `489a3871` | Local browser harness | PASS (fields above). |
| Bug-hunt repairs | `fcb7a37e` | Independent bug hunt of every public API at `ef7941ce` | 27 RED → green (`hardening.regression.test.ts`). |
| Security-review repairs | `f5ff4422` | Independent security review of `ef7941ce` | 8 RED → green (`review.regression.test.ts`). |
| Compile-time roles | `fa82f759` | Requirement R3 gap | 23 type errors RED → green. The mutation check described under R3 also passes. |
| Proxy signals | this packet | Fresh re-verification of `f5ff4422` and `fa82f759` (separate model session) | 2 RED → green. See the re-verification table below. |

### Bug hunt at `ef7941ce` (H01–H20, S1–S7): all dispositions closed

| ID | Finding | Disposition |
|---|---|---|
| H01–H03 | An invalid injected clock (NaN, string, negative or throwing) created immortal handles or skipped expiry | Fixed: `INTERNAL`, fail closed |
| H04 | Hostile option proxies threw | Fixed: `INVALID_INPUT` |
| H05 | `serializeDescriptor` emitted invalid descriptors | Fixed: it validates first and returns `ModuleResult` |
| H06, H10, H13 | A port could skip the operation, return nothing or call back twice | Fixed: exactly one callback, and the operation's own result is required |
| H07–H09 | Malformed, reused or negated port public keys, or a throwing `publicKey` | Fixed: `KEY_UNAVAILABLE` or `ROLE_KEY_REUSE` |
| H11 | `SINGLE_USE_ROLES` was mutable | Fixed: frozen |
| H12 | Post-run refusals were retryable | Fixed: only `BUSY`, `HANDLE_LIMIT` and `DEADLINE` are retryable |
| H14 | An invoice getter was read twice | Fixed: read once |
| H15–H17, H19 | Nested mutation, hostile parameters, foreign revoke, boundaries | Held: no defect, tests kept |
| H18 | `busy` is per provider, so two providers on one port can run at once | Documented: integration must create one provider per port (INTEGRATION.md) |
| H20 | Handle expiry was not rechecked after the run | Fixed: `STALE_RESULT` |
| S1–S7 | Scope RegExp export, non-enumerable properties, malformed announcements burning spend handles, negated keys, arrays with extra properties | Fixed: see the hardening test names |

### Security review at `ef7941ce` (Q1 escalation, Q2 secret escape, Q6 invariants: none found)

| ID | Severity | Finding | Disposition |
|---|---|---|---|
| F1 | Medium | An invoice-sign handle signed invoices paying any meta-address | Fixed: the handle binds the spend and view public keys; a foreign meta-address gives `KEY_MISMATCH` before consume or lend |
| F2a | Low | A fake `AbortSignal` could run caller code inside the provider | Fixed: brand check plus the built-in `aborted` getter |
| F2b | Low | Purge plus `revokeAll` during a run could publish | Fixed: generation counter |
| F3 | Low | A result was published after abort, lock or revoke between `use()` and `await` | Fixed: recheck at settle |
| F4 | Low | One key under two persona scopes was accepted | Fixed: `PERSONA_KEY_REUSE` |
| I1 | Info | Session descriptor key ids encoded the epoch (lock count) | Fixed: role-only key ids |
| I2 | Info | Spend needs an explicit user-action gate | Integration requirement (INTEGRATION.md section 3) |
| I3 | Info | Match-timing oracle | Accepted: equivalent to the public view tag |
| I4 | Info | Receipts accept any digest | Accepted: existing receipt attestation semantics, unchanged |

### Re-verification at `fa82f759` (claims F1-F4, compile-time typing, retry and leakage)

| Claim | Result | Note |
|---|---|---|
| F1 meta-address binding | Held | Swapped, negated and uppercase keys and getter-based input are refused, with 0 lends |
| F2a genuine signals | **Broken on Node, fixed** | On Node 22 a `Proxy` around a genuine `AbortSignal` passed, because Node's `aborted` getter reads a symbol through the proxy. A lying trap hid an abort and ran caller code during the gate checks, never while secrets were lent. Fix: `util.types.isProxy` via `process.getBuiltinModule` before any read. U: 2 tests. B: Chromium rejects both proxies with its own brand check (`lyingProxyTraps: 0`). |
| F2b and F3 stale publication | Held | Abort, deadline, expiry, `revokeAll` and key change during the run or before settle are all withheld. Re-entrant use gives `BUSY`. |
| F4 key reuse | Held | Negated keys and keys with or without a persona are refused |
| Compile-time typing | Held, limited | Union and default purpose types bypass it; runtime refuses (R3 limit) |
| Retry and leakage | Held | Retryable codes are only `BUSY`, `HANDLE_LIMIT` and `DEADLINE`. A `DEADLINE` retry needs a fresh context (doc clarified). |
| Info | Accepted | A spend handle is consumed when the port fails before calling back (`KEY_UNAVAILABLE`, then `HANDLE_CONSUMED`). This is fail-closed by design, because spend authority is never reused after any attempt. |

## 4. Commands (head of this branch)

```bash
npm ci --ignore-scripts && npm run build -w @ghostpay/core-crypto -w @ghostpay/invoice-schema -w @ghostpay/secret-box
npm test -w @ghostpay/key-roles          # vitest with coverage thresholds 95/90/95/95
npm run typecheck -w @ghostpay/key-roles # includes types.compile.test.ts and browser/harness.ts
npm run lint -w @ghostpay/key-roles
npm run build -w @ghostpay/key-roles && npm run test:browser -w @ghostpay/key-roles
```

The handoff file records the final results at the head commit.
