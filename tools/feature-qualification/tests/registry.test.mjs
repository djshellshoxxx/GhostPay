import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { FEATURES } from '../registry.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
test('every in-scope entry has actual source/suite pointers and explicit incomplete acceptance', () => {
  assert.equal(new Set(FEATURES.map((f) => f.id)).size, FEATURES.length);
  for (const feature of FEATURES.filter((f) => f.disposition === 'in-scope')) {
    assert.ok(feature.requirements.length > 0, feature.id);
    assert.ok(feature.acceptanceGates.length > 0, feature.id);
    for (const path of [...feature.sources, ...feature.existingSuites]) assert.ok(existsSync(resolve(root, path)), `${feature.id}:${path}`);
    for (const check of feature.checks) {
      assert.ok(check.file.startsWith('tools/feature-qualification/campaigns/'));
      const body = readFileSync(resolve(root, check.file), 'utf8');
      assert.ok(body.includes(`describe('${check.tag} `), `missing selected tag: ${feature.id}`);
      assert.doesNotMatch(body, /\b(?:it|test|describe)\.(?:skip|todo|fails|only)\s*\(/, 'do not hide feature failure');
    }
  }
});
test('stopped product IDs and missing protocol implementations cannot receive completion campaigns', () => {
  for (const module of ['F01', 'F02', 'F04', 'F08', 'F09', 'F11', 'F12', 'F13', 'F14', 'P07']) {
    assert.equal(FEATURES.find((f) => f.id === `excluded-${module.toLowerCase()}`)?.disposition, 'excluded');
  }
  for (const id of ['offline-signer', 'private-fee-outputs']) assert.deepEqual(FEATURES.find((f) => f.id === id)?.checks, []);
});
