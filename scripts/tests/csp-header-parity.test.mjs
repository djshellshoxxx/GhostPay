// Header-parity guard for the app's Content-Security-Policy `connect-src`.
// Every place that ships the policy (meta tag, _headers, build-time constant, nginx and Caddy configs) must carry the
// SAME connect-src, and none may allow `wss:`: the app speaks no WebSocket (chain-adapters uses a fetch transport only,
// docs/privacy/network-egress-inventory.json lists websocket/eventsource as absent), so `wss:` only widened the
// exfiltration surface. Pages that run no script (help, privacy) use `connect-src 'none'` and are checked separately.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => readFileSync(root + rel, 'utf8');

/** Files that carry the application policy. */
const APP_POLICY_SOURCES = [
  'apps/web/public/_headers',
  'apps/web/index.html',
  'apps/web/scripts/csp.mjs',
  'deploy/nginx/security-headers.conf',
  'deploy/nginx/security-headers-embed.conf',
  'infra/web/Caddyfile.static',
  'infra/proxy/Caddyfile',
  'infra/proxy/ghostpay-headers.conf',
];

/** All `connect-src 'self' ...` directives of a file (build-time constant read from its BROAD declaration). */
function connectSrc(text, file = '') {
  if (file.endsWith('csp.mjs')) return [...text.matchAll(/BROAD = "(connect-src [^"]*)"/g)].map((m) => m[1].trim());
  return [...text.matchAll(/connect-src (?:'self'|'none')[^;"`]*/g)].map((m) => m[0].trim());
}

test('every application policy source carries one identical connect-src with no wss:', () => {
  const found = new Map();
  for (const file of APP_POLICY_SOURCES) {
    const values = connectSrc(read(file), file);
    assert.ok(values.length > 0, `${file} must carry a connect-src`);
    found.set(file, values);
  }
  const distinct = new Set([...found.values()].flat());
  assert.equal(distinct.size, 1, `connect-src must be identical everywhere: ${JSON.stringify([...found])}`);
  const [policy] = distinct;
  assert.equal(policy, "connect-src 'self' https:");
  for (const [file, values] of found) {
    for (const v of values) assert.doesNotMatch(v, /\bwss?:/, `${file} allows a WebSocket scheme: ${v}`);
  }
});

test('script-free pages stay connect-src none', () => {
  for (const file of ['apps/web/help.html', 'apps/web/privacy.html']) {
    assert.deepEqual([...new Set(connectSrc(read(file)))], ["connect-src 'none'"], file);
  }
});
