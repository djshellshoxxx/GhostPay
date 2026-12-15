# CS-02 portable restore: independent qualification

**Dormant engineering evidence; activation remains NO-GO.** A separate worker reviewed the coordinator-authored `vaultRestore.ts`, exercised the compiled module, and ran selected mutation controls. This is automated engineering review, not a professional Trail of Bits audit or deployment qualification. The worker authored the earlier legacy-import cleanup and does not claim independent review of that earlier change here.

## Source pins and scope

| Input | SHA-256 |
| --- | --- |
| `packages/external-pools/src/vaultRestore.ts` | `77fd8fb7c06366ed145b2ec379d2191638a414e5991dc2db79118dedfc225ff0` |
| `packages/external-pools/src/vaultRestore.test.ts` | `4b98eb0750d3a0b6cf7ba436ee1996ccf81d233219d61797f6b3e5cf406a3d44` |
| Independently authored `vaultRestore.qa.test.ts` | `18765272e64dba4288cf6dee7dbbc6ffd59b940deac923701139b153a67acbf5` |
| Legacy `vault.ts` used by this exercise | `a4cace63b5d6216297a45109c0c0eba3ef42de3d5b27fc193ae29fd313660a4f` |

The isolated checkout started at `8d5daee00e8536fb9ecab16a71355a823c454d6f`, based on main `d428dffc57472149bf64bfced016965a972e3b7a`. The new module and its two test files were copied into that checkout and content-pinned above. Mutants ran in a second disposable worktree; the coordinator's source was not changed.

## Portability and interface boundary

- The new module imports only the existing local `vault.js` and `errors.js`. It adds no Node, browser UI, React, storage-engine or network dependency. The existing vault's crypto dependencies and Web Crypto requirement remain.
- The build emitted ESM JavaScript and TypeScript declarations. The independent runtime exercise used Node 24.24.0 on Linux x86-64, TypeScript 5.9.3, and the unchanged repository dependency lock.
- The host supplies `AtomicVaultRestoreTarget`: a fresh consistent `read` plus atomic, durable absence-check-and-publication. The reference tests use an in-memory synthetic implementation. No durable IndexedDB, file, database or remote adapter is provided or qualified by this work.
- The host supplies a trusted validator. It must verify expected identifiers and recovery state and throw on failure; successful completion returns `undefined`. Direct boolean predicates are rejected by the TypeScript `void | Promise<void>` return contract. Runtime non-undefined results are also rejected, protecting JavaScript and unsafe/erased type callers from accidental predicate-style acceptance.
- The original encrypted v1 string is published byte-for-byte. Existing orphan caches, purged-signer index entries, unresolved notes and integer amounts are preserved. No serialized-format migration or new cryptography is introduced.
- The receipt describes publication only: `version: 1`, `status: 'published'`, `canSpend: false`, `requiresReconciliation: true`. It does not authorize a payment or a retry.

Rust interoperability, a separately distributed SDK package, and a second language implementation were not tested. The portable interface remains part of the existing private package and its dependency/licensing boundaries.

## Independent review outcome

No remaining blocking defect was identified in the new module under its explicit trusted-validator and qualified-target contract. The review traced resource admission, strict v1 parsing, validation, key locking, initial target read, compare-and-swap acknowledgement, exact readback and fixed public errors.

A runtime API misuse concern was reported: a validator returning `false` could previously complete as if validation succeeded. The coordinator added the explicit undefined-result check and a red-first regression. A separate TypeScript check confirmed that the typed union already rejects direct boolean predicates; the runtime hardening addresses JavaScript, unsafe casts and prior type erasure. This was not an untrusted-bundle bypass under the original trusted-validator assumption.

Final admission checks snapshot own data descriptors and reject accessors, missing/extra fields and inspection failures. Their failures use fixed errors. Successful validation always locks the staging key before destination access. CAS rejection and mismatching/unreadable readback remain uncertain outcomes; the function never deletes the destination or retries publication.

## Mutation controls

The two copied suites passed **60/60** before mutation and **60/60** after restoring the exact source. This comprises the coordinator's 23 tests and the separate QA worker's 37 tests. The QA suite includes 48 seeded ciphertext-spelling/order cases and 32 seeded error-privacy cases; these iterations are not additional unique test cases.

| Selected guard deliberately weakened in the disposable copy | Tests that failed | Result |
| --- | ---: | --- |
| Validation failure outcome | 10 | Killed |
| Literal `true` CAS acknowledgement requirement | 5 | Killed |
| Exact ciphertext readback | 1 | Killed |
| Staging-key lock | 10 | Killed |
| Resource-admission preflight | 24 | Killed |
| Ambiguous CAS rejection classification | 2 | Killed |

All six controls were killed by test assertion failures. No control timed out or failed because of a harness/import problem. There were zero survivors in this selected set; this is not a comprehensive mutation score. The source was restored to the pinned digest and the coordinator's module remained unchanged throughout.

Replay artifacts in the run's evidence bundle: `portability/mutation-controls.py`, `portability/mutation-results.json`, and `portability/mutation-*.log`. Tests used local synthetic data and injected storage faults only.

## Real-crypto profile

Each scenario ran in a fresh Node process. The fixture was encrypted before measurement. Each measured restore performed real scrypt/AES-GCM work, checked every expected note and cache, checked the signer and incomplete-scan guard, published through a synthetic in-memory CAS, verified exactly one publication and exact ciphertext, and confirmed retained view access was locked afterward.

The low-cost fixtures use `N=16384, r=1, p=1`. The default-cost fixtures use the existing normal vault settings `N=131072, r=8, p=1`. No production cost was reduced. Measurements occurred on a shared Linux host; these small samples describe this exercise, not guaranteed device or browser latency.

| KDF profile | Notes / encrypted records | UTF-8 bundle bytes | Samples | Median restore | Largest measured restore | Median record validation | Sampled restore RSS peak |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Test cost: 16384/1/1 | 1 / 7 | 2,224 | 7 | 14.06 ms | 20.65 ms | 1.17 ms | 74.43 MiB |
| Test cost: 16384/1/1 | 64 / 133 | 70,941 | 7 | 39.55 ms | 55.38 ms | 20.23 ms | 77.55 MiB |
| Normal cost: 131072/8/1 | 1 / 7 | 2,225 | 5 | 577.77 ms | 773.49 ms | 2.48 ms | 201.63 MiB |
| Normal cost: 131072/8/1 | 64 / 133 | 70,942 | 5 | 685.26 ms | 778.03 ms | 26.64 ms | 202.88 MiB |

There were 24 successful measured restores. RSS was sampled every 5 ms and before/after the restore; brief peaks can be missed. The JSON also records the process high-water RSS, which includes fixture creation. Small-sample p95 values equal the sample maxima and should not be interpreted as population tail estimates. No sustained-load or memory-leak claim is made.

Replay artifacts: `portability/profile-restore.mjs` and `portability/profile-{test,default}-{1,64}.json`. Example, after building the pinned package in the documented evidence layout:

```sh
node --expose-gc profile-restore.mjs \
  '{"name":"default-cost-64-notes","noteCount":64,"samples":5,"kdf":{"N":131072,"r":8,"p":1}}'
```

The retained script's imports point to the isolated checkout used for this run. Adjust only those local import paths when replaying from another evidence layout.

## Qualification limits

The port's atomicity, durability and read consistency are host obligations. An in-memory CAS is not a crash-safe storage implementation. A trusted validator can still be incomplete; a no-op validator cannot establish recoverability. V1 has no authenticated whole-bundle manifest, freshness proof or rollback detection. Independent expected identifiers, original-backup retention and chain/journal reconciliation remain required.

Admission limits constrain bundle characters, record count and individual scrypt parameters. They do not guarantee a wall-time budget or a process RSS ceiling. Browser/worker scheduling, device memory and durable storage require their own qualification. Other workers' browser results are separate evidence.

No FHE execution, public network traffic, contract change, wallet signing, protocol activation, live token or funds were involved. Mainnet, production release, complete private settlement and professional cryptographic qualification remain outside these results.
