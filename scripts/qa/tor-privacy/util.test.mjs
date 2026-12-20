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
test('appViolation honours the origin port (HTTPS 443, localhost static port)', () => {
  assert.equal(appViolation({ isolationKey: 'djshellshoxxx.github.io:0', host: 'djshellshoxxx.github.io', port: 443 }, 'djshellshoxxx.github.io', 443), false);
  assert.equal(appViolation({ isolationKey: 'djshellshoxxx.github.io:0', host: 'djshellshoxxx.github.io', port: 80 }, 'djshellshoxxx.github.io', 443), true);
  assert.equal(appViolation({ isolationKey: 'djshellshoxxx.github.io:0', host: 'rpc.torqa-synthetic.example', port: 443 }, 'djshellshoxxx.github.io', 443), true);
});
test('Firefox (no isolation key): app hosts are app, Mozilla/Google background hosts are browser-internal, everything else fails closed', async () => {
  const { FIREFOX_INTERNAL_HOSTS } = await import('./lib/util.mjs');
  const opts = { unkeyed: true, appHosts: ['localhost', 'rpc.torqa-synthetic.example'], internalHostPattern: FIREFOX_INTERNAL_HOSTS };
  const rec = (host, port = 443) => ({ isolationKey: '', host, port });
  assert.equal(classifySocks(rec('localhost', 4000), ['localhost'], opts), 'app');
  assert.equal(classifySocks(rec('detectportal.firefox.com', 80), ['localhost'], opts), 'browser-internal');
  assert.equal(classifySocks(rec('safebrowsing.googleapis.com'), ['localhost'], opts), 'browser-internal');
  assert.equal(classifySocks(rec('evilmozilla.org.attacker.example'), ['localhost'], opts), 'other');
  assert.equal(classifySocks(rec('tracker.example'), ['localhost'], opts), 'other');
  assert.equal(appViolation(rec('tracker.example'), 'localhost', 4000, opts), true);
  assert.equal(appViolation(rec('localhost', 4000), 'localhost', 4000, opts), false);
  assert.equal(appViolation(rec('rpc.torqa-synthetic.example'), 'localhost', 4000, opts), true); // off-origin app traffic is a violation unless marked consented
  assert.equal(appViolation(rec('push.services.mozilla.com'), 'localhost', 4000, opts), false);
});
test('straceBaselineKey ignores CDN address rotation inside a /16 but not kind or port', async () => {
  const { straceBaselineKey: k } = await import('./lib/util.mjs');
  assert.equal(k({ kind: 'direct-connection', ip: '151.101.1.91', port: 443 }), k({ kind: 'direct-connection', ip: '151.101.193.91', port: 443 }));
  assert.notEqual(k({ kind: 'direct-connection', ip: '151.101.1.91', port: 443 }), k({ kind: 'direct-connection', ip: '151.101.1.91', port: 80 }));
  assert.notEqual(k({ kind: 'direct-connection', ip: '151.101.1.91', port: 443 }), k({ kind: 'direct-connection', ip: '203.0.113.7', port: 443 }));
  assert.notEqual(k({ kind: 'dns', ip: '203.0.113.53', port: 53 }), k({ kind: 'direct-connection', ip: '203.0.113.53', port: 53 }));
  assert.equal(k({ kind: 'direct-connection', ip: '2001:db8::1', port: 443 }), '' + 'direct-connection|443|2001:db8::1');
});
test('QA-EVID-05: unkeyed fonts.googleapis.com:443 during an app step is not browser-internal unless it is in the idle baseline', () => {
  const rec = { isolationKey: '', host: 'fonts.googleapis.com', port: 443 };
  const noBase = { unkeyed: true, appHosts: ['localhost'], baselineDestinations: new Set() };
  assert.equal(classifySocks(rec, ['localhost'], noBase), 'unattributed');
  assert.equal(appViolation(rec, 'localhost', 4000, noBase), true); // non-PASS
  const withBase = { ...noBase, baselineDestinations: new Set(['fonts.googleapis.com:443']) };
  assert.equal(classifySocks(rec, ['localhost'], withBase), 'browser-internal');
  assert.equal(appViolation(rec, 'localhost', 4000, withBase), false);
  // exact host:port only: another port, another host, or a keyed record is not covered by the baseline entry
  assert.equal(classifySocks({ ...rec, port: 80 }, ['localhost'], withBase), 'unattributed');
  assert.equal(classifySocks({ ...rec, host: 'www.googleapis.com' }, ['localhost'], withBase), 'unattributed');
  assert.equal(classifySocks({ ...rec, isolationKey: 'x.example:0' }, ['localhost'], withBase), 'unattributed');
  assert.equal(classifySocks(rec, ['localhost'], { unkeyed: true, appHosts: ['localhost'], baselineDestinations: ['fonts.googleapis.com:443'] }), 'browser-internal'); // array accepted
});
test('Tor Browser attribution is by isolation key only: --unknown--:0 is browser-internal, a page key is app', () => {
  assert.equal(classifySocks({ isolationKey: '--unknown--:0', host: 'fonts.googleapis.com', port: 443 }, ['a.onion']), 'browser-internal');
  assert.equal(classifySocks({ isolationKey: 'a.onion:0', host: 'fonts.googleapis.com', port: 443 }, ['a.onion']), 'app');
});
