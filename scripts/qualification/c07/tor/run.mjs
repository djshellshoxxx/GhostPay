// Replay the C07 Tor Browser lifecycle on a local synthetic onion origin.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  createReadStream,
  openSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const candidate = 'eae5cbe2b692a185013ee1c63be5e0ae4cdc959c';
const harnessCommit = '3cdf8c4f247dc8f03b130c0775e71eb2e3e2a4a0';
const expectedDist = 'b8095a1fed09be25e3412f61c5e2e7aaf8158c78646b2dbcacaae1acc3d9eb6c';
const journalKey = 'ghostpay.wallet-attempts.v1';
const archives = {
  'tor-browser-linux-x86_64-16.0.4.tar.xz':
    '8c2a2a21b697264e5e6fdd9d0646429db14672d2c0d0b4dae3b5c93dca121855',
  'geckodriver-linux-x86_64-16.0.4.tar.xz':
    'edb9451774895a2ec21935da3ba8cafbebbbc3cd2d671b03a328f48b24739d7c',
};

const [source, archivesDir, resultFile] = process.argv.slice(2);
if (!source || !archivesDir || !resultFile) {
  console.error('Usage: node run.mjs SOURCE_CHECKOUT TOR_ARCHIVES RESULT_JSON');
  process.exit(2);
}
const dist = resolve(source, 'apps/web/dist');
const git = (...args) => execFileSync('git', ['-C', source, ...args], { stdio: 'pipe' });
const digest = (bytes) => createHash('sha256').update(bytes).digest();
let stage = 'prepare-fixture';
const report = { candidate, harnessCommit, launches: [], checks: {}, observations: {} };

async function verifyAndExtract(temp) {
  assert.equal(git('rev-parse', 'HEAD').toString().trim(), candidate, 'Wrong source commit');
  git('diff', '--quiet', 'HEAD', '--', 'apps/web/src', 'packages');
  const manifest = createHash('sha256');
  const files = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dist.length + 1))
    .sort();
  for (const file of files) {
    manifest.update(file + '\0');
    manifest.update(digest(readFileSync(join(dist, file))));
  }
  report.distSha256 = manifest.digest('hex');
  assert.equal(report.distSha256, expectedDist, 'Wrong web artifact');
  for (const [file, expected] of Object.entries(archives)) {
    const archive = join(archivesDir, file);
    const sum = createHash('sha256');
    for await (const chunk of createReadStream(archive)) sum.update(chunk);
    assert.equal(sum.digest('hex'), expected, 'Wrong Tor distribution');
    execFileSync('tar', ['-xf', resolve(archive), '-C', temp], {
      env: { ...process.env, XZ_DEFAULTS: '-T1' },
      stdio: 'pipe',
    });
  }
}

async function loadHelper(temp, name) {
  const path = 'scripts/qa/tor-privacy/lib/' + name + '.mjs';
  const local = join(temp, name + '.mjs');
  // Read the immutable Git blob, even if the worktree uses another ref.
  const owner = process.env.C07_HARNESS_REPO || source;
  writeFileSync(
    local,
    execFileSync('git', ['-C', owner, 'show', harnessCommit + ':' + path], { stdio: 'pipe' }),
  );
  return import(pathToFileURL(local));
}

async function freePort() {
  const socket = createServer();
  await new Promise((done, fail) => socket.once('error', fail).listen(0, '127.0.0.1', done));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  return port;
}

async function until(test, label, ms = 12000) {
  const deadline = Date.now() + ms;
  do {
    const value = await test();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + label);
}

function start(command, args, env) {
  const proc = spawn(command, args, { env, detached: true, stdio: 'ignore' });
  const exited = new Promise((done) => {
    proc.once('error', () => done(false));
    proc.once('exit', (code) => done(code === 0));
  });
  return { proc, exited };
}

async function terminate(child) {
  if (!child?.proc.pid) return;
  if (child.proc.exitCode !== null || child.proc.signalCode !== null) return;
  const signal = (sig) => {
    try {
      process.kill(-child.proc.pid, sig);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  signal('SIGTERM');
  const timer = AbortSignal.timeout(3000);
  while (!timer.aborted && child.proc.exitCode === null && child.proc.signalCode === null) await delay(60);
  if (child.proc.exitCode === null && child.proc.signalCode === null) signal('SIGKILL');
  await child.exited;
}

async function withBrowser({ temp, profile, socks, createWebDriver }, action) {
  const driverPort = await freePort();
  let marionettePort = await freePort();
  while (marionettePort === driverPort) marionettePort = await freePort();
  writeFileSync(
    join(profile, 'user.js'),
    'user_pref("remote.prefs.recommended",false);\n' +
      'user_pref("marionette.port",' +
      marionettePort +
      ');\n',
  );
  const env = {
    ...process.env,
    MOZ_HEADLESS: '1',
    TOR_SKIP_LAUNCH: '1',
    TOR_PROVIDER: 'none',
    TOR_SOCKS_HOST: '127.0.0.1',
    TOR_SOCKS_PORT: String(socks),
    XDG_CACHE_HOME: join(temp, 'cache'),
    XDG_CONFIG_HOME: join(temp, 'config'),
    XDG_DATA_HOME: join(temp, 'data'),
  };
  const browser = start(
    join(temp, 'tor-browser/Browser/firefox'),
    [
      '--headless',
      '--no-remote',
      '--profile',
      profile,
      '--marionette',
      '-remote-allow-system-access',
      'about:blank',
    ],
    env,
  );
  const driver = start(
    join(temp, 'geckodriver'),
    [
      '--connect-existing',
      '--host',
      '127.0.0.1',
      '--marionette-port',
      String(marionettePort),
      '--port',
      String(driverPort),
      '--allow-system-access',
    ],
    env,
  );
  const wd = createWebDriver('http://127.0.0.1:' + driverPort, { defaultTimeoutMs: 18000 });
  try {
    stage = 'webdriver-start';
    await until(() => wd.status().catch(() => false), 'geckodriver readiness');
    // Connecting geckodriver to an existing browser preserves Tor's profile defaults.
    // Its HTTP endpoint can be ready before the browser accepts Marionette connections.
    stage = 'browser-session';
    const session = await until(
      async () => {
        if (browser.proc.exitCode !== null || browser.proc.signalCode !== null)
          throw new Error('Browser exited');
        try {
          return await wd.newSession({ alwaysMatch: { acceptInsecureCerts: false } });
        } catch (error) {
          if (error.code === 'session not created' || error.code === 'unknown error') return false;
          throw error;
        }
      },
      'Marionette session',
      24000,
    );
    stage = 'browser-policy';
    assert.equal(session.capabilities.acceptInsecureCerts, false);
    await wd.setContext('chrome');
    const prefs = await wd.execute(
      `
      const p = Services.prefs;
      return {
        standard: p.getIntPref('browser.security_level.security_slider', 4) === 4 &&
          !p.getBoolPref('browser.security_level.security_custom', false),
        resistFingerprinting: p.getBoolPref('privacy.resistFingerprinting'),
        privateBrowsing: p.getBoolPref('browser.privatebrowsing.autostart'),
        automationPrefsOff: !p.getBoolPref('remote.prefs.recommended'),
        localProxy: p.getIntPref('network.proxy.type') === 1 &&
          ['127.0.0.1', 'localhost'].includes(p.getStringPref('network.proxy.socks')) &&
          p.getIntPref('network.proxy.socks_port') === arguments[0]
      }`,
      [socks],
    );
    const result = { prefs, engine: session.capabilities.browserVersion, cleanExit: false };
    report.launches.push(result);
    assert.ok(Object.values(prefs).every(Boolean), 'Unexpected browser policy');
    await wd.setContext('content');
    stage = 'browser-test';
    await action(wd);
    stage = 'browser-exit';
    await wd.setContext('chrome');
    await wd.execute('Services.startup.quit(Ci.nsIAppStartup.eAttemptQuit); return true;').catch(() => {});
    await until(
      () => browser.proc.exitCode !== null || browser.proc.signalCode !== null,
      'clean browser exit',
      8000,
    );
    result.cleanExit = await browser.exited;
    assert.ok(result.cleanExit, 'Tor Browser did not exit cleanly');
  } finally {
    await terminate(browser);
    await terminate(driver);
  }
}

async function openApp(wd, origin) {
  await wd.url(origin + '/', 20000);
  await until(
    () =>
      wd.execute("return location.origin === arguments[0] && !!document.querySelector('main nav, nav')", [
        origin,
      ]),
    'app navigation',
  );
}
async function openPay(wd) {
  await until(
    () =>
      wd.execute(`
    const button = [...document.querySelectorAll('nav button')].find(b => b.textContent.trim() === 'Pay');
    if (button) button.click();
    return !!button;`),
    'Pay navigation',
  );
  await until(() => wd.execute("return !!document.getElementById('pay-h')"), 'Pay view');
}
function stores(wd) {
  return wd.execute(
    `
    const count = store => {
      const raw = store.getItem(arguments[0]);
      return raw === null ? null : JSON.parse(raw).length;
    };
    return { mirror: count(localStorage), legacy: count(sessionStorage) };`,
    [journalKey],
  );
}
function snapshot(wd) {
  return wd.executeAsync(
    `
    const done = arguments[arguments.length-1];
    const request = indexedDB.open('ghostpay-wallet-attempt-journal');
    let missing = false;
    request.onupgradeneeded = () => { missing = true; request.transaction.abort(); };
    request.onerror = () => done(missing ? {exists:false} : {error:true});
    request.onsuccess = () => {
      const db = request.result;
      const read = db.transaction('journal').objectStore('journal').get('snapshot');
      read.onsuccess = () => { db.close(); done({exists:true, outcomes:JSON.parse(read.result || '[]').map(a => a.status)}); };
      read.onerror = () => { db.close(); done({error:true}); };
    };`,
    [],
    12000,
  );
}

const markers = ['unknown', 'submitted'];
const matches = (record) => JSON.stringify(record.outcomes) === JSON.stringify(markers);
async function testLifecycle(settings, origin) {
  const { checks, observations } = report;
  await withBrowser(settings, async (wd) => {
    await openApp(wd, origin);
    checks.securePage = await wd.execute(
      'return isSecureContext && !!navigator.locks && !!indexedDB && !!document.querySelector("main")',
    );
    await wd.execute(
      `
      const rows = ['unknown','submitted'].map((status, i) => ({
        id:'00000000-0000-4000-8000-00000000000' + (i+1),
        key:'0x'+String(i+1).repeat(64), account:'0x'+'5'.repeat(40), chainId:84532,
        kind:'payment', createdAt:1700000000000+i, status,
        ...(status === 'submitted' ? {hash:'0x'+'9'.repeat(64)} : {})
      }));
      sessionStorage.setItem(arguments[0], JSON.stringify(rows));`,
      [journalKey],
    );
    await openPay(wd);
    observations.migrated = await until(async () => {
      const state = await stores(wd);
      return state.legacy === null && state.mirror === 2 && state;
    }, 'legacy migration');
    observations.beforeRestart = await snapshot(wd);
    checks.migration = matches(observations.beforeRestart);
    checks.disconnectedMask = await until(
      () =>
        wd.execute(`
      const text = document.querySelector('section[aria-label="Wallet attempt journal"]')?.innerText;
      return !!text && text.includes('previous wallet request') &&
        !text.includes('0x'+'5'.repeat(40)) && !text.includes('0x'+'9'.repeat(64));`),
      'disconnected history',
    );
    await wd.execute(
      "localStorage.removeItem(arguments[0]);localStorage.setItem('c07-browser-canary','present')",
      [journalKey],
    );
    await wd.url('about:blank');
    await openApp(wd, origin);
    await openPay(wd);
    checks.mirrorRecovery = await until(async () => (await stores(wd)).mirror === 2, 'mirror recovery');
  });
  await withBrowser(settings, async (wd) => {
    await openApp(wd, origin);
    observations.mirrorBeforePay = await stores(wd);
    observations.snapshotBeforePay = await snapshot(wd);
    observations.canarySurvived = await wd.execute(
      "return localStorage.getItem('c07-browser-canary') === 'present'",
    );
    await openPay(wd);
    observations.afterRestart = await until(async () => {
      const result = await snapshot(wd);
      return result.exists && result;
    }, 'reopened journal');
    observations.warnsAfterRestart = await wd.execute(
      "return document.body.innerText.includes('previous wallet request')",
    );
    checks.sameProfileRestart = matches(observations.afterRestart) && observations.warnsAfterRestart;
  });
}

// Reserve the destination before running. Never replace preexisting evidence.
let output;
try {
  output = openSync(resultFile, 'wx', 0o600);
} catch {
  console.error('C07 Tor run blocked while creating the result file');
  process.exit(2);
}
const started = performance.now();
let temp, site, socks;
try {
  temp = mkdtempSync(join(tmpdir(), 'ghostpay-c07-tor-'));
  await verifyAndExtract(temp);
  stage = 'load-local-harness';
  const [{ startStaticServer }, { startSocksObserver }, { syntheticOnion }, { createWebDriver }] =
    await Promise.all(
      ['static-server', 'socks-observer', 'util', 'webdriver'].map((name) => loadHelper(temp, name)),
    );
  const host = syntheticOnion(0x35);
  site = await startStaticServer({ root: dist });
  socks = await startSocksObserver({ allow: { [host + ':80']: { host: '127.0.0.1', port: site.port } } });
  const profile = join(temp, 'profile');
  cpSync(join(temp, 'tor-browser/Browser/TorBrowser/Data/Browser/profile.default'), profile, {
    recursive: true,
  });
  for (const dir of ['cache', 'config', 'data']) mkdirSync(join(temp, dir), { mode: 0o700 });
  report.torVersion = JSON.parse(readFileSync(join(temp, 'tor-browser/Browser/tbb_version.json'))).version;
  stage = 'exercise-journal';
  await testLifecycle({ temp, profile, socks: socks.port, createWebDriver }, 'http://' + host);
  assert.equal(Object.keys(report.checks).length, 5);
  assert.equal(report.launches.length, 2);
  if (!Object.values(report.checks).every((value) => value === true)) process.exitCode = 1;
} catch (error) {
  // The stack or URL could include runtime-specific values. Keep failure output narrow.
  report.error = { stage, code: error instanceof Error ? error.name : 'UnknownError' };
  console.error('C07 Tor run blocked in ' + stage);
  process.exitCode = 2;
} finally {
  if (socks) {
    report.socks = {
      routed: socks.records.filter((r) => r.decision === 'routed').length,
      denied: socks.records.filter((r) => r.decision !== 'routed').length,
      dropped: socks.dropped,
    };
    await socks.close();
  }
  if (site) await site.close();
  if (temp) rmSync(temp, { recursive: true, force: true });
  report.durationSeconds = Number(((performance.now() - started) / 1000).toFixed(3));
  writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  closeSync(output);
}
