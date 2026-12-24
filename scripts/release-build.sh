#!/usr/bin/env bash
# Deterministic release build of the GhostPay web bundle.
#
# Produces, in $OUT_DIR (default: <repo>/release-out):
#   ghostpay-web-<VERSION>.tar.gz   deterministic tarball of apps/web/dist (sorted, owner 0, fixed mtime, gzip -n)
#   sbom.cdx.json                   CycloneDX SBOM from `npm sbom` (production dependencies)
#   release-manifest.json           see scripts/gen-release-manifest.mjs
#   ghostpay-offline-recovery.html, payment-journal-reader.html   offline recovery readers built from the same commit;
#                                   separate assets, never inside apps/web/dist, the tarball or release-manifest.json
#   SHA256SUMS                      sha256 of the five files above
#
# Environment:
#   VERSION            label used in the tarball name (default: `git describe --tags --always`)
#   SOURCE_DATE_EPOCH  default: commit time of HEAD (the tag commit when building a tag)
#   GP_COMMIT          commit id to record when the tree has no .git (used by repro-check.sh --worktree)
#   OUT_DIR            output directory
#   GP_BUILD_PROFILE   web build profile: "lean" (default) or "full"; "full" is refused when GP_REQUIRE_RELEASE=1 or channel=release
#   GP_LEAN_REPORT_OUT optional absolute path outside apps/web/dist to copy the verified ghostpay-lean-build.json report (lean profile only)
#   GP_SKIP_INSTALL=1  do not run `npm ci` (node_modules already installed by the caller)
#   GP_REQUIRE_RELEASE=1  fail unless the manifest channel is "release" (used by .github/workflows/release.yml)
#
# Channel: the manifest says `"channel": "release"` only when VERSION is a release tag name (vX.Y.Z[-pre]), the git
# tag refs/tags/$VERSION exists and resolves to the commit being built, and the tree was clean (no modified or
# untracked files, HEAD == GP_COMMIT). Anything else is `"channel": "development"`, which verify-release.sh rejects.
#
# Network access is needed for `npm ci` unless GP_SKIP_INSTALL=1.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib-common.sh
. "$here/lib-common.sh"
cd "$here/.."
root="$(pwd)"

GP_BUILD_PROFILE="${GP_BUILD_PROFILE:-lean}"
case "$GP_BUILD_PROFILE" in
  lean|full) ;;
  *) gp_die "GP_BUILD_PROFILE must be exactly \"lean\" or \"full\" (got: $GP_BUILD_PROFILE)" ;;
esac
if [ "$GP_BUILD_PROFILE" = "full" ] && [ "${GP_REQUIRE_RELEASE:-0}" = "1" ]; then
  gp_die "GP_BUILD_PROFILE=full is refused when GP_REQUIRE_RELEASE=1 (official releases must use lean profile)"
fi

GP_LEAN_REPORT_OUT="${GP_LEAN_REPORT_OUT:-}"
lean_report_out_abs=""
if [ -n "$GP_LEAN_REPORT_OUT" ]; then
  [ "$GP_BUILD_PROFILE" = "lean" ] || gp_die "GP_LEAN_REPORT_OUT requires GP_BUILD_PROFILE=lean"
  case "$GP_LEAN_REPORT_OUT" in /*) ;; *) gp_die "GP_LEAN_REPORT_OUT must be an absolute path (got: $GP_LEAN_REPORT_OUT)" ;; esac
  [ ! -L "$GP_LEAN_REPORT_OUT" ] || gp_die "GP_LEAN_REPORT_OUT must not be a symlink"
  [ ! -d "$GP_LEAN_REPORT_OUT" ] || gp_die "GP_LEAN_REPORT_OUT must not be a directory"
  lean_report_out_abs="$(node -e '
    const fs = require("fs");
    const path = require("path");
    const target = process.argv[1];
    const distDir = path.resolve(process.argv[2]);
    const resolved = path.resolve(target);
    let cur = resolved;
    const tail = [];
    while (!fs.existsSync(cur)) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
    const realTarget = fs.existsSync(cur) ? path.join(fs.realpathSync(cur), ...tail) : resolved;
    for (const candidate of [resolved, realTarget]) {
      const rel = path.relative(distDir, candidate);
      if (rel === "" || (!rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel))) {
        console.error("GP_LEAN_REPORT_OUT must not be inside apps/web/dist");
        process.exit(1);
      }
    }
    process.stdout.write(realTarget);
  ' "$GP_LEAN_REPORT_OUT" "$root/apps/web/dist")" || gp_die "invalid GP_LEAN_REPORT_OUT: $GP_LEAN_REPORT_OUT"
fi

tmp_report_dir=""
# shellcheck disable=SC2329  # invoked via trap
cleanup_release_build() {
  if [ -n "${tmp_report_dir:-}" ]; then
    rm -rf -- "$tmp_report_dir"
  fi
}
trap cleanup_release_build EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [ -z "${GP_COMMIT:-}" ]; then
  GP_COMMIT="$(git rev-parse HEAD 2>/dev/null)" || gp_die "no git metadata; set GP_COMMIT"
fi
if [ -z "${SOURCE_DATE_EPOCH:-}" ]; then
  SOURCE_DATE_EPOCH="$(git log -1 --format=%ct HEAD 2>/dev/null)" || gp_die "no git metadata; set SOURCE_DATE_EPOCH"
fi
export SOURCE_DATE_EPOCH GP_COMMIT
VERSION="${VERSION:-$(git describe --tags --always 2>/dev/null || echo "${GP_COMMIT:0:12}")}"
OUT_DIR="${OUT_DIR:-$root/release-out}"
case "$OUT_DIR" in /*) ;; *) OUT_DIR="$root/$OUT_DIR" ;; esac
export TZ=UTC LC_ALL=C

echo "== release-build: version=$VERSION profile=$GP_BUILD_PROFILE commit=$GP_COMMIT SOURCE_DATE_EPOCH=$SOURCE_DATE_EPOCH"

# Channel inputs (recorded in the manifest; see gen-release-manifest.mjs). Captured BEFORE building so build outputs
# cannot hide local modifications. The output directory itself is excluded when it sits inside the tree.
tree_clean=unknown
tag_commit=none
if git rev-parse --git-dir >/dev/null 2>&1; then
  status_args=(status --porcelain --untracked-files=all -- .)
  case "$OUT_DIR/" in "$root"/*) rel="${OUT_DIR#"$root"/}"; [ -n "$rel" ] && status_args+=(":(exclude)$rel") ;; esac
  if [ -n "$(git "${status_args[@]}")" ]; then tree_clean=0
  elif [ "$(git rev-parse HEAD)" != "$GP_COMMIT" ]; then tree_clean=0
  else tree_clean=1; fi
  tag_commit="$(git rev-parse --quiet --verify "refs/tags/$VERSION^{commit}" 2>/dev/null || echo none)"
fi

if [ "${GP_SKIP_INSTALL:-0}" != "1" ]; then
  npm ci --ignore-scripts --no-audit --no-fund
fi
# Workspace packages resolve each other through their built dist; never trust a pre-existing dist.
rm -rf packages/*/dist apps/web/dist
npm run build:libs
node scripts/check-chain-matrix.mjs
if [ "${GP_REQUIRE_RELEASE:-0}" = "1" ]; then
  node scripts/check-chain-matrix.mjs --release
fi

if [ "$GP_BUILD_PROFILE" = "lean" ]; then
  tmp_report_dir="$(mktemp -d "${TMPDIR:-/tmp}/ghostpay-release-report.XXXXXX")"
  tmp_report_dir="$(cd "$tmp_report_dir" && pwd -P)"
  chmod 700 "$tmp_report_dir"
  raw_report_file="$tmp_report_dir/local-module-report.json"
  report_file="$tmp_report_dir/ghostpay-lean-build.json"
  GHOSTPAY_LOCAL_BUILD_PROFILE=lean \
  GHOSTPAY_LOCAL_MODULE_REPORT="$raw_report_file" \
    npm run build --workspace @ghostpay/web   # includes tsc and the postbuild bundle scan
  [ -f apps/web/dist/index.html ] || gp_die "apps/web/dist/index.html missing after build"

  # Require both ghostpay-lean-build.json and GHOSTPAY_LOCAL_MODULE_REPORT as regular non-symlink files,
  # cross-check them unconditionally, and move ghostpay-lean-build.json outside apps/web/dist before verification and tar.
  if [ -L apps/web/dist/ghostpay-lean-build.json ] || [ ! -f apps/web/dist/ghostpay-lean-build.json ]; then
    gp_die "apps/web/dist/ghostpay-lean-build.json missing or is a symlink after lean build"
  fi
  if [ -L "$raw_report_file" ] || [ ! -f "$raw_report_file" ]; then
    gp_die "GHOSTPAY_LOCAL_MODULE_REPORT output missing or is a symlink after lean build"
  fi
  node -e '
    const fs = require("fs");
    const isPlainObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
    const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const b = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    if (!isPlainObj(a) || !isPlainObj(b)) {
      console.error("lean module report must be a JSON object");
      process.exit(1);
    }
    if (a.format !== "ghostpay-lean-build/1") {
      console.error(`unexpected lean module report format: ${String(a.format)}`);
      process.exit(1);
    }
    for (const k of ["profile", "chunks", "workers", "publicCopied"]) {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) {
        console.error(`lean module report mismatch on ${k}`);
        process.exit(1);
      }
    }
  ' apps/web/dist/ghostpay-lean-build.json "$raw_report_file" || gp_die "lean module report consistency check failed"
  mv -- apps/web/dist/ghostpay-lean-build.json "$report_file"

  if [ -e apps/web/dist/ghostpay-lean-build.json ] || [ -L apps/web/dist/ghostpay-lean-build.json ] \
    || [ -n "$(find apps/web/dist -iname 'ghostpay-lean-build.json' -print -quit)" ]; then
    gp_die "ghostpay-lean-build.json must not remain inside apps/web/dist"
  fi

  node "$here/release/verify-release-exclusions.mjs" "$report_file" apps/web/dist
  node "$here/release/verify-paused-exclusions.mjs" "$report_file" apps/web/dist

  if [ -n "$GP_LEAN_REPORT_OUT" ]; then
    [ ! -L "$GP_LEAN_REPORT_OUT" ] && [ ! -L "$lean_report_out_abs" ] || gp_die "GP_LEAN_REPORT_OUT must not be a symlink"
    mkdir -p -- "$(dirname "$lean_report_out_abs")"
    lean_report_tmp="$(mktemp "${lean_report_out_abs}.XXXXXX")"
    cp -- "$report_file" "$lean_report_tmp" && mv -f -- "$lean_report_tmp" "$GP_LEAN_REPORT_OUT"
  fi
else
  GHOSTPAY_LOCAL_BUILD_PROFILE=full \
    npm run build --workspace @ghostpay/web   # includes tsc and the postbuild bundle scan
  [ -f apps/web/dist/index.html ] || gp_die "apps/web/dist/index.html missing after build"
fi

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"
tarball="ghostpay-web-${VERSION}.tar.gz"
readers=(ghostpay-offline-recovery.html payment-journal-reader.html)
node tools/offline-recovery/build.mjs "$OUT_DIR/${readers[0]}"
node tools/payment-journal-reader/build.mjs "$OUT_DIR/${readers[1]}"

# Deterministic tar: sorted names, numeric owner 0, fixed mtime, no atime/ctime pax headers, gzip without name/timestamp.
tar --sort=name --owner=0 --group=0 --numeric-owner --mode='u=rwX,go=rX' \
  --mtime="@${SOURCE_DATE_EPOCH}" --format=posix \
  --pax-option='exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime' \
  --transform 's,^dist,ghostpay-web,' -C apps/web -cf - dist | gzip -n -9 > "$OUT_DIR/$tarball"

# SBOM: production dependency tree from the lockfile. The CycloneDX serialNumber is random per run, so it is
# replaced with a value derived from the lockfile digest; the root component name (npm uses the checkout directory
# name) is replaced with the package.json name. Both keep the file reproducible across machines and paths.
lock_sha="$(gp_sha256 package-lock.json)"
npm sbom --sbom-format cyclonedx --omit dev --sbom-type application > "$OUT_DIR/sbom.cdx.json.tmp"
root_pkg="$(node -p 'require("./package.json").name')"
node "$here/normalize-sbom.mjs" "$OUT_DIR/sbom.cdx.json.tmp" "$lock_sha" "$SOURCE_DATE_EPOCH" "$root_pkg" package-lock.json > "$OUT_DIR/sbom.cdx.json"
rm -f "$OUT_DIR/sbom.cdx.json.tmp"

node "$here/gen-release-manifest.mjs" --out-dir "$OUT_DIR" --tarball "$tarball" --version "$VERSION" \
  --commit "$GP_COMMIT" --source-date-epoch "$SOURCE_DATE_EPOCH" --lockfile "$root/package-lock.json" \
  --sbom sbom.cdx.json --tree-clean "$tree_clean" --tag-commit "$tag_commit" > "$OUT_DIR/release-manifest.json"
channel="$(node -p 'require(process.argv[1]).channel' "$OUT_DIR/release-manifest.json")"
echo "== release-build: channel=$channel"
if [ "$channel" = "release" ] && [ "$GP_BUILD_PROFILE" != "lean" ]; then
  rm -f "$OUT_DIR/$tarball" "$OUT_DIR/sbom.cdx.json" "$OUT_DIR/release-manifest.json" "${readers[@]/#/$OUT_DIR/}"
  gp_die "GP_BUILD_PROFILE=$GP_BUILD_PROFILE is refused for channel=release (official releases must use lean profile)"
fi
# Tagged local builds must satisfy the same matrix gate even without GP_REQUIRE_RELEASE.
if [ "$channel" = "release" ] && [ "${GP_REQUIRE_RELEASE:-0}" != "1" ]; then
  node scripts/check-chain-matrix.mjs --release
fi
if [ "${GP_REQUIRE_RELEASE:-0}" = "1" ] && [ "$channel" != "release" ]; then
  node -e 'for (const r of require(process.argv[1]).channelReasons ?? []) console.error(`  - ${r}`)' "$OUT_DIR/release-manifest.json"
  gp_die "GP_REQUIRE_RELEASE=1 but this is a development build (reasons above)"
fi

( cd "$OUT_DIR" && for f in "$tarball" sbom.cdx.json release-manifest.json "${readers[@]}"; do
    printf '%s  %s\n' "$(gp_sha256 "$f")" "$f"
  done > SHA256SUMS )

echo "== release-build: done"
cat "$OUT_DIR/SHA256SUMS"
