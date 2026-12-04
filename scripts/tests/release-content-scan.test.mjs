// Planted-fixture tests for the emitted-site content scan (owner stop-work directive, AGENTS.md 2026-11-25).
// Each planted product string, route and build flag must fail; reviewed disclosure copy must pass.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { STOPPED_ACTIVATION_FLAGS } from '../../apps/web/scripts/stoppedProducts.mjs';
import { CONTENT_ALLOWLIST, CONTENT_RULES, scanSiteContent, scanText } from '../release/emitted-content-scan.mjs';
import { verifyReleaseExclusions } from '../release/verify-release-exclusions.mjs';

const CLI = fileURLToPath(new URL('../release/verify-release-exclusions.mjs', import.meta.url));
const CLEAN_HTML = '<!doctype html><html><head><title>GhostPay</title></head><body><main>Pay an invoice. Fiat price shown by the seller.</main></body></html>';
const CLEAN_JS = 'const v={home:1,seller:2,pay:3};export function go(n){location.hash="#"+n}// tooltip, storage, router, Sync settings';

/** A minimal emitted site plus a matching lean report; `plant` maps a relative path to extra file content. */
function site(plant = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gp-content-scan-'));
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), CLEAN_HTML);
  writeFileSync(join(dir, 'assets', 'index-abc.js'), CLEAN_JS);
  writeFileSync(join(dir, 'assets', 'scanner.worker-abc.js'), 'self.onmessage=()=>{}');
  for (const [rel, text] of Object.entries(plant)) writeFileSync(join(dir, ...rel.split('/')), text);
  return dir;
}

function leanReport(dir) {
  const path = join(dir, '..', `${dir.split('/').pop()}-report.json`);
  writeFileSync(path, JSON.stringify({
    format: 'ghostpay-lean-build/1', profile: 'lean',
    chunks: [{ fileName: 'assets/index-abc.js', modules: [{ id: 'src/AppLean.tsx', renderedLength: 10, renderedExports: [] }] }],
    workers: [{ chunks: [{ fileName: 'assets/scanner.worker-abc.js', modules: [{ id: 'src/lib/scanner.worker.ts', renderedLength: 4, renderedExports: [] }] }] }],
    publicCopied: [],
  }));
  return path;
}

function withSite(plant, fn) {
  const dir = site(plant);
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a clean site passes and shared-core words (fiat price, storage, router, tooltip, sync settings) are not flagged', () => {
  withSite({}, (dir) => {
    const r = scanSiteContent(dir);
    assert.deepEqual(r.problems, []);
    assert.equal(r.files, 3);
  });
});

test('a planted stopped-product name fails in HTML, JavaScript and a JSON locale catalog', () => {
  const planted = [
    ['index.html', '<p>Open GhostTips to receive tips</p>', /F01 GhostTips name "GhostTips"/],
    ['assets/index-abc.js', 'const label="Ghost Store checkout";', /F02 GhostStore name "Ghost Store"/],
    ['assets/es-abc.js', 'export default {messages:{"x":"Abrir el merchant dashboard"}}', /F04 Merchant dashboard name/],
    ['locales.json', '{"messages":{"ghostId.review.title":"Review a merchant profile offline"}}', /F08 GhostID name "ghostId"/],
    ['help.html', '<p>Use the GhostPOS terminal</p>', /F09 GhostPOS name "GhostPOS"/],
    ['assets/index-abc.js', 'const t="GhostTeams";', /F11 GhostTeams/],
    ['index.html', '<a>P2P-Offramp handoff</a>', /F12 GhostBridge name "P2P-Offramp"/],
    ['index.html', '<p>Fiat conversion via provider</p>', /F13 Fiat conversion name "Fiat conversion"/],
    ['index.html', '<p>Multi-chain routing picks the cheapest chain</p>', /F14 Multi-chain routing/],
    ['index.html', '<p>Turn on encrypted device sync</p>', /P07 Device sync name "device sync"/],
  ];
  for (const [rel, text, expected] of planted) {
    const prior = rel === 'index.html' ? CLEAN_HTML : rel === 'assets/index-abc.js' ? CLEAN_JS : '';
    withSite({ [rel]: prior + text }, (dir) => {
      const r = scanSiteContent(dir);
      assert.ok(r.problems.length >= 1, `${rel}: ${text}`);
      assert.match(r.problems.join('\n'), expected, text);
    });
  }
});

test('a planted stopped-product route fails (hash route and view selector)', () => {
  for (const route of ['#/ghostid', '#/store', '?view=teams', '#view=dashboard', '&view=offramp', '#/device-sync', '#/pos']) {
    withSite({ 'assets/index-abc.js': `${CLEAN_JS};nav("${route}")` }, (dir) => {
      const r = scanSiteContent(dir);
      assert.match(r.problems.join('\n'), /stopped-product route route/, route);
    });
  }
  // Core routes and ordinary fragments are not routes of a stopped product.
  assert.deepEqual(scanText('#/pay #/scan ?view=settings #invoice=abc #/seller #identifier').filter((h) => h.kind === 'route'), []);
});

test('a planted activation flag name fails for every stopped-product flag and any surviving VITE_ switch', () => {
  for (const flag of [...STOPPED_ACTIVATION_FLAGS.map((f) => f.flag), 'VITE_NEW_PRODUCT_SWITCH']) {
    withSite({ 'assets/index-abc.js': `${CLEAN_JS};if(import.meta.env.${flag}==="1")start()` }, (dir) => {
      const r = scanSiteContent(dir);
      assert.match(r.problems.join('\n'), new RegExp(`build-time activation switch flag "${flag}"`), flag);
    });
  }
});

test('reviewed disclosure copy passes only in its reviewed form and file', () => {
  const dashboardRow = '<tr><th scope="row">Aggregate merchant dashboard (totals and records)</th><td><span class="status status-unsupported">Unsupported</span> beta and v1.0</td></tr>';
  withSite({ 'help.html': dashboardRow }, (dir) => assert.deepEqual(scanSiteContent(dir).problems, []));
  // Same words outside the reviewed file, or turned into an availability claim, fail.
  withSite({ 'privacy.html': dashboardRow }, (dir) => assert.equal(scanSiteContent(dir).problems.length, 1));
  withSite({ 'help.html': dashboardRow.replace('status-unsupported">Unsupported', 'status-implemented">Implemented') }, (dir) => {
    assert.equal(scanSiteContent(dir).problems.length, 1);
  });
  const hint = '"requestFile.downloadHint":"Share any passphrase separately. Downloads, backups and device sync may keep a copy."';
  withSite({ 'assets/index-abc.js': `${CLEAN_JS};${hint}` }, (dir) => assert.deepEqual(scanSiteContent(dir).problems, []));
});

for (const [rule, file, reviewed, label] of [
  ['F04-name', 'help.html', 'Aggregate merchant dashboard (totals and records)</th><td><span class="status status-unsupported">Unsupported</span> beta and v1.0', 'merchant dashboard'],
  ['F09-name', 'help.html', 'Point-of-sale terminal and NFC</th><td><span class="status status-unsupported">Unsupported</span> beta and v1.0', 'Point-of-sale'],
  ['P07-name', 'assets/index-abc.js', 'Downloads, backups and device sync may keep a copy.', 'device sync'],
  ['F08-name', 'assets/index-abc.js', '["ghostId.review.title",]', 'ghostId'],
]) {
  test(`${rule} exempts each reviewed occurrence and reports adjacent unreviewed copy`, () => {
    const unreviewed = `${label} available`;
    for (const text of [`${unreviewed} | ${reviewed}`, `${reviewed} | ${unreviewed}`]) {
      withSite({ [file]: text }, (dir) => {
        const { problems, hits } = scanSiteContent(dir);
        assert.equal(hits, 2);
        assert.equal(problems.length, 1, text);
        assert.ok(problems[0].includes(unreviewed), problems[0]);
      });
    }
    withSite({ [file]: `${reviewed} | ${reviewed}` }, (dir) => {
      const { problems, hits } = scanSiteContent(dir);
      assert.equal(hits, 2);
      assert.deepEqual(problems, []);
    });
  });
}

test('GhostID key identifiers pass only as a quoted key list, never as catalog copy', () => {
  const ids = 'ghostIdOfflineReview:[`ghostId.review.title`,`ghostId.review.clear`,`ghostId.review.match`]';
  withSite({ 'assets/index-abc.js': `${CLEAN_JS};${ids}` }, (dir) => assert.deepEqual(scanSiteContent(dir).problems, []));
  withSite({ 'assets/index-abc.js': `${CLEAN_JS};{"ghostId.review.title":"Review a merchant profile offline"}` }, (dir) => {
    assert.equal(scanSiteContent(dir).problems.length, 1);
  });
  // A translated chunk is not where the key table lives: identifiers there are not admitted.
  // The group name and each of the three key names.
  withSite({ 'assets/es-abc.js': ids }, (dir) => assert.equal(scanSiteContent(dir).problems.length, 4));
});

test('every allowlist entry carries a reason and an anchoring pattern; unused entries are reported', () => {
  for (const entry of CONTENT_ALLOWLIST) {
    assert.ok(entry.reason.length >= 20, entry.rule);
    assert.ok(entry.context instanceof RegExp || entry.tail instanceof RegExp, entry.rule);
    assert.ok(CONTENT_RULES.some((r) => r.id === entry.rule), entry.rule);
    assert.ok(Object.isFrozen(entry));
  }
  withSite({}, (dir) => assert.equal(scanSiteContent(dir).unusedAllow.length, CONTENT_ALLOWLIST.length));
  // A bare product name can never be allowlisted without an anchor: a custom entry lacking both patterns admits nothing.
  withSite({ 'index.html': 'GhostBridge' }, (dir) => {
    const r = scanSiteContent(dir, { allowlist: [{ rule: 'F12-name', file: /.*/, reason: 'x'.repeat(30) }] });
    assert.equal(r.problems.length, 1);
  });
});

test('the release-exclusion verifier and its CLI fail on planted content and pass on a clean site', () => {
  withSite({}, (dir) => {
    const reportPath = leanReport(dir);
    try {
      assert.deepEqual(verifyReleaseExclusions(reportPath, dir).problems, []);
      const ok = spawnSync(process.execPath, [CLI, reportPath, dir], { encoding: 'utf8' });
      assert.equal(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /3 emitted text files carry no unreviewed stopped-product name, route or build flag/);
      writeFileSync(join(dir, 'help.html'), '<a href="#/ghostid">GhostID</a> VITE_GHOSTID_OFFLINE_REVIEW');
      const bad = spawnSync(process.execPath, [CLI, reportPath, dir], { encoding: 'utf8' });
      assert.equal(bad.status, 1);
      assert.match(bad.stderr, /F08 GhostID name "GhostID"/);
      assert.match(bad.stderr, /route "#\/ghostid"/);
      assert.match(bad.stderr, /flag "VITE_GHOSTID_OFFLINE_REVIEW"/);
    } finally {
      rmSync(reportPath, { force: true });
    }
  });
});

test('camelCase and minified identifiers of a stopped product fail; longer lowercase words do not', () => {
  for (const [id, rule] of [['useGhostId', 'F08-name'], ['ghostIdOfflineReview', 'F08-name'], ['renderGhostTips', 'F01-name'],
    ['merchantDashboardView', 'F04-name'], ['offRampPanel', 'F13-name'], ['GhostPOSTerminal', 'F09-name'], ['deviceSyncing', 'P07-name'],
    ['multiChainRouter', 'F14-name'], ['GHOST_TEAMS', 'F11-name']]) {
    assert.ok(scanText(`const a={${id}:1}`).some((h) => h.rule === rule), id);
  }
  for (const word of ['ghostidea', 'ghostposition', 'GhostPay', 'tooltip', 'storage', 'synchronous', 'Fiat price', 'the router']) {
    assert.deepEqual(scanText(word).filter((h) => h.kind === 'name'), [], word);
  }
  withSite({ 'assets/index-abc.js': `${CLEAN_JS};export const useGhostId=()=>1` }, (dir) => assert.equal(scanSiteContent(dir).problems.length, 1));
});

test('an empty or wrong directory never reads as a clean site; extensionless and source-map files are scanned', () => {
  const empty = mkdtempSync(join(tmpdir(), 'gp-content-empty-'));
  try {
    assert.match(scanSiteContent(empty).problems.join(), /no emitted text files found/);
    writeFileSync(join(empty, 'other.html'), '<p>x</p>');
    assert.match(scanSiteContent(empty).problems.join(), /has no index\.html/);
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
  withSite({ _headers: '/ghostpay-teams.js\n  X: GhostTeams' }, (dir) => assert.match(scanSiteContent(dir).problems.join(), /_headers: F11 GhostTeams/));
  withSite({ 'assets/index-abc.js.map': '{"sources":["../src/features/ghostbridge/x.ts"]}' }, (dir) => {
    assert.match(scanSiteContent(dir).problems.join(), /index-abc\.js\.map: F12 GhostBridge/);
  });
});
