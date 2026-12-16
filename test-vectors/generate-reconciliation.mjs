// Generates reconciliation.json: frozen byte-level vectors for the encrypted reconciliation vault envelope
// (`ghostpay-reconciliation`, envelope version 1) carrying document versions 1, 2 and 3, plus negative cases. Run from the
// repo root:
//   node test-vectors/generate-reconciliation.mjs           (writes test-vectors/reconciliation.json)
//   node test-vectors/generate-reconciliation.mjs --check   (fails unless the committed file equals a fresh run, ignoring
//                                                            generatedAt and provenance.node)
// Built from the format as read in packages/ux-vault/src/reconciliation-portable.ts, never with that code: no @ghostpay
// package is imported, so packages/ux-vault/src/reconciliation-vectors.test.ts is a cross-implementation check.
//   envelope = JSON { format, version, sellerKeyId, chainId, salt, iv, ciphertext }   (the file's key order is part of the AAD;
//              the web app's scope order writes chainId before sellerKeyId, so both orders are valid and both are in the vectors)
//   key      = HKDF-SHA256(ikm = 32-byte viewing key, salt = 32-byte salt, info = "GhostPay/reconciliation/v1/aes-gcm|<sellerKeyId>:<chainId>") -> 32 bytes
//   cipher   = AES-256-GCM, 96-bit iv, 128-bit tag appended to the ciphertext (hex); AAD = JSON.stringify(header), where the header is
//              every envelope key except `ciphertext`, in file order
// The envelope, key derivation and cipher use node:crypto only (hkdfSync, createCipheriv). @noble/curves and
// @noble/hashes are used only to sign the archived receipts inside the version 2 and 3 documents (RFC 6979, low-s, as the
// seller-keystore and stealth-export generators do for their keys); the receipt digest is rebuilt here from its documented
// form (keccak256 over "GhostPay/receipt/v1\n" + canonical JSON of the payload).
// Expected migrated documents are computed here by migrated() from the five documented import rules (see MIGRATION below),
// never with the code under test; only the preview counts and the lists of invalid record ids are written out by hand per
// vector, and the consumer test re-lists the cutoff edges by hand. If this generator and the code ever disagree, stop and
// decide which one is right; do not edit an expected value to make a test pass.
// TEST-ONLY: the viewing key, signing key, seller identifiers, salts and IVs are fixed public values derived from
// readable labels. Never use them for anything but tests.
import { createCipheriv, createDecipheriv, createHash, hkdfSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'reconciliation.json');

const sha256 = (label) => createHash('sha256').update(label, 'utf8').digest();
const sha256hex = (label) => sha256(label).toString('hex');

// ---- fixed identities ------------------------------------------------------------------------------------------------
const VIEWING_KEY = sha256hex('GhostPay test-vector reconciliation: viewing key');
const OTHER_VIEWING_KEY = sha256hex('GhostPay test-vector reconciliation: another viewing key');
const SIGNING_KEY = sha256('GhostPay test-vector reconciliation: receipt signing key');
const SCOPE = { sellerKeyId: sha256hex('GhostPay test-vector reconciliation: seller A'), chainId: 84532 };
const OTHER_SELLER = { sellerKeyId: sha256hex('GhostPay test-vector reconciliation: seller B'), chainId: 84532 };
const OTHER_CHAIN = { sellerKeyId: SCOPE.sellerKeyId, chainId: 11155111 };
const MAX_RECORDS = 2000;
const MAX_INVOICES = 500;
const MAX_RECEIPTS = 500;
const MAX_TIME = 8_640_000_000_000_000; // the latest millisecond time the document accepts for cutoff and archive times

// ---- envelope --------------------------------------------------------------------------------------------------------
const HEADER_KEYS = ['format', 'version', 'sellerKeyId', 'chainId', 'salt', 'iv'];
// The web app builds its vault scope as { chainId, sellerKeyId } and the vault writes the header in the key order of the scope
// it is given, so backups the app really writes carry chainId first. Both orders are valid; the associated data follows the file.
const CHAIN_FIRST_KEYS = ['format', 'version', 'chainId', 'sellerKeyId', 'salt', 'iv'];

function headerFor(scope, salt, iv, order = HEADER_KEYS) {
  const header = { format: 'ghostpay-reconciliation', version: 1, sellerKeyId: scope.sellerKeyId, chainId: scope.chainId, salt, iv };
  return Object.fromEntries(order.map((key) => [key, header[key]]));
}

function derive(keyHex, scope, saltHex) {
  return Buffer.from(
    hkdfSync('sha256', Buffer.from(keyHex, 'hex'), Buffer.from(saltHex, 'hex'), `GhostPay/reconciliation/v1/aes-gcm|${scope.sellerKeyId}:${scope.chainId}`, 32),
  );
}

function encrypt({ keyHex, scope, salt, iv, aad, plaintext }) {
  const cipher = createCipheriv('aes-256-gcm', derive(keyHex, scope, salt), Buffer.from(iv, 'hex'));
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  return Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('hex');
}

function decrypt({ keyHex, scope, aad, envelope }) {
  const { salt, iv, ciphertext } = JSON.parse(envelope);
  const sealed = Buffer.from(ciphertext, 'hex');
  const decipher = createDecipheriv('aes-256-gcm', derive(keyHex, scope, salt), Buffer.from(iv, 'hex'));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]).toString('utf8');
}

/** Salt and IV are fixed per vector id (never reused across vectors); production writes use fresh randomness. */
function seal(id, document, { scope = SCOPE, keyHex = VIEWING_KEY, aad, plaintext, order, pretty = false } = {}) {
  const salt = sha256hex(`${id}|salt`);
  const iv = sha256hex(`${id}|iv`).slice(0, 24);
  const header = headerFor(scope, salt, iv, order);
  const canonicalAad = JSON.stringify(header);
  const usedAad = typeof aad === 'function' ? aad(header) : (aad ?? canonicalAad);
  const ciphertext = encrypt({ keyHex, scope, salt, iv, aad: usedAad, plaintext: plaintext ?? JSON.stringify(document) });
  return {
    header,
    canonicalAad,
    usedAad,
    ciphertext,
    scope,
    keyHex,
    // `pretty` only changes the whitespace of the file; the associated data is still the compact header JSON.
    envelope: pretty ? JSON.stringify({ ...header, ciphertext }, null, 2) : JSON.stringify({ ...header, ciphertext }),
  };
}

const authenticOf = (s) => ({ viewingKeyHex: s.keyHex, scope: s.scope, aad: s.usedAad });
const withKeyOrder = (parts, order) => JSON.stringify(Object.fromEntries(order.map((key) => [key, parts[key]])));
const flipHex = (text, index) => `${text.slice(0, index)}${text[index] === '0' ? '1' : '0'}${text.slice(index + 1)}`;

// ---- documents -------------------------------------------------------------------------------------------------------
const h32 = (tag, n) => `0x${tag.toString(16).padStart(2, '0')}${n.toString(16).padStart(62, '0')}`;
const h20 = (tag, n) => `0x${tag.toString(16).padStart(2, '0')}${n.toString(16).padStart(38, '0')}`;
const TOKEN = h20(0xc0, 1);
const tombstoneId = (scope, n) => `${scope.sellerKeyId}:${scope.chainId}:${h32(0x10, n)}:${h20(0xa0, n)}:${h32(0x20, n)}:0`;

/** One stored observation. Identity rule: id = sellerKeyId:chainId:transactionHash:stealthAddress:blockHash:logIndex. */
function record(scope, n, o) {
  const transactionHash = h32(0x10, n);
  const stealthAddress = h20(0xa0, n);
  const blockHash = h32(0x20, o.block);
  const logIndex = o.logIndex ?? 0;
  const r = {
    id: `${scope.sellerKeyId}:${scope.chainId}:${transactionHash}:${stealthAddress}:${blockHash}:${logIndex}`,
    version: 1,
    sellerKeyId: scope.sellerKeyId,
    chainId: scope.chainId,
    transactionHash,
    blockNumber: String(o.block),
    blockHash,
  };
  if (o.timestamp !== undefined) r.blockTimestamp = String(o.timestamp);
  r.logIndex = logIndex;
  r.stealthAddress = stealthAddress;
  r.asset = o.asset ?? 'native';
  r.amountMinorUnits = o.amount;
  r.viewTagMatched = o.viewTagMatched ?? true;
  if (o.invoiceDigest !== undefined) r.invoiceDigest = o.invoiceDigest;
  r.recordedAt = o.recordedAt;
  r.evidenceStatus = o.status ?? 'verified-at-scan';
  if (o.lateAcceptedAt !== undefined) r.lateAcceptedAt = o.lateAcceptedAt;
  r.evidenceSource = o.source ?? 'verified-router-scan';
  r.provenance = o.provenance;
  return r;
}

function registeredInvoice(scope, n, o) {
  return {
    version: 1,
    invoiceDigest: h32(0x30, n),
    nonce: sha256hex(`GhostPay test-vector reconciliation: invoice nonce ${n}`).slice(0, 32),
    chainId: scope.chainId,
    asset: o.asset ?? 'native',
    expectedNetMinorUnits: o.net,
    createdAt: o.createdAt,
    expiresAt: o.expiresAt,
    registeredAt: o.registeredAt,
  };
}

const RECEIPT_DOMAIN = 'GhostPay/receipt/v1\n';
const SIGNER = bytesToHex(secp256k1.getPublicKey(SIGNING_KEY, true));

/** Seller receipt: signature = low-s secp256k1 over keccak256(domain + canonical payload JSON), keys sorted, no whitespace. */
function signedReceipt(chainId, o) {
  const payload = {
    amountMinorUnits: o.amount,
    asset: o.asset ?? 'native',
    chainId,
    invoiceDigest: o.invoiceDigest,
    issuedAt: o.issuedAt,
    signerPublicKey: SIGNER,
    stealthAddress: o.stealthAddress,
    txHash: o.txHash,
    version: 1,
  };
  const digest = keccak_256(Buffer.concat([Buffer.from(RECEIPT_DOMAIN, 'utf8'), Buffer.from(JSON.stringify(payload), 'utf8')]));
  const signature = bytesToHex(secp256k1.sign(digest, SIGNING_KEY, { prehash: false, lowS: true }));
  return { ...payload, signature };
}

const archived = (receipt, archivedAt) => ({ receipt, archivedAt });
const legacyDoc = (version, fields) => ({ version, ...fields });

// Document 1 (legacy): records, reorg cutoff block (no time), tombstones, saturation flag. No invoices, receipts or cutoff time.
const R1 = record(SCOPE, 1, { block: 100, timestamp: 1_699_990_000, amount: '1000000000000000', invoiceDigest: h32(0x30, 1), recordedAt: 1_699_999_000_000, lateAcceptedAt: 1_699_999_500_000, provenance: 'live-scan' });
const R2 = record(SCOPE, 2, { block: 101, asset: TOKEN, amount: '25000000', viewTagMatched: false, status: 'pending-at-scan', source: 'router-scan-candidate', recordedAt: 1_699_999_100_000, provenance: 'live-scan' });
const R3 = record(SCOPE, 3, { block: 90, timestamp: 1_699_980_000, amount: '7', status: 'invalidated-after-reorg', recordedAt: 1_699_998_000_000, provenance: 'imported-history' });
const R4 = record(SCOPE, 4, { block: 115, timestamp: 1_699_992_000, amount: '42', recordedAt: 1_699_999_200_000, provenance: 'live-scan' });
const DOC1 = legacyDoc(1, { records: [R1, R2, R3, R4], invalidatedFrom: '120', tombstones: [R4.id, tombstoneId(SCOPE, 99)], saturated: false });

// Document 2: adds registered invoices and archived receipts. Still no cutoff time.
const R5 = record(SCOPE, 5, { block: 200, timestamp: 1_699_995_000, amount: '500', invoiceDigest: h32(0x30, 5), recordedAt: 1_699_999_300_000, provenance: 'live-scan' });
const R6 = record(SCOPE, 6, { block: 201, timestamp: 1_699_995_100, asset: TOKEN, amount: '999', recordedAt: 1_699_999_400_000, provenance: 'imported-history' });
const I1 = registeredInvoice(SCOPE, 5, { net: '500', createdAt: 1_699_990_000, expiresAt: 1_700_090_000, registeredAt: 1_699_989_000_000 });
const I2 = registeredInvoice(SCOPE, 6, { asset: TOKEN, net: '999', createdAt: 1_699_990_500, expiresAt: 1_700_090_500, registeredAt: 1_699_989_500_000 });
const RC1 = signedReceipt(SCOPE.chainId, { invoiceDigest: I1.invoiceDigest, txHash: R5.transactionHash, stealthAddress: R5.stealthAddress, amount: '500', issuedAt: 1_699_996_000 });
const DOC2 = legacyDoc(2, { records: [R5, R6], invalidatedFrom: null, tombstones: [], saturated: false, invoices: [I1, I2], receipts: [archived(RC1, 1_699_999_450_000)] });

// Document 3 (current): adds the reorg cutoff time `invalidatedAt`.
const R7 = record(SCOPE, 7, { block: 310, timestamp: 1_699_996_000, amount: '12345', invoiceDigest: h32(0x30, 7), recordedAt: 1_699_999_500_000, provenance: 'live-scan' });
const R8 = record(SCOPE, 8, { block: 311, timestamp: 1_699_996_100, amount: '88', viewTagMatched: false, status: 'unverified-at-scan', recordedAt: 1_699_999_600_000, provenance: 'live-scan' });
const I3 = registeredInvoice(SCOPE, 7, { net: '12345', createdAt: 1_699_995_500, expiresAt: 1_700_095_500, registeredAt: 1_699_995_000_000 });
const RC2 = signedReceipt(SCOPE.chainId, { invoiceDigest: I3.invoiceDigest, txHash: R7.transactionHash, stealthAddress: R7.stealthAddress, amount: '12345', issuedAt: 1_699_997_000 });
const RC3 = signedReceipt(SCOPE.chainId, { invoiceDigest: I2.invoiceDigest, txHash: h32(0x40, 1), stealthAddress: h20(0xb0, 1), asset: TOKEN, amount: '999', issuedAt: 1_699_997_500 });
const DOC3 = legacyDoc(3, {
  records: [R7, R8],
  invalidatedFrom: '300',
  invalidatedAt: 1_699_999_900_000,
  tombstones: [tombstoneId(SCOPE, 98)],
  saturated: false,
  invoices: [I3],
  receipts: [archived(RC2, 1_699_999_700_000), archived(RC3, 1_699_999_800_000)],
});

// Document 3, saturated: the vault reached its invalidation capacity, so the cutoff covers imported observations.
// A record is covered when its block is AT OR ABOVE the cutoff block and it was recorded STRICTLY BEFORE the cutoff time.
// R14 to R17 sit on the four edges of that rule (one more at each side of each edge), so no boundary can move unnoticed.
const CUT_BLOCK = 100;
const CUT_AT = 1_700_000_000_000;
const R9 = record(SCOPE, 9, { block: 150, timestamp: 1_699_993_000, amount: '3', recordedAt: 1_699_999_000_000, provenance: 'live-scan' });
const R10 = record(SCOPE, 10, { block: 90, timestamp: 1_699_980_100, amount: '4', recordedAt: 1_699_999_000_000, provenance: 'live-scan' });
const R11 = record(SCOPE, 11, { block: 150, logIndex: 1, timestamp: 1_699_993_000, amount: '5', recordedAt: CUT_AT + 500, provenance: 'imported-history' });
const R14 = record(SCOPE, 14, { block: CUT_BLOCK, timestamp: 1_699_990_000, amount: '6', recordedAt: 1_699_999_000_000, provenance: 'live-scan' }); // block == cutoff block: covered
const R15 = record(SCOPE, 15, { block: CUT_BLOCK - 1, timestamp: 1_699_989_900, amount: '7', recordedAt: 1_699_999_000_000, provenance: 'live-scan' }); // block one below: not covered
const R16 = record(SCOPE, 16, { block: 150, timestamp: 1_699_993_100, amount: '8', recordedAt: CUT_AT - 1, provenance: 'imported-history' }); // recorded one ms before the cutoff time: covered
const R17 = record(SCOPE, 17, { block: 150, timestamp: 1_699_993_200, amount: '9', recordedAt: CUT_AT, provenance: 'imported-history' }); // recorded exactly at the cutoff time: not covered
const DOC4 = legacyDoc(3, { records: [R9, R10, R11, R14, R15, R16, R17], invalidatedFrom: String(CUT_BLOCK), invalidatedAt: CUT_AT, tombstones: [], saturated: true, invoices: [], receipts: [] });

// A cutoff block with NO cutoff time (documents 1 and 2 cannot carry a time; document 3 writes `invalidatedAt: null`, which
// is what a vault writes after merging a cutoff from a legacy backup). With no time to compare, a saturated vault covers every
// record at or above the cutoff block, whenever it was recorded: R19 and R20 are covered (R20 was recorded far in the future),
// R18, one block below, is not. The unsaturated twin shows that the cutoff alone invalidates nothing on import into an empty
// vault: it is only carried over, for later imports.
const FAR_FUTURE = 4_102_444_800_000;
const R18 = record(SCOPE, 18, { block: CUT_BLOCK - 1, timestamp: 1_699_989_000, amount: '11', recordedAt: 1_699_999_000_000, provenance: 'live-scan' }); // one block below: not covered
const R19 = record(SCOPE, 19, { block: CUT_BLOCK, timestamp: 1_699_990_000, amount: '12', recordedAt: 1_699_999_000_000, provenance: 'live-scan' }); // block == cutoff block: covered
const R20 = record(SCOPE, 20, { block: 150, timestamp: 1_699_993_000, amount: '13', recordedAt: FAR_FUTURE, provenance: 'imported-history' }); // above, recorded long after: still covered
const NO_TIME_RECORDS = [R18, R19, R20];
const DOC5 = legacyDoc(1, { records: NO_TIME_RECORDS, invalidatedFrom: String(CUT_BLOCK), tombstones: [], saturated: true });
const DOC6 = legacyDoc(2, { records: NO_TIME_RECORDS, invalidatedFrom: String(CUT_BLOCK), tombstones: [], saturated: true, invoices: [], receipts: [] });
const DOC7 = legacyDoc(3, { records: NO_TIME_RECORDS, invalidatedFrom: String(CUT_BLOCK), invalidatedAt: null, tombstones: [], saturated: true, invoices: [], receipts: [] });
const DOC8 = legacyDoc(1, { records: NO_TIME_RECORDS, invalidatedFrom: String(CUT_BLOCK), tombstones: [], saturated: false });

// The minimal version 3 document every refusal below is built from. It is also a valid vector (positive control): refusals
// that collapse into the generic could-not-decrypt code would otherwise pass for the wrong reason if this document were defective.
const R12 = record(SCOPE, 12, { block: 400, timestamp: 1_699_997_000, amount: '1', recordedAt: 1_699_999_000_000, provenance: 'live-scan' });
const base = (extra = {}) => ({ version: 3, records: [R12], invalidatedFrom: null, invalidatedAt: null, tombstones: [], saturated: false, invoices: [], receipts: [], ...extra });
const BASE = seal('negative-base', base());
const baseParts = { ...BASE.header, ciphertext: BASE.ciphertext };
const BASE_PREVIEW = { readOnly: false, recordCount: 1, invalidatedCount: 0, invoiceCount: 0, receiptCount: 0, receiptSkippedCount: 0 };

// MIGRATION (rules the vectors freeze; importing into an empty vault is what previewImport/activateImport do):
//  1. every imported record gets provenance "imported-history", whatever it was in the backup;
//  2. a record already "invalidated-after-reorg", or whose id is in the document's tombstones, is stored invalid;
//  3. in a saturated document, a record at or above invalidatedFrom is stored invalid when it was recorded strictly before
//     invalidatedAt, or whatever its recorded time when the document has no cutoff time (invalidatedAt null or absent);
//     an unsaturated document invalidates nothing by its cutoff alone;
//  4. documents 1 and 2 gain invoices/receipts [] (document 1) and invalidatedAt null (documents 1 and 2); the result is version 3;
//  5. tombstones, invalidatedFrom, invalidatedAt (when present), saturated, invoices and receipts carry over unchanged.
function migrated(doc, invalidIds) {
  return {
    version: 3,
    records: doc.records.map((r) => ({ ...r, provenance: 'imported-history', ...(invalidIds.includes(r.id) ? { evidenceStatus: 'invalidated-after-reorg' } : {}) })),
    invalidatedFrom: doc.invalidatedFrom,
    invalidatedAt: doc.invalidatedAt ?? null,
    tombstones: doc.tombstones,
    saturated: doc.saturated,
    invoices: doc.invoices ?? [],
    receipts: doc.receipts ?? [],
  };
}

const valid = [
  {
    id: 'envelope-v1-document-v1-legacy',
    note: 'legacy document: records of every provenance and status, a tombstoned record, a cutoff block without a time, no invoices or receipts',
    doc: DOC1,
    invalid: [R3.id, R4.id],
    preview: { readOnly: false, recordCount: 4, invalidatedCount: 2, invoiceCount: 0, receiptCount: 0, receiptSkippedCount: 0 },
  },
  {
    id: 'envelope-v1-document-v2',
    note: 'adds registered invoices and a signed archived receipt; no cutoff time',
    doc: DOC2,
    invalid: [],
    preview: { readOnly: false, recordCount: 2, invalidatedCount: 0, invoiceCount: 2, receiptCount: 1, receiptSkippedCount: 0 },
  },
  {
    id: 'envelope-v1-document-v3',
    note: 'current document: cutoff block and time, tombstone, one invoice, two signed receipts, a quarantined record',
    doc: DOC3,
    invalid: [],
    preview: { readOnly: false, recordCount: 2, invalidatedCount: 0, invoiceCount: 1, receiptCount: 2, receiptSkippedCount: 0 },
  },
  {
    id: 'envelope-v1-document-v3-saturated-cutoff',
    note: 'saturated document: a record becomes invalid only when its block is at or above the cutoff block and it was recorded strictly before the cutoff time; four records sit on those edges',
    doc: DOC4,
    invalid: [R9.id, R14.id, R16.id],
    preview: { readOnly: true, recordCount: 7, invalidatedCount: 3, invoiceCount: 0, receiptCount: 0, receiptSkippedCount: 0 },
  },
  {
    id: 'envelope-v1-document-v3-minimal-control',
    sealId: 'negative-base',
    note: 'positive control: the exact envelope the header, AAD, key, scope and document refusals are derived from (one record, nothing else)',
    doc: base(),
    invalid: [],
    preview: BASE_PREVIEW,
  },
  {
    id: 'envelope-v1-document-v3-chain-id-first',
    order: CHAIN_FIRST_KEYS,
    note: 'the control document with chainId written before sellerKeyId and the associated data rebuilt from that file order, as the web app writes it',
    doc: base(),
    invalid: [],
    preview: BASE_PREVIEW,
  },
  {
    id: 'envelope-v1-document-v1-saturated-cutoff-no-time',
    note: 'legacy saturated document with a cutoff block and no cutoff time: records at and above the block are stored invalid whenever they were recorded, the record one block below is not',
    doc: DOC5,
    invalid: [R19.id, R20.id],
    preview: { readOnly: true, recordCount: 3, invalidatedCount: 2, invoiceCount: 0, receiptCount: 0, receiptSkippedCount: 0 },
  },
  {
    id: 'envelope-v1-document-v2-saturated-cutoff-no-time',
    note: 'version 2 saturated document with a cutoff block and no cutoff time (same records and outcome as the version 1 one)',
    doc: DOC6,
    invalid: [R19.id, R20.id],
    preview: { readOnly: true, recordCount: 3, invalidatedCount: 2, invoiceCount: 0, receiptCount: 0, receiptSkippedCount: 0 },
  },
  {
    id: 'envelope-v1-document-v3-saturated-cutoff-null-time',
    note: 'version 3 saturated document whose invalidatedAt is null, as a vault writes it after merging a legacy cutoff (same records and outcome)',
    doc: DOC7,
    invalid: [R19.id, R20.id],
    preview: { readOnly: true, recordCount: 3, invalidatedCount: 2, invoiceCount: 0, receiptCount: 0, receiptSkippedCount: 0 },
  },
  {
    id: 'envelope-v1-document-v1-unsaturated-cutoff-no-time',
    note: 'the same three records and cutoff block without saturation: nothing is stored invalid, the cutoff is only carried over',
    doc: DOC8,
    invalid: [],
    preview: { readOnly: false, recordCount: 3, invalidatedCount: 0, invoiceCount: 0, receiptCount: 0, receiptSkippedCount: 0 },
  },
  {
    id: 'envelope-v1-document-v3-cutoff-block-zero',
    note: 'cutoff block "0" is a valid block (not a missing one) and is carried over as written',
    doc: base({ invalidatedFrom: '0', invalidatedAt: null }),
    invalid: [],
    preview: BASE_PREVIEW,
  },
  {
    id: 'envelope-v1-document-v3-tombstones-at-cap-2000',
    note: 'exactly 2000 tombstones (the cap) are accepted, all carried over, and do not saturate the vault; the ids are the scope prefix plus a counter, which is all validation requires',
    doc: base({ tombstones: Array.from({ length: MAX_RECORDS }, (_, n) => `${SCOPE.sellerKeyId}:${SCOPE.chainId}:${n}`) }),
    invalid: [],
    preview: BASE_PREVIEW,
  },
  {
    id: 'envelope-v1-document-v3-times-at-the-latest-time',
    note: 'a reorg cutoff time and an archive time of exactly 8640000000000000 milliseconds are accepted',
    doc: base({ invalidatedFrom: '300', invalidatedAt: MAX_TIME, receipts: [archived(RC1, MAX_TIME)] }),
    invalid: [],
    preview: { ...BASE_PREVIEW, receiptCount: 1 },
  },
  {
    id: 'envelope-v1-document-v3-pretty-printed-envelope',
    sealId: 'negative-base',
    pretty: true,
    note: 'the control envelope re-indented with two spaces: the associated data is rebuilt from the parsed header (compact JSON, key order from the file), never taken from the file bytes',
    doc: base(),
    invalid: [],
    preview: BASE_PREVIEW,
  },
].map((v) => {
  const s = seal(v.sealId ?? v.id, v.doc, { order: v.order, pretty: v.pretty });
  return {
    id: v.id,
    note: v.note,
    documentVersion: v.doc.version,
    envelope: s.envelope,
    aad: s.canonicalAad,
    document: v.doc,
    expected: { preview: v.preview, migrated: migrated(v.doc, v.invalid) },
  };
});

// ---- negatives -------------------------------------------------------------------------------------------------------
const ERR = {
  auth: 'error.reconciliationVault.couldNotDecryptOrValidateTheReconciliationData',
  format: 'error.reconciliationVault.invalidEncryptedReconciliationFormat',
  fields: 'error.reconciliationVault.invalidEncryptedReconciliationFields',
  scope: 'error.reconciliationVault.encryptedReconciliationDataBelongsToAnotherSellerOrChainScope',
  limit: 'error.reconciliationVault.invalidReconciliationDocumentOrRecordLimit',
  provenance: 'error.reconciliationVault.invalidReconciliationProvenance',
  recordScope: 'error.reconciliationVault.reconciliationRecordHasAnotherScope',
  receipt: 'error.reconciliationVault.invalidArchivedReceipt',
  receiptScope: 'error.reconciliationVault.archivedReceiptHasAnotherScope',
  cutoff: 'error.reconciliationVault.invalidReconciliationReorgCutoff',
  cutoffTime: 'error.reconciliationVault.invalidReconciliationReorgCutoffTime',
  duplicateRecord: 'error.reconciliationVault.duplicateReconciliationRecords',
  tombstone: 'error.reconciliationVault.invalidReconciliationTombstone',
  duplicateTombstone: 'error.reconciliationVault.duplicateReconciliationTombstones',
  duplicateInvoice: 'error.reconciliationVault.duplicateRegisteredInvoice',
  duplicateNonce: 'error.reconciliationVault.duplicateRegisteredInvoiceNonce',
  invoiceScope: 'error.reconciliationVault.registeredInvoiceHasAnotherScope',
  archivedAt: 'error.reconciliationVault.invalidArchivedReceiptTimestamp',
  invoice: 'error.reconciliationMatch.invalidRegisteredInvoice',
  duplicateReceipt: 'error.reconciliationVault.duplicateArchivedReceipt',
  invoiceDigest: 'error.reconciliationMatch.invalidRegisteredInvoiceDigest',
};

const negatives = [];
const add = (id, note, error, envelope, authentic) => negatives.push({ id, note, envelope, error, authentic });
const addSealed = (id, note, error, s) => add(id, note, error, s.envelope, authenticOf(s));

// Header key order is part of the AAD: the vault rebuilds it from the file's key order.
add('reordered-header-keys-chain-id-first', 'authentic envelope with chainId written before sellerKeyId', ERR.auth,
  withKeyOrder(baseParts, ['format', 'version', 'chainId', 'sellerKeyId', 'salt', 'iv', 'ciphertext']), authenticOf(BASE));
add('reordered-header-keys-iv-before-salt', 'authentic envelope with iv written before salt', ERR.auth,
  withKeyOrder(baseParts, ['format', 'version', 'sellerKeyId', 'chainId', 'iv', 'salt', 'ciphertext']), authenticOf(BASE));
add('reordered-header-keys-version-first', 'authentic envelope with version written before format', ERR.auth,
  withKeyOrder(baseParts, ['version', 'format', 'sellerKeyId', 'chainId', 'salt', 'iv', 'ciphertext']), authenticOf(BASE));

// The ciphertext is authentic under a different AAD than the one the vault rebuilds from the header.
const aadCases = [
  ['aad-trailing-space', 'AAD is the compact header JSON plus one trailing space', (header) => `${JSON.stringify(header)} `],
  ['aad-pretty-printed', 'AAD is the header JSON indented with two spaces', (header) => JSON.stringify(header, null, 2)],
  ['aad-omits-iv', 'AAD leaves the iv out of the header', (header) => JSON.stringify(Object.fromEntries(HEADER_KEYS.filter((k) => k !== 'iv').map((k) => [k, header[k]])))],
  ['aad-empty', 'no associated data at all', () => ''],
];
for (const [id, note, aad] of aadCases) addSealed(id, note, ERR.auth, seal(id, base(), { aad }));

// Single-byte damage to an authentic envelope.
add('flipped-ciphertext-byte', 'one bit flipped inside the encrypted body', ERR.auth, JSON.stringify({ ...BASE.header, ciphertext: flipHex(BASE.ciphertext, 10) }), null);
add('flipped-tag-byte', 'one bit flipped in the final tag byte', ERR.auth, JSON.stringify({ ...BASE.header, ciphertext: flipHex(BASE.ciphertext, BASE.ciphertext.length - 1) }), null);
add('flipped-salt-byte', 'one bit flipped in the salt (key and AAD both change)', ERR.auth, JSON.stringify({ ...BASE.header, salt: flipHex(BASE.header.salt, 5), ciphertext: BASE.ciphertext }), null);
add('flipped-iv-byte', 'one bit flipped in the iv (nonce and AAD both change)', ERR.auth, JSON.stringify({ ...BASE.header, iv: flipHex(BASE.header.iv, 5), ciphertext: BASE.ciphertext }), null);
add('ciphertext-one-byte-short', 'last tag byte removed; still even-length hex above the minimum', ERR.auth, JSON.stringify({ ...BASE.header, ciphertext: BASE.ciphertext.slice(0, -2) }), null);

// Header shape refusals (before any decryption).
add('ciphertext-shorter-than-a-tag', 'ciphertext below 32 hex characters', ERR.fields, JSON.stringify({ ...BASE.header, ciphertext: BASE.ciphertext.slice(0, 30) }), null);
add('salt-uppercase-hex', 'salt written in uppercase hex', ERR.fields, JSON.stringify({ ...BASE.header, salt: BASE.header.salt.toUpperCase(), ciphertext: BASE.ciphertext }), null);
add('header-extra-key', 'an unknown key in the envelope', ERR.format, JSON.stringify({ ...BASE.header, extra: 1, ciphertext: BASE.ciphertext }), null);
add('header-envelope-version-2', 'envelope version 2 is not supported', ERR.format, JSON.stringify({ ...BASE.header, version: 2, ciphertext: BASE.ciphertext }), null);
add('header-wrong-format-string', 'format names another GhostPay file type', ERR.format, JSON.stringify({ ...BASE.header, format: 'ghostpay-stealth-keypair-v1', ciphertext: BASE.ciphertext }), null);
add('header-iv-22-hex-characters', 'iv two hex characters short of 96 bits', ERR.fields, JSON.stringify({ ...BASE.header, iv: BASE.header.iv.slice(0, 22), ciphertext: BASE.ciphertext }), null);
add('ciphertext-odd-length', 'one hex digit appended to the ciphertext: long enough, but not whole bytes', ERR.fields, JSON.stringify({ ...BASE.header, ciphertext: `${BASE.ciphertext}0` }), null);
const upper = (text) => {
  if (text.toUpperCase() === text) throw new Error('uppercase vector would equal the canonical lowercase text');
  return text.toUpperCase();
};
add('header-iv-uppercase-hex', 'iv written in uppercase hex', ERR.fields, JSON.stringify({ ...BASE.header, iv: upper(BASE.header.iv), ciphertext: BASE.ciphertext }), null);
add('header-iv-32-hex-characters', 'iv of 32 hex characters (128 bits), eight over the 96-bit nonce', ERR.fields, JSON.stringify({ ...BASE.header, iv: `${BASE.header.iv}00000000`, ciphertext: BASE.ciphertext }), null);
add('header-salt-62-hex-characters', 'salt two hex characters short of 256 bits', ERR.fields, JSON.stringify({ ...BASE.header, salt: BASE.header.salt.slice(0, 62), ciphertext: BASE.ciphertext }), null);
add('ciphertext-uppercase-hex', 'ciphertext written in uppercase hex', ERR.fields, JSON.stringify({ ...BASE.header, ciphertext: upper(BASE.ciphertext) }), null);
add('header-missing-iv', 'the envelope has no iv key', ERR.format, JSON.stringify(Object.fromEntries(Object.entries(baseParts).filter(([key]) => key !== 'iv'))), null);
// The same key twice with the same value: JSON.parse (last one wins) reads exactly the control envelope, so a lenient parser would accept it.
const duplicateKeyText = JSON.stringify({ ...BASE.header, ciphertext: BASE.ciphertext }).replace(',"ciphertext":', `,"iv":${JSON.stringify(BASE.header.iv)},"ciphertext":`);
if (JSON.stringify(JSON.parse(duplicateKeyText)) !== BASE.envelope || duplicateKeyText === BASE.envelope) throw new Error('the duplicate-key vector must parse to the control envelope');
add('header-duplicate-key', 'the iv key written twice with the same value; a lenient JSON parser reads exactly the control envelope', ERR.format, duplicateKeyText, null);
add('header-chain-id-as-string', 'chainId written as the string "84532" instead of the number', ERR.scope, JSON.stringify({ ...BASE.header, chainId: String(SCOPE.chainId), ciphertext: BASE.ciphertext }), null);

// Wrong scope or key: each ciphertext is authentic under the parameters stated in `authentic`.
addSealed('wrong-viewing-key', 'sealed under another viewing key for the right scope', ERR.auth, seal('wrong-viewing-key', base(), { keyHex: OTHER_VIEWING_KEY }));
addSealed('other-seller-scope', 'a whole envelope for another seller on the same chain', ERR.scope, seal('other-seller-scope', base(), { scope: OTHER_SELLER }));
addSealed('other-chain-scope', 'a whole envelope for the same seller on another chain', ERR.scope, seal('other-chain-scope', base(), { scope: OTHER_CHAIN }));
{
  const s = seal('scope-header-rewritten', base(), { scope: OTHER_SELLER });
  // Header rewritten to this vault's seller: passes the scope check, but the key (HKDF info) and AAD still bind seller B.
  add('scope-header-rewritten', 'ciphertext bound to seller B with the header rewritten to seller A', ERR.auth,
    JSON.stringify({ ...s.header, sellerKeyId: SCOPE.sellerKeyId, ciphertext: s.ciphertext }), authenticOf(s));
}

// Record counts. The cap is checked before any record is read, so placeholders keep the vectors small; the pair at 2000
// and 2001 shows the count alone decides.
const placeholders = (n) => Array.from({ length: n }, () => 0);
addSealed('records-over-cap-2001-placeholders', 'records array one above the 2000 cap', ERR.limit, seal('records-over-cap-2001-placeholders', base({ records: placeholders(MAX_RECORDS + 1) })));
addSealed('records-at-cap-2000-placeholders', 'exactly 2000 entries pass the count check and fail on the first entry instead', ERR.provenance, seal('records-at-cap-2000-placeholders', base({ records: placeholders(MAX_RECORDS) })));
addSealed('tombstones-over-cap-2001-placeholders', 'tombstones array one above the same cap', ERR.limit, seal('tombstones-over-cap-2001-placeholders', base({ tombstones: placeholders(MAX_RECORDS + 1) })));
// The invoice and receipt caps (500 each) work the same way; the accepted side of those caps (500 real signed entries) is not frozen.
addSealed('invoices-over-cap-501-placeholders', 'invoices array one above the 500 cap', ERR.limit, seal('invoices-over-cap-501-placeholders', base({ invoices: placeholders(MAX_INVOICES + 1) })));
addSealed('invoices-at-cap-500-placeholders', 'exactly 500 entries pass the count check and fail on the first entry instead', ERR.invoice, seal('invoices-at-cap-500-placeholders', base({ invoices: placeholders(MAX_INVOICES) })));
addSealed('receipts-over-cap-501-placeholders', 'archived receipts array one above the 500 cap', ERR.limit, seal('receipts-over-cap-501-placeholders', base({ receipts: placeholders(MAX_RECEIPTS + 1) })));
addSealed('receipts-at-cap-500-placeholders', 'exactly 500 entries pass the count check and fail on the first entry instead', ERR.receipt, seal('receipts-at-cap-500-placeholders', base({ receipts: placeholders(MAX_RECEIPTS) })));

// Authentic ciphertext, hostile or unsupported document.
const hostile = [
  ['document-version-4', 'a newer document version', base({ version: 4 }), ERR.limit],
  ['document-v1-with-v2-keys', 'version 1 carrying the invoices and receipts keys', base({ version: 1 }), ERR.limit],
  ['document-v2-with-invalidated-at', 'version 2 carrying invalidatedAt', base({ version: 2, invalidatedAt: null }), ERR.limit],
  ['document-v3-missing-invalidated-at', 'version 3 without invalidatedAt', (() => { const { invalidatedAt: _omitted, ...rest } = base(); void _omitted; return rest; })(), ERR.limit],
  ['document-unknown-key', 'version 3 with an extra key', base({ extra: [] }), ERR.limit],
  ['record-from-another-scope', 'a well-formed record of another seller inside this seller envelope', base({ records: [record(OTHER_SELLER, 13, { block: 401, timestamp: 1_699_997_100, amount: '2', recordedAt: 1_699_999_000_000, provenance: 'live-scan' })] }), ERR.recordScope],
  ['record-from-another-chain-same-seller', 'a well-formed record of this seller on another chain', base({ records: [record(OTHER_CHAIN, 13, { block: 401, timestamp: 1_699_997_100, amount: '2', recordedAt: 1_699_999_000_000, provenance: 'live-scan' })] }), ERR.recordScope],
  ['record-provenance-unknown', 'a record whose provenance is neither live-scan nor imported-history', base({ records: [{ ...R12, provenance: 'verified-scan' }] }), ERR.provenance],
  ['record-identity-mismatch', 'a record whose id no longer matches its evidence', base({ records: [{ ...R12, id: `${R12.id.slice(0, -1)}1` }] }), ERR.auth],
  ['receipt-signature-bit-flipped', 'archived receipt with one signature bit changed', base({ receipts: [archived({ ...RC1, signature: flipHex(RC1.signature, 70) }, 1_699_999_450_000)] }), ERR.receipt],
  ['receipt-from-another-chain', 'archived receipt signed for another chain', base({ receipts: [archived(signedReceipt(OTHER_CHAIN.chainId, { invoiceDigest: I1.invoiceDigest, txHash: R5.transactionHash, stealthAddress: R5.stealthAddress, amount: '500', issuedAt: 1_699_996_000 }), 1_699_999_450_000)] }), ERR.receiptScope],
  ['duplicate-archived-receipt', 'the same signed receipt archived twice', base({ receipts: [archived(RC1, 1_699_999_450_000), archived(RC1, 1_699_999_460_000)] }), ERR.duplicateReceipt],
  ['archived-receipt-extra-key', 'an archived receipt entry with an unknown key next to receipt and archivedAt', base({ receipts: [{ ...archived(RC1, 1_699_999_450_000), extra: 1 }] }), ERR.receipt],
  ['receipt-archived-at-zero', 'archived receipt with a zero archive time', base({ receipts: [archived(RC1, 0)] }), ERR.archivedAt],
  ['receipt-archived-at-above-the-latest-time', 'archived receipt with an archive time one millisecond above 8640000000000000', base({ receipts: [archived(RC1, MAX_TIME + 1)] }), ERR.archivedAt],
  ['cutoff-block-leading-zero', 'reorg cutoff block written with a leading zero', base({ invalidatedFrom: '0300' }), ERR.cutoff],
  ['cutoff-block-hex-text', 'reorg cutoff block written as 0x12c', base({ invalidatedFrom: '0x12c' }), ERR.cutoff],
  ['cutoff-block-17-digits', 'reorg cutoff block of 17 digits, one over the 16-digit limit', base({ invalidatedFrom: '10000000000000000' }), ERR.cutoff],
  ['cutoff-time-without-block', 'a reorg cutoff time with no cutoff block', base({ invalidatedAt: 1_699_999_900_000 }), ERR.cutoffTime],
  ['cutoff-time-zero', 'a reorg cutoff time of zero', base({ invalidatedFrom: '300', invalidatedAt: 0 }), ERR.cutoffTime],
  ['cutoff-time-above-the-latest-time', 'a reorg cutoff time one millisecond above 8640000000000000', base({ invalidatedFrom: '300', invalidatedAt: MAX_TIME + 1 }), ERR.cutoffTime],
  ['cutoff-time-as-string', 'a reorg cutoff time written as a string', base({ invalidatedFrom: '300', invalidatedAt: '1699999900000' }), ERR.cutoffTime],
  ['saturated-flag-not-boolean', 'the saturated flag written as the string "false"', base({ saturated: 'false' }), ERR.limit],
  ['duplicate-record-id', 'the same record listed twice', base({ records: [R12, R12] }), ERR.duplicateRecord],
  ['tombstone-other-seller', 'a tombstone that starts with another seller key id', base({ tombstones: [tombstoneId(OTHER_SELLER, 97)] }), ERR.tombstone],
  ['tombstone-other-chain', 'a tombstone that starts with this seller on another chain', base({ tombstones: [tombstoneId(OTHER_CHAIN, 97)] }), ERR.tombstone],
  ['tombstone-401-characters', 'a tombstone with this scope prefix and 401 characters, one over the limit', base({ tombstones: [`${SCOPE.sellerKeyId}:${SCOPE.chainId}:`.padEnd(401, '0')] }), ERR.tombstone],
  ['duplicate-tombstone', 'the same tombstone listed twice', base({ tombstones: [tombstoneId(SCOPE, 96), tombstoneId(SCOPE, 96)] }), ERR.duplicateTombstone],
  ['duplicate-invoice-digest', 'two invoices with one digest and different nonces', base({ invoices: [I1, { ...I1, nonce: sha256hex('GhostPay test-vector reconciliation: invoice nonce reused digest').slice(0, 32) }] }), ERR.duplicateInvoice],
  ['duplicate-invoice-nonce', 'two invoices with one nonce and different digests', base({ invoices: [I1, { ...I2, nonce: I1.nonce }] }), ERR.duplicateNonce],
  ['invoice-digest-uppercase-hex', 'a registered invoice whose digest is written in uppercase hex', base({ invoices: [{ ...I1, invoiceDigest: `0x${'AB'.repeat(32)}` }] }), ERR.invoiceDigest],
  ['invoice-for-another-chain', 'a registered invoice for another chain', base({ invoices: [registeredInvoice(OTHER_CHAIN, 5, { net: '500', createdAt: 1_699_990_000, expiresAt: 1_700_090_000, registeredAt: 1_699_989_000_000 })] }), ERR.invoiceScope],
];
for (const [id, note, doc, error] of hostile) addSealed(id, note, error, seal(id, doc));

// ---- self-checks: this generator must agree with its own claims before it writes anything ----------------------------
for (const v of valid) {
  const text = decrypt({ keyHex: VIEWING_KEY, scope: SCOPE, aad: v.aad, envelope: v.envelope });
  if (text !== JSON.stringify(v.document)) throw new Error(`${v.id}: round trip failed`);
  if (v.document.records.length !== v.expected.preview.recordCount) throw new Error(`${v.id}: recordCount`);
  if (v.expected.migrated.records.filter((r) => r.evidenceStatus === 'invalidated-after-reorg').length !== v.expected.preview.invalidatedCount) throw new Error(`${v.id}: invalidatedCount`);
}
const control = valid.find((v) => v.id === 'envelope-v1-document-v3-minimal-control');
if (control === undefined || control.envelope !== BASE.envelope) throw new Error('the positive control must be the exact envelope the refusals are built from');
const chainFirst = valid.find((v) => v.id === 'envelope-v1-document-v3-chain-id-first');
if (chainFirst === undefined || JSON.stringify(Object.keys(JSON.parse(chainFirst.envelope))) !== JSON.stringify([...CHAIN_FIRST_KEYS, 'ciphertext'])) throw new Error('chain-id-first vector must write chainId before sellerKeyId');
const byteDamage = (id) => id.startsWith('flipped-') || id === 'ciphertext-one-byte-short';
for (const n of negatives) {
  if (n.authentic === null) {
    if (!byteDamage(n.id)) continue; // header-shape refusals keep an authentic ciphertext; the header text is the defect
    let authentic = false;
    try { decrypt({ keyHex: VIEWING_KEY, scope: SCOPE, aad: BASE.canonicalAad, envelope: n.envelope }); authentic = true; } catch { /* expected: damaged on purpose */ }
    if (authentic) throw new Error(`${n.id}: a damaged vector still decrypts`);
  } else {
    JSON.parse(decrypt({ keyHex: n.authentic.viewingKeyHex, scope: n.authentic.scope, aad: n.authentic.aad, envelope: n.envelope }));
  }
}
if (new Set(negatives.map((n) => n.id)).size !== negatives.length) throw new Error('duplicate negative ids');

// ---- output ----------------------------------------------------------------------------------------------------------
const out = {
  description: 'GhostPay encrypted reconciliation vault vectors: envelope v1 carrying document v1, v2 and v3, plus refusals. TEST-ONLY keys, salts and IVs. Envelope generated with node:crypto only; receipts signed with @noble.',
  format: 'envelope JSON {format,version,sellerKeyId,chainId,salt,iv,ciphertext}; key = HKDF-SHA256(viewingKey, salt, "GhostPay/reconciliation/v1/aes-gcm|<sellerKeyId>:<chainId>") 32 bytes; AES-256-GCM, 96-bit iv, 128-bit tag appended; AAD = JSON.stringify(header = every key but ciphertext, in file order)',
  provenance: { generator: 'test-vectors/generate-reconciliation.mjs', node: process.version },
  generatedAt: new Date().toISOString().slice(0, 10),
  scope: SCOPE,
  viewingKeyHex: VIEWING_KEY,
  limits: { maxRecords: MAX_RECORDS },
  valid,
  invalid: negatives,
};

if (process.argv.includes('--check')) {
  const stable = (value) => JSON.stringify({ ...value, generatedAt: '', provenance: { ...value.provenance, node: '' } });
  let committed;
  try {
    committed = JSON.parse(readFileSync(OUT, 'utf8'));
  } catch {
    console.error('reconciliation.json is missing or unreadable; run: node test-vectors/generate-reconciliation.mjs');
    process.exit(1);
  }
  if (stable(committed) !== stable(out)) {
    console.error('reconciliation.json differs from the generator output (more than generatedAt/node). Investigate; never edit expected values by hand.');
    process.exit(1);
  }
  console.log('reconciliation.json is up to date');
} else {
  writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`wrote ${valid.length} valid and ${negatives.length} invalid reconciliation vault vectors`);
}
