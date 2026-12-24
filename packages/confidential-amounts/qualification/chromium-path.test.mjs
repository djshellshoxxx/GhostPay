import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromiumLaunchOptions } from './chromium-path.mjs';

const has = (...paths) => (p) => paths.includes(p);

test('P13_CHROMIUM wins over GHOSTPAY_CHROMIUM when both exist', () => {
  const o = chromiumLaunchOptions({ P13_CHROMIUM: '/a', GHOSTPAY_CHROMIUM: '/b' }, has('/a', '/b'));
  assert.deepEqual(o, { executablePath: '/a' });
});

test('GHOSTPAY_CHROMIUM is honored, as in browser/run.mjs', () => {
  assert.deepEqual(chromiumLaunchOptions({ GHOSTPAY_CHROMIUM: '/b' }, has('/b')), { executablePath: '/b' });
});

test('a missing override is skipped and the next existing candidate is used', () => {
  assert.deepEqual(
    chromiumLaunchOptions({ P13_CHROMIUM: '/gone', GHOSTPAY_CHROMIUM: '/b' }, has('/b')),
    { executablePath: '/b' },
  );
  assert.deepEqual(
    chromiumLaunchOptions({ GHOSTPAY_CHROMIUM: '/gone' }, has('/opt/pw-browsers/chromium')),
    { executablePath: '/opt/pw-browsers/chromium' },
  );
});

test('empty or unset overrides fall back to the Playwright default', () => {
  assert.deepEqual(chromiumLaunchOptions({}, has()), {});
  assert.deepEqual(chromiumLaunchOptions({ P13_CHROMIUM: '', GHOSTPAY_CHROMIUM: '' }, has('')), {});
});

test('resolveBrowserLaunch rejects directory paths and refuses Chromium binary under P13_TOR_BROWSER', async (t) => {
  const { resolveBrowserLaunch } = await import('./browser-path.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'p13-bpath-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const torDir = resolveBrowserLaunch('tor-browser', { P13_TOR_BROWSER: dir });
  assert.equal(torDir.available, false);

  const torFakeChrome = resolveBrowserLaunch(
    'tor-browser',
    { P13_TOR_BROWSER: '/usr/bin/google-chrome' },
    { exists: () => true, isExecutableFile: () => true },
  );
  assert.equal(torFakeChrome.available, false);
});
