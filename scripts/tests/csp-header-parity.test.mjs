// node --test scripts/tests/csp-header-parity.test.mjs
// Parity guard for the app's Content-Security-Policy `connect-src`: the meta tag, `_headers`, the build-time constant and
// the nginx and Caddy configs must carry the SAME directive, and none may allow a WebSocket scheme. No transport in the
// app speaks WebSocket (RPC, relayer, Esplora and pool endpoints are all reached with fetch), so `wss:` only widened where
// injected script could send data. Pages that run no script (help, privacy) use `connect-src 'none'`.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { BROAD } from '../../apps/web/scripts/csp.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => readFileSync(root + rel, 'utf8');
const EXPECTED = "connect-src 'self' https:";

/** Files that carry the application policy. */
const APP_POLICY_SOURCES = [
  'apps/web/index.html',
  'apps/web/public/_headers',
  'deploy/nginx/security-headers.conf',
  'deploy/nginx/security-headers-embed.conf',
  'infra/proxy/Caddyfile',
  'infra/proxy/ghostpay-headers.conf',
  'infra/web/Caddyfile.static',
];

/** Every `connect-src` directive written with a source list; prose that only names the directive does not match. */
const directives = (text) => [...text.matchAll(/connect-src (?:'self'|'none')[^;"`]*/g)].map((m) => m[0].trim());

test('every application policy source carries the same connect-src, without a WebSocket scheme', () => {
  assert.equal(BROAD, EXPECTED, 'apps/web/scripts/csp.mjs BROAD');
  for (const file of APP_POLICY_SOURCES) {
    const found = directives(read(file));
    assert.ok(found.length > 0, `${file} must carry a connect-src`);
    for (const directive of found) assert.equal(directive, EXPECTED, file);
  }
});

test('no header file under deploy/, infra/ or apps/web/public/ is missing from the list above', () => {
  const unlisted = ['deploy', 'infra', 'apps/web/public'].flatMap((dir) =>
    readdirSync(root + dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.endsWith('.md'))
      .map((entry) => `${entry.parentPath.slice(root.length).replaceAll('\\', '/')}/${entry.name}`)
      .filter((file) => directives(read(file)).length > 0 && !APP_POLICY_SOURCES.includes(file)));
  assert.deepEqual(unlisted, []);
});

test('script-free pages stay connect-src none', () => {
  for (const file of ['apps/web/help.html', 'apps/web/privacy.html']) {
    assert.deepEqual([...new Set(directives(read(file)))], ["connect-src 'none'"], file);
  }
});
