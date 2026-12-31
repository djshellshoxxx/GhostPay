#!/usr/bin/env node
// Provenance (repo-internal, UNLICENSED, same owner), ported 2026-12-02 onto main 0934ea09 and extended:
//   - PR #212 head 4d922418fbcaa049ce9872da5b32c847a4b0977b: regular-file reads, input validation, pin reading
//     from the runner script and workflow, the pass/fail/notes result shape, the CLI's 0/1/2 exit codes.
//   - PR #225 head 94ca7d5ba9dc65c7324805e5bf9b7d1d2dccee57: runner error annotations only describe the ordinary
//     exit 1 that follows a nonempty issue report; anything else fails closed.
//   - PR #468 head cb63ec21cbac15b0a665b61ada37a9f0662ff79a: binding analysis documents to targets by the unchanged
//     runner's output order, rejecting incomplete report sets, copying no free-text issue fields into the output.
// Those PRs are not merged by this port.
//
// Checks one collected Mythril run (report.log, optionally metadata.json, as written by
// packages/contracts/scripts/collect-analysis-report.py) against the finding-specific disposition registry
// docs/audits/mythril-dispositions.json. It exits 0 only when every reported issue is matched by an entry that is
// owner-approved, unexpired, still describes the analysed source and toolchain, and cites evidence tests whose files and
// imports still hash to the reviewed digest (and, when forge results are given, passed on this checkout).
// An entry whose ownerApproval.status is not "approved" never suppresses its issue ("awaiting owner").
//
// It never changes the analyzer gate: scripts/run-mythril.sh keeps failing on every reported issue, and the
// contract-analysis workflow keeps that exit code. Dispositions are AI-assisted engineering analysis, not an audit.
//
// Limitations: Mythril JSON names no target and no tool version, so targets are bound by the runner's fixed output
// order and versions by the pins in the repository at check time. Mythril omits internal exceptions and timeouts
// from its JSON, so a clean document does not prove complete symbolic execution. JSON.parse keeps the last of
// duplicate keys.
//
// Usage: node scripts/contract-analysis/mythril-disposition-check.mjs --report <report.log>
//          [--metadata <metadata.json>] [--registry <file>] [--root <repository root>] [--now <ISO time>]
//          [--json-out <file>] [--markdown-out <file>] [--forge-results <forge test --json output>]
//          [--mode report|gate] [--expected-commit <sha>]
// Report mode (default) is advisory: missing metadata or forge results are notes. Gate mode is for a pass/fail
// authority: it requires metadata whose requested and checked-out commits equal --expected-commit, and forge results
// in which every cited evidence test passed (fuzz tests with at least 10,000 runs).
// Exit codes: 0 every issue is suppressed by an approved, current entry; 1 otherwise; 2 unusable input.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RUNNER_PATH = 'packages/contracts/scripts/run-mythril.sh';
export const COMPAT_PATH = 'packages/contracts/scripts/mythril-compat.py';
export const WORKFLOW_PATH = '.github/workflows/contract-analysis.yml';
export const REGISTRY_PATH = 'docs/audits/mythril-dispositions.json';
const CONTRACTS_DIR = 'packages/contracts';
// packages/contracts/remappings.txt; the Mythril runner passes the first one in its solc-json config.
const REMAPPINGS = [['@openzeppelin/contracts/', 'lib/openzeppelin-contracts/contracts/'], ['forge-std/', 'lib/forge-std/src/']];
const SHA40 = /^[0-9a-f]{40}$/;
const MIN_FUZZ_RUNS = 10_000;
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;
const VERDICTS = new Set(['intended', 'false-positive', 'accepted-residual', 'needs-fix']);
const SEVERITIES = new Set(['High', 'Medium', 'Low', 'Informational']);
const APPROVAL_STATUSES = new Set(['pending', 'approved']);
const PR_URL = /^https:\/\/github\.com\/djshellshoxxx\/GhostPay\/pull\/[1-9][0-9]*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d+)?Z)?$/;
const TEST_NAME = /^(test|testFuzz)_[A-Za-z0-9_]+$/;
const ANNOTATION = /^::error::mythril: ([A-Za-z_][A-Za-z0-9_]*) reported issues or failed \(rc=([0-9]+)\)$/;
const FINGERPRINT_FIELDS = ['contract', 'issueContract', 'swcId', 'severity', 'function', 'lineno', 'pc', 'filename'];

export class InputError extends Error {}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** Canonical JSON (sorted object keys) so a digest does not depend on key order. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function readRegularFile(path) {
  let info;
  try { info = lstatSync(path); } catch { throw new InputError(`${path} does not exist`); }
  if (!info.isFile()) throw new InputError(`${path} is not a regular file`);
  if (info.size > MAX_INPUT_BYTES) throw new InputError(`${path} exceeds ${MAX_INPUT_BYTES} bytes`);
  return readFileSync(path);
}

/**
 * Read-only view of the repository. `overrides` maps a repository-relative path to replacement bytes (or null for
 * "absent"); tests use it to model drift without copying the tree.
 */
export function createRepo(root, overrides = new Map()) {
  return {
    root,
    read(relative) {
      if (overrides.has(relative)) return overrides.get(relative);
      try { return readRegularFile(join(root, relative)); } catch { return null; }
    },
  };
}

function requireText(repo, relative) {
  const bytes = repo.read(relative);
  if (bytes === null) throw new InputError(`${relative} is missing`);
  return bytes.toString('utf8');
}

function exactlyOne(values, name) {
  if (values.length === 0 || new Set(values).size !== 1) {
    throw new InputError(`cannot read exactly one ${name} pin (found ${JSON.stringify(values)})`);
  }
  return values[0];
}

/** The toolchain and runner configuration the repository pins today. */
export function readToolchain(repo) {
  const runner = requireText(repo, RUNNER_PATH);
  const workflow = requireText(repo, WORKFLOW_PATH);
  const compat = repo.read(COMPAT_PATH);
  if (compat === null) throw new InputError(`${COMPAT_PATH} is missing`);
  const targetLists = [...runner.matchAll(/^for f in ([A-Za-z0-9_ ]+); do$/gm)].map((m) => m[1].trim());
  const targets = exactlyOne(targetLists, 'runner target list').split(/\s+/);
  return {
    mythril: exactlyOne([...workflow.matchAll(/'mythril==([0-9]+\.[0-9]+\.[0-9]+)'/g)].map((m) => m[1]), 'mythril=='),
    solc: exactlyOne([...runner.matchAll(/--solv\s+([0-9]+\.[0-9]+\.[0-9]+)\b/g)].map((m) => m[1]), '--solv'),
    workflowSolc: exactlyOne([...workflow.matchAll(/solc-select install ([0-9]+\.[0-9]+\.[0-9]+)\b/g)].map((m) => m[1]), 'solc-select install'),
    executionTimeout: Number(exactlyOne([...runner.matchAll(/^timeout="\$\{1:-([0-9]+)\}"$/gm)].map((m) => m[1]), 'execution timeout')),
    transactionCount: Number(exactlyOne([...runner.matchAll(/ -t ([0-9]+) /g)].map((m) => m[1]), '-t')),
    optimizerRuns: Number(exactlyOne([...runner.matchAll(/"optimizer":\s*\{\s*"enabled":\s*true,\s*"runs":\s*([0-9]+)\s*\}/g)].map((m) => m[1]), 'optimizer runs')),
    evmVersion: exactlyOne([...runner.matchAll(/"evmVersion":\s*"([a-z]+)"/g)].map((m) => m[1]), 'evmVersion'),
    targets,
    runnerSha256: sha256(Buffer.from(runner, 'utf8')),
    compatSha256: sha256(compat),
  };
}

export const toolchainId = (toolchain) => sha256(Buffer.from(canonicalJson(toolchain), 'utf8'));

/** Resolves a Solidity import the way the remappings do; null if it cannot be resolved. */
function resolveImport(fromRelative, spec) {
  let resolved = null;
  for (const [prefix, dir] of REMAPPINGS) if (spec.startsWith(prefix)) resolved = posix.join(dir, spec.slice(prefix.length));
  if (resolved === null && (spec.startsWith('./') || spec.startsWith('../'))) resolved = posix.join(posix.dirname(fromRelative), spec);
  return resolved === null || resolved.startsWith('../') || resolved.startsWith('/') ? null : resolved;
}

const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/**
 * sha256 of every file each target compiles from (the target and its transitive imports), paths relative to
 * packages/contracts. This extends the docs/audits/data/mythril-local-20261118/src.sha256 method (sha256 of the file
 * bytes) from the five target files to their import closure, so a changed interface or library also invalidates.
 */
export function analysedSources(repo, targets) {
  return sourceClosure(repo, targets.map((t) => `src/${t}.sol`), 'analysed source');
}

/**
 * sha256 of the evidence test files an entry cites and everything they import (test bases, mocks, forge-std, the
 * contracts and OpenZeppelin). A same-name test whose assertions, fixtures or helpers changed no longer matches.
 */
export function evidenceSources(repo, entry) {
  const roots = [...new Set(entry.evidenceTests.map((t) => t.file.slice(CONTRACTS_DIR.length + 1)))];
  return sourceClosure(repo, roots, 'evidence source');
}

function sourceClosure(repo, roots, label) {
  const files = {};
  const queue = [...roots];
  while (queue.length > 0) {
    const relative = queue.shift();
    if (relative in files) continue;
    const bytes = repo.read(`${CONTRACTS_DIR}/${relative}`);
    if (bytes === null) throw new InputError(`${label} ${CONTRACTS_DIR}/${relative} is missing`);
    files[relative] = sha256(bytes);
    for (const match of stripComments(bytes.toString('utf8')).matchAll(/\bimport\s+(?:[^'";]*?\s+from\s+)?["']([^"']+)["']\s*;/g)) {
      const next = resolveImport(relative, match[1]);
      if (next === null) throw new InputError(`cannot resolve import "${match[1]}" in ${relative}`);
      queue.push(next);
    }
  }
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
}

export const sourcesDigest = (files) => sha256(Buffer.from(canonicalJson(files), 'utf8'));

/** Mythril issue filenames are absolute or relative to packages/contracts; normalize to packages/contracts/... */
export function normalizeFilename(filename) {
  if (filename === null || filename === undefined) return null;
  if (typeof filename !== 'string' || filename.length > 400 || /[\x00-\x1f\x7f\\]/u.test(filename)) return undefined;
  const marker = `/${CONTRACTS_DIR}/`;
  const at = filename.lastIndexOf(marker);
  let relative = at >= 0 ? filename.slice(at + marker.length)
    : filename.startsWith(`${CONTRACTS_DIR}/`) ? filename.slice(CONTRACTS_DIR.length + 1) : filename;
  if (relative.startsWith('/')) return undefined;
  relative = posix.normalize(relative);
  if (relative.startsWith('../')) return undefined;
  return `${CONTRACTS_DIR}/${relative}`;
}

const fingerprintKey = (f) => JSON.stringify(FINGERPRINT_FIELDS.map((k) => f[k]));

function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

/** Validates the registry's shape; throws InputError for anything a reviewer could misread. */
export function loadRegistry(value) {
  if (!isObject(value)) throw new InputError('registry must be a JSON object');
  if (value.schemaVersion !== 1) throw new InputError('unsupported registry schemaVersion');
  if (value.analyzer !== 'mythril') throw new InputError('registry analyzer must be "mythril"');
  if (!isObject(value.toolchain)) throw new InputError('registry toolchain must be an object');
  if (!isObject(value.analysedSources) || !isObject(value.analysedSources.files)
    || typeof value.analysedSources.sha256 !== 'string' || !SHA256.test(value.analysedSources.sha256)) {
    throw new InputError('registry analysedSources must be {files, sha256}');
  }
  if (!Array.isArray(value.entries) || value.entries.length === 0) throw new InputError('entries must be a non-empty array');
  const ids = new Set();
  const byKey = new Map();
  for (const [index, e] of value.entries.entries()) {
    const where = `entries[${index}]`;
    if (!isObject(e)) throw new InputError(`${where} must be an object`);
    if (typeof e.id !== 'string' || !/^[A-Za-z0-9-]{1,32}$/.test(e.id) || ids.has(e.id)) throw new InputError(`${where}.id must be a unique short identifier`);
    ids.add(e.id);
    const f = e.fingerprint;
    if (!isObject(f)) throw new InputError(`${where}.fingerprint must be an object`);
    for (const k of ['contract', 'issueContract', 'swcId', 'function']) {
      if (typeof f[k] !== 'string' || f[k] === '') throw new InputError(`${where}.fingerprint.${k} must be a non-empty string`);
    }
    if (!SEVERITIES.has(f.severity)) throw new InputError(`${where}.fingerprint.severity is not a Mythril severity`);
    if (!Number.isSafeInteger(f.pc) || f.pc < 0) throw new InputError(`${where}.fingerprint.pc must be a non-negative integer`);
    if (f.lineno !== null && (!Number.isSafeInteger(f.lineno) || f.lineno < 1)) throw new InputError(`${where}.fingerprint.lineno must be a positive integer or null`);
    if (f.filename !== null && normalizeFilename(f.filename) !== f.filename) throw new InputError(`${where}.fingerprint.filename must be null or normalized`);
    for (const k of ['sourceSha256', 'analysedSourcesSha256', 'toolchainId']) {
      if (typeof f[k] !== 'string' || !SHA256.test(f[k])) throw new InputError(`${where}.fingerprint.${k} must be a sha256`);
    }
    if (typeof e.evidenceSourcesSha256 !== 'string' || !SHA256.test(e.evidenceSourcesSha256)) throw new InputError(`${where}.evidenceSourcesSha256 must be a sha256`);
    if (f.filename === null ? f.flaggedSourceSha256 !== null : typeof f.flaggedSourceSha256 !== 'string' || !SHA256.test(f.flaggedSourceSha256)) {
      throw new InputError(`${where}.fingerprint.flaggedSourceSha256 must be a sha256 (null only without a filename)`);
    }
    if (!VERDICTS.has(e.verdict)) throw new InputError(`${where}.verdict must be one of ${[...VERDICTS].join(', ')}`);
    for (const k of ['title', 'rationale', 'residualRisk', 'reviewerNotes']) {
      if (typeof e[k] !== 'string' || e[k].trim() === '') throw new InputError(`${where}.${k} must be a non-empty string`);
    }
    if (!Array.isArray(e.evidenceTests) || e.evidenceTests.length === 0) throw new InputError(`${where}.evidenceTests must be a non-empty array`);
    for (const t of e.evidenceTests) {
      if (!isObject(t) || typeof t.file !== 'string' || !t.file.startsWith(`${CONTRACTS_DIR}/test/`) || !t.file.endsWith('.t.sol')
        || posix.normalize(t.file) !== t.file || typeof t.name !== 'string' || !TEST_NAME.test(t.name)) {
        throw new InputError(`${where}.evidenceTests entries must be {file: ${CONTRACTS_DIR}/test/*.t.sol, name: test_*}`);
      }
    }
    if (typeof e.expiresAt !== 'string' || !ISO_DATE.test(e.expiresAt) || Number.isNaN(Date.parse(e.expiresAt))) {
      throw new InputError(`${where}.expiresAt must be an ISO date`);
    }
    const a = e.ownerApproval;
    if (!isObject(a) || !APPROVAL_STATUSES.has(a.status)) throw new InputError(`${where}.ownerApproval.status must be pending or approved`);
    for (const k of ['approvedBy', 'date', 'prUrl']) {
      if (!(k in a) || (a[k] !== null && typeof a[k] !== 'string')) throw new InputError(`${where}.ownerApproval.${k} must be a string or null`);
    }
    const key = fingerprintKey(f);
    if (byKey.has(key)) throw new InputError(`${where} duplicates the fingerprint of ${byKey.get(key).id}`);
    byKey.set(key, e);
  }
  return { registry: value, byKey };
}

/**
 * Splits runner output into analysis documents (bound to targets by order) and runner annotations. Mythril and
 * Python warnings on stderr are ignored; a line starting with `{` must be a complete JSON object.
 */
export function parseReport(text, targets, fail) {
  const documents = [];
  const annotations = [];
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line.startsWith('{')) {
      let value;
      try { value = JSON.parse(line); } catch { fail('REPORT_MALFORMED', `report line ${index + 1} is not complete JSON (truncated or corrupted)`); continue; }
      if (!isObject(value)) { fail('REPORT_MALFORMED', `report line ${index + 1} is not a JSON object`); continue; }
      documents.push({ line: index + 1, value, target: targets[documents.length] ?? null, annotated: false });
    } else if (line.startsWith('::error')) {
      annotations.push({ line: index + 1, text: line, preceding: documents.at(-1) ?? null });
    }
  }
  if (documents.length !== targets.length) {
    fail('REPORT_INCOMPLETE', `report holds ${documents.length} analysis documents; the runner analyses ${targets.length} targets (${targets.join(', ')})`);
  }
  for (const a of annotations) {
    const m = ANNOTATION.exec(a.text);
    const d = a.preceding;
    // Mythril 0.24.8 exits 1 for a successful report with issues. Any other code is a crash, kill or timeout, and
    // an annotation after a clean document means the runner rejected it: neither can be dispositioned.
    if (!m || m[2] !== '1' || !d || d.annotated || m[1] !== d.target || !Array.isArray(d.value.issues) || d.value.issues.length === 0) {
      fail('RUNNER_ERROR', `report line ${a.line}: runner failure is not the ordinary exit 1 after a nonempty report of the preceding target`);
    }
    if (d) d.annotated = true;
  }
  for (const d of documents) {
    if (d.value.success !== true || !('error' in d.value) || d.value.error !== null || !Array.isArray(d.value.issues)) {
      fail('ANALYSIS_FAILED', `report line ${d.line} (${d.target ?? 'extra document'}): analysis is not {success: true, error: null, issues: [...]}`);
    } else if (d.value.issues.length > 0 && !d.annotated) {
      fail('RUNNER_ERROR', `report line ${d.line} (${d.target ?? 'extra document'}): issues without the runner's exit-1 annotation`);
    }
  }
  return documents;
}

/**
 * Fails closed when the collected artifact is truncated, absent, or does not hash to the full report. In gate mode
 * every field is required and both recorded commits must equal the commit the caller expects.
 */
export function checkMetadata(metadata, reportBytes, issueCount, fail, { mode = 'report', expectedCommit } = {}) {
  if (!isObject(metadata) || metadata.schemaVersion !== 1 || metadata.analyzer !== 'mythril') {
    fail('METADATA_INVALID', 'metadata.json is not schemaVersion 1 for analyzer "mythril"');
    return;
  }
  if (metadata.reportPresent !== true) fail('REPORT_MISSING', 'metadata says the runner wrote no report');
  if (metadata.truncated !== false || metadata.retainedBytes !== metadata.fullReportBytes || metadata.retainedBytes !== reportBytes.length) {
    fail('REPORT_TRUNCATED', `artifact retains ${metadata.retainedBytes} of ${metadata.fullReportBytes} bytes; report.log has ${reportBytes.length}`);
  }
  if (metadata.fullReportSha256 !== sha256(reportBytes)) fail('REPORT_INTEGRITY', 'report.log does not hash to metadata fullReportSha256');
  if (metadata.runnerExitCode !== (issueCount > 0 ? 1 : 0)) {
    fail('RUNNER_ERROR', `runner exit code ${JSON.stringify(metadata.runnerExitCode)} does not match ${issueCount} reported issue(s)`);
  }
  if (metadata.requestedCommit && metadata.checkoutCommit && metadata.requestedCommit !== metadata.checkoutCommit) {
    fail('METADATA_INVALID', 'requested and checked-out commits differ');
  }
  if (mode === 'gate') {
    if (!Number.isSafeInteger(metadata.fullReportBytes) || !Number.isSafeInteger(metadata.retainedBytes)
      || typeof metadata.fullReportSha256 !== 'string' || !SHA256.test(metadata.fullReportSha256)) {
      fail('METADATA_INVALID', 'gate mode needs every metadata field (sizes, report sha256)');
    }
    // The analysis step exits 0 for a clean run and for an issue report (runner exit 1, judged here); a crash,
    // timeout, cancellation or skip gives any other outcome. release.yml requires the same "success".
    if (metadata.analysisOutcome !== 'success') {
      fail('METADATA_INVALID', `analysis step outcome ${JSON.stringify(metadata.analysisOutcome ?? null)} is not "success"`);
    }
    for (const k of ['requestedCommit', 'checkoutCommit']) {
      if (metadata[k] !== expectedCommit) fail('COMMIT_MISMATCH', `metadata ${k} ${JSON.stringify(metadata[k] ?? null)} is not the expected commit ${expectedCommit}`);
    }
  }
}

/**
 * Indexes `forge test --json` output as "<file relative to packages/contracts>::<test name>" -> {status, fuzzRuns}.
 * Throws InputError for a shape forge does not produce.
 */
export function parseForgeResults(value) {
  if (!isObject(value)) throw new InputError('Expected forge results as a JSON object keyed by test suite');
  const results = new Map();
  for (const [suite, body] of Object.entries(value)) {
    const file = /^(test\/[^:]+\.t\.sol):[A-Za-z_][A-Za-z0-9_]*$/.exec(suite)?.[1];
    if (!file || !isObject(body) || !isObject(body.test_results)) throw new InputError(`Malformed suite in forge results for ${JSON.stringify(suite)}`);
    for (const [signature, result] of Object.entries(body.test_results)) {
      const name = signature.slice(0, signature.indexOf('('));
      if (!TEST_NAME.test(name) || !isObject(result) || typeof result.status !== 'string') throw new InputError(`Malformed forge result for ${suite} ${signature}`);
      const runs = result.kind?.Fuzz?.runs;
      const key = `${CONTRACTS_DIR}/${file}::${name}`;
      // The same test name in two suites of one file is judged by its weakest result: any failure wins, and two
      // successes keep the lower fuzz depth (null, an unrecorded depth, wins), whatever the suite order.
      const previous = results.get(key);
      const entry = { status: result.status, fuzzRuns: Number.isSafeInteger(runs) ? runs : null };
      if (!previous || (previous.status === 'Success' && entry.status !== 'Success')) results.set(key, entry);
      else if (previous.status === 'Success') {
        const fuzzRuns = previous.fuzzRuns === null || entry.fuzzRuns === null ? null : Math.min(previous.fuzzRuns, entry.fuzzRuns);
        results.set(key, { status: 'Success', fuzzRuns });
      }
    }
  }
  return results;
}

const hasFunction = (source, name) => new RegExp(`\\bfunction\\s+${name}\\s*\\(`).test(stripComments(source));

/** Why an entry cannot currently suppress its issue (empty array: it can). */
function entryBlockers(entry, current, repo, now, forge) {
  const f = entry.fingerprint;
  const blockers = [];
  const add = (code, message) => blockers.push({ code, message: `${entry.id}: ${message}` });
  if (f.toolchainId !== current.toolchainId) add('TOOLCHAIN_DRIFT', 'recorded toolchain/runner configuration differs from the repository pins');
  if (f.analysedSourcesSha256 !== current.analysedSourcesSha256) add('STALE_SOURCE', 'analysed source closure changed since the disposition');
  if (f.sourceSha256 !== current.files[`src/${f.contract}.sol`]) add('STALE_SOURCE', `src/${f.contract}.sol sha256 changed`);
  if (f.filename !== null) {
    const bytes = repo.read(f.filename);
    if (bytes === null || sha256(bytes) !== f.flaggedSourceSha256) add('STALE_SOURCE', `${f.filename} sha256 changed`);
  }
  for (const t of entry.evidenceTests) {
    const bytes = repo.read(t.file);
    if (bytes === null || !hasFunction(bytes.toString('utf8'), t.name)) add('EVIDENCE_MISSING', `evidence test ${t.name} not found in ${t.file}`);
    if (forge === undefined) continue;
    const result = forge.get(`${t.file}::${t.name}`);
    if (!result) add('EVIDENCE_NOT_RUN', `evidence test ${t.name} has no forge result`);
    else if (result.status !== 'Success') add('EVIDENCE_FAILED', `evidence test ${t.name} status ${result.status}`);
    else if (t.name.startsWith('testFuzz_') && !(result.fuzzRuns >= MIN_FUZZ_RUNS)) {
      add('EVIDENCE_FAILED', `fuzz evidence ${t.name} ran ${result.fuzzRuns} runs, needs ${MIN_FUZZ_RUNS}`);
    }
  }
  let evidenceDigest = null;
  try { evidenceDigest = sourcesDigest(evidenceSources(repo, entry)); } catch { /* a missing file is reported as changed */ }
  if (evidenceDigest !== entry.evidenceSourcesSha256) add('EVIDENCE_CHANGED', 'evidence tests or the files they import changed since the disposition');
  if (Date.parse(entry.expiresAt) <= now.getTime()) add('EXPIRED', `disposition expired at ${entry.expiresAt}`);
  if (entry.verdict === 'needs-fix') add('NEEDS_FIX', 'verdict needs-fix never suppresses an issue');
  const a = entry.ownerApproval;
  if (a.status !== 'approved') add('AWAITING_OWNER', 'owner approval pending');
  else if (!a.approvedBy?.trim() || !ISO_DATE.test(a.date ?? '') || !PR_URL.test(a.prUrl ?? '')) {
    add('INVALID_APPROVAL', 'approved entries need approvedBy, an ISO date and the reviewed GhostPay PR URL');
  }
  return blockers;
}

/** Core check; pure apart from repository reads. */
export function evaluate({ registry: registryValue, reportText, reportBytes, metadata, repo, now = new Date(), mode = 'report', expectedCommit, forgeResults }) {
  if (mode !== 'report' && mode !== 'gate') throw new InputError('mode must be "report" or "gate"');
  if (mode === 'gate' && (typeof expectedCommit !== 'string' || !SHA40.test(expectedCommit))) {
    throw new InputError('gate mode needs --expected-commit <40-hex commit>');
  }
  const { registry, byKey } = loadRegistry(registryValue);
  const failures = [];
  const notes = [];
  const fail = (code, message) => failures.push({ code, message });
  const forge = forgeResults === undefined ? undefined : parseForgeResults(forgeResults);
  if (forge === undefined) {
    if (mode === 'gate') fail('EVIDENCE_RESULTS_REQUIRED', 'gate mode needs forge results for the evidence tests on this commit');
    else notes.push({ code: 'NO_FORGE_RESULTS', message: 'no forge results: evidence tests were checked by name and source digest only' });
  }

  const toolchain = readToolchain(repo);
  const files = analysedSources(repo, toolchain.targets);
  const current = { toolchainId: toolchainId(toolchain), analysedSourcesSha256: sourcesDigest(files), files };
  if (canonicalJson(registry.toolchain) !== canonicalJson(toolchain)) {
    for (const k of Object.keys({ ...registry.toolchain, ...toolchain })) {
      if (canonicalJson(registry.toolchain[k]) !== canonicalJson(toolchain[k])) {
        fail('TOOLCHAIN_DRIFT', `toolchain.${k}: registry ${JSON.stringify(registry.toolchain[k])}, repository ${JSON.stringify(toolchain[k])}`);
      }
    }
  }
  if (toolchain.workflowSolc !== toolchain.solc) fail('TOOLCHAIN_DRIFT', `workflow installs solc ${toolchain.workflowSolc}, runner requests ${toolchain.solc}`);
  if (registry.analysedSources.sha256 !== current.analysedSourcesSha256 || canonicalJson(registry.analysedSources.files) !== canonicalJson(files)) {
    const changed = Object.keys({ ...registry.analysedSources.files, ...files }).filter((k) => registry.analysedSources.files[k] !== files[k]);
    fail('STALE_SOURCE', `analysed sources differ from the registry: ${changed.join(', ') || 'digest'}`);
  }

  const documents = parseReport(reportText, toolchain.targets, fail);
  const issueCount = documents.reduce((n, d) => n + (Array.isArray(d.value.issues) ? d.value.issues.length : 0), 0);
  if (metadata !== undefined) checkMetadata(metadata, reportBytes, issueCount, fail, { mode, expectedCommit });
  else if (mode === 'gate') fail('METADATA_REQUIRED', 'gate mode needs the collected metadata.json');
  else notes.push({ code: 'NO_METADATA', message: 'no metadata.json: truncation and runner exit code were not cross-checked' });

  const issues = [];
  const seen = new Map();
  const matchedIds = new Set();
  for (const d of documents) {
    if (!Array.isArray(d.value.issues)) continue;
    for (const [n, issue] of d.value.issues.entries()) {
      const at = `report line ${d.line} issues[${n}]`;
      const filename = normalizeFilename(issue?.filename);
      const lineno = issue?.lineno ?? null;
      if (!isObject(issue) || typeof issue.contract !== 'string' || typeof issue.function !== 'string' || typeof issue['swc-id'] !== 'string'
        || !Number.isSafeInteger(issue.address) || !SEVERITIES.has(issue.severity) || filename === undefined
        || (lineno !== null && !Number.isSafeInteger(lineno)) || d.target === null) {
        fail('ISSUE_MALFORMED', `${at} lacks a target or a valid contract/function/swc-id/address/severity/filename/lineno`);
        continue;
      }
      if (issue.contract !== d.target && !/^0x[0-9a-f]{40}$/.test(issue.contract)) {
        fail('ISSUE_MALFORMED', `${at}: issue contract ${issue.contract} is neither the target ${d.target} nor a modelled address`);
        continue;
      }
      const fingerprint = {
        contract: d.target, issueContract: issue.contract, swcId: issue['swc-id'], severity: issue.severity,
        function: issue.function, lineno, pc: issue.address, filename,
      };
      const key = fingerprintKey(fingerprint);
      if (seen.has(key)) {
        fail('DUPLICATE_ISSUE', `${at} repeats the fingerprint of ${seen.get(key)}`);
        continue;
      }
      seen.set(key, at);
      const entry = byKey.get(key);
      // Free-text fields (description, code, tx_sequence) are never copied into the output.
      const row = { at, ...fingerprint, title: typeof issue.title === 'string' ? issue.title.slice(0, 80) : null };
      if (!entry) {
        fail('UNLISTED_ISSUE', `${at}: ${d.target} ${issue.function} SWC-${issue['swc-id']} ${issue.severity} PC ${issue.address} line ${lineno} has no registry entry`);
        issues.push({ ...row, entryId: null, status: 'unlisted', blockers: [] });
        continue;
      }
      matchedIds.add(entry.id);
      const blockers = entryBlockers(entry, current, repo, now, forge);
      for (const b of blockers) fail(b.code, b.message);
      const status = blockers.length === 0 ? 'suppressed'
        : blockers.every((b) => b.code === 'AWAITING_OWNER') ? 'awaiting-owner' : 'blocked';
      issues.push({ ...row, entryId: entry.id, verdict: entry.verdict, status, blockers: blockers.map((b) => b.code) });
    }
  }
  const unused = registry.entries.filter((e) => !matchedIds.has(e.id)).map((e) => e.id);
  for (const id of unused) notes.push({ code: 'UNUSED_ENTRY', message: `${id} was not reported in this run (symbolic search under a timeout is not deterministic)` });

  const count = (status) => issues.filter((i) => i.status === status).length;
  const ok = failures.length === 0 && issues.every((i) => i.status === 'suppressed');
  return {
    format: 'ghostpay-mythril-disposition-check/1',
    mode,
    expectedCommit: expectedCommit ?? null,
    forgeResultsProvided: forge !== undefined,
    ok,
    verdict: ok ? 'pass' : 'fail',
    toolchain: { ...toolchain, toolchainId: current.toolchainId },
    analysedSourcesSha256: current.analysedSourcesSha256,
    counts: {
      documents: documents.length, targets: toolchain.targets.length, issues: issues.length,
      matched: issues.filter((i) => i.entryId !== null).length, suppressed: count('suppressed'),
      awaitingOwner: count('awaiting-owner'), blocked: count('blocked'), unlisted: count('unlisted'),
      entries: registry.entries.length, unusedEntries: unused.length,
    },
    issues,
    unusedEntries: unused,
    failures,
    notes,
    limitations: 'Dispositions are AI-assisted engineering analysis, not an audit. This check never changes the Mythril runner exit code; targets are bound by runner output order; Mythril JSON omits internal exceptions and timeouts.',
  };
}

// Report-derived text reaches $GITHUB_STEP_SUMMARY: collapse control characters (no new lines or table rows) and
// backslash-escape every Markdown-active character, backslash first in the class, so no link, image, HTML or cell
// break survives.
const cell = (value) => String(value ?? '—').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/[\\`*_{}[\]()<>#+!|~&]/g, (c) => `\\${c}`);

export function toMarkdown(result) {
  const c = result.counts;
  const lines = [
    '## Mythril disposition check',
    '',
    `**${result.ok ? 'PASS' : 'FAIL'}**: ${c.issues} reported issue(s) in ${c.documents}/${c.targets} analysis documents; `
      + `${c.matched} matched, ${c.suppressed} suppressed by approved entries, ${c.awaitingOwner} awaiting owner approval, `
      + `${c.blocked} blocked, ${c.unlisted} unlisted; ${c.unusedEntries}/${c.entries} registry entries unused.`,
    '',
    result.mode === 'gate'
      ? `Gate mode for commit ${result.expectedCommit}; evidence tests ${result.forgeResultsProvided ? 'checked against forge results' : 'NOT run'}. Dispositions are AI-assisted engineering analysis, not an audit.`
      : `Report mode: the Mythril runner step keeps its own exit code; this check is reported alongside it and never clears it. Evidence tests ${result.forgeResultsProvided ? 'checked against forge results' : 'checked by name and source digest only'}. Dispositions are AI-assisted engineering analysis, not an audit.`,
    '',
  ];
  if (result.issues.length > 0) {
    lines.push('| Entry | Contract | Function | SWC | Severity | PC | Line | Status |', '|---|---|---|---|---|---|---|---|');
    for (const i of result.issues) {
      const status = i.status === 'blocked' ? `blocked (${i.blockers.join(', ')})` : i.status;
      lines.push(`| ${cell(i.entryId)} | ${cell(i.contract)} | ${cell(i.function.split('(')[0])} | ${cell(i.swcId)} | ${cell(i.severity)} | ${i.pc} | ${cell(i.lineno)} | ${status} |`);
    }
    lines.push('');
  }
  const failureCodes = [...new Set(result.failures.map((f) => f.code))];
  if (failureCodes.length > 0) {
    lines.push('### Failures', '');
    for (const code of failureCodes) {
      const list = result.failures.filter((f) => f.code === code);
      lines.push(`- **${code}** (${list.length}): ${cell(list[0].message)}${list.length > 1 ? ` (+${list.length - 1} more)` : ''}`);
    }
    lines.push('');
  }
  if (result.unusedEntries.length > 0) lines.push(`Unused entries (not reported in this run): ${result.unusedEntries.join(', ')}.`, '');
  const limits = result.notes.filter((n) => n.code.startsWith('NO_'));
  if (limits.length > 0) lines.push(`Notes: ${limits.map((n) => cell(n.message)).join('; ')}.`, '');
  return `${lines.join('\n')}\n`;
}

function parseArgs(argv) {
  const options = { root: fileURLToPath(new URL('../..', import.meta.url)) };
  const flags = ['--report', '--metadata', '--registry', '--root', '--now', '--json-out', '--markdown-out', '--mode', '--expected-commit', '--forge-results'];
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!flags.includes(flag) || value === undefined) {
      throw new InputError(`usage: mythril-disposition-check.mjs --report <report.log> [${flags.slice(1).map((f) => `${f} <value>`).join('] [')}]`);
    }
    const name = flag.slice(2).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    if (name in options && name !== 'root') throw new InputError(`${flag} given twice`);
    options[name] = value;
  }
  if (!options.report) throw new InputError('--report is required');
  options.registry ??= join(options.root, REGISTRY_PATH);
  return options;
}

function readJson(path, label) {
  try { return JSON.parse(readRegularFile(path).toString('utf8')); } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(`${label} is not valid JSON`);
  }
}

export function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const options = parseArgs(argv);
    const now = options.now === undefined ? new Date() : new Date(options.now);
    if (Number.isNaN(now.getTime())) throw new InputError('--now must be an ISO time');
    const reportBytes = readRegularFile(options.report);
    const result = evaluate({
      registry: readJson(options.registry, 'registry'),
      reportText: reportBytes.toString('utf8'),
      reportBytes,
      metadata: options.metadata === undefined ? undefined : readJson(options.metadata, 'metadata'),
      repo: createRepo(options.root),
      now,
      mode: options.mode ?? 'report',
      expectedCommit: options.expectedCommit,
      forgeResults: options.forgeResults === undefined ? undefined : readJson(options.forgeResults, 'The forge results file'),
    });
    const markdown = toMarkdown(result);
    if (options.jsonOut) writeFileSync(options.jsonOut, `${JSON.stringify(result, null, 2)}\n`);
    if (options.markdownOut) writeFileSync(options.markdownOut, markdown);
    stdout.write(markdown);
    return result.ok ? 0 : 1;
  } catch (error) {
    stderr.write(`mythril-disposition-check: ${error instanceof InputError ? error.message : String(error?.stack ?? error)}\n`);
    return 2;
  }
}

// Both sides resolved: node keeps symlinks in argv[1], and compared as text this gate would run nothing and exit 0
// from a symlinked checkout. Kept inline so the code-owned gate depends on no other file for it.
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  process.exitCode = main(process.argv.slice(2));
}
