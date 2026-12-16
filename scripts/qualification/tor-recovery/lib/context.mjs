// Shared synthetic fixture set. run.mjs generates it once and exports W3_FIXTURE_DIR so every suite reuses the same
// bytes (and the same reader hash); a suite started on its own generates a private set and removes it on exit.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReader, makeJournalFixtures, makeSellerKeystore, makeSpec18Fixtures, makeVectorSellerKeystore, newSeed } from './fixtures.mjs';

let memo;

export async function generateFixtureSet(dir, seed = newSeed()) {
  mkdirSync(join(dir, 'journal'), { recursive: true });
  mkdirSync(join(dir, 'spec18'), { recursive: true });
  const reader = buildReader(join(dir, 'reader.html'));
  const journal = await makeJournalFixtures({ seed });
  for (const [name, text] of Object.entries(journal.files)) writeFileSync(join(dir, 'journal', `${name}.txt`), text);
  const keystore = await makeSellerKeystore({ seed });
  writeFileSync(join(dir, 'ghostpay-keystore.json'), keystore.text);
  const vectorKeystore = await makeVectorSellerKeystore();
  writeFileSync(join(dir, 'vector-seller-keystore.json'), vectorKeystore.text);
  const spec18 = await makeSpec18Fixtures();
  const spec18Names = { publicRecord: 'public.json', single: 'single.json', selected: 'selected.json', allDiscovered: 'all-discovered.json', understated: 'understated.json', master: 'master.json', rawPrivateKey: 'raw.txt' };
  for (const [key, name] of Object.entries(spec18Names)) writeFileSync(join(dir, 'spec18', name), spec18.files[key]);
  const manifest = {
    seed,
    reader: { sha256: reader.sha256, bytes: reader.bytes },
    journal: { passphrase: journal.passphrase, values: journal.values },
    keystore: { passphrase: keystore.passphrase, meta: keystore.meta, secrets: keystore.secrets },
    vectorKeystore: { passphrase: vectorKeystore.passphrase, meta: vectorKeystore.meta, secrets: vectorKeystore.secrets },
    spec18: { passphrase: spec18.passphrase, chainId: spec18.chainId, expected: spec18.expected, omittedFromSelected: spec18.omittedFromSelected, sellerMetaAddress: spec18.sellerMetaAddress, sellerKeys: spec18.sellerKeys, names: spec18Names },
  };
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  return dir;
}

/** @returns the fixture set with absolute paths and the text of every file loaded */
export async function fixtureSet() {
  if (memo !== undefined) return memo;
  let dir = process.env.W3_FIXTURE_DIR;
  if (dir === undefined || dir === '') {
    dir = mkdtempSync(join(tmpdir(), 'w3-fixtures-'));
    process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
    await generateFixtureSet(dir);
  }
  const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const text = (...p) => readFileSync(join(dir, ...p), 'utf8');
  memo = {
    dir,
    seed: m.seed,
    reader: { path: join(dir, 'reader.html'), sha256: m.reader.sha256, bytes: m.reader.bytes, html: text('reader.html') },
    journal: {
      passphrase: m.journal.passphrase,
      values: m.journal.values,
      paths: { empty: join(dir, 'journal', 'empty.txt'), older: join(dir, 'journal', 'older.txt'), newer: join(dir, 'journal', 'newer.txt') },
      files: { empty: text('journal', 'empty.txt'), older: text('journal', 'older.txt'), newer: text('journal', 'newer.txt') },
    },
    keystore: { passphrase: m.keystore.passphrase, meta: m.keystore.meta, secrets: m.keystore.secrets, path: join(dir, 'ghostpay-keystore.json'), text: text('ghostpay-keystore.json') },
    vectorKeystore: { passphrase: m.vectorKeystore.passphrase, meta: m.vectorKeystore.meta, secrets: m.vectorKeystore.secrets, path: join(dir, 'vector-seller-keystore.json'), text: text('vector-seller-keystore.json') },
    spec18: {
      passphrase: m.spec18.passphrase, chainId: m.spec18.chainId, expected: m.spec18.expected, omittedFromSelected: m.spec18.omittedFromSelected,
      sellerMetaAddress: m.spec18.sellerMetaAddress, sellerKeys: m.spec18.sellerKeys,
      paths: Object.fromEntries(Object.entries(m.spec18.names).map(([k, name]) => [k, join(dir, 'spec18', name)])),
      files: Object.fromEntries(Object.entries(m.spec18.names).map(([k, name]) => [k, text('spec18', name)])),
    },
  };
  return memo;
}
