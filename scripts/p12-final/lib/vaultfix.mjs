// Synthetic reconciliation-vault fixtures: deterministic document builders, an independent sealer/opener for the
// ghostpay-reconciliation envelope (so forged-but-authenticated documents can be produced), and an in-memory CAS store.
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

export const scopeKey = (scope) => `${scope.sellerKeyId}:${scope.chainId}`;

export async function deriveAes(key32, scope, saltHex) {
  const base = await crypto.subtle.importKey('raw', Uint8Array.from(key32), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: hexToBytes(saltHex), info: enc.encode(`GhostPay/reconciliation/v1/aes-gcm|${scopeKey(scope)}`) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'],
  );
}

/** Seals plaintext text into the envelope text exactly like the vault does (header key order matters: it is the AAD). */
export async function sealText(plaintext, scope, key32, rng) {
  const header = { format: 'ghostpay-reconciliation', version: 1, sellerKeyId: scope.sellerKeyId, chainId: scope.chainId, salt: rng.hex(32), iv: rng.hex(12) };
  const aes = await deriveAes(key32, scope, header.salt);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: hexToBytes(header.iv), additionalData: enc.encode(JSON.stringify(header)), tagLength: 128 }, aes, enc.encode(plaintext));
  return JSON.stringify({ ...header, ciphertext: bytesToHex(new Uint8Array(ct)) });
}

/** Opens an envelope text produced by the vault or sealText; returns the plaintext string. */
export async function openText(text, scope, key32) {
  const env = JSON.parse(text);
  const { ciphertext, ...header } = env;
  const aes = await deriveAes(key32, scope, env.salt);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: hexToBytes(env.iv), additionalData: enc.encode(JSON.stringify(header)), tagLength: 128 }, aes, hexToBytes(ciphertext));
  return dec.decode(pt);
}

export class MemoryCasStore {
  constructor(selftest) { this.selftest = selftest; this.data = new Map(); this.writes = 0; this.faults = []; this.onBeforeCas = undefined; this.calls = 0; }
  snapshot() { return JSON.stringify([...this.data.entries()].sort()); }
  async read(key) { this.calls++; const f = this.faults[0]; if (f === 'read-throw') { this.faults.shift(); throw new Error('read fault'); } return this.data.get(key) ?? null; }
  async compareAndSwap(key, expected, next, guard) {
    this.calls++;
    if (this.onBeforeCas) await this.onBeforeCas(key);
    const fault = this.faults.length ? this.faults.shift() : 'none';
    if (fault === 'throw-before') throw new Error('write fault (not applied)');
    const current = this.data.get(key) ?? null;
    if (current !== expected) { return false; }
    guard();
    if (fault === 'conflict') return false; // spurious conflict: CAS reports a lost race, nothing written
    if (this.selftest === 'drop-write' && this.writes % 7 === 6) { this.writes++; return true; } // harness self-test: lying store
    this.data.set(key, next); this.writes++;
    if (fault === 'throw-after') throw new Error('write fault (applied, ack lost)');
    if (fault === 'lost-ack-false') return false; // applied but caller told it lost
    return true;
  }
}

const hexId = (r, n) => r.hex(n);

export function makeScope(rng, chainId) {
  return { sellerKeyId: rng.hex(32), chainId: chainId ?? rng.pick([1, 10, 8453, 11155111, 84532]) };
}

export function makeRecord(rng, scope, over = {}) {
  const status = over.evidenceStatus ?? rng.weighted([[6, 'verified-at-scan'], [1, 'pending-at-scan'], [1, 'unverified-at-scan'], [1, 'invalidated-after-reorg']]);
  const evidenceSource = status === 'verified-at-scan' ? 'verified-router-scan' : status === 'pending-at-scan' ? 'router-scan-candidate' : rng.pick(['verified-router-scan', 'router-scan-candidate']);
  const base = {
    version: 1, sellerKeyId: scope.sellerKeyId, chainId: scope.chainId,
    transactionHash: `0x${hexId(rng, 32)}`, blockNumber: String(rng.range(1, 90_000_000)), blockHash: `0x${hexId(rng, 32)}`,
    logIndex: rng.range(0, 400), stealthAddress: `0x${hexId(rng, 20)}`, asset: rng.chance(0.5) ? 'native' : `0x${hexId(rng, 20)}`,
    amountMinorUnits: String(BigInt(`0x${rng.hex(rng.range(1, 16))}`) || 1n), viewTagMatched: rng.chance(0.9),
    recordedAt: rng.range(1_600_000_000_000, 1_900_000_000_000), evidenceStatus: status, evidenceSource, ...over,
  };
  if (rng.chance(0.7) && over.blockTimestamp === undefined) base.blockTimestamp = String(rng.range(1_600_000_000, 1_900_000_000));
  base.id = `${base.sellerKeyId}:${base.chainId}:${base.transactionHash}:${base.stealthAddress}:${base.blockHash}:${base.logIndex}`;
  return { ...base, provenance: over.provenance ?? rng.pick(['live-scan', 'imported-history']) };
}

export function makeInvoice(rng, scope, over = {}) {
  const createdAt = rng.range(1_700_000_000, 1_800_000_000);
  return {
    version: 1, invoiceDigest: `0x${hexId(rng, 32)}`, nonce: hexId(rng, 16), chainId: scope.chainId,
    asset: rng.chance(0.5) ? 'native' : `0x${hexId(rng, 20)}`, expectedNetMinorUnits: String(rng.range(1, 10 ** 9)),
    createdAt, expiresAt: createdAt + rng.range(60, 86_400), registeredAt: createdAt * 1000 + rng.range(0, 5000), ...over,
  };
}

/** signReceipt is injected by the caller (invoice-schema dist). */
export function makeArchivedReceipt(rng, scope, signReceipt, key, over = {}) {
  const receipt = signReceipt({
    invoiceDigest: `0x${hexId(rng, 32)}`, chainId: scope.chainId, txHash: `0x${hexId(rng, 32)}`, stealthAddress: `0x${hexId(rng, 20)}`,
    asset: rng.chance(0.5) ? 'native' : `0x${hexId(rng, 20)}`, amountMinorUnits: String(rng.range(1, 10 ** 9)), issuedAt: rng.range(1_700_000_000, 1_800_000_000), ...over,
  }, key);
  return { receipt, archivedAt: rng.range(1_700_000_000_000, 1_800_000_000_000) };
}

export function makeDocument(rng, scope, { records = 3, invoices = 2, receipts = 2, signReceipt, key, tombstones = 1, cutoff = false } = {}) {
  const recs = Array.from({ length: records }, () => makeRecord(rng, scope));
  // unique transactionHash among verified-live to dodge the one-verified-per-tx rule
  const invs = []; const seenDigest = new Set(); const seenNonce = new Set();
  for (let i = 0; i < invoices; i++) { const inv = makeInvoice(rng, scope); if (!seenDigest.has(inv.invoiceDigest) && !seenNonce.has(inv.nonce)) { invs.push(inv); seenDigest.add(inv.invoiceDigest); seenNonce.add(inv.nonce); } }
  const rcs = Array.from({ length: receipts }, () => makeArchivedReceipt(rng, scope, signReceipt, key));
  const tombs = Array.from({ length: tombstones }, () => `${scopeKey(scope)}:0x${hexId(rng, 32)}:0x${hexId(rng, 20)}:0x${hexId(rng, 32)}:${rng.int(9)}`);
  return {
    version: 3, records: recs, invalidatedFrom: cutoff ? String(rng.range(1, 80_000_000)) : null, invalidatedAt: cutoff ? rng.range(1_700_000_000_000, 1_800_000_000_000) : null,
    tombstones: tombs, saturated: false, invoices: invs, receipts: rcs,
  };
}
