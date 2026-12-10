# Qualification follow-up

## Merged archival record

Main `f0706d1b2abf710273f16cd1fa333c718a2c1cc3` has the exact reviewed tree `6fa049d572b58c644d8223e6913b376ca84f1a55` from [#962](https://github.com/djshellshoxxx/GhostPay/pull/962). After the merge, GitHub still reported all fourteen historical PRs closed without merge. A fresh remote Git read matched all fourteen original source refs and all thirty-four frozen archive refs. Both the original Dependabot branch for #87 and its preservation ref pointed to `1ef810954e9537064c6250e7f2f5a00953f17495`. At this checkpoint the [post-merge main workflow](https://github.com/djshellshoxxx/GhostPay/actions/runs/48504828747) still had pending jobs.

## Current PRs

| PR | Verified evidence | Remaining gate |
|---|---|---|
| [#961](https://github.com/djshellshoxxx/GhostPay/pull/961#issuecomment-7580195379) | Actual GitHub merge `e83e290f66b49f0fb4f22f871efaebd05d189605`, tree `8e098befca8b59cf40b7a6ac7b32cb0ce8ff51bd`. Local package build, typecheck, lint and all 150 tests passed on that checkout, including 10,000 seeded cases. [Hosted beta acceptance](https://github.com/djshellshoxxx/GhostPay/actions/runs/48505037773/job/149008666742) passed three browser cases. | Complete the remaining hosted checks and revalidate the tree and ownership before merge. |
| [#965](https://github.com/djshellshoxxx/GhostPay/pull/965#issuecomment-7580297973) | Actual GitHub merge `b05a15804cadd62a0b5af1b78d726cc219c89ce7`, tree `9008f317948f5e984487f77b0c032a8677c55776`. The [canonical lean build](https://github.com/djshellshoxxx/GhostPay/actions/runs/48505518568/job/149010274160) passed typecheck, bundle and site verification. The exclusion check covered 384 rendered modules and 18 site files; the demo artifact disabled payments on every chain. Three [browser acceptance cases](https://github.com/djshellshoxxx/GhostPay/actions/runs/48505518510/job/149010274123) passed. | Complete the remaining hosted checks and revalidate the tree and ownership before merge. |

## Fee and browser crash donor

The existing two-test donor `af949058e6449e837c19b47fb4d4afd518f434d8` staged cleanly on `bc5382a2dcc93f2a1680101774b7a9ba5e687ae0` as tree `d3ed7aee2f6587693f6e31348b7c5a0e18f53899`. This is a staged Git tree. It has no published merge commit. The production files are unchanged.

- Row 9 used the repository-pinned Foundry v1.8.5 (`51a52c59cffd940f76eddd0b4bb1791aa4b5ac7f`) and solc 0.8.28. Both were verified against published checksums; the 117-file contract build ran offline. The sweep test passed 5/5 with `REQUIRE_ANVIL=1`. The same-node control included positive and negative L1 fee cases. Anvil charged the measured L1 fee; the operator fee was quoted by a fixture. Public OP testnet and real operator-fee coverage remain open. The existing [C12 owner was contacted](https://github.com/djshellshoxxx/GhostPay/pull/920#issuecomment-7580373232) before selecting the shared tracker or integration lane.
- Row 10 on local Chromium 158.0.8127.0 remains unqualified. The saved-vault and mid-write cases each passed three isolated repeats; the latest combined run passed **0/3**. Two tests reported a crashed target without an established cause. For the third test, the persistent Chromium process reported repeated GPU-process exits and terminated with SIGTRAP. The sandbox required a temporary alternative loopback port and the direct-sweep case mocked the transaction network with nonce zero. Re-run the unchanged combined suite in a stable native Chromium environment on its supported port. A pending real-node replacement with nonce one remains separately unqualified. No changes were made to the candidate branch or the shared tracker.
