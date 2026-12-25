#!/usr/bin/env bash
# One build and one local chain shared by every experience run (see README.md in this directory).
#
#   fixture.sh up      start anvil, deploy, sign the devnet manifest, build the lean Pages site and serve it
#   fixture.sh down    stop both processes this script started and remove its state directory
#
# The steps are those of scripts/beta/browser-devnet.sh (BROWSER_DEVNET_MODE=pages); that runner tears everything down
# after one Playwright run, while this one stays up so that several engines and measurements use the same bytes.
# Loopback only, public anvil dev keys only, nothing is written to the source tree.
# Env: EXPERIENCE_DIR (state directory, absolute path), EXPERIENCE_RPC_PORT (8556), EXPERIENCE_WEB_PORT (4185).
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
WORK="${EXPERIENCE_DIR:-${TMPDIR:-/tmp}/ghostpay-experience}"
PORT="${EXPERIENCE_RPC_PORT:-8556}"
WEB_PORT="${EXPERIENCE_WEB_PORT:-4185}"
RPC_URL="http://127.0.0.1:${PORT}"
export PATH="$HOME/.foundry/bin:$PATH"

# Public anvil development accounts (same as scripts/beta/browser-devnet.sh). LOCAL ONLY.
DEV_DEPLOYER_KEY="0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"
DEV_FEE_RECIPIENT="0x70997970C51812dc3A010C7d01b50e0d17dc79C8"
OP_GAS_PRICE_ORACLE="0x420000000000000000000000000000000000000F"
CANONICAL_ANNOUNCER="0x55649E01B5Df198D18D95b5cc5051630cfD45564"
ZERO_WORD_CODE="0x60206000f3"

die() { echo "experience fixture: $*" >&2; exit 1; }
rpc() {
  local reply
  reply="$(curl -sS --noproxy '*' --max-time 10 -X POST -H 'content-type: application/json' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":${2:-[]}}" "$RPC_URL")" || return 1
  case "$reply" in *'"error"'*) echo "$reply" >&2; return 1 ;; esac
  printf '%s' "$reply"
}
stop() { # stop <pid file> <text of its command line>: only a process this script started, never a reused pid
  local pid
  [ -f "$1" ] || return 0
  pid="$(cat "$1")"
  if [[ "$pid" =~ ^[0-9]+$ ]] && [[ "$(ps -o args= -p "$pid" 2>/dev/null)" == *"$2"* ]]; then kill "$pid" 2>/dev/null || true; fi
  rm -f "$1"
}
down() {
  # The marker proves this directory was created here; anything else is left alone.
  [ -f "$WORK/.ghostpay-experience" ] || return 0
  stop "$WORK/web.pid" "$WORK/pages/site"
  stop "$WORK/anvil.pid" "anvil --host 127.0.0.1 --port "
  rm -rf "$WORK"
}

case "$WORK" in /*) ;; *) die "EXPERIENCE_DIR must be an absolute path" ;; esac
case "${1:-}" in
  down) down; exit 0 ;;
  up) ;;
  *) die "usage: fixture.sh up|down" ;;
esac

for tool in anvil forge node curl; do command -v "$tool" >/dev/null || die "$tool not found"; done
[ ! -e "$WORK" ] || die "$WORK already exists; run 'fixture.sh down' first"
if curl -s --noproxy '*' --max-time 1 "$RPC_URL" >/dev/null 2>&1; then die "something already listens on $RPC_URL"; fi
if curl -s --noproxy '*' --max-time 1 -o /dev/null "http://localhost:$WEB_PORT/" 2>&1; then die "something already listens on port $WEB_PORT"; fi
mkdir -p "$WORK"
touch "$WORK/.ghostpay-experience"
ready=0
trap 'status=$?; [ "$ready" -eq 1 ] || { tail -n 20 "$WORK"/*.log >&2 2>/dev/null || true; down; }; exit "$status"' EXIT

nohup anvil --host 127.0.0.1 --port "$PORT" --chain-id 31337 >"$WORK/anvil.log" 2>&1 &
echo $! >"$WORK/anvil.pid"
for _ in $(seq 1 50); do rpc eth_chainId >/dev/null 2>&1 && break; sleep 0.2; done
case "$(rpc web3_clientVersion)" in *'"anvil/'*) ;; *) die "$RPC_URL is not anvil" ;; esac

export FOUNDRY_OUT="$WORK/forge-out" FOUNDRY_CACHE_PATH="$WORK/forge-cache" FOUNDRY_BROADCAST="$WORK/broadcast"
cd "$ROOT/packages/contracts"
code="$(forge inspect test/utils/ERC5564Announcer.sol:ERC5564Announcer deployedBytecode --offline)"
case "$code" in 0x6*) ;; *) die "unexpected announcer bytecode" ;; esac
rpc anvil_setCode "[\"$CANONICAL_ANNOUNCER\",\"$code\"]" >/dev/null
FEE_RECIPIENT="$DEV_FEE_RECIPIENT" DEVNET_ANNOUNCER="$CANONICAL_ANNOUNCER" \
  forge script script/devnet/DeployDevnet.s.sol:DeployDevnet --offline --rpc-url "$RPC_URL" --broadcast \
  --private-key "$DEV_DEPLOYER_KEY" --slow >"$WORK/forge.log" 2>&1
rpc anvil_setChainId '[84532]' >/dev/null
rpc anvil_setCode "[\"$OP_GAS_PRICE_ORACLE\",\"$ZERO_WORD_CODE\"]" >/dev/null
node "$ROOT/apps/web/e2e/devnet/prepare-devnet-manifest.mjs" --rpc "$RPC_URL" \
  --broadcast "$WORK/broadcast/DeployDevnet.s.sol/31337/run-latest.json" --artifacts "$WORK/forge-out" \
  --out-dir "$WORK/deployments" --state "$WORK/devnet.json"

GHOSTPAY_PAGES_DEPLOYMENTS_DIR="$WORK/deployments" GHOSTPAY_PAGES_DEV=1 GHOSTPAY_PAGES_ORIGIN="http://localhost:$WEB_PORT" \
  GHOSTPAY_RELEASE_PUBKEYS="$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).publicKey' "$WORK/devnet.json")" \
  bash "$ROOT/scripts/pages/build-pages.sh" "$WORK/pages" >"$WORK/build.log" 2>&1
nohup node "$ROOT/scripts/pages/serve-pages.mjs" "$WORK/pages/site" --port "$WEB_PORT" --base /GhostPay/ >"$WORK/web.log" 2>&1 &
echo $! >"$WORK/web.pid"
for _ in $(seq 1 50); do
  kill -0 "$(cat "$WORK/web.pid")" 2>/dev/null || die "the site server stopped"
  if curl -sf --noproxy '*' -o /dev/null "http://localhost:$WEB_PORT/GhostPay/"; then
    ready=1
    echo "experience fixture: http://localhost:$WEB_PORT/GhostPay/ (state in $WORK)"
    exit 0
  fi
  sleep 0.2
done
die "site did not start"
