// node --test scripts/qualification/tor-recovery/lib/journal-normalize.test.mjs
// Properties of the offline reader's input normaliser (tools/payment-journal-reader/normalize.ts, a stacked patch for
// PR #1004): it undoes the benign changes an editor or mail client makes to a saved journal (a byte-order mark, ASCII
// whitespace at either end, upper-case hex) and nothing else. Integrity is never decided here: the authenticated
// decryption in attemptJournalPortable.ts still decides. Properties run on the real code bundled for Node. Seeded;
// replay a failure with W3_SEED=<seed>. Node/Linux only, not Tor Browser evidence.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { JOURNAL_DOMAIN } from './journal-oracle.mjs';
import { makeJournalFixtures, newSeed } from './fixtures.mjs';
import { loadJournalNormalizer, loadOpenJournalBackup } from './library-bundle.mjs';
import { makeRng } from './rng.mjs';

const seed = newSeed();
const MAX_PLAINTEXT = 2 * 100_000 + 3;
const WHITESPACE = [' ', '\t', '\n', '\r', '\f', '\v'];
const NOT_ASCII_WHITESPACE = [' ', ' ', ' ', '　', '\u0085', '​', '᠎'];
const BOM = '﻿';
let normalize;
let openJournalBackup;
let files;
let passphrase;
const disposers = [];
before(async () => {
  const n = await loadJournalNormalizer();
  const o = await loadOpenJournalBackup();
  disposers.push(n.dispose, o.dispose);
  normalize = n.normalizeJournalText;
  openJournalBackup = o.openJournalBackup;
  const f = await makeJournalFixtures({ seed: `normalize-${seed}` });
  files = f.files;
  passphrase = f.passphrase;
});
after(() => disposers.forEach((d) => d()));

const pad = (rng, alphabet, max) => Array.from({ length: rng.int(max + 1) }, () => rng.pick(alphabet)).join('');
const tail = (text) => text.slice(JOURNAL_DOMAIN.length);
const shape = async (text) => openJournalBackup(normalize(text), 'x', MAX_PLAINTEXT).then(() => 'opened', (e) => `${e.name}: ${e.message}`);
const why = (label, text) => `${label} (seed ${seed}, input ${JSON.stringify(text.length > 120 ? `${text.slice(0, 60)}...${text.slice(-40)}` : text)})`;

test('a canonical journal text is returned unchanged', () => {
  for (const [name, text] of Object.entries(files)) assert.equal(normalize(text), text, name);
});

test('any padding of ASCII whitespace at both ends, with or without one leading byte-order mark, is removed exactly', () => {
  const rng = makeRng(seed, 'pad');
  for (let i = 0; i < 2000; i++) {
    const canonical = rng.pick(Object.values(files));
    const text = (rng.int(2) === 0 ? BOM : '') + pad(rng, WHITESPACE, 6) + canonical + pad(rng, WHITESPACE, 6);
    assert.equal(normalize(text), canonical, why('padding', text));
  }
});

test('upper-case and mixed-case hex becomes lower-case hex; the fixed prefix is never case-folded', () => {
  const rng = makeRng(seed, 'case');
  for (let i = 0; i < 2000; i++) {
    const canonical = rng.pick(Object.values(files));
    const mixed = JOURNAL_DOMAIN + [...tail(canonical)].map((c) => (rng.int(2) === 0 ? c.toUpperCase() : c)).join('');
    assert.equal(normalize(mixed), canonical, why('mixed case', mixed));
  }
  const upperPrefix = JOURNAL_DOMAIN.toUpperCase() + tail(files.older);
  assert.equal(normalize(upperPrefix), upperPrefix, 'a changed prefix stays changed, so the library still refuses it');
  const lowerPrefix = JOURNAL_DOMAIN.toLowerCase() + tail(files.older);
  assert.equal(normalize(lowerPrefix), lowerPrefix);
});

test('normalising is idempotent (for text without a byte-order mark) and never lengthens the text, for arbitrary strings', () => {
  const rng = makeRng(seed, 'idempotent');
  const alphabet = [...WHITESPACE, ...NOT_ASCII_WHITESPACE, '.', 'a', 'F', 'g', '0', '9', 'G', 'x', 'é', '"', '-'];
  for (let i = 0; i < 4000; i++) {
    const text = pad(rng, alphabet, 40);
    const once = normalize(text);
    assert.equal(normalize(once), once, why('idempotent', text));
    assert.ok(once.length <= text.length, why('length', text));
  }
});

test('only edge ASCII whitespace, one leading byte-order mark and A-F in the hex after the last dot are ever touched', () => {
  const rng = makeRng(seed, 'touched');
  const alphabet = [...WHITESPACE, ...NOT_ASCII_WHITESPACE, BOM, '.', 'a', 'F', 'g', 'Z', '0', '9', 'é', '"'];
  for (let i = 0; i < 4000; i++) {
    const text = pad(rng, alphabet, 40);
    const out = normalize(text);
    const noBom = text.startsWith(BOM) ? text.slice(1) : text;
    const trimmed = noBom.replace(/^[\t\n\v\f\r ]+|[\t\n\v\f\r ]+$/g, '');
    const dot = trimmed.lastIndexOf('.');
    const expected = dot < 0 ? trimmed : trimmed.slice(0, dot + 1) + trimmed.slice(dot + 1).replace(/[A-F]/g, (c) => c.toLowerCase());
    assert.equal(out, expected, why('only the documented edits', text));
  }
});

test('non-ASCII whitespace, interior whitespace, quotes and a second byte-order mark are not tolerated and reach the library unchanged', () => {
  const base = files.older;
  const at = JOURNAL_DOMAIN.length + 30;
  for (const ws of NOT_ASCII_WHITESPACE) {
    assert.equal(normalize(`${ws}${base}`), `${ws}${base}`, `leading U+${ws.codePointAt(0).toString(16)}`);
    assert.equal(normalize(`${base}${ws}`), `${base}${ws}`, `trailing U+${ws.codePointAt(0).toString(16)}`);
  }
  for (const ws of WHITESPACE) assert.equal(normalize(base.slice(0, at) + ws + base.slice(at)), base.slice(0, at) + ws + base.slice(at), `interior ${JSON.stringify(ws)}`);
  assert.equal(normalize(`"${base}"`), `"${base}"`);
  assert.equal(normalize(`${BOM}${BOM}${base}`), `${BOM}${base}`, 'exactly one byte-order mark is removed');
});

test('the library refuses everything the normaliser does not repair, with the shape error and before any key derivation', async (t) => {
  const rng = makeRng(seed, 'refused');
  const mutate = (text) => {
    const at = JOURNAL_DOMAIN.length + 2 + rng.int(Math.max(1, tail(text).length - 4));
    switch (rng.int(7)) {
      case 0: return `${text.slice(0, at)}${rng.pick([...WHITESPACE, ...NOT_ASCII_WHITESPACE])}${text.slice(at)}`; // insert a space-like character inside the body
      case 1: return `${text.slice(0, at)}${rng.pick(['g', 'G', 'z', 'x', '-', '.', 'é', '0x'])}${text.slice(at + 1)}`; // non-hex character
      case 2: return text.slice(0, text.length - 1 - 2 * rng.int(8)); // truncated by an odd number of characters (an even cut is a cipher failure, tested below)
      case 3: return text.slice(0, 1 + rng.int(JOURNAL_DOMAIN.length - 1)); // cut inside the prefix
      case 4: return `${rng.pick(['x', '0x', '"', ' ', ' ', BOM + BOM])}${text}`; // junk before the prefix
      case 5: return `${text}${rng.pick(['x', '0', '"', ' ', ' ', '​'])}`; // junk after the body
      default: return `${text.slice(0, JOURNAL_DOMAIN.length - 3)}${rng.pick(['XYZ', 'v2.', '.00'])}${text.slice(JOURNAL_DOMAIN.length)}`; // damaged prefix
    }
  };
  let refused = 0;
  let benign = 0;
  for (let i = 0; i < 1500; i++) {
    const text = rng.pick(Object.values(files));
    const damaged = mutate(text);
    if (normalize(damaged) === text) { benign++; continue; } // the mutation happened to be a benign re-save; the property is about the others
    const result = await shape(damaged);
    assert.equal(result, 'Error: Invalid journal backup', why('must be refused by the shape check', damaged));
    refused++;
  }
  t.diagnostic(`seed ${seed}: ${refused} damaged files refused by the shape check, ${benign} mutations were benign re-saves and skipped, 1500 generated`);
  assert.ok(refused > 1200, `most mutations must be genuine damage (got ${refused})`);
});

test('a repaired copy opens to the identical plaintext; a wrong passphrase, a flipped bit, an upper-case tampered copy and an even truncation are still refused by the cipher, not by this code', async () => {
  const older = files.older;
  const plain = await openJournalBackup(older, passphrase, MAX_PLAINTEXT);
  for (const variant of [`${older}\r\n`, ` ${older}`, `${BOM}${older}`, `\t${JOURNAL_DOMAIN}${tail(older).toUpperCase()}\r\n`]) {
    assert.equal(await openJournalBackup(normalize(variant), passphrase, MAX_PLAINTEXT), plain);
  }
  const flipped = older.slice(0, -1) + (older.endsWith('0') ? '1' : '0');
  const outcomes = [];
  for (const [variant, phrase] of [[`${older}\r\n`, `${passphrase}-x`], [`${flipped}\r\n`, passphrase], [JOURNAL_DOMAIN + tail(flipped).toUpperCase(), passphrase], [`${older.slice(0, -2)}\n`, passphrase]]) {
    outcomes.push(await openJournalBackup(normalize(variant), phrase, MAX_PLAINTEXT).then(() => 'opened', (e) => e.name));
  }
  assert.deepEqual(outcomes, ['OperationError', 'OperationError', 'OperationError', 'OperationError'], 'all four reach the key derivation and fail authentication');
});
