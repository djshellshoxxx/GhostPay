#!/usr/bin/env node
// Builds the kit the lead carries into the native Tor Browser run: the exact reader HTML, three synthetic journals, the
// synthetic passphrase, hashes, launch URLs, control selectors and the observations a correct run must show. Nothing
// here starts a browser. Everything in the kit is synthetic and generated per run; no real key or journal is used.
//   node scripts/qualification/tor-recovery/native-kit.mjs <empty-output-dir> [--seed S]
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { generateFixtureSet } from './lib/context.mjs';
import { oracleOpen } from './lib/journal-oracle.mjs';
import { JOURNAL_DOMAIN } from './lib/journal-oracle.mjs';
import { MESSAGES, SCOPE_NOTE } from './lib/journal-view.mjs';
import { repoRoot } from './lib/sandbox.mjs';

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

/** What an editor leaves behind after a re-save: upper-case hex and a CRLF line ending. The reader must still open it (D1). */
export const resave = (text) => `${text.slice(0, JOURNAL_DOMAIN.length)}${text.slice(JOURNAL_DOMAIN.length).toUpperCase()}\r\n`;

/** What a person sees when the reader runs with scripting off (Tor Browser Safest): the heading and phrases the notice must contain. */
export const NO_SCRIPT_NOTICE = Object.freeze({
  heading: 'This page needs JavaScript',
  mentions: [
    'Do not lower Tor Browser\'s security level',
    'do not install an extension',
    'different browser on this computer',
    'switch the network off before you type the passphrase',
    'scripts/recovery/stealth-export-recover.mjs',
    'cannot open a payment journal',
  ],
});

/**
 * @param {string} dest directory to create; must not exist or be empty
 * @param {Awaited<ReturnType<typeof import('./lib/context.mjs').fixtureSet>>} fx
 */
export async function buildNativeKit(dest, fx) {
  if (existsSync(dest) && readdirSync(dest).length > 0) throw new Error(`refusing to write into a non-empty directory: ${dest}`);
  mkdirSync(dest, { recursive: true });
  const parts = [
    ['reader', 'reader.html', fx.reader.path],
    ['journal-empty', 'journal-empty.txt', fx.journal.paths.empty],
    ['journal-older', 'journal-older.txt', fx.journal.paths.older],
    ['journal-newer', 'journal-newer.txt', fx.journal.paths.newer],
  ];
  const describe = (role, name) => {
    const path = join(dest, name);
    return { role, name, path, bytes: readFileSync(path).length, sha256: sha256(path) };
  };
  const artifacts = parts.map(([role, name, source]) => {
    cpSync(source, join(dest, name));
    return describe(role, name);
  });
  // The older export as an editor would leave it after a re-save; it must open exactly like journal-older (D1).
  writeFileSync(join(dest, 'journal-older-resaved.txt'), resave(fx.journal.files.older));
  artifacts.push(describe('journal-older-resaved', 'journal-older-resaved.txt'));
  const journals = {};
  for (const [name, text] of [['empty', fx.journal.files.empty], ['older', fx.journal.files.older], ['newer', fx.journal.files.newer], ['older-resaved', fx.journal.files.older]]) {
    const [active, dismissed] = JSON.parse(await oracleOpen(text, fx.journal.passphrase));
    journals[name] = { headings: [`Active attempts (${active.length})`, `Dismissed payments (${dismissed.length})`], articleCount: active.length + dismissed.length };
  }
  const readerPath = join(dest, 'reader.html');
  const manifest = {
    schema: 1,
    purpose: 'native Tor Browser launch of the offline payment journal reader; synthetic data only',
    source: { repositoryHead: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim(), buildCommand: 'node tools/payment-journal-reader/build.mjs <out.html>', reproducible: true },
    artifacts,
    passphrase: fx.journal.passphrase,
    launchMethods: [
      { method: 'file', url: pathToFileURL(readerPath).href, note: 'no server, no network; the closest match to "open the HTML from disk"' },
      { method: 'loopback-http', start: `node ${join(repoRoot, 'scripts/qualification/tor-recovery/serve-loopback.mjs')} ${readerPath}`, url: 'http://127.0.0.1:<port>/reader.html', note: 'the server prints the URL; loopback only; shows whether the security level treats loopback http differently from file' },
    ],
    notProvided: 'hosted https: using it would add a hosted-site dependency, which the recovery path must not have. Compare against it only to explain a Safer-level difference.',
    controls: {
      fileInput: { selector: '#journal-file', label: 'Encrypted journal file' },
      passphrase: { selector: '#passphrase', label: 'Journal passphrase' },
      submit: { selector: '#open-journal', text: 'Open journal' },
      clear: { selector: '#clear-journal', text: 'Clear' },
      status: { selector: '#status' },
    },
    expected: {
      opened: MESSAGES.opened, refused: MESSAGES.refused, precheck: MESSAGES.precheck, journals,
      scopeNote: SCOPE_NOTE, scopeNoteNote: 'shown as the first text of the evidence area after any successful open, never after a refusal or before an open',
      noScript: NO_SCRIPT_NOTICE, noScriptNote: 'shown instead of any status when the page cannot run scripts (expected at Safest; Safer from file:// and loopback is what the run measures)',
    },
  };
  const manifestPath = join(dest, 'manifest.json');
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { dir: dest, manifestPath, manifest };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const seedAt = args.indexOf('--seed');
  const seed = seedAt === -1 ? undefined : args[seedAt + 1];
  const out = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--seed');
  if (out === undefined) {
    process.stderr.write('usage: node native-kit.mjs <output-dir> [--seed S]\n');
    process.exit(2);
  }
  const dest = resolve(out);
  const work = join(dest, '.fixtures');
  mkdirSync(work, { recursive: true });
  await generateFixtureSet(work, seed);
  process.env.W3_FIXTURE_DIR = work;
  const { fixtureSet } = await import('./lib/context.mjs');
  const fx = await fixtureSet();
  const stage = join(dest, 'kit');
  const kit = await buildNativeKit(stage, fx);
  process.stdout.write(`kit: ${kit.dir}\nmanifest: ${kit.manifestPath}\nreader sha256: ${kit.manifest.artifacts[0].sha256}\n`);
}
