import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { assessPublish, assertScheduledDemo, assertServedDemo } from './publish-guard.mjs';

const sha = 'a'.repeat(40);
const newer = 'b'.repeat(40);
const origin = 'https://pages.example.org';
const site = origin + '/GhostPay/';
const emptyDigest = createHash('sha256').update('{}').digest('hex');
const approvedAdr = '# ADR-0029\n\nStatus: **Accepted (2026-12-10, Repository Owner).**\nScheduled demos: **Accepted (2026-12-10, Repository Owner).**\n\n## Context\n';
const ci = { event: 'push', head_branch: 'main', head_sha: sha, status: 'completed', conclusion: 'success' };
const live = { app: 'ghostpay-web', commit: newer, pagesOrigin: origin, manifestsSha256: emptyDigest };
const input = { event: 'schedule', ref: 'refs/heads/main', sha, adr: approvedAdr, approvedOrigin: origin };
function services({ main = sha, runs = [ci], pages = { build_type: 'workflow', html_url: site }, current = live, ancestor = true } = {}) {
  return {
    latestMain: async () => main,
    latestCi: async () => runs,
    pagesSite: async () => pages,
    readLive: async () => current,
    isAncestor: async () => ancestor,
  };
}

test('PR, manual validation, non-main dispatch and unaccepted ADR cannot publish', async () => {
  const unreachable = new Proxy({}, { get() { assert.fail('a held run called a deployment service'); } });
  for (const state of [
    { event: 'pull_request' },
    { event: 'workflow_dispatch', deploy: 'false' },
    { event: 'workflow_dispatch', deploy: 'true', ref: 'refs/heads/work' },
    { adr: 'Status: **Proposed.**\n\nStatus: Accepted (2026-12-10, Owner)' },
    { event: 'workflow_dispatch', deploy: 'true', adr: 'Status: **Proposed.**' },
  ]) assert.equal((await assessPublish({ ...input, ...state }, unreachable)).publish, false);
  const manualOnlyAdr = approvedAdr.split('\n').filter((line) => !line.startsWith('Scheduled demos:')).join('\n');
  assert.equal((await assessPublish({ ...input, adr: manualOnlyAdr }, unreachable)).reason, 'schedule-hold');
});

test('only the current main SHA and latest exact push CI can publish', async () => {
  assert.equal((await assessPublish(input, services({ main: newer }))).reason, 'stale');
  for (const badRun of [
    { ...ci, head_sha: newer },
    { ...ci, head_branch: 'other' },
    { ...ci, event: 'pull_request' },
    { ...ci, status: 'in_progress' },
    { ...ci, conclusion: 'failure' },
  ]) assert.equal((await assessPublish(input, services({ runs: [badRun, ci] }))).reason, 'ci');
  assert.equal((await assessPublish(input, services({ runs: [] }))).reason, 'ci');
});

test('rechecks main after CI, Pages and live ancestry reads', async () => {
  let probes = 0;
  const movingMain = { ...services(), latestMain: async () => (++probes === 1 ? sha : newer) };
  assert.equal((await assessPublish(input, movingMain)).reason, 'stale');
  assert.equal(probes, 2);
});

test('uses GitHub Actions only and pins the approved origin', async () => {
  await assert.rejects(assessPublish({ ...input, approvedOrigin: '' }, services()), /hosting origin/);
  for (const pages of [
    { build_type: 'legacy', html_url: site },
    { build_type: 'workflow', html_url: 'https://wrong.example.org/GhostPay/' },
    { build_type: 'workflow', html_url: origin + '/GhostPay/?unexpected=1' },
  ]) await assert.rejects(assessPublish(input, services({ pages })), /Pages site/);
});

test('skips an already deployed SHA and does not replace an enabled deployment with a scheduled demo', async () => {
  assert.equal((await assessPublish(input, services({ current: { ...live, commit: sha } }))).reason, 'unchanged');
  assert.equal((await assessPublish(input, services({ current: { ...live, manifestsSha256: 'c'.repeat(64) } }))).reason, 'live-payments');
  assert.equal((await assessPublish(input, services({ current: null }))).reason, 'initial-manual');
  assert.equal((await assessPublish(input, services({ ancestor: false }))).reason, 'rollback');
  const manual = { ...input, event: 'workflow_dispatch', deploy: 'true' };
  assert.equal((await assessPublish(manual, services({ current: null }))).publish, true);
  await assert.rejects(assessPublish(input, services({ current: { ...live, app: 'other' } })), /build-info/);
  await assert.rejects(assessPublish(input, { ...services(), readLive: async () => { throw Error('offline'); } }), /offline/);
  assert.deepEqual(await assessPublish(input, services()), { publish: true, reason: 'eligible', siteUrl: site });
});

test('scheduled publishing requires exact independent lean evidence with no enabled chain', () => {
  const evidence = { format: 'ghostpay-pages-site/1', commit: sha, profile: 'lean', release: true, origin, paymentsEnabledChainIds: [], manifestsSha256: emptyDigest };
  assert.doesNotThrow(() => assertScheduledDemo(evidence, sha, origin));
  for (const delta of [
    { commit: newer }, { release: false }, { origin: 'https://wrong.example.org' },
    { profile: 'full' }, { paymentsEnabledChainIds: [84532] }, { paymentsEnabledChainIds: undefined },
    { manifestsSha256: 'c'.repeat(64) },
  ]) assert.throws(() => assertScheduledDemo({ ...evidence, ...delta }, sha, origin), /scheduled demo/);
});

test('public smoke confirms the scheduled commit and excludes a manifest mismatch', () => {
  const served = { ...live, commit: sha };
  assert.doesNotThrow(() => assertServedDemo(served, sha, origin));
  assert.throws(() => assertServedDemo(live, sha, origin), /expected SHA/);
  assert.throws(() => assertServedDemo({ ...served, manifestsSha256: 'c'.repeat(64) }, sha, origin), /no-payment manifest digest/);
});
