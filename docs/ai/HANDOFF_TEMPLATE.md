# Compact Session Handoff Template

Use this structure when adding a handoff entry to [HANDOFF.md](HANDOFF.md) or summarizing a PR/checkpoint. Keep entries short, source-pinned, and link to older history rather than repeating it. Never include credentials, keys, passphrases, recovery material, or private user data.

```markdown
## <Short task title> · YYYY-MM-DD UTC

- **Branch & commits:** `<branch>` · base `<40-hex main SHA>` · head `<40-hex head SHA>` · PR `#<N>` (or local-only)
- **Scope:** <1–2 sentences: what was changed and what was intentionally out of scope / preserved>
- **Changed files:**
  - `<path>` — <brief purpose>
- **Checks actually run** (`Node vX`, `npm X`, Forge/Anvil/Playwright present or absent):
  - `<exact command>` — PASS / FAIL (<counts>)
  - Skipped / not run: `<check>` — <exact reason, e.g. forge absent or docs-only scope>
- **Navigation / index status:** `nav-index.mjs --check` PASS (or N/A — no indexed paths/manifests changed)
- **Blockers / open risks / overlaps:** <active PR overlaps, unverified gates, owner decisions needed, or "none">
- **Next independent step:** <single concrete follow-up with entry path and acceptance check>
```
