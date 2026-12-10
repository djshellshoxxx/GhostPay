#!/usr/bin/env python3
# Mechanical PR classifier for GhostPay Team B C1. Reads open_prs.tsv, caches gh API output.
import json, os, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor

S = "/tmp/claude-0/s/419560460831/scratchpad"
REPO_DIR = "/home/user/GhostPay"
OWNER_REPO = "djshellshoxxx/GhostPay"
CACHE = os.path.join(S, "api_cache")
os.makedirs(CACHE, exist_ok=True)
MAIN = "origin/main"
NOW_CUTOFF = "2026-12-08T05:00:00Z"
AW_CUTOFF = "2026-12-03"

def run(cmd):
    return subprocess.run(cmd, cwd=REPO_DIR, capture_output=True, text=True)

def gh_json(path, cache_name):
    fp = os.path.join(CACHE, cache_name)
    if os.path.exists(fp):
        with open(fp) as f:
            return json.load(f)
    for attempt in range(6):
        r = run(["gh", "api", path])
        if r.returncode == 0:
            data = json.loads(r.stdout)
            with open(fp, "w") as f:
                json.dump(data, f)
            return data
        err = r.stderr.lower()
        if "rate limit" in err or "secondary" in err or "403" in err or "429" in err:
            import time; time.sleep(60 * (attempt + 1)); continue
        raise RuntimeError(f"gh api {path} failed: {r.stderr.strip()[:300]}")
    raise RuntimeError(f"gh api {path} rate-limited after retries")

def checkruns(sha):
    out = []
    page = 1
    while True:
        d = gh_json(f"repos/{OWNER_REPO}/commits/{sha}/check-runs?per_page=100&page={page}", f"cr_{sha}_{page}.json")
        out += d.get("check_runs", [])
        if len(d.get("check_runs", [])) < 100:
            break
        page += 1
    return out

rows = []
with open(os.path.join(S, "open_prs.tsv")) as f:
    for line in f:
        p = line.rstrip("\n").split("\t")
        if len(p) < 7:
            continue
        rows.append(dict(number=int(p[0]), headRef=p[1], headSha=p[2], draft=p[3],
                         updated=p[4], author=p[5], title_tsv=p[6]))
print("PRs:", len(rows), file=sys.stderr)

# Stopped-product path regex (applied to changed file paths)
STOP_RE = re.compile(r"(ghoststore|merchant-ledger|merchant-dashboard|ghostteams|ghostid|ghosttips|pos-terminal|fiat|device-sync|multichain)", re.I)
HOLD_RE = re.compile(r"\bHOLD\b|OWNER DECISION")  # case-sensitive literal; do-not-merge checked separately, case-insensitive

# ACTIVE_WORK claims: sections whose heading date >= AW_CUTOFF; collect referenced PR numbers and branch names
aw_text = open(os.path.join(REPO_DIR, "docs/ai/ACTIVE_WORK.md"), encoding="utf-8", errors="replace").read()
aw_sections = re.split(r"\n(?=# )", aw_text)
aw_pr_nums = {}   # number -> set(section heading)
aw_branches = {}  # branch -> heading
for sec in aw_sections:
    head = sec.split("\n", 1)[0]
    dates = re.findall(r"\d{4}-\d{2}-\d{2}", head)
    if not dates or max(dates) < AW_CUTOFF:
        continue
    for n in re.findall(r"#(\d+)\b", sec):
        aw_pr_nums.setdefault(int(n), set()).add(head[:90])
    for b in re.findall(r"`([A-Za-z0-9._/\-]+)`", sec):
        aw_branches.setdefault(b, head[:90])

def git_info(sha):
    info = {}
    info["ahead"] = int(run(["git", "rev-list", "--count", f"{MAIN}..{sha}"]).stdout.strip() or 0)
    info["behind"] = int(run(["git", "rev-list", "--count", f"{sha}..{MAIN}"]).stdout.strip() or 0)
    mb = run(["git", "merge-base", MAIN, sha]).stdout.strip()
    info["ancestor"] = (mb == sha)
    cher = run(["git", "cherry", MAIN, sha]).stdout.splitlines()
    info["cherry_plus"] = sum(1 for l in cher if l.startswith("+"))
    info["cherry_minus"] = sum(1 for l in cher if l.startswith("-"))
    files = run(["git", "diff", "--name-only", f"{MAIN}...{sha}"]).stdout.splitlines()
    info["files"] = len(files)
    info["stop_hits"] = sorted({f for f in files if STOP_RE.search(f)})
    return info

def cached_git(sha):
    fp = os.path.join(CACHE, f"git_{sha}.json")
    if os.path.exists(fp):
        return json.load(open(fp))
    d = git_info(sha)
    json.dump(d, open(fp, "w"))
    return d

def fetch_pr(r):
    d = gh_json(f"repos/{OWNER_REPO}/pulls/{r['number']}", f"pull_{r['number']}.json")
    st = gh_json(f"repos/{OWNER_REPO}/commits/{r['headSha']}/status", f"status_{r['headSha']}.json")
    cr = checkruns(r["headSha"])
    return d, st, cr

def ci_counts(cr):
    c = dict(success=0, failure=0, pending=0, other=0)
    for x in cr:
        if x.get("status") != "completed":
            c["pending"] += 1
        elif x.get("conclusion") == "success":
            c["success"] += 1
        elif x.get("conclusion") in ("failure", "timed_out", "action_required", "startup_failure"):
            c["failure"] += 1
        else:
            c["other"] += 1
    return c

# Phase 1: API in parallel (4 workers)
with ThreadPoolExecutor(max_workers=4) as ex:
    api = list(ex.map(fetch_pr, rows))
print("api done", file=sys.stderr)

# Phase 2: git (sequential, fast)
for r in rows:
    r["git"] = cached_git(r["headSha"])
print("git done", file=sys.stderr)

# Superseded references (precise directional patterns; each hit keeps its citation text)
open_nums = {r["number"] for r in rows}
supersede_refs = {}  # target number -> list of (referencing PR, citation)
SUP_A = re.compile(r"(?:supersed(?:es|ing|e)|recovers|recovering|replaces)\s+(?:stale\s+(?:draft\s+)?|unmerged\s+|the\s+[\w ]{0,30}?of\s+)?#(\d+)\b", re.I)  # P supersedes/recovers T => T superseded by P
SUP_B = re.compile(r"superseded\s+by\s+#(\d+)\b", re.I)  # P superseded by Y => P superseded by Y
SUP_C = re.compile(r"#(\d+)\b[^.\n]{0,30}?superseded\s+by\s+#(\d+)\b", re.I)  # T ... superseded by Y in P => T superseded by Y
for r, (d, st, cr) in zip(rows, api):
    text = (d.get("title") or "") + "\n" + (d.get("body") or "")
    P = r["number"]
    for m in SUP_A.finditer(text):
        T = int(m.group(1))
        if T in open_nums and T != P:
            supersede_refs.setdefault(T, []).append((P, m.group(0)[:120]))
    for m in SUP_B.finditer(text):
        Y = int(m.group(1))
        if Y in open_nums and Y != P:
            supersede_refs.setdefault(P, []).append((Y, m.group(0)[:120]))
    for m in SUP_C.finditer(text):
        T, Y = int(m.group(1)), int(m.group(2))
        if T in open_nums and Y in open_nums and T != P:
            supersede_refs.setdefault(T, []).append((Y, m.group(0)[:120]))

rows_out = []
for r, (d, st, cr) in zip(rows, api):
    g = r["git"]
    ci = ci_counts(cr)
    body = (d.get("title") or "") + "\n" + (d.get("body") or "")
    hold = bool(HOLD_RE.search(body)) or bool(re.search(r"do not merge", body, re.I))
    updated_ts = d.get("updated_at") or r["updated"]
    upd48 = updated_ts >= NOW_CUTOFF
    aw_hit_num = r["number"] in aw_pr_nums
    aw_hit_branch = r["headRef"] in aw_branches
    owned = upd48 or aw_hit_num or aw_hit_branch
    base = d.get("base", {}).get("ref", "?")
    mstate = d.get("mergeable_state", "?")
    stopped = bool(g["stop_hits"])
    superseded_by = [f"#{p} ({s})" for p, s in supersede_refs.get(r["number"], [])]

    # Class precedence (first match wins)
    if g["ancestor"]:
        cls = "already-merged-ancestor"
    elif g["cherry_plus"] == 0:
        cls = "patch-equivalent"
    elif hold:
        cls = "held-owner-decision"
    elif stopped:
        cls = "stopped-product"
    elif superseded_by:
        cls = "superseded"
    elif base != "main":
        cls = "stacked"
    elif mstate == "dirty":
        cls = "conflicting"
    elif owned:
        cls = "actively-owned"
    elif ci["failure"] == 0 and ci["pending"] == 0 and ci["success"] > 0:
        cls = "unique-complete-green"
    else:
        cls = "unique-needs-work"

    rows_out.append(dict(
        number=r["number"], headRef=r["headRef"], draft=d.get("draft"), updated=updated_ts,
        ahead=g["ahead"], behind=g["behind"], ancestor=g["ancestor"],
        cherry_plus=g["cherry_plus"], files=g["files"], mergeable_state=mstate, base=base,
        ci_success=ci["success"], ci_failure=ci["failure"], ci_pending=ci["pending"], ci_other=ci["other"],
        combined_status=st.get("state"), stopped_hits=";".join(g["stop_hits"]),
        hold=hold, owned_48h=upd48, owned_aw_num=aw_hit_num, owned_aw_branch=aw_hit_branch,
        superseded_by=" | ".join(superseded_by), cls=cls, title=(d.get("title") or r["title_tsv"]).replace("\t", " ")[:120]))

cols = ["number","headRef","draft","updated","ahead","behind","ancestor","cherry_plus","files",
        "mergeable_state","base","ci_success","ci_failure","ci_pending","ci_other","combined_status",
        "stopped_hits","hold","owned_48h","owned_aw_num","owned_aw_branch","superseded_by","cls","title"]
with open(os.path.join(S, "pr_classify.tsv"), "w") as f:
    f.write("\t".join(cols) + "\n")
    for o in sorted(rows_out, key=lambda x: x["number"]):
        f.write("\t".join(str(o[c]) for c in cols) + "\n")

from collections import Counter
print(Counter(o["cls"] for o in rows_out).most_common(), file=sys.stderr)
print("written", os.path.join(S, "pr_classify.tsv"), file=sys.stderr)
