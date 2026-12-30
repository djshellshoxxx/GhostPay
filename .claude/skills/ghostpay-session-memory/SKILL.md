---
name: ghostpay-session-memory
description: Low-token long-term context and session-handoff workflow for GhostPay across Claude Code, Codex, and Antigravity. Use at session start to load the capped current-state snapshot instead of scanning historical docs, before editing/reviewing a module to query Git-blob-pinned deviations and quirks, before compaction to preserve critical state, and at session closeout to update snapshots or negative knowledge safely.
---

# GhostPay session memory & long-term context

Keep long-term memory deterministic, Git-pinned, local-only, and strictly bounded so context never rots into a second `ACTIVE_WORK.md`.

## 1. Fast session start (avoid full-repo scans)

1. Run the live briefing (branch, HEAD, working tree, top handoff heading, snapshot & negative-knowledge status):
   ```bash
   node scripts/agent/current-state.mjs --live
   ```
2. Read the capped structural snapshot ([CURRENT_STATE.md](../../../docs/ai/CURRENT_STATE.md), <=10 KiB) instead of scanning `docs/consolidation/`, `docs/handoffs/`, `docs/remote/`, or `docs/future/`.
3. Never read `docs/ai/ACTIVE_WORK.md` (~984 KB) in full; query claims by path or term (`rg -n "<path-or-term>" docs/ai/ACTIVE_WORK.md`).
4. Read only the top ~60 lines of [HANDOFF.md](../../../docs/ai/HANDOFF.md) unless tracing a specific historical integration.

## 2. Check blob-pinned negative knowledge before flagging or debugging

Query [negative-knowledge.jsonl](../../../.ai/negative-knowledge.jsonl) for the files you are about to touch:

```bash
node scripts/agent/negative-knowledge.mjs --for-files packages/contracts/src/GhostPayRouter.sol
node scripts/agent/negative-knowledge.mjs --query "qualify-lean"
```

- Every entry pins the exact Git blob SHA-1 of its authoritative file(s).
- If a pinned file changes, its entry is **automatically excluded** from default queries so stale memory can never hide a real bug or security regression.
- Inspect excluded stale entries with `--include-stale`, verify against current source, and refresh only after re-checking (`--refresh-blobs <NK-ID>`).

## 3. Mid-session compaction & local memory hygiene

- Follow [compact-and-memory.md](../../../.claude/rules/compact-and-memory.md) during compaction: preserve branch, base SHA, HEAD SHA, owned paths, stop-work/FHE constraints, commands actually run (plus skipped checks), and the next step.
- Keep local Claude Auto Memory `MEMORY.md` <=200 lines (store details in on-demand topic files).
- Audit startup prompt surface and skill parity with:
  ```bash
  node scripts/agent/context-budget.mjs --check
  ```
- **Never** store private keys, recovery phrases, tokens, user data, or unpinned guesses in memory files.
- **Never** enable third-party cloud memory SaaS or background-observer memory plugins on GhostPay (privacy egress and hidden background token burn).

## 4. Session closeout

1. Record exact branch, base SHA, HEAD SHA, changed files, commands actually executed with pass/fail/skip results, blockers, and next step.
2. If you added/removed workspaces, skills, `.claude/rules/`, `.claude/settings.json` plugin toggles, `DEVIATIONS.md`, or `.ai/negative-knowledge.jsonl` entries, regenerate the snapshot:
   ```bash
   node scripts/agent/current-state.mjs --write
   ```
3. If you verified a durable intentional deviation or environment trap worth preventing future sessions from re-investigating, record a single-line blob-pinned entry (max 280 chars):
   ```bash
   node scripts/agent/negative-knowledge.mjs --add \
     --id NK-015 --category env-quirk \
     --paths <authoritative-file> --applies-to <dir/> \
     --source <file#L1-L5> --summary "<concise verified fact>"
   ```
4. Verify before pushing:
   ```bash
   node scripts/agent/negative-knowledge.mjs --check
   node scripts/agent/current-state.mjs --check
   node scripts/agent/context-budget.mjs --check
   ```
