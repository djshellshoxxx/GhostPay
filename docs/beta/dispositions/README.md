# Standard beta source dispositions

The first December 20 snapshot contains 1,186 advertised branch heads and 262 open pull requests, including 206 drafts. Main was `d428dffc57472149bf64bfced016965a972e3b7a`. The original comparison candidate was [#1033 at `c10dc9d4`](https://github.com/djshellshoxxx/GhostPay/commit/c10dc9d423a8a741b0d94a008e3942a7bfa1242c). The machine-readable [snapshot](snapshot.json) identifies the tree used for each comparison. [Continuation observations](continuation.json) pin later source changes separately from the captured heads. Original source refs, archived products, patches and dated qualification evidence remain preserved.

## Index

| File | Contents |
| --- | --- |
| [Check runs and commit statuses](CHECKS.md) | Paginated GitHub reads for all 1,144 distinct commits in the second capture. |
| [Snapshot](snapshot.json) | Source pins, input and output digests, scope, row counts and path-state columns. |
| [Branches](branches.jsonl) | One row per advertised `refs/heads/` head. Includes the exact open PR aliases, plus any same-named open PR whose head differs. |
| [Open pull requests](pull-requests.jsonl) | One row per open PR head. Includes the advertised head, draft state, title, base ref and captured base tip. |
| [Composition history](composition-history.json) | 41 merge events and four reverts in #1032, and 24 merge events in #991. Each merge points to the second-parent range and the effective first-parent tree change. |
| [Path deltas](path-deltas.jsonl.gz) | Gzip-compressed JSON Lines. The first line is a zero-indexed `path_states` array. Subsequent lines associate a range ID and its exact endpoints with indexes into that array. |
| [Continuation observations](continuation.json) | Follow-up ports and remaining scope through integration commit `4600906d7`, with later ref observations pinned separately. |
| [Second capture delta](snapshot-delta-20261220.json) | Both source snapshot counts and the exact branch and PR rows that changed by 17:26 UTC. |

### Reading a disposition

- `incorporated` means the candidate represents the compared source delta, an earlier head is already ancestral with no donor delta from its base, or a named reviewed objective is present. Read the `basis` and any `note` for the applicable limit.
- `partially-recovered` means some compared source paths are present, or a known rewrite implements a named part of the donor. Remaining source, tests, CI and historical evidence stay pinned.
- `superseded` means the compared tree equals its base or a named successor or current owner record replaces the proposal. A successor can leave donor-specific evidence on its original ref.
- `deferred` covers owner-excluded or dormant product work, historical qualifications, and separately authorized optional work. It creates no current beta release obligation.
- `blocked` means the source is held for a named authority, overlap, stale test or unresolved source comparison. Whole-PR mergeability, CI, authority and product acceptance have separate evidence.
- `still-needed` applies to a specifically identified release prerequisite or narrow authorized residual. See the continuation observations. A donor can be partially recovered with a separate follow-up still needed.

## Current base and source delta

The [17:50 UTC refresh](main-refresh-20261220.json) found 1,187 branches and 262 open PRs. Only main and the integration lock moved since the second capture. GitHub records [#1034](https://github.com/djshellshoxxx/GhostPay/pull/1034) merged into main at `26af5911131e6596b074e5ee185f1c7f39799374`. The file routes reviews but main still reported `protected: false` with no effective rules. Generation 91 was released. The clean tree preview adds only `.github/CODEOWNERS` and the work claim. No other open PR row changed. Preserve the original path comparisons against the earlier base.

The [continuation](continuation.json) gives later W1 and W3 selections and the two operator runbooks. Encrypted journal imports retain the same strict byte requirements in Pay and the offline reader. Pending owner and operator work is recorded in the [completion tracker](../CORE_BETA_COMPLETION_TRACKER.md).

## Second capture and integrated source

The second capture found 1,187 advertised branches and 263 open PRs. Two branch heads moved and one branch was added. #819 changed head and title, and #1034 opened. Main and all 34 owner-frozen snapshots matched the first capture. The original path and composition files continue to describe #1033 at `c10dc9d4`. The second capture delta updates ref observations only, while the continuation record separately attributes source changes through `4600906d7`. [Second capture delta](snapshot-delta-20261220.json)

| Scope | Integrated result |
| --- | --- |
| #818 encrypted scan state | `06b6d658c` and `599d0acf4` add authenticated v5 state, historical rechecks and guarded writes. The authorized v1–v4 bookmark purge and explicit storage-refusal session-only mode are present. `b9dbf5f7` adds the session-only browser cases. The Firefox and Tor Browser storage-refusal journey has a separate evidence requirement. |
| D3 wallet journal | `d70f1ea32` refuses visible duplicate attempts before provider contact or wallet disclosure. `a72ef3cc9` adds copy-health diagnostics without exposing activity records. #822 remains superseded by #818. |
| Tor W4 transaction handoff | `a4c5f1f86` excludes raw transaction submission from RPC retries while retaining the unknown result. Separate read retry and network UX work stays on its donor. |
| D11d backup and wallet regressions | `a3176d192` brings in both browser regressions. `b3e96f0d8` updates the master-backup interruption test for the current scheduling path. |
| D7 local tooling | The trimmed #665 verifier and #790 local lab are present. Their source-pinned smoke summary covers two verifier scenarios and Chromium layout. Native-product and physical-device coverage remain separate. |
| #1029 SDK and #780 experience | `0e5e3291d` adds bounded response streaming and cancellation for existing self-hosted Merchant API calls. `c1e795985` restores invalid-field focus and an independent test of the selected secondary RPC. |
| #773 recovery recognition | `cf7c0f1a7`, a separately observed descendant, adds the file picker and recognition before credential entry. Its source and fixture changes are outside the `4600906d7` comparison. |
| Later browser and keyboard safeguards | `1aef9be42` checks independent Chromium renderers in the stale checkpoint regression. `181e65145` gives safe seller-key confirmation controls initial focus and exercises Escape and unlock. |

At the second capture, #1034 proposed CODEOWNERS routing from #1002. Repository owners still need to establish protected review on main and resolve #819 against the original Mythril evidence. The newer diagnostic text, prior advisory comparison and current required checks each have separate source pins. [Continuation observations](continuation.json)

## How to verify a row

Branch deltas are relative to main. PR deltas are relative to the pinned base ref, so a child such as #947 or #986 does not inherit its parent's proposed work into its own row. The comparison uses `git merge-base --all <base-tip> <head>`. For 151 branch-only heads, `incremental_range` additionally isolates the branch above a nearby published first-parent ancestor. The scan checks at most 64 ancestors. The ancestor retains its own row and disposition. This distinguishes branches that add only qualification or handoff material from the source they inherit. When several best bases exist, `merge_base` is the lexicographically first common SHA and `other_merge_bases` lists the others. Those rows are held for review unless a named source or owner disposition resolves them. For the three unrelated branch histories, `merge_base` is null and the listed paths describe the separate tree. The original `gh-pages`, tracker and coordination refs should be read in that context.

`git diff --raw --no-abbrev --no-renames <merge-base> <head>` reproduces a range's source paths. `git ls-tree -r <comparison-target>` supplies the candidate's file mode and object ID. Renames appear as a deletion and an addition. Equal changed modes and object IDs are `equal`. Candidate paths matching the comparison base are `at-base`. Other regular-file triples with the same mode use Git's three-way text merge, with the candidate blob as ours, the base blob as the ancestor and the donor blob as theirs.

| Path evidence | Meaning |
| --- | --- |
| `equal` | The candidate path exactly matches the donor tree, including mode. |
| `at-base` | The candidate path exactly matches the comparison base. |
| `text-absorbed` | Applying the donor's three-way text delta yields the same candidate blob. |
| `text-adds` | The three-way merge is clean and yields different content. |
| `conflict` | Git reports overlapping text changes. |
| `structural` | File addition, deletion or mode/type change with a different candidate state. |
| `unmerged-size`, `unmerged-binary` | Regular-file text comparison is unavailable under the two-megabyte limit or Git declines to merge the file as text. |

Zero modes and zero object IDs represent absent paths. `scope_hint` is a changed-path signal for triage. It does not make a file independently safe to copy. In particular, an inherited stopped path does not establish that a mixed source is a stopped-feature-only branch. Claims and handoff files remain in the evidence even when excluded from the automatic substantive-path count. Held rows identify an owner boundary or show the specific path conflicts or unported entries driving the hold. A clean text merge, shared path, commit reachability or whole-file difference alone does not establish product behavior or a new failure. [Current owner boundaries](../../ai/STOP_WORK_20261125.md) and the [December scope update](../../ai/OWNER_SCOPE_20261215_PPV2_HOLD.md) control all ports.

## Partial ports and reverts

[#1032](https://github.com/djshellshoxxx/GhostPay/pull/1032) is pinned at `11c368763e49c9d1298aab388e433ff5baf5c3db`. Its four reverted donor merges remain in ancestry, so their reachability does not establish presence in its final tree or in #1033. The following source review uses the original #1033 tree and records any later focused continuation separately.

| PR | Merge → revert in #1032 | Original #1033 disposition |
| --- | --- | --- |
| #920 | `39dfbdd39` → `0e757a917` | Exact destination scope and OP fee reserve. Adapted sweep journal and browser coverage. The obsolete backup-gate fixture and whole tombstone proposal stay on the donor. |
| #943 | `a08f1c60e` → `6b50441cc` | The 94-path qualification range stays on the donor. The stale optical test assumed one header read where current main reads twice. |
| #955 | `ae561af02` → `3752c2c61` | `328099e67` ports the canonical wallet-block recheck and implausible-height refusal while retaining current reorg/pending behavior. The independent finality library and donor model remain out. |
| #981 | `f06722cfb` → `9989e5939` | The original #1033 did not carry the donor's different attempt-status oracle and 17-path model update. Any focused port must preserve the currently accepted pending behavior. |

The [#991 draft](https://github.com/djshellshoxxx/GhostPay/pull/991) is pinned at `e03eaa8c7fb2d486300cb25d30770ac7157998a1`. Its merges for #908, #954, #974, #982 and #987 use older heads than the open PR snapshot. Standard slices such as #871, #894, #966, #978 and #979 are represented in #1033. Recovery and sale/sweep work from #885, #897, #908, #920, #924, #931 and #987 was selective. #950, #954, #968, #970, #973, #976, #977 and #982 contain dormant or excluded work. #974 needs separate deployment authority. The batch is held as a composition. Its source-only QA remains usable at the exact donor pins.

The [open PR ledger](pull-requests.jsonl) also records selected non-composition work. Examples include the two test-only ERC-20 journeys from #753, the current scan consent and finality checks adapted from #769 and #781, #928's two late-payment regressions, and separate offline recovery tools from #1004 and #1027. #1026 leaves a donor-only fuzz suite. Both documented owner stops and the established-cryptography scope apply to the untouched proposal ranges.

## Owner decisions still relevant to the candidate

The December 3 record selected the encrypted cursor design in #818 and retired #822 and the scanner half of #821. The original #1033 retained a v4 `localCheckpointStore`. The continuation implements encrypted v5 and the approved best-effort purge of legacy bookmark names. D3b selected #800 for the journal with existing limits and a separate diagnostic and wording slice from #821. The continuation carries that scoped recovery and disclosure work while the retired limit-reduction and destructive-recovery proposals remain excluded. [Owner decisions D3a–D3g](https://github.com/djshellshoxxx/GhostPay/blob/d57edadaf8f98a9ea32d4d65333d5501afff0843/docs/engineering/OWNER_DECISIONS_20261203.md)

D4a defers the invoice/receipt timestamp-erasure chain. D7a selects #790 as the successor to #783, and D7b approves the trimmed #665 independent verifier while preserving raw logs separately. D9 keeps the native-lane policy and individual engine evidence distinct. D11c defers TM12/TM15, and D11d calls for two scoped orphaned tests. The tool and fixture dispositions are listed in the open PR rows and continuation record. [Owner decisions D4, D7, D9 and D11](https://github.com/djshellshoxxx/GhostPay/blob/d57edadaf8f98a9ea32d4d65333d5501afff0843/docs/engineering/OWNER_DECISIONS_20261203.md)

## Release evidence

This inventory was verified against Git objects and the pinned branch and PR records. It does not record a fresh runtime suite. Historical checks stay tied to the checkout they ran on. The [beta tracker](../CORE_BETA_COMPLETION_TRACKER.md) records the protected Mythril decision, independently verified chain data, trusted testnet manifests, release keys and qualification evidence still required. The static candidate stays unsigned and payment-disabled by default.
