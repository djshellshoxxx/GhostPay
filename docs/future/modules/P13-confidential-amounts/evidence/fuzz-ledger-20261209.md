# P13 property/fuzz ledger 20261209

HEAD 9e225cbd98c8f6d369f41b84ee74b71c734ad54d plus uncommitted changes in packages/confidential-amounts (14 paths, listed in the JSON), node v22.23.5, fast-check 4.10.2.
Command: `node scripts/p13-qual-fuzz.mjs --runs 100000 --min-per-property 100000 --min-aggregate 1000000 --date 20261209`.
Counting rule: one row per property name (max executed runs); repeats are collapsed, never summed; precondition skips are not counted.

Result: thresholds met. 19 properties, aggregate 1900000 executed cases (critical subset 1900000); bar: 100000 per critical property, 1000000 aggregate. Elapsed 1216.7 s (jobs run concurrently).

| Property | Critical | Runs | Skips | Seed | Wall ms | File |
|---|---|---:|---:|---:|---:|---|
| calldata.assert-proof-bytes-format-and-cap | yes | 100000 | 0 | 20261209 | 8935 | src/qual.ct1.test.ts |
| claims.one-hash-one-record | yes | 100000 | 0 | 20261209 | 1213742 | src/future/p13/qual.claims.test.ts |
| claims.salt-removed-with-claims-fails-closed | yes | 100000 | 0 | 20261209 | 749319 | src/future/p13/qual.claims.test.ts |
| ct1.backend.evidence-gate | yes | 100000 | 0 | 20261209 | 36917 | src/qual.ct1.test.ts |
| ct1.decryption-proof.mutation-oracle | yes | 100000 | 0 | 20261209 | 5557 | src/qual.ct1.test.ts |
| ct1.decryption-proof.synthetic-structure-oracle | yes | 100000 | 0 | 20261209 | 15330 | src/qual.ct1.test.ts |
| ct1.handle.kind-oracle | yes | 100000 | 0 | 20261209 | 3187 | src/qual.ct1.test.ts |
| ct1.input-evidence.mutation-oracle | yes | 100000 | 0 | 20261209 | 6045 | src/qual.ct1.test.ts |
| ct1.input-proof.synthetic-structure-oracle | yes | 100000 | 0 | 20261209 | 20770 | src/qual.ct1.test.ts |
| ct1.parser-totality.random-bytes | yes | 100000 | 0 | 20261209 | 3802 | src/qual.ct1.test.ts |
| ct1.parser-totality.strings-and-anything | yes | 100000 | 0 | 20261209 | 12525 | src/qual.ct1.test.ts |
| ct1.uint64-range | yes | 100000 | 0 | 20261209 | 998 | src/qual.ct1.test.ts |
| modes.selectable-fail-closed | yes | 100000 | 0 | 20261209 | 9374 | src/future/p13/qual.terms-modes.test.ts |
| sdk.key-pin-and-readback-oracle | yes | 100000 | 0 | 20261209 | 11636 | src/qual.sdk-pins.test.ts |
| sdk.preset-vs-manifest-oracle | yes | 100000 | 0 | 20261209 | 5755 | src/qual.sdk-pins.test.ts |
| terms.bind-only-named-invoice | yes | 100000 | 0 | 20261209 | 559412 | src/future/p13/qual.terms-modes.test.ts |
| terms.resolve-no-downgrade | yes | 100000 | 169 | 20261209 | 225200 | src/future/p13/qual.terms-modes.test.ts |
| terms.settlement-mode-only-bound | yes | 100000 | 0 | 20261209 | 4623 | src/future/p13/qual.terms-modes.test.ts |
| terms.single-char-tamper-rejected | yes | 100000 | 840 | 20261209 | 38148 | src/future/p13/qual.terms-modes.test.ts |

Run counts are executed cases, not distinct inputs: properties over small domains (one byte position and value of one fixture proof, a pool of signed terms) revisit inputs at this scale.

Scope: structural and behavioural checks of the adapter, SDK-port, terms, catalogue and record-store code against synthetic fixtures and fake SDK modules, each compared with an oracle restated in the test. Fixed seeds make every run reproducible. Signatures in CT-1 evidence are not verified by these checks; this is not a protocol proof and not a review.
