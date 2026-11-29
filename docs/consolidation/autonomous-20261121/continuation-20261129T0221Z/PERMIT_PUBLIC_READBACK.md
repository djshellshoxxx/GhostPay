# Independent public readback — PR #795

**Verified:** [PR #795](https://github.com/djshellshoxxx/GhostPay/pull/795) publishes exactly the approved local composition. Readbacks ran from **2026-11-29T03:02:01Z through 03:02:34Z**.

| Item | Observed identity |
| --- | --- |
| PR and direct branch head | `72a5acf7ac7f91721bcc4d45db59ca22112b7914` |
| Public commit tree | `a8fb2e953776bd128de8c3ce5467e02d9b610899` |
| Approved local commit | `6a90f67fa7c8a4ce5d5ab1ddb50e462d8734d37f` |
| Approved local tree | `a8fb2e953776bd128de8c3ce5467e02d9b610899` |
| Public commit's sole parent | `b2aa38a29fb13fab9c9a7a02c55c2f6c4aa5f754` |
| Public claim tree | `03bd0c18d0174309a38d1a5d9cc8935aed31f861` |
| Equivalent local claim | `2fe0e6c9d7c29377b87900876f9cae88b585b945` |
| Public claim's sole parent and current main | `0934ea094cb1db90293b74d2d1e9d9324e09a883` |

## Independent checks

The PR endpoint reports **open, draft, unmerged**, targeting current `main`, with exactly **three changed files**. The separate direct branch ref returns the same published head as the PR.

The generic Git commit endpoint returns the expected tree and exactly one expected parent. The public claim's tree is identical to the reviewed local claim tree and its sole parent is current main. Public ancestry is therefore `72a5acf7 → b2aa38a2 → 0934ea09`.

The complete public root-tree response is not truncated. Its **26 root entries** match the approved local tree's names, modes, kinds and object IDs exactly. Independently serializing and hashing those local Git tree entries reproduces `a8fb2e953776bd128de8c3ce5467e02d9b610899`. Exact tree identity connects the public publication to the earlier complete-leaf and source-preservation proof.

The qualification at local product commit `1dd5c9b84da89fc4d191980f9ad6199d82d74d27` remains execution provenance for the unchanged tested source. Neither that local commit nor local final `6a90...` is asserted to be an ancestor of the public head; the public publication has its own verified commit identity and parent chain.

## Scope and limits

The earlier independent standards approval applies to this exact public tree. No new execution, source edit, GitHub mutation, lock operation or merge occurred in this readback. No hosted success or release qualification is asserted.

Current main still matches the main whose `AGENTS.md` and stop-work directive were read during the preceding review. All ten excluded products and preservation constraints remain binding. Fresh head/main/ownership checks, hosted gates and the cooperative integration lease remain required before integration.

The coordinator is separately publishing the promised #380 evidence. This record does not claim that evidence publication has already completed.

Machine-readable source URLs, observation timestamps, public objects, local tree entries and all boolean checks are in `PERMIT_PUBLIC_READBACK_PROOF.json`. Earlier reports are unchanged.
