// Qualification cases for the GhostPay lean Pages artifact in Tor Browser. Each case returns {status, evidence, reason}.
// Statuses: PASS | FAIL | BLOCKED | NOT RUN | NOT APPLICABLE. A FAIL is an app (or compatibility) result; an exception that
// is not a UI expectation is BLOCKED with the exact error. Synthetic data only; typed secrets are never put in evidence.
import fs from 'node:fs';
import path from 'node:path';
import { classifySocks, appViolation, listFiles, waitForNewFile, sha256File, trunc } from './util.mjs';

export const PASSPHRASE = 'torqa synthetic passphrase violet comet'; // synthetic, test-only; redacted from all output
export const LEAN_NAV = ['Home', 'Seller keys', 'Create invoice', 'Pay', 'Scan and receive', 'Sweep', 'Public registry', 'Settings', 'About and privacy'];
export class Blocked extends Error {}
const pass = (evidence, reason = '') => ({ status: 'PASS', evidence, reason });
const fail = (evidence, reason) => ({ status: 'FAIL', evidence, reason });
const na = (reason) => ({ status: 'NOT APPLICABLE', evidence: {}, reason });
const blocked = (reason, evidence = {}) => ({ status: 'BLOCKED', evidence, reason });

/** Snapshot helpers: app-isolated SOCKS records and static requests after a mark. */
export const mark = (ctx) => ({ so: ctx.so.records.length, st: ctx.st.requests.length });
export function since(ctx, m) {
  const socks = ctx.so.records.slice(m.so);
  const app = socks.filter((r) => classifySocks(r, [ctx.onion]) === 'app');
  // appViolations covers every record (not only app-keyed ones): an 'other' first-party key fails closed.
  return { app, appViolations: socks.filter((r) => appViolation(r, ctx.onion)), browserInternal: socks.filter((r) => classifySocks(r, [ctx.onion]) === 'browser-internal'), staticReqs: ctx.st.requests.slice(m.st) };
}
const brief = (r) => `${r.host}:${r.port}[${r.decision}]`;

async function openApp(ctx, p = '/') {
  await ctx.wd.url(`http://${ctx.onion}${p}`);
  await ctx.P.waitFor(`document.querySelector('nav button')`, { timeoutMs: 30000, what: 'app nav rendered' });
}
/** Opens the collapsed "Scan an invoice QR or open a request file" panel on Pay if it is not already open. */
async function openScanPanel(ctx) {
  const opened = await ctx.P.run(`const s=[...document.querySelectorAll('summary')].find(x=>norm(x.textContent).startsWith('Scan an invoice QR or open a request file')); if(!s) return null; const d=s.closest('details'); if(d && !d.open) s.click(); return !d || d.open`);
  if (opened === null) throw new Error('scan panel summary not found');
  await ctx.P.waitFor(`(()=>{const s=[...document.querySelectorAll('summary')].find(x=>norm(x.textContent).startsWith('Scan an invoice QR or open a request file')); const d=s&&s.closest('details'); return !d||d.open})()`, { what: 'scan panel open' });
  await ctx.P.sleep(300);
}
async function waitStatus(ctx, texts, ms = 60000) {
  await ctx.P.waitFor(`arguments[0].some(t=>norm(document.body.innerText).includes(t))`, { args: [texts], timeoutMs: ms, what: `one of: ${texts.join(' | ')}` });
}
/** Seller keys: generate synthetic keys and accept the typed waiver (so a backup is not required to continue). */
export async function generateKeys(ctx) {
  const { P } = ctx;
  await P.nav('Seller keys'); await P.click('Generate new keys');
  await P.fill('To continue without a backup, type', 'continue without backup', { exact: false });
  await P.click('Continue without a backup');
  await P.waitFor(`[...document.querySelectorAll('code')].some(c=>/^st:eth:0x/.test(c.textContent))`, { timeoutMs: 30000, what: 'meta-address shown' });
  return ctx.wd.execute(`return [...document.querySelectorAll('code')].find(c=>/^st:eth:0x/.test(c.textContent)).textContent`);
}
async function createInvoice(ctx, description = 'Torqa synthetic service') {
  const { P } = ctx;
  await P.nav('Create invoice');
  await P.select('Chain', 'Base Sepolia'); await P.fill('Token amount', '0.5');
  await P.fill('Item 1 description', description); await P.fill('Item 1 unit price', '50.00');
  await P.click('Create invoice link'); await P.waitFor(`ctl('Link',true)`, { what: 'invoice link box' });
  return P.value('Link');
}

export async function caseLoad(ctx) {
  const m = mark(ctx); const pages = {};
  for (const p of ['/', '/index.html', '/help.html', '/privacy.html']) {
    await ctx.wd.url(`http://${ctx.onion}${p}`);
    await ctx.P.waitFor(`document.readyState==='complete' && document.body && document.body.innerText.length>20`, { timeoutMs: 30000, what: `${p} rendered` });
    pages[p] = await ctx.wd.execute(`return {title:document.title, textLen:document.body.innerText.length, secure:isSecureContext, wasm:typeof WebAssembly, subtle:!!(crypto&&crypto.subtle), nav:document.querySelectorAll('nav button').length}`);
  }
  await openApp(ctx, '/');
  const d = since(ctx, m);
  const notOk = d.staticReqs.filter((r) => r.status !== 200);
  const ev = { pages, staticStatuses: d.staticReqs.map((r) => `${r.method} ${r.path} ${r.status}`), navButtons: pages['/'].nav };
  if (pages['/'].nav !== LEAN_NAV.length) return fail(ev, `expected ${LEAN_NAV.length} nav buttons, saw ${pages['/'].nav}`);
  if (notOk.length) return fail(ev, `non-200 static responses: ${notOk.map((r) => r.path).join(', ')}`);
  return pass(ev, `secureContext=${pages['/'].secure} subtle=${pages['/'].subtle} wasm=${pages['/'].wasm}`);
}

export async function caseAssets(ctx) {
  await ctx.wd.url(`http://${ctx.onion}/`); await ctx.P.waitFor(`document.querySelector('nav button')`, { timeoutMs: 30000 });
  await ctx.P.sleep(1500);
  const entries = await ctx.wd.execute(`return performance.getEntriesByType('resource').map(e=>({n:e.name,t:e.initiatorType}))`);
  const origin = `http://${ctx.onion}`;
  const foreign = entries.filter((e) => !e.n.startsWith(`${origin}/`) && !e.n.startsWith('data:') && !e.n.startsWith('blob:'));
  const kinds = {}; for (const e of entries) kinds[e.t] = (kinds[e.t] ?? 0) + 1;
  const appRecs = ctx.so.records.filter((r) => classifySocks(r, [ctx.onion]) === 'app');
  const bad = ctx.so.records.filter((r) => appViolation(r, ctx.onion));
  const staticHosts = [...new Set(ctx.st.requests.map((r) => r.host))];
  const ev = { resourceEntries: entries.length, byInitiator: kinds, foreignResources: foreign.map((e) => trunc(e.n, 120)), appSocksTotal: appRecs.length, appSocksNonOrigin: bad.map(brief), staticHosts };
  if (foreign.length || bad.length || staticHosts.some((h) => h !== `${ctx.onion}`)) return fail(ev, 'a resource or connection left the onion origin');
  return pass(ev, 'all subresources same-origin; every app-isolated SOCKS connect targeted the onion origin on port 80');
}

export async function caseNav(ctx) {
  const m = mark(ctx); await openApp(ctx); const seen = [];
  for (const label of LEAN_NAV) {
    await ctx.P.nav(label); await ctx.P.sleep(400);
    const v = await ctx.wd.execute(`const m=document.querySelector('main'); return {h:[...m.querySelectorAll('h1,h2')].map(h=>h.textContent.trim()).slice(0,2), alerts:[...m.querySelectorAll('[role=alert]')].map(a=>a.textContent.trim().slice(0,120))}`);
    seen.push({ label, ...v });
  }
  const d = since(ctx, m);
  const ev = { views: seen, appSocksViolations: d.appViolations.map(brief), staticRequests: d.staticReqs.length };
  const broken = seen.filter((s) => s.alerts.length);
  if (d.appViolations.length) return fail(ev, 'app connected beyond the onion origin during navigation');
  if (broken.length) return fail(ev, `views showed alerts: ${broken.map((b) => b.label).join(', ')}`);
  return pass(ev, `${seen.length} lean views reachable`);
}

/** TB-INVOICE + TB-QR in one flow (they share the generated invoice). Stores link/files in ctx.state. */
export async function caseInvoiceAndQr(ctx) {
  const { P, wd } = ctx; const m = mark(ctx);
  await openApp(ctx);
  ctx.state.meta = await generateKeys(ctx);
  const link = await createInvoice(ctx);
  ctx.state.link = link;
  const linkOk = link.startsWith(`http://${ctx.onion}/#gpi=v1.`);
  await P.click('Copy link'); await P.sleep(600);
  const copied = await P.hasText('Copied');
  const files = {};
  for (const [btnName, key] of [['Download invoice link (.txt)', 'linkTxt'], ['Download payment request', 'request']]) {
    const before = listFiles(ctx.tb.downloadDir);
    await P.click(btnName);
    const f = await waitForNewFile(ctx.tb.downloadDir, before, 20000);
    files[key] = { name: path.basename(f), bytes: fs.statSync(f).size, sha256: sha256File(f) };
    ctx.state[`${key}Path`] = f;
  }
  const reqText = fs.readFileSync(ctx.state.requestPath, 'utf8');
  let reqFormat = null; try { const j = JSON.parse(reqText); reqFormat = { format: j.format, version: j.version, fragmentMatchesLink: j.fragment === new URL(link).hash }; } catch { reqFormat = 'not-json'; }
  const d = since(ctx, m);
  const inv = { linkOnOnionOrigin: linkOk, linkLength: link.length, copyFeedbackShown: copied, files, requestFile: reqFormat, appSocksViolations: d.appViolations.map(brief) };
  let invoice;
  if (!linkOk || reqFormat === 'not-json' || reqFormat.fragmentMatchesLink !== true) invoice = fail(inv, 'invoice link or request file malformed');
  else if (d.appViolations.length) invoice = fail(inv, 'off-origin app connection while creating the invoice');
  else invoice = pass(inv, 'invoice link created, copied (button feedback) and exported as .txt and payment-request file');
  // QR
  const qr = await wd.execute(`const m=document.querySelector('main'); const svgs=[...m.querySelectorAll('svg')].filter(s=>s.getBoundingClientRect().width>40); const cv=[...m.querySelectorAll('canvas,img')].filter(s=>s.getBoundingClientRect().width>40); return {svg:svgs.length, canvasOrImg:cv.length, sizes:svgs.slice(0,2).map(s=>Math.round(s.getBoundingClientRect().width)), rects:svgs.slice(0,1).map(s=>s.querySelectorAll('rect,path').length)}`);
  ctx.state.qr = qr;
  const qrRes = qr.svg + qr.canvasOrImg > 0 ? pass(qr, 'QR drawn locally in the page (inline SVG)') : fail(qr, 'no QR graphic rendered');
  return { invoice, qr: qrRes };
}

export async function caseImport(ctx) {
  const { P, wd } = ctx; const m = mark(ctx);
  if (!ctx.state.requestPath) return blocked('no payment-request file from TB-INVOICE');
  await openApp(ctx);
  await P.nav('Pay');
  await openScanPanel(ctx);
  await P.attach('Payment request file', ctx.state.requestPath);
  await waitStatus(ctx, ['Review request file', 'Open request file'], 30000);
  const preview = await P.mainText();
  await P.click('Open request file');
  await P.waitFor(`[...document.querySelectorAll('main h2,main h3')].some(h=>/Review payment/.test(h.textContent))`, { timeoutMs: 30000, what: 'Review payment heading' });
  const review = await P.mainText();
  const d = since(ctx, m);
  const ev = { previewHadReview: /Review request file|Open request file/.test(preview), reviewShowsDescription: review.includes('Torqa synthetic service'), reviewShowsSignatureOk: /signature/i.test(review), noRpcNotice: /RPC|endpoint/i.test(review) ? trunc((review.match(/[^.]*\b(RPC|endpoint)\b[^.]*\./i) ?? [''])[0], 200) : null, appSocksViolations: d.appViolations.map(brief) };
  ev.paymentGate = trunc((review.match(/✖ This payment cannot proceed[^.]*\./) ?? [''])[0], 200) || null;
  ev.hostingOriginWarning = trunc((review.match(/Payments are disabled because this site does not match[^.]*\./) ?? [''])[0], 200) || null;
  // paste-link path (forget the file-imported invoice first)
  await P.click('Forget this invoice'); await P.sleep(500);
  await P.fill('Paste an invoice link', ctx.state.link, { exact: false });
  await P.click('Read invoice');
  await P.waitFor(`[...document.querySelectorAll('main h2,main h3')].some(h=>/Review payment/.test(h.textContent))`, { timeoutMs: 30000, what: 'Review payment (pasted link)' });
  ev.pastedLinkReviewed = true; ev.appSocksViolationsAfterPaste = since(ctx, m).appViolations.map(brief);
  if (!ev.reviewShowsDescription) return fail(ev, 'imported request did not show the invoice description');
  if (ev.appSocksViolations.length || ev.appSocksViolationsAfterPaste.length) return fail(ev, 'off-origin app connection during import');
  return pass(ev, 'payment-request file and pasted link both reviewed locally');
}

export async function caseBackup(ctx) {
  const { P, wd } = ctx; const m = mark(ctx);
  await openApp(ctx); ctx.state.meta = await generateKeys(ctx);
  await P.fill('Passphrase (at least 14 characters)', PASSPHRASE); await P.fill('Repeat passphrase', PASSPHRASE);
  const before = listFiles(ctx.tb.downloadDir);
  await P.click('Download encrypted keystore');
  const f = await waitForNewFile(ctx.tb.downloadDir, before, 120000);
  const raw = fs.readFileSync(f, 'utf8');
  let env = null; try { const j = JSON.parse(raw); env = { keys: Object.keys(j).sort(), v: j.v, kdf: j.kdf, cipher: j.cipher, kdfN: j.kdfParams?.N, hasCiphertext: typeof j.ciphertext === 'string' && j.ciphertext.length > 40 }; } catch { env = null; }
  const leaksPass = raw.includes(PASSPHRASE);
  const hexKeys = /(^|[^0-9a-f])[0-9a-f]{64}([^0-9a-f]|$)/.test(raw.replace(/"(salt|iv|ciphertext)":"[^"]*"/g, ''));
  ctx.state.backupPath = f; ctx.state.backupMeta = ctx.state.meta;
  const ev = { filename: path.basename(f), filenamePattern: 'ghostpay-keystore.json', bytes: fs.statSync(f).size, sha256: sha256File(f), envelope: env, containsPassphrase: leaksPass, plaintext64HexOutsideCipherFields: hexKeys };
  // verify with the real downloaded file
  await P.attach('Downloaded keystore file', f); await P.fill('Keystore passphrase', PASSPHRASE);
  await P.click('Verify backup');
  await waitStatus(ctx, ['Backup verified'], 120000);
  ev.verifiedInApp = true; ev.appSocksViolations = since(ctx, m).appViolations.map(brief);
  if (!env || !env.hasCiphertext || env.kdf !== 'scrypt' || leaksPass || hexKeys) return fail(ev, 'downloaded backup is not a well-formed ciphertext envelope');
  if (ev.appSocksViolations.length) return fail(ev, 'off-origin app connection during backup');
  return pass(ev, 'encrypted keystore (scrypt/AES-GCM envelope) downloaded and verified in-app; passphrase and keys absent from file');
}

/** Restore in a NEW clean profile: caller passes ctx2 bound to a second browser launch. */
export async function caseRestore(ctx2, backupPath, expectedMeta) {
  const { P } = ctx2; const m = mark(ctx2);
  await openApp(ctx2); await P.nav('Seller keys');
  await P.click('Import an encrypted keystore', { exact: true });
  await P.attach('Keystore file', backupPath); await P.fill('Passphrase', PASSPHRASE);
  await P.click('Decrypt and load');
  await P.waitFor(`[...document.querySelectorAll('code')].some(c=>/^st:eth:0x/.test(c.textContent))`, { timeoutMs: 120000, what: 'meta-address after restore' });
  const meta = await ctx2.wd.execute(`return [...document.querySelectorAll('code')].find(c=>/^st:eth:0x/.test(c.textContent)).textContent`);
  const fresh = await ctx2.wd.execute(`return {ls:localStorage.length}`);
  const ev = { sameMetaAddressAsOriginal: meta === expectedMeta, newProfileLocalStorageKeysAtLoad: fresh.ls, appSocksViolations: since(ctx2, m).appViolations.map(brief) };
  if (!ev.sameMetaAddressAsOriginal) return fail(ev, 'restored identity differs');
  if (ev.appSocksViolations.length) return fail(ev, 'off-origin app connection during restore');
  return pass(ev, 'backup restored in a fresh Tor Browser profile; public meta-address identical');
}

export async function caseOffline(ctx) {
  const { P } = ctx;
  if (!ctx.state.backupPath) return blocked('no backup file from TB-BACKUP');
  await openApp(ctx); await P.nav('Seller keys');
  const m = mark(ctx);
  ctx.so.setAllow({}); ctx.so.severRouted(); // refuse EVERY destination, including the onion origin, and drop kept-alive routed connections
  try {
    await P.waitFor(`btn('Wipe keys from memory',true)||btn('Generate new keys',true)`);
    if (await P.run(`return !!btn('Wipe keys from memory',true)`)) { await P.click('Wipe keys from memory'); }
    await P.click('Import an encrypted keystore', { exact: true }).catch(() => {});
    await P.attach('Keystore file', ctx.state.backupPath); await P.fill('Passphrase', PASSPHRASE);
    await P.click('Decrypt and load');
    await P.waitFor(`[...document.querySelectorAll('code')].some(c=>/^st:eth:0x/.test(c.textContent))`, { timeoutMs: 120000, what: 'recovery with network refused' });
    const meta = await ctx.wd.execute(`return [...document.querySelectorAll('code')].find(c=>/^st:eth:0x/.test(c.textContent)).textContent`);
    // a fresh navigation must now fail: there is no installable offline shell
    let reloadFailed = false; try { await ctx.wd.url(`http://${ctx.onion}/`, 15000); await P.sleep(500); reloadFailed = !(await ctx.wd.execute(`return !!document.querySelector('nav button')`)); } catch { reloadFailed = true; }
    const d = since(ctx, m);
    const ev = { recoveredMetaMatches: meta === ctx.state.backupMeta, socksWhileRefusing: d.app.map(brief), freshNavigationWhileOfflineFailed: reloadFailed, staticRequestsWhileOffline: d.staticReqs.length };
    if (!ev.recoveredMetaMatches) return fail(ev, 'offline recovery did not reproduce the identity');
    if (d.app.some((r) => r.decision !== 'refused') || d.staticReqs.length) return fail(ev, 'something was served while the observer refused everything');
    return pass(ev, 'recovery from the encrypted backup works in the already-loaded tab with all network refused; a fresh load needs the network (no offline shell, by design)');
  } finally { ctx.so.setAllow(ctx.allow); }
}

export async function caseWallet(ctx) {
  const { P, wd } = ctx;
  await openApp(ctx); await P.nav('Seller keys');
  if (!(await P.run(`return !!document.querySelector('code')&&[...document.querySelectorAll('code')].some(c=>/^st:eth:0x/.test(c.textContent))`))) await generateKeys(ctx);
  const m = mark(ctx);
  await P.nav('Public registry');
  await wd.execute(`window.__torqa={n:0}; window.addEventListener('eip6963:requestProvider',()=>{window.__torqa.n++})`);
  const consentId = await wd.execute(`const c=[...document.querySelectorAll('main input[type=checkbox]')][0]; if(!c) return false; if(!c.checked) c.click(); return true`);
  if (!consentId) return blocked('registry consent checkbox not found (UI changed?)');
  await P.click('Find wallets', { exact: true });
  // the app's own string (registry.noWallet), rendered as a .notice only after discovery resolves with no wallet
  const NO_WALLET = 'No browser wallet found.';
  await P.waitFor(`[...document.querySelectorAll('main .notice')].some(n=>norm(n.textContent).includes(arguments[0]))`, { timeoutMs: 15000, args: [NO_WALLET], what: 'no-wallet notice' }).catch(() => {});
  const notices = await P.run(`return [...document.querySelectorAll('main .notice')].map(n=>norm(n.textContent)).filter(t=>t.includes(arguments[0]))`, [NO_WALLET]);
  const probe = await wd.execute(`return {requestProviderEvents:window.__torqa.n, windowEthereum:typeof window.ethereum, windowSolana:typeof window.solana}`);
  const d = since(ctx, m);
  const ev = { ...probe, noWalletNotice: notices.map((t) => trunc(t, 160)), appSocksViolations: d.appViolations.map(brief), staticRequests: d.staticReqs.length };
  if (probe.windowEthereum !== 'undefined') return blocked('unexpected injected provider', ev);
  if (!notices.length) return fail(ev, `the no-wallet notice "${NO_WALLET}" did not appear within 15 s of Find wallets`);
  if (d.appViolations.length) return fail(ev, 'wallet detection caused an off-origin connection');
  return pass(ev, 'truthful no-wallet state; the page issued discovery only in-page; zero provider/network requests');
}

export async function caseUnsupported(ctx) {
  const { P, wd } = ctx; const m = mark(ctx); const out = {};
  await openApp(ctx); await P.nav('Pay');
  const cam = await wd.execute(`return {mediaDevices: typeof navigator.mediaDevices, getUserMedia: typeof navigator.mediaDevices?.getUserMedia}`);
  out.camera = cam;
  await openScanPanel(ctx);
  await P.click('Scan with camera'); await P.sleep(2500);
  const alerts = await wd.execute(`return [...document.querySelectorAll('main [role=alert],main [role=status]')].map(a=>a.textContent.replace(/\\s+/g,' ').trim()).filter(Boolean)`);
  out.cameraMessage = alerts.map((a) => trunc(a, 200)).find((a) => /camera/i.test(a)) ?? null;
  out.cameraStillOffersRetry = await P.run(`return !!btn('Scan with camera',false)`);
  // garbage request file -> refusal
  const bad = path.join(ctx.tb.work, 'garbage-request.bin'); fs.writeFileSync(bad, 'not a ghostpay request');
  await P.nav('Home'); await P.nav('Pay');
  await openScanPanel(ctx);
  await P.attach('Payment request file', bad); await P.sleep(1500);
  const afterBad = await P.mainText();
  // the app's own refusal strings (requestFile.invalid / requestFile.rejected / requestFile.tooLarge)
  out.badFileMessage = ['Cannot read this request file.', 'Request file was not accepted.', 'Request file exceeds the 24 KiB size limit.'].find((t) => afterBad.includes(t)) ?? null;
  out.badFileOpenedReview = /Review payment/.test(afterBad);
  out.badFileRefused = !!out.badFileMessage && !out.badFileOpenedReview;
  out.wasm = await wd.execute(`return typeof WebAssembly`);
  const d = since(ctx, m); out.appSocksViolations = d.appViolations.map(brief);
  if (out.badFileOpenedReview) return fail(out, 'garbage request file was opened');
  if (!out.cameraMessage) return fail(out, 'camera request produced no visible refusal message');
  if (!out.badFileRefused) return fail(out, 'garbage request file produced no visible refusal');
  if (d.appViolations.length) return fail(out, 'off-origin app connection');
  return pass(out, 'camera and malformed-input paths fail closed with a visible message');
}

export async function caseLock(ctx) {
  const { P } = ctx;
  await openApp(ctx); await generateKeys(ctx);
  await P.nav('Seller keys');
  await P.click('Wipe keys from memory'); await P.click('Cancel');
  await P.sleep(500);
  const survivedCancel = await P.run(`return !!btn('Wipe keys from memory',true) && [...document.querySelectorAll('code')].some(c=>/^st:eth:0x/.test(c.textContent))`);
  await P.click('Wipe keys from memory'); await P.click('Wipe the unsaved keys');
  await P.waitFor(`btn('Generate new keys',true)`, { what: 'keys wiped' });
  await P.nav('Create invoice');
  const createFormGone = await P.run(`return !btn('Create invoice link',true) && !!btn('Go to Seller keys',true)`);
  await P.nav('Seller keys');
  const m = mark(ctx);
  await P.sleep(10000);
  const d = since(ctx, m);
  const ev = { cancelKeptKeys: survivedCancel, keysWiped: true, createInvoiceFormUnavailableAfterLock: createFormGone, requestsDuring10sAfterLock: { app: d.app.map(brief), browserInternal: d.browserInternal.map(brief), static: d.staticReqs.length } };
  if (d.app.length || d.staticReqs.length) return fail(ev, 'requests were made after the lock');
  if (!survivedCancel) return fail(ev, 'Cancel on the wipe confirmation did not keep the keys');
  if (createFormGone !== true) return fail(ev, 'invoice form still offered after the lock');
  return pass(ev, 'wipe/lock cleared keys, seller-only views (Create invoice) refused, and 10 s of silence followed');
}

export async function caseRpcConsent(ctx) {
  const { P } = ctx; const HOST = 'rpc.torqa-synthetic.example';
  await openApp(ctx);
  const m0 = mark(ctx);
  await P.nav('Settings'); await P.sleep(3000);
  const pre = ctx.so.records.filter((r) => r.host === HOST).length;
  await P.fill('Base Sepolia RPC URL', `https://${HOST}`); await P.sleep(3000);
  const typed = ctx.so.records.filter((r) => r.host === HOST).length;
  // http .onion RPC must be rejected without any request
  await P.fill('Base Sepolia RPC URL', 'http://example.onion/rpc'); await P.click('Test Base Sepolia'); await P.sleep(2000);
  const httpText = await P.mainText();
  const httpRejected = httpText.includes('RPC URL rejected'); // error.settings.rPCURLRejectedUseHttpsOrWssWithNoUsername
  const afterHttp = ctx.so.records.filter((r) => r.host === HOST || r.host === 'example.onion').length;
  await P.fill('Base Sepolia RPC URL', `https://${HOST}`);
  await P.click('Test Base Sepolia');
  await P.waitFor(`/Failed|unreachable|Connected/.test(document.body.innerText)`, { timeoutMs: 60000, what: 'RPC test result' });
  await P.sleep(1500);
  const resText = await P.mainText();
  const afterConsent = ctx.so.records.filter((r) => r.host === HOST);
  ctx.state.consentedSeqs = afterConsent.map((r) => r.seq);
  const result = /Connected/.test(resText) ? 'connected' : 'failed';
  await P.fill('Base Sepolia RPC URL', ''); await P.click('Save settings'); await P.sleep(500);
  const mRev = ctx.so.records.length;
  await P.sleep(10000);
  const afterRevoke = ctx.so.records.slice(mRev).filter((r) => r.host === HOST);
  const d = since(ctx, m0);
  const consentRecs = afterConsent.map((r) => ({ host: r.host, port: r.port, decision: r.decision, firstParty: classifySocks(r, [ctx.onion]) }));
  const ev = { attemptsBeforeAnyConsent: pre, attemptsAfterTypingUrl: typed, httpOnionRejectedWithoutRequest: httpRejected && afterHttp === 0, attemptsAfterExplicitTest: consentRecs, testOutcomeShownToUser: result, attemptsInTenSecondsAfterRevoke: afterRevoke.length, otherAppViolations: d.appViolations.filter((r) => r.host !== HOST).map(brief) };
  if (pre || typed) return fail(ev, 'RPC contacted before explicit test');
  if (!consentRecs.length) return fail(ev, 'explicit test produced no request (consent flow not exercised)');
  if (consentRecs.some((r) => r.decision !== 'refused')) return fail(ev, 'observer expected to refuse');
  if (afterRevoke.length) return fail(ev, 'RPC contacted after the setting was cleared');
  if (ev.otherAppViolations.length) return fail(ev, 'other off-origin app connection');
  return pass(ev, 'zero RPC attempts before the explicit Test; the attempt appears only after it and was refused by the observer; none after the URL was cleared');
}

/** Safest: JavaScript disabled -> the app cannot run; record compatibility only. */
export async function caseSafest(ctx) {
  const { wd, P } = ctx; const m = mark(ctx); const pages = {};
  for (const p of ['/', '/help.html', '/privacy.html']) {
    await wd.url(`http://${ctx.onion}${p}`); await P.sleep(2000);
    pages[p] = await wd.execute(`return {title:document.title, text:document.body?document.body.innerText.replace(/\\s+/g,' ').trim().slice(0,260):'', navButtons:document.querySelectorAll('nav button').length, noscriptPresent:!!document.querySelector('noscript')}`).catch((e) => ({ error: e.message }));
  }
  const d = since(ctx, m);
  const ev = { pages, appSocksViolations: d.appViolations.map(brief), staticPaths: d.staticReqs.map((r) => `${r.path} ${r.status}`), scriptsRequested: d.staticReqs.filter((r) => /\.(m?js)(\?|$)/.test(r.path)).map((r) => r.path), cssRequested: d.staticReqs.filter((r) => /\.css(\?|$)/.test(r.path)).length };
  return ev;
}
