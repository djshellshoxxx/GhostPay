#!/usr/bin/env bash
# Prints the effective deployment configuration WITHOUT broadcasting anything and applies the same
# static checks as the forge scripts. Read-only chain queries (cast call / code) run only when RPC_URL
# is set. Never reads or needs a private key.
#
# Usage:  scripts/pre-deploy-check.sh router|policy
#   router: FEE_RECIPIENT [ANNOUNCER] [ALLOW_CUSTOM_ANNOUNCER=1] [EXPECTED_ANNOUNCER_CODEHASH]
#   policy: FEE_RECIPIENT FEE_TOKEN FLAT_FEE MAX_FLAT_FEE
#   both:   [ALLOWED_CHAIN_IDS=1,8453] [ALLOW_LOCAL=1] [RPC_URL] [SENDER=<broadcaster address>]
#   DRY_RUN=1 additionally runs `forge script` WITHOUT --broadcast (needs RPC_URL).
# Exit status 0 = all checks passed, 1 = at least one check failed.
set -uo pipefail
shopt -u xpg_echo # echo never interprets backslash escapes in values
# lower() needs tr; without it the zero-address and codehash comparisons would silently fail open.
command -v tr >/dev/null 2>&1 || { echo "pre-deploy-check: tr is required" >&2; exit 2; }
cd "$(dirname "$0")/.."

CANONICAL_ANNOUNCER=0x55649E01B5Df198D18D95b5cc5051630cfD45564
TESTNETS=(11155111 84532 11155420 421614 80002 560048)
mode="${1:-}"
fail=0
bad() { echo "FAIL  $*"; fail=1; }
ok()  { echo "ok    $*"; }
warn() { echo "WARN  $*"; }
lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
# Explicit ASCII character lists, not ranges: under some UTF-8 locales [0-9] also matches non-ASCII digits.
RE_DEC='^[0123456789]+$'
RE_ADDR='^0x[0123456789abcdefABCDEF]{40}$'
RE_CODE='^0x([0123456789abcdefABCDEF][0123456789abcdefABCDEF])+$'
RE_EMPTY_ENTRY=$'(^|,)[ \t]*(,|$)'
is_addr() { [[ "${1:-}" =~ $RE_ADDR ]]; }
is_dec() { [[ "${1:-}" =~ $RE_DEC ]]; }
# Inputs (environment, RPC answers, a token's symbol()) are untrusted and must never reach the terminal raw: a control
# sequence could recolour, overwrite (\r) or hyperlink (OSC 8) the verdict lines. Only printable ASCII up to 200
# characters is shown; anything else is replaced by a fixed-form placeholder, never a partial or escaped copy.
show() {
  # Pure bash (no external tools, so it cannot fail open): printable ASCII 0x20-0x7e only, at most 200 characters.
  local LC_ALL=C v="${1-}"
  if [[ $v =~ ^[\ -~]{0,200}$ ]]; then printf '%s' "$v"
  else printf '<hidden: %s bytes, not plain printable text>' "${#v}"; fi
}
is_zero() { [[ "$(lower "${1:-}")" == "0x0000000000000000000000000000000000000000" ]]; }

case "$mode" in router|policy) ;; *) echo "usage: $0 router|policy" >&2; exit 2 ;; esac

echo "== effective configuration ($mode) =="
echo "RPC_URL                    : $([[ -n "${RPC_URL:-}" ]] && echo '<set, hidden>' || echo '<unset>')"
echo "SENDER                     : $(show "${SENDER:-<unset>}")"
echo "FEE_RECIPIENT              : $(show "${FEE_RECIPIENT:-<unset>}")"
echo "ALLOWED_CHAIN_IDS          : $(show "${ALLOWED_CHAIN_IDS:-<unset>}")"
echo "ALLOW_LOCAL                : $(show "${ALLOW_LOCAL:-<unset>}")"
if [[ "$mode" == router ]]; then
  echo "ANNOUNCER (effective)      : $(show "${ANNOUNCER:-$CANONICAL_ANNOUNCER}")${ANNOUNCER:+ (from env)}"
  echo "ALLOW_CUSTOM_ANNOUNCER     : $(show "${ALLOW_CUSTOM_ANNOUNCER:-<unset>}")"
  echo "EXPECTED_ANNOUNCER_CODEHASH: $(show "${EXPECTED_ANNOUNCER_CODEHASH:-<unset>}")"
else
  echo "FEE_TOKEN                  : $(show "${FEE_TOKEN:-<unset>}")"
  echo "FLAT_FEE                   : $(show "${FLAT_FEE:-<unset>}")"
  echo "MAX_FLAT_FEE               : $(show "${MAX_FLAT_FEE:-<unset>}")"
fi
echo

echo "== static checks =="
if [[ -z "${FEE_RECIPIENT:-}" ]] || is_zero "$FEE_RECIPIENT"; then bad "FEE_RECIPIENT unset or zero"
elif ! is_addr "$FEE_RECIPIENT"; then bad "FEE_RECIPIENT is not an address"
else ok "FEE_RECIPIENT is a non-zero address"; fi
if [[ -n "${SENDER:-}" && -n "${FEE_RECIPIENT:-}" && "$(lower "$SENDER")" == "$(lower "$FEE_RECIPIENT")" ]]; then
  bad "FEE_RECIPIENT equals the broadcaster (SENDER)"
elif [[ -z "${SENDER:-}" ]]; then warn "SENDER not given: cannot check FEE_RECIPIENT != broadcaster (the script re-checks at run time)"; fi

# Allowlist: strict parse like the forge script (only spaces and tabs trimmed, ASCII digits only). [[:space:]] is wider
# and locale-dependent, and `read` would silently drop everything after a newline.
allowed_extra=()
if [[ -n "${ALLOWED_CHAIN_IDS:-}" ]]; then
  [[ "$ALLOWED_CHAIN_IDS" =~ $RE_EMPTY_ENTRY ]] && bad "ALLOWED_CHAIN_IDS contains an empty entry"
  [[ "$ALLOWED_CHAIN_IDS" == *$'\n'* ]] && bad "ALLOWED_CHAIN_IDS contains a newline"
  IFS=',' read -r -a parts <<<"$ALLOWED_CHAIN_IDS"
  for p in "${parts[@]}"; do
    t="${p#"${p%%[!$' \t']*}"}"; t="${t%"${t##*[!$' \t']}"}"
    if is_dec "$t"; then allowed_extra+=("$t"); else bad "ALLOWED_CHAIN_IDS entry '$(show "$p")' is not a decimal number"; fi
  done
fi
[[ "${ALLOW_LOCAL:-}" == 1 ]] && warn "ALLOW_LOCAL=1: chain id 31337 will be accepted"

if [[ "$mode" == router ]]; then
  eff="${ANNOUNCER:-$CANONICAL_ANNOUNCER}"
  if ! is_addr "$eff"; then bad "ANNOUNCER is not an address"
  elif [[ "$(lower "$eff")" != "$(lower "$CANONICAL_ANNOUNCER")" ]]; then
    if [[ "${ALLOW_CUSTOM_ANNOUNCER:-}" == 1 ]]; then warn "custom announcer $eff allowed by ALLOW_CUSTOM_ANNOUNCER=1 (testnets only)"
    else bad "ANNOUNCER differs from the canonical announcer and ALLOW_CUSTOM_ANNOUNCER=1 is not set"; fi
  else ok "announcer is the canonical one"; fi
else
  if [[ -z "${FEE_TOKEN:-}" ]] || is_zero "$FEE_TOKEN" || ! is_addr "$FEE_TOKEN"; then bad "FEE_TOKEN unset, zero or not an address"; else ok "FEE_TOKEN is a non-zero address"; fi
  is_dec "${FLAT_FEE:-}" || bad "FLAT_FEE unset or not a decimal integer"
  is_dec "${MAX_FLAT_FEE:-}" || bad "MAX_FLAT_FEE unset or not a decimal integer (required, no default)"
  if is_dec "${FLAT_FEE:-}" && is_dec "${MAX_FLAT_FEE:-}"; then
    # Compare as decimal strings (values may exceed 64 bits): strip leading zeros, then length, then lexicographic.
    f="${FLAT_FEE#"${FLAT_FEE%%[!0]*}"}"; m="${MAX_FLAT_FEE#"${MAX_FLAT_FEE%%[!0]*}"}"
    if (( ${#f} > ${#m} )) || { (( ${#f} == ${#m} )) && [[ "$f" > "$m" ]]; }; then
      bad "FLAT_FEE ($(show "$FLAT_FEE")) exceeds MAX_FLAT_FEE ($(show "$MAX_FLAT_FEE"))"
    else ok "FLAT_FEE <= MAX_FLAT_FEE"; fi
  fi
  # Residual N1 (SEC-E2-01): a fee-charging factory freezes counterfactual funds if its fee token is upgradeable,
  # has a fee switch or can make its views revert. DeployPolicy refuses FLAT_FEE != 0 unless FEE_TOKEN_FREEZE_ACK
  # names exactly FEE_TOKEN; this mirrors that check.
  if [[ "${FLAT_FEE:-}" =~ ^[0-9]+$ && -n "${FLAT_FEE#"${FLAT_FEE%%[!0]*}"}" ]]; then
    if [[ -z "${FEE_TOKEN_FREEZE_ACK:-}" ]]; then bad "FLAT_FEE != 0 needs FEE_TOKEN_FREEZE_ACK=<FEE_TOKEN> (non-upgradeable, no fee switch; else use FLAT_FEE=0)"
    elif [[ "$FEE_TOKEN_FREEZE_ACK" != "${FEE_TOKEN:-}" ]]; then bad "FEE_TOKEN_FREEZE_ACK must exactly match the checksummed FEE_TOKEN spelling"
    else warn "FEE_TOKEN_FREEZE_ACK set: the operator states FEE_TOKEN is non-upgradeable with no fee switch, pause or blacklist"; fi
  elif [[ "${FLAT_FEE:-}" =~ ^0+$ ]]; then ok "FLAT_FEE is 0: no fee token call is made by the factory"; fi
fi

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

if [[ -n "${RPC_URL:-}" ]]; then
  if is_onion_url "$RPC_URL"; then bad "RPC_URL must not use a .onion host (Foundry would look it up in local DNS)"
  elif ! command -v cast >/dev/null; then warn "cast not found: skipping chain queries"
  else
    echo
    echo "== chain queries (read-only) =="
    chain=$(cast chain-id --rpc-url "$RPC_URL" 2>/dev/null || true)
    if [[ -z "$chain" ]]; then bad "cannot read chain id from RPC_URL"
    else
      echo "chainId                    : $(show "$chain")"
      allowed=0
      for c in "${TESTNETS[@]}" "${allowed_extra[@]:-}"; do [[ "$c" == "$chain" ]] && allowed=1; done
      [[ "$chain" == 31337 && "${ALLOW_LOCAL:-}" == 1 ]] && allowed=1
      (( allowed )) && ok "chain $(show "$chain") is allowed" || bad "chain $(show "$chain") is not a built-in testnet nor listed in ALLOWED_CHAIN_IDS"
    fi
    if [[ -n "${FEE_RECIPIENT:-}" ]] && is_addr "$FEE_RECIPIENT"; then
      rcode=$(cast code "$FEE_RECIPIENT" --rpc-url "$RPC_URL" 2>/dev/null || true)
      if [[ -z "$rcode" ]]; then warn "cannot read FEE_RECIPIENT code from RPC_URL"
      elif [[ "$rcode" != 0x ]]; then warn "FEE_RECIPIENT has code: it must accept plain ETH / the fee token and not be blacklistable"
      else ok "FEE_RECIPIENT is an EOA"; fi
    fi
    if [[ "$mode" == router ]]; then
      eff="${ANNOUNCER:-$CANONICAL_ANNOUNCER}"
      code=''
      # A non-address announcer already FAILed the static check; never pass it to cast or print it raw.
      is_addr "$eff" && code=$(cast code "$eff" --rpc-url "$RPC_URL" 2>/dev/null || true)
      if ! is_addr "$eff"; then warn "announcer chain queries skipped: $(show "$eff") is not an address"
      elif ! [[ $code =~ $RE_CODE ]]; then bad "announcer $(show "$eff") has no code on this chain"
      else
        h=$(cast keccak "$code" 2>/dev/null || true)
        echo "announcer codehash         : $(show "$h")"
        if [[ -n "${EXPECTED_ANNOUNCER_CODEHASH:-}" && "$(lower "$h")" != "$(lower "$EXPECTED_ANNOUNCER_CODEHASH")" ]]; then bad "announcer codehash differs from EXPECTED_ANNOUNCER_CODEHASH"; else ok "announcer has code"; fi
      fi
    else
      if [[ -n "${FEE_TOKEN:-}" ]] && is_addr "$FEE_TOKEN"; then
        code=$(cast code "$FEE_TOKEN" --rpc-url "$RPC_URL" 2>/dev/null || true)
        if ! [[ $code =~ $RE_CODE ]]; then bad "FEE_TOKEN has no code on this chain"
        else
          dec=$(cast call "$FEE_TOKEN" "decimals()(uint8)" --rpc-url "$RPC_URL" 2>/dev/null || true)
          sym=$(cast call "$FEE_TOKEN" "symbol()(string)" --rpc-url "$RPC_URL" 2>/dev/null || true)
          echo "FEE_TOKEN symbol/decimals  : $(show "${sym:-?}") / $(show "${dec:-?}")"
          [[ -z "$dec" ]] && warn "decimals() unavailable: check FLAT_FEE manually"
          [[ -n "$dec" ]] && is_dec "${FLAT_FEE:-}" && echo "FLAT_FEE in whole tokens   : $(show "$(cast format-units "$FLAT_FEE" "$dec" 2>/dev/null)")"
        fi
      fi
    fi
  fi
else
  warn "RPC_URL not set: chain id, code and decimals checks skipped"
fi

if [[ "${DRY_RUN:-}" == 1 ]]; then
  echo
  echo "== forge script dry run (no --broadcast) =="
  [[ -n "${RPC_URL:-}" ]] || { bad "DRY_RUN=1 needs RPC_URL"; }
  # forge would receive and may echo the sender verbatim.
  if [[ -n "${SENDER:-}" ]] && ! is_addr "$SENDER"; then bad "SENDER is not an address: $(show "$SENDER")"; fi
  if (( fail == 0 )); then
    target=script/Deploy.s.sol; [[ "$mode" == policy ]] && target=script/DeployPolicy.s.sol
    forge script "$target" --rpc-url "$RPC_URL" ${SENDER:+--sender "$SENDER"} || fail=1
  fi
fi

echo
if (( fail )); then echo "RESULT: FAILED (nothing was broadcast)"; exit 1; fi
echo "RESULT: all checks passed (nothing was broadcast)"
