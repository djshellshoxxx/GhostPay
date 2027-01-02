# Remaining W4 slow-connection notice

**Retain the optional notice on its historical branch.** The [historical W4 tip](https://github.com/djshellshoxxx/GhostPay/commit/bcbed9b4d14f7efd555b10878ae27f284c185e30) and all existing product branches are intact. #1393 already recovered the Home hash work with revalidation. No slow notice was added to [the comparison main](https://github.com/djshellshoxxx/GhostPay/commit/66e98d093e542c052b468192f437d0d8bc71789a).

## Verification

The [historical component](https://github.com/djshellshoxxx/GhostPay/blob/bcbed9b4d14f7efd555b10878ae27f284c185e30/apps/web/src/components/SlowHint.tsx) starts an eight-second timer when its active flag changes. [Settings](https://github.com/djshellshoxxx/GhostPay/blob/bcbed9b4d14f7efd555b10878ae27f284c185e30/apps/web/src/views/Settings.tsx#L144-L159) can replace a pending test with another test while the flag remains true. The historical test suite covers waiting, completion and reactivation after a gap. A second click without a gap behaves differently.

| Local verification pin | Result |
|---|---|
| `bcbed9b4d14f7efd555b10878ae27f284c185e30` | 19 of 19 original tests passed across both files. |
| `1eecf1c94be4f18254bfe1c97cf167aa1cd20f3b` | Local verification claim only. |
| `a3046d92107f593a8dec0ca46656e15584bdd326` | 19 original tests passed. Both restart examples failed at the assertion one millisecond into the new attempt. |

In each example the rendered app confirmed two mock RPC requests. At a restart after 7,999 ms the original timer fired one millisecond into the second attempt. At 8,000 ms the notice was already visible and stayed visible. The new examples test the interpretation that the threshold describes each test independently. A decision to describe continuous waiting for the same endpoint would need different copy and acceptance criteria. No current-main defect or actual Tor timing is inferred.

The [independent AI review](reviews/w4-restart.md) confirms both failures occurred at the first check after restarting. The later assertions in the new examples were never reached.

## Owner decision

The [current Settings flow](https://github.com/djshellshoxxx/GhostPay/blob/66e98d093e542c052b468192f437d0d8bc71789a/apps/web/src/views/Settings.tsx#L322-L350) aborts and replaces a test independently for each chain and slot. Preserve that behavior, current privacy checks, HTTPS restrictions and a single live status per slot. If the notice is wanted, decide whether it measures the current request or continuous user waiting. For per-request timing, check restarts before and after the threshold, stale responses, completion, unmount and concurrent primary and secondary slots. Reconcile the locale files with #1388 and the active GP-NIGHT copy work. Leave the old unsupported URL wording behind.

[Regression proposal](w4-restart.patch) adds only the two examples to the historical test file. Its SHA-256 is `363ae7ca9c75bc6e2c22e13f3ee8be0e60f61aed6c0450914391bfeaa4eb54c6`. For the historical checkout, install the pinned web and root dependencies and compile their library dependencies from their real package directories. Run `npm exec -w apps/web --offline -- vitest run src/components/SlowHint.test.tsx src/views/Settings.torNetwork.test.tsx --maxWorkers=1 --coverage=false` before and after applying the example patch in isolation. The harness uses jsdom and Vitest fake timers. The initial offline cache lacked one dependency. The first build attempts required compiling the workspace libraries and resolving their physical source directories. These setup errors occurred before tests ran.
