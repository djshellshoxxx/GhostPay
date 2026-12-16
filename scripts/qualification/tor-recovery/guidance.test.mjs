// node --test scripts/qualification/tor-recovery/guidance.test.mjs
//
// B3.5 recovery guidance must be reachable where a Tor Browser user actually is, including Safest (scripting off),
// and must never tell anyone to weaken Tor Browser. Static checks of the shipped help pages and of the W3 runbook;
// the reader's behaviour with scripting off is observed in Chromium with JavaScript disabled, which stands in for the
// mechanism but is NOT Tor Browser Safest. Known gaps are recorded as `todo` tests (they run and are reported).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { scanBuffer } from './lib/canary.mjs';
import { fixtureSet } from './lib/context.mjs';
import { CLASS, record } from './lib/evidence.mjs';
import { fixtureCanaries } from './lib/hygiene.mjs';
import { runReader } from './lib/reader-driver.mjs';
import { makeSandbox, repoRoot } from './lib/sandbox.mjs';

const fx = await fixtureSet();
const box = makeSandbox();
after(() => box.cleanup());
const read = (...p) => readFileSync(join(repoRoot, ...p), 'utf8');
const text = (html) => html.replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ');
const RUNBOOK = join(repoRoot, 'docs/qualification/tor/RECOVERY_QUALIFICATION.md');

test('GUID-01 with scripting off the app shell shows static help, and that help works without scripts', () => {
  const index = read('apps/web/index.html');
  const noscript = /<noscript>([\s\S]*?)<\/noscript>\s*<script type="module"/.exec(index)?.[1];
  assert.ok(noscript !== undefined, 'index.html has a body <noscript> block');
  for (const page of ['help.html', 'privacy.html']) assert.match(noscript, new RegExp(`href="${page.replace('.', '\\.')}"`), `the no-script shell links to ${page}`);
  for (const page of ['help.html', 'privacy.html']) {
    const html = read('apps/web', page);
    assert.doesNotMatch(html, /<script\b/i, `${page} must contain no script`);
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${page} must contain no event-handler attribute`);
    assert.doesNotMatch(html, /<(?:link|img|iframe|object|embed)\b[^>]*\b(?:src|href)="https?:/i, `${page} loads nothing from another origin`);
  }
  const help = text(read('apps/web/help.html'));
  assert.match(help, /At Safest, use the static help\./);
  assert.match(help, /Keep the verified keystore file outside the browser\./);
  assert.match(help, /Standard and Safer require JavaScript for the interactive app\./);
  record('GUID-01', {
    scenario: 'recovery guidance reachable with scripting off', classification: CLASS.static,
    outcome: 'index.html <noscript> links help.html and privacy.html; both pages hold no script or off-origin load; help.html already says "At Safest, use the static help" and to keep the keystore file outside the browser',
    unverified: 'that the deployed site serves help.html at the same path, and how Tor Browser Safest renders it (native run)',
  });
});

test('GUID-02 gap G3: the static help does not name the offline recovery route (reference script, kit, Node)', { todo: 'owner apps/web help.html: point to docs/user/recover-stealth-payment-keys.md Option B and name Node.js 22 plus the two packages' }, () => {
  const help = text(read('apps/web/help.html'));
  assert.match(help, /stealth-export-recover|reference recovery script|recovery script/i);
});

test('GUID-03 the offline reader needs scripting; observed in Chromium with JavaScript disabled', async () => {
  const { run, result } = await runReader(box, { html: fx.reader.path, javaScriptEnabled: false, probe: false, actions: [{ type: 'read', label: 'static' }] });
  assert.equal(run.status, 0, run.stderr.toString());
  const [view] = result.results;
  assert.equal(view.status, '', 'no script runs, so nothing is ever written to the status line');
  assert.equal(view.articles.length, 0);
  const template = read('tools/payment-journal-reader/template.html');
  assert.doesNotMatch(template, /<noscript/i, 'documents the present state: the reader has no no-script notice');
  record('GUID-03', {
    scenario: 'reader with scripting disabled', classification: CLASS.chromium, browser: result.browserVersion,
    bodyText: result.environment.bodyText.slice(0, 400), outcome: 'form renders, nothing runs, no message explains why; at Tor Browser Safest (scripting off by default) the reader is unusable and silent',
    limitation: 'Chromium with JavaScript disabled is not Tor Browser Safest; Safer behaviour for file:// is UNVERIFIED',
  });
});

test('GUID-04 gap G4: a person who opens the reader with scripting off is told what to do instead', { todo: 'owner #1004 tools/payment-journal-reader/template.html: add a <noscript> notice: needs JavaScript; use another offline browser or the Node recovery script; do not lower Tor Browser protections' }, async () => {
  const { result } = await runReader(box, { html: fx.reader.path, javaScriptEnabled: false, probe: false, profile: 'profile-g4', actions: [{ type: 'read', label: 'static' }] });
  assert.match(result.environment.bodyText, /JavaScript/i);
});

test('GUID-05 the runbook exists and tells a Tor Browser user what to do at each security level without weakening protections', () => {
  const doc = readFileSync(RUNBOOK, 'utf8');
  for (const heading of ['## Runbook for a Tor Browser user', '### At Safest', '## Scenario results', '## What the formats can and cannot prove', '## Offline steps and network steps', '## Native Tor Browser procedure', '## Limitations and UNVERIFIED', '## Owner decisions']) {
    assert.ok(doc.includes(`\n${heading}\n`), `missing section: ${heading}`);
  }
  const flat = doc.replace(/\s+/g, ' ');
  assert.match(flat, /do not lower (?:the|your) (?:Tor Browser )?security level/i);
  assert.match(flat, /do not (?:enable|install|add) (?:an )?(?:extension|add-on)|do not disable (?:NoScript|JavaScript protections)/i);
  assert.match(flat, /Safest[^.]*JavaScript[^.]*(?:off|disabled)/i);
  assert.match(flat, /Node(?:\.js)? 22/);
  assert.match(flat, /stealth-export-recover\.mjs/);
  assert.match(flat, /not Tor Browser evidence/i);
  assert.match(flat, /UNVERIFIED/);
  assert.ok(doc.includes(fx.reader.sha256), 'the runbook names the exact reader build hash');
  assert.doesNotMatch(flat, /\b(?:guarantee[sd]?|complete recovery|always recover|nothing is lost)\b/i, 'no overclaim');
  record('GUID-05', { scenario: 'runbook content', classification: CLASS.static, bytes: Buffer.byteLength(doc), outcome: 'all required sections present; names the reader hash; says not to lower the level; makes no completeness claim' });
});

test('GUID-06 neither the runbook nor the evidence report contains a fixture secret', () => {
  const secrets = Object.values(fixtureCanaries(fx)).flat();
  for (const file of ['docs/qualification/tor/RECOVERY_QUALIFICATION.md', 'docs/qualification/tor/W3_EVIDENCE.md']) {
    const doc = readFileSync(join(repoRoot, file));
    assert.deepEqual(scanBuffer(doc, secrets), [], `${file} contains a passphrase, key or record value from the fixtures`);
    assert.doesNotMatch(doc.toString('utf8'), /\b0x[0-9a-fA-F]{64}\b/, `${file} contains a 32-byte hex value that could be a key or hash`);
  }
});
