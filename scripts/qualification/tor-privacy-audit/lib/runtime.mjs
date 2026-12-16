// Runtime capture of the built Pages artifact in Chromium with synthetic canary secrets. NOT Tor Browser evidence:
// Chromium is not Tor Browser, there is no Tor network, and Safer/Safest settings are not in play. What it shows is
// what the app's own code does with secrets, URLs, storage and the network in an ordinary browser.
//
// The site is served by scripts/pages/serve-pages.mjs (no security headers, project sub-path like GitHub Pages). Every
// request that leaves the site origin is intercepted: the one RPC host the scenario configures gets a synthetic
// JSON-RPC answer, everything else is aborted and recorded. Nothing reaches a real network.
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { chromium } from '@playwright/test';
import { createPagesServer } from '../../../pages/serve-pages.mjs';
import { findCanaries, flattenValue, needlesFor } from './canary.mjs';
import { dumpStoragePage, initScript } from './runtime-hooks.mjs';

export const SITE_BASE = '/GhostPay/';
const RPC_HOST = 'rpc.canary-audit.invalid';
const EXTERNAL_HOST = 'external-link.canary-audit.invalid';

export function chromiumPath() {
  return [process.env['GHOSTPAY_CHROMIUM'], '/opt/pw-browsers/chromium'].find((p) => typeof p === 'string' && existsSync(p));
}

const listen = (server, host = '127.0.0.1') => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, () => resolve(server.address().port)); });
const close = (server) => new Promise((resolve) => server.close(() => resolve()));

/** Text needles (strings only) per canary for the in-page hooks. */
export function textNeedles(canaries) {
  const table = {};
  for (const [name, value] of Object.entries(canaries)) table[name] = needlesFor(name, value).map((b) => b.toString('latin1')).filter((s) => /^[\x20-\x7e]+$/.test(s));
  return table;
}

const sanitize = (text, canaries) => {
  let t = String(text);
  for (const [name, value] of Object.entries(canaries)) for (const n of needlesFor(name, value)) t = t.split(n.toString('latin1')).join(`[canary:${name}]`);
  return t.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, 160);
};

async function launch() {
  const executablePath = chromiumPath();
  if (executablePath === undefined) throw new Error('no Chromium found: set GHOSTPAY_CHROMIUM or provide /opt/pw-browsers/chromium');
  return chromium.launch({ executablePath, args: ['--no-sandbox'] });
}

/** Registers the request recorder and the synthetic RPC on a context. `state.phase` labels each request. */
async function installNetwork(context, siteOrigin, rec, canaries, state) {
  await context.route('**/*', async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const headers = await req.allHeaders();
    const post = req.postData() ?? '';
    const offSite = u.origin !== siteOrigin;
    const entry = {
      phase: state.phase,
      method: req.method(),
      origin: u.origin,
      path: u.pathname,
      hasQuery: u.search !== '',
      resourceType: req.resourceType(),
      navigation: req.isNavigationRequest(),
      offSite,
      referer: headers['referer'] ?? null,
      urlCanary: findCanaries(`${u.pathname}${u.search}${u.hash}`, canaries),
      headerCanary: findCanaries(Object.entries(headers).filter(([k]) => k !== 'referer').map(([k, v]) => `${k}: ${v}`).join('\n'), canaries),
      postCanary: findCanaries(post, canaries),
      postLength: post.length,
      rpcMethods: [],
      outcome: 'continued',
    };
    rec.push(entry);
    if (!offSite) { await route.continue(); return; }
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, GET, OPTIONS' };
    if (u.hostname === RPC_HOST) {
      if (req.method() === 'OPTIONS') { entry.outcome = 'fulfilled-preflight'; await route.fulfill({ status: 204, headers: cors }); return; }
      let body;
      try { body = JSON.parse(post); } catch { body = {}; }
      const one = (b) => { entry.rpcMethods.push(String(b?.method)); return { jsonrpc: '2.0', id: b?.id ?? 1, result: b?.method === 'eth_chainId' ? '0xaa36a7' : null }; };
      entry.outcome = 'fulfilled-rpc';
      await route.fulfill({ status: 200, headers: { ...cors, 'content-type': 'application/json' }, body: JSON.stringify(Array.isArray(body) ? body.map(one) : one(body)) });
      return;
    }
    if (req.isNavigationRequest()) { entry.outcome = 'fulfilled-external-page'; await route.fulfill({ status: 200, headers: { 'content-type': 'text/html' }, body: '<!doctype html><title>external</title>' }); return; }
    entry.outcome = 'aborted';
    await route.abort('blockedbyclient');
  });
}

function attachObservers(context, page, cap, canaries, state) {
  page.on('console', (m) => cap.console.push({ phase: state.phase, type: m.type(), canary: findCanaries(m.text(), canaries), text: sanitize(m.text(), canaries) }));
  page.on('pageerror', (e) => cap.pageErrors.push({ phase: state.phase, canary: findCanaries(`${e.message}\n${e.stack ?? ''}`, canaries), text: sanitize(e.message, canaries) }));
  page.on('websocket', (ws) => cap.websockets.push({ phase: state.phase, origin: new URL(ws.url()).origin }));
  page.on('popup', () => cap.popups.push({ phase: state.phase }));
  page.on('dialog', (d) => { cap.dialogs.push({ phase: state.phase, type: d.type() }); void d.dismiss(); });
  page.on('download', (d) => cap.downloads.push({ phase: state.phase, name: d.suggestedFilename() }));
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) cap.urls.push({ phase: state.phase, where: 'navigated', canary: findCanaries(f.url(), canaries), hash: new URL(f.url()).hash !== '', query: new URL(f.url()).search !== '' }); });
  context.on('weberror', (e) => cap.pageErrors.push({ phase: state.phase, canary: findCanaries(String(e.error()?.message ?? ''), canaries), text: sanitize(e.error()?.message ?? '', canaries) }));
}

async function readHooks(page) {
  return page.evaluate(() => JSON.parse(JSON.stringify({ calls: window.__gpAudit?.calls ?? {}, listeners: window.__gpAudit?.listeners ?? {}, log: window.__gpAudit?.log ?? [], randoms: window.__gpAudit?.randoms ?? [] })));
}

/** Folds one page load's hook record into the running total (a navigation discards the page-side record). */
function mergeHooks(total, part, phase) {
  for (const [api, c] of Object.entries(part.calls)) {
    const t = total.calls[api] ?? (total.calls[api] = { n: 0, sites: [], detail: [], phases: [] });
    t.n += c.n;
    for (const site of c.sites) if (t.sites.length < 3 && !t.sites.includes(site)) t.sites.push(site);
    for (const d of c.detail) if (t.detail.length < 12) t.detail.push(d);
    if (!t.phases.includes(phase)) t.phases.push(phase);
  }
  for (const [k, n] of Object.entries(part.listeners)) total.listeners[k] = Math.max(total.listeners[k] ?? 0, n);
  total.log.push(...part.log);
  total.randoms.push(...part.randoms);
}

async function snapshotUrl(page, cap, canaries, state, where) {
  const info = await page.evaluate(() => ({ href: location.href, title: document.title, name: window.name, referrer: document.referrer, iframes: document.querySelectorAll('iframe,frame,object,embed').length, historyLength: history.length }));
  const u = new URL(info.href);
  cap.urls.push({
    phase: state.phase, where, hash: u.hash !== '', query: u.search !== '', canary: findCanaries(info.href, canaries),
    titleCanary: findCanaries(info.title, canaries), nameCanary: findCanaries(info.name, canaries), windowName: info.name !== '', referrer: info.referrer !== '', iframes: info.iframes,
  });
}

async function settle(page, ms = 700) { await page.waitForTimeout(ms); }

/** A fresh context load with no interaction: used twice to look for per-install identifiers. */
async function freshLoadDump(browser, siteUrl, siteOrigin, canaries) {
  const context = await browser.newContext();
  const state = { phase: 'fresh-load' };
  const requests = [];
  await installNetwork(context, siteOrigin, requests, canaries, state);
  await context.addInitScript(initScript(textNeedles(canaries)));
  const page = await context.newPage();
  try {
    await page.goto(siteUrl, { waitUntil: 'load' });
    await page.getByRole('navigation', { name: 'Main' }).waitFor({ state: 'visible', timeout: 30_000 });
    await settle(page, 2500);
    return { storage: await page.evaluate(dumpStoragePage), offSite: requests.filter((r) => r.offSite).length };
  } finally { await context.close(); }
}

async function frameTest(browser, siteUrl) {
  const host = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<!doctype html><title>outer</title><iframe id="f" src="${siteUrl}" width="900" height="700"></iframe>`); });
  const port = await listen(host);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`http://localhost:${port}/`);
    const frame = await page.waitForSelector('#f').then((h) => h.contentFrame());
    let rendered = false;
    try { await frame.getByRole('navigation', { name: 'Main' }).waitFor({ state: 'visible', timeout: 15_000 }); rendered = true; } catch { rendered = false; }
    return { crossOriginFramed: true, rendered };
  } finally { await context.close(); await close(host); }
}

/**
 * Runs the scenario. `siteDir` is a built Pages site. Options: `canaries`, `extraScript` (a file name served next to
 * the site and loaded by a planted `<script>`; used only by the runtime mutation controls).
 */
export async function captureRuntime({ siteDir, canaries, scenario = 'full' }) {
  const siteServer = createPagesServer({ siteDir, base: SITE_BASE });
  const port = await listen(siteServer);
  const siteOrigin = `http://127.0.0.1:${port}`;
  const siteUrl = `${siteOrigin}${SITE_BASE}`;
  const browser = await launch();
  const hooksTotal = { calls: {}, listeners: {}, log: [], randoms: [] };
  const cap = { version: browser.version(), siteOrigin: '(loopback)', scenario, requests: [], console: [], pageErrors: [], websockets: [], popups: [], dialogs: [], downloads: [], urls: [], steps: [], hooks: null, storageAfterLoad: null, storageFinal: null, frame: null, externalLink: null, identity: null, errorInjection: null, randoms: [] };
  const state = { phase: 'load' };
  try {
    const context = await browser.newContext();
    await installNetwork(context, siteOrigin, cap.requests, canaries, state);
    await context.addInitScript(initScript(textNeedles(canaries)));
    const page = await context.newPage();
    attachObservers(context, page, cap, canaries, state);
    const collect = async () => { try { mergeHooks(hooksTotal, await readHooks(page), state.phase); await page.evaluate(() => { if (window.__gpAudit) { window.__gpAudit.calls = Object.create(null); window.__gpAudit.randoms.length = 0; } }); } catch { /* page may be navigating */ } };
    const step = async (name, fn) => {
      await collect();
      state.phase = name;
      try { await fn(); cap.steps.push({ name, ok: true }); } catch (e) { cap.steps.push({ name, ok: false, error: sanitize(e instanceof Error ? e.message.split('\n')[0] : String(e), canaries) }); }
      await collect();
      await snapshotUrl(page, cap, canaries, state, 'after-step');
    };
    const nav = page.getByRole('navigation', { name: 'Main' });
    const go = (label) => nav.getByRole('button', { name: label, exact: true }).click({ timeout: 15_000 });

    await step('load', async () => {
      await page.goto(siteUrl, { waitUntil: 'load' });
      await nav.waitFor({ state: 'visible', timeout: 30_000 });
      await settle(page, 2500);
      cap.storageAfterLoad = await page.evaluate(dumpStoragePage);
    });
    if (scenario === 'load-only') { cap.hooks = hooksTotal; cap.storageFinal = await page.evaluate(dumpStoragePage); cap.randoms = hooksTotal.randoms.splice(0); return finish(cap); }

    await step('views', async () => {
      for (const label of ['Home', 'Seller keys', 'Create invoice', 'Pay', 'Scan and receive', 'Sweep', 'Public registry', 'Settings', 'About and privacy']) { await go(label); await settle(page, 450); }
    });

    await step('keys', async () => {
      await go('Seller keys');
      await page.locator('summary', { hasText: /Import existing keys/i }).click();
      await page.getByLabel('Spending private key (64 hex characters)').fill(canaries.spendKey);
      await page.getByLabel('Viewing private key (64 hex characters)').fill(canaries.viewKey);
      await page.getByLabel('Invoice-signing private key (optional)').fill(canaries.signKey);
      await page.getByRole('button', { name: 'Load keys' }).click();
      await settle(page, 1200);
      const phrase = page.getByLabel(/To continue without a backup, type/);
      if (await phrase.count() > 0) { await phrase.fill('continue without backup'); await page.getByRole('button', { name: 'Continue without a backup' }).click(); await settle(page, 600); }
    });

    await step('keystore-download', async () => {
      await go('Seller keys');
      await page.getByLabel('Passphrase (at least 14 characters)').fill(canaries.keystorePass);
      await page.getByLabel('Repeat passphrase').fill(canaries.keystorePass);
      const dl = page.waitForEvent('download', { timeout: 90_000 });
      await page.getByRole('button', { name: 'Download encrypted keystore' }).click();
      await dl;
      await settle(page, 600);
    });

    await step('vault-save', async () => {
      await page.getByLabel('New vault passphrase (14+ characters)').fill(canaries.vaultPass);
      await page.getByLabel('Repeat vault passphrase').fill(canaries.vaultPass);
      await page.getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
      await page.getByText(/Encrypted seller vault saved in this browser/).first().waitFor({ timeout: 90_000 });
    });

    let link = '';
    await step('invoice', async () => {
      await go('Create invoice');
      await page.getByLabel('Chain').selectOption({ label: 'Base Sepolia' });
      await page.getByLabel('Token amount').fill('0.5');
      await page.getByLabel('Item 1 description').fill(canaries.itemDesc);
      await page.getByLabel('Item 1 unit price').fill('50.00');
      await page.getByLabel(/Memo/).fill(canaries.memo);
      await page.getByLabel('Protect the entire invoice with a passphrase').check();
      await page.getByLabel('Invoice passphrase (at least 14 characters)').fill(canaries.invoicePass);
      await page.getByLabel('Repeat invoice passphrase').fill(canaries.invoicePass);
      await page.getByRole('button', { name: 'Create invoice link' }).click();
      const box = page.getByRole('textbox', { name: 'Link', exact: true });
      await box.waitFor({ timeout: 90_000 });
      link = await box.inputValue();
    });

    await step('settings-rpc', async () => {
      await go('Settings');
      await page.getByLabel('Ethereum Sepolia RPC URL', { exact: true }).fill(`https://${RPC_HOST}/v2/${canaries.rpcKey}`);
      await page.getByLabel('Relayer URL (optional)', { exact: true }).fill(`https://${RPC_HOST}/relay/${canaries.relayerToken}`);
      await page.getByRole('button', { name: 'Test Ethereum Sepolia' }).click();
      await settle(page, 1500);
      await page.getByRole('button', { name: 'Save settings' }).click();
      await settle(page, 800);
    });

    await step('open-invoice', async () => {
      if (link === '') throw new Error('no invoice link was created');
      await page.goto(new URL(link).hash === '' ? link : `${siteUrl}${new URL(link).hash}`, { waitUntil: 'load' });
      await nav.waitFor({ state: 'visible', timeout: 30_000 });
      await settle(page, 1500);
      const pass = page.getByLabel('Invoice passphrase');
      if (await pass.count() > 0) {
        await pass.fill(canaries.invoicePass);
        await page.getByRole('button', { name: 'Open invoice' }).click();
        await page.getByRole('heading', { name: 'Review payment' }).waitFor({ timeout: 90_000 });
      }
      await settle(page, 1200);
    });

    await step('hostile-input', async () => {
      await go('Seller keys');
      await page.getByLabel('Spending private key (64 hex characters)').fill(`${canaries.spendKey.slice(0, 40)}zz`).catch(() => undefined);
      await go('Settings');
      await page.getByLabel('Base Sepolia RPC URL', { exact: true }).fill(`https://user:${canaries.rpcKey}@${RPC_HOST}/`);
      await page.getByRole('button', { name: 'Save settings' }).click();
      await settle(page, 800);
    });

    await step('error-injection', async () => {
      const before = cap.requests.length;
      await page.evaluate(([a, b]) => {
        window.dispatchEvent(new ErrorEvent('error', { message: `synthetic error ${a}`, error: new Error(`synthetic ${a}`) }));
        Promise.reject(new Error(`synthetic rejection ${b}`));
        try { reportError(new Error(`synthetic reportError ${a}`)); } catch { /* ignore */ }
      }, [canaries.memo, canaries.invoicePass]);
      await settle(page, 1500);
      cap.errorInjection = { requestsDuring: cap.requests.length - before };
    });

    await step('external-link', async () => {
      await page.goto(`${siteUrl}help.html`, { waitUntil: 'load' });
      const before = cap.requests.length;
      await page.locator('a[href^="https://eips.ethereum.org"]').first().click({ noWaitAfter: true });
      await settle(page, 1200);
      const ext = cap.requests.slice(before).find((r) => r.offSite && r.navigation);
      cap.externalLink = { requested: ext !== undefined, referer: ext?.referer ?? null, origin: ext?.origin ?? null };
    });

    await step('reload', async () => {
      await page.goto(siteUrl, { waitUntil: 'load' });
      await nav.waitFor({ state: 'visible', timeout: 30_000 });
      await settle(page, 1500);
    });

    cap.hooks = hooksTotal;
    cap.storageFinal = await page.evaluate(dumpStoragePage);
    cap.randoms = hooksTotal.randoms.splice(0);
    await context.close();

    const a = await freshLoadDump(browser, siteUrl, siteOrigin, canaries);
    const b = await freshLoadDump(browser, siteUrl, siteOrigin, canaries);
    cap.identity = { a: a.storage, b: b.storage, offSiteA: a.offSite, offSiteB: b.offSite };
    cap.frame = await frameTest(browser, siteUrl);
    return finish(cap);
  } finally {
    await browser.close();
    await close(siteServer);
  }
}

function finish(cap) { return cap; }

export { RPC_HOST, EXTERNAL_HOST, flattenValue };
