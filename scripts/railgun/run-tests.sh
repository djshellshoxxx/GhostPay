#!/usr/bin/env bash
# Runs a node:test command and fails when it fails, or when the number of skipped tests is not the given one. node:test
# ends with success when a test was skipped, so the exit code alone does not show it.
#
#   bash scripts/railgun/run-tests.sh <expected skips> <command...>
set -euo pipefail
expected="$1"
shift
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
"$@" 2>&1 | tee "$log"
# The spec reporter writes "ℹ skipped 0" and the TAP reporter "# skipped 0". Colours are taken out first.
skipped="$(sed 's/\x1b\[[0-9;]*m//g' "$log" | sed -nE 's/^(ℹ|#) skipped ([0-9]+)$/\2/p')"
if [ "$skipped" != "$expected" ]; then
  echo "::error::expected $expected skipped test(s) and one summary, got '${skipped//$'\n'/, }': $*"
  exit 1
fi
