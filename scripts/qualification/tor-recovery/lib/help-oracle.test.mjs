// node --test scripts/qualification/tor-recovery/lib/help-oracle.test.mjs
// The oracle that decides whether the static help names the offline recovery route (gap G3, GUID-02) is tested with
// controls on both sides: both accepted forms pass, and the main-line text (no mention of recovery) and near misses fail.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { GUIDE_PATH, helpNamesRecoveryRoute } from './help-oracle.mjs';
import { repoRoot } from './sandbox.mjs';

const guide = readFileSync(join(repoRoot, GUIDE_PATH), 'utf8');
const page = (body) => `<!doctype html><html><body><main><section id="keys"><h2>Keys and backups</h2><ul>${body}</ul></section></main></body></html>`;
const GITHUB_GUIDE = 'https://github.com/djshellshoxxx/GhostPay/blob/main/docs/user/recover-stealth-payment-keys.md';

// The sentence W1 (branch tor/w1-runtime-compat, apps/web/help.html) adds to the static help, copied verbatim.
const W1_SENTENCE = `<li><strong>Recovery without the app.</strong> The saved keystore or export file and its passphrase are enough to recover keys on another computer with the Node.js recovery tools, without GhostPay's website. Follow <a href="${GITHUB_GUIDE}">recover-stealth-payment-keys.md</a> in the source repository. Opening that link contacts GitHub.</li>`;
// The shape of the main-line help at this base: backups are discussed, the offline route is not.
const MAIN_LINE = '<li><strong>Back up.</strong> Download the encrypted keystore and keep it outside the browser.</li><li><strong>Restore.</strong> Use Seller keys in the app to open a saved file.</li>';

test('the form that names the script is accepted', () => {
  const v = helpNamesRecoveryRoute(page('<li>Without the app, use the reference recovery script <code>stealth-export-recover.mjs</code> with Node.js 22.</li>'), guide);
  assert.equal(v.ok, true, v.why);
  assert.equal(v.form, 'names-the-script');
});

test('the form that links the recovery guide next to a Node.js mention is accepted (W1 text), when the guide itself names the script and Node.js 22', () => {
  const v = helpNamesRecoveryRoute(page(W1_SENTENCE), guide);
  assert.equal(v.ok, true, v.why);
  assert.equal(v.form, 'links-the-guide');
  assert.equal(helpNamesRecoveryRoute(page(W1_SENTENCE.replace(GITHUB_GUIDE, `../${GUIDE_PATH}`)), guide).ok, true, 'a relative link to the same file is the same route');
});

test('the main-line help, which does not mention the offline route, is not accepted', () => {
  const v = helpNamesRecoveryRoute(page(MAIN_LINE), guide);
  assert.equal(v.ok, false);
  assert.match(v.why, /neither names the script nor links the recovery guide/);
});

test('near misses are not accepted: another guide, no Node.js beside the link, the word recovery alone, a link that is not an anchor, and a guide that no longer names the script', () => {
  const other = helpNamesRecoveryRoute(page(W1_SENTENCE.replace('recover-stealth-payment-keys.md">', 'troubleshooting.md">').replace(GITHUB_GUIDE, 'https://github.com/djshellshoxxx/GhostPay/blob/main/docs/user/troubleshooting.md')), guide);
  assert.equal(other.ok, false, 'a link to a different guide');
  const noNode = helpNamesRecoveryRoute(page(W1_SENTENCE.replace('with the Node.js recovery tools, ', '')), guide);
  assert.equal(noNode.ok, false, 'the link without any mention of Node.js in the same item');
  assert.match(noNode.why, /Node\.js/);
  assert.equal(helpNamesRecoveryRoute(page('<li><strong>Recovery.</strong> Recovery needs your keystore file and Node.js.</li>'), guide).ok, false, 'the word recovery and Node.js without a route');
  assert.equal(helpNamesRecoveryRoute(page(`<li>Node.js recovery tools: see ${GUIDE_PATH} in the repository.</li>`), guide).ok, false, 'a path in plain text is not a link');
  const strippedGuide = guide.replaceAll('stealth-export-recover', 'the-tool');
  const v = helpNamesRecoveryRoute(page(W1_SENTENCE), strippedGuide);
  assert.equal(v.ok, false, 'the linked guide must itself name the script');
  assert.match(v.why, /guide does not name/);
  assert.equal(helpNamesRecoveryRoute(page(W1_SENTENCE), guide.replaceAll('Node.js 22', 'Node.js')).ok, false, 'the linked guide must name Node.js 22');
});

test('the repository guide that the help is expected to link names the script, Node.js 22, both packages and the offline instruction', () => {
  const flat = guide.replace(/\s+/g, ' ');
  assert.match(flat, /scripts\/recovery\/stealth-export-recover\.mjs/);
  assert.match(flat, /Node\.js 22/);
  assert.match(flat, /@noble\/curves/);
  assert.match(flat, /@noble\/hashes/);
  assert.match(flat, /Disconnect from the network before supplying the backup or passphrase/);
});
