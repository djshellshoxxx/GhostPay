// Supplemental tests only. The exact scanner source uses an explicit crypto double.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [workspace, resultFile] = process.argv.slice(2);
if (!workspace || !resultFile) throw new Error('Usage: node case-suite.mjs WORKSPACE RESULT_JSON');
const { ScanSession, ScanProtocol, REPLAY_MEMO_LIMIT } = await import(pathToFileURL(resolve(workspace, 'scannerCore.ts')).href);
const { probe, fixtureAddress, fixtureEphemeral } = await import(pathToFileURL(resolve(workspace, 'node_modules/@ghostpay/core-crypto/index.mjs')).href);
const publicKey = `02${'33'.repeat(32)}`;
const newKey = () => new Uint8Array(32).fill(7);
const log = (id, extra = {}) => ({ id, schemeId: 1n, stealthAddress: fixtureAddress, ephemeralPublicKey: fixtureEphemeral, metadata: '0xab', ...extra });
const results = [];

function check(name, body) {
  probe.calls.length = 0;
  probe.scalars.length = 0;
  probe.zeroized.length = 0;
  const observed = {};
  try {
    body(observed);
    results.push({ name, status: 'passed', observed });
  } catch (error) {
    results.push({ name, status: 'failed', observed, error: { name: error.name, message: error.message } });
  }
}

check('unsupported schemes preserve matches, progress and replay while avoiding checks', (observed) => {
  const session = new ScanSession(newKey(), publicKey);
  try {
    const progress = [];
    const unsupported = Array.from({ length: 257 }, (_, i) => log(`unsupported-${i}`, { schemeId: [0n, 2n, 3n][i % 3] }));
    // Preserve the original donor fixture's supported-log position across progress boundaries.
    const matches = session.processBatch([...unsupported.slice(0, 128), log('supported'), ...unsupported.slice(128)], (value) => progress.push(value));
    const firstCalls = probe.calls.length;
    const firstScanned = session.scanned;
    const replay = session.processBatch([log('supported-replay')]);
    Object.assign(observed, { progress, firstScanned, firstCalls, finalScanned: session.scanned, finalCalls: probe.calls.length, matchIds: matches.map((x) => x.id), replayIds: replay.map((x) => x.id) });
    assert.deepEqual(observed.matchIds, ['supported']);
    assert.deepEqual(observed.replayIds, ['supported-replay']);
    assert.deepEqual(progress, [128, 256]);
    assert.equal(firstScanned, 258);
    assert.equal(session.scanned, 259);
    assert.equal(firstCalls, 1);
    assert.equal(probe.calls.length, 1);
  } finally { session.dispose(); }
});

check('cancellation at unsupported-log progress stops before the supported log', (observed) => {
  const session = new ScanSession(newKey(), publicKey);
  try {
    const progress = [];
    const unsupported = Array.from({ length: 128 }, (_, i) => log(`unsupported-${i}`, { schemeId: 2n }));
    const matches = session.processBatch([...unsupported, log('not-reached')], (value) => { progress.push(value); session.cancel(); });
    Object.assign(observed, { progress, scanned: session.scanned, calls: probe.calls.length, matches: matches.length, secretZeroed: probe.scalars[0].every((byte) => byte === 0) });
    assert.equal(matches.length, 0);
    assert.equal(session.scanned, 128);
    assert.deepEqual(progress, [128]);
    assert.equal(observed.secretZeroed, true);
    assert.equal(probe.calls.length, 0);
  } finally { session.dispose(); }
});

check('omitted runtime scheme remains compatible and is not memoized', (observed) => {
  const session = new ScanSession(newKey(), publicKey);
  try {
    const first = session.processBatch([log('missing-scheme', { schemeId: undefined })]);
    const second = session.processBatch([log('missing-scheme-replay', { schemeId: undefined })]);
    Object.assign(observed, { firstIds: first.map((x) => x.id), secondIds: second.map((x) => x.id), scanned: session.scanned, calls: probe.calls.length });
    assert.deepEqual(observed.firstIds, ['missing-scheme']);
    assert.deepEqual(observed.secondIds, ['missing-scheme-replay']);
    assert.equal(session.scanned, 2);
    assert.equal(probe.calls.length, 2);
  } finally { session.dispose(); }
});

check('strict and deep-scan memo entries remain isolated', (observed) => {
  const session = new ScanSession(newKey(), publicKey);
  try {
    const matches = session.processBatch([
      log('strict', { metadata: '0xcd' }), log('deep', { metadata: '0xcd', skipTag: true }),
      log('strict-replay', { metadata: '0xcd' }), log('deep-replay', { metadata: '0xcd', skipTag: true }),
    ]);
    Object.assign(observed, { ids: matches.map((x) => x.id), tags: matches.map((x) => x.tagMatches), scanned: session.scanned, calls: probe.calls.length });
    assert.deepEqual(observed.ids, ['deep', 'deep-replay']);
    assert.deepEqual(observed.tags, [false, false]);
    assert.equal(session.scanned, 4);
    assert.equal(probe.calls.length, 2);
  } finally { session.dispose(); }
});

check('memo limit retains the existing clear-on-full behavior', (observed) => {
  const session = new ScanSession(newKey(), publicKey);
  try {
    assert.equal(REPLAY_MEMO_LIMIT, 4096);
    const logs = Array.from({ length: REPLAY_MEMO_LIMIT + 1 }, (_, i) => log(`unique-${i}`, { ephemeralPublicKey: `0x02${i.toString(16).padStart(64, '0')}` }));
    const matches = session.processBatch(logs);
    const replay = session.processBatch([{ ...logs[0], id: 'first-after-clear' }]);
    Object.assign(observed, { matches: matches.length, replay: replay.length, scanned: session.scanned, calls: probe.calls.length });
    assert.equal(matches.length, 4097);
    assert.equal(replay.length, 1);
    assert.equal(session.scanned, 4098);
    assert.equal(probe.calls.length, 4098);
  } finally { session.dispose(); }
});

check('malformed metadata continues through the checker without memoization', (observed) => {
  const session = new ScanSession(newKey(), publicKey);
  try {
    const matches = session.processBatch([log('bad-1', { metadata: 'invalid' }), log('bad-2', { metadata: 'invalid' })]);
    Object.assign(observed, { matches: matches.length, scanned: session.scanned, calls: probe.calls.length });
    assert.equal(matches.length, 0);
    assert.equal(session.scanned, 2);
    assert.equal(probe.calls.length, 2);
  } finally { session.dispose(); }
});

check('constructor, cancellation and disposal invoke the expected wiping boundary', (observed) => {
  const badKey = newKey();
  assert.throws(() => new ScanSession(badKey, 'invalid-point'), /INVALID_POINT/);
  assert.ok(badKey.every((byte) => byte === 0));
  const input = newKey();
  const session = new ScanSession(input, publicKey);
  session.processBatch([log('before-cancel')]);
  const heldSecret = probe.calls[0].secret;
  assert.notEqual(heldSecret, input);
  assert.ok(input.every((byte) => byte === 0));
  assert.ok(heldSecret.some((byte) => byte !== 0));
  session.cancel();
  assert.deepEqual(session.processBatch([log('after-cancel')]), []);
  assert.ok(heldSecret.every((byte) => byte === 0));
  session.dispose();
  assert.throws(() => session.processBatch([]), /DISPOSED/);
  Object.assign(observed, { inputWiped: true, heldSecretWiped: true, calls: probe.calls.length, scanned: session.scanned });
  assert.equal(probe.calls.length, 1);
  assert.equal(session.scanned, 1);
});

check('protocol preserves error, ready, match, replacement and end transitions', (observed) => {
  const protocol = new ScanProtocol();
  const messages = [];
  const post = (message) => messages.push(message);
  protocol.handle({ type: 'batch', batchId: 1, logs: [] }, post);
  protocol.handle({ type: 'start', viewingKey: newKey(), spendingPublicKey: publicKey }, post);
  protocol.handle({ type: 'batch', batchId: 2, logs: [log('protocol-match')] }, post);
  const priorSecret = probe.scalars[0];
  protocol.handle({ type: 'start', viewingKey: newKey(), spendingPublicKey: 'invalid' }, post);
  assert.ok(priorSecret.every((byte) => byte === 0));
  protocol.handle({ type: 'batch', batchId: 3, logs: [] }, post);
  protocol.handle({ type: 'end' }, post);
  Object.assign(observed, { types: messages.map((x) => x.type), codes: messages.filter((x) => x.type === 'error').map((x) => x.code), matchedIds: messages[2].matches.map((x) => x.id), priorSecretWiped: true });
  assert.deepEqual(observed.types, ['error', 'ready', 'matches', 'error', 'error', 'ended']);
  assert.deepEqual(observed.codes, ['NOT_STARTED', 'BAD_KEYS', 'NOT_STARTED']);
  assert.deepEqual(observed.matchedIds, ['protocol-match']);
  assert.equal(messages[2].scanned, 1);
  assert.deepEqual(Object.keys(messages[2]).sort(), ['batchId', 'matches', 'scanned', 'type']);
});

const report = {
  format: 'ghostpay-scanner-control-flow/1',
  checked_at_utc: new Date().toISOString(),
  node: process.version,
  qualification: 'Synthetic crypto-double control flow only; no real cryptographic or repository-suite qualification.',
  passed: results.filter((entry) => entry.status === 'passed').length,
  failed: results.filter((entry) => entry.status === 'failed').length,
  skipped: 0,
  results,
};
writeFileSync(resultFile, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report));
process.exitCode = report.failed === 0 ? 0 : 1;
