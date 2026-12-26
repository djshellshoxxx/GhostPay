# Owner action: protect `main`, release tags and the `release` environment

`main` had no branch protection and no rulesets when PR #203 merged (API `404 Branch not protected`, `rulesets: []`).
Re-checked 2026-12-14 on `main` `2dc73377`: still `404 Branch not protected`, `rulesets: []`.
Re-checked 2026-12-21 on `main` `61bde7ab`: the repository is now **private** and the protection and rulesets
endpoints answer `403 Upgrade to GitHub Pro or make this repository public`. `.github/CODEOWNERS` is on `main`
(`13252a60`); #819 is merged (`a23d47a2`), so the Mythril registry approvals are live without this protection.
The GitHub tools available to Claude sessions cannot change repository settings, so this is an owner action. Run the
script below on your own machine with an authenticated `gh` (repository admin). It backs up the current settings, is
safe to rerun, and prints the result.

It is also the precondition of option A in [`MYTHRIL_OWNER_DECISION_PACKET.md`](../../audits/MYTHRIL_OWNER_DECISION_PACKET.md)
(#819): approval of the Mythril registry must be a protected owner action.

## Visibility and plan decide what can be enforced

| Setting | Public repo (any plan) | Private repo, GitHub Free | Private repo, GitHub Pro |
|---|---|---|---|
| Branch protection on `main`, code-owner review | yes | no | yes |
| `v*` tag ruleset | yes | no | yes |
| `release` environment required reviewers | yes | no | no (Enterprise only) |
| Code-scanning `Analyze (...)` checks | yes | no (needs Advanced Security) | no (needs Advanced Security) |

Source: GitHub REST docs for branch protection, rulesets and deployment environments (checked 2026-12-21).
Re-checked 2026-12-25 on `main` `51d46e50`: the repository is public again and protection is available (`404 Branch
not protected`). Code scanning reports `configured` with no languages and no `Analyze (...)` run since 2026-12-24, so
the script now drops an `Analyze (...)` check that has not reported on `main` (with a warning) instead of stopping. The script
reads the repository's visibility, stops with that message when protection is unavailable, drops the three
`Analyze (...)` checks on a private repository and skips the environment step there with a warning.

Choices encoded here:

- **Required checks:** only CI jobs that run on every pull request and report success when skipped for a docs-only
  change: `typescript`, `contracts`, `e2e (full)`, `e2e (lean)`, `lean-candidate`, `secrets-and-egress`, and the three
  code-scanning checks `Analyze (javascript-typescript)`, `Analyze (python)` and `Analyze (actions)` (names as reported
  on `main` `2dc73377`, 2026-12-14). Each is bound to the GitHub Actions app, so no other app can satisfy it. The
  script stops if any name has not reported on `main`'s head, because an unknown context blocks every pull request.
  Path-filtered workflows (Pages, Beta acceptance, Integration, Hosting kit, CLI operator, Contract analysis) are not
  required: a pull request outside their paths would wait forever. Contract analysis is enforced at release time by
  `release.yml`.
- **Pull request required, zero general approvals, code-owner review required:** `.github/CODEOWNERS` lists the
  workflows, release trust root, `verify-tag.sh` and the Mythril registry, checker and runner. GitHub does not let an
  author approve their own pull request, so on a PR the owner opened, merging a change to those paths is an explicit
  admin bypass; PRs from bots or other accounts wait for the owner's review. Raise the approval count when a second
  reviewer exists.
- **`enforce_admins` off:** the owner can still merge their own PRs and recover from a broken check. Anything that
  acts with the owner's admin token can bypass too; to make the review binding for automation, give agents their own
  non-admin account or app token.
- **No force pushes or deletion of `main`.** Stale approvals are dismissed on new pushes.
- **`v*` tags:** a tag ruleset blocks deleting or moving release tags (creation stays allowed).
- **`release` environment:** gets the owner as required reviewer if it has none (self-review allowed, solo
  maintainer). Its existing wait timer and deployment branch policy are kept.
- **Rollback:** printed at the end, with the backup directory.

Target shell: bash (Linux or macOS). Needs `gh` and `jq`. Privilege: GitHub repository admin. No values to supply.

```bash
clear
# Protect GhostPay main, v* tags and the release environment (idempotent; backs up first)
cat > /tmp/ghostpay-protect.sh <<'SCRIPT'
#!/usr/bin/env bash
set -euo pipefail
REPO="djshellshoxxx/GhostPay"
OWNER_LOGIN="djshellshoxxx"
CHECKS=("typescript" "contracts" "e2e (full)" "e2e (lean)" "lean-candidate" "secrets-and-egress"
        "Analyze (javascript-typescript)" "Analyze (python)" "Analyze (actions)")

die() { echo "ERROR: $*" >&2; exit 1; }
command -v gh >/dev/null || die "gh CLI not found"
command -v jq >/dev/null || die "jq not found"
gh auth status >/dev/null 2>&1 || die "run: gh auth login"
[ "$(gh api "repos/$REPO" --jq .permissions.admin)" = "true" ] || die "this gh account is not an admin of $REPO"

# 0. Private repositories: protection needs GitHub Pro or higher; code scanning and environment reviewers are absent.
private="$(gh api "repos/$REPO" --jq .private)"
if [ "$private" = "true" ]; then
  if ! probe="$(gh api "repos/$REPO/branches/main/protection" 2>&1)" && grep -q "Upgrade to GitHub Pro" <<<"$probe"; then
    die "$REPO is private on a plan without branch protection: make it public or upgrade to GitHub Pro, then rerun"
  fi
  kept=(); for c in "${CHECKS[@]}"; do [[ "$c" == Analyze\ * ]] || kept+=("$c"); done; CHECKS=("${kept[@]}")
  echo "private repo: code-scanning checks not required; release environment reviewers unavailable"
fi

# 1. Every required check must have reported on main's head, from GitHub Actions.
head_sha="$(gh api "repos/$REPO/commits/main" --jq .sha)"
runs="$(gh api --paginate "repos/$REPO/commits/$head_sha/check-runs?per_page=100" --jq '.check_runs[] | {name, app: .app.id}' | jq -s .)"
app_id="$(jq -r '[.[] | select(.name == "typescript") | .app][0] // empty' <<<"$runs")"
[ -n "$app_id" ] || die "no 'typescript' check on main $head_sha"
# Code scanning can be configured yet report nothing (for example after a visibility change), so an Analyze check
# that has not reported on main is dropped with a warning; every other check must have reported.
kept=()
for c in "${CHECKS[@]}"; do
  if jq -e --arg c "$c" --argjson a "$app_id" 'any(.[]; .name == $c and .app == $a)' <<<"$runs" >/dev/null; then
    kept+=("$c")
  elif [[ "$c" == Analyze\ * ]]; then
    echo "WARNING: '$c' has not reported on main $head_sha; not required (check code scanning setup)"
  else
    die "check '$c' has not reported on main $head_sha; edit CHECKS before applying"
  fi
done
CHECKS=("${kept[@]}")
echo "checks verified on main ${head_sha:0:8} (app $app_id)"

# 2. Back up current settings.
backup="$(mktemp -d -t ghostpay-protect-XXXX)"
gh api "repos/$REPO/branches/main/protection" > "$backup/main-protection.json" 2>/dev/null || echo '{}' > "$backup/main-protection.json"
gh api "repos/$REPO/rulesets" > "$backup/rulesets.json"
gh api "repos/$REPO/environments/release" > "$backup/env-release.json" 2>/dev/null || echo '{}' > "$backup/env-release.json"
echo "backup: $backup"

# 3. Branch protection on main (PUT replaces the whole rule, so reruns converge).
jq -n --argjson a "$app_id" --args '{
  required_status_checks: {strict: false, checks: [$ARGS.positional[] | {context: ., app_id: $a}]},
  enforce_admins: false,
  required_pull_request_reviews: {
    required_approving_review_count: 0,
    dismiss_stale_reviews: true,
    require_code_owner_reviews: true,
    require_last_push_approval: false
  },
  restrictions: null,
  allow_force_pushes: false,
  allow_deletions: false,
  required_linear_history: false,
  required_conversation_resolution: false
}' "${CHECKS[@]}" | gh api -X PUT "repos/$REPO/branches/main/protection" --input - >/dev/null
echo "main protection applied"

# 4. v* tags: block deletion, moving and non-fast-forward.
if jq -e 'any(.[]; .name == "Protect release tags")' "$backup/rulesets.json" >/dev/null; then
  echo "tag ruleset already present"
else
  jq -n '{name: "Protect release tags", target: "tag", enforcement: "active",
          conditions: {ref_name: {include: ["refs/tags/v*"], exclude: []}},
          rules: [{type: "deletion"}, {type: "update"}, {type: "non_fast_forward"}]}' \
    | gh api -X POST "repos/$REPO/rulesets" --input - >/dev/null
  echo "tag ruleset created"
fi

# 5. release environment: add the owner as required reviewer only if none is set; keep timer and branch policy.
env_json="$(cat "$backup/env-release.json")"
if [ "$private" = "true" ]; then
  echo "WARNING: release environment reviewers need a public repo (or Enterprise); release builds are not gated by approval"
elif jq -e 'any(.protection_rules[]?; .type == "required_reviewers")' <<<"$env_json" >/dev/null; then
  echo "release environment already has required reviewers"
else
  uid="$(gh api "users/$OWNER_LOGIN" --jq .id)"
  jq -n --argjson uid "$uid" --argjson env "$env_json" '{
    reviewers: [{type: "User", id: $uid}],
    prevent_self_review: false,
    wait_timer: ([$env.protection_rules[]? | select(.type == "wait_timer") | .wait_timer][0] // 0),
    deployment_branch_policy: ($env.deployment_branch_policy // null)
  }' | gh api -X PUT "repos/$REPO/environments/release" --input - >/dev/null
  echo "release environment: owner set as required reviewer"
fi

# 6. Read back.
gh api "repos/$REPO/branches/main/protection" --jq '{
  checks: [.required_status_checks.checks[].context],
  code_owner_review: .required_pull_request_reviews.require_code_owner_reviews,
  approvals: .required_pull_request_reviews.required_approving_review_count,
  enforce_admins: .enforce_admins.enabled,
  force_push: .allow_force_pushes.enabled,
  deletions: .allow_deletions.enabled}'
gh api "repos/$REPO/rulesets" --jq '[.[] | {name, target, enforcement}]'
gh api "repos/$REPO/environments/release" --jq '[.protection_rules[] | .type]' 2>/dev/null || echo "release environment: not readable"
echo "rollback main: gh api -X DELETE repos/$REPO/branches/main/protection"
echo "rollback tags: delete 'Protect release tags' under Settings > Rules; previous settings in $backup"
SCRIPT
chmod 700 /tmp/ghostpay-protect.sh && bash -n /tmp/ghostpay-protect.sh && /tmp/ghostpay-protect.sh
```
