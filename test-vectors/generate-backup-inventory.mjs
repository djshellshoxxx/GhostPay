// Generates backup-inventory.json: frozen vectors for the encrypted backup inventory (`ghostpay-backup-inventory-v1`,
// docs/specs/19-backup-inventory-v1-format.md). Run from the repo root:
//   node test-vectors/generate-backup-inventory.mjs           (writes test-vectors/backup-inventory.json)
//   node test-vectors/generate-backup-inventory.mjs --check   (fails unless the committed file equals a fresh run byte for byte)
// Written from the spec text with node:crypto only (scrypt, AES-256-GCM, SHA-256, secp256k1 public keys); no @ghostpay
// package is imported, so packages/ux-vault/src/backup-inventory.vectors.test.ts is a cross-implementation check.
//   file      = JSON.stringify(header + ciphertext, null, 2), no trailing newline
//   key       = scrypt(NFKC(passphrase), salt, N, r, p, 32 bytes)
//   AAD       = "GhostPay.backup-inventory.v1\n" + canonical JSON of the header (every outer field except ciphertext)
//   plaintext = canonical JSON { entries, notes? }, entries sorted by id
// Passphrases, salts, IVs, keys and artifact bytes are fixed synthetic TEST-ONLY values. Never reuse them.
import { createCipheriv, createECDH, createHash, scryptSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), 'backup-inventory.json');
const FORMAT = 'ghostpay-backup-inventory-v1';
const DOMAIN = 'GhostPay.backup-inventory.v1';

const sha256 = (data) => createHash('sha256').update(data).digest();
/** Sorted keys, no whitespace. */
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const headerOf = ({ sessionProfile, createdAt, count, N = 2 ** 17, r = 8, p = 1, salt, iv }) => ({
  format: FORMAT, version: 1, sessionProfile, createdAt, count,
  kdf: { name: 'scrypt', N, r, p, dkLen: 32, salt: `0x${salt.toString('hex')}` },
  cipher: { name: 'AES-256-GCM', iv: `0x${iv.toString('hex')}`, tagLength: 128 },
});

function seal(header, passphrase, plaintext, { domain = DOMAIN, indent = 2 } = {}) {
  const { N, r, p, salt } = header.kdf;
  const key = scryptSync(passphrase.normalize('NFKC'), Buffer.from(salt.slice(2), 'hex'), 32, { N, r, p, maxmem: 2 ** 29 });
  const cipher = createCipheriv('aes-256-gcm', key, Buffer.from(header.cipher.iv.slice(2), 'hex'));
  cipher.setAAD(Buffer.from(`${domain}\n${canonical(header)}`, 'utf8'));
  const sealed = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ ...header, ciphertext: `0x${sealed.toString('hex')}` }, null, indent);
}

const point = (label) => {
  const ecdh = createECDH('secp256k1');
  ecdh.setPrivateKey(sha256(`GhostPay test-vector backup inventory: ${label}`));
  return ecdh.getPublicKey('hex', 'compressed');
};
const META = `st:eth:0x${point('spending')}${point('viewing')}`;

// Listed in the frozen order: ascending by id in code unit order ('-' < '.' < digits < '_').
const described = [
  ['a-keystore', 'seller-keystore-v1', 'ghostpay-keystore.json', true, { metaAddress: META }],
  ['a.master', 'stealth-master-v1', 'ghostpay-stealth-master.json', true, { chainId: 84532, metaAddress: META }],
  ['a1', 'stealth-keypair-v1', 'ghostpay-stealth-keypairs.json', true, { chainId: 84532 }],
  ['a2', 'stealth-keypair-v1', 'ghostpay-stealth-keypairs.json', false, { chainId: 11155111 }],
  ['a_public', 'stealth-public-v1', 'ghostpay-stealth-public.json', false, {}],
  ['b-reconciliation', 'reconciliation-vault-v1', 'reconciliation.json', true, { chainId: Number.MAX_SAFE_INTEGER }],
  ['c-tags', 'tag-archive-v1', 'ghostpay-tags.gpa', false, {}],
  ['d-payments', 'payment-journal-v1', 'ghostpay-wallet-attempts.txt', true, { chainId: 1 }],
  ['e-sweeps', 'sweep-journal-v1', 'ghostpay-sweeps.json', true, {}],
  ['f-settings', 'settings-exchange-v1', 'Settings_2.json', false, {}],
];

const artifacts = {};
const entries = described.map(([id, kind, filename, required, more]) => {
  const bytes = `synthetic artifact ${id}\n`;
  artifacts[id] = bytes;
  return { id, kind, filename, sha256: `0x${sha256(bytes).toString('hex')}`, byteLength: Buffer.byteLength(bytes), required, ...more };
});

const PASSPHRASE = 'cobalt lantern cedar harbor';

function valid({ id, note, passphrase = PASSPHRASE, openWith, sessionProfile, createdAt, list, notes, kdf = {}, salt, iv, indent, writer }) {
  const header = headerOf({ sessionProfile, createdAt, count: list.length, ...kdf, salt, iv });
  const body = { entries: list, ...(notes === undefined ? {} : { notes }) };
  return {
    id, note, passphrase, ...(openWith === undefined ? {} : { openWith }), saltHex: salt.toString('hex'), ivHex: iv.toString('hex'),
    writer, ...(list === entries ? { artifacts } : {}), header, document: { format: FORMAT, version: 1, sessionProfile, createdAt, ...body },
    file: seal(header, passphrase, canonical(body), { indent }),
  };
}

const first = {
  sessionProfile: 'standard', createdAt: '2026-12-24T08:00:00Z', list: entries.slice(0, 1),
  kdf: { N: 2 ** 14 }, salt: Buffer.from('303132333435363738393a3b3c3d3e3f', 'hex'), iv: Buffer.from('c0c1c2c3c4c5c6c7c8c9cacb', 'hex'),
};
const files = [
  valid({
    id: 'inventory-001', note: 'every artifact kind, both optional entry members, notes, production cost', writer: true,
    sessionProfile: 'standard', createdAt: '2026-12-24T07:00:00Z', list: entries, notes: 'Synthetic "notes" \\ with every ~ kind.',
    salt: Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'), iv: Buffer.from('f0f1f2f3f4f5f6f7f8f9fafb', 'hex'),
  }),
  // Sealed from a ligature and a precomposed letter, opened with the ligature kept and the letter decomposed,
  // so only NFKC (not NFC, NFD or NFKD) reproduces the sealed key input.
  valid({
    id: 'inventory-002', note: 'ephemeral profile, one entry, no notes; passphrase NFKC normalisation', writer: true,
    passphrase: 'caf\u00e9 \ufb01ctional harbor lantern 42', openWith: 'cafe\u0301 \ufb01ctional harbor lantern 42',
    sessionProfile: 'tor-ephemeral', createdAt: '2028-02-29T23:59:59Z', list: entries.slice(1, 2),
    kdf: { N: 2 ** 14 }, salt: Buffer.alloc(16, 0x5a), iv: Buffer.alloc(12, 0xa5),
  }),
  valid({
    ...first, id: 'inventory-003', note: 'reader only: r 1, p 2, 64 byte salt, one line JSON', writer: false,
    kdf: { N: 2 ** 14, r: 1, p: 2 }, salt: Buffer.alloc(64, 0x11), indent: 0,
  }),
  valid({
    ...first, id: 'inventory-004', note: 'reader only: highest cost N 2^18, r 2', writer: false,
    kdf: { N: 2 ** 18, r: 2 }, salt: Buffer.alloc(16, 0x22),
  }),
];

// The base of the refusals: one entry, lowest cost, so each derivation is cheap.
const control = valid({ ...first, id: 'control', note: '', writer: false });
const base = control.file;
const body = canonical({ entries: first.list });
const WRONG = 'error.stealthExport.wrongPassphraseOrModified';
const INVALID = 'error.stealthExport.invalidFile';
const VERSION = 'error.stealthExport.unsupportedVersion';
const edit = (change) => {
  const file = JSON.parse(base);
  change(file);
  return JSON.stringify(file, null, 2);
};
const sealed = (plaintext, over = {}, options = {}) => seal({ ...control.header, ...over }, PASSPHRASE, plaintext, options);
const flipHex = (hex) => hex.slice(0, -1) + (parseInt(hex.slice(-1), 16) ^ 1).toString(16);

const invalid = [];
const refuse = (note, error, file, { passphrase = PASSPHRASE, kdf = error === WRONG } = {}) =>
  invalid.push({ id: `inventory-bad-${String(invalid.length + 1).padStart(3, '0')}`, note, passphrase, error, kdf, file });

refuse('wrong passphrase', WRONG, base, { passphrase: `${PASSPHRASE}!` });
refuse('one flipped ciphertext bit', WRONG, edit((f) => { f.ciphertext = flipHex(f.ciphertext); }));
refuse('ciphertext one byte short', WRONG, edit((f) => { f.ciphertext = f.ciphertext.slice(0, -2); }));
refuse('file cut short', INVALID, base.slice(0, -3));
refuse('version 2', VERSION, edit((f) => { f.version = 2; }));
refuse('format version 2', VERSION, edit((f) => { f.format = 'ghostpay-backup-inventory-v2'; }));
refuse('another format', INVALID, edit((f) => { f.format = 'ghostpay-backup-inventory'; }));
refuse('changed sessionProfile', WRONG, edit((f) => { f.sessionProfile = 'tor-ephemeral'; }));
refuse('changed createdAt', WRONG, edit((f) => { f.createdAt = '2026-12-24T08:00:01Z'; }));
refuse('changed count', WRONG, edit((f) => { f.count = 2; }));
refuse('changed salt', WRONG, edit((f) => { f.kdf.salt = flipHex(f.kdf.salt); }));
refuse('changed iv', WRONG, edit((f) => { f.cipher.iv = flipHex(f.cipher.iv); }));
refuse('changed N within bounds', WRONG, edit((f) => { f.kdf.N = 2 ** 15; }));
refuse('changed r within bounds', WRONG, edit((f) => { f.kdf.r = 7; }));
refuse('changed p within bounds', WRONG, edit((f) => { f.kdf.p = 2; }));
refuse('N above 2^18', INVALID, edit((f) => { f.kdf.N = 2 ** 19; }));
refuse('N below 2^14', INVALID, edit((f) => { f.kdf.N = 2 ** 13; }));
refuse('N not a power of two', INVALID, edit((f) => { f.kdf.N = 3 * 2 ** 13; }));
refuse('r above 8', INVALID, edit((f) => { f.kdf.r = 9; }));
refuse('r zero', INVALID, edit((f) => { f.kdf.r = 0; }));
refuse('p above 2', INVALID, edit((f) => { f.kdf.p = 3; }));
refuse('dkLen 31', INVALID, edit((f) => { f.kdf.dkLen = 31; }));
refuse('salt of 15 bytes', INVALID, edit((f) => { f.kdf.salt = f.kdf.salt.slice(0, 32); }));
refuse('salt of 65 bytes', INVALID, edit((f) => { f.kdf.salt = `0x${'11'.repeat(65)}`; }));
refuse('iv of 11 bytes', INVALID, edit((f) => { f.cipher.iv = f.cipher.iv.slice(0, -2); }));
refuse('tagLength 96', INVALID, edit((f) => { f.cipher.tagLength = 96; }));
refuse('uppercase ciphertext hex', INVALID, edit((f) => { f.ciphertext = `0x${f.ciphertext.slice(2).toUpperCase()}`; }));
refuse('ciphertext of 17 bytes', INVALID, edit((f) => { f.ciphertext = f.ciphertext.slice(0, 36); }));
refuse('unknown outer key', INVALID, edit((f) => { f.note = 'x'; }));
refuse('duplicate outer key', INVALID, base.replace('"version": 1,', '"version": 1,\n  "version": 1,'));
refuse('sealed under another domain', WRONG, sealed(body, {}, { domain: 'GhostPay.backup-inventory.v2' }));
// Authentic files (the reader derives and decrypts) with a body it must still refuse.
const authentic = { kdf: true };
refuse('authentic, body not canonical', INVALID, sealed(JSON.stringify({ entries: first.list }, null, 1).replaceAll('\n', '')), authentic);
refuse('authentic, count differs from entries', INVALID, sealed(body, { count: 2 }), authentic);
refuse('authentic, entries not sorted', INVALID, sealed(canonical({ entries: [entries[1], entries[0]] }), { count: 2 }), authentic);
refuse('authentic, unknown body key', INVALID, sealed(canonical({ entries: first.list, other: 1 })), authentic);
refuse('authentic, filename with ".."', INVALID, sealed(canonical({ entries: [{ ...entries[0], filename: 'a..json' }] })), authentic);

const text = `${JSON.stringify({ format: FORMAT, domain: DOMAIN, valid: files, invalid }, null, 2)}\n`;

if (process.argv.includes('--check')) {
  let committed;
  try {
    committed = readFileSync(OUT, 'utf8');
  } catch {
    console.error('backup-inventory.json is missing or unreadable; run: node test-vectors/generate-backup-inventory.mjs');
    process.exit(1);
  }
  if (committed !== text) {
    console.error('backup-inventory.json differs from the generator output. Investigate; never edit expected values by hand.');
    process.exit(1);
  }
  console.log('backup-inventory.json is up to date');
} else {
  writeFileSync(OUT, text);
  console.log(`wrote ${files.length} valid and ${invalid.length} invalid backup inventory vectors`);
}
