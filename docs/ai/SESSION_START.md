# GhostPay Session-Start Procedure & Navigation Maintenance

Follow this procedure at the start of any engineering session so you verify freshness before trusting cached summaries and locate target code without scanning 45+ MB of historical docs and fixtures.

## 1. Verify current git state and index freshness (first command)

```bash
git status -sb
git rev-parse HEAD
node scripts/agent/nav-index.mjs --freshness
```

- Check for uncommitted local changes before touching anything; never reset, discard, or overwrite another worker's edits.
- If `nav-index.mjs --freshness` reports drift on indexed paths or manifests, inspect `git log --oneline <sourceCommit>..HEAD` for the affected paths before relying on `docs/ai/NAV_INDEX.json` or `docs/ai/ARCHITECTURE_MAP.md`.
- Always check `git rev-parse HEAD` against the pin in the top section of [HANDOFF.md](HANDOFF.md) (read only lines 1–60; older sections are dated history).

## 2. Check binding scope and active unmerged work cheaply

- Confirm scope against [AGENTS.md](../../AGENTS.md) (2026-11-25 ten-feature stop-work directive, shared-core privacy clarification, and 2026-12-15 established-crypto / FHE-canceled scope).
- **Never read `docs/ai/ACTIVE_WORK.md` in full** (~984 KB / 7,500+ lines). Search only for your target paths:
  ```bash
  node scripts/agent/search.mjs --claims <file-or-dir>
  ```
- Inspect open PRs using compact metadata (avoid `--json files` across all 100+ PRs in one call):
  ```bash
  gh pr list --state open --limit 50 --json number,title,headRefName,baseRefName,isDraft,updatedAt
  ```
  Then inspect `gh pr view <N> --json files` only for PRs whose title/branch overlaps your target area.
- Do not infer that unmerged work is obsolete or complete simply because it is absent from `main`.
- Create an isolated branch/worktree from current `main` and prepend a concise ownership claim at the top of `docs/ai/ACTIVE_WORK.md` before editing code.

## 3. Locate target code and tests in one step

```bash
node scripts/agent/nav-index.mjs --list
node scripts/agent/nav-index.mjs --query <subsystem>   # e.g. payment, recovery, rpc, ui, scanning, sweep
```

- Open the subsystem's scoped `AGENTS.md` (if listed: `apps/web/AGENTS.md`, `packages/chain-adapters/AGENTS.md`, or `packages/ux-vault/AGENTS.md`) and jump directly to the listed entry points and tests. When `scripts/agent/find.mjs` (from `#1163`) is present, it complements `nav-index.mjs --query` using the same `scripts/agent/workspaces.mjs` manifest graph.
- For cross-workspace dependencies, read [PACKAGE_MAP.md](../../.claude/skills/ghostpay-package-map/PACKAGE_MAP.md) (generated from `package.json` manifests).

## 4. Search safely (avoid 45+ MB of noise)

Root `.rgignore` excludes historical dumps (`docs/consolidation/`, `docs/handoffs/`, `docs/remote/`, `docs/future/`, `docs/ai/ACTIVE_WORK.md`), large fixtures (`test-vectors/*.json`), locale catalogs (`apps/web/locales/*.json`), `THIRD_PARTY.md`, `package-lock.json`, and vendored Solidity libraries from default `rg` calls.

```bash
node scripts/agent/search.mjs <pattern>                        # active code only (apps/ packages/ tools/ scripts/)
node scripts/agent/search.mjs --scope core <pattern>           # active lean-beta core packages + apps/web/src/
node scripts/agent/search.mjs --scope web <pattern>            # apps/web/src/ only
node scripts/agent/search.mjs --scope docs <pattern>           # authoritative docs (respects .rgignore)
node scripts/agent/search.mjs --all <pattern>                  # explicit opt-in: ENTIRE repo including .rgignore and hidden dirs (except .git)
rg --no-ignore <pattern> apps/web/locales/                     # explicit opt-in for locale catalogs
```

## 5. Run only appropriate checks for your change

```bash
node scripts/agent/nav-index.mjs --checks-for <path1,path2>
```

- Docs-only changes: run `node docs/tools/check-links.mjs` (or check touched links) and `bash scripts/scan-secrets.sh`; do **not** run full 71-workspace builds or Vitest suites.
- Code changes: rebuild only required library dependencies (consumers import `dist/`), run targeted single-file Vitest (`npm exec -w <ws> -- vitest run <file> --coverage=false`), then finish with `node scripts/agent/affected.mjs --run --checks typecheck,lint,test`.
- Never report skipped Anvil/Foundry/E2E checks as passed.

## 6. Updating navigation artifacts when structure changes

Whenever you add/remove a workspace, change `@ghostpay/*` dependencies, move/rename an indexed entry point or test, or update `.rgignore`:

1. Update `scripts/agent/nav-subsystems.json` (and the relevant scoped `AGENTS.md` / [ARCHITECTURE_MAP.md](ARCHITECTURE_MAP.md) if a subsystem's architecture changed).
2. Refresh generated indexes:
   ```bash
   node scripts/agent/nav-index.mjs --write
   node scripts/agent/package-map.mjs
   ```
3. Verify determinism, path validity, and unit tests:
   ```bash
   node scripts/agent/nav-index.mjs --check
   node scripts/agent/package-map.mjs --check
   node --test scripts/agent/*.test.mjs
   ```
4. Hand off using [HANDOFF_TEMPLATE.md](HANDOFF_TEMPLATE.md).
