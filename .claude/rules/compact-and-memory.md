# Compact instructions

When compacting conversation context, always preserve verbatim:
1. Active branch name, base `origin/main` SHA, current `HEAD` SHA, and the exact list of owned/modified file paths.
2. Hard scope constraints: ten stopped/deferred features ([STOP_WORK_20261125.md](../../docs/ai/STOP_WORK_20261125.md)), paused/frozen/canceled cryptography incl. FHE ([OWNER_SCOPE_20261215_PPV2_HOLD.md](../../docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md)), and mandatory shared-core privacy retention.
3. Exact verification commands actually executed with pass/fail counts, plus any skipped checks (never collapse skips into passes).
4. Unresolved review findings, blockers, and the single next concrete action.

## Long-term context hygiene
- Start from [CURRENT_STATE.md](../../docs/ai/CURRENT_STATE.md) (capped <=10 KB) instead of reading `docs/ai/ACTIVE_WORK.md` (~984 KB) or historical `docs/ai/HANDOFF.md` sections in full.
- Before flagging an intentional deviation or debugging an environment quirk, query `node scripts/agent/negative-knowledge.mjs --for-files <paths>` (entries are Git-blob pinned and auto-expire on file change).
- Load the `ghostpay-session-memory` skill when starting a multi-step session, refreshing state, or writing a handoff.
- Keep local Claude Auto Memory `MEMORY.md` <=200 lines; never store keys, secrets, recovery material, or unpinned guesses.
