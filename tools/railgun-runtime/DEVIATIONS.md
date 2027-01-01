# Deviations

Differences from the design of this runtime, from upstream and from the qualification harness. Each one says what follows.

## SDK

| # | What differs | Why | What follows |
|---|---|---|---|
| S1 | The shield key is 32 random bytes. The SDK documents a key made from a signature of the public wallet. | The engine uses this key only to encrypt the note random to the receiver and to let the sender find the receiver again. A signature would need a prompt that the app wallet code does not support, inside the 30 s limit of the provider. The harness keeps the upstream way. | Nothing is lost, because a deposit goes to the own address only and the wallet finds the note with its viewing key. Another recipient is refused. |
| S2 | `NETWORK_CONFIG.Hardhat.supportsV3` is `false` and `deploymentBlock` is the one of the boot message. | The local chain has no V3 contracts. | V3 is not used. The proxy must equal the address in the SDK table, else `proxy-mismatch`. |
| S3 | The quick-sync functions of the engine return nothing. The quick-sync modules, the GraphQL clients and `@graphql-mesh/runtime` are a stub that throws. | No request may go to an indexer. | Every scan reads the logs from the own RPC path. The build fails when the address of a RAILGUN indexer is in the bundle. |
| S4 | Own circuit file source in place of the SDK artifact store and its `overrideArtifact`. | The SDK does not check a file again after the first load, and it wraps the error. | Each use is hashed. `engine.artifacts` answers only for files that the latest proof has loaded. |
| S5 | The runtime learns the circuit shape when the SDK asks for the file, not before the first SDK call. | Only the SDK knows which notes it will spend. | `shape-unsupported` comes from the gas estimate, before a proof and before a transaction exists. |
| S6 | `function-bind` loses its fallback for engines without `Function.prototype.bind`. | The fallback makes code from text. | None in a browser that can run this. |
| S7 | Both SDK wasm files are inside the worker file. | One file has one hash. | No second request at start. |
| S8 | `eval(a,b){` as a method name passes the build check. | ffjavascript has a method with this name. | A call of the global `eval` still fails the build, and the page policy refuses it. |
| S9 | The gas estimate of a deposit is always the fixed 1,000,000, so the limit is 1,200,000. The harness simulates when the allowance is there. | The message carries no sender address for a deposit estimate. | The shown maximum fee is higher than the real one. The unused part is not charged. |
| S10 | A gas estimate for a spend is used again for five minutes for the same operation, while a new estimate is at most 10 percent higher. | The SDK estimate differs by a few gas between calls. A review must see the same limit as the confirmation. | Fee caps are always read again. A clearly higher estimate replaces the old one, for example when notes of other people fill a part of the note tree (W5-LEADS-1). The payment then stops before the proof, because its terms changed, and the next review shows the new limit. |
| S11 | After a scan the tree number, the number of notes and the root are compared with the contract at the scanned block, and each unspent note with its `nullifiers` entry. | The SDK takes a log answer that is too short for a complete one. It moves its start block on and never asks for the missing logs again. | A difference gives another try and then `sync-incomplete`. After any failed try the next one starts at the last stored note. A missing spend needs a full rescan, which deletes the stored notes first and is finished by the next worker if this one ends. Each sync and each estimate makes 3 more calls and one for each unspent note. |
| S12 | A contract with a second tree always gives `sync-incomplete`. | The contract tells the size of its newest tree only, so missing notes of an older tree would not be found. | A full first tree cannot be reached either: it has 65,536 notes, a note takes three to four records, and the store holds at most 50,000. At about 12,000 to 16,000 notes the runtime ends with `store-full`. A local test chain does not get there. |

## Store

| # | What differs | Why | What follows |
|---|---|---|---|
| D1 | The vault id in the associated data is the empty text. | The worker does not know the vault id. | The store key is already derived from the vault id, so a record of another vault does not open. |
| D2 | A complete older copy of the engine database opens. | It holds only data that the chain gives again. The rollback check is in the app vault. | The next sync brings it up to date. A spend with an old view fails on chain or in the checks of the provider. |
| D3 | Sizes, counts and write times of the records are visible to someone who can read the browser profile. | Records are sealed one by one. | Documented, not hidden. |
| D4 | The seed text and the decrypted notes are JavaScript strings and maps in the worker while it runs. | The SDK works that way. Strings cannot be overwritten. | Buffers are overwritten. The rest goes away when the worker ends. |
| D5 | When another page deletes the database, the worker closes it and ends with `store-write`. | The design does not name this case. Without it a wipe by the app waits until the worker ends. | The delete takes a few milliseconds. The wallet record is in the same database, so the recovery words must be imported again afterwards. |
| D6 | A proof runs without a connection to the database. After it the worker opens the database again and compares the manifest. | The proof blocks the only thread for up to about 5 s here, longer on a slower computer. No `versionchange` event is heard in that time, and the app gives up a delete after 5 s. | A delete in a proof takes a few milliseconds too. The proof still runs to its end. Until then the notes stay in memory and the engine lock is taken, so a start in another tab can get `store-locked`. Then the open call gets `store-write` in place of a transaction. A database with other content gives `store-corrupt`. The app should end the runtime at once when its own vault is deleted. |
| D7 | Crypto work that the browser did not finish gives `store-write`, not `store-corrupt`. | It says nothing about the data, and the app offers to delete a damaged store. | The runtime can be started again. Chromium and WebKit may use the same error name for wrong data and for unfinished work. Then the answer is still `store-corrupt`. |

## Protocol and start

| # | What differs | Why | What follows |
|---|---|---|---|
| P1 | `wallet.wipe` also works in a worker that was not booted. | A corrupt store cannot be booted, and it must be possible to delete it. | It waits for the self-check and takes the engine lock first. Afterwards the worker answers `not-booted`. |
| P2 | The self-check starts when the port arrives, not at boot. | A failure should be known early. | `boot` waits for it. Without a pass there is no chain request and no database. |
| P3 | A refused request of any code in the worker ends the runtime with `egress-refused`. So does a try to use another database or another lock than the ones of the engine. | Such a try is a sign of changed code. | The app has to start a new worker. |
| P4 | A transfer to the own private address is refused with `recipient-refused`. | It would cost gas and change nothing. The output roles would also be unclear. | Notes cannot be merged by a transfer to oneself. |
| P5 | `restore.scan` below the creation block of the stored wallet gives `wallet-mismatch`. | The engine keeps the start position of a wallet. | Wipe and import again with a lower block. |
| P6 | The self-check also compares the text of the enforced policy with the agreed one. The design asks only for the `eval` and `fetch` probes. | A probe cannot find one more allowed host in `script-src` or `connect-src`. The guards cannot stop `import()`, only the policy can. | Any other source or directive gives `csp-not-enforced`. Only `frame-ancestors` may be added. A browser that does not report the text of the policy is refused as well. |
| P7 | A policy that is weaker only in the page, while the server sends the full policy as a header, passes the self-check. | The browser enforces both together. | None. |
| P8 | The start waits up to 6 s for the engine lock. The design refuses at once. | A worker that is stopped in a proof holds the lock for about 2 s, and after a reload of the page nobody can wait for it. | `boot` and `wallet.wipe` can take 6 s longer. A second open runtime gets `store-locked` after that time. |
| P9 | `restore.localState` gives the block of the last scan that passed all checks. | The block of the SDK also moves on after a short log answer. | After a scan that was stopped or failed it gives the scan before that, or null. `checkpoint` events only say what is on disk. The engine still uses what it has stored. |

## Accepted limits

- The worker shares the origin, and so the stored data, with the app. The guards let it open and delete only the engine
  database and take only the engine lock, and they remove the other storage functions (W4-RUNTIME-01). No browser policy
  enforces this. The guards run in the same realm as the SDK, so they are a second layer against faulty or changed SDK
  code, not a hard boundary. Only a separate origin for the runtime would be one.
- The seed exists as text in the worker while a wallet is made, imported or derived.
- A worker cannot stop an SDK call. The app ends the whole worker to cancel.
- The comparison after a scan uses the same node as the scan. It finds missing logs, not a node that lies in both answers.
- The runtime is untrusted for transactions. The settlement provider checks calldata, notes, proof and chain state.
- One worker makes the proof in one thread. The page policy and the guards refuse nested workers.
