# #761 public-source verification addendum

Checked independently at **2026-11-29 02:45:30 UTC**. This additive record extends `SPEC_REVIEW_761.md`; the original review remains unchanged.

The live GitHub PR endpoint identifies #761 as open, ready, unmerged, at **`be1eb6cf0e2b097f6430c83bfcc3dc3ce5045764`**. The Git commit endpoint independently returns:

- Tree: **`e8e52390e112ce80d098765229658e95ad40f566`**.
- Ordered first parent: `c5a4e07ce7129a525f857d7c5a4e35c44b92422e`.
- Ordered second parent: `0934ea094cb1db90293b74d2d1e9d9324e09a883`.

A fresh local `git show -s --format=%H%n%T%n%P 64ff0ff375a3ce1ca927cfcf28a6bee7038d4873` returns the **identical tree and ordered parents**. The public source therefore matches the full tree approved by the specification/scope review, despite its distinct publication commit ID. The main ref was independently re-read at `0934ea094cb1db90293b74d2d1e9d9324e09a883`.

**The source/scope approval applies to the published tree.** No new product behavior, tests or approval are inferred from publication. The root reports newly queued CI `46217032408`, Pages `46217032485`, Beta `46217032403`, Hosting `46217032456` and CodeQL `46217029575`; this addendum did not poll or certify those runs. Normal current-head gates, ownership and lease coordination still apply. No remote mutation or lease action was performed by this reviewer.

Public sources: [published commit](https://github.com/djshellshoxxx/GhostPay/commit/be1eb6cf0e2b097f6430c83bfcc3dc3ce5045764) and [PR #761](https://github.com/djshellshoxxx/GhostPay/pull/761). Raw generic REST results are retained in `spec761/761_public_commit.json`, `spec761/761_public_pr.json` and `spec761/761_public_main_ref.json`.
