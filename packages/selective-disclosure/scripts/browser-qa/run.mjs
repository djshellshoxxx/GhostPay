#!/usr/bin/env node
// Real-browser QA + stress for EncryptedAtomicRecordStore / IndexedDbCasBackend. Synthetic keys only.
// Run (from repo root, after `npm ci --ignore-scripts`):
//   node packages/selective-disclosure/scripts/browser-qa/run.mjs [--engines=chromium,firefox,webkit] [--out=path.json]
// Bundles harness-entry.ts with rolldown (already in node_modules via vite), serves it on 127.0.0.1, drives each
// engine with Playwright. Exits non-zero when any scenario fails. Prints a JSON summary.
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..', '..');
const repoRoot = join(pkgRoot, '..', '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, '').split('=')));
const wanted = (args.engines ?? 'chromium,firefox,webkit').split(',');

function loadPlaywright() {
  // Global copy first: it matches the preinstalled browser revisions; the repo copy may expect newer ones.
  const tries = [join(execSync('npm root -g').toString().trim(), 'x.js'), join(repoRoot, 'package.json')];
  for (const base of tries) {
    try {
      return createRequire(base)('playwright');
    } catch {
      /* try next */
    }
  }
  throw new Error('playwright not resolvable');
}

async function bundle(outDir) {
  const { build } = await import('rolldown'); // transitive dependency of vite; no new dependency
  await build({
    input: join(here, 'harness-entry.ts'),
    cwd: repoRoot,
    platform: 'browser',
    resolve: {
      alias: { '@ghostpay/secret-box': join(repoRoot, 'packages/secret-box/src/index.ts') },
      extensionAlias: { '.js': ['.ts', '.js'] },
    },
    output: { dir: outDir, format: 'iife', entryFileNames: 'harness.js', minify: false },
  });
}

const rootKeyHex = Array.from({ length: 32 }, (_, i) => ((i * 7 + 3) & 0xff).toString(16).padStart(2, '0')).join('');
const NS = 'qa-namespace-synthetic';
const hexN = (prefix, n, len) => prefix + n.toString(16).padStart(len, '0');
const replayKey = (i) => hexN('0x', i, 64);
const stealth = (i) => hexN('0x', i, 40);
const withTimeout = (p, ms, label) =>
  Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('TIMEOUT ' + label)), ms))]);
const pct = (arr, q) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
let dbCounter = 0;
const freshDb = (tag) => `qa-${tag}-${Date.now()}-${dbCounter++}`;

async function newPage(ctx, url, db, asNow) {
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.error('[pageerror]', e.message));
  await page.goto(url);
  await page.waitForFunction(() => window.qaReady === true);
  await page.evaluate((a) => window.qa.init(a), { rootKeyHex, namespace: NS, db });
  if (asNow !== undefined) await page.evaluate((n) => window.qa.setNow(n), asNow);
  return page;
}

const scenarios = {
  async s1_cas_race({ ctx, url }) {
    const db = freshDb('s1');
    const [a, b] = [await newPage(ctx, url, db), await newPage(ctx, url, db)];
    const ROUNDS = 300;
    let prev = null;
    let bad = 0;
    const wins = { A: 0, B: 0 };
    const failures = [];
    for (let r = 0; r < ROUNDS; r += 1) {
      const [ra, rb] = await Promise.all([
        a.evaluate(([p, n]) => window.qa.cas('race-key', p, n), [prev, `A${r}`]),
        b.evaluate(([p, n]) => window.qa.cas('race-key', p, n), [prev, `B${r}`]),
      ]);
      const winners = [ra.ok === true ? 'A' : null, rb.ok === true ? 'B' : null].filter(Boolean);
      const errs = [ra.err, rb.err].filter(Boolean);
      if (winners.length !== 1 || errs.length) {
        bad += 1;
        if (failures.length < 5) failures.push({ r, ra, rb });
        const cur = await a.evaluate(() => window.qa.get('race-key'));
        prev = cur.ok;
        continue;
      }
      const w = winners[0];
      wins[w] += 1;
      const expect = `${w}${r}`;
      const [ga, gb] = await Promise.all([a.evaluate(() => window.qa.get('race-key')), b.evaluate(() => window.qa.get('race-key'))]);
      if (ga.ok !== expect || gb.ok !== expect) {
        bad += 1;
        if (failures.length < 5) failures.push({ r, expect, ga, gb });
      }
      prev = expect;
    }
    return { pass: bad === 0, rounds: ROUNDS, bad, wins, failures };
  },

  async s2_replay_multi_tab({ ctx, url }) {
    const db = freshDb('s2');
    const TABS = 4;
    const N = 200;
    const pages = [];
    for (let i = 0; i < TABS; i += 1) pages.push(await newPage(ctx, url, db, 1000));
    const keys = Array.from({ length: N }, (_, i) => replayKey(i + 1));
    const bounds = keys.map(() => 5000);
    const results = await Promise.all(
      pages.map((p, i) => p.evaluate(([k, b]) => window.qa.consumeBounds(k, b, 20), [i % 2 ? [...keys].reverse() : keys, i % 2 ? [...bounds] : bounds])),
    );
    const tally = { consumed: 0, 'already-consumed': 0, unavailable: 0 };
    let badKeys = 0;
    for (const k of keys) {
      const per = results.map((r) => r[k]);
      const c = per.filter((x) => x === 'consumed').length;
      const u = per.filter((x) => x === 'unavailable').length;
      for (const x of per) tally[x] = (tally[x] ?? 0) + 1;
      if (c > 1) badKeys += 1; // double consume: hard failure
      if (c === 0 && u === 0) badKeys += 1; // nobody consumed and nobody unavailable: impossible
    }
    const unavailableNote = tally.unavailable
      ? 'unavailable = consume() ran out of MAX_ATTEMPTS=4 CAS retries under 4-tab contention (fail closed, not double-spend)'
      : null;
    // Persistence: close all, new page, every key already consumed.
    for (const p of pages) await p.close();
    const fresh = await newPage(ctx, url, db, 1000);
    const after = await fresh.evaluate(([k, b]) => window.qa.consumeBounds(k, b, 20), [keys, bounds]);
    const afterTally = {};
    for (const v of Object.values(after)) afterTally[v] = (afterTally[v] ?? 0) + 1;
    // Keys whose every live attempt was 'unavailable' may legitimately be consumable now; count them.
    const neverConsumed = keys.filter((k) => !results.some((r) => r[k] === 'consumed')).length;
    const persistOk = (afterTally['already-consumed'] ?? 0) === N - neverConsumed;
    return {
      pass: badKeys === 0 && persistOk && tally.consumed === N - neverConsumed,
      tabs: TABS,
      keys: N,
      tally,
      unavailableNote,
      keysNeverConsumedInRace: neverConsumed,
      afterReloadTally: afterTally,
      doubleConsumeOrImpossible: badKeys,
    };
  },

  async s3_registry({ ctx, url }) {
    const db = freshDb('s3');
    const [a, b] = [await newPage(ctx, url, db), await newPage(ctx, url, db)];
    const issued = Array.from({ length: 100 }, (_, i) => stealth(i + 1));
    const exported = Array.from({ length: 100 }, (_, i) => stealth(1000 + i));
    const both = Array.from({ length: 50 }, (_, i) => stealth(5000 + i)); // contested: A marks issued, B marks exported
    const [ri, re] = await Promise.all([
      a.evaluate(([x, y]) => Promise.all([window.qa.mark('issued', x, 8), window.qa.mark('issued', y, 8)]), [issued, both]),
      b.evaluate(([x, y]) => Promise.all([window.qa.mark('exported', x, 8), window.qa.mark('exported', y, 8)]), [exported, both]),
    ]);
    const [issuedOnly, issuedBoth] = ri;
    const [exportedOnly, exportedBoth] = re;
    let bad = 0;
    for (const x of issued) if (issuedOnly[x] !== 'recorded') bad += 1;
    for (const x of exported) if (exportedOnly[x] !== 'recorded') bad += 1;
    let contestedIssuedWon = 0;
    let contestedExportedWon = 0;
    for (const x of both) {
      const i = issuedBoth[x];
      const e = exportedBoth[x];
      const iw = i === 'recorded';
      const ew = e === 'recorded';
      if (iw === ew) bad += 1; // exactly one side may win
      else if (iw && e === 'already-issued') contestedIssuedWon += 1;
      else if (ew && i === 'already-exported') contestedExportedWon += 1;
      else bad += 1;
    }
    const winnerOf = Object.fromEntries(both.map((x) => [x, issuedBoth[x] === 'recorded' ? 'issued' : 'exported']));
    await a.close();
    await b.close();
    const fresh = await newPage(ctx, url, db);
    const [fi, fe] = await fresh.evaluate(([x, y]) => Promise.all([window.qa.mark('exported', x, 8), window.qa.mark('issued', y, 8)]), [issued, exported]);
    let reloadBad = 0;
    for (const x of issued) if (fi[x] !== 'already-issued') reloadBad += 1;
    for (const x of exported) if (fe[x] !== 'already-exported') reloadBad += 1;
    const [ci, ce] = await fresh.evaluate(
      ([x, y]) => Promise.all([window.qa.mark('issued', x, 8), window.qa.mark('exported', x, 8)]),
      [both, both],
    );
    for (const x of both) {
      const w = winnerOf[x];
      if (w === 'issued' && !(ci[x] === 'recorded' && ce[x] === 'already-issued')) reloadBad += 1;
      if (w === 'exported' && !(ce[x] === 'recorded' && ci[x] === 'already-exported')) reloadBad += 1;
    }
    return { pass: bad === 0 && reloadBad === 0, bad, reloadBad, contestedIssuedWon, contestedExportedWon };
  },

  async s4_tamper({ ctx, url }) {
    const db = freshDb('s4');
    const p = await newPage(ctx, url, db);
    const res = [];
    // each position gets its own record: header version, IV, ciphertext middle, last tag byte
    const positions = [0, 3, 40, 200, -1];
    for (const pos of positions) {
      const key = `tamper-${pos}`;
      await p.evaluate((k) => window.qa.cas(k, null, 'secret-value'), key);
      const sk = await p.evaluate((k) => window.qa.storageKeyFor(k), key);
      await p.evaluate(([s, i]) => window.qa.rawFlip(s, i), [sk, pos]);
      const before = await p.evaluate((s) => window.qa.rawGetHex(s), sk);
      const g = await p.evaluate((k) => window.qa.get(k), key);
      const c = await p.evaluate((k) => window.qa.cas(k, 'secret-value', 'overwrite'), key);
      const c2 = await p.evaluate((k) => window.qa.cas(k, null, 'overwrite'), key);
      const after = await p.evaluate((s) => window.qa.rawGetHex(s), sk);
      res.push({
        pos,
        getErr: g.err ?? null,
        casErr: c.err ?? null,
        casNullErr: c2.err ?? null,
        unchanged: before === after,
        ok: g.err === 'RECORD_STORE_CORRUPT' && c.err === 'RECORD_STORE_CORRUPT' && c2.err === 'RECORD_STORE_CORRUPT' && before === after,
      });
    }
    return { pass: res.every((r) => r.ok), cases: res };
  },

  async s5_sweep({ ctx, url }) {
    const db = freshDb('s5');
    const tabs = [await newPage(ctx, url, db, 1000), await newPage(ctx, url, db, 1000)];
    const [p] = tabs;
    const NR = 5000;
    const NG = 500;
    const NC = 20;
    const SWEEP_NOW = 1500;
    const keys = Array.from({ length: NR }, (_, i) => replayKey(i + 1));
    // mixed bounds in [1001, 2000]; deliberately includes bound == SWEEP_NOW (boundary) and 1001.
    const bounds = keys.map((_, i) => 1001 + ((i * 7919) % 1000));
    const seedT0 = Date.now();
    const half = NR / 2;
    await Promise.all(
      tabs.map((t, i) =>
        t.evaluate(([k, b]) => window.qa.consumeBounds(k, b, 16), [keys.slice(i * half, (i + 1) * half), bounds.slice(i * half, (i + 1) * half)]),
      ),
    );
    const addrs = Array.from({ length: NG }, (_, i) => stealth(9000 + i));
    await p.evaluate((a) => window.qa.mark('issued', a, 16), addrs);
    const seedMs = Date.now() - seedT0;
    // corrupt NC replay records: indexes 0..NC-1
    const corruptIdx = Array.from({ length: NC }, (_, i) => i * 3);
    const corruptSks = [];
    for (const i of corruptIdx) corruptSks.push(await p.evaluate((k) => window.qa.storageKeyForReplay(k), keys[i]));
    await p.evaluate((s) => window.qa.rawFlipMany(s), corruptSks);
    const corruptSet = new Set(corruptIdx);
    let expDeleted = 0;
    let expKept = NG;
    for (let i = 0; i < NR; i += 1) {
      if (corruptSet.has(i)) continue;
      if (bounds[i] <= SWEEP_NOW) expDeleted += 1;
      else expKept += 1;
    }
    const total0 = await p.evaluate(() => window.qa.countKeys());
    const sw = await p.evaluate((n) => window.qa.sweep(n, 100000), SWEEP_NOW);
    const total1 = await p.evaluate(() => window.qa.countKeys());
    const sw2 = await p.evaluate((n) => window.qa.sweep(n, 100000), SWEEP_NOW);
    const tooLow = await p.evaluate(() => window.qa.sweep(1500, 100));
    const total2 = await p.evaluate(() => window.qa.countKeys());
    // an expired key can be consumed again after sweep; a live one cannot
    const liveIdx = bounds.findIndex((b, i) => b > SWEEP_NOW && !corruptSet.has(i));
    const expIdx = bounds.findIndex((b, i) => b <= SWEEP_NOW && !corruptSet.has(i));
    await p.evaluate((n) => window.qa.setNow(n), SWEEP_NOW);
    const live = await p.evaluate(([k, e]) => window.qa.consumeBounds([k], [e], 1), [keys[liveIdx], bounds[liveIdx]]);
    const exp = await p.evaluate(([k]) => window.qa.consumeBounds([k], [9000], 1), [keys[expIdx]]);
    const pass =
      total0 === NR + NG &&
      sw.ok &&
      sw.ok.deleted === expDeleted &&
      sw.ok.skipped === NC &&
      sw.ok.kept === expKept &&
      total1 === NR + NG - expDeleted &&
      sw2.ok.deleted === 0 &&
      sw2.ok.skipped === NC &&
      tooLow.err !== undefined &&
      total2 === total1 &&
      live[keys[liveIdx]] === 'already-consumed' &&
      exp[keys[expIdx]] === 'consumed';
    return {
      pass,
      records: { replay: NR, registry: NG, corrupt: NC, total: total0 },
      expected: { deleted: expDeleted, kept: expKept, skipped: NC },
      sweep: sw,
      secondSweep: sw2,
      limitExceededRejected: tooLow.err !== undefined,
      totalsAfter: [total1, total2],
      seedMs,
    };
  },

  async s6_throughput({ ctx, url }) {
    const db = freshDb('s6');
    const p = await newPage(ctx, url, db);
    const N = 2000;
    const t0 = Date.now();
    const times = await p.evaluate((n) => window.qa.seqCas('thru-key', n), N);
    const wall = Date.now() - t0;
    // blob size uniformity for short values
    const ks = Array.from({ length: 60 }, (_, i) => `len-${i}`);
    for (let i = 0; i < ks.length; i += 1) await p.evaluate(([k, v]) => window.qa.cas(k, null, v), [ks[i], 'x'.repeat(i * 3)]);
    const sks = [];
    for (const k of ks) sks.push(await p.evaluate((x) => window.qa.storageKeyFor(x), k));
    const lens = await p.evaluate((s) => window.qa.rawBlobLengths(s), sks);
    const uniq = [...new Set(lens)];
    return {
      pass: uniq.length === 1 && uniq[0] > 0 && times.length === N,
      writes: N,
      wallMs: wall,
      msPerOp: { p50: +pct(times, 0.5).toFixed(2), p95: +pct(times, 0.95).toFixed(2), p99: +pct(times, 0.99).toFixed(2), max: +Math.max(...times).toFixed(2) },
      blobLengthsDistinct: uniq,
    };
  },

  async s7_versionchange({ ctx, url }) {
    const out = {};
    // 7a: another tab upgrades the DB to a higher version while this tab holds a connection.
    {
      const db = freshDb('s7a');
      const a = await newPage(ctx, url, db);
      const b = await newPage(ctx, url, db);
      await a.evaluate(() => window.qa.cas('vc', null, 'v0'));
      const bump = await b.evaluate((n) => window.qa.bumpVersion(n, 2), db);
      const first = await withTimeout(a.evaluate(() => window.qa.getWithTimeout('vc', 5000)), 15000, '7a-first');
      const second = await withTimeout(a.evaluate(() => window.qa.getWithTimeout('vc', 5000)), 15000, '7a-second');
      const cas = await withTimeout(a.evaluate(() => window.qa.cas('vc', 'v0', 'v1')), 15000, '7a-cas');
      const openV1Probe = await b.evaluate((n) => window.qa.probeOpenV1(n), db);
      out.upgrade = { bump, openV1Probe, first, second, cas, hang: [first, second].some((x) => x.err === 'HANG'), recovered: first.ok === 'v0' && cas.ok === true };
    }
    // 7b: another tab deletes the DB (clear site data). Store must not hang; report what it does.
    {
      const db = freshDb('s7b');
      const a = await newPage(ctx, url, db);
      const b = await newPage(ctx, url, db);
      await a.evaluate(() => window.qa.cas('vc', null, 'v0'));
      const del = await b.evaluate((n) => window.qa.deleteDb(n), db);
      const after = await withTimeout(a.evaluate(() => window.qa.getWithTimeout('vc', 5000)), 15000, '7b');
      const recreate = await a.evaluate(() => window.qa.cas('vc', null, 'fresh'));
      out.deleteDb = { del, after, recreate, hang: after.err === 'HANG' };
    }
    const noHang = !out.upgrade.hang && !out.deleteDb.hang;
    // Policy (same as apps/web/src/lib/idbStore.ts): code that knows schema v1 must never reopen a newer schema, so
    // after another tab upgrades the DB this tab must refuse, without hanging, with the distinct reload diagnostic.
    const DIAG = 'upgraded by a newer version';
    const refusedClearly = [out.upgrade.first, out.upgrade.second, out.upgrade.cas].every(
      (x) => typeof x.err === 'string' && x.err.includes(DIAG),
    );
    return {
      pass: noHang && refusedClearly && !out.upgrade.recovered,
      noHang,
      refusedClearly,
      note: 'refusing a newer schema is intended (fail closed until reload); 7b deleteDb loses all marks (DESIGN.md residual)',
      ...out,
    };
  },

  async s8_quota() {
    return { pass: true, skipped: true, note: 'not exercised: Playwright cannot shrink storage quota portably; no QuotaExceededError path tested' };
  },
};

async function main() {
  const outDir = mkdtempSync(join(tmpdir(), 'gp-browser-qa-'));
  await bundle(outDir);
  const js = readFileSync(join(outDir, 'harness.js'));
  const html = '<!doctype html><meta charset="utf-8"><title>qa</title><script src="/harness.js"></script>';
  const server = createServer((req, res) => {
    if (req.url === '/harness.js') {
      res.writeHead(200, { 'content-type': 'text/javascript' }).end(js);
    } else {
      res.writeHead(200, { 'content-type': 'text/html' }).end(html);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const pw = loadPlaywright();
  const summary = { harness: 'selective-disclosure browser-qa', engines: {} };
  let failed = false;
  for (const name of wanted) {
    const eng = { launched: false, scenarios: {} };
    summary.engines[name] = eng;
    let browser;
    try {
      browser = await pw[name].launch();
    } catch (e) {
      eng.skipped = String(e.message).split('\n')[0];
      continue;
    }
    eng.launched = true;
    eng.version = browser.version();
    for (const [sname, fn] of Object.entries(scenarios)) {
      const ctx = await browser.newContext();
      const t0 = Date.now();
      try {
        const r = await withTimeout(fn({ ctx, url }), 600000, sname);
        eng.scenarios[sname] = { ...r, ms: Date.now() - t0 };
      } catch (e) {
        eng.scenarios[sname] = { pass: false, error: String(e.message ?? e), ms: Date.now() - t0 };
      }
      if (!eng.scenarios[sname].pass) failed = true;
      await ctx.close().catch(() => {});
    }
    await browser.close();
  }
  server.close();
  if (!Object.values(summary.engines).some((e) => e.launched)) failed = true;
  const json = JSON.stringify(summary, null, 2);
  if (args.out) writeFileSync(args.out, json + '\n');
  console.log(json);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(2);
});
