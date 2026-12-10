// The workflow checks out the pinned Tor qualification harness under tor-qa-source before running this test.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeys } from '../../tor-qa-source/scripts/qa/tor-privacy/lib/cases.mjs';
import { createPageDriver } from '../../tor-qa-source/scripts/qa/tor-privacy/lib/page-driver.mjs';
import { summarisePrefDiff } from '../../tor-qa-source/scripts/qa/tor-privacy/lib/pref-diff.mjs';
import { decodeQrFromPng } from '../../tor-qa-source/scripts/qa/tor-privacy/lib/qr-decode.mjs';
import { startSocksObserver } from '../../tor-qa-source/scripts/qa/tor-privacy/lib/socks-observer.mjs';
import { startStaticServer } from '../../tor-qa-source/scripts/qa/tor-privacy/lib/static-server.mjs';
import { launchBrowser, resolveInstall } from '../../tor-qa-source/scripts/qa/tor-privacy/lib/tor-browser.mjs';
import { syntheticOnion } from '../../tor-qa-source/scripts/qa/tor-privacy/lib/util.mjs';

const report = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const plan = { setToDefault: report.prefPlan.setToDefaultBranchValue, clearAfterStart: report.prefPlan.clearedBecauseNoDefaultExists };
const install = resolveInstall({ tbDir: process.env.TORQA_TB_DIR, geckodriver: process.env.TORQA_GECKODRIVER });
const runDir = mkdtempSync(join(tmpdir(), 'ghostpay-onion-qr-'));
const host = syntheticOnion(0x38);
const site = await startStaticServer({ root: process.env.TORQA_ARTIFACT });
try {
  const observer = await startSocksObserver({ allow: { [host + ':80']: { host: '127.0.0.1', port: site.port } } });
  try {
    for (const [level, slider] of [['Standard', 4], ['Safer', 2]]) {
      const browser = await launchBrowser({ install, level, socksPort: observer.port, label: level, runDir, plan });
      try {
        assert.equal(summarisePrefDiff(browser.prefDiff).verdict, 'PASS');
        assert.equal(browser.prefs['browser.security_level.security_slider'], slider);
        assert.equal(browser.prefs['browser.security_level.security_custom'], false);
        const wd = browser.wd;
        const P = createPageDriver(wd);
        await wd.url('http://' + host + '/');
        await generateKeys({ P, wd });
        await P.nav('Create invoice');
        await P.fill('Token amount', '0.5');
        await P.fill('Item 1 description', 'Onion QR fixture');
        await P.fill('Item 1 unit price', '3');
        await P.click('Create invoice link');
        await P.setChecked('Use a QR for import inside GhostPay on an onion mirror', true);
        const fragment = new URL(await P.value('Link')).hash;
        assert.ok(fragment.startsWith('#gpi=v1.'));
        const selector = 'svg[aria-label="QR code containing the signed invoice fragment"]';
        await P.waitFor('document.querySelector(arguments[0])', { args: [selector] });
        await wd.execute(`const el = document.querySelector(arguments[0]);
          const modules = el.viewBox.baseVal.width;
          const size = modules * Math.max(1, Math.floor(620 / modules)) + 'px';
          Object.assign(el.style, { width: size, height: size, maxWidth: 'none' });
          el.scrollIntoView({block:'center'});`, [selector]);
        const element = await wd.find('css selector', selector);
        const response = await fetch(`${browser.gdBase}/session/${wd.sessionId}/element/${element}/screenshot`, { signal: AbortSignal.timeout(15000) });
        assert.ok(response.ok, 'The rendered QR screenshot must be available');
        const png = Buffer.from((await response.json()).value, 'base64');
        assert.ok(decodeQrFromPng(png).text === fragment, 'The image must encode the signed fragment exactly');
        const file = join(runDir, level + '.png');
        writeFileSync(file, png);
        await P.nav('Pay');
        await wd.execute("const section = [...document.querySelectorAll('summary')].find(el => el.textContent.includes('Scan an invoice QR')); if (!section.closest('details').open) section.click();");
        await P.attach('Read a QR from an image', file, { exact: false });
        await P.click('Open scanned invoice');
        await P.waitFor("document.querySelector('main')?.innerText.includes('Onion QR fixture')");
        console.log(level + ': signed onion QR screenshot opened for review in GhostPay');
      } finally { await browser.close(); }
    }
  } finally { await observer.close(); }
} finally { await site.close(); }
