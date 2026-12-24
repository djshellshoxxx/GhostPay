// Provenance: test approach ported 2026-12-02 from PR #212 head 4d922418 (scripts/tests/mythril-disposition-check.test.mjs)
// and PR #468 head cb63ec21 (scripts/tests/mythril-evidence.test.mjs); repo-internal, UNLICENSED. Rewritten for the
// owner-approval registry. Fixtures are the recorded CI artifacts under docs/audits/data/mythril-disposition-gate-20261202.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  createRepo, evaluate, readToolchain, analysedSources, evidenceSources, sourcesDigest, toolchainId, sha256, loadRegistry, toMarkdown,
  REGISTRY_PATH, RUNNER_PATH, WORKFLOW_PATH,
} from '../contract-analysis/mythril-disposition-check.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const checker = join(root, 'scripts/contract-analysis/mythril-disposition-check.mjs');
const data = join(root, 'docs/audits/data/mythril-disposition-gate-20261202');
const NOW = new Date('2026-12-02T00:00:00Z');
const FACTORY = 'packages/contracts/src/PolicyAccountFactory.sol';
const GUARD = 'packages/contracts/lib/openzeppelin-contracts/contracts/utils/ReentrancyGuard.sol';
const EXPIRY_TESTS = 'packages/contracts/test/MythrilExpiryDispositions.t.sol';

/** The committed registry, as the owner approved it on #819 (option A, 2026-12-13). */
const committed = () => JSON.parse(readFileSync(join(root, REGISTRY_PATH), 'utf8'));
const PENDING = { status: 'pending', approvedBy: null, date: null, prUrl: null };
/** The committed registry with every approval reset to pending: the fixture for fail-closed behaviour. */
const registry = () => {
  const value = committed();
  for (const e of value.entries) e.ownerApproval = { ...PENDING };
  return value;
};
const approve = (value, ids = null) => {
  for (const e of value.entries) {
    if (ids === null || ids.includes(e.id)) {
      e.ownerApproval = { status: 'approved', approvedBy: 'owner-fixture', date: '2026-12-02', prUrl: 'https://github.com/djshellshoxxx/GhostPay/pull/1' };
    }
  }
  return value;
};
const recorded = (dir) => {
  const reportBytes = gunzipSync(readFileSync(join(data, dir, 'report.log.gz')));
  return { reportBytes, reportText: reportBytes.toString('utf8'), metadata: JSON.parse(readFileSync(join(data, dir, 'metadata.json'), 'utf8')) };
};
const CI_ALL = 'ci-15233488485-fd5e5911';
const CI_MAIN = 'ci-15544596857-0934ea09';
const CI_R13 = 'ci-15388493183-0934ea09';
const CI_CANCELLED = 'ci-15570453006-a4880683-cancelled';
const targets = readToolchain(createRepo(root)).targets;
/** The analysis documents of the recorded 12-issue CI run, in runner order. */
const recordedDocuments = () => recorded(CI_ALL).reportText.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));

/** Writes documents the way scripts/run-mythril.sh does, plus matching collector metadata. */
function runnerOutput(documents, { annotate = (t, d) => (d.issues?.length ? 1 : null) } = {}) {
  const lines = ['  import pkg_resources'];
  let issues = 0;
  documents.forEach((d, i) => {
    lines.push(typeof d === 'string' ? d : JSON.stringify(d));
    const rc = annotate(targets[i], d);
    if (rc !== null) lines.push(`::error::mythril: ${targets[i]} reported issues or failed (rc=${rc})`);
    issues += Array.isArray(d.issues) ? d.issues.length : 0;
  });
  const reportBytes = Buffer.from(`${lines.join('\n')}\n`);
  return {
    reportBytes, reportText: reportBytes.toString('utf8'),
    metadata: {
      schemaVersion: 1, analyzer: 'mythril', reportPresent: true, truncated: false, fullReportBytes: reportBytes.length,
      retainedBytes: reportBytes.length, fullReportSha256: sha256(reportBytes), runnerExitCode: issues > 0 ? 1 : 0,
    },
  };
}

function check({ reg = registry(), report = recorded(CI_ALL), overrides = new Map(), now = NOW, ...gate } = {}) {
  return evaluate({ registry: reg, ...report, repo: createRepo(root, overrides), now, ...gate });
}
const CI_ALL_COMMIT = 'fd5e591151765b2dafe6345501ca40393e0f176a';
const localForge = () => JSON.parse(readFileSync(join(data, 'local-forge-evidence.json'), 'utf8'));
/** forge test --json shaped results for every cited evidence test, with one optional override. */
function forgeResults(edit = () => {}) {
  const value = {};
  for (const e of registry().entries) {
    for (const t of e.evidenceTests) {
      const suite = `${t.file.slice('packages/contracts/'.length)}:Fixture`;
      value[suite] ??= { test_results: {} };
      value[suite].test_results[`${t.name}()`] = { status: 'Success', kind: t.name.startsWith('testFuzz_') ? { Fuzz: { runs: 10000 } } : { Unit: {} } };
    }
  }
  edit(value);
  return value;
}
/**
 * The recorded 12-issue run as the authority-patched workflow collects it: the analysis step exits 0 for an issue
 * report (runner exit 1), so the step outcome is "success". The recorded run predates the patch and says "failure".
 */
function gateReport() {
  const report = recorded(CI_ALL);
  return { ...report, metadata: { ...report.metadata, analysisOutcome: 'success' } };
}
const gateArgs = (extra = {}) => ({ mode: 'gate', expectedCommit: CI_ALL_COMMIT, forgeResults: localForge(), report: gateReport(), ...extra });
const codes = (result) => [...new Set(result.failures.map((f) => f.code))].sort();
const withText = (path, edit) => new Map([[path, Buffer.from(edit(readFileSync(join(root, path), 'utf8')))]]);

test('registry: 13 entries R1..R13, all owner-approved on #819, current fingerprints and resolvable evidence tests', () => {
  const value = committed();
  loadRegistry(value);
  assert.deepEqual(value.entries.map((e) => e.id), Array.from({ length: 13 }, (_, i) => `R${i + 1}`));
  for (const e of value.entries) {
    assert.deepEqual(e.ownerApproval, { status: 'approved', approvedBy: 'djshellshoxxx', date: '2026-12-13', prUrl: 'https://github.com/djshellshoxxx/GhostPay/pull/819' }, e.id);
  }
  const repo = createRepo(root);
  const toolchain = readToolchain(repo);
  assert.deepEqual(value.toolchain, toolchain, 'a runner or workflow pin change must update the registry');
  assert.equal(toolchain.mythril, '0.24.8');
  assert.equal(toolchain.solc, '0.8.28');
  const files = analysedSources(repo, toolchain.targets);
  assert.deepEqual(value.analysedSources.files, files);
  assert.equal(value.analysedSources.sha256, sourcesDigest(files));
  for (const e of value.entries) {
    assert.equal(e.fingerprint.toolchainId, toolchainId(toolchain), e.id);
    assert.ok(e.evidenceTests.length > 0, e.id);
    for (const t of e.evidenceTests) {
      assert.match(readFileSync(join(root, t.file), 'utf8'), new RegExp(`function ${t.name}\\(`), `${e.id} ${t.name}`);
    }
  }
  assert.deepEqual(value.entries.filter((e) => e.fingerprint.severity === 'Medium').map((e) => e.id), ['R5', 'R9', 'R11']);
  assert.equal(value.entries.find((e) => e.id === 'R12').fingerprint.pc, 2272);
  // R10, R11 and R13 share SafeERC20.sol:227 PC 2978 and differ only by SWC id.
  assert.deepEqual(value.entries.filter((e) => e.fingerprint.pc === 2978).map((e) => [e.id, e.fingerprint.swcId]), [['R10', '107'], ['R11', '104'], ['R13', '113']]);
});

test('recorded CI report with all 12 records: matched, every one awaiting owner, check fails', () => {
  const result = check();
  assert.equal(result.ok, false);
  assert.equal(result.counts.documents, 5);
  assert.equal(result.counts.issues, 12);
  assert.equal(result.counts.matched, 12);
  assert.equal(result.counts.awaitingOwner, 12);
  assert.equal(result.counts.suppressed, 0);
  assert.deepEqual(codes(result), ['AWAITING_OWNER']);
  assert.deepEqual(result.unusedEntries, ['R13']);
});

test('recorded CI report with the SWC-113 PC 2978 identity: R13 matches; without R13 the issue is unlisted and fails', () => {
  const pending = check({ report: recorded(CI_R13) });
  assert.equal(pending.counts.issues, 12);
  assert.equal(pending.counts.awaitingOwner, 12);
  assert.deepEqual(pending.unusedEntries, ['R12']);
  assert.equal(check({ reg: approve(registry()), report: recorded(CI_R13) }).ok, true);
  // The registry as the coordinator compared it (R1-R12, all approved) fails closed on this real report.
  const withoutR13 = approve(registry());
  withoutR13.entries = withoutR13.entries.filter((e) => e.id !== 'R13');
  const missing = check({ reg: withoutR13, report: recorded(CI_R13) });
  assert.equal(missing.ok, false);
  assert.deepEqual(codes(missing), ['UNLISTED_ISSUE']);
  assert.deepEqual(missing.issues.filter((i) => i.status === 'unlisted').map((i) => [i.swcId, i.severity, i.pc, i.lineno]), [['113', 'Low', 2978, 227]]);
});

test('a real cancelled CI run (partial report) fails closed even with every entry approved', () => {
  const result = check({ reg: approve(registry()), report: recorded(CI_CANCELLED) });
  assert.equal(result.ok, false);
  assert.equal(result.counts.documents, 2);
  assert.ok(codes(result).includes('REPORT_INCOMPLETE'));
  assert.ok(codes(result).includes('RUNNER_ERROR'));
});

test('all-approved registry copy suppresses every recorded issue and passes', () => {
  const result = check({ reg: approve(registry()) });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.equal(result.counts.suppressed, 12);
  assert.deepEqual(result.failures, []);
});

test('recorded main nightly report: 11 matched, the timeout-dependent R12 is reported unused, not failed', () => {
  const pending = check({ report: recorded(CI_MAIN) });
  assert.equal(pending.ok, false);
  assert.equal(pending.counts.awaitingOwner, 11);
  assert.deepEqual(pending.unusedEntries, ['R12', 'R13']);
  const approved = check({ reg: approve(registry()), report: recorded(CI_MAIN) });
  assert.equal(approved.ok, true, JSON.stringify(approved.failures));
  assert.ok(approved.notes.some((n) => n.code === 'UNUSED_ENTRY' && n.message.startsWith('R12')));
});

test('a clean five-target report passes with every entry unused', () => {
  const result = check({ report: runnerOutput(targets.map(() => ({ error: null, issues: [], success: true }))) });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
  assert.equal(result.counts.issues, 0);
  assert.equal(result.unusedEntries.length, 13);
});

test('pending approval of a single entry keeps the gate red and names that entry', () => {
  const ids = registry().entries.map((e) => e.id).filter((id) => id !== 'R5');
  const result = check({ reg: approve(registry(), ids) });
  assert.equal(result.ok, false);
  assert.deepEqual(result.issues.filter((i) => i.status !== 'suppressed').map((i) => [i.entryId, i.status]), [['R5', 'awaiting-owner']]);
  assert.deepEqual(result.failures.map((f) => f.code), ['AWAITING_OWNER']);
});

test('an unlisted new issue fails even with every entry approved', () => {
  const docs = recordedDocuments();
  docs[0].issues.push({ ...docs[1].issues[0], contract: 'GhostPayRouter', function: 'pay()', address: 4242, filename: 'src/GhostPayRouter.sol', lineno: 10 });
  const result = check({ reg: approve(registry()), report: runnerOutput(docs) });
  assert.equal(result.ok, false);
  assert.deepEqual(codes(result), ['UNLISTED_ISSUE']);
  assert.equal(result.counts.unlisted, 1);
  // A known record that moved (same SWC, new PC) is a new issue, not a match.
  const moved = recordedDocuments();
  moved[1].issues[0].address = 786;
  assert.deepEqual(codes(check({ reg: approve(registry()), report: runnerOutput(moved) })), ['UNLISTED_ISSUE']);
});

test('a stale analysed-source hash blocks suppression (target file and imported library)', () => {
  for (const path of [FACTORY, GUARD]) {
    const result = check({ reg: approve(registry()), overrides: withText(path, (s) => `${s}\n// changed\n`) });
    assert.equal(result.ok, false, path);
    assert.ok(codes(result).includes('STALE_SOURCE'), path);
    assert.equal(result.counts.suppressed, 0, `${path}: every entry shares the source closure`);
  }
  const imported = check({ reg: approve(registry()), overrides: withText(FACTORY, (s) => s.replace('import {', 'import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";\nimport {')) });
  assert.ok(codes(imported).includes('STALE_SOURCE'));
});

test('a truncated or altered report fails closed', () => {
  const full = recorded(CI_ALL);
  const truncatedMeta = { ...full.metadata, truncated: true, retainedBytes: full.metadata.fullReportBytes - 1 };
  assert.ok(codes(check({ reg: approve(registry()), report: { ...full, metadata: truncatedMeta } })).includes('REPORT_TRUNCATED'));
  // Cut inside the last analysis document: the collector keeps the tail, so the head can also be missing.
  const cut = full.reportBytes.subarray(0, full.reportBytes.indexOf('"tx_sequence"', full.reportBytes.lastIndexOf('{"error"')));
  const cutResult = check({ reg: approve(registry()), report: { reportBytes: cut, reportText: cut.toString('utf8'), metadata: undefined } });
  assert.ok(codes(cutResult).includes('REPORT_MALFORMED'));
  assert.ok(codes(cutResult).includes('REPORT_INCOMPLETE'));
  const tail = full.reportBytes.subarray(full.reportBytes.indexOf('{"error"', full.reportBytes.indexOf('{"error"') + 1));
  assert.ok(codes(check({ reg: approve(registry()), report: { reportBytes: tail, reportText: tail.toString('utf8'), metadata: undefined } })).includes('REPORT_INCOMPLETE'));
  const altered = Buffer.from(full.reportText.replace('"address": 785', '"address":  785'));
  assert.ok(codes(check({ reg: approve(registry()), report: { ...full, reportBytes: altered, reportText: altered.toString('utf8') } })).includes('REPORT_INTEGRITY'));
  assert.ok(codes(check({ reg: approve(registry()), report: { ...full, metadata: { ...full.metadata, reportPresent: false } } })).includes('REPORT_MISSING'));
});

test('duplicate records fail: a repeated issue, a sixth document, a duplicate registry fingerprint', () => {
  const docs = recordedDocuments();
  docs[3].issues.push(docs[3].issues[0]);
  assert.deepEqual(codes(check({ reg: approve(registry()), report: runnerOutput(docs) })), ['DUPLICATE_ISSUE']);
  const extra = recordedDocuments();
  extra.push(extra[0]);
  assert.ok(codes(check({ reg: approve(registry()), report: runnerOutput(extra) })).includes('REPORT_INCOMPLETE'));
  const reg = registry();
  reg.entries.push({ ...structuredClone(reg.entries[0]), id: 'R99' });
  assert.throws(() => check({ reg }), /duplicates the fingerprint of R1/);
  const ids = registry();
  ids.entries[1].id = 'R1';
  assert.throws(() => check({ reg: ids }), /unique/);
});

test('tool-version or runner-configuration drift blocks every entry', () => {
  const drifts = [
    withText(WORKFLOW_PATH, (s) => s.replace("'mythril==0.24.8'", "'mythril==0.24.9'")),
    withText(WORKFLOW_PATH, (s) => s.replace('solc-select install 0.8.28', 'solc-select install 0.8.29')),
    withText(RUNNER_PATH, (s) => s.replace('timeout="${1:-900}"', 'timeout="${1:-600}"')),
    withText(RUNNER_PATH, (s) => s.replace('-t 3', '-t 2')),
    withText(RUNNER_PATH, (s) => `${s}\n# comment-only edit still changes the reviewed runner\n`),
  ];
  for (const overrides of drifts) {
    const result = check({ reg: approve(registry()), overrides });
    assert.equal(result.ok, false);
    assert.ok(codes(result).includes('TOOLCHAIN_DRIFT'), JSON.stringify(codes(result)));
    assert.equal(result.counts.suppressed, 0);
  }
  assert.throws(() => check({ overrides: withText(WORKFLOW_PATH, (s) => s.replace("'mythril==0.24.8'", 'mythril')) }), /mythril==/);
});

test('an expired entry, a missing evidence test, needs-fix and an incomplete approval never suppress', () => {
  const expired = check({ reg: approve(registry()), now: new Date('2027-06-01T00:00:00Z') });
  assert.deepEqual(codes(expired), ['EXPIRED']);
  const missing = check({ reg: approve(registry()), overrides: withText(EXPIRY_TESTS, (s) => s.replace('function test_exp1_atDeadline_inclusiveOnBothEntryPoints(', 'function renamed(')) });
  assert.deepEqual(codes(missing), ['EVIDENCE_CHANGED', 'EVIDENCE_MISSING']);
  assert.deepEqual(missing.issues.filter((i) => i.status === 'blocked').map((i) => i.entryId), ['R1', 'R2', 'R3']);
  assert.deepEqual(missing.failures.filter((f) => f.code === 'EVIDENCE_MISSING').map((f) => f.message.split(':')[0]), ['R1']);
  const commented = check({ reg: approve(registry()), overrides: withText(EXPIRY_TESTS, (s) => s.replace('function test_exp1_atDeadline_inclusiveOnBothEntryPoints(', '// function test_exp1_atDeadline_inclusiveOnBothEntryPoints(\n function renamed(')) });
  assert.deepEqual(codes(commented), ['EVIDENCE_CHANGED', 'EVIDENCE_MISSING'], 'a commented-out name is not evidence');
  const fix = approve(registry());
  fix.entries[6].verdict = 'needs-fix';
  assert.deepEqual(codes(check({ reg: fix })), ['NEEDS_FIX']);
  for (const edit of [{ prUrl: null }, { prUrl: 'https://github.com/other/repo/pull/1' }, { approvedBy: ' ' }, { date: 'yesterday' }]) {
    const reg = approve(registry());
    Object.assign(reg.entries[0].ownerApproval, edit);
    assert.deepEqual(codes(check({ reg })), ['INVALID_APPROVAL'], JSON.stringify(edit));
  }
});

test('runner failures cannot be dispositioned', () => {
  const docs = recordedDocuments();
  const cases = {
    'abnormal exit code': runnerOutput(docs, { annotate: (t, d) => (t === 'PolicyAccount' ? 137 : d.issues.length ? 1 : null) }),
    'failure after a clean document': runnerOutput(docs, { annotate: (t, d) => (t === 'GhostPayRouter' || d.issues.length ? 1 : null) }),
    'issues without the runner annotation': runnerOutput(docs, { annotate: (t, d) => (t !== 'PolicyAccount' && d.issues.length ? 1 : null) }),
    'failed analysis document': runnerOutput(docs.map((d, i) => (i === 2 ? { ...d, success: false } : d))),
    'analysis error despite success': runnerOutput(docs.map((d, i) => (i === 0 ? { ...d, error: 'solc failed' } : d))),
  };
  for (const [label, report] of Object.entries(cases)) {
    const result = check({ reg: approve(registry()), report });
    assert.equal(result.ok, false, label);
    assert.ok(codes(result).some((c) => ['RUNNER_ERROR', 'ANALYSIS_FAILED'].includes(c)), `${label}: ${codes(result)}`);
  }
  const wrongTarget = runnerOutput(docs);
  const swapped = Buffer.from(wrongTarget.reportText.replace('mythril: PolicyAccount reported', 'mythril: GhostPayRouter reported'));
  assert.ok(codes(check({ reg: approve(registry()), report: { reportBytes: swapped, reportText: swapped.toString('utf8'), metadata: undefined } })).includes('RUNNER_ERROR'));
  const exit = runnerOutput(docs);
  assert.ok(codes(check({ reg: approve(registry()), report: { ...exit, metadata: { ...exit.metadata, runnerExitCode: 124 } } })).includes('RUNNER_ERROR'));
  // A target's issues cannot be attributed to another target's contract name.
  const moved = recordedDocuments();
  moved[0].issues = moved[1].issues;
  moved[1].issues = [];
  assert.ok(codes(check({ reg: approve(registry()), report: runnerOutput(moved) })).includes('ISSUE_MALFORMED'));
});

test('output carries no free-text issue fields and the markdown states the pending decision', () => {
  const result = check();
  const json = JSON.stringify(result);
  assert.doesNotMatch(json, /block\.timestamp environment variable|"description"|"tx_sequence"|revert Expired/);
  const allowed = ['at', 'contract', 'issueContract', 'swcId', 'severity', 'function', 'lineno', 'pc', 'filename', 'title', 'entryId', 'verdict', 'status', 'blockers'];
  for (const issue of result.issues) assert.deepEqual(Object.keys(issue).filter((k) => !allowed.includes(k)), []);
  const markdown = toMarkdown(result);
  assert.match(markdown, /\*\*FAIL\*\*: 12 reported issue\(s\) in 5\/5 analysis documents; 12 matched, 0 suppressed by approved entries, 12 awaiting owner approval/);
  assert.match(markdown, /never clears it/);
  assert.match(markdown, /not an audit/);
});

test('CLI: exit 1 for a pending registry, 0 for the committed (approved) registry, 2 for unusable input; writes both outputs', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ghostpay-mythril-disposition-'));
  try {
    const { reportBytes, metadata } = recorded(CI_ALL);
    writeFileSync(join(directory, 'report.log'), reportBytes);
    writeFileSync(join(directory, 'metadata.json'), JSON.stringify(metadata));
    writeFileSync(join(directory, 'pending.json'), JSON.stringify(registry()));
    const run = (...args) => spawnSync(process.execPath, [checker, '--report', join(directory, 'report.log'), '--metadata', join(directory, 'metadata.json'), '--now', NOW.toISOString(), ...args], { encoding: 'utf8', timeout: 30_000 });
    const pending = run('--registry', join(directory, 'pending.json'), '--json-out', join(directory, 'out.json'), '--markdown-out', join(directory, 'out.md'));
    assert.equal(pending.status, 1, pending.stderr);
    assert.equal(JSON.parse(readFileSync(join(directory, 'out.json'), 'utf8')).counts.awaitingOwner, 12);
    assert.equal(readFileSync(join(directory, 'out.md'), 'utf8'), pending.stdout);
    const approved = run();
    assert.equal(approved.status, 0, approved.stdout + approved.stderr);
    assert.match(approved.stdout, /\*\*PASS\*\*/);
    assert.equal(run('--registry', join(directory, 'missing.json')).status, 2);
    assert.equal(run('--bogus', 'x').status, 2);
    assert.equal(run('--now', 'not-a-date').status, 2);
    writeFileSync(join(directory, 'bad.json'), '{');
    assert.equal(run('--registry', join(directory, 'bad.json')).status, 2);
    assert.equal(spawnSync(process.execPath, [checker], { encoding: 'utf8' }).status, 2);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('markdown output neutralises report-controlled text (backslash, pipe, newline, links, images, HTML)', () => {
  const docs = recordedDocuments();
  const hostile = 'x\\|y\n## injected ![i](https://example.invalid/t.png) [l](https://example.invalid) <img src=x> `c`';
  docs[0].issues.push({ ...docs[1].issues[0], contract: 'GhostPayRouter', function: hostile, address: 4242, filename: 'src/GhostPayRouter.sol', lineno: 10 });
  const markdown = toMarkdown(check({ report: runnerOutput(docs) }));
  const lines = markdown.split('\n');
  assert.ok(!lines.some((l) => l.startsWith('## injected')), 'no injected heading line');
  // Markdown-active characters from the payload only appear backslash-escaped.
  assert.doesNotMatch(markdown, /(?<!\\)(!\[|\]\(|<img|`c)/);
  // Every table row keeps exactly the header's nine pipes: no unescaped pipe from the payload splits a cell.
  for (const row of lines.filter((l) => l.startsWith('| '))) assert.equal(row.replace(/\\\\|\\\|/g, '').split('|').length - 1, 9, row);
});

test('registry evidence digests are current and same-name evidence drift is caught', () => {
  const repo = createRepo(root);
  for (const e of registry().entries) assert.equal(e.evidenceSourcesSha256, sourcesDigest(evidenceSources(repo, e)), e.id);
  const POST = 'packages/contracts/test/MythrilFactoryPostFeeRead.t.sol';
  // The test keeps its name but loses an assertion: only R12 cites it.
  const weakened = check({ reg: approve(registry()), overrides: withText(POST, (s) => s.replace('assertEq(predicted.code.length, 0);', 'assertTrue(true);')) });
  assert.deepEqual(codes(weakened), ['EVIDENCE_CHANGED']);
  assert.deepEqual(weakened.issues.filter((i) => i.status === 'blocked').map((i) => i.entryId), ['R12']);
  // A changed fixture imported by the factory evidence blocks every entry that cites that file.
  const mock = check({ reg: approve(registry()), overrides: withText('packages/contracts/test/mocks/FalseReturnToken.sol', (s) => `${s}\n// changed\n`) });
  assert.deepEqual(codes(mock), ['EVIDENCE_CHANGED']);
  assert.ok(mock.issues.filter((i) => i.status === 'blocked').length >= 9);
  const std = check({ reg: approve(registry()), overrides: withText('packages/contracts/lib/forge-std/src/Test.sol', (s) => `${s}\n// changed\n`) });
  assert.equal(std.counts.suppressed, 0);
});

test('gate mode passes only with pinned metadata and passing forge evidence; report mode stays advisory', () => {
  const pass = check({ reg: approve(registry()), ...gateArgs() });
  assert.equal(pass.ok, true, JSON.stringify(pass.failures));
  assert.equal(pass.mode, 'gate');
  // A pending registry fails gate mode exactly like report mode.
  assert.deepEqual(codes(check(gateArgs())), ['AWAITING_OWNER']);
  // Report mode accepts absent metadata and forge results (notes); gate mode does not.
  const full = gateReport();
  const advisory = check({ reg: approve(registry()), report: { ...full, metadata: undefined } });
  assert.equal(advisory.ok, true);
  assert.deepEqual(advisory.notes.filter((n) => n.code.startsWith('NO_')).map((n) => n.code).sort(), ['NO_FORGE_RESULTS', 'NO_METADATA']);
  const gate = (extra, report = full) => codes(check({ reg: approve(registry()), ...gateArgs(extra), report }));
  assert.deepEqual(gate({}, { ...full, metadata: undefined }), ['METADATA_REQUIRED']);
  assert.deepEqual(gate({ forgeResults: undefined }), ['EVIDENCE_RESULTS_REQUIRED']);
  assert.deepEqual(gate({ expectedCommit: 'a'.repeat(40) }), ['COMMIT_MISMATCH']);
  for (const k of ['requestedCommit', 'checkoutCommit']) {
    assert.deepEqual(gate({}, { ...full, metadata: { ...full.metadata, [k]: null } }), ['COMMIT_MISMATCH'], k);
  }
  assert.equal(recorded(CI_ALL).metadata.analysisOutcome, 'failure', 'the recorded run predates the authority patch');
  const { analysisOutcome, ...noOutcome } = full.metadata;
  assert.equal(analysisOutcome, 'success');
  assert.deepEqual(gate({}, { ...full, metadata: noOutcome }), ['METADATA_INVALID']);
  // Only the patched step's "success" is valid: a crash, cancellation or skip never reaches the gate as a pass.
  for (const outcome of ['failure', 'cancelled', 'skipped', 'unknown', null, true]) {
    assert.deepEqual(gate({}, { ...full, metadata: { ...full.metadata, analysisOutcome: outcome } }), ['METADATA_INVALID'], String(outcome));
  }
  // Sizes must describe the report actually given, not merely agree with each other (in both modes).
  for (const size of [0, -1, full.reportBytes.length - 1, full.reportBytes.length + 1]) {
    const metadata = { ...full.metadata, fullReportBytes: size, retainedBytes: size };
    assert.deepEqual(gate({}, { ...full, metadata }), ['REPORT_TRUNCATED'], `gate ${size}`);
    assert.ok(codes(check({ reg: approve(registry()), report: { ...full, metadata } })).includes('REPORT_TRUNCATED'), `report ${size}`);
  }
  assert.throws(() => check({ ...gateArgs({ expectedCommit: undefined }) }), /expected-commit/);
  assert.throws(() => check({ mode: 'audit' }), /mode must be/);
});

test('gate mode requires every cited evidence test to have passed, fuzz evidence at 10,000 runs', () => {
  const gate = (forge) => check({ reg: approve(registry()), ...gateArgs({ forgeResults: forge }) });
  const local = gate(localForge());
  assert.equal(local.ok, true, 'recorded local forge run of the three evidence files');
  assert.equal(gate(forgeResults()).ok, true);
  const fail = gate(forgeResults((v) => { v['test/MythrilFactoryDispositions.t.sol:Fixture'].test_results['test_R6_feeFreeDeployMakesNoTokenCallAndReleasesGuard()'].status = 'Failure'; }));
  assert.deepEqual(codes(fail), ['EVIDENCE_FAILED']);
  assert.deepEqual(fail.issues.filter((i) => i.status === 'blocked').map((i) => i.entryId), ['R6']);
  const notRun = gate(forgeResults((v) => { delete v['test/MythrilFactoryPostFeeRead.t.sol:Fixture']; }));
  assert.deepEqual(codes(notRun), ['EVIDENCE_NOT_RUN']);
  const shallow = gate(forgeResults((v) => { v['test/MythrilFactoryDispositions.t.sol:Fixture'].test_results['testFuzz_R10_callTargetsAreFixedForAnyCallerInput()'].kind = { Fuzz: { runs: 256 } }; }));
  assert.deepEqual(codes(shallow), ['EVIDENCE_FAILED']);
  // A passing duplicate in another suite of the same file cannot hide a failure.
  const twice = gate(forgeResults((v) => {
    v['test/MythrilExpiryDispositions.t.sol:Other'] = { test_results: { 'test_exp1_atDeadline_inclusiveOnBothEntryPoints()': { status: 'Success', kind: { Unit: {} } } } };
    v['test/MythrilExpiryDispositions.t.sol:Fixture'].test_results['test_exp1_atDeadline_inclusiveOnBothEntryPoints()'].status = 'Failure';
  }));
  assert.deepEqual(codes(twice), ['EVIDENCE_FAILED']);
  // Two passing duplicates keep the weaker fuzz depth in either suite order: a shallow or unrecorded depth cannot
  // be hidden by a 10,000-run success, and failure still dominates in both orders.
  const R10 = 'testFuzz_R10_callTargetsAreFixedForAnyCallerInput()';
  const duplicate = (first, second) => gate(forgeResults((v) => {
    const fixture = v['test/MythrilFactoryDispositions.t.sol:Fixture'];
    const { [R10]: _, ...rest } = fixture.test_results;
    v['test/MythrilFactoryDispositions.t.sol:A'] = { test_results: { [R10]: first } };
    v['test/MythrilFactoryDispositions.t.sol:Fixture'] = { test_results: { ...rest, [R10]: second } };
  }));
  const fuzz = (runs, status = 'Success') => ({ status, kind: runs === undefined ? { Fuzz: {} } : { Fuzz: { runs } } });
  for (const weak of [fuzz(256), fuzz(undefined), fuzz(10000, 'Failure')]) {
    assert.deepEqual(codes(duplicate(weak, fuzz(10000))), ['EVIDENCE_FAILED'], `weak first ${JSON.stringify(weak)}`);
    assert.deepEqual(codes(duplicate(fuzz(10000), weak)), ['EVIDENCE_FAILED'], `weak second ${JSON.stringify(weak)}`);
  }
  assert.equal(duplicate(fuzz(20000), fuzz(10000)).ok, true);
  assert.equal(duplicate(fuzz(10000), fuzz(20000)).ok, true);
  for (const bad of [[], { 'not-a-suite': { test_results: {} } }, { 'test/X.t.sol:C': { test_results: { 'notATest()': { status: 'Success' } } } }]) {
    assert.throws(() => gate(bad), /forge result/);
  }
});
