# GP-TX-DECODE-01 — decodeTx fail-closed on re-encoding errors (2026-12-08)

Base: main `c421830afb2082118ca07a249b7d805ab302dc95`. Branch `fix/gp-tx-decode-01`. Reuses only the `packages/tx-review` part of PR #845
(head `6c7bc9bf`, CONFLICTING, CI red, mixed with payment-uri changes; untouched, owner unchanged). #885/#890 do not touch `packages/tx-review`.

## Defect
`decodeStrict()` caught `decodeFunctionData` failures but not `encodeFunctionData` errors during canonical re-encoding. A `payERC20WithPermit`
`v` word in 256..2^53-1 decodes in viem but cannot be re-encoded -> raw `IntegerOutOfRangeError` escaped `decodeTx`.
(Words > 2^53 are already rejected by viem as `MALFORMED_CALLDATA`.)

## Change
`packages/tx-review/src/decode.ts`: try/catch around re-encoding -> `NON_CANONICAL_CALLDATA`. No other production edit.
Tests: `decode.uint8-range.test.ts`, `decode.fuzz.test.ts` (from #845), new `decode.fail-closed.test.ts`.

## Evidence (node v22.23.5, npm 12.2.2, vitest 5.0.5, fast-check 4.10.2, viem 2.57.13, linux)
- Red on main (tests only, commit `3cd3e23`): uint8-range 3 failed (IntegerOutOfRangeError), fail-closed uint8 + harness-dependent cases; 6 failed / 7 passed.
- Green with fix: `npm test` (coverage) in packages/tx-review: 9 files, 183 tests passed; decode.ts 99.28% stmts / 97.79% branches; thresholds met.
- `npm run lint`, `typecheck`, `build` in packages/tx-review: exit 0.
- Fuzz: seed 0x47505844 (1196447812 decimal base seed of fast-check run), 10,000 mutated/random cases (word replace, truncation, append, nibble flip,
  selector+garbage, random bytes) over 5 fixtures (payERC20, payERC20WithPermit, payNative, approve, ERC-20 transfer): never throws, deterministic,
  any non-`unknown` result re-builds to the exact input bytes (permit v/r/s masked: intent does not carry the signature). Plus 2,000 seeded out-of-range uint8 cases.
- Negative controls: positive control (pristine fixtures authorize), trailing byte, every even truncation, dirty bit-255 per head word, unsupported selectors, 400 KB calldata, non-hex input.
- Stress: 15,000 repeated decodes (30 x 500 seeded inputs): identical output every round, <45 s, heap growth <150 MB (under coverage). A 50,000-decode variant exceeded the 50 s bound under v8 coverage (81 s) and was reduced; it passed (11.7 s) without coverage.
- Finding during fuzz: an accepted `v=0` permit differed from the fixture; this was a harness assumption (builder fixes v), not a decoder defect.

## Limitations
Browser mock-wallet coverage not added (no UI change). Web: see PR body for `apps/web` sweep test outcome. Full CI not yet run on this branch at time of writing.
