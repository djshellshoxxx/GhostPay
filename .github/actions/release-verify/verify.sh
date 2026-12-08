#!/usr/bin/env bash
# Verify release artifacts against SHA256SUMS and release-manifest.json.
# Env: GP_DIR (dir), GP_SUMS (name), GP_MANIFEST (name), GP_COMMIT (expected 40-hex commit).
# Exit 0 only if every check passes. Reads only; never executes or extracts artifact content to disk.
set -euo pipefail

dir="${GP_DIR:?}"; sums="${GP_SUMS:?}"; manifest="${GP_MANIFEST:?}"; want="${GP_COMMIT:-}"
[[ "$want" =~ ^[0-9a-f]{40}$ ]] || { echo "::error::expected-commit must be a full 40-hex SHA"; exit 1; }
if [[ ! "$sums" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || [[ "$sums" == *..* ]] || \
   [[ ! "$manifest" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || [[ "$manifest" == *..* ]]; then
  echo "::error::sums-file and manifest-file must be plain file names"
  exit 1
fi
[ -d "$dir" ] && [ ! -L "$dir" ] || { echo "::error::artifact-dir not found or is a symlink: $dir"; exit 1; }
command -v python3 >/dev/null 2>&1 || { echo "::error::python3 is required to validate the manifest"; exit 1; }

exec python3 -I - "$dir" "$sums" "$manifest" "$want" <<'PY'
import gzip, hashlib, io, json, os, re, stat, sys, tarfile, unicodedata

art_dir, sums_name, manifest_name, want_commit = sys.argv[1:5]
MAX_MANIFEST = 16 * 1024 * 1024
MAX_SBOM = 32 * 1024 * 1024
MAX_SUMS = 4 * 1024 * 1024
MAX_TARBALL = 256 * 1024 * 1024
MAX_UNPACKED = 256 * 1024 * 1024
MAX_MEMBERS = 20000
MAX_RATIO = 500
RATIO_MIN = 16 * 1024 * 1024

RELEASE_RE = re.compile(r"^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$")
PLAIN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
CTL_BIDI_RE = re.compile(r"[\x00-\x1f\x7f-\x9f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]")
WIN_RESERVED_RE = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)", re.IGNORECASE)

fail = 0
def err(msg):
    global fail
    print(f"::error::{msg}")
    fail = 1

def ok(msg):
    print(f"PASS  {msg}")

def snap(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_nlink, st.st_size, st.st_mtime_ns, st.st_ctime_ns)

def read_reg(path, max_bytes):
    before = os.lstat(path)
    if stat.S_ISLNK(before.st_mode) or not stat.S_ISREG(before.st_mode):
        raise ValueError("not a regular non-symlink file")
    if before.st_size > max_bytes:
        raise ValueError("exceeds max byte limit")
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    fd = os.open(path, flags)
    try:
        opened = os.fstat(fd)
        if not stat.S_ISREG(opened.st_mode) or snap(before) != snap(opened):
            raise ValueError("changed before open")
        chunks = []
        total = 0
        while True:
            b = os.read(fd, 65536)
            if not b:
                break
            total += len(b)
            if total > max_bytes or total > opened.st_size:
                raise ValueError("exceeded size during read")
            chunks.append(b)
        if total != opened.st_size or snap(before) != snap(os.fstat(fd)) or snap(before) != snap(os.lstat(path)):
            raise ValueError("modified during read")
        data = b"".join(chunks)
        return data, hashlib.sha256(data).hexdigest(), len(data)
    finally:
        os.close(fd)

def plain_name(s):
    return isinstance(s, str) and 0 < len(s) <= 255 and PLAIN_RE.fullmatch(s) is not None and ".." not in s and not s.endswith(".") and not CTL_BIDI_RE.search(s) and not WIN_RESERVED_RE.match(s)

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
        raise ValueError("JSON exceeds limit")
    if data.startswith(b"\xef\xbb\xbf"):
        raise ValueError("UTF-8 BOM disallowed")
    return json.loads(data.decode("utf-8", errors="strict"), object_pairs_hook=no_dup_pairs, parse_constant=reject_const)

sums_p = os.path.join(art_dir, sums_name)
man_p = os.path.join(art_dir, manifest_name)
try:
    sums_bytes, _, _ = read_reg(sums_p, MAX_SUMS)
except Exception as e:
    print(f"::error::missing or unsafe {sums_p}: {e}")
    sys.exit(1)
try:
    man_bytes, man_sha, _ = read_reg(man_p, MAX_MANIFEST)
except Exception as e:
    print(f"::error::missing or unsafe {man_p}: {e}")
    sys.exit(1)

listed = {}
order = []
try:
    sums_text = sums_bytes.decode("utf-8", errors="strict")
except UnicodeDecodeError:
    err(f"{sums_name} is not valid UTF-8")
    sums_text = ""

if "\r" in sums_text or "\x00" in sums_text:
    err(f"{sums_name} contains disallowed CR or NUL")

file_cache = {}
for idx, line in enumerate(sums_text.split("\n"), 1):
    if not line:
        continue
    m = re.fullmatch(r"([0-9a-f]{64}) [ *](.+)", line)
    if not m or not plain_name(m.group(2)) or m.group(2) == sums_name:
        err(f"malformed or unsafe line {idx} in {sums_name}")
        continue
    h, f = m.group(1), m.group(2)
    if f in listed:
        err(f"duplicate entry in {sums_name}: {f}")
        continue
    listed[f] = h
    order.append(f)
    try:
        fb, fsha, fsz = read_reg(os.path.join(art_dir, f), MAX_TARBALL)
        file_cache[f] = (fb, fsha, fsz)
        if fsha == h:
            ok(f"{f} matches {sums_name}")
        else:
            err(f"{f} hash mismatch (actual {fsha}, listed {h})")
    except Exception:
        err(f"{f} is listed in {sums_name} but missing or unsafe")

if not order:
    err(f"{sums_name} lists no files")

m_obj = None
try:
    m_obj = strict_json(man_bytes, MAX_MANIFEST)
    if not isinstance(m_obj, dict):
        raise ValueError("manifest is not a JSON object")
except Exception as e:
    err(f"invalid release manifest: {e}")

manifest_art = {}
tar_names = []
sbom_names = []
if m_obj is not None:
    if type(m_obj.get("schemaVersion")) is int and m_obj.get("schemaVersion") == 1:
        ok("manifest schemaVersion 1")
    else:
        err(f"unsupported manifest schemaVersion: {m_obj.get('schemaVersion')}")
    if m_obj.get("project") == "ghostpay-web":
        ok("manifest project ghostpay-web")
    else:
        err(f"manifest project != ghostpay-web")
    ch = m_obj.get("channel")
    if ch == "release":
        ok("manifest channel is release")
    else:
        err(f"manifest channel is '{ch}', not release")
    if isinstance(m_obj.get("commit"), str) and m_obj.get("commit") == want_commit:
        ok("manifest commit equals expected commit")
    else:
        err(f"manifest commit != expected {want_commit}")
    ver = m_obj.get("version")
    if not isinstance(ver, str) or not RELEASE_RE.fullmatch(ver) or ".." in ver or m_obj.get("tag") != ver:
        err("manifest version/tag is not a valid release tag")
        ver = ""
    if m_obj.get("checksumsFile") == sums_name:
        ok(f"manifest names {sums_name}")
    else:
        err(f"manifest checksumsFile != {sums_name}")
    lf = m_obj.get("lockfile")
    if not isinstance(lf, dict) or not isinstance(lf.get("sha256"), str) or not HEX64_RE.fullmatch(lf["sha256"]):
        err("manifest lacks valid lockfile sha256")
    cr = m_obj.get("channelReasons")
    if cr is not None and (not isinstance(cr, list) or len(cr) > 0):
        err("manifest release channel has non-empty channelReasons")
    st = m_obj.get("sourceTree")
    if st is not None and (not isinstance(st, dict) or st.get("clean") is not True or st.get("tagCommit") != want_commit):
        err("manifest sourceTree contradicts release channel")
    arts = m_obj.get("artifacts")
    if not isinstance(arts, list) or not arts:
        err("manifest lists no artifacts")
    else:
        for a in arts:
            if not isinstance(a, dict):
                err("malformed artifact record in manifest")
                continue
            name, kind, digest, size = a.get("name"), a.get("kind"), a.get("sha256"), a.get("bytes")
            if not plain_name(name) or not isinstance(digest, str) or not HEX64_RE.fullmatch(digest) or type(size) is not int or size < 0:
                err("malformed artifact record in manifest")
                continue
            if kind not in ("web-bundle-tarball", "sbom"):
                err(f"unexpected artifact kind '{kind}'")
                continue
            if name in manifest_art:
                err(f"duplicate artifact {name} in manifest")
                continue
            manifest_art[name] = (kind, digest, size)
            if kind == "web-bundle-tarball":
                tar_names.append(name)
            else:
                sbom_names.append(name)

if len(tar_names) != 1:
    err("manifest must declare exactly one web-bundle-tarball")
elif ver and tar_names[0] != f"ghostpay-web-{ver}.tar.gz":
    err("tarball name does not match manifest version")
if len(sbom_names) != 1:
    err("manifest must declare exactly one sbom")
if manifest_name not in listed:
    err(f"{manifest_name} is not covered by {sums_name}")

for name, (kind, digest, size) in manifest_art.items():
    if name not in file_cache:
        err(f"manifest artifact {name} missing or unsafe")
        continue
    fb, act, act_sz = file_cache[name]
    if act == digest:
        ok(f"manifest hash for {name} matches the file")
    else:
        err(f"manifest hash for {name} does not match the file")
    if listed.get(name) == digest:
        ok(f"{name} is in {sums_name} with the same hash")
    else:
        err(f"{name} missing from {sums_name} or hash differs")
    if act_sz == size:
        ok(f"{name} size {act_sz} bytes matches manifest")
    else:
        err(f"{name} size {act_sz} != manifest {size}")

    if kind == "sbom":
        try:
            sbom = strict_json(fb, MAX_SBOM)
            if not isinstance(sbom, dict) or sbom.get("bomFormat") != "CycloneDX" or not isinstance(sbom.get("components"), list):
                err("SBOM is not a valid CycloneDX object")
        except Exception as e:
            err(f"SBOM JSON invalid: {e}")

    if kind == "web-bundle-tarball":
        try:
            with gzip.GzipFile(fileobj=io.BytesIO(fb)) as gz:
                chunks = []
                total = 0
                while True:
                    c = gz.read(65536)
                    if not c:
                        break
                    total += len(c)
                    if total > MAX_UNPACKED:
                        raise ValueError("tarball exceeds uncompressed limit")
                    chunks.append(c)
            raw_tar = b"".join(chunks)
            if total > RATIO_MIN and (total / max(len(fb), 1)) > MAX_RATIO:
                raise ValueError("tarball compression ratio exceeds 500:1 limit")
            roots = set()
            seen_exact = set()
            seen_lower = set()
            has_index = False
            cnt = 0
            with tarfile.open(fileobj=io.BytesIO(raw_tar), mode="r:") as tf:
                for mem in tf:
                    cnt += 1
                    if cnt > MAX_MEMBERS:
                        raise ValueError("archive exceeds member limit")
                    if not (mem.isdir() or mem.isfile()) or mem.linkname or (mem.mode & 0o7000):
                        raise ValueError("archive contains unsafe member type or mode")
                    rn = mem.name
                    if not rn or rn.startswith("/") or "\\" in rn or ":" in rn or CTL_BIDI_RE.search(rn):
                        raise ValueError("archive contains unsafe path")
                    norm = rn[:-1] if (mem.isdir() and rn.endswith("/")) else rn
                    parts = norm.split("/")
                    if not norm or any(p in ("", ".", "..") or p.endswith(".") or p.endswith(" ") or WIN_RESERVED_RE.match(p) for p in parts):
                        raise ValueError("archive contains traversal or non-normalized path")
                    roots.add(parts[0])
                    clower = unicodedata.normalize("NFC", norm).lower()
                    if norm in seen_exact or clower in seen_lower:
                        raise ValueError(f"duplicate or colliding archive path: {norm}")
                    seen_exact.add(norm)
                    seen_lower.add(clower)
                    if mem.isfile():
                        if norm.lower().endswith(".map"):
                            raise ValueError("source maps present")
                        if norm == "ghostpay-web/index.html":
                            has_index = True
            if cnt == 0 or roots != {"ghostpay-web"} or not has_index:
                raise ValueError("archive missing required ghostpay-web/index.html layout")
            ok(f"{name} archive structure and paths verified")
        except Exception as e:
            err(f"{name} archive rejected: {e}")

for f in order:
    if f != manifest_name and f not in manifest_art:
        err(f"{f} is listed in {sums_name} but absent from the manifest")

print("")
if fail != 0:
    print("RELEASE VERIFICATION FAILED")
    sys.exit(1)
print("""Hashes and manifest are consistent. This does NOT prove authenticity. Still required (docs/operators/release-and-verify.md):
  - the expected-commit input came from a verified signed tag, obtained independently of these artifacts
  - build attestation: set verify-attestation: 'true' with tag: <release tag>, or run `gh attestation verify <file>
    --repo <owner>/<repo> --signer-workflow <owner>/<repo>/.github/workflows/release.yml --source-ref refs/tags/<tag>
    --source-digest <expected-commit> --deny-self-hosted-runners`""")
PY
