#!/usr/bin/env node
// P04 offline browser qualification (Chromium only). Usage: node packages/encrypted-offline-invoices/browser/qualify.mjs
// Builds the harness bundle with vite into a non-committed dir, serves it from a Playwright route handler on a fake
// origin (no real network), runs window.runP04() in desktop / offline / throttled-mobile-emulation passes, writes
// browser/RESULTS.md and exits non-zero on any failed assertion.
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import {
  createInvoice,
  encodeFragment,
  invoiceDigest,
  openFragment,
  signInvoice,
} from '@ghostpay/invoice-schema';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const require = createRequire(import.meta.url);
// The repo-resolved playwright may expect a newer Chromium build than the one preinstalled (PLAYWRIGHT_BROWSERS_PATH).
// Fall back to the globally installed playwright whose browser revision is present. Nothing is installed.
const PW_CANDIDATES = [
  process.env.P04_PLAYWRIGHT,
  'playwright',
  '/opt/node22/lib/node_modules/playwright',
].filter(Boolean);
let pw,
  browser,
  pwNote = '';
for (const cand of PW_CANDIDATES) {
  try {
    const m = require(cand);
    browser = await m.chromium.launch();
    pw = m;
    pwNote = `playwright module: ${cand} (${require(path.join(path.dirname(require.resolve(cand)), 'package.json')).version})`;
    break;
  } catch (e) {
    pwNote += `[${cand} unusable: ${String(e.message).split('\n')[0]}] `;
  }
}
if (!browser) {
  console.error(pwNote);
  process.exit(2);
}
const { devices } = pw;

const SCRATCH = '/tmp/claude-0/-home-user-GhostPay/e2e42b35-b0db-59f5-8417-2890362f650c/scratchpad';
const outDir =
  process.env.P04_OUT_DIR ?? path.join(existsSync(SCRATCH) ? SCRATCH : os.tmpdir(), 'browser-out');
process.env.P04_OUT_DIR = outDir;
mkdirSync(outDir, { recursive: true });

const ORIGIN = 'https://p04.harness.test';
const HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>P04 harness</title></head><body><script src="/harness.js"></script></body></html>`;
const BASE = `${ORIGIN}/app/`;

// ---------- build ----------
await build({ configFile: path.join(here, 'vite.config.mjs') });
const bundle = readFileSync(path.join(outDir, 'harness.js'));

// ---------- Node-side legacy envelopes (fiat_quote, signer key 7) ----------
const key = (n) => {
  const k = new Uint8Array(32);
  k[31] = n;
  return k;
};
const pub = (n) => bytesToHex(secp256k1.getPublicKey(key(n), true));
const nowS = Math.floor(Date.now() / 1000);
const legacyInvoice = createInvoice({
  chainId: 8453,
  metaAddress: `st:eth:0x${pub(3)}${pub(4)}`,
  fiat: { currency: 'USD', minorUnits: '12345' },
  token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
  amountPolicy: { mode: 'fiat_quote' },
  quote: { source: 'chainlink:usdc-usd', timestamp: nowS, expiresAt: nowS + 600, maxSlippageBps: 50 },
  expiresAt: nowS + 3600,
  lineItems: [
    { description: 'Consulting, 2 hours', quantity: '2', unitMinorUnits: '5000' },
    { description: 'Café — état', quantity: '1', unitMinorUnits: '2000' },
  ],
  tax: { rateBps: 500, minorUnits: '345' },
  feePolicy: 'seller_pays',
  memo: 'Thanks! Ref #42',
  signer: pub(7),
});
const signed = signInvoice(legacyInvoice, key(7));
const nodeDigest = `keccak256:${bytesToHex(invoiceDigest(legacyInvoice))}`;
const LEG_PASS = 'legacy passphrase 123';
const legacy = [];
for (const [label, opts] of [
  ['plain', {}],
  ['encrypted', { encrypt: true }],
  ['passphrase', { passphrase: LEG_PASS, scryptN: 1 << 15 }],
]) {
  const frag = await encodeFragment(signed, opts);
  legacy.push({
    label,
    text: BASE + frag,
    passphrase: opts.passphrase ?? null,
    canonicalDigest: nodeDigest,
    memo: 'Thanks! Ref #42',
  });
}

// ---------- browser passes ----------
const chromiumVersion = browser.version();
const passes = [];

async function runPass(name, { deviceName, throttle, offline, reps }) {
  const ctxOpts = deviceName ? { ...devices[deviceName] } : { viewport: { width: 1280, height: 800 } };
  const context = await browser.newContext(ctxOpts);
  const page = await context.newPage();
  const requests = [];
  page.on('request', (r) =>
    requests.push({
      method: r.method(),
      url: r.url(),
      type: r.resourceType(),
      isNav: r.isNavigationRequest(),
    }),
  );
  const framenav = [];
  page.on('framenavigated', (f) => framenav.push(f.url()));
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await context.route('**/*', async (route) => {
    const u = new URL(route.request().url());
    if (u.origin === ORIGIN && (u.pathname === '/' || u.pathname === '/index.html'))
      return route.fulfill({ status: 200, contentType: 'text/html', body: HTML });
    if (u.origin === ORIGIN && u.pathname === '/harness.js')
      return route.fulfill({ status: 200, contentType: 'text/javascript', body: bundle });
    return route.abort('blockedbyclient');
  });
  await page.goto(`${ORIGIN}/`);
  await page.waitForFunction('window.__p04ready === true');
  const secure = await page.evaluate(() => ({
    secure: isSecureContext,
    subtle: !!crypto.subtle,
    referrer: document.referrer,
    href: location.href,
  }));
  let cdp;
  if (throttle) {
    cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
  }
  if (offline) await context.setOffline(true);
  const loadReqs = requests.length;
  const t0 = Date.now();
  const report = await page.evaluate((o) => window.runP04(o), { reps, legacy });
  const wallMs = Date.now() - t0;
  const afterLoad = requests.slice(loadReqs);
  const allowed = new Set([`${ORIGIN}/`, `${ORIGIN}/harness.js`]);
  const unexpected = requests.filter((r) => !allowed.has(r.url));
  const extra = (id, pass, detail, na = false) => report.checks.push({ id, pass, detail, na });
  extra(
    'network:only-harness-document-and-bundle',
    unexpected.length === 0 && requests.length === 2,
    `requests=${requests.length} unexpected=${unexpected.map((r) => r.url).join(',') || 'none'}`,
  );
  extra('network:zero-requests-during-runP04', afterLoad.length === 0, `${afterLoad.length}`);
  extra('navigation:single-frame-navigation', framenav.length === 1, framenav.join(' | '));
  // Not evidence about referrer leakage: the harness never navigates. Reported as N/A, fails only if non-empty.
  extra(
    'navigation:document-referrer-empty',
    secure.referrer === '',
    `document.referrer=${JSON.stringify(secure.referrer)}`,
    true,
  );
  extra('env:secure-context+subtle', secure.secure && secure.subtle, JSON.stringify(secure));
  extra('page:no-uncaught-errors', pageErrors.length === 0, pageErrors.join(' | ') || 'none');
  // Cross-runtime interop, reverse direction: envelopes produced in Chromium opened in Node.
  for (const e of report.interop) {
    try {
      const frag = e.text.slice(e.text.indexOf('#gpi='));
      const res = await openFragment(frag, e.passphrase ? { passphrase: e.passphrase } : {});
      const d =
        res.status === 'ok'
          ? `keccak256:${bytesToHex(invoiceDigest(res.parsed.invoice))}`
          : `status:${res.status}`;
      extra(
        `interop-chromium-to-node:${e.protection}`,
        d === e.canonicalDigest && (e.memo === null || res.parsed.invoice.memo === e.memo),
        d.slice(0, 24),
      );
    } catch (err) {
      extra(`interop-chromium-to-node:${e.protection}`, false, String(err?.code ?? err));
    }
  }
  report.pass = report.checks.every((c) => c.pass);
  const result = {
    name,
    deviceName: deviceName ?? 'Desktop Chrome 1280x800 (no emulation)',
    throttle: throttle ?? 1,
    offline: !!offline,
    wallMs,
    requests,
    report,
    userAgent: report.userAgent,
  };
  await context.close();
  return result;
}

passes.push(await runPass('desktop-online-after-load', { reps: 3 }));
passes.push(await runPass('desktop-offline', { offline: true, reps: 1 }));
passes.push(
  await runPass('mobile-emulated-pixel7-cpu4x-offline', {
    deviceName: 'Pixel 7',
    throttle: 4,
    offline: true,
    reps: 3,
  }),
);
await browser.close();

// ---------- RESULTS.md ----------
const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo }).toString().trim();
const dirty =
  execFileSync(
    'git',
    ['status', '--porcelain', '--', 'packages/encrypted-offline-invoices/src', 'packages/invoice-schema/src'],
    { cwd: repo },
  )
    .toString()
    .trim() !== '';
const date = new Date().toISOString();
const allIds = [
  ...new Set(passes.flatMap((p) => p.report.checks.map((c) => c.id.replace(/^timing:.*/, 'timing:*')))),
];
const get = (p, id) => p.report.checks.find((c) => c.id === id);
const cell = (c) =>
  c ? (c.pass ? (c.na ? 'N/A (no navigation)' : 'PASS') : `**FAIL** (${String(c.detail).replace(/\|/g, '/')})`) : 'n/a';
let md = `# P04 browser qualification results (Chromium only)\n\n`;
md += `- Date: ${date}\n- Chromium version (browser.version()): ${chromiumVersion}\n- Commit: ${commit}${dirty ? ' (src dirty in working tree)' : ''}\n`;
md += `- Command: \`node packages/encrypted-offline-invoices/browser/qualify.mjs\` (bundle built with vite into a non-committed dir; served via Playwright route handler on ${ORIGIN}/, no real network)\n`;
md += `- Overall: **${passes.every((p) => p.report.pass) ? 'PASS' : 'FAIL'}**\n`;
md += `- Checks per pass: ${passes.map((p) => `${p.name} ${p.report.checks.length}`).join(', ')} (rows marked N/A are recorded, not evidence)\n\n`;
md += `> Mobile rows are **Playwright device emulation (Pixel 7 profile) plus CDP CPU throttling 4x on desktop hardware**. This is NOT a physical device: real phone CPU, thermal throttling, memory pressure, OS-level background kill and mobile browser differences are not measured.\n\n`;
md += `## Per-check results\n\n| Check | ${passes.map((p) => p.name).join(' | ')} |\n|---|${passes.map(() => '---').join('|')}|\n`;
for (const id of allIds) {
  if (id === 'timing:*') {
    const rows = passes.map((p) => p.report.checks.filter((c) => c.id.startsWith('timing:')));
    md += `| timing:* (each protection/N succeeds within 30 s) | ${rows.map((r) => (r.every((c) => c.pass) ? `PASS (${r.length})` : '**FAIL**')).join(' | ')} |\n`;
  } else md += `| ${id} | ${passes.map((p) => cell(get(p, id))).join(' | ')} |\n`;
}
md += `\n## Timings (median of N reps, ms; prepare = sign+encode(+scrypt), open = decode+decrypt+verify(+scrypt))\n\n`;
md += `| Protection | scrypt N | Desktop prepare | Desktop open | Mobile-emu(4x) prepare | Mobile-emu(4x) open | Mobile max (prep/open) |\n|---|---|---|---|---|---|---|\n`;
const dT = passes[0].report.timings,
  mT = passes[2].report.timings;
dT.forEach((d, i) => {
  const m = mT[i];
  md += `| ${d.protection} | ${d.scryptN ? `2^${Math.log2(d.scryptN)}` : 'n/a'} | ${d.prepareMedianMs} | ${d.openMedianMs} | ${m.prepareMedianMs} | ${m.openMedianMs} | ${m.prepareMaxMs}/${m.openMaxMs} |\n`;
});
md += `\nReps: desktop ${dT[0].reps}, mobile-emu ${mT[0].reps}. The 30 s operation budget is a pass/fail bound; all other numbers are measurements.\n`;
const mb = (v) => (v == null ? 'n/a' : `${(v / 1048576).toFixed(1)} MB`);
md += `\n## JS heap (\`performance.memory\`, Chromium-only, coarse)\n\n| Pass | performance.memory available | usedJSHeap at end | totalJSHeap | peak during timing loops (last timing row) |\n|---|---|---|---|---|\n`;
for (const p of passes)
  md += `| ${p.name} | ${p.report.hasPerformanceMemory} | ${mb(p.report.heapUsedBytes)} | ${mb(p.report.heapTotalBytes)} | ${mb(p.report.timings.at(-1)?.heapPeakBytes ?? null)} |\n`;
md += `\n## Request log summary\n\n| Pass | Total requests | Document+bundle | Others | During runP04 (after load${''}) | location.href after |\n|---|---|---|---|---|---|\n`;
for (const p of passes) {
  const others = p.requests.filter((r) => r.url !== `${ORIGIN}/` && r.url !== `${ORIGIN}/harness.js`);
  md += `| ${p.name} | ${p.requests.length} | ${p.requests.length - others.length} | ${others.length} | ${get(p, 'network:zero-requests-during-runP04')?.detail} | ${p.report.hrefAfter} |\n`;
}
md += `\nRequests observed (desktop pass): ${passes[0].requests.map((r) => `${r.method} ${r.url} [${r.type}]`).join('; ')}\n`;
md += `\nNo navigation occurs: the envelope is only passed to the provider in memory; \`location.href\`, \`location.hash\` and \`history.length\` are asserted unchanged, so \`document.referrer\` handling is N/A.\n`;
md += `\n## Legacy interop (Node WebCrypto/scrypt <-> Chromium)\n\nNode-produced \`fiat_quote\` envelopes (plain, encrypted, passphrase scrypt 2^15, signer key 7) are opened in the page and must match Node's canonicalDigest (\`${nodeDigest.slice(0, 30)}...\`); envelopes produced in the page by the P04 provider (none, bearer-key, separate-secret) are opened in Node via invoice-schema \`openFragment\` and compared. See \`legacy:*\` and \`interop-chromium-to-node:*\` rows above.\n`;
md += `\n## Not covered (BLOCKED)\n\n| Target | Status | Reason |\n|---|---|---|\n`;
md += `| Firefox | BLOCKED | Not installed in this environment; installing browsers is out of scope (no \`playwright install\`). |\n`;
md += `| WebKit / Safari | BLOCKED | Not installed in this environment; installing browsers is out of scope. |\n`;
md += `| Physical devices (iOS Safari, Android Chrome, low-end phones) | BLOCKED | No hardware available; Playwright emulation and CDP CPU throttling are not a physical device. |\n`;
md += `\n## Environment notes\n\n${pwNote}\n\nUser agents: ${[...new Set(passes.map((p) => p.userAgent))].join(' ; ')}\n`;
writeFileSync(path.join(here, 'RESULTS.md'), md);

const failed = passes.flatMap((p) =>
  p.report.checks.filter((c) => !c.pass).map((c) => `${p.name}: ${c.id} (${c.detail})`),
);
console.log(
  JSON.stringify(
    {
      chromium: chromiumVersion,
      commit,
      passes: passes.map((p) => ({
        name: p.name,
        pass: p.report.pass,
        checks: p.report.checks.length,
        failed: p.report.checks.filter((c) => !c.pass).length,
        wallMs: p.wallMs,
        requests: p.requests.length,
      })),
      timingsDesktop: dT,
      timingsMobile: mT,
      failed,
    },
    null,
    2,
  ),
);
process.exit(failed.length === 0 ? 0 : 1);
