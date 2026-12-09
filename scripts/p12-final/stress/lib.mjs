// M7 stress helpers. Synthetic keys/data only. Runs against built dist, Node in-memory CAS store.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createCipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { createReconciliationApi } from '../../../packages/ux-vault/dist/portable.js';
import { signReceipt } from '../../../packages/invoice-schema/dist/index.js';

export const KEY_FILL = 7;
export const NOW = 1_800_000_000_000;
export const SELLER = 'a'.repeat(64);
export const SCOPES = [
  { sellerKeyId: SELLER, chainId: 84532 },
  { sellerKeyId: SELLER, chainId: 84531 },
];
export const api = createReconciliationApi();
export const CAPS = {
  receipts: api.MAX_ARCHIVED_RECEIPTS,
  records: api.MAX_RECONCILIATION_RECORDS,
  invoices: api.MAX_REGISTERED_INVOICES,
  vaultBytes: api.MAX_VAULT_BYTES,
};

export function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (n) => Math.floor(next() * n);
  next.pick = (arr) => arr[Math.floor(next() * arr.length)];
  next.chance = (p) => next() < p;
  return next;
}
/** Per-operation commit attribution: the store increments `commits` on the active operation context. */
export const als = new AsyncLocalStorage();
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const tick = () => new Promise((r) => setImmediate(r));

export class Stats {
  constructor(cap = 400_000) {
    this.cap = cap; this.buf = new Float64Array(cap); this.n = 0; this.max = 0; this.sum = 0;
  }
  add(ms) {
    if (this.n < this.cap) this.buf[this.n] = ms; else { const j = Math.floor(Math.random() * (this.n + 1)); if (j < this.cap) this.buf[j] = ms; }
    this.n++; this.sum += ms; if (ms > this.max) this.max = ms;
  }
  summary() {
    if (this.n === 0) return { n: 0, p50: 0, p95: 0, max: 0, mean: 0 };
    const s = Array.from(this.buf.subarray(0, Math.min(this.n, this.cap))).sort((a, b) => a - b);
    const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
    const r = (x) => Math.round(x * 100) / 100;
    return { n: this.n, p50: r(q(0.5)), p95: r(q(0.95)), max: r(this.max), mean: r(this.sum / this.n) };
  }
}

export class Mem {
  constructor() { this.peak = 0; this.timer = null; }
  gc() { if (global.gc) global.gc(); }
  used() { return process.memoryUsage().heapUsed; }
  start() { this.gc(); this.startUsed = this.used(); this.peak = this.startUsed; this.timer = setInterval(() => { this.peak = Math.max(this.peak, this.used()); }, 100); this.timer.unref(); this.cpu0 = process.cpuUsage(); this.t0 = performance.now(); }
  stop() {
    clearInterval(this.timer); this.peak = Math.max(this.peak, this.used()); this.gc();
    const c = process.cpuUsage(this.cpu0); const mb = (x) => Math.round(x / 1048576 * 10) / 10;
    return { heapStartMB: mb(this.startUsed), heapEndMB: mb(this.used()), heapPeakMB: mb(this.peak), gcExposed: Boolean(global.gc),
      cpuUserMs: Math.round(c.user / 1000), cpuSysMs: Math.round(c.system / 1000), wallMs: Math.round(performance.now() - this.t0) };
  }
}

export class Checkpoint {
  constructor(file, run, meta) { this.file = file; this.run = run; mkdirSync(dirname(file), { recursive: true }); this.write({ event: 'run-start', ...meta }); }
  write(obj) { appendFileSync(this.file, JSON.stringify({ t: new Date().toISOString(), run: this.run, ...obj }, (_, v) => (typeof v === 'bigint' ? String(v) : v)) + '\n'); }
}

/** In-memory CAS store: refused/aborted writes leave data unchanged; `lost-ack` commits then throws. */
export class CasStore {
  constructor(track = true) {
    this.track = track; this.data = new Map(); this.budget = Infinity; this.inject = null; this.jitter = null; this.peakBytes = 0;
    this.c = { writes: 0, commits: 0, conflicts: 0, quota: 0, aborts: 0, lostAcks: 0, commitWhileSessionDown: 0 };
  }
  read(key) { return Promise.resolve(this.data.get(key) ?? null); }
  bytes() { let n = 0; for (const v of this.data.values()) n += v.length; return n; }
  async compareAndSwap(key, expected, next, guard, ctx) {
    this.c.writes++;
    if (this.jitter) await this.jitter();
    guard();
    const f = this.inject ? this.inject() : null;
    if (f === 'abort') { this.c.aborts++; throw new Error('transaction aborted'); }
    if ((this.data.get(key) ?? null) !== expected) { this.c.conflicts++; return false; }
    if (this.bytes() - (this.data.get(key)?.length ?? 0) + next.length > this.budget) { this.c.quota++; throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' }); }
    if (ctx?.sessionDown?.()) this.c.commitWhileSessionDown++;
    this.data.set(key, next); this.c.commits++;
    if (this.track) { const a = als.getStore(); if (a) a.commits++; if (this.log) this.log.push(a?.desc ?? null); }
    const b = this.bytes(); if (b > this.peakBytes) this.peakBytes = b;
    if (f === 'lost-ack') { this.c.lostAcks++; throw new Error('connection lost after commit'); }
    return true;
  }
}
/** Per-handle view so commits can be attributed to a simulated tab/session. */
export function view(store, ctx) {
  return { read: (k) => store.read(k), compareAndSwap: (k, e, n, g) => store.compareAndSwap(k, e, n, g, ctx) };
}

export const hex64 = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const SIGN_KEY = new Uint8Array(32).fill(9);
const poolCache = new Map();
export function receiptPool(chainId, n) {
  let p = poolCache.get(chainId);
  if (!p) { p = []; poolCache.set(chainId, p); }
  while (p.length < n) {
    const i = p.length;
    p.push(signReceipt({
      invoiceDigest: hex64(0xb0000 + i), chainId, txHash: hex64(0x10000 + i),
      stealthAddress: `0x${(0xd000 + i).toString(16).padStart(40, '0')}`, asset: 'native',
      amountMinorUnits: String(1000 + i), issuedAt: 1_700_000_000 + i,
    }, SIGN_KEY));
  }
  return p;
}
export function recordFor(scope, n) {
  const transactionHash = hex64(0x1000 + n);
  const blockHash = hex64(0x2000 + n);
  const stealthAddress = `0x${(0xd000 + n).toString(16).padStart(40, '0')}`;
  return {
    version: 1, sellerKeyId: scope.sellerKeyId, chainId: scope.chainId, transactionHash, blockHash,
    blockNumber: String(100 + n), stealthAddress, logIndex: 4, asset: 'native', amountMinorUnits: String(42 + (n % 1000)),
    viewTagMatched: true, recordedAt: NOW - 1_000_000 + (n % 100000), evidenceStatus: 'verified-at-scan', evidenceSource: 'verified-router-scan',
    id: `${scope.sellerKeyId}:${scope.chainId}:${transactionHash}:${stealthAddress}:${blockHash}:4`,
  };
}
export const recId = (scope, n) => recordFor(scope, n).id;

export function newVault(store, scope, guard = () => undefined, keyFill = KEY_FILL) {
  const v = new api.ReconciliationVault(store, scope, guard, () => NOW);
  v.unlockWith = () => v.unlock(new Uint8Array(32).fill(keyFill));
  return v;
}
export async function openVault(store, scope, guard, keyFill) { const v = newVault(store, scope, guard, keyFill); await v.unlockWith(); return v; }

/** Classify a thrown error into its commit certainty. */
export function classify(e) {
  const msg = String(e?.message ?? e); const code = e?.code ?? '';
  if (msg === 'connection lost after commit') return 'committed';
  if (msg === 'quota' || e?.name === 'QuotaExceededError') return 'quota';
  if (msg === 'transaction aborted') return 'aborted';
  if (e?.name === 'SessionSwitched') return 'ambiguous';
  if (/DataChangedInAnotherTab/i.test(code)) return 'conflict';
  if (/receiptCapacity|invoiceCapacity|thisBackupWouldExceed|TooManyRecords|StorageLimit|SafetyLimit|exceeds|createACurrentImportPreview/i.test(code + msg)) return 'capacity';
  if (/Stale|IsLocked/i.test(code)) return 'ambiguous';
  return 'unexpected';
}
export class SessionSwitched extends Error { constructor() { super('session switched'); this.name = 'SessionSwitched'; } }

/** Per-key possibility sets: {in}, {out}, or both when an operation outcome is ambiguous. Absent key = {out}. */
export class Model {
  constructor() { this.poss = new Map(); }
  get(k) { return this.poss.get(k) ?? new Set(['out']); }
  apply(k, intended, outcome) {
    if (outcome === 'ok' || outcome === 'committed') this.poss.set(k, new Set([intended]));
    else if (outcome === 'ambiguous') this.poss.set(k, new Set([...this.get(k), intended]));
  }
  reset() { this.poss.clear(); }
  /** Compare state keys (present) to model; owner(k) restricts to owned keys. Returns violations. */
  check(present, owner = () => true) {
    const v = [];
    for (const [k, s] of this.poss) {
      if (!owner(k)) continue;
      const has = present.has(k);
      if (has && !s.has('in')) v.push({ kind: 'resurrected-or-phantom', key: k });
      if (!has && !s.has('out')) v.push({ kind: 'data-loss', key: k });
    }
    for (const k of present) if (owner(k) && !this.poss.has(k) && this.nonModel?.(k) !== true) v.push({ kind: 'unknown-key-present', key: k });
    return v;
  }
}

/** Seals a v3 vault document directly (synthetic key), to reach cap-sized states without O(n^2) organic ramp-up. */
export function sealDocument(doc, scope, keyFill = KEY_FILL) {
  const header = { format: 'ghostpay-reconciliation', version: 1, sellerKeyId: scope.sellerKeyId, chainId: scope.chainId, salt: randomBytes(32).toString('hex'), iv: randomBytes(12).toString('hex') };
  const key = hkdfSync('sha256', Buffer.alloc(32, keyFill), Buffer.from(header.salt, 'hex'), `GhostPay/reconciliation/v1/aes-gcm|${scope.sellerKeyId}:${scope.chainId}`, 32);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(header.iv, 'hex'));
  cipher.setAAD(Buffer.from(JSON.stringify(header)));
  const enc = Buffer.concat([cipher.update(JSON.stringify(doc)), cipher.final(), cipher.getAuthTag()]);
  return JSON.stringify({ ...header, ciphertext: enc.toString('hex') });
}
