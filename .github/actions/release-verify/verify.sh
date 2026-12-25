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
from datetime import datetime, timezone
import gzip, hashlib, io, json, os, posixpath, re, stat, sys, tarfile, unicodedata

art_dir, sums_name, manifest_name, want_commit = sys.argv[1:5]
MAX_MANIFEST = 16 * 1024 * 1024
MAX_SBOM = 32 * 1024 * 1024
MAX_SUMS = 4 * 1024 * 1024
MAX_TARBALL = 256 * 1024 * 1024
MAX_UNPACKED = 256 * 1024 * 1024
MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_MEMBERS = 20000
MAX_PATH_BYTES = 512
MAX_SEGMENT_BYTES = 255
MAX_EPOCH = 253402300799
MAX_RATIO = 500
RATIO_MIN = 16 * 1024 * 1024
FORBIDDEN_BUNDLE_NAMES = {".ds_store", "thumbs.db", "ghostpay-lean-build.json", ".env", ".env.local"}

RELEASE_RE = re.compile(r"^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$")
PLAIN_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
HEX64_RE = re.compile(r"^[0-9a-f]{64}$")
CTL_BIDI_RE = re.compile(r"[\x00-\x1f\x7f-\x9f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]")
WIN_RESERVED_RE = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)", re.IGNORECASE)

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
    elif "path" in lf and lf.get("path") != "package-lock.json":
        err("manifest lockfile.path must be package-lock.json")
    sde = m_obj.get("sourceDateEpoch")
    if "sourceDateEpoch" in m_obj and (type(sde) is not int or sde < 0 or sde > MAX_EPOCH):
        err("manifest sourceDateEpoch invalid or out of bounds")
    elif isinstance(sde, int) and "builtFromCommitTime" in m_obj:
        exp_iso = datetime.fromtimestamp(sde, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        if m_obj.get("builtFromCommitTime") != exp_iso:
            err("manifest builtFromCommitTime does not match sourceDateEpoch")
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
            if (
                not isinstance(sbom, dict)
                or sbom.get("bomFormat") != "CycloneDX"
                or not isinstance(sbom.get("specVersion"), str)
                or not sbom.get("specVersion")
                or not isinstance(sbom.get("components"), list)
            ):
                err("SBOM is not a valid CycloneDX object")
            elif m_obj is not None:
                lock_sha = (m_obj.get("lockfile") or {}).get("sha256")
                if isinstance(lock_sha, str) and HEX64_RE.fullmatch(lock_sha) and "serialNumber" in sbom:
                    h = hashlib.sha256(f"ghostpay-sbom:{lock_sha}".encode("utf-8")).hexdigest()
                    exp_uuid = f"urn:uuid:{h[0:8]}-{h[8:12]}-4{h[13:16]}-8{h[17:20]}-{h[20:32]}"
                    if sbom["serialNumber"] != exp_uuid:
                        err("SBOM serialNumber does not match lockfile digest")
                sde = m_obj.get("sourceDateEpoch")
                md = sbom.get("metadata")
                if type(sde) is int and 0 <= sde <= MAX_EPOCH and isinstance(md, dict) and "timestamp" in md:
                    exp_iso = datetime.fromtimestamp(sde, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
                    if md.get("timestamp") != exp_iso:
                        err("SBOM metadata.timestamp does not match manifest sourceDateEpoch")
                all_comps = []
                def collect_comps(lst):
                    for c in lst:
                        if not isinstance(c, dict):
                            err("SBOM contains non-object component entry")
                            continue
                        all_comps.append(c)
                        nested = c.get("components")
                        if nested is not None:
                            if not isinstance(nested, list):
                                err("SBOM nested components must be an array")
                            else:
                                collect_comps(nested)
                collect_comps(sbom["components"])
                if isinstance(md, dict) and "component" in md and md["component"] is not None:
                    if not isinstance(md["component"], dict):
                        err("SBOM metadata.component must be an object")
                    else:
                        collect_comps([md["component"]])
                bom_refs = set()
                for c in all_comps:
                    br = c.get("bom-ref")
                    if isinstance(br, str):
                        if br in bom_refs:
                            err(f"SBOM duplicate bom-ref: {br[:64]}")
                        bom_refs.add(br)
                    ext_refs = c.get("externalReferences")
                    if isinstance(ext_refs, list):
                        for ref in ext_refs:
                            if not isinstance(ref, dict):
                                err("SBOM malformed externalReference")
                                continue
                            u = ref.get("url")
                            if isinstance(u, str) and u.lower().startswith("file:"):
                                if u.startswith("file://") or posixpath.isabs(u[5:]) or ".." in u or not u.startswith("file:vendor/"):
                                    err("SBOM contains non-canonical local file: distribution URL")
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
            if len(raw_tar) < 1024 or (len(raw_tar) % 512) != 0:
                raise ValueError("tarball archive structure invalid: truncated block framing")
            files = {}
            roots = set()
            seen_exact = set()
            seen_lower = set()
            cnt = 0
            total_file_bytes = 0
            max_end = 0
            with tarfile.open(fileobj=io.BytesIO(raw_tar), mode="r:") as tf:
                for mem in tf:
                    cnt += 1
                    if cnt > MAX_MEMBERS:
                        raise ValueError("archive exceeds member limit")
                    if mem.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE) or mem.linkname or (mem.mode & 0o7000):
                        raise ValueError("archive contains unsafe member type or mode")
                    if mem.size < 0 or mem.size > MAX_FILE_BYTES:
                        raise ValueError("archive entry exceeds size limit")
                    if mem.isdir() and mem.size != 0:
                        raise ValueError("directory tar entry has non-zero size")
                    data_end = mem.offset_data + (((mem.size + 511) // 512) * 512 if mem.type in (tarfile.REGTYPE, tarfile.AREGTYPE) else 0)
                    if data_end > max_end:
                        max_end = data_end
                    rn = mem.name
                    if not rn or len(rn.encode("utf-8")) > MAX_PATH_BYTES or rn.startswith("/") or "\\" in rn or ":" in rn or CTL_BIDI_RE.search(rn):
                        raise ValueError("archive contains unsafe path")
                    norm = rn[:-1] if (mem.isdir() and rn.endswith("/")) else rn
                    if not mem.isdir() and rn.endswith("/"):
                        raise ValueError("non-directory ends with slash")
                    parts = norm.split("/")
                    if not norm or any(p in ("", ".", "..") or len(p.encode("utf-8")) > MAX_SEGMENT_BYTES or p.endswith(".") or p.endswith(" ") or WIN_RESERVED_RE.match(p) for p in parts):
                        raise ValueError("archive contains traversal or non-normalized path")
                    roots.add(parts[0])
                    clower = unicodedata.normalize("NFC", norm).lower()
                    if norm in seen_exact or clower in seen_lower:
                        raise ValueError(f"duplicate or colliding archive path: {norm}")
                    seen_exact.add(norm)
                    seen_lower.add(clower)
                    if mem.type in (tarfile.REGTYPE, tarfile.AREGTYPE):
                        total_file_bytes += mem.size
                        if total_file_bytes > MAX_UNPACKED:
                            raise ValueError("archive extracted total exceeds uncompressed limit")
                        if norm.lower().endswith(".map"):
                            raise ValueError("source maps present")
                        if parts[-1].lower() in FORBIDDEN_BUNDLE_NAMES:
                            raise ValueError(f"forbidden metadata file inside archive: {norm}")
                        files[norm] = tf.extractfile(mem).read()
            if cnt > 0 and (len(raw_tar) - max_end < 1024 or raw_tar[max_end:] != b"\x00" * (len(raw_tar) - max_end)):
                raise ValueError("truncated tar EOF or trailing non-zero data")
            if cnt == 0 or roots != {"ghostpay-web"} or "ghostpay-web/index.html" not in files:
                raise ValueError("archive missing required ghostpay-web/index.html layout")
            for rel, data in files.items():
                low = rel.lower()
                if low.endswith((".js", ".mjs", ".css", ".html", ".htm", ".json", ".svg", ".txt")):
                    try:
                        txt = data.decode("utf-8", errors="strict")
                    except UnicodeDecodeError:
                        err(f"{rel}: text asset is not valid UTF-8")
                        continue
                    low_txt = txt.lower()
                    for k in ANVIL_KEYS:
                        if k in low_txt:
                            err(f"{rel}: contains public anvil development private key")
                    for sname, sre in SECRET_RES:
                        if sre.search(txt):
                            err(f"{rel}: secret-shaped string ({sname})")
                    if low.endswith((".js", ".mjs")) and re.search(r"(?://#|/\*#)\s*sourceMappingURL=", txt):
                        err(f"{rel}: sourceMappingURL comment present")
                    elif low.endswith(".css") and re.search(r"/\*#\s*sourceMappingURL=", txt):
                        err(f"{rel}: sourceMappingURL comment present")
                    if low.endswith((".html", ".htm")):
                        live, scripts, probs = scan_html(txt)
                        for p in probs:
                            err(f"{rel}: {p}")
                        tags = extract_html_tags(live)
                        csp_tag = next((t for t in tags if t[0] == "meta" and (get_html_attr(t[1], "http-equiv") or "").lower() == "content-security-policy"), None)
                        if csp_tag is not None:
                            pol = get_html_attr(csp_tag[1], "content") or ""
                            for d in ("default-src 'self'", "object-src 'none'", "base-uri 'none'"):
                                if d not in pol:
                                    err(f"{rel}: CSP lacks {d}")
                            if not re.search(r"(?:^|;)\s*script-src '(?:self|none)'\s*(?:;|$)", pol):
                                err(f"{rel}: CSP script-src must be 'self' or 'none'")
                        for attrs_raw, body in scripts:
                            s_attrs = parse_html_attrs(attrs_raw)
                            if get_html_attr(s_attrs, "src") is None:
                                err(f"{rel}: inline <script> without src")
                            elif body.strip():
                                err(f"{rel}: <script src> with inline body")
                        saw_on = False
                        saw_base = False
                        for tag, t_attrs in tags:
                            if tag == "base" and not saw_base:
                                saw_base = True
                                err(f"{rel}: <base> element disallowed")
                            for aname, aval in t_attrs:
                                if re.fullmatch(r"on[a-z]+", aname) and not saw_on:
                                    saw_on = True
                                    err(f"{rel}: inline event handler attribute")
                                if aname in ("src", "href"):
                                    ref = aval
                                    if not ref or ref.startswith("#"):
                                        continue
                                    if re.match(r"^(?:https?:)?//", ref, re.IGNORECASE) or ref.startswith("/"):
                                        if not (tag == "a" and ref.lower().startswith("https://")):
                                            err(f"{rel}: non-relative {aname} reference")
                                    elif re.match(r"^[a-z][a-z0-9+.-]*:", ref, re.IGNORECASE):
                                        if not (tag == "a" and ref.lower().startswith("mailto:")):
                                            err(f"{rel}: disallowed scheme in {aname} reference")
                                    elif tag in ("script", "link") or (tag == "img" and aname == "src"):
                                        base = posixpath.dirname(rel)
                                        target = posixpath.normpath(posixpath.join(base, ref.split("#")[0].split("?")[0]))
                                        if not target.startswith("ghostpay-web/") or target not in files:
                                            err(f"{rel}: referenced local asset missing ({ref[:64]})")
                            if tag == "a" and (get_html_attr(t_attrs, "target") or "").lower() == "_blank":
                                rel_toks = (get_html_attr(t_attrs, "rel") or "").lower().split()
                                if "noopener" not in rel_toks:
                                    err(f"{rel}: target=_blank link without rel=noopener")
            if "ghostpay-web/build-info.json" in files:
                bi = strict_json(files["ghostpay-web/build-info.json"], 1024 * 1024)
                if not isinstance(bi, dict) or bi.get("app") != "ghostpay-web" or bi.get("commit") != want_commit:
                    err("ghostpay-web/build-info.json commit or app mismatch")
            ok(f"{name} archive structure and paths verified")
        except Exception as e:
            err(f"{name} archive rejected: {e}")

for f in order:
    # The offline recovery readers are covered by SHA256SUMS only (hashes checked above).
    if f != manifest_name and f not in manifest_art and f not in ("ghostpay-offline-recovery.html", "payment-journal-reader.html"):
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
