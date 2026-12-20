# Standard beta D7 smoke — 2026-12-20 UTC

The application paths were unchanged from `586df0b6334cdf511e2a84e7964c4e1a36837b46`. The synthetic W5 lean build came from `59de26f191dcb033a985cdae2dd54b3fc87f03a5`. Its fingerprint was `41be1563ec4b3a726a06ba7535935711fa6e5d0ea1e9c19f9600d689baebfd32` across 20 files. Both scenario records report a clean production scope, zero unknown RPC methods and zero blocked off-origin requests. The runs used Node 22.24.0, Playwright Core 1.64.1 and Chromium 156.0.8078.79 on Linux x64.

| Check | Harness pin | Observed result |
| --- | --- | --- |
| Payer `N1-interrupt-before-hash-tab-closed` | `59de26f191dcb033a985cdae2dd54b3fc87f03a5` | Passed in 54.7 seconds. Two synthetic wallet handoffs overall, including the independent control payment. No invariant violations or harness errors. |
| Seller `M1-pending-then-final-confirm` | `9b9582f831bb8a69eadb5e9672641cc609b09a09` | Passed in 87.5 seconds. One synthetic payment, four completed scans and one explicit seller confirmation. The two seller tabs reached the same final result. No invariant violations or harness errors. |
| Device compatibility lab | `9b9582f831bb8a69eadb5e9672641cc609b09a09` | All 11 checks passed at 1366 × 768 and 320 × 568 in Chromium. The checks included the nine application views and all five browser capability probes. |

The device run used the separately built, unconfigured lean artifact at `59de26f191dcb033a985cdae2dd54b3fc87f03a5`, with snapshot digest `c3075947b59305137a92904a8c5cad4c282a97b8a539c8370c607ffcdd7260d2`. The npm postbuild entry point looks in the default `apps/web/dist` path. The same deployment and bundle checks passed when applied to the independently located snapshot. The lab records desktop Chromium viewport coverage. Native Safari, Edge and physical devices remain untested on this snapshot.

The 55 verifier self-tests and 12 compatibility server tests passed. Two matrix generations produced the same 4,608 dated target rows. The original [#665 summaries and raw evidence](https://github.com/djshellshoxxx/GhostPay/tree/429dc6e4ae4a539c4be5c2c50b97f3e00e2df867/verification/independent-beta/results) retain their own historical source pins. The new detailed run records remain local to the verification workspace.
