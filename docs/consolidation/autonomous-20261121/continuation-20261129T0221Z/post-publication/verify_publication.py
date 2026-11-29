"""Read-only publication verification; writes only the separate review proof."""
from pathlib import Path, PurePosixPath
import datetime
import hashlib
import io
import json
import lzma
import tarfile

ROOT = Path('/workspace/scratch/e0d032f0e72f/run29')
PUB = ROOT / 'publication'
OUT = ROOT / 'publication-review'

def sha(data):
    return hashlib.sha256(data).hexdigest()

def blob(data):
    return hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()

def safe(name):
    path = PurePosixPath(name)
    assert name and not path.is_absolute() and '..' not in path.parts
    assert str(path) == name

def inventory():
    return {p.name: {'bytes': p.stat().st_size, 'sha256': sha(p.read_bytes())}
            for p in PUB.iterdir() if p.is_file()}

before = inventory()
manifest_bytes = (PUB / 'PUBLICATION_MANIFEST.json').read_bytes()
publication = json.loads(manifest_bytes)
assert sha(manifest_bytes) == '352e588c935ba73d3334e09245cd6ccfd3310a964419e10f19b33810b1323e94'
assert publication['main'] == '0934ea094cb1db90293b74d2d1e9d9324e09a883'
assert len({x['path'] for x in publication['files']}) == len(publication['files'])
assert {x['path'] for x in publication['files']} == set(before) - {'PUBLICATION_MANIFEST.json', 'assemble.py'}
publication_checks = []
for row in publication['files']:
    safe(row['path'])
    path = PUB / row['path']
    assert not path.is_symlink()
    data = path.read_bytes()
    assert len(data) == row['bytes'] and sha(data) == row['sha256'] and blob(data) == row['git_blob']
    publication_checks.append({**row, 'verified': True})
assert sum(x['bytes'] for x in publication_checks) + len(manifest_bytes) == 4724469

archive_bytes = (PUB / 'evidence.tar.xz').read_bytes()
assert len(archive_bytes) == 4520200 and sha(archive_bytes) == '9a876fa6f0672c137a4d9b42c4af9403613ad6c39fc47f0af10248b8d668aac0'
assert blob(archive_bytes) == '0c57063363155fe4631a991495da1487c828232c'
archive_files = {}
with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode='r:xz') as tar:
    infos = tar.getmembers()
    assert len(infos) == publication['archive_member_count'] == 248
    assert len({x.name for x in infos}) == len(infos)
    for item in infos:
        safe(item.name)
        assert item.isfile() and not item.issym() and not item.islnk()
        data = tar.extractfile(item).read()
        assert len(data) == item.size
        archive_files[item.name] = data
evidence_bytes = archive_files['EVIDENCE_MANIFEST.json']
evidence = json.loads(evidence_bytes)
assert evidence['assembled_at'] == publication['assembled_at']
assert evidence['member_count'] == len(evidence['members']) == 247
assert len({x['path'] for x in evidence['members']}) == 247
assert {x['path'] for x in evidence['members']} == set(archive_files) - {'EVIDENCE_MANIFEST.json'}
member_checks = []
for row in evidence['members']:
    safe(row['path'])
    data = archive_files[row['path']]
    assert len(data) == row['bytes'] and sha(data) == row['sha256']
    source = ROOT / row['path']
    assert source.is_file() and not source.is_symlink() and source.read_bytes() == data
    member_checks.append({**row, 'matches_original_source': True})

def embedded_json(name):
    return json.loads(archive_files[name])

test_paths = ['qualification761/privacy-mounted.json', 'sweep-review/sweep-current.json',
              'sweep-review/idle-current.json', 'permit-review/payExec-tests.json']
tests = []
test_files = []
for name in test_paths:
    result = embedded_json(name)
    assertions = [a for f in result['testResults'] for a in f['assertionResults']]
    assert result['success'] is True
    assert result['numPassedTests'] == result['numTotalTests'] == len(assertions)
    assert all(a['status'] == 'passed' for a in assertions)
    assert all(result[k] == 0 for k in ('numFailedTests', 'numPendingTests', 'numTodoTests'))
    files = [f['name'] for f in result['testResults']]
    test_files.extend(files)
    tests.append({'path': name, 'passed': len(assertions), 'files': files, 'sha256': sha(archive_files[name])})
assert [x['passed'] for x in tests] == [43, 287, 91, 74]
assert sum(x['passed'] for x in tests) == 495 and len(test_files) == len(set(test_files)) == 13

state = json.loads((PUB / 'STATE.json').read_bytes())
readme = (PUB / 'README.md').read_text()
assert state['local_tests']['distinct_total'] == 495 and state['local_tests']['test_files'] == 13
assert state['main_merges_by_this_worker'] == [] and state['completion'] is False
assert state['global_semantic_unresolved_count'] is None
assert state['integration_lock']['status'] == 'held' and state['integration_lock']['generation'] == 79
assert '884 existing mechanical rows unchanged' in readme
assert '880 complete rows remained byte-for-byte unchanged' in readme
assert 'intermediate staged-composition diagnostics, not the final candidate diff' in readme
assert 'final local commit `6a90f67fa7c8a4ce5d5ab1ddb50e462d8734d37f`' in readme
assert 'without relabeling them as a second control run' in readme

prefix = 'census/final-delta-20261129T0302Z/'
validity = embedded_json(prefix + 'COMBINED_LEDGER_VALIDITY.json')
summary = validity['summary']
assert summary['ref_count'] == 887 and summary['distinct_heads'] == 848 and summary['open_pr_count'] == 175
assert sum(summary['disjoint_partition'].values()) == 887
assert sorted(state['final_census']['mechanical_counts'].values()) == sorted(summary['disjoint_partition'].values())
assert summary['global_behavioral_unresolved_count'] is None
assert validity['existing_mechanical_rows_unchanged'] == 884
assert validity['existing_rows_unchanged_including_semantic_overlay_fields'] == 880
combined_raw = archive_files[prefix + 'COMBINED_REF_DISPOSITIONS_887.json']
combined_xz = archive_files[prefix + 'COMBINED_REF_DISPOSITIONS_887.json.xz']
assert lzma.decompress(combined_xz) == combined_raw
assert combined_xz == (PUB / 'COMBINED_REF_DISPOSITIONS_887.json.xz').read_bytes()
assert len(combined_raw) == 957214
assert sha(combined_raw) == state['final_census']['combined_ref_ledger_sha256'] == 'c9fffb1864b2e4786f48e7aff9269e02c45e36269c7c3ea8045c3b820ed5ba75'

frozen_bundles = [
    ('census/census-evidence-20261129T0227Z.tar.xz', 1104808, '26437a611e4d937c86fb8179dbd6dcc6a1496b7768e81f208b42bf15556f57c0'),
    ('census/final-delta-20261129T0302Z.tar.xz', 402732, '3f7631582fad0555357fda44895a7470b5efe258bb83edbf0149a794a0053a77'),
]
for name, size, digest in frozen_bundles:
    assert len(archive_files[name]) == size and sha(archive_files[name]) == digest

control = embedded_json('archive-proof/VERIFIER_PROOF.json')
archive_review = embedded_json('archive-proof/review/ARCHIVE_INDEPENDENT_REVIEW_PROOF.json')
assert [x['exitCode'] for x in control['results']] == [0, 1]
assert control['results'][0]['command'][:-1] == control['results'][1]['command'][:-1]
assert control['results'][0]['expectedCommit'] == state['actual_main_archive_controls']['positive_expected_commit']
assert control['results'][1]['expectedCommit'] == state['actual_main_archive_controls']['negative_expected_commit']
assert control['verifierBlob'] == state['actual_main_archive_controls']['verifier_blob']
assert archive_review['inputs']['manifest_file_count'] == 43
assert archive_review['control_validation']['controls_rerun_by_reviewer'] is False

after = inventory()
assert before == after
proof = {
    'format': 'ghostpay-publication-independent-review/1',
    'checked_at': datetime.datetime.now(datetime.timezone.utc).isoformat(),
    'reviewer': 'census_ownership',
    'result': 'PASS: publication files and all embedded evidence members match their manifests and retained source bytes; corrected summary claims agree with the bounded source evidence.',
    'publication_main': publication['main'],
    'publication_assembled_at': publication['assembled_at'],
    'publication_manifest': {'bytes': len(manifest_bytes), 'sha256': sha(manifest_bytes)},
    'publication_file_count_excluding_manifest': len(publication_checks),
    'publication_file_checks': publication_checks,
    'archive': {'bytes': len(archive_bytes), 'sha256': sha(archive_bytes), 'git_blob': blob(archive_bytes), 'members_including_manifest': len(archive_files), 'payload_members_verified': len(member_checks), 'all_member_names_unique_and_safe': True, 'all_members_regular_files': True, 'all_members_equal_source_files': True},
    'embedded_manifest': {'bytes': len(evidence_bytes), 'sha256': sha(evidence_bytes)},
    'member_checks': member_checks,
    'tests': {'passed': 495, 'distinct_files': 13, 'failed_pending_todo': 0, 'records': tests},
    'census': {'refs': 887, 'distinct_heads': 848, 'open_prs': 175, 'partition': summary['disjoint_partition'], 'global_behavioral_unresolved_count': None, 'mechanical_unchanged': 884, 'entire_rows_unchanged': 880, 'combined_ledger_sha256': sha(combined_raw), 'frozen_prior_bundles_exact': True},
    'readme_precision_fixes_verified': ['mechanical versus whole-row equality', 'intermediate staged diagnostics versus final three-path candidate diff', 'final local commit versus tree', 'independent archive review is not a second execution'],
    'no_main_merge_or_release_claim': True,
    'held_lease_and_incomplete_status_preserved': True,
    'publication_bytes_unchanged_during_review': True,
    'limitations': ['Integrity and saved-claim review only; no hosted checks or remote state refreshed.', 'No product tests or archive controls rerun; execution evidence remains attributed to the original worker.', 'No original evidence/source modification, new artifact download, merge, lease action or deployment.'],
}
(OUT / 'PUBLICATION_INDEPENDENT_REVIEW_PROOF.json').write_text(json.dumps(proof, indent=2) + '\n')
print(json.dumps({k: proof[k] for k in ('result', 'publication_manifest', 'publication_file_count_excluding_manifest', 'archive', 'tests', 'census')}, indent=2))
