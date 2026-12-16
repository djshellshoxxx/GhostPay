// Offline unit tests for sepolia/verify.mjs (no network: importing the module must not run the verification).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const V = await import('../sepolia/verify.mjs');
const PROVENANCE = JSON.parse(readFileSync(join(ROOT, 'evidence', 'provenance-sepolia.json'), 'utf8'));

test('W6S-02: artifactHashSummary reports passed=null (not true) when no artifact hash check ran', () => {
  assert.deepEqual(V.artifactHashSummary([{ circuitDir: '01x02' }, { circuitDir: '02x02' }]), { artifactHashChecksRun: 0, artifactHashChecksPassed: null });
  assert.deepEqual(V.artifactHashSummary([]), { artifactHashChecksRun: 0, artifactHashChecksPassed: null });
  const ok = { artifactHashCheck: { zkey: { match: true }, wasm: { match: true } } };
  assert.deepEqual(V.artifactHashSummary([ok, ok, { circuitDir: 'x' }]), { artifactHashChecksRun: 4, artifactHashChecksPassed: true });
  assert.deepEqual(V.artifactHashSummary([ok, { artifactHashCheck: { zkey: { match: false }, wasm: { match: true } } }]), { artifactHashChecksRun: 4, artifactHashChecksPassed: false });
  assert.deepEqual(V.artifactHashSummary([{ artifactHashCheck: { zkey: { error: 'curl: (6)' }, wasm: { match: true } } }]), { artifactHashChecksRun: 2, artifactHashChecksPassed: false }, 'a download error is a failed check, not a pass');
  assert.deepEqual(V.artifactHashSummary([{ artifactHashCheck: {} }]), { artifactHashChecksRun: 0, artifactHashChecksPassed: null });
});

test('W6S-01: implementation provenance comes from evidence/provenance-sepolia.json (4beb117, solc 0.8.17), fail closed on any difference', () => {
  assert.equal(PROVENANCE.matchingCommit.slice(0, 7), '4beb117');
  const live = { address: PROVENANCE.implementation, runtimeSha256: PROVENANCE.chainRuntime.sha256, solcFromCbor: PROVENANCE.chainRuntime.solcFromCbor };
  const ok = V.implementationProvenance(live, PROVENANCE);
  assert.equal(ok.verdict, 'MATCH MODULO LINKS+METADATA');
  assert.equal(ok.matchingCommit, PROVENANCE.matchingCommit);
  assert.equal(ok.compiler, 'solc 0.8.17, optimizer 200 runs');
  assert.equal(ok.source, 'evidence/provenance-sepolia.json');
  assert.equal(ok.sameRuntime, true);
  assert.equal(ok.provenancePinnedBlock, PROVENANCE.pinnedBlock);
  assert.equal(V.implementationProvenance({ ...live, address: live.address.toUpperCase().replace('0X', '0x') }, PROVENANCE).verdict, 'MATCH MODULO LINKS+METADATA', 'address compare is case-insensitive');
  for (const bad of [{ ...live, runtimeSha256: 'ff'.repeat(32) }, { ...live, address: '0x0000000000000000000000000000000000000001' }, { ...live, solcFromCbor: '0.8.28' }]) {
    const r = V.implementationProvenance(bad, PROVENANCE);
    assert.equal(r.verdict, 'PROVENANCE_MISMATCH', JSON.stringify(bad));
    assert.equal(r.matchingCommit, null);
  }
  assert.equal(V.implementationProvenance(live, { ...PROVENANCE, verdict: 'NO MATCH', matchingCommit: null }).verdict, 'PROVENANCE_MISMATCH');
  assert.equal(V.implementationProvenance(live, null).verdict, 'PROVENANCE_MISSING');
});

test('W6S-05: verify.mjs header lists every egress (Sepolia RPC read-only, IPFS gateway via curl, opt-in POI probe) and no session path', () => {
  const src = readFileSync(join(ROOT, 'sepolia', 'verify.mjs'), 'utf8');
  const header = src.split('\n').filter((l) => l.startsWith('//')).slice(0, 30).join('\n');
  assert.match(header, /ethereum-sepolia-rpc\.publicnode\.com/);
  assert.match(header, /ipfs-lb\.com/);
  assert.match(header, /curl/);
  assert.match(header, /--poi-probe/);
  assert.match(header, /ppoi-agg\.horsewithsixlegs\.xyz/);
  assert.match(header, /never signs or sends a transaction/);
  assert.equal(V.POI_PROBE_DEFAULT, false, 'the POI aggregator probe is opt-in');
});

test('W6S-05: verify.mjs resolves its inputs from the harness, not from a session directory', () => {
  const p = V.defaultPaths({});
  assert.equal(p.sharedModelsArtifacts, join(ROOT, 'node_modules', '@railgun-community', 'shared-models', 'dist', 'json', 'artifacts.json'));
  assert.equal(p.walletArtifactHashes, join(ROOT, 'node_modules', '@railgun-community', 'wallet', 'dist', 'services', 'artifacts', 'json', 'artifact-v2-hashes.json'));
  assert.equal(p.artifactsDir, join(ROOT, '.cache', 'sepolia-artifacts'));
  assert.equal(p.cast, 'cast');
  assert.equal(V.defaultPaths({ CAST: '/opt/x/cast', SEPOLIA_ARTIFACTS_DIR: '/var/a' }).cast, '/opt/x/cast');
  assert.equal(V.defaultPaths({ SEPOLIA_ARTIFACTS_DIR: '/var/a' }).artifactsDir, '/var/a');
});
