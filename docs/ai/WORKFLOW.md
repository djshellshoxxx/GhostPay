# AI development workflow

1. Even on older branches, read current main [AGENTS.md](../../AGENTS.md), [stop-work directive](STOP_WORK_20261125.md), [owner decision](OWNER_SCOPE_20261215_PPV2_HOLD.md) and [reconciliation](SCOPE_RECONCILIATION_20261216.md). Within a session, reuse prior readings after verifying the files are unchanged against the last read SHA.
2. Scan `grep -n '^#' docs/ai/HANDOFF.md` and read matching entries. Record main and task SHAs, PRs, CI, writers and deployment target. Use `node scripts/agent/find.mjs --claims Pay.tsx` for [claim](ACTIVE_WORK.md) and handoff line numbers. Append a fetched PR head SHA to search its snapshot. Literal matches can miss directory claims or include closed work. Check diffs too. Redirect overlaps.
3. From the root try `node scripts/agent/find.mjs backups`. Omit the name to list topics or add `--json`. Inspect [reverse dependencies](../../.claude/skills/ghostpay-package-map/PACKAGE_MAP.md). Use [specs](../specs/) and workspace deviations for requirements. Check source for behavior. Old prompts, completion trackers, handoffs, audits and branch lists are dated evidence. Only owner decisions can restart excluded work.
4. Use small commits. Use Node 22+. For workspace tests run `npm ci --ignore-scripts` once and refresh imported `dist/` files (e.g. `npm run build -w packages/invoice-schema` for SDK, `npm run build:libs` for all libraries). Run the focused check. Plan with `node scripts/agent/affected.mjs --base <sha>`. Add `--run --checks typecheck,lint,test` before review. Check unmapped paths separately.
5. Request review and respect required CI. Hand off exact SHAs, results, skips, blockers and next independent work.

Use stronger models for design, security, cryptography, difficult bugs and integration. Delegate only independent tasks with review. Reserve integration for the lead.

Local checks never replace qualification. For Pages verify static output, wallet/provider behavior, failure states, network selection, accessibility and docs. Static hosting supplies no private RPC, relayer or scheduled jobs.
