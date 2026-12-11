#!/usr/bin/env node
// GP-P13-CV M3 browser QA runner. Bundles harness.ts with Vite, serves it from 127.0.0.1 with a self-only CSP, drives
// the selected browser through five phases (pipeline over the 7 real mock fixtures, sealed registry over IndexedDB with a reload,
// two-tab reservation race, stress, egress/console) and writes a SANITIZED summary (counts and states only) to
// a per-browser result file. The default Chromium run keeps its historical filename.
// Usage: node docs/agent-results/p13-cv/tools/browser-qa/run.mjs [--browser chromium|firefox|webkit|chrome] [--output FILE]
// GHOSTPAY_CHROMIUM overrides only the Chromium executable. The chrome target requires installed Google Chrome.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium, firefox, webkit } from '@playwright/test';
import { build } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '../../../../..');
const { values } = parseArgs({ options: { browser: { type: 'string', default: 'chromium' }, output: { type: 'string' } } });
const target = values.browser;
if (!['chromium', 'firefox', 'webkit', 'chrome'].includes(target)) throw new Error('Unsupported browser target');
const filename = target === 'chromium' ? 'browser-qa-result.json' : `browser-qa-result-${target}.json`;
const resultPath = values.output ? resolve(values.output) : join(root, 'docs/agent-results/p13-cv', filename);
const revision = spawnSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: root, encoding: 'utf8' });
const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
const out = mkdtempSync(join(tmpdir(), 'p13cv-browser-qa-'));
const CSP = "default-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'";
const ROUNDS = 25;
const STRESS_N = 200;
const STRESS_BUDGET_MS = 120_000;

const candidates = [
  process.env.GHOSTPAY_CHROMIUM,
  '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome',
  '/opt/pw-browsers/chromium-1243/chrome-linux/chrome',
  '/opt/pw-browsers/chromium',
];
const executablePath = candidates.find((p) => typeof p === 'string' && existsSync(p));

let server;
let browser;
try {
  await build({
    configFile: false,
    root: here,
    logLevel: 'warn',
    build: {
      outDir: out,
      emptyOutDir: true,
      minify: false,
      target: 'es2022',
      lib: { entry: join(here, 'harness.ts'), formats: ['es'], fileName: () => 'harness.js' },
      // viem loads its secp256k1/sha2 code with dynamic imports; keep one served file.
      rollupOptions: { output: { codeSplitting: false } },
    },
  });
  const bundle = readFileSync(join(out, 'harness.js'));
  const files = {
    '/': ['text/html', '<!doctype html><meta charset="utf-8"><title>P13-CV QA</title><script type="module" src="/harness.js"></script>'],
    '/harness.js': ['text/javascript', bundle],
  };
  server = createServer((req, res) => {
    if (req.url === '/favicon.ico') {
      res.writeHead(204).end();
      return;
    }
    const f = files[req.url ?? ''];
    if (f === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': f[0], 'content-security-policy': CSP, 'cache-control': 'no-store' }).end(f[1]);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;

  if (target === 'firefox') browser = await firefox.launch();
  else if (target === 'webkit') browser = await webkit.launch();
  else if (target === 'chrome') browser = await chromium.launch({ channel: 'chrome' });
  else browser = await chromium.launch({ ...(executablePath ? { executablePath } : {}), args: ['--no-sandbox'] });
  const context = await browser.newContext();
  const page = await context.newPage();
  const requests = [];
  const problems = [];
  const watch = (p, tag) => {
    p.on('request', (r) => requests.push(r.url()));
    p.on('pageerror', (e) => problems.push(`pageerror(${tag})`));
    p.on('console', (m) => m.type() === 'error' && problems.push(`console(${tag})`));
  };
  watch(page, 'A');

  await page.goto(`${origin}/`);
  await page.waitForFunction(() => globalThis.p13cvReady === true);

  // ---- Phase 1: pipeline over the 7 real fixtures --------------------------------------------------------------------
  const { summary: p1, carry } = await page.evaluate(() => globalThis.p13cv.phase1());
  assert.equal(p1.fixtures.length, 7);
  const tally = { verified: 0, zeroDelivery: 0 };
  const perFixture = [];
  for (const f of p1.fixtures) {
    assert.equal(f.calldata, 'ok', `calldata binding ${f.label}`);
    assert.equal(f.attestation, 'ok', `input attestation ${f.label}`);
    for (const [view, v] of [['payer', f.payer], ['seller', f.seller]]) {
      assert.equal(v.trust, 'trust-based');
      if (f.label === 'silent-zero-insufficient') {
        assert.equal(v.state, 'unknown', `${f.label} ${view}`);
        assert.equal(v.reason, 'zero-delivery', `${f.label} ${view}`);
        tally.zeroDelivery += 1;
      } else {
        assert.equal(v.state, 'verified', `${f.label} ${view}`);
        assert.equal(v.reason, 'delivered', `${f.label} ${view}`);
        tally.verified += 1;
      }
      assert.equal(JSON.stringify(v).match(/0x[0-9a-fA-F]{40}/), null, 'verdict must carry no address');
    }
    perFixture.push({
      label: f.label,
      calldata: f.calldata,
      attestation: f.attestation,
      payer: { state: f.payer.state, reason: f.payer.reason, checks: f.payer.checks },
      seller: { state: f.seller.state, reason: f.seller.reason, checks: f.seller.checks },
    });
  }
  assert.deepEqual(tally, { verified: 12, zeroDelivery: 2 });
  assert.equal(carry.entries.length, 6);
  assert.deepEqual(p1.pinControls, {
    pinnedPayer: { state: 'verified', reason: 'delivered', inputProof: 'ok', retryable: false },
    unpinnedPayer: { state: 'unknown', reason: 'unverified-source', inputProof: 'unpinned', retryable: false },
    unpinnedReorg: { state: 'unknown', reason: 'reorged', inputProof: 'unpinned', retryable: true },
    unpinnedSeller: { state: 'verified', reason: 'delivered', inputProof: 'not-applicable', retryable: false },
  });
  const neg = p1.negatives;
  assert.deepEqual(neg.controlPayer, { state: 'verified', reason: 'delivered' });
  assert.deepEqual(neg.controlSeller, { state: 'verified', reason: 'delivered' });
  assert.notEqual(neg.tamperedPayer.state, 'verified', 'tampered h must not verify (payer)');
  assert.notEqual(neg.tamperedSeller.state, 'verified', 'tampered h must not verify (seller)');

  // ---- Phase 2: sealed registry in IndexedDB, leak scan, reload, reopen ---------------------------------------------
  const w = await page.evaluate((c) => globalThis.p13cv.phase2(c, 'write'), carry);
  assert.deepEqual(w.transitions, { locked: 6, submitted: 6, bound: 6 });
  assert.equal(w.listed, 6);
  assert.equal(w.duplicateInvoice, 'P13_RECORD_CONFLICT', 'second record for a reserved invoice must conflict');
  assert.equal(w.scan.controlDetected, true, 'scanner positive control must detect a plaintext needle');
  assert.ok(w.scan.values >= 1 && w.scan.needles >= 6 * 5);
  assert.equal(w.scan.hits, 0, 'IndexedDB must hold ciphertext only (before reload)');
  assert.equal(w.localStorage + w.sessionStorage, 0);
  await page.reload();
  await page.waitForFunction(() => globalThis.p13cvReady === true);
  const r = await page.evaluate((c) => globalThis.p13cv.phase2(c, 'reopen'), carry);
  assert.equal(r.keyType, 'AES-GCM/256/false');
  assert.equal(r.exportable, false, 'persisted key must be non-extractable');
  assert.equal(r.listed, 6);
  assert.equal(r.bound, 6);
  assert.equal(r.matching, 6, 'every reloaded entry must match what was written');
  assert.equal(r.wrongKey, 'P13_RECORD_AUTH');
  assert.equal(r.scan.hits, 0, 'IndexedDB must hold ciphertext only (after reload)');
  assert.equal(r.localStorage, 0);
  assert.equal(r.sessionStorage, 0);

  // ---- Phase 3: two real tabs race reserve() --------------------------------------------------------------------------
  const tabB = await context.newPage();
  watch(tabB, 'B');
  await tabB.goto(`${origin}/`);
  await tabB.waitForFunction(() => globalThis.p13cvReady === true);
  const rounds = await page.evaluate((n) => globalThis.p13cv.raceSetup(n), ROUNDS);
  const race = { rounds: ROUNDS, oneWinner: 0, bothWon: 0, noWinner: 0, winsA: 0, winsB: 0, loserCodes: new Set(), agreeingReads: 0 };
  for (const round of rounds) {
    const [a, b] = await Promise.all([
      page.evaluate(([x]) => globalThis.p13cv.raceReserve(x, 'A'), [round]),
      tabB.evaluate(([x]) => globalThis.p13cv.raceReserve(x, 'B'), [round]),
    ]);
    const oks = [a, b].filter((x) => x === 'ok').length;
    if (oks === 1) race.oneWinner += 1;
    else if (oks === 2) race.bothWon += 1;
    else race.noWinner += 1;
    if (a === 'ok') race.winsA += 1;
    if (b === 'ok') race.winsB += 1;
    for (const x of [a, b]) if (x !== 'ok') race.loserCodes.add(x);
    const winnerId = a === 'ok' ? round.recordIdA : round.recordIdB;
    const sa = await page.evaluate(([x]) => globalThis.p13cv.raceState(x), [round]);
    const sb = await tabB.evaluate(([x]) => globalThis.p13cv.raceState(x), [round]);
    assert.deepEqual(sa, sb, 'both tabs must list the same registry');
    assert.equal(sa.winner, winnerId, 'listed winner must be the tab that reported ok');
    assert.equal(sa.claims, 1, 'exactly one live claim per invoice');
    race.agreeingReads += 1;
  }
  assert.equal(race.bothWon, 0, 'two tabs must never both reserve the same invoice');
  assert.equal(race.noWinner, 0);
  assert.equal(race.oneWinner, ROUNDS);
  assert.deepEqual([...race.loserCodes], ['P13_RECORD_CONFLICT']);
  await tabB.close();

  // ---- Phase 4: stress ------------------------------------------------------------------------------------------------
  const stress = await page.evaluate((n) => globalThis.p13cv.stress(n), STRESS_N);
  assert.equal(stress.listed, STRESS_N);
  assert.equal(stress.bound, STRESS_N);
  assert.ok(stress.totalMs < STRESS_BUDGET_MS, 'stress budget exceeded');

  // ---- Phase 5: egress and console --------------------------------------------------------------------------------------
  const foreign = requests.filter((u) => !u.startsWith(`${origin}/`));
  assert.deepEqual(foreign, [], 'no request may leave the local origin');
  assert.deepEqual(problems, [], 'no pageerror or console error');

  const summary = {
    schema: 'ghostpay.p13cv.browser-qa-result/v1',
    note: 'Sanitized: states, reasons, counts and timings only. Mock-chain fixtures; local integrity and RPC/caller-trusted verdicts, not live-chain proof.',
    provenance: {
      commit: revision.status === 0 ? revision.stdout.trim() : null,
      dirty: status.status === 0 ? status.stdout.length > 0 : null,
      bundleSha256: createHash('sha256').update(bundle).digest('hex'),
    },
    platform: process.platform,
    target,
    browser: browser.version(),
    node: process.version,
    phase1: { fixtures: perFixture, verdictTally: tally, negatives: neg, pinControls: p1.pinControls },
    phase2: {
      registered: carry.entries.length,
      transitions: w.transitions,
      duplicateInvoice: w.duplicateInvoice,
      leakScanBeforeReload: w.scan,
      reloaded: { keyType: r.keyType, exportable: r.exportable, listed: r.listed, bound: r.bound, matching: r.matching, wrongKey: r.wrongKey },
      leakScanAfterReload: r.scan,
      localStorage: w.localStorage + r.localStorage,
      sessionStorage: w.sessionStorage + r.sessionStorage,
    },
    phase3: { ...race, loserCodes: [...race.loserCodes] },
    phase4: { ...stress, budgetMs: STRESS_BUDGET_MS },
    phase5: { requests: requests.length, foreign: foreign.length, problems: problems.length },
  };
  writeFileSync(resultPath, `${JSON.stringify(summary, null, 2)}\n`);
  console.log(JSON.stringify({ browser: summary.browser, tally, race: summary.phase3, stress, requests: requests.length }, null, 2));
  console.log('P13-CV browser QA: PASS');
} finally {
  await browser?.close();
  server?.close();
  rmSync(out, { recursive: true, force: true });
}
