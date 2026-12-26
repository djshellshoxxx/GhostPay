#!/usr/bin/env bash
# Payment recovery matrix (REC-P1-04, REC-P1-07): the built GitHub Pages artifact against real local anvil chains.
#
#   bash apps/web/e2e/recovery-matrix/run.sh                       every case
#   bash apps/web/e2e/recovery-matrix/run.sh -g '\[S4\]'           one case (arguments go to `playwright test`)
#
# One deployment and one site build serve every case:
#   1. anvil (chain 31337) + the unmodified script/devnet/DeployDevnet.s.sol, then chain id 84532, a zero-fee OP oracle
#      and the signed devnet manifest: the same steps, in the same order, as scripts/beta/browser-devnet.sh;
#   2. that anvil writes its state to a file and exits; every case starts its OWN anvil from the file (fixtures.ts), so a
#      reorg, a clock change or a held mempool in one case cannot reach another, and cases run in parallel;
#   3. scripts/pages/build-pages.sh builds the lean Pages site once with that manifest, and this script serves it;
#   4. Playwright runs *.matrix.ts, and check-results.mjs prints one line per case and fails on a skipped, flaky,
#      missing or failed one. The *.matrix.ts name keeps the mocked suites (playwright.config.ts) from collecting them.
#
# Needs: Node >= 22, `npm ci --ignore-scripts && npm run build:libs`, Foundry v1.8.5 with solc 0.8.28.
# Env: RECOVERY_MATRIX_DIR=/abs/dir (outside the repository, new or from an earlier run) keeps the chain state, site and
#      results there and reuses them while the sources are unchanged; RECOVERY_MATRIX_WORKERS (default 3);
#      RECOVERY_MATRIX_WEB_PORT (default 4176); RECOVERY_MATRIX_STRICT=1 fails a case that shows a known open defect.
# Public anvil development keys only: local, world-known, no value.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
export PATH="$HOME/.foundry/bin:$PATH"
WEB_PORT="${RECOVERY_MATRIX_WEB_PORT:-4176}"
DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" # public anvil account 0
FEE_RECIPIENT="0x70997970C51812dc3A010C7d01b50e0d17dc79C8"                          # public anvil account 1
OP_GAS_PRICE_ORACLE="0x420000000000000000000000000000000000000F"
CANONICAL_ANNOUNCER="0x55649E01B5Df198D18D95b5cc5051630cfD45564"
ZERO_WORD_CODE="0x60206000f3" # answers every call with one zero word: no L1 data fee on this chain

die() { echo "recovery-matrix: $*" >&2; exit 1; }
for tool in anvil forge node curl git sha256sum flock; do command -v "$tool" >/dev/null || die "$tool not found"; done
case "$WEB_PORT" in 4173 | 4174 | 4175) die "port $WEB_PORT belongs to another Playwright suite" ;; esac

ANVIL_PID=""
SITE_PID=""
TEST_PID=""
WORK="${RECOVERY_MATRIX_DIR:-}"
KEEP=1
if [ -z "$WORK" ]; then WORK="$(mktemp -d "${TMPDIR:-/tmp}/ghostpay-recovery-matrix.XXXXXX")"; KEEP=0; fi
case "$WORK" in /*) ;; *) die "RECOVERY_MATRIX_DIR must be absolute" ;; esac
WORK="$(realpath -m "$WORK")"
# This directory is partly deleted and rebuilt, so it must be this script's own.
case "$WORK/" in "$ROOT"/*) die "RECOVERY_MATRIX_DIR must be outside the repository" ;; esac
mkdir -p "$WORK"
if [ ! -e "$WORK/.recovery-matrix" ] && [ -n "$(ls -A "$WORK")" ]; then die "$WORK is not empty and not from this script"; fi
exec 9>"$WORK/.recovery-matrix"
flock -n 9 || die "another run is using $WORK"
stop() { # <pid> [signal]
  if [ -n "$1" ] && kill -0 "$1" 2>/dev/null; then kill -s "${2:-TERM}" "$1" 2>/dev/null || true; wait "$1" 2>/dev/null || true; fi
}
cleanup() {
  local status=$?
  trap - INT TERM
  stop "$TEST_PID" INT # Playwright closes its browsers and the cases' chains only on this one
  stop "$SITE_PID"
  stop "$ANVIL_PID"
  if [ "$KEEP" = 0 ]; then
    if [ "$status" = 0 ]; then rm -rf "$WORK"; else echo "recovery-matrix: kept $WORK (exit $status)" >&2; fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# The site bundles the libraries from packages/*/dist, which nothing here rebuilds: refuse one that is older than its source.
check_libraries() {
  local pkg newer
  for pkg in "$ROOT"/packages/*; do
    [ -f "$pkg/package.json" ] && [ -d "$pkg/src" ] && grep -q '"build"' "$pkg/package.json" || continue
    [ -d "$pkg/dist" ] || die "$(basename "$pkg") is not built; run: npm run build:libs"
    newer="$(find "$pkg/src" -type f ! -name '*.test.*' ! -name '*.testutil.*' -newer "$(ls -td "$pkg"/dist/* | head -n1)" -print -quit)"
    [ -z "$newer" ] || die "${newer#"$ROOT/"} is newer than its build; run: npm run build:libs"
  done
}

# Everything the site build or the deployment reads. The matrix itself is not part of it.
fingerprint() {
  cd "$ROOT"
  { find apps/web packages scripts/pages scripts/testnet scripts/release -type f \
      \( -path '*/node_modules/*' -o -path '*/coverage/*' -o -path 'apps/web/dist/*' -o -path 'apps/web/e2e/*' \
         -o -path 'packages/*contracts/out/*' -o -path 'packages/*contracts/cache/*' \) -prune -o -type f -print0
    printf '%s\0' package-lock.json package.json tsconfig.base.json apps/web/e2e/devnet/prepare-devnet-manifest.mjs
  } | sort -z | xargs -0 sha256sum | sha256sum | cut -d' ' -f1
}

prepare_chain() {
  local log="$WORK/anvil-deploy.log" url="" reply code
  rpc() {
    reply="$(curl -sS --noproxy '*' --max-time 10 -X POST -H 'content-type: application/json' \
      --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":${2:-[]}}" "$url")" || return 1
    case "$reply" in *'"error"'*) echo "$reply" >&2; return 1 ;; esac
    printf '%s' "$reply"
  }
  echo "== deploy the contracts once on a local anvil"
  anvil --host 127.0.0.1 --port 0 --chain-id 31337 --dump-state "$WORK/chain.json" >"$log" 2>&1 9>&- &
  ANVIL_PID=$!
  for _ in $(seq 1 100); do
    url="$(sed -n 's/^Listening on \(127\.0\.0\.1:[0-9]*\).*/http:\/\/\1/p' "$log" | head -n1)"
    [ -n "$url" ] && break
    kill -0 "$ANVIL_PID" 2>/dev/null || die "anvil exited during startup"
    sleep 0.1
  done
  case "$(rpc web3_clientVersion)" in *'"anvil/'*) ;; *) die "no anvil on '$url'" ;; esac
  (
    cd "$ROOT/packages/contracts"
    export FOUNDRY_OUT="$WORK/forge-out" FOUNDRY_CACHE_PATH="$WORK/forge-cache" FOUNDRY_BROADCAST="$WORK/broadcast"
    code="$(forge inspect test/utils/ERC5564Announcer.sol:ERC5564Announcer deployedBytecode --offline)"
    case "$code" in 0x6*) ;; *) exit 1 ;; esac
    rpc anvil_setCode "[\"$CANONICAL_ANNOUNCER\",\"$code\"]" >/dev/null
    FEE_RECIPIENT="$FEE_RECIPIENT" DEVNET_ANNOUNCER="$CANONICAL_ANNOUNCER" \
      forge script script/devnet/DeployDevnet.s.sol:DeployDevnet --offline --rpc-url "$url" --broadcast \
      --private-key "$DEPLOYER_KEY" --slow >"$WORK/forge.log" 2>&1
  ) || { tail -n 30 "$WORK/forge.log" >&2 || true; die "deployment failed"; }
  rpc anvil_setChainId '[84532]' >/dev/null
  rpc anvil_setCode "[\"$OP_GAS_PRICE_ORACLE\",\"$ZERO_WORD_CODE\"]" >/dev/null
  rm -rf "$WORK/deployments" "$WORK/devnet.json"
  node "$ROOT/apps/web/e2e/devnet/prepare-devnet-manifest.mjs" --rpc "$url" \
    --broadcast "$WORK/broadcast/DeployDevnet.s.sol/31337/run-latest.json" \
    --artifacts "$WORK/forge-out" --out-dir "$WORK/deployments" --state "$WORK/devnet.json"
  kill -TERM "$ANVIL_PID"
  wait "$ANVIL_PID" || die "anvil did not save its state"
  ANVIL_PID=""
  [ -s "$WORK/chain.json" ] || die "chain state missing"
}

build_site() {
  echo "== build the Pages site once"
  rm -rf "$WORK/pages"
  GHOSTPAY_PAGES_DEPLOYMENTS_DIR="$WORK/deployments" GHOSTPAY_PAGES_DEV=1 GHOSTPAY_PAGES_ORIGIN="http://localhost:$WEB_PORT" \
    GHOSTPAY_RELEASE_PUBKEYS="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).publicKey' "$WORK/devnet.json")" \
    bash "$ROOT/scripts/pages/build-pages.sh" "$WORK/pages" >"$WORK/build.log" 2>&1 || { tail -n 40 "$WORK/build.log" >&2; die "site build failed"; }
}

check_libraries
WANT="$(fingerprint) $WEB_PORT"
if [ "$(cat "$WORK/fingerprint" 2>/dev/null || true)" = "$WANT" ]; then
  echo "== reuse the chain state and site in $WORK (sources unchanged)"
else
  rm -f "$WORK/fingerprint"
  prepare_chain
  build_site
  [ "$(fingerprint) $WEB_PORT" = "$WANT" ] || die "the sources changed during the build; run again"
  printf '%s\n' "$WANT" >"$WORK/fingerprint"
fi

RUN="$WORK/run-$$"
mkdir -p "$RUN"
# This script owns the server, so the cases can only reach the site built above: a port that is in use is an error.
SITE_URL="http://localhost:$WEB_PORT/GhostPay/"
if curl -s --noproxy '*' --max-time 2 -o /dev/null "$SITE_URL"; then die "port $WEB_PORT is in use"; fi
node "$ROOT/scripts/pages/serve-pages.mjs" "$WORK/pages/site" --port "$WEB_PORT" --base /GhostPay/ >"$RUN/site.log" 2>&1 9>&- &
SITE_PID=$!
for _ in $(seq 1 100); do
  curl -sf --noproxy '*' --max-time 2 -o "$RUN/index.html" "$SITE_URL" && break
  kill -0 "$SITE_PID" 2>/dev/null || { cat "$RUN/site.log" >&2; die "the site server stopped"; }
  sleep 0.1
done
kill -0 "$SITE_PID" 2>/dev/null && cmp -s "$RUN/index.html" "$WORK/pages/site/index.html" || die "port $WEB_PORT does not serve this build"

echo "== playwright ($SITE_URL, one anvil per case)"
status=0
# In the background, so that a signal to this script stops the run at once.
(
  cd "$ROOT/apps/web"
  export RECOVERY_MATRIX_WORK="$WORK" RECOVERY_MATRIX_RUN="$RUN" RECOVERY_MATRIX_WEB_PORT="$WEB_PORT"
  exec node "$ROOT/node_modules/@playwright/test/cli.js" test -c e2e/recovery-matrix/playwright.config.ts --trace off "$@"
) 9>&- &
TEST_PID=$!
wait "$TEST_PID" || status=$?
TEST_PID=""
kill -0 "$SITE_PID" 2>/dev/null || { echo "recovery-matrix: the site server stopped during the run" >&2; status=1; }
node "$HERE/check-results.mjs" "$RUN/results.json" "$#" || status=1
exit "$status"
