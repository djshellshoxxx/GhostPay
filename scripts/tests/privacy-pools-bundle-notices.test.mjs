import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bundleNotices } from '../privacy-pools/bundle-notices.mjs';

test('the V1 bundle notices carry the licence texts of everything the pool SDK can pull into the build', () => {
  const text = bundleNotices();
  assert.match(text, /^DO NOT PUBLISH/m);
  assert.match(text, /GNU GENERAL PUBLIC LICENSE\s+Version 3/);
  assert.match(text, /Apache License\s+Version 2\.0, January 2004/);
  assert.match(text, /Permission is hereby granted, free of charge/);
  for (const name of ['@0xbow/privacy-pools-core-sdk@1.5.0 (Apache-2.0)', 'snarkjs@0.7.5 (GPL-3.0)', 'ffjavascript@', 'maci-crypto@']) {
    assert.ok(text.includes(name), name);
  }
});
