#!/usr/bin/env bash
# Reproducibility check: builds the release twice in two separate clean directories (different paths, different
# directory basenames and depths) and fails if the tarball or SBOM differ.
#
# Usage: scripts/repro-check.sh [--head | --worktree] [--compare-against DIR] [--json FILE]
#   --head             (default) `git clone` the current HEAD into each directory (committed state only)
#   --worktree         copy tracked + untracked-but-not-ignored files of the working tree
#   --compare-against  compare the clean build output against an external release directory (raw bytes)
#   --json             write a sanitized JSON reproducibility report atomically to FILE
# Environment: KEEP=1 keeps the temp directories; VERSION overrides the label (default: fixed "repro").
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib-common.sh
. "$here/lib-common.sh"
repo="$(cd "$here/.." && pwd)"

mode="--head"
compare_dir=""
json_out=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --head|--worktree) mode="$1"; shift ;;
    --compare-against) [ "$#" -ge 2 ] || gp_die "missing dir for --compare-against"; compare_dir="$2"; shift 2 ;;
    --json) [ "$#" -ge 2 ] || gp_die "missing file for --json"; json_out="$2"; shift 2 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) gp_die "usage: repro-check.sh [--head|--worktree] [--compare-against DIR] [--json FILE]" ;;
  esac
done

commit="$(git -C "$repo" rev-parse HEAD)"
epoch="$(git -C "$repo" log -1 --format=%ct HEAD)"
tmp="$(mktemp -d "${TMPDIR:-/tmp}/ghostpay-repro.XXXXXX")"
chmod 700 "$tmp"
# shellcheck disable=SC2329  # invoked via trap
cleanup() { if [ "${KEEP:-0}" = "1" ]; then echo "kept $tmp"; else rm -rf -- "$tmp"; fi; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

declare -a sums=()
# Different basenames on purpose: tools such as `npm sbom` embed the checkout directory name.
for run in a-first/ghostpay b-second/nested/GhostPay-repro; do
  dir="$tmp/$run"
  mkdir -p "$dir"
  if [ "$mode" = "--head" ]; then
    git clone --quiet --no-hardlinks "$repo" "$dir"
    git -C "$dir" checkout --quiet "$commit"
  else
    ( cd "$repo" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - ) | tar --no-same-owner --no-same-permissions -xf - -C "$dir"
  fi
  echo "== build in $dir"
  ( cd "$dir" && VERSION="${VERSION:-repro}" SOURCE_DATE_EPOCH="$epoch" GP_COMMIT="$commit" OUT_DIR="$dir/release-out" \
      bash scripts/release-build.sh >"$tmp/$(basename "$(dirname "$dir")").log" 2>&1 ) \
    || { echo "build failed; log tail:"; tail -n 40 "$tmp/$(basename "$(dirname "$dir")").log"; exit 2; }
  sums+=("$dir/release-out")
done

rc=0
ver="${VERSION:-repro}"
tar_name="ghostpay-web-${ver}.tar.gz"
tar_h1=""; tar_h2=""; sbom_h1=""; sbom_h2=""
for f in "$tar_name" sbom.cdx.json; do
  h1="$(gp_sha256 "${sums[0]}/$f")"; h2="$(gp_sha256 "${sums[1]}/$f")"
  if [ "$f" = "$tar_name" ]; then tar_h1="$h1"; tar_h2="$h2"; else sbom_h1="$h1"; sbom_h2="$h2"; fi
  if [ "$h1" = "$h2" ]; then echo "SAME  $f  $h1"; else echo "DIFF  $f  $h1 != $h2"; rc=1; fi
done

# Ensure both build manifests agree on commit and lockfile digest.
m_check="$(node -e '
const fs = require("fs");
const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const b = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (a.commit !== process.argv[3] || b.commit !== process.argv[3]) { console.error("commit mismatch in manifest"); process.exit(1); }
if (!a.lockfile || !b.lockfile || a.lockfile.sha256 !== b.lockfile.sha256) { console.error("lockfile sha256 mismatch across builds"); process.exit(1); }
console.log(a.lockfile.sha256);
' "${sums[0]}/release-manifest.json" "${sums[1]}/release-manifest.json" "$commit")" || rc=1

ext_match="unchecked"
if [ -n "$compare_dir" ]; then
  [ -d "$compare_dir" ] && [ ! -L "$compare_dir" ] || gp_die "--compare-against directory not found or is a symlink: $compare_dir"
  ext_tar="$compare_dir/$tar_name"
  ext_sbom="$compare_dir/sbom.cdx.json"
  if [ ! -f "$ext_tar" ] || [ -L "$ext_tar" ] || [ ! -f "$ext_sbom" ] || [ -L "$ext_sbom" ]; then
    echo "DIFF  missing or unsafe $tar_name or sbom.cdx.json in comparison dir"
    ext_match="missing"
    rc=1
  else
    eh_tar="$(gp_sha256 "$ext_tar")"
    eh_sbom="$(gp_sha256 "$ext_sbom")"
    if [ "$eh_tar" = "$tar_h1" ] && [ "$eh_sbom" = "$sbom_h1" ]; then
      echo "SAME  external-compare  $tar_name=$eh_tar sbom.cdx.json=$eh_sbom"
      ext_match="matching"
    else
      echo "DIFF  external-compare  tar($eh_tar vs $tar_h1) sbom($eh_sbom vs $sbom_h1)"
      ext_match="different"
      rc=1
    fi
  fi
fi

if [ "$rc" -ne 0 ] && [ "$tar_h1" != "$tar_h2" ]; then
  echo "== NOT reproducible. Differences inside the tarball:"
  mkdir -p "$tmp/x1" "$tmp/x2"
  tar --no-same-owner --no-same-permissions -xzf "${sums[0]}/$tar_name" -C "$tmp/x1"
  tar --no-same-owner --no-same-permissions -xzf "${sums[1]}/$tar_name" -C "$tmp/x2"
  diff -rq "$tmp/x1" "$tmp/x2" || true
fi

if [ -n "$json_out" ]; then
  node -e '
const fs = require("fs");
const path = require("path");
const { randomBytes } = require("crypto");
const out = path.resolve(process.argv[1]);
const tmpOut = path.join(path.dirname(out), `.gp-repro-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
const report = {
  schemaVersion: 1,
  mode: process.argv[2],
  commit: process.argv[3],
  sourceDateEpoch: Number(process.argv[4]),
  version: process.argv[5],
  lockfileSha256: process.argv[6],
  reproducible: process.argv[7] === "0",
  artifacts: {
    tarball: { name: process.argv[8], build1Sha256: process.argv[9], build2Sha256: process.argv[10], match: process.argv[9] === process.argv[10] },
    sbom: { name: "sbom.cdx.json", build1Sha256: process.argv[11], build2Sha256: process.argv[12], match: process.argv[11] === process.argv[12] },
  },
  externalCompare: process.argv[13],
};
fs.writeFileSync(tmpOut, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
fs.renameSync(tmpOut, out);
' "$json_out" "$mode" "$commit" "$epoch" "$ver" "$m_check" "$rc" "$tar_name" "$tar_h1" "$tar_h2" "$sbom_h1" "$sbom_h2" "$ext_match"
fi

[ "$rc" -eq 0 ] && echo "REPRODUCIBLE: both builds are byte-identical."
exit "$rc"
