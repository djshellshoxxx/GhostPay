#!/bin/sh
# Build-time authenticity check for the Tor source archive. Used only by the Dockerfile
# build stage (and its tests); it is never copied into the runtime image.
#
#   verify-source.sh ARCHIVE ARCHIVE_NAME EXPECTED_SHA256 SUMS SUMS_SIGNATURE FINGERPRINT...
#
# Requires: SUMS (Tor's `<archive>.sha256sum`) carries a VALID detached OpenPGP signature
# made by a key whose PRIMARY fingerprint is one of the pinned FINGERPRINTs, SUMS lists
# exactly ARCHIVE_NAME with EXPECTED_SHA256 (the independent pin), and ARCHIVE hashes to
# it. The keyring is whatever GNUPGHOME holds; a forged key cannot carry a pinned primary
# fingerprint, so which keys are imported does not matter. Fails closed on any anomaly.
set -eu
umask 077

fail() { printf '%s\n' "Tor source verification failed: $1" >&2; exit 1; }

[ "$#" -ge 6 ] || fail 'expected ARCHIVE ARCHIVE_NAME EXPECTED_SHA256 SUMS SUMS_SIGNATURE FINGERPRINT...'
archive=$1; name=$2; expected=$3; sums=$4; signature=$5
shift 5

case "$name" in ''|*/*|*[!A-Za-z0-9._-]*) fail 'archive name is not a plain file name' ;; esac
printf '%s\n' "$expected" | grep -Eq '^[0-9a-f]{64}$' || fail 'the pinned SHA-256 is not 64 lowercase hex characters'
allowed=
for fingerprint in "$@"; do
  printf '%s\n' "$fingerprint" | grep -Eq '^[0-9A-F]{40}$' || fail 'a pinned fingerprint is not 40 uppercase hex characters'
  allowed="$allowed $fingerprint"
done
for path in "$archive" "$sums" "$signature"; do
  [ -f "$path" ] && [ ! -L "$path" ] || fail 'an input file is missing or is a link'
done
command -v gpg >/dev/null 2>&1 || fail 'gpg is not installed'

# 1. The signed checksum list must be authentic. VALIDSIG's last field is the primary key fingerprint.
status=$(gpg --batch --no-tty --status-fd 1 --verify "$signature" "$sums" 2>/dev/null) || status=
signer=
for candidate in $(printf '%s\n' "$status" | awk '$1 == "[GNUPG:]" && $2 == "VALIDSIG" { print $NF }'); do
  case "$allowed " in *" $candidate "*) signer=$candidate; break ;; esac
done
[ -n "$signer" ] || fail 'no valid signature from a pinned Tor release signing key'

# 2. The signed list must say exactly what the independent pin says.
[ "$(wc -l < "$sums")" -eq 1 ] || fail 'the signed checksum list must contain exactly one entry'
line=$(cat "$sums")
[ "$line" = "$expected  $name" ] || fail 'the signed checksum does not match the pinned SHA-256 for this archive'

# 3. The downloaded bytes must match.
printf '%s  %s\n' "$expected" "$archive" | sha256sum --check --status || fail 'the archive does not match the signed SHA-256'
printf 'Tor source %s verified: signed by %s, SHA-256 %s\n' "$name" "$signer" "$expected"
