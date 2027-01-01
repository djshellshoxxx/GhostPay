#!/usr/bin/env bash
# GhostPay testnet deployment driver (Deploy.s.sol: router + sweep relayer against an ERC-5564 announcer).
#
# Usage: scripts/testnet/deploy.sh <network> [simulate|rehearse|broadcast]
#   networks : sepolia (11155111) | base-sepolia (84532) | op-sepolia (11155420) | arbitrum-sepolia (421614)
#              | polygon-amoy (80002) | hoodi (560048)
#   simulate : (default) forge script WITHOUT --broadcast against RPC_URL. Sends nothing, needs no key.
#   rehearse : full dry run on a throw-away LOCAL anvil that reports the target chain id (no fork, no network):
#              etches the locally compiled reference announcer (or REHEARSE_ANNOUNCER_RUNTIME_HEX if supplied) at the
#              canonical address, runs the real Deploy.s.sol with the public anvil dev key, builds + validates a
#              manifest into a temp dir, then discards everything.
#   broadcast: REAL deployment. Refuses unless CONFIRM_BROADCAST=1 AND a signer is supplied by the human.
#
# Env:
#   RPC_URL            required for simulate/broadcast (https endpoint of the target testnet)
#   FEE_RECIPIENT      required (not the deployer; EOA/multisig able to receive ETH and the fee token)
#   KEYSTORE_ACCOUNT   broadcast signer: name of a `cast wallet import` keystore (preferred; forge prompts for the password)
#   PRIVATE_KEY        broadcast signer alternative, supplied by the human (visible in `ps` while forge runs: prefer keystore)
#   DEPLOYER_ADDRESS   simulate: REQUIRED public address of your funded testnet deployer (forge needs a funded sender to estimate gas)
#   CONFIRM_BROADCAST  must be exactly 1 for broadcast
#   GAS_MULTIPLIER     optional integer percentage in 100..1000 forwarded to `forge script` as `--gas-estimate-multiplier`
#                      (unset uses forge's default; e.g. 800 on Ethereum Sepolia when broadcast needs extra gas headroom)
#   REHEARSE_ANNOUNCER_RUNTIME_HEX : optional non-empty 0x runtime bytecode hex etched in `rehearse` instead of the
#                      locally compiled ERC5564Announcer.json artifact (preserves EXPECTED_ANNOUNCER_CODEHASH when set)
#   ANNOUNCER / ALLOW_CUSTOM_ANNOUNCER / EXPECTED_ANNOUNCER_CODEHASH : see packages/contracts/script/Deploy.s.sol
#                      (never bypassed in simulate or broadcast)
# No key, address or RPC URL is stored by this script. Exit codes: 0 ok, 1 failed check, 2 usage.
set -euo pipefail
shopt -u xpg_echo
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export PATH="$PATH:/root/.foundry/bin"
CONTRACTS="$ROOT/packages/contracts"
CANONICAL_ANNOUNCER=0x55649E01B5Df198D18D95b5cc5051630cfD45564
DEV_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80 # public anvil account 0, local rehearsal only

network="${1:-}"
mode="${2:-simulate}"
case "$network" in
  sepolia) chain_id=11155111 ;;
  base-sepolia) chain_id=84532 ;;
  op-sepolia) chain_id=11155420 ;;
  arbitrum-sepolia) chain_id=421614 ;;
  polygon-amoy) chain_id=80002 ;;
  hoodi) chain_id=560048 ;;
  *) echo "usage: $0 <sepolia|base-sepolia|op-sepolia|arbitrum-sepolia|polygon-amoy|hoodi> [simulate|rehearse|broadcast]" >&2; exit 2 ;;
esac
# Explicit ASCII character lists, not ranges: under some UTF-8 locales [0-9a-f] also matches non-ASCII digits.
RE_ADDR='^0x[0123456789abcdefABCDEF]{40}$'
RE_KEY='^(0x)?[0123456789abcdefABCDEF]{64}$'
RE_CODE='^0x([0123456789abcdefABCDEF][0123456789abcdefABCDEF])+$'
RE_GAS='^[123456789][0123456789]{2,3}$'
RE_PORT='^[123456789][0123456789]{0,4}$'
die() { echo "REFUSED: $*" >&2; exit 1; }
# Untrusted values (RPC answers) are printed only as printable ASCII up to 200 characters, else a fixed placeholder;
# pure bash, so it cannot fail open. Same rule as packages/contracts/scripts/pre-deploy-check.sh.
show() {
  local LC_ALL=C v="${1-}"
  if [[ $v =~ ^[\ -~]{0,200}$ ]]; then printf '%s' "$v"
  else printf '<hidden: %s bytes, not plain printable text>' "${#v}"; fi
}
case "$mode" in simulate | rehearse | broadcast) ;; *) echo "unknown mode '$(show "$mode")'" >&2; exit 2 ;; esac

[[ "${FEE_RECIPIENT:-}" =~ $RE_ADDR ]] || die "FEE_RECIPIENT must be set to a 0x address"
gas_args=()
if [[ -n "${GAS_MULTIPLIER:-}" ]]; then
  [[ "$GAS_MULTIPLIER" =~ $RE_GAS ]] || die "GAS_MULTIPLIER must be an integer percentage in 100..1000"
  if (( 10#$GAS_MULTIPLIER < 100 || 10#$GAS_MULTIPLIER > 1000 )); then
    die "GAS_MULTIPLIER must be an integer percentage in 100..1000"
  fi
  gas_args=(--gas-estimate-multiplier "$GAS_MULTIPLIER")
fi
command -v forge >/dev/null || die "forge not on PATH"
command -v cast >/dev/null || die "cast not on PATH"
BROADCAST_DIR="$CONTRACTS/broadcast/Deploy.s.sol/$chain_id"

# ---------------------------------------------------------------- rehearse (local anvil, no network)
if [[ "$mode" == rehearse ]]; then
  command -v anvil >/dev/null || die "anvil not on PATH"
  [[ ! -e "$BROADCAST_DIR/run-latest.json" ]] || die "$BROADCAST_DIR/run-latest.json exists (a real deployment record?); move it away before a rehearsal"
  rehearse_env_cmd=()
  if [[ -n "${REHEARSE_ANNOUNCER_RUNTIME_HEX:-}" ]]; then
    [[ "$REHEARSE_ANNOUNCER_RUNTIME_HEX" =~ $RE_CODE ]] || die "REHEARSE_ANNOUNCER_RUNTIME_HEX must be non-empty even-length 0x hex bytecode"
    runtime="$REHEARSE_ANNOUNCER_RUNTIME_HEX"
  else
    announcer_artifact="$CONTRACTS/out/ERC5564Announcer.sol/ERC5564Announcer.json"
    [[ -f "$announcer_artifact" ]] || die "missing forge artifact; run 'forge build' in packages/contracts"
    runtime="$(node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(j.deployedBytecode?.object ?? "")' "$announcer_artifact")"
    [[ -n "$runtime" ]] || die "missing forge artifact; run 'forge build' in packages/contracts"
    if [[ -n "${EXPECTED_ANNOUNCER_CODEHASH:-}" ]]; then
      echo "WARN: rehearse etches locally compiled reference ERC5564Announcer bytecode; ignoring EXPECTED_ANNOUNCER_CODEHASH (set REHEARSE_ANNOUNCER_RUNTIME_HEX to rehearse with pinned canonical bytecode)" >&2
      rehearse_env_cmd=(env -u EXPECTED_ANNOUNCER_CODEHASH)
    fi
  fi
  port="${REHEARSE_PORT:-18546}"
  [[ "$port" =~ $RE_PORT ]] && (( 10#$port <= 65535 )) || die "REHEARSE_PORT must be a valid TCP port (1..65535)"
  tmp="$(mktemp -d)"
  # Both Forge calls change directory. Keep their records in this rehearsal even with a relative TMPDIR.
  [[ "$tmp" == /* ]] || tmp="$PWD/$tmp"
  apid=
  cleanup() {
    if [[ -n "$apid" ]]; then kill "$apid" 2>/dev/null || true; fi
    rm -rf -- "$tmp"
  }
  trap cleanup EXIT
  export FOUNDRY_BROADCAST="$tmp/broadcast"
  export FOUNDRY_CACHE_PATH="$tmp/cache"
  mkdir -p "$FOUNDRY_BROADCAST" "$FOUNDRY_CACHE_PATH"
  anvil --host 127.0.0.1 --port "$port" --chain-id "$chain_id" --silent >"$tmp/anvil.log" 2>&1 &
  apid=$!
  local_rpc="http://127.0.0.1:$port"
  for _ in $(seq 1 50); do cast chain-id --rpc-url "$local_rpc" >/dev/null 2>&1 && break; sleep 0.2; done
  [[ "$(cast chain-id --rpc-url "$local_rpc")" == "$chain_id" ]] || die "local anvil did not come up with chain id $chain_id"
  cast rpc anvil_setCode "$CANONICAL_ANNOUNCER" "$runtime" --rpc-url "$local_rpc" >/dev/null
  # Same flags a real run uses, only the signer (public dev key) and RPC differ.
  (cd "$CONTRACTS" && ${rehearse_env_cmd[@]+"${rehearse_env_cmd[@]}"} forge script script/Deploy.s.sol --rpc-url "$local_rpc" --broadcast --slow --private-key "$DEV_KEY" ${gas_args[@]+"${gas_args[@]}"})
  out="$tmp/$chain_id.json"
  node "$ROOT/scripts/testnet/make-manifest.mjs" --rpc "$local_rpc" --broadcast "$FOUNDRY_BROADCAST/Deploy.s.sol/$chain_id/run-latest.json" --out "$out"
  ROUTER="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).router)' "$out")"
  RELAYER="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sweepRelayer)' "$out")"
  (cd "$CONTRACTS" && ROUTER="$ROUTER" SWEEP_RELAYER="$RELAYER" forge script script/SmokeSepolia.s.sol --rpc-url "$local_rpc")
  echo "REHEARSAL OK for $network ($chain_id): Deploy.s.sol, make-manifest.mjs and SmokeSepolia.s.sol all passed locally. Nothing persisted."
  exit 0
fi

# ---------------------------------------------------------------- simulate / broadcast against RPC_URL
is_onion_url() {
  local raw="${1-}"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const raw = (process.argv[1] || "").trim();
      const norm = (h) => h.replace(/\.+$/, "").toLowerCase();
      let parsedHost = "";
      try { parsedHost = new URL(raw).hostname; } catch {}
      if (!parsedHost) {
        const stripped = raw.replace(/^(?:[a-zA-Z][a-zA-Z0-9+.-]*:[/\\]+|(?:https?|wss?):)/i, "").replace(/^[/\\]+/, "");
        const auth = stripped.split(/[/?#\\]/)[0] || "";
        const hostPort = auth.split("@").pop() || "";
        if (/%|[\s\x00-\x1f\x7f]|[^\x20-\x7e]/.test(hostPort)) process.exit(0);
        if (hostPort.startsWith("[")) {
          if (!/^\[(?:[0-9a-fA-F:]+|[0-9a-fA-F:]*:\d{1,3}(?:\.\d{1,3}){3})\](?::\d*)?$/.test(hostPort)) process.exit(0);
          process.exit(10);
        }
        parsedHost = hostPort.replace(/:.*$/, "");
      }
      process.exit(norm(parsedHost).endsWith(".onion") ? 0 : 10);
    ' "$raw" || { local rc=$?; [[ "$rc" -ne 10 ]]; }
    local rc=$?
    return "$rc"
  fi
  local LC_ALL=C
  local auth="$raw"
  auth="${auth#"${auth%%[![:space:]]*}"}"
  auth="${auth%"${auth##*[![:space:]]}"}"
  if [[ "$auth" =~ ^([a-zA-Z][a-zA-Z0-9+.-]*):[/\\]+ ]]; then
    auth="${auth#"${BASH_REMATCH[0]}"}"
  elif [[ "$auth" =~ ^([Hh][Tt][Tt][Pp][Ss]?|[Ww][Ss][Ss]?): ]]; then
    auth="${auth#"${BASH_REMATCH[0]}"}"
  fi
  while [[ "$auth" == /* || "$auth" == \\* ]]; do auth="${auth#?}"; done
  auth="${auth%%[/?#\\]*}"
  local hostPort="${auth##*@}"
  # Fail closed when authority holds percent-encoding, whitespace/control, or non-ASCII bytes bash cannot normalize.
  if [[ "$hostPort" == *%* || "$hostPort" =~ [[:space:][:cntrl:]] || "$hostPort" =~ [^[:print:]] ]]; then return 0; fi
  if [[ "$hostPort" == \[* ]]; then
    if [[ ! "$hostPort" =~ ^\[([0-9a-fA-F:]+|[0-9a-fA-F:]*:[0-9]{1,3}(\.[0-9]{1,3}){3})\](:[0-9]*)?$ ]]; then return 0; fi
    return 1
  fi
  local host="${hostPort%%:*}"
  host="$(printf '%s' "$host" | tr '[:upper:]' '[:lower:]')"
  while [[ "$host" == *. ]]; do host="${host%.}"; done
  [[ "$host" == *.onion ]]
}

[[ -n "${RPC_URL:-}" ]] || die "RPC_URL is required"
if is_onion_url "$RPC_URL"; then die "RPC_URL must not use a .onion host (Foundry would look it up in local DNS)"; fi
actual="$(cast chain-id --rpc-url "$RPC_URL" 2>/dev/null || true)"
[[ "$actual" == "$chain_id" ]] || die "RPC_URL reports chain id '$(show "${actual:-unreachable}")', expected $chain_id for $network"

SENDER="${DEPLOYER_ADDRESS:-}" FEE_RECIPIENT="$FEE_RECIPIENT" RPC_URL="$RPC_URL" bash "$CONTRACTS/scripts/pre-deploy-check.sh" router

if [[ "$mode" == simulate ]]; then
  [[ "${DEPLOYER_ADDRESS:-}" =~ $RE_ADDR ]] || die "simulate needs DEPLOYER_ADDRESS (public address of the funded deployer)"
  (cd "$CONTRACTS" && forge script script/Deploy.s.sol --rpc-url "$RPC_URL" --sender "$DEPLOYER_ADDRESS" ${gas_args[@]+"${gas_args[@]}"})
  echo "SIMULATION ONLY: nothing was broadcast."
  exit 0
fi

# broadcast
[[ "${CONFIRM_BROADCAST:-}" == 1 ]] || die "broadcast needs CONFIRM_BROADCAST=1"
signer_args=()
if [[ -n "${KEYSTORE_ACCOUNT:-}" && -n "${PRIVATE_KEY:-}" ]]; then die "set only one of KEYSTORE_ACCOUNT and PRIVATE_KEY"; fi
if [[ -n "${KEYSTORE_ACCOUNT:-}" ]]; then signer_args=(--account "$KEYSTORE_ACCOUNT")
elif [[ -n "${PRIVATE_KEY:-}" ]]; then
  [[ "$PRIVATE_KEY" =~ $RE_KEY ]] || die "PRIVATE_KEY is not a 32-byte hex key"
  pk_norm="$(printf '%s' "${PRIVATE_KEY#0x}" | tr '[:upper:]' '[:lower:]')"
  [[ "$pk_norm" != "${DEV_KEY#0x}" ]] || die "refusing the public anvil dev key on a public network"
  signer_args=(--private-key "$PRIVATE_KEY")
else die "no signer: set KEYSTORE_ACCOUNT (preferred) or PRIVATE_KEY"; fi
[[ ! -e "$BROADCAST_DIR/run-latest.json" ]] || die "$BROADCAST_DIR/run-latest.json already exists (earlier deployment). Archive it or use --resume manually"
# make-manifest runs after the broadcast, and unlike forge it speaks only http(s), follows no redirect and takes no .onion
# URL: try its way first. Exit status 0 is not proof that it read anything, so it must also print the expected chain id.
# Its errors are dropped: they can repeat an RPC answer or the URL.
checked="$(node "$ROOT/scripts/testnet/make-manifest.mjs" --check-rpc --rpc "$RPC_URL" 2>/dev/null)" || checked=
[[ "$checked" == "$chain_id" ]] \
  || die "make-manifest.mjs did not read chain id $chain_id from RPC_URL, which must be an http(s) URL. Pass the final one (no redirect, no .onion) and run 'npm run build:libs'. To see the reason, run from the repository root: node scripts/testnet/make-manifest.mjs --check-rpc --rpc \"\$RPC_URL\" (its output can show the URL with its key: do not paste or log it). Nothing was broadcast"

(cd "$CONTRACTS" && forge script script/Deploy.s.sol --rpc-url "$RPC_URL" --broadcast --slow "${signer_args[@]}" ${gas_args[@]+"${gas_args[@]}"})

manifest_args=(--rpc "$RPC_URL" --broadcast "$BROADCAST_DIR/run-latest.json" --out "$ROOT/deployments/$chain_id.json")
node "$ROOT/scripts/testnet/make-manifest.mjs" "${manifest_args[@]}"
ROUTER="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).router)' "$ROOT/deployments/$chain_id.json")"
RELAYER="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sweepRelayer)' "$ROOT/deployments/$chain_id.json")"
(cd "$CONTRACTS" && ROUTER="$ROUTER" SWEEP_RELAYER="$RELAYER" forge script script/SmokeSepolia.s.sol --rpc-url "$RPC_URL")
echo "DEPLOYED $network ($chain_id). Next: scripts/testnet/verify-sources.sh $network; sign deployments/$chain_id.json offline, then explicitly copy the signed file to apps/web/deployments/$chain_id.json, validate with pinned release keys, and review the PR."
