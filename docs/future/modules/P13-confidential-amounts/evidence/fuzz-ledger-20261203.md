# P13 property/fuzz ledger 20261203

HEAD cc93903844ee158eaabcc98be0870798b2310b06, node v22.23.5, fast-check 4.10.2.
Command: `node scripts/p13-qual-fuzz.mjs --runs 100000 --min-per-property 100000 --min-aggregate 1000000`.
Counting rule: one row per property name (max executed runs); repeats are collapsed, never summed; precondition skips are not counted.

Result: thresholds met. 31 properties, aggregate 3100000 executed cases (critical subset 2000000); bar: 100000 per critical property, 1000000 aggregate. Elapsed 99.6 s (files run concurrently).

| Property | Critical | Runs | Skips | Seed | Wall ms | File |
|---|---|---:|---:|---:|---:|---|
| calldata.assert-proof-bytes-format-and-cap | yes | 100000 | 0 | 20261203 | 3781 | src/calldata.test.ts |
| ct1.decryption-proof.single-byte-mutation-oracle | yes | 100000 | 460 | 20261203 | 2232 | src/zama.proof.test.ts |
| ct1.handle-parse.matches-sdk | yes | 100000 | 0 | 20261203 | 1657 | src/zama.proof.test.ts |
| ct1.input-proof.accept-agrees-with-sdk | yes | 100000 | 0 | 20261203 | 6681 | src/zama.proof.test.ts |
| ct1.input-proof.length-and-signer-cap | yes | 100000 | 0 | 20261203 | 7023 | src/zama.proof.test.ts |
| ct1.input-proof.single-byte-mutation-oracle | yes | 100000 | 500 | 20261203 | 3452 | src/zama.proof.test.ts |
| ct1.parser-totality.random-bytes | yes | 100000 | 0 | 20261203 | 3991 | src/zama.proof.test.ts |
| ct1.parser-totality.strings-and-anything | yes | 100000 | 0 | 20261203 | 5904 | src/zama.proof.test.ts |
| fuzz.asset-decoders-hostile-total | no | 100000 | 0 | 20261125 | 2984 | src/future/p13/fuzz.test.ts |
| fuzz.asset-single-field-mutation | no | 100000 | 0 | 20261125 | 2371 | src/future/p13/fuzz.test.ts |
| fuzz.gate-no-settlement | no | 100000 | 0 | 20261125 | 1313 | src/future/p13/fuzz.test.ts |
| fuzz.gross-for-net-minimal-domain | yes | 100000 | 0 | 20261125 | 1082 | src/future/p13/fuzz.test.ts |
| fuzz.import-backup-hostile | no | 100000 | 0 | 20261125 | 3267 | src/future/p13/fuzz.test.ts |
| fuzz.invoice-mapping-fee-policy | no | 100000 | 0 | 20261125 | 40023 | src/future/p13/fuzz.test.ts |
| fuzz.parse-decimal-units-total | no | 100000 | 0 | 20261125 | 1831 | src/future/p13/fuzz.test.ts |
| fuzz.parse-display-amount-total | no | 100000 | 0 | 20261125 | 2199 | src/future/p13/fuzz.test.ts |
| fuzz.record-arbitrary-bytes-rejected | no | 100000 | 0 | 20261125 | 1434 | src/future/p13/fuzz.test.ts |
| fuzz.record-byte-mutation | no | 100000 | 0 | 20261125 | 6531 | src/future/p13/fuzz.test.ts |
| fuzz.router-vs-cleartext-ledger | yes | 100000 | 0 | 20261125 | 18710 | src/future/p13/fuzz.test.ts |
| fuzz.secret-scanner-depth | no | 100000 | 0 | 20261125 | 2090 | src/future/p13/fuzz.test.ts |
| fuzz.store-envelope-mutation | no | 100000 | 0 | 20261125 | 12384 | src/future/p13/fuzz.test.ts |
| metadata.parse-total-and-strict | yes | 100000 | 0 | 20261203 | 2388 | src/metadata.test.ts |
| metadata.roundtrip | yes | 100000 | 0 | 20261203 | 5683 | src/metadata.test.ts |
| modes.selectable-fail-closed | yes | 100000 | 0 | 20261203 | 5148 | src/future/p13/modes.test.ts |
| terms.resolve-no-downgrade | yes | 100000 | 0 | 20261203 | 53354 | src/future/p13/terms.test.ts |
| terms.settlement-mode-only-bound | yes | 100000 | 0 | 20261203 | 4805 | src/future/p13/terms.test.ts |
| terms.single-char-tamper-rejected | yes | 100000 | 438 | 20261203 | 9305 | src/future/p13/terms.test.ts |
| units.conservation-of-router-split | yes | 100000 | 0 | 20261125 | 158 | src/future/p13/units.test.ts |
| units.decimal-roundtrip | yes | 100000 | 0 | 20261125 | 320 | src/future/p13/units.test.ts |
| units.display-roundtrip | yes | 100000 | 0 | 20261125 | 381 | src/future/p13/units.test.ts |
| units.gross-for-net-minimal | yes | 100000 | 0 | 20261125 | 129 | src/future/p13/units.test.ts |

Run counts are executed cases, not distinct inputs: properties over small domains (for example one byte position and value of one fixture proof, about 50k combinations) revisit inputs at 100000 cases; the exhaustive tests in the same files cover those domains completely.

Scope: structural and behavioural checks of the adapter code against synthetic fixtures. Fixed seeds make every run reproducible. Signatures are not verified by the adapter proof checks; this is not a protocol proof and not a review.
