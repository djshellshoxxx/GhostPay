# Deviations

Differences from the design of this runtime, from upstream and from the qualification harness. Each one says what follows.

## SDK

| # | What differs | Why | What follows |
|---|---|---|---|
| S1 | The shield key is 32 random bytes. The SDK documents a key made from a signature of the public wallet. | The engine uses this key only to encrypt the note random to the receiver and to let the sender find the receiver again. A signature would need a prompt that the app wallet code does not support, inside the 30 s limit of the provider. The harness keeps the upstream way. | Nothing is lost, because a deposit goes to the own address only and the wallet finds the note with its viewing key. Another recipient is refused. |
| S2 | `NETWORK_CONFIG.Hardhat.supportsV3` is `false` and `deploymentBlock` is the one of the boot message. | The local chain has no V3 contracts. | V3 is not used. The proxy must equal the address in the SDK table, else `proxy-mismatch`. |
| S3 | The quick-sync functions of the engine return nothing. The GraphQL clients and `@graphql-mesh/runtime` are a stub that throws. | No request may go to an indexer. | Every scan reads the logs from the own RPC path. |
| S4 | Own circuit file source in place of the SDK artifact store and its `overrideArtifact`. | The SDK does not check a file again after the first load, and it wraps the error. | Each use is hashed. `engine.artifacts` answers only for files that the latest proof has loaded. |
| S5 | The runtime learns the circuit shape when the SDK asks for the file, not before the first SDK call. | Only the SDK knows which notes it will spend. | `shape-unsupported` comes from the gas estimate, before a proof and before a transaction exists. |
| S6 | `function-bind` loses its fallback for engines without `Function.prototype.bind`. | The fallback makes code from text. | None in a browser that can run this. |
| S7 | Both SDK wasm files are inside the worker file. | One file has one hash. | No second request at start. |
| S8 | `eval(a,b){` as a method name passes the build check. | ffjavascript has a method with this name. | A call of the global `eval` still fails the build, and the page policy refuses it. |
| S9 | The gas estimate of a deposit is always the fixed 1,000,000, so the limit is 1,200,000. The harness simulates when the allowance is there. | The message carries no sender address for a deposit estimate. | The shown maximum fee is higher than the real one. The unused part is not charged. |
| S10 | A gas estimate for a spend is used again for five minutes for the same operation. | The SDK estimate differs by a few gas between calls. A review must see the same limit as the confirmation. | Fee caps are always read again. |

## Store

| # | What differs | Why | What follows |
|---|---|---|---|
| D1 | The vault id in the associated data is the empty text. | The worker does not know the vault id. | The store key is already derived from the vault id, so a record of another vault does not open. |
| D2 | A complete older copy of the engine database opens. | It holds only data that the chain gives again. The rollback check is in the app vault. | The next sync brings it up to date. A spend with an old view fails on chain or in the checks of the provider. |
| D3 | Sizes, counts and write times of the records are visible to someone who can read the browser profile. | Records are sealed one by one. | Documented, not hidden. |
| D4 | The seed text and the decrypted notes are JavaScript strings and maps in the worker while it runs. | The SDK works that way. Strings cannot be overwritten. | Buffers are overwritten. The rest goes away when the worker ends. |

## Protocol and start

| # | What differs | Why | What follows |
|---|---|---|---|
| P1 | `wallet.wipe` also works in a worker that was not booted. | A corrupt store cannot be booted, and it must be possible to delete it. | It waits for the self-check and takes the engine lock first. Afterwards the worker answers `not-booted`. |
| P2 | The self-check starts when the port arrives, not at boot. | A failure should be known early. | `boot` waits for it. Without a pass there is no chain request and no database. |
| P3 | A refused request of any code in the worker ends the runtime with `egress-refused`. | Such a try is a sign of changed code. | The app has to start a new worker. |
| P4 | A transfer to the own private address is refused with `recipient-refused`. | It would cost gas and change nothing. The output roles would also be unclear. | Notes cannot be merged by a transfer to oneself. |
| P5 | `restore.scan` below the creation block of the stored wallet gives `wallet-mismatch`. | The engine keeps the start position of a wallet. | Wipe and import again with a lower block. |
| P6 | A policy that is weaker only in the page, while the server sends the full policy as a header, passes the self-check. | The browser enforces both together. | None. |

## Accepted limits

- The seed exists as text in the worker while a wallet is made, imported or derived.
- A worker cannot stop an SDK call. The app ends the whole worker to cancel.
- The runtime is untrusted for transactions. The settlement provider checks calldata, notes, proof and chain state.
- One worker makes the proof in one thread. The page policy and the guards refuse nested workers.
