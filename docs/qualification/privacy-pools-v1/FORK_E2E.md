# Privacy Pools V1: end-to-end run on a Sepolia fork

Testnet only, experimental and unaudited. This run uses the upstream 0xbow contracts already deployed on Sepolia and GhostPay's own adapter, proving code and recovery code. It runs on a local anvil fork. No public transaction was sent and nothing was posted to a live relayer.

Scope and decisions: [DESIGN.md](DESIGN.md). Contract provenance: [PROVENANCE.md](PROVENANCE.md). Full output: [evidence-fork-e2e-2026-12-30.json](evidence-fork-e2e-2026-12-30.json).

## Result

On 2026-12-30 all 24 steps passed with 22 fork transactions, in under 3 minutes on the build machine.

| Item | Value |
| --- | --- |
| Commit run | `987270c4830c70c0497c992ceb75f3f23f035570` |
| Fork block | `12441510` (`0x7b4393d22482c19085fdb3a60db2f2df0b1e824a0b786da6b5a3f6f3e768cea4`) |
| Fork RPC | `sepolia.drpc.org` |
| Tools | anvil 1.8.5 (hardfork Amsterdam), Node 22.24.0 |
| Circuit files | the six upstream files, digests equal to the manifest |

One thing needs attention before anyone relies on relayed exits. See [relay gas](#relay-gas-and-the-upstream-relayer).

## Run it

From the repository root, after `npm ci && npm run build:libs`:

Terminal (bash):

```bash
node scripts/privacy-pools/stage-artifacts.mjs /tmp/pp-v1 --from <privacy-pools-core at 6f82c0b>
node scripts/privacy-pools/sepolia-fork-e2e.mjs --artifacts /tmp/pp-v1/pp-artifacts --out /tmp/pp-v1/evidence.json
node --test scripts/privacy-pools/fork-e2e/standins.test.mjs
```

Options: `--anvil <bin>` (or `ANVIL_BIN`), `--fork-url <url>` (or `PP_FORK_URL`), `--fork-block <n>`. Behind an HTTPS proxy, set `NODE_USE_ENV_PROXY=1`. The exit code is 0 for a pass, 1 for a failed step and 2 if the run could not start.

The fork RPC has to serve state for past blocks. `ethereum-sepolia-rpc.publicnode.com` prunes it, so the default is drpc. anvil gets the URL on its command line, so don't use a URL with a key you mind showing to other local users.

## What is real and what is simulated

Real: the deployed Entrypoint, ETH and USDC pools and verifiers, the circuit files, the proofs, `PrivacyPoolsSession`, the adapter, the SDK-backed crypto, the encrypted vault and backup code.

Simulated, on the fork only:

- **Money.** ETH through `anvil_setBalance`, USDC by writing the token's balance slot. All keys are made per run.
- **ASP.** A local stand-in serves `mt-leaves` and `events`. It starts from the live test ASP's public lists, read whole with GET requests (events in pages of 500), with the leaf lists cut back to match the roots at the fork block, and adds the deposits made on the fork.
- **ASP postman.** The harness impersonates the real role holder and calls `updateRoot`.
- **Relayer.** A local stand-in answers `details`, `quote` and `request` in the upstream shape, and submits `Entrypoint.relay` itself. Fees are 10 bps and 50 bps.

The adapter gets a closed network transport. Any other host is refused and recorded; the run recorded none.

## Steps

| Step | What was checked |
| --- | --- |
| Preflight | Implementation slot equals the pin, artifact digests equal the manifest, both pool scopes, ASP set root equals `latestRoot()` |
| Backup gate (D5) | Deposit refused before a verified backup; wrong passphrase and tampered file rejected |
| Deposits | 0.01, 0.005, 0.006, 0.007 and 0.003 ETH, 25 and 12 USDC, each from a fresh address. 1% vetting fee credited as expected, plan can't be reused, exact USDC approval |
| Interrupted deposit | Page dies after broadcast; after a restart, `reconcile` confirms it. One transaction, second deposit refused meanwhile |
| Before approval | Relayed exit refused, also when the list shows the label but the root isn't on chain yet. No relay request |
| Bad quotes | 150 bps over the pool cap (ETH) and over GhostPay's cap (USDC), substituted recipient, expired commitment |
| Approval | Postman publishes a root; a stranger's `updateRoot` reverts; review status reads approved or declined |
| Relayed exits | ETH and USDC arrive at fresh addresses net of the fee, nullifier spent, replay reverts with `NullifierAlreadySpent` |
| Interrupted exit | Request lost: stays open, a second exit is refused, nothing resent. Answer lost: `reconcile` marks it exited from the chain |
| Relayer gas refusal | Clean refusal, note unspent, no open attempt, ragequit still offered |
| Ragequit | Declined ETH and USDC deposits return to the depositor. A stranger gets `OnlyOriginalDepositor`; interrupted ragequit reconciles after restart |
| Backup restore | Restores only into an empty store; the restored note exits; the original vault then sees it spent |
| Log-free recovery | From the root seed, the ASP's public lists and contract reads: all eight notes and their states, zero log or receipt reads, one recovered note exits, next deposit uses a new precommitment |
| Upgrade guard (D4, D9) | With the proxy pointed at a copy of the implementation: deposit and relayed exit refused, ragequit succeeds |
| Third parties (D6) | The ASP was asked only for `mt-leaves` and `events`; no scan of history before the fork |

## Gas and time

From the recorded run. Gas moves by a few dozen units between runs because keys and proofs are fresh each time.

| Transaction | Gas used |
| --- | --- |
| ETH deposit | 730,163 to 747,912 |
| USDC `approve` | 137,745 to 137,769 |
| USDC deposit | 727,191 to 744,963 |
| `updateRoot` | 591,069 |
| `relay` (ETH and USDC) | 1,007,002 to 1,020,244 |
| `ragequit` ETH | 364,416 to 364,440 |
| `ragequit` USDC | 494,727 |

Withdrawal proofs took 3.8 to 4.8 s and ragequit proofs 0.23 to 0.28 s, in Node on the build machine. That says nothing about a phone or a browser.

## Relay gas and the upstream relayer

The gas estimate for `relay` to a fresh address was 1,039,285 to 1,048,300. The upstream relayer at `6f82c0b` (`packages/relayer/src/providers/sdk.provider.ts`) adds 20% and refuses above 1,200,000. That gives 1,247,142 to 1,257,960, so **this relayer code would refuse every relay in this run** with `RELAY_GAS_TOO_HIGH`. The same code prices its fee quote at 650,000 gas.

What we don't know: which version and limit the public testnet relayers run, and whether real Sepolia relays cost the same as on the fork. We did not post to them and did not compare with real relay receipts.

If both do, GhostPay reports it cleanly and the note stays spendable, but the only other exit it offers is ragequit, which publicly returns the funds to the depositing address. Check this with one owner-approved testnet relay before offering relayed exits.

## Not covered

- A live relayer's `request` endpoint, its signature check on the fee commitment, and real ASP review timing.
- Proving and storage in a browser (acceptance check 7).
- From acceptance check 3: unknown chain, unverified manifest, code-hash mismatch, artifact digest mismatch and unknown state root are left to the package tests.
- The live lists are cut back to the fork block's roots. If the ASP ever removes or reorders old labels, the default block stops matching and a newer `--fork-block` is needed.
- The stand-in tests run in the qualification workflow (`Fork stand-in rules`).
