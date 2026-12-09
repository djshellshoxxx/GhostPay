import test from 'node:test';
import assert from 'node:assert/strict';
import { syntheticOnion, classifySocks, appViolation, redact } from './lib/util.mjs';

test('syntheticOnion is a 62-char v3 name and deterministic', () => { const o = syntheticOnion(5); assert.match(o, /^[a-z2-7]{56}\.onion$/); assert.equal(o, syntheticOnion(5)); assert.notEqual(o, syntheticOnion(6)); });
test('classifySocks separates app, browser-internal and other isolation keys', () => {
  const o = syntheticOnion(1);
  assert.equal(classifySocks({ isolationKey: `${o}:0` }, [o]), 'app');
  assert.equal(classifySocks({ isolationKey: '--unknown--:0' }, [o]), 'browser-internal');
  assert.equal(classifySocks({ isolationKey: 'other.onion:0' }, [o]), 'other');
  assert.equal(appViolation({ isolationKey: `${o}:0`, host: 'x.example', port: 443 }, o), true);
  assert.equal(appViolation({ isolationKey: `${o}:0`, host: o, port: 80 }, o), false);
  assert.equal(appViolation({ isolationKey: '--unknown--:0', host: 'securedrop.org', port: 443 }, o), false);
  // another first party (e.g. an app-initiated navigation away) or a missing key fails closed
  assert.equal(appViolation({ isolationKey: 'elsewhere.example:0', host: 'elsewhere.example', port: 443 }, o), true);
  assert.equal(appViolation({ isolationKey: '', host: o, port: 80 }, o), true);
});
test('redact removes secrets everywhere', () => assert.equal(redact('a SECRET b SECRET', ['SECRET']), 'a [redacted] b [redacted]'));
