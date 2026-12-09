#!/usr/bin/env bash
# GhostPay P13 real-TFHE arithmetic qualification runner (qualification only; not shipped).
# Usage: bash run.sh <out_dir> [campaign flags...]   e.g. bash run.sh /tmp/tfhe-arith --resume
# Each invocation (slice) writes <out_dir>/provenance-<UTC>.json (commit, dirty state, source/lock/binary hashes,
# toolchain, host, argv) and finished-<UTC>.json, then appends to the campaign JSONL files. The source hash is passed
# to the harness, which binds it into every record's run key, so --resume refuses records from different source.
# Exit status is the campaign's (0 = every check passed, 2 = a check failed).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${1:?usage: run.sh <out_dir> [flags]}"; shift
mkdir -p "$out"
cd "$here"
cargo build --release --locked --quiet
commit="$(git rev-parse HEAD)"
dirty="$(git status --porcelain -- . | wc -l | tr -d ' ')"
src_sha="$(cat Cargo.toml Cargo.lock src/*.rs | sha256sum | cut -d' ' -f1)"
lock_sha="$(sha256sum Cargo.lock | cut -d' ' -f1)"
bin_sha="$(sha256sum target/release/ghostpay-tfhe-arith-qual | cut -d' ' -f1)"
export GHOSTPAY_TFHE_ARITH_SOURCE_SHA256="$src_sha"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
cpu="$(grep -m1 'model name' /proc/cpuinfo 2>/dev/null | cut -d: -f2 | sed 's/^ *//' || echo unknown)"
cat > "$out/provenance-$stamp.json" <<JSON
{"schema":"ghostpay.p13.tfhe-arith.provenance.v2","commit":"$commit","crate_dirty_files":$dirty,
"source_sha256":"$src_sha","cargo_lock_sha256":"$lock_sha","binary_sha256":"$bin_sha",
"rustc":"$(rustc --version)","cargo":"$(cargo --version)","nproc":$(nproc),"cpu":"$cpu",
"argv":"$*","started_utc":"$(date -u +%Y-%m-%dT%H:%M:%SZ)"}
JSON
set +e
./target/release/ghostpay-tfhe-arith-qual run "$out" "$@"
status=$?
set -e
printf '{"finished_utc":"%s","exit_status":%d}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$status" > "$out/finished-$stamp.json"
exit "$status"
