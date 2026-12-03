# P13 property/fuzz ledger 20261203

HEAD 118c5bff51bd39065a1157f2b40123dea0837695, node v22.23.5, fast-check 4.10.2.
Command: `node scripts/p13-qual-fuzz.mjs --runs 100000 --min-per-property 100000 --min-aggregate 1000000`.
Counting rule: one row per property name (max executed runs); repeats are collapsed, never summed; precondition skips are not counted.

Result: thresholds met. 31 properties, aggregate 3100000 executed cases (critical subset 2000000); bar: 100000 per critical property, 1000000 aggregate. Elapsed 107.2 s (files run concurrently).

| Property | Critical | Runs | Skips | Seed | Wall ms | File |
|---|---|---:|---:|---:|---:|---|
| calldata.assert-proof-bytes-format-and-cap | yes | 100000 | 0 | 20261203 | 5273 | src/calldata.test.ts |
| ct1.decryption-proof.single-byte-mutation-oracle | yes | 100000 | 460 | 20261203 | 2159 | src/zama.proof.test.ts |
| ct1.handle-parse.matches-sdk | yes | 100000 | 0 | 20261203 | 2991 | src/zama.proof.test.ts |
| ct1.input-proof.accept-agrees-with-sdk | yes | 100000 | 0 | 20261203 | 8925 | src/zama.proof.test.ts |
| ct1.input-proof.length-and-signer-cap | yes | 100000 | 0 | 20261203 | 7930 | src/zama.proof.test.ts |
| ct1.input-proof.single-byte-mutation-oracle | yes | 100000 | 500 | 20261203 | 3924 | src/zama.proof.test.ts |
| ct1.parser-totality.random-bytes | yes | 100000 | 0 | 20261203 | 5336 | src/zama.proof.test.ts |
| ct1.parser-totality.strings-and-anything | yes | 100000 | 0 | 20261203 | 7220 | src/zama.proof.test.ts |
| fuzz.asset-decoders-hostile-total | no | 100000 | 0 | 20261125 | 4205 | src/future/p13/fuzz.test.ts |
| fuzz.asset-single-field-mutation | no | 100000 | 0 | 20261125 | 2574 | src/future/p13/fuzz.test.ts |
| fuzz.gate-no-settlement | no | 100000 | 0 | 20261125 | 1360 | src/future/p13/fuzz.test.ts |
| fuzz.gross-for-net-minimal-domain | yes | 100000 | 0 | 20261125 | 2203 | src/future/p13/fuzz.test.ts |
| fuzz.import-backup-hostile | no | 100000 | 0 | 20261125 | 2524 | src/future/p13/fuzz.test.ts |
| fuzz.invoice-mapping-fee-policy | no | 100000 | 0 | 20261125 | 40934 | src/future/p13/fuzz.test.ts |
| fuzz.parse-decimal-units-total | no | 100000 | 0 | 20261125 | 2680 | src/future/p13/fuzz.test.ts |
| fuzz.parse-display-amount-total | no | 100000 | 0 | 20261125 | 1554 | src/future/p13/fuzz.test.ts |
| fuzz.record-arbitrary-bytes-rejected | no | 100000 | 0 | 20261125 | 1394 | src/future/p13/fuzz.test.ts |
| fuzz.record-byte-mutation | no | 100000 | 0 | 20261125 | 6532 | src/future/p13/fuzz.test.ts |
| fuzz.router-vs-cleartext-ledger | yes | 100000 | 0 | 20261125 | 21896 | src/future/p13/fuzz.test.ts |
| fuzz.secret-scanner-depth | no | 100000 | 0 | 20261125 | 2273 | src/future/p13/fuzz.test.ts |
| fuzz.store-envelope-mutation | no | 100000 | 0 | 20261125 | 11436 | src/future/p13/fuzz.test.ts |
| metadata.parse-total-and-strict | yes | 100000 | 0 | 20261203 | 3015 | src/metadata.test.ts |
| metadata.roundtrip | yes | 100000 | 0 | 20261203 | 9546 | src/metadata.test.ts |
| modes.selectable-fail-closed | yes | 100000 | 0 | 20261203 | 10210 | src/future/p13/modes.test.ts |
| terms.resolve-no-downgrade | yes | 100000 | 0 | 20261203 | 60503 | src/future/p13/terms.test.ts |
| terms.settlement-mode-only-bound | yes | 100000 | 0 | 20261203 | 2536 | src/future/p13/terms.test.ts |
| terms.single-char-tamper-rejected | yes | 100000 | 435 | 20261203 | 8909 | src/future/p13/terms.test.ts |
| units.conservation-of-router-split | yes | 100000 | 0 | 20261125 | 727 | src/future/p13/units.test.ts |
| units.decimal-roundtrip | yes | 100000 | 0 | 20261125 | 616 | src/future/p13/units.test.ts |
| units.display-roundtrip | yes | 100000 | 0 | 20261125 | 533 | src/future/p13/units.test.ts |
| units.gross-for-net-minimal | yes | 100000 | 0 | 20261125 | 588 | src/future/p13/units.test.ts |

Run counts are executed cases, not distinct inputs: properties over small domains (for example one byte position and value of one fixture proof, about 50k combinations) revisit inputs at 100000 cases; the exhaustive tests in the same files cover those domains completely.

Scope: structural and behavioural checks of the adapter code against synthetic fixtures. Fixed seeds make every run reproducible. Signatures are not verified by the adapter proof checks; this is not a protocol proof and not a review.
