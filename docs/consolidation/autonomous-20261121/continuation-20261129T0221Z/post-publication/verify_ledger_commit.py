"""Verify an already-fetched ledger commit without network or ref/worktree changes."""
from pathlib import Path
import datetime
import hashlib
import json
import os
import subprocess

ROOT = Path('/workspace/scratch/e0d032f0e72f/run29')
REPO = ROOT / 'repo'
OUT = ROOT / 'publication-review'
PREFIX = 'docs/consolidation/autonomous-20261121/continuation-20261129T0221Z/'
OLDER_PREFIX = 'docs/consolidation/autonomous-20261121/continuation-20261129T0215Z/'
COMMIT = 'a796a624712c06f8b752314a2a9352f4b5eb3043'
TREE = '34d6cad128b8036a210830a59c6221d4c01ddf88'
PARENT = 'f5cc10cdda59e58b60bc71800e20412220988eb0'
ENV = dict(os.environ, GIT_NO_LAZY_FETCH='1', GIT_OPTIONAL_LOCKS='0')

def git(*args):
    return subprocess.check_output(['git', '-C', str(REPO), *args], env=ENV, timeout=30)

def sha(data):
    return hashlib.sha256(data).hexdigest()

def object_sha(kind, data):
    return hashlib.sha1(kind.encode() + b' ' + str(len(data)).encode() + b'\0' + data).hexdigest()

def inventory(commit):
    raw = git('ls-tree', '-r', '-z', commit)
    result = {}
    for item in raw.split(b'\0'):
        if not item:
            continue
        header, path = item.split(b'\t', 1)
        mode, kind, oid = header.decode().split()
        name = path.decode()
        assert name not in result
        result[name] = {'path': name, 'mode': mode, 'type': kind, 'sha': oid}
    return raw, result

expected_bytes = (OUT / 'PUBLICATION_EXPECTED.json').read_bytes()
expected = json.loads(expected_bytes)
assert (expected['commit'], expected['tree'], expected['parent']) == (COMMIT, TREE, PARENT)
commit_bytes = git('cat-file', 'commit', COMMIT)
assert object_sha('commit', commit_bytes) == COMMIT
header = commit_bytes.split(b'\n\n', 1)[0].decode().splitlines()
assert [x.removeprefix('tree ') for x in header if x.startswith('tree ')] == [TREE]
assert [x.removeprefix('parent ') for x in header if x.startswith('parent ')] == [PARENT]
assert git('rev-parse', COMMIT + '^{tree}').decode().strip() == TREE
assert git('merge-base', COMMIT, PARENT).decode().strip() == PARENT

before_raw, before = inventory(PARENT)
after_raw, after = inventory(COMMIT)
added = sorted(set(after) - set(before))
removed = sorted(set(before) - set(after))
modified = sorted(p for p in before.keys() & after.keys() if before[p] != after[p])
expected_map = {x['path']: x for x in expected['elements']}
global_paths = {'docs/ai/ACTIVE_WORK.md', 'docs/handoffs/GHOSTPAY_MASTER_COMPLETION_LEDGER.md'}
assert len(expected_map) == len(expected['elements']) == 24
assert removed == []
assert len(added) == 22 and all(p.startswith(PREFIX) for p in added)
assert set(modified) == global_paths
assert set(added + modified) == set(expected_map)
assert all(after[p] == expected_map[p] for p in expected_map)
assert all(after[p]['mode'] == '100644' and after[p]['type'] == 'blob' for p in expected_map)
unchanged = sorted(set(before) - global_paths)
assert all(before[p] == after[p] for p in unchanged)
assert len(after) == len(before) + 22

file_map = {x['name']: x for x in expected['files']}
assert len(file_map) == 22 and {PREFIX + name for name in file_map} == set(added)
published = []
for name, record in file_map.items():
    path = PREFIX + name
    local = (ROOT / 'publication' / name).read_bytes()
    assert len(local) == record['bytes'] and sha(local) == record['sha256']
    assert object_sha('blob', local) == record['blob'] == after[path]['sha']
    published.append({'path': path, 'bytes': len(local), 'sha256': sha(local), 'blob': after[path]['sha'], 'mode': after[path]['mode'], 'equals_staging': True, 'method': 'recomputed staging Git blob ID equals exact fetched tree leaf'})

global_checks = []
additions = {}
for path in sorted(global_paths):
    new = (ROOT / 'publication-ledger' / Path(path).name).read_bytes()
    assert object_sha('blob', new) == expected_map[path]['sha']
    assert before[path]['mode'] == after[path]['mode'] == '100644'
    boundaries = [i + 1 for i, value in enumerate(new) if value == 10]
    if path.endswith('ACTIVE_WORK.md'):
        matches = [n for n in boundaries if 0 < n < len(new) and object_sha('blob', new[:n]) == before[path]['sha']]
        assert len(matches) == 1
        old, extra = new[:matches[0]], new[matches[0]:]
        retention = 'old bytes retained as exact prefix; new section appended'
    else:
        matches = [n for n in boundaries if 0 < n < len(new) and object_sha('blob', new[n:]) == before[path]['sha']]
        assert len(matches) == 1
        extra, old = new[:matches[0]], new[matches[0]:]
        retention = 'old bytes retained as exact suffix; new section prepended'
    assert len(new) > len(old) and object_sha('blob', old) == before[path]['sha']
    additions[path] = extra.decode()
    global_checks.append({'path': path, 'before_blob': before[path]['sha'], 'after_blob': after[path]['sha'], 'before_bytes': len(old), 'after_bytes': len(new), 'added_bytes': len(extra), 'before_sha256': sha(old), 'after_sha256': sha(new), 'added_sha256': sha(extra), 'retention': retention, 'mode_unchanged': True, 'equals_staging': True, 'method': 'new staging Git blob ID equals fetched tree leaf; preserved prefix/suffix recomputes exactly to parent Git blob ID'})

ownership = sorted(p for p in before if 'ownership' in p.lower())
older = sorted(p for p in before if p.startswith(OLDER_PREFIX))
assert ownership and older
assert all(before[p] == after[p] for p in ownership + older)
proof = {
    'format': 'ghostpay-published-ledger-independent-readback/1',
    'checked_at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'reviewer': 'census_ownership',
    'result': 'PASS: exactly 22 owned-prefix additions and two additive global documents; all other leaves, modes, ownership and prior T0215 evidence preserved.',
    'commit': COMMIT, 'tree': TREE, 'sole_parent': PARENT,
    'commit_object_sha_verified': True,
    'expected_record_sha256': sha(expected_bytes),
    'tree_counts': {'parent_leaves': len(before), 'published_leaves': len(after), 'added': len(added), 'modified': len(modified), 'removed': len(removed), 'existing_leaves_unchanged': len(unchanged)},
    'tree_enumerations': {'parent_ls_tree_sha256': sha(before_raw), 'published_ls_tree_sha256': sha(after_raw), 'complete_local_git_walk': True, 'api_truncation': False},
    'changed_paths': added + modified,
    'published_file_checks': published,
    'global_document_checks': global_checks,
    'global_document_additions': additions,
    'ownership_files_preserved': [before[p] for p in ownership],
    'prior_t0215_files_preserved': [before[p] for p in older],
    'all_other_leaves_modes_and_blobs_unchanged': True,
    'all_24_expected_leaves_match': True,
    'all_24_leaves_equal_local_staging': True,
    'scope': 'Read-only comparison of exact already-fetched commit and parent; no network, tests, branch/worktree change or remote mutation.',
    'blob_availability_limit': 'The blob:none clone omits the new payloads and old global-document blobs. Their identities were verified by recomputing staging Git object IDs against the complete fetched trees; old prefix/suffix bytes were verified against their exact parent blob IDs. No uncached payload read or lazy fetch is claimed.',
    'remote_state_limit': 'Publication CAS and live PR/main/lease observations are supplied by the publishing coordinator; this reviewer independently validates the fetched content-addressed objects.'
}
(OUT / 'LEDGER_PUBLICATION_READBACK_PROOF.json').write_text(json.dumps(proof, indent=2) + '\n')
print(json.dumps({'result': proof['result'], 'commit': COMMIT, 'tree': TREE, 'sole_parent': PARENT, 'tree_counts': proof['tree_counts'], 'ownership_paths': len(ownership), 'prior_t0215_paths': len(older), 'global_document_checks': global_checks, 'global_document_additions': additions}, indent=2))
