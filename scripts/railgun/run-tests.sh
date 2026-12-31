#!/usr/bin/env bash
# Runs a node:test command and fails when it fails, or when the number of skipped or todo tests is not the given one.
# node:test ends with success when a test was skipped, and also when a test marked todo failed. So the exit code alone
# does not show either of them.
#
#   bash scripts/railgun/run-tests.sh <expected skips> <expected todos> <command...>
set -euo pipefail
skips="$1"
todos="$2"
shift 2
log="$(mktemp)"
trap 'rm -f "$log"' EXIT
"$@" 2>&1 | tee "$log"
# The spec reporter writes "ℹ skipped 0" and the TAP reporter "# skipped 0". Colours are taken out first.
summary="$(sed 's/\x1b\[[0-9;]*m//g' "$log" | sed -nE 's/^(ℹ|#) ((skipped|todo) [0-9]+)$/\2/p')"
if [ "$summary" != "skipped $skips"$'\n'"todo $todos" ]; then
  echo "::error::expected $skips skipped and $todos todo test(s) in one summary, got '${summary//$'\n'/, }': $*"
  exit 1
fi
