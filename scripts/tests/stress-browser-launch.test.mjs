import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveReplayLaunch } from '../stress/replay-launch.mjs';

const pinnedFallback = '/opt/pw-browsers/chromium-1194/chrome-linux/chrome';
const symlinkFallback = '/opt/pw-browsers/chromium';
const noFallback = () => false;

test('explicit browser override is the recorded and launched executable, even when it is missing', () => {
  for (const browserName of ['chromium', 'firefox', 'webkit']) {
    const executablePath = `/chosen/${browserName}`;
    const selection = resolveReplayLaunch(browserName, {
      env: { [`GHOSTPAY_${browserName.toUpperCase()}`]: executablePath },
      exists: () => { throw new Error('An explicit override must not fall back.'); },
      managedExecutablePath: `/managed/${browserName}`,
      baseOptions: { executablePath: '/unrelated/chromium', args: ['--custom'] },
    });
    assert.equal(selection.source, 'configured');
    assert.equal(selection.executablePath, executablePath);
    assert.equal(selection.launchOptions.executablePath, executablePath);
    assert.deepEqual(selection.launchOptions.args, browserName === 'chromium'
      ? ['--custom', '--no-sandbox', '--disable-gpu'] : undefined);
  }
});

test('desktop Chromium fallbacks have the same precedence in diagnostics and launch options', () => {
  for (const available of [[pinnedFallback, symlinkFallback], [symlinkFallback]]) {
    const options = { env: {}, exists: (path) => available.includes(path), managedExecutablePath: '/managed/chromium' };
    const diagnostics = resolveReplayLaunch('chromium', options);
    const config = resolveReplayLaunch('chromium', {
      ...options, baseOptions: { executablePath: '/stale/base', args: ['--no-sandbox'] },
    });
    assert.equal(diagnostics.source, 'desktop-fallback');
    assert.equal(diagnostics.executablePath, available[0]);
    assert.equal(config.launchOptions.executablePath, diagnostics.executablePath);
    assert.deepEqual(config.launchOptions.args, ['--no-sandbox']);
    assert.deepEqual(diagnostics.launchOptions.args, ['--no-sandbox']);
  }
});

test('managed executable is explicit when no Chromium fallback exists', () => {
  const selection = resolveReplayLaunch('chromium', {
    env: { GHOSTPAY_CHROMIUM: '' }, exists: noFallback, managedExecutablePath: '/managed/full-chromium',
    baseOptions: { executablePath: '/stale/base' },
  });
  assert.deepEqual(selection, {
    executablePath: '/managed/full-chromium', source: 'managed',
    launchOptions: { executablePath: '/managed/full-chromium' },
  });
});

test('Firefox and WebKit never inherit Chromium overrides, fallbacks or arguments', () => {
  for (const browserName of ['firefox', 'webkit']) {
    const selection = resolveReplayLaunch(browserName, {
      env: { GHOSTPAY_CHROMIUM: '/configured/chromium' },
      exists: () => { throw new Error('Other engines must not inspect Chromium fallbacks.'); },
      managedExecutablePath: `/managed/${browserName}`,
      baseOptions: { executablePath: pinnedFallback, args: ['--no-sandbox', '--custom'] },
    });
    assert.deepEqual(selection, {
      executablePath: `/managed/${browserName}`, source: 'managed',
      launchOptions: { executablePath: `/managed/${browserName}` },
    });
  }
});

test('selection preserves caller options and refuses an unavailable or unknown browser', () => {
  const baseOptions = Object.freeze({ executablePath: '/old/chrome', args: Object.freeze(['--custom']) });
  resolveReplayLaunch('chromium', {
    env: { GHOSTPAY_CHROMIUM: '/new/chrome' }, exists: noFallback, baseOptions,
  });
  assert.deepEqual(baseOptions, { executablePath: '/old/chrome', args: ['--custom'] });
  assert.throws(() => resolveReplayLaunch('firefox', { env: {}, exists: noFallback }), /unavailable/);
  assert.throws(() => resolveReplayLaunch('unknown', { env: {}, exists: noFallback }), /Unsupported/);
});
