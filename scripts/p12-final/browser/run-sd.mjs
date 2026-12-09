// Serves out/ on a free localhost port and drives headless Chromium with two independent contexts.
import http from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '/home/user/GhostPay/node_modules/playwright-core/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SEED = process.env.SD_SEED ?? 'p12-m8-sd-seed-1';
const exe = process.env.GHOSTPAY_CHROMIUM ?? '/opt/pw-browsers/chromium';
const js = readFileSync(path.join(here, 'out/sd-harness.js'));
const server = http.createServer((req, res) => {
  if (req.url === '/sd-harness.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); res.end(js); return; }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><meta charset=utf-8><title>sd</title><script type="module" src="/sd-harness.js"></script>');
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox'] });
const version = browser.version();
const results = [];
const external = [];
const t0 = Date.now();
const envelopesByCtx = [];
// ctxA2 repeats ctxA's seed in a third, independent context for the determinism check below.
for (const label of ['ctxA', 'ctxB', 'ctxA2']) {
  const ctx = await browser.newContext(); // separate context = separate storage/origin state
  const page = await ctx.newPage();
  page.on('request', (r) => { if (!r.url().startsWith(origin) && !r.url().startsWith('data:')) external.push(r.url()); });
  const errs = [];
  page.on('pageerror', (e) => errs.push(String(e)));
  await page.goto(origin + '/');
  await page.waitForFunction(() => window.__sdReady === true, null, { timeout: 15000 });
  // ctxB uses a different seed so keys differ; ctxA2 reuses ctxA's seed to check determinism.
  const r = await page.evaluate(([l, s]) => window.runSdScenarios(l, s), [label, label === 'ctxB' ? `${SEED}-b` : SEED]);
  r.pageErrors = errs;
  results.push(r);
  await ctx.close();
}
await browser.close();
server.close();
// Determinism: same seed in two separate contexts must give identical verification outcomes for every case, and
// identical envelope digests where the issuer is deterministic. Digest equality is reported per statement, not assumed.
const outcome = (c) => JSON.stringify([c.name, c.expect, c.actual, c.pass, c.reasonIs ?? null]);
const [rA, rB, rA2] = results;
const outcomesIdentical = rA.cases.length === rA2.cases.length && rA.cases.every((c, i) => outcome(c) === outcome(rA2.cases[i]));
const digestsEqual = Object.fromEntries(rA.cases.filter((c) => c.envelopeSha256_16 !== undefined).map((c, i) => [c.name, c.envelopeSha256_16 === rA2.cases.find((x) => x.name === c.name)?.envelopeSha256_16]));
const crossSeedOutcomesSame = rA.cases.length === rB.cases.length && rA.cases.every((c, i) => c.name === rB.cases[i].name && c.pass === rB.cases[i].pass);
const determinism = { sameSeedOutcomesIdentical: outcomesIdentical, sameSeedEnvelopeDigestsEqual: digestsEqual, differentSeedPassPatternSame: crossSeedOutcomesSame };
const summary = {
  determinism,
  chromium: version, seedA: SEED, seedB: `${SEED}-b`, seedA2: SEED, durationMs: Date.now() - t0, externalRequests: external,
  contexts: results.map((r) => ({ label: r.label, counts: r.counts, pass: r.pass, pageErrors: r.pageErrors, userAgent: r.userAgent })),
  failures: results.flatMap((r) => r.cases.filter((c) => !c.pass).map((c) => ({ ctx: r.label, ...c }))),
  cases: results[0].cases.map((c) => ({ name: c.name, expect: c.expect, actual: c.actual?.status ?? c.actual, reason: c.actual?.reason ?? c.actual?.detail?.reason ?? c.reasonIs ?? null, pass: c.pass })),
};
const outFile = path.join(here, '../../../docs/agent-results/p12-final/m8/step3-sd-browser.json');
writeFileSync(outFile, JSON.stringify(summary, null, 1));
console.log(JSON.stringify({ chromium: summary.chromium, durationMs: summary.durationMs, external: external.length, contexts: summary.contexts, failures: summary.failures.length }, null, 1));
console.log('determinism', JSON.stringify(determinism));
const failed = summary.failures.length > 0 || external.length > 0 || results.some((r) => r.pageErrors.length > 0) || !outcomesIdentical || !crossSeedOutcomesSame;
if (failed) process.exitCode = 1;
for (const f of summary.failures) console.log('FAIL', JSON.stringify(f).slice(0, 600));
