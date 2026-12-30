import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { bundleNotices } from '../privacy-pools/bundle-notices.mjs';

test('the V1 bundle notices carry the licence texts of everything the pool SDK can pull into the build', () => {
  const text = bundleNotices();
  assert.match(text, /^DO NOT PUBLISH/m);
  assert.match(text, /GNU GENERAL PUBLIC LICENSE\s+Version 3/);
  assert.match(text, /Apache License\s+Version 2\.0, January 2004/);
  assert.match(text, /== MIT License ==\n[\s\S]*Permission is hereby granted, free of charge/);
  for (const name of ['@0xbow/privacy-pools-core-sdk@1.5.0 (Apache-2.0)', 'snarkjs@0.7.5 (GPL-3.0)', 'ffjavascript@', 'maci-crypto@']) {
    assert.ok(text.includes(name), name);
  }
});

test('every "standard text" pointer in the notices has that text', () => {
  const text = bundleNotices();
  const pointed = [...text.matchAll(/See the standard text for (\S+) below/g)].map((m) => m[1]);
  assert.ok(pointed.length > 0);
  for (const licence of pointed) assert.ok(['Apache-2.0', 'GPL-3.0', 'MIT'].includes(licence), licence);
});

test('a package with no licence file and no standard text stops the build', () => {
  const root = mkdtempSync(join(tmpdir(), 'ppv1-notices-'));
  try {
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({
      packages: { 'node_modules/@0xbow/privacy-pools-core-sdk': { version: '1.5.0', license: 'SSPL-1.0' } },
    }));
    assert.throws(() => bundleNotices(root), /no licence text for .*SSPL-1\.0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
