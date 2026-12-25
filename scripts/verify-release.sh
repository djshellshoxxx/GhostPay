#!/usr/bin/env bash
# Verify a downloaded GhostPay release offline. Intended to run on a machine SEPARATE from where you use the app.
#
# Usage: verify-release.sh [options] <tarball> <SHA256SUMS> <expected-commit-sha> <release-manifest.json>
# Example: verify-release.sh ghostpay-web-v1.0.0.tar.gz SHA256SUMS 0123abcd... release-manifest.json
#
# The manifest is required and named explicitly (audit L7-M2: the expected commit is never left uncompared); it, the
# SBOM it names and any offline recovery reader listed in SHA256SUMS must be present next to SHA256SUMS.
# Prefers Node.js (>=22) via scripts/release/verify-release.mjs; falls back to hardened Python 3 (`GP_VERIFY_JSON=python3`).
# Checks hashes, manifest, SBOM, bundle archive safety, and optional offline signatures/tags/policy.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node_cli="$here/release/verify-release.mjs"

if [ "$#" -lt 4 ]; then
  if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
    if command -v node >/dev/null 2>&1 && [ -f "$node_cli" ]; then
      exec node "$node_cli" --help
    fi
  fi
  sed -n '2,10p' "$0"
  exit 2
fi

json_tool="${GP_VERIFY_JSON:-}"
if [ -z "$json_tool" ]; then
  if command -v node >/dev/null 2>&1 && [ -f "$node_cli" ]; then
    json_tool=node
  elif command -v python3 >/dev/null 2>&1; then
    json_tool=python3
  else
    echo "FAIL  node or python3 is required to read the manifest"
    echo "RESULT: FAILED"
    exit 1
  fi
fi

case "$json_tool" in
  node)
    command -v node >/dev/null 2>&1 || { echo "FAIL  node is required when GP_VERIFY_JSON=node"; echo "RESULT: FAILED"; exit 1; }
    [ -f "$node_cli" ] || { echo "FAIL  missing verifier module $node_cli"; echo "RESULT: FAILED"; exit 1; }
    exec node "$node_cli" "$@"
    ;;
  python3)
    command -v python3 >/dev/null 2>&1 || { echo "FAIL  python3 is required when GP_VERIFY_JSON=python3"; echo "RESULT: FAILED"; exit 1; }
    if [ "$#" -ne 4 ]; then
      echo "python3 fallback mode supports the 4 positional arguments; use node for signature/policy options" >&2
      exit 2
    fi
    exec python3 -I - "$1" "$2" "$3" "$4" <<'PY'
from datetime import datetime, timezone
import gzip, hashlib, io, json, os, posixpath, re, stat, sys, tarfile, unicodedata

tarball, sums_path, want_commit, manifest_path = sys.argv[1:5]
MAX_MANIFEST_BYTES = 16 * 1024 * 1024
MAX_SBOM_BYTES = 32 * 1024 * 1024
MAX_SUMS_BYTES = 4 * 1024 * 1024
MAX_TARBALL_BYTES = 256 * 1024 * 1024
MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024
MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_MEMBERS = 20000
MAX_PATH_BYTES = 512
MAX_SEGMENT_BYTES = 255
MAX_EPOCH = 253402300799
MAX_RATIO = 500
RATIO_MIN_BYTES = 16 * 1024 * 1024
FORBIDDEN_BUNDLE_NAMES = {".ds_store", "thumbs.db", "ghostpay-lean-build.json", ".env", ".env.local"}
# Separate release assets covered by SHA256SUMS only, never by the web manifest.
OFFLINE_READERS = ("ghostpay-offline-recovery.html", "payment-journal-reader.html")

RELEASE_RE = re.compile(r"^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$")
PLAIN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
HEX40_RE = re.compile(r"^[0-9a-f]{40}$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
WIN_RESERVED_RE = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)", re.IGNORECASE)
CTL_BIDI_RE = re.compile(r"[\x00-\x1f\x7f-\x9f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]")

ANVIL_KEYS = [
    "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    "5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
    "7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
]
SECRET_RES = [
    ("PEM private key", re.compile(r"-----BEGIN [A-Z ]*PRIVATE[ ]KEY-----")),
    ("GitHub token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b")),
    ("AWS access key id", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    ("Slack token", re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}\b")),
    ("API key", re.compile(r"\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b")),
    ("RPC URL with embedded key", re.compile(r"(?:infura\.io/v3/|alchemy\.com/v2/|quiknode\.pro/|ankr\.com/[a-z_]+/)[0-9A-Za-z_-]{16,}")),
    ("Google API key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b")),
]

try:
    tar_st = os.lstat(tarball)
except FileNotFoundError:
    print(f"no such file: {tarball}")
    sys.exit(2)
try:
    sums_st = os.lstat(sums_path)
except FileNotFoundError:
    print(f"no such file: {sums_path}")
    sys.exit(2)
if not HEX40_RE.fullmatch(want_commit):
    print("expected commit must be a full 40-hex SHA")
    sys.exit(2)
try:
    os.lstat(manifest_path)
except FileNotFoundError:
    print(f"FAIL  release manifest not found: {manifest_path} (download release-manifest.json next to SHA256SUMS)")
    print("RESULT: FAILED")
    sys.exit(1)

fail = 0
def ok(msg):
    print(f"PASS  {msg}")

def bad(msg):
    global fail
    print(f"FAIL  {msg}")
    fail = 1

def snap_tuple(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_nlink, st.st_size, st.st_mtime_ns, st.st_ctime_ns)

def read_regular(path, max_bytes):
    before = os.lstat(path)
    if stat.S_ISLNK(before.st_mode) or not stat.S_ISREG(before.st_mode):
        raise ValueError("path is not a regular non-symlink file")
    if before.st_size > max_bytes:
        raise ValueError("file exceeds size limit")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags)
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or snap_tuple(before) != snap_tuple(opened):
            raise ValueError("file changed before open")
        chunks = []
        total = 0
        while True:
            b = os.read(fd, 65536)
            if not b:
                break
            total += len(b)
            if total > max_bytes or total > opened.st_size:
                raise ValueError("file exceeded limit during read")
            chunks.append(b)
        if total != opened.st_size:
            raise ValueError("file size changed during read")
        if snap_tuple(before) != snap_tuple(os.fstat(fd)) or snap_tuple(before) != snap_tuple(os.lstat(path)):
            raise ValueError("file modified during read")
        data = b"".join(chunks)
        return data, hashlib.sha256(data).hexdigest(), len(data)
    finally:
        os.close(fd)

def plain_name(s):
    return (
        isinstance(s, str)
        and 0 < len(s) <= 255
        and PLAIN_RE.fullmatch(s) is not None
        and ".." not in s
        and not s.endswith(".")
        and not CTL_BIDI_RE.search(s)
        and not WIN_RESERVED_RE.match(s)
    )

def no_dup_pairs(pairs):
    obj = {}
    for k, v in pairs:
        if k in obj:
            raise ValueError(f"duplicate JSON key: {k}")
        obj[k] = v
    return obj

def reject_const(c):
    raise ValueError(f"non-standard JSON constant {c}")

def strict_json(data, max_bytes):
    if len(data) > max_bytes:
        raise ValueError("JSON exceeds size limit")
    if data.startswith(b"\xef\xbb\xbf"):
        raise ValueError("UTF-8 BOM disallowed")
    text = data.decode("utf-8", errors="strict")
    return json.loads(text, object_pairs_hook=no_dup_pairs, parse_constant=reject_const)

def scan_html(html):
    problems = []
    scripts = []
    live = []
    i = 0
    n = len(html)
    while i < n:
        lt = html.find("<", i)
        if lt == -1:
            live.append(html[i:])
            break
        live.append(html[i:lt])
        if html.startswith("<!--", lt):
            j = lt + 4
            end = -1
            if j < n and html[j] == ">":
                end = j + 1
            elif html.startswith("->", j):
                end = j + 2
            else:
                a = html.find("-->", j)
                b = html.find("--!>", j)
                if a != -1 and (b == -1 or a < b):
                    end = a + 3
                elif b != -1:
                    end = b + 4
            if end == -1:
                problems.append("unterminated HTML comment")
                live.append(html[lt:])
                break
            i = end
            continue
        if re.match(r"^<script[\s/>]", html[lt:lt+8], re.IGNORECASE):
            k = lt + 7
            quote = ""
            prev = ""
            while k < n:
                ch = html[k]
                if quote:
                    if ch == quote:
                        quote = ""
                    k += 1
                    continue
                if ch in ('"', "'") and prev == "=":
                    quote = ch
                    k += 1
                    continue
                if ch == ">":
                    break
                if not ch.isspace():
                    prev = ch
                k += 1
            if k >= n:
                problems.append("unterminated <script> tag")
                live.append(html[lt:])
                break
            attrs = html[lt+7:k]
            body_start = k + 1
            m = re.search(r"</script(?=[\s/>])", html[body_start:], re.IGNORECASE)
            if not m:
                problems.append("unterminated <script> element")
                scripts.append((attrs, html[body_start:]))
                live.append(html[lt:])
                break
            end_idx = body_start + m.start()
            gt = html.find(">", end_idx)
            stop = n if gt == -1 else gt + 1
            scripts.append((attrs, html[body_start:end_idx]))
            live.append(html[lt:stop])
            i = stop
            continue
        live.append("<")
        i = lt + 1
    return "".join(live), scripts, problems

def parse_html_attrs(raw):
    attrs = []
    i = 0
    n = len(raw)
    while i < n:
        while i < n and (raw[i].isspace() or raw[i] == "/"):
            i += 1
        if i >= n:
            break
        ns = i
        while i < n and not (raw[i].isspace() or raw[i] in "=/>"):
            i += 1
        name = raw[ns:i].lower()
        if not name:
            i += 1
            continue
        while i < n and raw[i].isspace():
            i += 1
        val = ""
        if i < n and raw[i] == "=":
            i += 1
            while i < n and raw[i].isspace():
                i += 1
            if i < n and raw[i] in ('"', "'"):
                q = raw[i]
                i += 1
                vs = i
                while i < n and raw[i] != q:
                    i += 1
                val = raw[vs:i]
                if i < n and raw[i] == q:
                    i += 1
            else:
                vs = i
                while i < n and not (raw[i].isspace() or raw[i] == ">"):
                    i += 1
                val = raw[vs:i]
        attrs.append((name, val))
    return attrs

def extract_html_tags(live):
    tags = []
    i = 0
    n = len(live)
    while i < n:
        lt = live.find("<", i)
        if lt == -1:
            break
        tm = re.match(r"^([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>]|$)", live[lt+1:])
        if not tm:
            i = lt + 1
            continue
        tag = tm.group(1).lower()
        k = lt + 1 + len(tm.group(1))
        quote = ""
        prev = ""
        while k < n:
            ch = live[k]
            if quote:
                if ch == quote:
                    quote = ""
                k += 1
                continue
            if ch in ('"', "'") and prev == "=":
                quote = ch
                k += 1
                continue
            if ch == ">":
                break
            if not ch.isspace():
                prev = ch
            k += 1
        tags.append((tag, parse_html_attrs(live[lt+1+len(tm.group(1)):k])))
        i = k + 1 if k < n else n
    return tags

def get_html_attr(attrs, target):
    t = target.lower()
    for k, v in attrs:
        if k == t:
            return v
    return None

sumdir = os.path.dirname(os.path.abspath(sums_path))
tar_name = os.path.basename(tarball)
sums_name = os.path.basename(sums_path)
man_name = os.path.basename(manifest_path)

tar_bytes = sums_bytes = man_bytes = None
try:
    tar_bytes, tar_sha, tar_size = read_regular(tarball, MAX_TARBALL_BYTES)
except Exception as e:
    bad(f"tarball unreadable or unsafe: {e}")
try:
    sums_bytes, _, _ = read_regular(sums_path, MAX_SUMS_BYTES)
except Exception as e:
    bad(f"SHA256SUMS unreadable or unsafe: {e}")
try:
    man_bytes, man_sha, _ = read_regular(manifest_path, MAX_MANIFEST_BYTES)
except Exception as e:
    bad(f"release manifest unreadable or unsafe: {e}")

if tar_bytes is None or sums_bytes is None or man_bytes is None:
    print("RESULT: FAILED")
    sys.exit(1)

listed = {}
order = []
try:
    sums_text = sums_bytes.decode("utf-8", errors="strict")
except UnicodeDecodeError:
    bad("SHA256SUMS is not valid UTF-8")
    sums_text = ""

if "\r" in sums_text or "\x00" in sums_text:
    bad("SHA256SUMS contains disallowed CR or NUL")

for idx, line in enumerate(sums_text.split("\n"), 1):
    if line == "":
        continue
    m = re.fullmatch(r"([0-9a-f]{64}) [ *](.+)", line)
    if not m or not plain_name(m.group(2)) or m.group(2) == "SHA256SUMS":
        bad(f"malformed SHA256SUMS line {idx}")
        continue
    h, f = m.group(1), m.group(2)
    if f in listed:
        bad(f"{f} is listed twice in SHA256SUMS")
        continue
    listed[f] = h
    order.append(f)

if not order:
    print("FAIL  SHA256SUMS lists no files")
    print("RESULT: FAILED")
    sys.exit(1)

if tar_name not in listed:
    bad(f"{tar_name} is not listed in {sums_name}")
elif listed[tar_name] == tar_sha:
    ok(f"tarball sha256 matches SHA256SUMS ({tar_sha})")
else:
    bad(f"tarball sha256 {tar_sha} != SHA256SUMS {listed[tar_name]}")

if man_name not in listed:
    bad(f"SHA256SUMS does not cover {man_name}")
elif listed[man_name] == man_sha:
    ok(f"{man_name} matches SHA256SUMS")
else:
    bad(f"{man_name} hash does not match SHA256SUMS (manifest altered?)")

m_obj = None
try:
    m_obj = strict_json(man_bytes, MAX_MANIFEST_BYTES)
    if not isinstance(m_obj, dict):
        raise ValueError("manifest is not a JSON object")
except Exception as e:
    bad(f"manifest is not valid JSON: {e}")

art_map = {}
tar_names = []
sbom_names = []
ver = ""
if m_obj is not None:
    if m_obj.get("schemaVersion") == 1 and type(m_obj.get("schemaVersion")) is int:
        ok("manifest schemaVersion 1")
    else:
        bad(f"unsupported manifest schemaVersion '{m_obj.get('schemaVersion', '')}'")
    if m_obj.get("project") == "ghostpay-web":
        ok("manifest project ghostpay-web")
    else:
        bad(f"manifest project '{m_obj.get('project', '')}' != ghostpay-web")
    ch = m_obj.get("channel")
    if ch == "release":
        ok("manifest channel is release")
    elif ch == "development":
        bad("manifest is a DEVELOPMENT build (local, untagged or dirty tree); it is not a release")
    elif ch is None or ch == "":
        bad("manifest has no channel field (built before channels existed, or altered); not accepted as a release")
    else:
        bad(f"unknown manifest channel '{ch}'")
    if m_obj.get("commit") == want_commit and isinstance(m_obj.get("commit"), str):
        ok("manifest commit equals expected commit")
    else:
        bad(f"manifest commit '{m_obj.get('commit', '')}' != expected {want_commit}")
    ver = m_obj.get("version")
    if isinstance(ver, str) and RELEASE_RE.fullmatch(ver) and ".." not in ver:
        ok(f"manifest version {ver} is a release tag name")
    else:
        bad(f"manifest version '{ver}' is not a release tag name")
        ver = ""
    if m_obj.get("tag") != ver or not ver:
        bad(f"manifest tag '{m_obj.get('tag', '')}' != version '{ver}'")
    if ver and tar_name == f"ghostpay-web-{ver}.tar.gz":
        ok("tarball name matches manifest version")
    elif ver:
        bad(f"tarball name {tar_name} != ghostpay-web-{ver}.tar.gz (manifest version)")
    if m_obj.get("checksumsFile") != sums_name:
        bad(f"manifest checksumsFile '{m_obj.get('checksumsFile', '')}' != {sums_name}")
    lf = m_obj.get("lockfile")
    if not isinstance(lf, dict) or not isinstance(lf.get("sha256"), str) or not HEX64_RE.fullmatch(lf["sha256"]):
        bad("manifest has no lockfile sha256")
    elif "path" in lf and lf.get("path") != "package-lock.json":
        bad("manifest lockfile.path must be package-lock.json")
    sde = m_obj.get("sourceDateEpoch")
    if "sourceDateEpoch" in m_obj and (type(sde) is not int or sde < 0 or sde > MAX_EPOCH):
        bad("manifest sourceDateEpoch invalid or out of bounds")
    elif isinstance(sde, int) and "builtFromCommitTime" in m_obj:
        exp_iso = datetime.fromtimestamp(sde, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        if m_obj.get("builtFromCommitTime") != exp_iso:
            bad("manifest builtFromCommitTime does not match sourceDateEpoch")
    if ch == "release":
        cr = m_obj.get("channelReasons")
        if cr is not None and (not isinstance(cr, list) or len(cr) > 0):
            bad("manifest channel is release but channelReasons is non-empty")
        st = m_obj.get("sourceTree")
        if st is not None:
            if not isinstance(st, dict) or st.get("clean") is not True or st.get("tagCommit") != m_obj.get("commit"):
                bad("manifest channel is release but sourceTree is inconsistent")
    arts = m_obj.get("artifacts")
    if not isinstance(arts, list) or not arts:
        bad("manifest must include a non-empty artifacts array")
    else:
        for a in arts:
            if not isinstance(a, dict):
                bad("malformed artifact entry in manifest")
                continue
            b, k, c, d = a.get("name"), a.get("kind"), a.get("sha256"), a.get("bytes")
            if not plain_name(b) or not isinstance(c, str) or not HEX64_RE.fullmatch(c) or type(d) is not int or d < 0:
                bad(f"malformed artifact record in manifest: {b}")
                continue
            if k not in ("web-bundle-tarball", "sbom"):
                bad(f"unexpected artifact kind '{k}' for {b}")
                continue
            if b in art_map:
                bad(f"artifact {b} appears twice in the manifest")
                continue
            art_map[b] = (k, c, d)
            if k == "web-bundle-tarball":
                tar_names.append(b)
            else:
                sbom_names.append(b)

if len(tar_names) != 1:
    bad(f"manifest must list exactly one web-bundle-tarball (has {len(tar_names)})")
elif tar_names[0] != tar_name:
    bad(f"manifest tarball is {tar_names[0]}, not {tar_name}")
elif art_map[tar_name][1] != tar_sha:
    bad(f"manifest tarball sha256 {art_map[tar_name][1]} != {tar_sha}")
elif art_map[tar_name][2] != tar_size:
    bad(f"manifest tarball size {art_map[tar_name][2]} != {tar_size}")
else:
    ok("manifest tarball hash and size match")

if len(sbom_names) != 1:
    bad(f"manifest must list exactly one sbom (has {len(sbom_names)})")
elif sbom_names[0] not in listed:
    bad(f"SHA256SUMS does not cover the SBOM {sbom_names[0]}")

sbom_bytes = None
for f, (k, sha, sz) in art_map.items():
    if f == tar_name:
        continue
    if f not in listed:
        bad(f"manifest artifact {f} is not listed in SHA256SUMS")
        continue
    p = os.path.join(sumdir, f)
    try:
        fb, fsha, fsz = read_regular(p, MAX_SBOM_BYTES if k == "sbom" else MAX_TARBALL_BYTES)
    except Exception:
        bad(f"{f} ({k}) is missing next to SHA256SUMS or is a symlink")
        continue
    if fsha != listed[f]:
        bad(f"{f} hash does not match SHA256SUMS")
    elif fsha != sha:
        bad(f"{f} hash does not match the manifest")
    elif fsz != sz:
        bad(f"{f} size does not match the manifest")
    else:
        ok(f"{f} ({k}) matches SHA256SUMS and manifest")
        if k == "sbom":
            sbom_bytes = fb

for f in order:
    if f == man_name:
        continue
    if f in art_map:
        continue
    if f not in OFFLINE_READERS:
        bad(f"{f} is listed in SHA256SUMS but not in the manifest")
        continue
    try:
        _, fsha, _ = read_regular(os.path.join(sumdir, f), MAX_FILE_BYTES)
    except Exception:
        bad(f"{f} (offline reader) is missing next to SHA256SUMS or is a symlink")
        continue
    if fsha == listed[f]:
        ok(f"{f} (offline reader) matches SHA256SUMS")
    else:
        bad(f"{f} hash does not match SHA256SUMS")

if sbom_bytes is not None and m_obj is not None:
    try:
        sbom = strict_json(sbom_bytes, MAX_SBOM_BYTES)
        if (
            not isinstance(sbom, dict)
            or sbom.get("bomFormat") != "CycloneDX"
            or not isinstance(sbom.get("specVersion"), str)
            or not sbom.get("specVersion")
            or not isinstance(sbom.get("components"), list)
        ):
            bad("SBOM is not a valid CycloneDX object")
        else:
            lock_sha = (m_obj.get("lockfile") or {}).get("sha256")
            if isinstance(lock_sha, str) and HEX64_RE.fullmatch(lock_sha) and "serialNumber" in sbom:
                h = hashlib.sha256(f"ghostpay-sbom:{lock_sha}".encode("utf-8")).hexdigest()
                exp_uuid = f"urn:uuid:{h[0:8]}-{h[8:12]}-4{h[13:16]}-8{h[17:20]}-{h[20:32]}"
                if sbom["serialNumber"] != exp_uuid:
                    bad("SBOM serialNumber does not match lockfile digest")
            sde = m_obj.get("sourceDateEpoch")
            md = sbom.get("metadata")
            if type(sde) is int and 0 <= sde <= MAX_EPOCH and isinstance(md, dict) and "timestamp" in md:
                exp_iso = datetime.fromtimestamp(sde, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
                if md.get("timestamp") != exp_iso:
                    bad("SBOM metadata.timestamp does not match manifest sourceDateEpoch")
            all_comps = []
            def collect_comps(lst):
                for c in lst:
                    if not isinstance(c, dict):
                        bad("SBOM contains non-object component entry")
                        continue
                    all_comps.append(c)
                    nested = c.get("components")
                    if nested is not None:
                        if not isinstance(nested, list):
                            bad("SBOM nested components must be an array")
                        else:
                            collect_comps(nested)
            collect_comps(sbom["components"])
            if isinstance(md, dict) and "component" in md and md["component"] is not None:
                if not isinstance(md["component"], dict):
                    bad("SBOM metadata.component must be an object")
                else:
                    collect_comps([md["component"]])
            bom_refs = set()
            for c in all_comps:
                br = c.get("bom-ref")
                if isinstance(br, str):
                    if br in bom_refs:
                        bad(f"SBOM duplicate bom-ref: {br[:64]}")
                    bom_refs.add(br)
                ext_refs = c.get("externalReferences")
                if isinstance(ext_refs, list):
                    for ref in ext_refs:
                        if not isinstance(ref, dict):
                            bad("SBOM malformed externalReference")
                            continue
                        u = ref.get("url")
                        if isinstance(u, str) and u.lower().startswith("file:"):
                            if u.startswith("file://") or posixpath.isabs(u[5:]) or ".." in u or not u.startswith("file:vendor/"):
                                bad("SBOM contains non-canonical local file: distribution URL")
    except Exception as e:
        bad(f"SBOM JSON invalid: {e}")

# Bounded archive inspection in memory without disk extraction.
try:
    with gzip.GzipFile(fileobj=io.BytesIO(tar_bytes)) as gz:
        out_chunks = []
        total_unpacked = 0
        while True:
            ch_buf = gz.read(65536)
            if not ch_buf:
                break
            total_unpacked += len(ch_buf)
            if total_unpacked > MAX_UNCOMPRESSED_BYTES:
                raise ValueError("tarball exceeds uncompressed limit (decompression bomb)")
            out_chunks.append(ch_buf)
    raw_tar = b"".join(out_chunks)
    if total_unpacked > RATIO_MIN_BYTES and (total_unpacked / max(len(tar_bytes), 1)) > MAX_RATIO:
        raise ValueError("tarball compression ratio exceeds 500:1 limit (decompression bomb)")
    if len(raw_tar) < 1024 or (len(raw_tar) % 512) != 0:
        raise ValueError("tarball archive structure invalid: truncated block framing")
    files = {}
    roots = set()
    seen_exact = set()
    seen_lower = set()
    count = 0
    total_file_bytes = 0
    max_end = 0
    with tarfile.open(fileobj=io.BytesIO(raw_tar), mode="r:") as tf:
        for mem in tf:
            count += 1
            if count > MAX_MEMBERS:
                raise ValueError("archive exceeds member limit")
            if mem.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE) or mem.linkname:
                raise ValueError("archive contains links or special files")
            if mem.mode & 0o7000:
                raise ValueError("archive contains setuid/setgid/sticky mode")
            if mem.size < 0 or mem.size > MAX_FILE_BYTES:
                raise ValueError("archive entry exceeds size limit")
            if mem.isdir() and mem.size != 0:
                raise ValueError("directory tar entry has non-zero size")
            data_end = mem.offset_data + (((mem.size + 511) // 512) * 512 if mem.type in (tarfile.REGTYPE, tarfile.AREGTYPE) else 0)
            if data_end > max_end:
                max_end = data_end
            raw_name = mem.name
            if not raw_name or len(raw_name.encode("utf-8")) > MAX_PATH_BYTES or raw_name.startswith("/") or "\\" in raw_name or ":" in raw_name or CTL_BIDI_RE.search(raw_name):
                raise ValueError("archive has absolute or parent paths")
            norm = raw_name[:-1] if (mem.isdir() and raw_name.endswith("/")) else raw_name
            if not mem.isdir() and raw_name.endswith("/"):
                raise ValueError("non-directory ends with slash")
            parts = norm.split("/")
            if not norm or any(p in ("", ".", "..") or len(p.encode("utf-8")) > MAX_SEGMENT_BYTES or p.endswith(".") or p.endswith(" ") or WIN_RESERVED_RE.match(p) for p in parts):
                raise ValueError("archive has absolute or parent paths")
            roots.add(parts[0])
            clower = unicodedata.normalize("NFC", norm).lower()
            if norm in seen_exact:
                raise ValueError(f"duplicate archive entry: {norm}")
            if clower in seen_lower:
                raise ValueError(f"case-insensitive collision: {norm}")
            seen_exact.add(norm)
            seen_lower.add(clower)
            if mem.type in (tarfile.REGTYPE, tarfile.AREGTYPE):
                total_file_bytes += mem.size
                if total_file_bytes > MAX_UNCOMPRESSED_BYTES:
                    raise ValueError("archive extracted total exceeds uncompressed limit")
                if norm.lower().endswith(".map"):
                    raise ValueError("source maps present")
                if parts[-1].lower() in FORBIDDEN_BUNDLE_NAMES:
                    raise ValueError(f"forbidden metadata file inside archive: {norm}")
                data = tf.extractfile(mem).read()
                files[norm] = data
    if count > 0 and (len(raw_tar) - max_end < 1024 or raw_tar[max_end:] != b"\x00" * (len(raw_tar) - max_end)):
        raise ValueError("truncated tar EOF or trailing non-zero data")
    if count == 0:
        bad("tarball is empty")
    else:
        ok("only regular files and directories")
        ok("no absolute/parent paths")
        if roots == {"ghostpay-web"}:
            ok("single top-level directory ghostpay-web/")
        else:
            bad("archive top-level entries are not exactly ghostpay-web/")
        ok("no source maps")
        if "ghostpay-web/index.html" in files:
            ok("index.html present")
        else:
            bad("ghostpay-web/index.html missing")
        for rel, data in files.items():
            low = rel.lower()
            if low.endswith((".js", ".mjs", ".css", ".html", ".htm", ".json", ".svg", ".txt")):
                try:
                    txt = data.decode("utf-8", errors="strict")
                except UnicodeDecodeError:
                    bad(f"{rel}: text asset is not valid UTF-8")
                    continue
                low_txt = txt.lower()
                for k in ANVIL_KEYS:
                    if k in low_txt:
                        bad(f"{rel}: contains public anvil development private key")
                for sname, sre in SECRET_RES:
                    if sre.search(txt):
                        bad(f"{rel}: secret-shaped string ({sname})")
                if low.endswith((".js", ".mjs")) and re.search(r"(?://#|/\*#)\s*sourceMappingURL=", txt):
                    bad(f"{rel}: sourceMappingURL comment present")
                elif low.endswith(".css") and re.search(r"/\*#\s*sourceMappingURL=", txt):
                    bad(f"{rel}: sourceMappingURL comment present")
                if low.endswith((".html", ".htm")):
                    live, scripts, probs = scan_html(txt)
                    for p in probs:
                        bad(f"{rel}: {p}")
                    tags = extract_html_tags(live)
                    csp_tag = next((t for t in tags if t[0] == "meta" and (get_html_attr(t[1], "http-equiv") or "").lower() == "content-security-policy"), None)
                    if csp_tag is not None:
                        pol = get_html_attr(csp_tag[1], "content") or ""
                        for d in ("default-src 'self'", "object-src 'none'", "base-uri 'none'"):
                            if d not in pol:
                                bad(f"{rel}: CSP lacks {d}")
                        if not re.search(r"(?:^|;)\s*script-src '(?:self|none)'\s*(?:;|$)", pol):
                            bad(f"{rel}: CSP script-src must be 'self' or 'none'")
                    for attrs_raw, body in scripts:
                        s_attrs = parse_html_attrs(attrs_raw)
                        if get_html_attr(s_attrs, "src") is None:
                            bad(f"{rel}: inline <script> without src")
                        elif body.strip():
                            bad(f"{rel}: <script src> with inline body")
                    saw_on = False
                    saw_base = False
                    for tag, t_attrs in tags:
                        if tag == "base" and not saw_base:
                            saw_base = True
                            bad(f"{rel}: <base> element disallowed")
                        for aname, aval in t_attrs:
                            if re.fullmatch(r"on[a-z]+", aname) and not saw_on:
                                saw_on = True
                                bad(f"{rel}: inline event handler attribute")
                            if aname in ("src", "href"):
                                ref = aval
                                if not ref or ref.startswith("#"):
                                    continue
                                if re.match(r"^(?:https?:)?//", ref, re.IGNORECASE) or ref.startswith("/"):
                                    if not (tag == "a" and ref.lower().startswith("https://")):
                                        bad(f"{rel}: non-relative {aname} reference")
                                elif re.match(r"^[a-z][a-z0-9+.-]*:", ref, re.IGNORECASE):
                                    if not (tag == "a" and ref.lower().startswith("mailto:")):
                                        bad(f"{rel}: disallowed scheme in {aname} reference")
                                elif tag in ("script", "link") or (tag == "img" and aname == "src"):
                                    base = posixpath.dirname(rel)
                                    target = posixpath.normpath(posixpath.join(base, ref.split("#")[0].split("?")[0]))
                                    if not target.startswith("ghostpay-web/") or target not in files:
                                        bad(f"{rel}: referenced local asset missing ({ref[:64]})")
                        if tag == "a" and (get_html_attr(t_attrs, "target") or "").lower() == "_blank":
                            rel_toks = (get_html_attr(t_attrs, "rel") or "").lower().split()
                            if "noopener" not in rel_toks:
                                bad(f"{rel}: target=_blank link without rel=noopener")
        if "ghostpay-web/build-info.json" in files:
            bi = strict_json(files["ghostpay-web/build-info.json"], 1024 * 1024)
            if not isinstance(bi, dict) or bi.get("app") != "ghostpay-web" or bi.get("commit") != want_commit:
                bad("ghostpay-web/build-info.json commit or app mismatch")
except (tarfile.TarError, gzip.BadGzipFile, EOFError, OSError):
    bad("tarball is not a readable .tar.gz")
except Exception as e:
    bad(str(e))

print("")
print("Hash checks above only show that these files are consistent with each other. They do not show they are authentic.")
if fail == 0:
    print("RESULT: hash checks passed")
else:
    print("RESULT: FAILED")
sys.exit(fail)
PY
    ;;
  *)
    echo "FAIL  GP_VERIFY_JSON must be node or python3"
    echo "RESULT: FAILED"
    exit 1
    ;;
esac
