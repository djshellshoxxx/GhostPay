# RAILGUN browser runtime (local chain 31337 only)

This project puts the upstream RAILGUN SDK into its own browser worker. The web app talks to it through a small message
protocol. The SDK and the prover never run in the app page. The recovery words do pass through it: the worker makes them
and sends them to the page once, so that the page can show them, and the page sends them back for an import, a restore or
an address check. A script in the app page can read them at these moments.

Limits, please read them first:

- It works with a local anvil chain (31337) and test tokens only. There is no support for a public network.
- It is experimental and has had no external review.
- It is not an npm workspace. No package and no app build depends on it.
- The build output holds GPL-3.0 and LGPL-3.0 code and circuit files without a known licence. Keep it on your computer
  or in a CI job. See [LICENSE-NOTICE.md](LICENSE-NOTICE.md). The release and Pages workflows must never publish it.
- RAILGUN shields, transfers and withdrawals are visible on chain in part. Deposits and withdrawals show the public
  address, the token and the amount.

## What you need

| What | Where from |
|---|---|
| Node 22 or newer | |
| `forge` and `anvil` 1.8.5 on `PATH` | Foundry. `FORGE_BIN` and `ANVIL_BIN` also work. |
| Upstream contract source and test token | `node scripts/integration/prepare-external-fixtures.mjs` in the repository root. `RG_FIXTURES` names another folder. |
| Dependencies of the qualification harness | `npm ci --ignore-scripts` in `tools/railgun-qualification`. `RG_HARNESS` names another copy. |
| Built packages | `npm run build:libs` in the repository root |
| Chromium | The default is the build that Playwright 1.64.1 pins (156.0.8078.4). `RG_CHROMIUM` names another executable. The recorded runs used Chrome for Testing 159.0.8154.112 through `RG_CHROMIUM`. `RG_BROWSER=firefox` or `webkit` starts another engine of Playwright; `node scripts/railgun/engines.mjs firefox` in the repository root uses it. |

Nothing is skipped when one of these is missing. The command fails and says what is missing.

## Commands

```sh
cd tools/railgun-runtime
npm ci --ignore-scripts      # exact versions from the lockfile
npm run artifacts            # circuit files into .cache, each checked by SHA-256
npm run build                # dist/railgun-runtime, prints the SHA-256 of manifest.json
npm run check                # syntax, exact pins, no console output
npm test                     # Node tests, includes two equal builds
npm run test:coverage
npm run test:browser         # isolation, failures and restarts in Chromium
npm run test:e2e             # deposit, transfer, withdrawal with real proofs, in both header modes, and a full note tree
```

`npm test` needs the shared protocol cases of `packages/settlement-railgun/src/runtime/protocol.vectors.json`.
`RG_PROTOCOL_VECTORS` names another file.

## Use it with the web app on your computer

1. Build the runtime and note the manifest SHA-256.

   ```sh
   npm run build
   ```

2. Build the web app in the repository root with the flag and that value. The build then has a RAILGUN entry in the
   navigation.

   ```sh
   VITE_GHOSTPAY_EXPERIMENTAL_RAILGUN=1 VITE_GHOSTPAY_RAILGUN_RUNTIME_SHA256=<manifest sha256> npm run build -w @ghostpay/web
   ```

3. Start the local chain. It deploys the unchanged upstream contracts and a test token, writes `railgun-local.json` and
   keeps running. `--mint` gives an address test tokens (in base units) and gas money. It can be used more than once.

   ```sh
   npm run stack -- --config ./railgun-local.json --mint 0xYourAddress=1000000000000000000000
   ```

4. Start the server in a second terminal with the anvil address that step 3 printed. It listens on 127.0.0.1:4310.

   ```sh
   npm run serve -- --web ../../apps/web/dist --runtime dist/railgun-runtime --rpc http://127.0.0.1:<port> --config ./railgun-local.json --headers hosting
   ```

5. Open the address that the server printed, in a browser with a wallet extension. Use a test account only.
   - Add a network to the wallet by hand: chain id 31337 and the anvil address of step 3 as RPC address. The app asks the
     wallet to switch to this network, but it does not add it.
   - Connect the account that got the test tokens in step 3 and open the RAILGUN entry.
   - Make the RAILGUN wallet, write down its recovery words, and make a deposit.
   - A payment request needs an invoice for chain 31337. The invoice form of the app does not offer that chain. The section "RAILGUN view" of
     [the web app notes](../../apps/web/DEVIATIONS.md) says how to make one with the CLI.

`--headers none` sends no policy header, like GitHub Pages. `--headers hosting` sends the `_headers` file of the web
build. The runtime page carries its own policy in both cases. The server refuses other hosts, an RPC address that is not
on this computer and every RPC method that could send a transaction.

A new chain needs a new browser profile or a deleted RAILGUN wallet, because the stored notes belong to the old chain.

## How it is built

| File | Job |
|---|---|
| `src/index.html` | Hidden page with the policy: only the own origin, no `eval`, workers only from a Blob |
| `src/host.mjs` | Checks manifest and worker by SHA-256, starts one worker, passes the message port on, ends the worker |
| `src/worker.mjs` | Start order: guards, policy self-check, engine lock, chain and proxy check, store, SDK |
| `src/guards.mjs`, `src/csp.mjs` | Limits `fetch` to the own origin, removes other network functions, lets the worker use only the engine database and the engine lock, proves that the browser enforces exactly the agreed policy |
| `src/protocol.mjs` | Own validator of protocol v1. Every message in and out passes it. |
| `src/dispatcher.mjs` | Order of operations, one heavy operation at a time, first failure ends the runtime |
| `src/store.mjs` | Engine database: AES-GCM records and a sealed manifest in IndexedDB |
| `src/scan.mjs` | Rules for a complete scan: SDK result, head, wallet, and a comparison with the contract |
| `src/engine.mjs`, `src/engine-port.mjs`, `src/prover.mjs`, `src/artifacts.mjs`, `src/rpc.mjs` | SDK, operations, proofs in one thread, circuit files checked by SHA-256 |
| `build.mjs` | One worker file, equal output for equal input. Refuses run-time code loading and foreign input files. |
| `serve/server.mjs`, `serve/local-stack.mjs` | Loopback server, local chain |

## Known limits

- Three circuits are included: 01x02, 02x02 and 03x02 (notes spent x notes made). The SDK takes the smallest notes
  first. A spend that needs more than three notes is refused with `shape-unsupported`.
- A spend of exactly the value of the chosen notes leaves no change. It needs a circuit that is not included, so it is
  refused in the same way. Choose a slightly smaller amount.
- A proof takes about 3 to 10 seconds on a 4-core machine. After a stop in the middle of a proof the browser needs about
  2 seconds until the engine lock is free. This also happens after a reload of the page. A new start waits up to 6 seconds
  for the lock, so `store-locked` for a second open tab also comes after 6 seconds.
- The policy check finds a page or a server with a wrong policy. It does not help against someone who can change the files
  of the page, because that person can also remove the check.
- The worker shares the origin, and so the stored data, with the app. The guards refuse every other database and lock, but
  they run next to the SDK code that they limit. Only a separate origin would be a hard boundary.
- After each scan the stored notes are compared with the contract through the same RPC path. This finds missing logs. It
  does not find a node that gives wrong logs and wrong contract values that fit them.
- The engine database holds at most 50,000 records. Every note of the contract since the creation block of the wallet
  takes about four records when it is an own note and three when it is not, and a spend takes more. So the limit is
  reached at about 12,000 to 16,000 notes. The runtime then ends with `store-full`, and so does every later scan of that
  chain. A full first tree (65,536 notes) does not fit. A contract with a second tree gives `sync-incomplete`.
- When a page deletes the engine database, the delete does not wait for the worker, also not in the middle of a proof. The
  runtime ends with `store-write`, and an open call gives no result. In a proof that end comes only when the proof is
  done, about 5 seconds later for three notes on a 4-core machine.
- The engine database also holds the wallet with its encrypted recovery words. After a delete the wallet is gone from
  this browser. A start makes an empty database without a wallet, and a scan alone brings nothing back: the recovery
  words have to be imported first. Without them the private balance is lost.
- The proof check in the worker uses the same code as the prover. The independent checks are in the settlement provider.

## Latest full run

2026-12-31, commit `b902e741c4170af8f7dfc26ea47ff6bec41494bb`, Node 22.24.0, anvil 1.8.5, Chrome for Testing
159.0.8154.112 through `RG_CHROMIUM` (the Chromium of Playwright 1.64.1 is 156.0.8078.4), 4 vCPU at 2.10 GHz:

| Command | Result |
|---|---|
| `npm run test:coverage` (the tests of `npm test`) | 133 passed, 0 failed, 0 skipped. Line coverage of all files 99.63 % |
| `npm run test:browser` | 27 passed, 0 failed, 0 skipped |
| `npm run test:e2e` | 6 passed, 0 failed, 0 skipped. The four proofs of RT-W03 took 3.2 to 4.2 seconds in the browser |
| `npm run build`, twice | equal files, manifest SHA-256 `c537987f0910529e5395c8c764d008d636ccb972d0b00e597073174126d43ad4` |

After the change of the store in `c9eba4601` (D7 in [DEVIATIONS.md](DEVIATIONS.md)) the same commands gave 134, 27 and 6 passed, and the
manifest SHA-256 `62eec9d9ac665f41135d0f87cb8a1e4c0af8329347b223901c77328776c39999`. The coverage was not measured again.

Differences from the design and from upstream: [DEVIATIONS.md](DEVIATIONS.md). Licences: [NOTICE.md](NOTICE.md).
