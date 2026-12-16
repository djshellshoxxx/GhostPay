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
import { GUIDE_PATH, helpNamesRecoveryRoute } from './lib/help-oracle.mjs';
import { fixtureCanaries } from './lib/hygiene.mjs';
import { FORBIDDEN_CLAIMS } from './lib/journal-view.mjs';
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

// GUID-02 stays a known gap on purpose, and only the owner can close it: apps/web/help.html is not a W3 path, and the main-line
// help at this base says nothing about the offline route. W1's branch (tor/w1-runtime-compat) adds a sentence that links
// docs/user/recover-stealth-payment-keys.md beside a Node.js mention; the oracle accepts that form too (lib/help-oracle.mjs),
// so the gap closes when W1 merges, and `node run.mjs` then fails with a STALE TODO until the `todo` option below is removed.
// W3_HELP_HTML=<path> points the check at another help.html (for example W1's) without merging anything.
const helpHtml = () => (process.env.W3_HELP_HTML === undefined || process.env.W3_HELP_HTML === '' ? read('apps/web/help.html') : readFileSync(process.env.W3_HELP_HTML, 'utf8'));

test('GUID-02 gap G3 (OPEN, todo): owner of apps/web/help.html (W1, tor/w1-runtime-compat) must name or link the offline recovery route; it is a todo here because this branch does not own that file and the main-line help has no such text', { todo: 'owner apps/web/help.html (W1 branch tor/w1-runtime-compat links docs/user/recover-stealth-payment-keys.md beside a Node.js mention, which this oracle accepts): the gap closes when W1 merges; then remove this todo option' }, () => {
  const verdict = helpNamesRecoveryRoute(helpHtml(), read(GUIDE_PATH));
  assert.ok(verdict.ok, verdict.why);
});

test('GUID-02b the guide that the static help is meant to point to names the script, Node.js 22, both packages and the offline instruction, so closing G3 by a link is truthful', () => {
  const guide = read(GUIDE_PATH).replace(/\s+/g, ' ');
  assert.match(guide, /scripts\/recovery\/stealth-export-recover\.mjs/);
  assert.match(guide, /Node\.js 22 or newer/);
  assert.match(guide, /@noble\/curves[^.]*@noble\/hashes/);
  assert.match(guide, /Disconnect from the network before supplying the backup or passphrase/);
  assert.match(guide, /It makes no network requests/);
  assert.doesNotMatch(guide, /\b(?:guarantee[sd]?|complete recovery|always recover|nothing is lost)\b/i);
  record('GUID-02b', {
    scenario: 'the recovery guide the help would link', classification: CLASS.static,
    outcome: `${GUIDE_PATH} names scripts/recovery/stealth-export-recover.mjs, Node.js 22 or newer, @noble/curves and @noble/hashes, the offline instruction and that the script makes no network request; no completeness claim`,
  });
});

test('GUID-03 the offline reader needs scripting; observed in Chromium with JavaScript disabled', async () => {
  const { run, result } = await runReader(box, { html: fx.reader.path, javaScriptEnabled: false, probe: false, actions: [{ type: 'read', label: 'static' }] });
  assert.equal(run.status, 0, run.stderr.toString());
  const [view] = result.results;
  assert.equal(view.status, '', 'no script runs, so nothing is ever written to the status line');
  assert.equal(view.articles.length, 0);
  assert.ok(/<noscript>/i.test(fx.reader.html), 'the built reader carries the no-script notice (GUID-04 checks what it says)');
  record('GUID-03', {
    scenario: 'reader with scripting disabled', classification: CLASS.chromium, browser: result.browserVersion,
    bodyText: result.environment.bodyText.slice(0, 700), outcome: 'the form renders, nothing runs, and the no-script notice says why and what to do (GUID-04); at Tor Browser Safest (scripting off by default) the reader cannot open a journal',
    limitation: 'Chromium with JavaScript disabled is not Tor Browser Safest; Safer behaviour for file:// is UNVERIFIED',
  });
});

const NOSCRIPT = /<noscript>([\s\S]*?)<\/noscript>/i;

test('GUID-04 a person who opens the reader with scripting off is told what to do instead, without being asked to weaken Tor Browser', async () => {
  const { result } = await runReader(box, { html: fx.reader.path, javaScriptEnabled: false, probe: false, profile: 'profile-g4', actions: [{ type: 'read', label: 'static' }] });
  const body = result.environment.bodyText.replace(/\s+/g, ' ');
  assert.match(body, /This page needs JavaScript/, 'says that the page needs JavaScript');
  assert.match(body, /do not lower Tor Browser's security level/i, 'says that Tor Browser protections are not to be lowered');
  assert.match(body, /do not install an extension/i);
  assert.match(body, /different browser on this computer/i, 'names the route for the journal itself: another browser, offline');
  assert.match(body, /switch the network off before you type the passphrase/i);
  assert.match(body, /scripts\/recovery\/stealth-export-recover\.mjs/, 'names the Node script by its real path');
  assert.match(body, /key exports and seller keystores only/i, 'says exactly what the Node script can recover');
  assert.match(body, /cannot open a payment journal/i, 'says that the script cannot open this file');
  assert.doesNotMatch(body, /\b(?:enable|allow|turn on|switch on)\s+(?:JavaScript|scripts?)\b/i, 'never asks for scripts to be turned on in Tor Browser');
  assert.doesNotMatch(body, /\b(?:disable|reduce|weaken) (?:the )?(?:NoScript|Tor Browser|its protections?)\b/i, 'never asks to disable NoScript or weaken a protection');
  assert.doesNotMatch(body, FORBIDDEN_CLAIMS, 'no completeness, safety, anonymity or guarantee wording');
  assert.doesNotMatch(body, /https?:\/\//i, 'no link: opening one would leave the offline page');
  // The notice is plain text inside <noscript>: no link, script or style of its own, so it adds nothing to the CSP surface.
  const block = NOSCRIPT.exec(fx.reader.html)?.[1];
  assert.ok(block !== undefined, 'the built reader has a <noscript> block');
  assert.doesNotMatch(block, /<(?:a|script|style|img|link|form|input|iframe)\b|\sstyle=|\son[a-z]+=|href=|src=/i);
  assert.equal(fx.reader.html.match(/<noscript>/gi)?.length, 1);
  record('GUID-04', {
    scenario: 'what a person sees when the reader runs with scripting off', classification: CLASS.chromium, browser: result.browserVersion,
    outcome: 'the reader shows a <noscript> notice: needs JavaScript; do not lower Tor Browser\'s security level or install an extension; use a different browser on this computer with the network off; the Node script opens key exports and seller keystores only and cannot open a journal',
    notice: body.slice(body.indexOf('This page needs JavaScript'), body.indexOf('does.', body.indexOf('This page needs JavaScript')) + 5),
    limitation: 'Chromium with JavaScript disabled, not Tor Browser Safest; how Tor Browser renders <noscript> from file:// is UNVERIFIED',
  });
});

test('GUID-04b with scripting on the no-script notice is not shown, so nobody is told to look elsewhere while the page works', async () => {
  const { result } = await runReader(box, { html: fx.reader.path, profile: 'profile-g4b', actions: [{ type: 'read', label: 'scripting on' }] });
  assert.doesNotMatch(result.environment.bodyText, /JavaScript|stealth-export-recover|Tor Browser|different browser/i);
  assert.match(result.environment.bodyText, /Offline payment journal reader/);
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
