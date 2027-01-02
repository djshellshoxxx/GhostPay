import assert from 'node:assert/strict';
import test from 'node:test';
import { assertOfflineBundle } from '../../tools/offline-bundle-guard.mjs';

test('offline readers refuse direct and optional cookie access without quoting bundle data', () => {
  for (const access of [
    'document.cookie',
    'window.document["cookie"]',
    'document?.cookie',
    'window?.document?.["cookie"]',
    "document ?. [ 'cookie' ]",
    'globalThis.document?.[`cookie`]',
  ]) {
    assert.throws(
      () => assertOfflineBundle(`const privateData = ${access}`, 'reader'),
      (error) => error.message.includes('reader') && error.message.includes('document.cookie')
        && !error.message.includes('privateData'),
      `expected refusal for ${access}`,
    );
  }
});

test('offline readers still allow unrelated optional properties', () => {
  for (const access of ['document?.cookies', 'otherdocument?.cookie', 'document?.["cookieName"]', 'item?.cookie']) {
    assert.doesNotThrow(() => assertOfflineBundle(access, 'reader'), access);
  }
});
