// node --test scripts/pages/mirror-notice-i18n.test.mjs
// The app rewrites the static mirror notice from apps/web/locales (pagesMirror.*), so the English text build-pages.sh
// writes and the source catalog must not drift apart. Runs the script's own banner step and compares what it emits.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = readFileSync(new URL('./build-pages.sh', import.meta.url), 'utf8');
const EN = JSON.parse(readFileSync(new URL('../../apps/web/locales/en.json', import.meta.url), 'utf8')).messages;
const OPENING = '<aside class="gp-pages-mirror" aria-label="GitHub Pages mirror notice" id="gp-pages-mirror" lang="en" dir="ltr"><p>';

/** The banner build-pages.sh injects, for a development build on a shared origin with the given testnet manifests. */
function buildBanner(chainIds) {
  const steps = [...SCRIPT.matchAll(/<<'NODE'\n([\s\S]*?)\nNODE\n/g)].map((m) => m[1]).filter((code) => code.includes('const banner ='));
  assert.equal(steps.length, 1, 'build-pages.sh has exactly one banner step');
  const tmp = mkdtempSync(join(tmpdir(), 'gp-pages-notice-'));
  try {
    const index = join(tmp, 'index.html');
    const deployments = join(tmp, 'deployments');
    mkdirSync(deployments);
    for (const id of chainIds) writeFileSync(join(deployments, `${String(id)}.json`), '{}');
    writeFileSync(index, '<!doctype html><html><head></head><body><div id="root"></div></body></html>');
    const run = spawnSync(process.execPath, ['--input-type=module', '-', index, deployments, '1', '1'], { cwd: ROOT, input: steps[0], encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return /<aside [^]*<\/aside>/.exec(readFileSync(index, 'utf8'))?.[0] ?? '';
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const unescapeHtml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

/** data-mirror key -> the element's content written as a catalog message ({#strong} markup, {chains} placeholder). */
function mirrorMessages(banner) {
  const out = new Map();
  for (const [, , attrs, key, inner] of banner.matchAll(/<(strong|span|a)\b([^>]*\bdata-mirror="([a-z]+)"[^>]*)>([^]*?)<\/\1>/g)) {
    let text = unescapeHtml(inner.replaceAll('<strong>', '{#strong}').replaceAll('</strong>', '{/strong}'));
    const chains = /\bdata-chains="([^"]*)"/.exec(attrs)?.[1];
    if (chains !== undefined) text = text.replace(unescapeHtml(chains), '{chains}');
    out.set(`pagesMirror.${key}`, text);
  }
  return out;
}

test('the mirror notice written by build-pages.sh matches the English catalog, key for key', () => {
  const demo = buildBanner([]);
  const beta = buildBanner([84532, 11155111]);
  const seen = new Set();
  for (const banner of [demo, beta]) {
    assert.ok(banner.startsWith(OPENING), 'the opening verify-pages-site.mjs matches is unchanged');
    for (const [key, text] of mirrorMessages(banner)) {
      assert.equal(text, EN[key], key);
      seen.add(key);
    }
  }
  // 'english' labels English fallback text at run time; the static notice has no element for it.
  const expected = Object.keys(EN).filter((key) => key.startsWith('pagesMirror.') && key !== 'pagesMirror.english');
  assert.deepEqual([...seen].sort(), expected.sort());
});

test('the mirror notice keeps its bold lead-ins', () => {
  const demo = buildBanner([]);
  const beta = buildBanner([84532]);
  assert.match(demo, /<strong>Demonstration build\.<\/strong> Payments are disabled/);
  assert.match(beta, /<strong>Testnet beta\.<\/strong> On the approved hosting origin/);
  assert.match(demo, /<strong>Development build<\/strong> \(not a release\)\./);
});
