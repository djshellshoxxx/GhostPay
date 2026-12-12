#!/usr/bin/env bash
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
commit=0123456789abcdef0123456789abcdef01234567
mkdir "$tmp/ok"

digest() { sha256sum "$1" | awk '{print $1}'; }
locksha="$(digest "$here/../../../package-lock.json" 2>/dev/null || printf 'a%.0s' {1..64})"
sbom() {
  python3 - "$tmp/ok/sbom.cdx.json" "$locksha" <<'PY'
import hashlib, json, sys
p, lock_sha = sys.argv[1:]
h = hashlib.sha256(("ghostpay-sbom:" + lock_sha).encode()).hexdigest()
serial = f"urn:uuid:{h[:8]}-{h[8:12]}-4{h[13:16]}-8{h[17:20]}-{h[20:32]}"
json.dump({"bomFormat": "CycloneDX", "specVersion": "1.5", "serialNumber": serial,
           "metadata": {"timestamp": "2023-11-14T22:13:20Z"}, "components": []}, open(p, "w"))
PY
}
tarball() {
  python3 - "$tmp/ok/$1" <<'PY'
import io, sys, tarfile
out = sys.argv[1]
with tarfile.open(out, "w:gz") as tf:
    html = b'<!doctype html><title>GhostPay</title><script type="module" src="./assets/app.js"></script>\n'
    js = b'console.log("selftest");\n'
    for name, body in [("ghostpay-web/index.html", html), ("ghostpay-web/assets/app.js", js)]:
        ti = tarfile.TarInfo(name)
        ti.size = len(body)
        ti.mode = 0o644
        tf.addfile(ti, io.BytesIO(body))
PY
}
manifest() {
  python3 - "$tmp/ok/release-manifest.json" "$commit" "$1" "$locksha" <<'PY'
import hashlib, json, os, sys
p, commit, name, lock_sha = sys.argv[1:]
b = open(os.environ["TMP_ROOT"] + "/ok/" + name, "rb").read()
sb = open(os.environ["TMP_ROOT"] + "/ok/sbom.cdx.json", "rb").read()
json.dump({
    "schemaVersion": 1,
    "project": "ghostpay-web",
    "channel": "release",
    "version": "v1.2.3",
    "tag": "v1.2.3",
    "commit": commit,
    "checksumsFile": "SHA256SUMS",
    "sourceTree": {"clean": True, "tagCommit": commit},
    "lockfile": {"sha256": lock_sha},
    "artifacts": [
        {"name": name, "kind": "web-bundle-tarball", "sha256": hashlib.sha256(b).hexdigest(), "bytes": len(b)},
        {"name": "sbom.cdx.json", "kind": "sbom", "sha256": hashlib.sha256(sb).hexdigest(), "bytes": len(sb)},
    ],
}, open(p, "w"))
PY
}
sums() {
  printf '%s  %s\n' "$(digest "$tmp/ok/ghostpay-web-v1.2.3.tar.gz")" ghostpay-web-v1.2.3.tar.gz > "$tmp/ok/SHA256SUMS"
  printf '%s  %s\n' "$(digest "$tmp/ok/sbom.cdx.json")" sbom.cdx.json >> "$tmp/ok/SHA256SUMS"
  printf '%s  %s\n' "$(digest "$tmp/ok/release-manifest.json")" release-manifest.json >> "$tmp/ok/SHA256SUMS"
}
verify() {
  GP_DIR="$tmp/ok" GP_SUMS=SHA256SUMS GP_MANIFEST=release-manifest.json GP_COMMIT="$commit" bash "$here/verify.sh" >/dev/null 2>&1
}
must_fail() { if verify; then echo "expected verifier rejection: $1" >&2; exit 1; fi; }

export TMP_ROOT="$tmp"
TAR="ghostpay-web-v1.2.3.tar.gz"
tarball "$TAR"
sbom
manifest "$TAR"
sums
verify

# JSON parser must reject duplicate member names instead of accepting a parser-dependent winner.
tarball "$TAR"
sbom
python3 - "$tmp/ok/release-manifest.json" "$commit" "$TAR" "$locksha" <<'PY'
import hashlib, json, os, sys
p, commit, name, lock_sha = sys.argv[1:]
b = open(os.environ["TMP_ROOT"] + "/ok/" + name, "rb").read()
sb = open(os.environ["TMP_ROOT"] + "/ok/sbom.cdx.json", "rb").read()
art1 = {"name": name, "kind": "web-bundle-tarball", "sha256": hashlib.sha256(b).hexdigest(), "bytes": len(b)}
art2 = {"name": "sbom.cdx.json", "kind": "sbom", "sha256": hashlib.sha256(sb).hexdigest(), "bytes": len(sb)}
with open(p, "w") as f:
    f.write('{"schemaVersion":0,"schemaVersion":1,"project":"ghostpay-web","channel":"release","version":"v1.2.3","tag":"v1.2.3","commit":%s,"checksumsFile":"SHA256SUMS","sourceTree":{"clean":true,"tagCommit":%s},"lockfile":{"sha256":%s},"artifacts":[%s,%s]}' % (
        json.dumps(commit), json.dumps(commit), json.dumps(lock_sha), json.dumps(art1), json.dumps(art2)))
PY
sums
must_fail "duplicate JSON key"

# Tabs/newlines in a field cannot inject additional tab-separated manifest records.
manifest "$TAR"
python3 - "$tmp/ok/release-manifest.json" <<'PY'
import json, sys
p = sys.argv[1]
m = json.load(open(p))
m["artifacts"][0]["name"] = "ghostpay-web-v1.2.3.tar.gz\ncommit\t0123456789abcdef0123456789abcdef01234567"
json.dump(m, open(p, "w"))
PY
sums
must_fail "tab/newline injection"

manifest "$TAR"
sums
printf '%s  %s\n' "$(digest "$tmp/ok/$TAR")" "$TAR" >> "$tmp/ok/SHA256SUMS"
must_fail "duplicate checksum entry"

manifest "$TAR"
sums
printf 'extra\n' > "$tmp/ok/unmanifested.bin"
printf '%s  %s\n' "$(digest "$tmp/ok/unmanifested.bin")" unmanifested.bin >> "$tmp/ok/SHA256SUMS"
must_fail "checksum entry absent from manifest"

manifest "$TAR"
sums
mv "$tmp/ok/$TAR" "$tmp/ok/real-bundle.tgz"
ln -s real-bundle.tgz "$tmp/ok/$TAR"
must_fail "symlink artifact"
echo 'release-verify selftest: ok'
