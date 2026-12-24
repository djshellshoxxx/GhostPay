// Generates attempt-journal-v1.json: frozen recovery vectors for the encrypted wallet-attempt journal backup (format v1,
// apps/web/src/lib/attemptJournalPortable.ts). Run from the repo root:
//   node test-vectors/generate-attempt-journal.mjs           (writes test-vectors/attempt-journal-v1.json)
//   node test-vectors/generate-attempt-journal.mjs --check   (fails unless the committed file equals a fresh run byte for byte)
// node:crypto only (scrypt, AES-256-GCM); the app codec is never imported, so the consumer is a cross-implementation check.
//   file      = DOMAIN || hex(salt 16) || hex(iv 12) || hex(ciphertext || tag 16), lowercase hex
//   key       = scrypt(NFKC(passphrase), salt, N=2^17, r=8, p=1, 32 bytes)
//   AAD       = the DOMAIN bytes
//   plaintext = JSON [active records, dismissed payments]; the second list is an array of full records, or compact guards
//               {"version":2,"guards":[[id,key,chainId,account,createdAt,txDigest,hash,nonce,replacements], ...]} with
//               absent trailing members omitted and null for an absent member before a present one
// Passphrases, salts, IVs and record values are fixed synthetic TEST-ONLY values. Never reuse them.
import { createCipheriv, scryptSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = resolve(dirname(fileURLToPath(import.meta.url)), 'attempt-journal-v1.json');
const DOMAIN = 'GhostPay.wallet-attempts.v1.scrypt-131072-8-1.aes-256-gcm.';

function seal({ passphrase, salt, iv, plaintext }) {
  const key = scryptSync(passphrase.normalize('NFKC'), salt, 32, { N: 131072, r: 8, p: 1, maxmem: 2 ** 29 });
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(DOMAIN, 'utf8'));
  const sealed = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return DOMAIN + Buffer.concat([salt, iv, sealed]).toString('hex');
}

const word = (digit) => `0x${digit.repeat(64)}`;
const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const record = (n, kind, status, more = {}) => ({
  id: id(n), key: word(String(n)), chainId: 84532, account: `0x${'5'.repeat(40)}`, kind, createdAt: 1_700_000_000_000 + n, status, ...more,
});

const active = [
  record(1, 'payment', 'unknown'),
  record(2, 'payment', 'submitted', { hash: word('a'), txDigest: word('b'), nonce: 37, replacements: [word('c'), word('d')] }),
  record(3, 'approval', 'submitted', { hash: word('e') }),
  record(4, 'registry', 'unknown', { txDigest: word('f') }),
  record(5, 'transaction', 'submitted', { hash: word('9'), nonce: 0 }),
];
const dismissed = [
  record(6, 'payment', 'unknown'),
  record(7, 'payment', 'submitted', { hash: word('8'), txDigest: word('0'), nonce: 12 }),
];

// Compact guards. A guard is a dismissed payment: `kind` is `payment`, and `status` is `submitted` exactly when the row
// has a hash. Rows and the records they stand for are written out separately, so neither is derived from the other.
const guardRecords = [
  record(8, 'payment', 'submitted', { hash: word('1'), txDigest: word('2'), nonce: 7, replacements: [word('3'), word('4')] }),
  record(9, 'payment', 'unknown'),
  record(10, 'payment', 'unknown', { key: `0x${'10'.repeat(32)}`, txDigest: word('5') }),
  record(11, 'payment', 'submitted', { key: `0x${'11'.repeat(32)}`, hash: word('6') }),
  record(12, 'payment', 'submitted', { key: `0x${'12'.repeat(32)}`, hash: word('7'), nonce: 4 }),
];
const ACCOUNT = `0x${'5'.repeat(40)}`;
const AT = 1_700_000_000_000;
const guardRows = [
  [id(8), word('8'), 84532, ACCOUNT, AT + 8, word('2'), word('1'), 7, [word('3'), word('4')]], // all members
  [id(9), word('9'), 84532, ACCOUNT, AT + 9], // every optional member omitted
  [id(10), `0x${'10'.repeat(32)}`, 84532, ACCOUNT, AT + 10, word('5')], // trailing members omitted
  [id(11), `0x${'11'.repeat(32)}`, 84532, ACCOUNT, AT + 11, null, word('6')], // null before a present member
  [id(12), `0x${'12'.repeat(32)}`, 84532, ACCOUNT, AT + 12, null, word('7'), 4],
];
const guarded = (version) => JSON.stringify([active, { version, guards: guardRows }]);

const PASSPHRASE = 'violet comet maple lantern';
const inputs = [
  {
    id: 'attempts-001', note: 'every record kind and optional field, two dismissed payments',
    passphrase: PASSPHRASE, salt: Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex'), iv: Buffer.from('f0f1f2f3f4f5f6f7f8f9fafb', 'hex'),
    plaintext: JSON.stringify([active, dismissed]),
  },
  {
    // Sealed from a ligature and a precomposed letter, opened with the ligature kept and the letter decomposed,
    // so only NFKC (not NFC, NFD or NFKD) reproduces the sealed key input.
    id: 'attempts-002', note: 'empty lists; passphrase NFKC normalisation',
    passphrase: 'caf\u00e9 \ufb01ctional harbor lantern 42', openWith: 'cafe\u0301 \ufb01ctional harbor lantern 42',
    salt: Buffer.alloc(16, 0x5a), iv: Buffer.alloc(12, 0xa5), plaintext: '[[],[]]',
  },
  {
    id: 'attempts-003', note: 'dismissed payments as compact guards, every row shape', passphrase: PASSPHRASE,
    salt: Buffer.from('101112131415161718191a1b1c1d1e1f', 'hex'), iv: Buffer.from('e0e1e2e3e4e5e6e7e8e9eaeb', 'hex'),
    plaintext: guarded(2), records: [active, guardRecords],
  },
];

const valid = inputs.map((v) => ({
  id: v.id, note: v.note, passphrase: v.passphrase, ...(v.openWith === undefined ? {} : { openWith: v.openWith }),
  saltHex: v.salt.toString('hex'), ivHex: v.iv.toString('hex'), plaintext: v.plaintext,
  ...(v.records === undefined ? {} : { records: v.records }), file: seal(v),
}));

const base = valid[0].file;
const flip = (at) => base.slice(0, at) + (parseInt(base[at], 16) ^ 1).toString(16) + base.slice(at + 1);
const HEADER = DOMAIN.length + 2 * (16 + 12);
const invalid = [
  { id: 'attempts-bad-001', note: 'wrong passphrase', passphrase: 'violet comet maple lantern!', file: base, error: 'auth' },
  { id: 'attempts-bad-002', note: 'one flipped ciphertext byte', passphrase: PASSPHRASE, file: flip(HEADER + 1), error: 'auth' },
  { id: 'attempts-bad-003', note: 'truncated by one byte', passphrase: PASSPHRASE, file: base.slice(0, -2), error: 'auth' },
  { id: 'attempts-bad-004', note: 'truncated to salt, IV and tag length', passphrase: PASSPHRASE, file: base.slice(0, HEADER + 32), error: 'format' },
  { id: 'attempts-bad-005', note: 'changed version', passphrase: PASSPHRASE, file: base.replace('.v1.', '.v2.'), error: 'format' },
  { id: 'attempts-bad-006', note: 'changed domain (scrypt cost)', passphrase: PASSPHRASE, file: base.replace('scrypt-131072', 'scrypt-65536'), error: 'format' },
  {
    // Authenticates; only the record check refuses it.
    id: 'attempts-bad-007', note: 'unknown guard version', passphrase: PASSPHRASE, error: 'records',
    file: seal({
      passphrase: PASSPHRASE, salt: Buffer.from('202122232425262728292a2b2c2d2e2f', 'hex'),
      iv: Buffer.from('d0d1d2d3d4d5d6d7d8d9dadb', 'hex'), plaintext: guarded(3),
    }),
  },
];

const text = `${JSON.stringify({ format: DOMAIN, valid, invalid }, null, 2)}\n`;

if (process.argv.includes('--check')) {
  let committed;
  try {
    committed = readFileSync(OUT, 'utf8');
  } catch {
    console.error('attempt-journal-v1.json is missing or unreadable; run: node test-vectors/generate-attempt-journal.mjs');
    process.exit(1);
  }
  if (committed !== text) {
    console.error('attempt-journal-v1.json differs from the generator output. Investigate; never edit expected values by hand.');
    process.exit(1);
  }
  console.log('attempt-journal-v1.json is up to date');
} else {
  writeFileSync(OUT, text);
  console.log(`wrote ${valid.length} valid and ${invalid.length} invalid journal vectors`);
}
