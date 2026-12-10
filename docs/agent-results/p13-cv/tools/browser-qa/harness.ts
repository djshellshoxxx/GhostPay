/**
 * GP-P13-CV M3 browser QA harness (test-only; bundled by run.mjs, never shipped). Exercises the settlement modules in
 * a real Chromium: statement lock, calldata binding, input-proof attestation and both evidence views over the real CT-1
 * mock fixtures; the sealed settlement registry over an IndexedDB KvPort with a persisted non-extractable AES-GCM key;
 * two-tab reservation races; and a registry stress run. Mock-chain data only. Nothing here logs a key, witness or amount.
 */
import { createAesGcmSealer, generateRecordKey } from '../../../../../packages/confidential-amounts/src/future/p13/cipher.js';
import { SecretAmount } from '../../../../../packages/confidential-amounts/src/future/p13/secret.js';
import { verifyPayerEvidence, verifySellerEvidence } from '../../../../../packages/confidential-amounts/src/future/p13/settlement/evidence.js';
import { evidenceKeyDigest } from '../../../../../packages/confidential-amounts/src/future/p13/settlement/evidence-key.js';
import { protocolFixedTerms } from '../../../../../packages/confidential-amounts/src/future/p13/settlement/fee-terms.js';
import { parseInputProof, verifyInputAttestation } from '../../../../../packages/confidential-amounts/src/future/p13/settlement/input-proof.js';
import type { SettlementPinsV1, SettlementVerdict } from '../../../../../packages/confidential-amounts/src/future/p13/settlement/model.js';
import { createSettlementRegistry } from '../../../../../packages/confidential-amounts/src/future/p13/settlement/registry.js';
import {
  buildSellerExpectation,
  checkCalldataBinding,
  lockPayerStatement,
  payerStatementDigest,
} from '../../../../../packages/confidential-amounts/src/future/p13/settlement/statement.js';
import type { KvPort } from '../../../../../packages/confidential-amounts/src/future/p13/store.js';
import fixtureJson from '../../../../../packages/confidential-amounts/src/future/p13/settlement/fixtures/ct1-mock-v1.json';

const DB = 'p13cv-qa-registry';
const RACE_DB = 'p13cv-qa-race';
const STRESS_DB = 'p13cv-qa-stress';
const NS = 'p13cv:qa-profile:eip155-31337';
const CHAIN = 31337;
const UINT64_OK = { min: 0n, max: 0xffffffffffffffffn };

interface FixturePayment {
  label: string;
  gross: string;
  payer: string;
  stealth: string;
  amountHandle: string;
  inputProof: string;
  deadline: string;
  maxBufferWei: string;
  ephemeralPubKey: string;
  viewTag: string;
  tx: Record<string, unknown> & { nonce: number };
  receipt: { transactionHash: string; blockNumber: number; blockHash: string };
  handles: { transferred: string; netSent: string };
  decrypted: { payerTransferred: string; payerNetSent: string; stealthNetSent: string };
}
interface Fixture {
  chainId: number;
  pins: {
    executor: string;
    coprocessorSigners: string[];
    threshold: number;
    eip712Domain: { name: string; version: string; chainId: number; verifyingContract: string };
  };
  deployments: Array<{ router: string; token: string; announcer: string; feeRecipient: string }>;
  payments: FixturePayment[];
}
const fx = fixtureJson as unknown as Fixture;

const rng = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const unhex = (h: string): Uint8Array => {
  const s = h.startsWith('0x') ? h.slice(2) : h;
  return Uint8Array.from({ length: s.length / 2 }, (_, i) => Number.parseInt(s.slice(i * 2, i * 2 + 2), 16));
};
const randDigest = (): string => `sha256:${hex(rng(32))}`;
/** The P13 core invoice digest form (`keccak256:`), the only one the statement and the registry accept. */
const randInvoiceDigest = (): string => `keccak256:${hex(rng(32))}`;
const randId = (): string => hex(rng(16));
const randTx = (): string => `0x${hex(rng(32))}`;
const randAttempt = (): string => hex(rng(16));
const secret = (v: bigint): SecretAmount => SecretAmount.from(v, UINT64_OK);
const codeOf = (e: unknown): string => (e as { code?: string }).code ?? 'other';

function pinsFor(deployment: 0 | 1): SettlementPinsV1 {
  const d = fx.deployments[deployment];
  if (d === undefined) throw new Error('unknown deployment');
  return {
    schema: 'ghostpay.p13.settlement-pins/v1',
    chainId: fx.chainId,
    router: d.router,
    token: d.token,
    announcer: d.announcer,
    feeRecipient: d.feeRecipient,
    executor: fx.pins.executor,
    acl: null,
    inputVerification: {
      domain: { ...fx.pins.eip712Domain } as NonNullable<SettlementPinsV1['inputVerification']>['domain'],
      signers: [...fx.pins.coprocessorSigners],
      threshold: fx.pins.threshold,
      source: { kind: 'fhevm-mock-fixture', blockNumber: 0 },
    },
    provenance: 'fhevm-mock-fixture',
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// IndexedDB plumbing (same shape as the P13 qualification harness; atomic CAS in one readwrite transaction).
// ---------------------------------------------------------------------------------------------------------------------

function req<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(new Error('idb request failed'));
  });
}
function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(new Error('idb transaction failed'));
    tx.onabort = () => reject(new Error('idb transaction aborted'));
  });
}
async function openDb(name: string): Promise<IDBDatabase> {
  const r = indexedDB.open(name, 1);
  r.onupgradeneeded = () => {
    r.result.createObjectStore('kv');
    r.result.createObjectStore('keys');
  };
  return req(r);
}
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

function idbKv(db: IDBDatabase): KvPort {
  return {
    async get(key) {
      const tx = db.transaction('kv', 'readonly');
      const v = (await req(tx.objectStore('kv').get(key))) as Uint8Array | undefined;
      return v === undefined ? undefined : new Uint8Array(v);
    },
    async compareAndSet(key, expected, next) {
      const tx = db.transaction('kv', 'readwrite');
      const os = tx.objectStore('kv');
      const cur = (await req(os.get(key))) as Uint8Array | undefined;
      const same = cur === undefined ? expected === undefined : expected !== undefined && sameBytes(new Uint8Array(cur), expected);
      if (same) os.put(Uint8Array.from(next), key);
      await done(tx);
      return same;
    },
    async keys(prefix) {
      const tx = db.transaction('kv', 'readonly');
      const all = (await req(tx.objectStore('kv').getAllKeys())) as string[];
      return all.filter((k) => k.startsWith(prefix));
    },
  };
}
async function storedKey(db: IDBDatabase): Promise<CryptoKey | undefined> {
  return (await req(db.transaction('keys', 'readonly').objectStore('keys').get('record-key'))) as CryptoKey | undefined;
}
async function saveKey(db: IDBDatabase, key: CryptoKey): Promise<void> {
  const tx = db.transaction('keys', 'readwrite');
  tx.objectStore('keys').put(key, 'record-key');
  await done(tx);
}
async function freshDb(name: string): Promise<{ db: IDBDatabase; key: CryptoKey }> {
  await req(indexedDB.deleteDatabase(name));
  const db = await openDb(name);
  const key = await generateRecordKey();
  await saveKey(db, key);
  return { db, key };
}
const registryOver = (db: IDBDatabase, key: CryptoKey, namespace = NS) =>
  createSettlementRegistry({ kv: idbKv(db), sealer: createAesGcmSealer(key), namespace });

// ---------------------------------------------------------------------------------------------------------------------
// Phase 1: statement + calldata + input proof + both evidence views, per real fixture.
// ---------------------------------------------------------------------------------------------------------------------

interface Verdicts {
  state: string;
  reason: string;
  retryable: boolean;
  trust: string;
  checks: Record<string, string>;
}
const sanitize = (v: SettlementVerdict): Verdicts => ({
  state: v.state,
  reason: v.reason,
  retryable: v.retryable,
  trust: v.trust,
  checks: { ...v.checks },
});

interface Case {
  p: FixturePayment;
  pins: SettlementPinsV1;
  recordId: string;
  invoiceDigest: string;
  statement: ReturnType<typeof lockPayerStatement>['statement'];
  amounts: ReturnType<typeof lockPayerStatement>['amounts'];
  expectation: ReturnType<typeof buildSellerExpectation>['expectation'];
  expectedNet: bigint;
  proof: Uint8Array;
  evidence: (view: 'payer' | 'seller', tamperH?: boolean) => Record<string, unknown>;
}

function buildCase(p: FixturePayment, pins = pinsFor(p.label === 'other-router-token' ? 1 : 0)): Case {
  const payerPays = p.label === 'payer-pays-net-1e6';
  const feePolicy = payerPays ? 'payer_pays' : 'seller_pays';
  const terms = protocolFixedTerms(feePolicy);
  const deadline = BigInt(p.deadline);
  const proof = unhex(p.inputProof);
  const recordId = randId();
  const invoiceDigest = randInvoiceDigest();
  const { statement, amounts } = lockPayerStatement({
    invoiceDigest,
    invoiceExpiresAt: Number(deadline) + 1,
    feePolicy,
    assetDigest: randDigest(),
    planDigest: randDigest(),
    disclosureDigest: randDigest(),
    recordId,
    pins,
    payer: p.payer,
    stealth: p.stealth,
    amountHandle: p.amountHandle,
    inputProof: proof,
    amount: SecretAmount.from(payerPays ? 1_000_000n : BigInt(p.gross)),
    feeTerms: terms,
    deadline,
    maxBufferWei: BigInt(p.maxBufferWei),
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    sessionEpoch: 3,
    nowSec: Number(deadline) - 100,
    rng,
  });
  const { expectation } = buildSellerExpectation({
    pins,
    invoiceDigest,
    stealth: p.stealth,
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    feeTerms: terms,
  });
  const gross = BigInt(p.gross);
  const expectedNet = payerPays ? 1_000_000n : gross - gross / 400n;
  const txMinusNonce = (): Record<string, unknown> => {
    const { nonce: _nonce, ...rest } = p.tx;
    void _nonce;
    return structuredClone(rest);
  };
  const evidence = (view: 'payer' | 'seller', tamperH = false): Record<string, unknown> => {
    const h = (v: string): SecretAmount => secret(tamperH ? BigInt(v) - 1n : BigInt(v));
    return {
      tx: txMinusNonce(),
      receipt: structuredClone(p.receipt),
      chain: { headNumber: p.receipt.blockNumber + 2, canonicalHashAtReceiptHeight: p.receipt.blockHash, minConfirmations: 3 },
      decryptions:
        view === 'payer'
          ? [
              { handle: p.handles.transferred, contractAddress: pins.token, value: secret(BigInt(p.decrypted.payerTransferred)), source: 'user-decrypt' },
              { handle: p.handles.netSent, contractAddress: pins.token, value: h(p.decrypted.payerNetSent), source: 'user-decrypt' },
            ]
          : [{ handle: p.handles.netSent, contractAddress: pins.token, value: h(p.decrypted.stealthNetSent), source: 'user-decrypt' }],
      ...(view === 'payer' ? { proofBytes: new Uint8Array(proof) } : {}),
    };
  };
  return { p, pins, recordId, invoiceDigest, statement, amounts, expectation, expectedNet, proof, evidence };
}

const payerVerdict = (c: Case, tamperH = false): Promise<SettlementVerdict> =>
  verifyPayerEvidence(c.statement, c.amounts, c.evidence('payer', tamperH), c.pins);
const sellerVerdict = (c: Case, tamperH = false): Promise<SettlementVerdict> =>
  verifySellerEvidence(c.expectation, secret(c.expectedNet), c.evidence('seller', tamperH), c.pins);

/** Everything phase 2 needs from phase 1, kept in the node process only (never written to the result file). */
export interface Carry {
  entries: Array<{
    recordId: string;
    invoiceDigest: string;
    statementDigest: string;
    txHash: string;
    evidenceKeyDigest: string;
    needles: string[];
  }>;
}

async function phase1(): Promise<{ summary: Record<string, unknown>; carry: Carry }> {
  const fixtures: Array<Record<string, unknown>> = [];
  const carry: Carry = { entries: [] };
  for (const p of fx.payments) {
    const c = buildCase(p);
    let calldata = 'ok';
    try {
      checkCalldataBinding(c.statement, (() => { const { nonce: _n, ...rest } = p.tx; void _n; return rest; })(), c.proof);
    } catch (e) {
      calldata = codeOf(e);
    }
    const d = fx.deployments[p.label === 'other-router-token' ? 1 : 0] as { router: string };
    const parsed = parseInputProof(c.proof, { chainId: CHAIN, amountHandle: p.amountHandle });
    const attestation = await verifyInputAttestation(parsed, { payer: p.payer.toLowerCase(), router: d.router.toLowerCase(), chainId: CHAIN }, c.pins);
    const pv = await payerVerdict(c);
    const sv = await sellerVerdict(c);
    fixtures.push({ label: p.label, calldata, attestation, payer: sanitize(pv), seller: sanitize(sv) });
    if (pv.state === 'verified' && pv.reason === 'delivered' && pv.evidenceKeyDigest !== null) {
      carry.entries.push({
        recordId: c.recordId,
        invoiceDigest: c.invoiceDigest,
        statementDigest: payerStatementDigest(c.statement),
        txHash: p.receipt.transactionHash,
        evidenceKeyDigest: pv.evidenceKeyDigest,
        needles: [c.pins.router, c.pins.token, p.stealth],
      });
    }
  }
  // Decisive negatives (one per view): the same positive evidence with the net-sent (h) decryption lowered by one unit.
  const neg = buildCase(fx.payments.find((x) => x.label === 'seller-pays-1e6') as FixturePayment);
  const positivePayer = await payerVerdict(neg);
  const positiveSeller = await sellerVerdict(neg);
  const negPayer = buildCase(fx.payments.find((x) => x.label === 'seller-pays-1e6') as FixturePayment);
  const negSeller = buildCase(fx.payments.find((x) => x.label === 'seller-pays-1e6') as FixturePayment);
  const tamperedPayer = await payerVerdict(negPayer, true);
  const tamperedSeller = await sellerVerdict(negSeller, true);
  const unpinned = buildCase(neg.p, { ...neg.pins, inputVerification: null });
  const orphaned = unpinned.evidence('payer');
  orphaned.chain = { headNumber: unpinned.p.receipt.blockNumber + 2, minConfirmations: 3, canonicalHashAtReceiptHeight: `0x${'99'.repeat(32)}` };
  const pinResult = (v: SettlementVerdict) => ({ state: v.state, reason: v.reason, inputProof: v.checks.inputProof, retryable: v.retryable });
  const pinControls = {
    pinnedPayer: pinResult(positivePayer),
    unpinnedPayer: pinResult(await payerVerdict(unpinned)),
    unpinnedReorg: pinResult(await verifyPayerEvidence(unpinned.statement, unpinned.amounts, orphaned, unpinned.pins)),
    unpinnedSeller: pinResult(await sellerVerdict(unpinned)),
  };
  return {
    summary: {
      fixtures,
      pinControls,
      negatives: {
        controlPayer: { state: positivePayer.state, reason: positivePayer.reason },
        controlSeller: { state: positiveSeller.state, reason: positiveSeller.reason },
        tamperedPayer: { state: tamperedPayer.state, reason: tamperedPayer.reason },
        tamperedSeller: { state: tamperedSeller.state, reason: tamperedSeller.reason },
      },
    },
    carry,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Phase 2: registry over IndexedDB, ciphertext-only scan, reload, reopen with persisted key, wrong key.
// ---------------------------------------------------------------------------------------------------------------------

function includesBytes(hay: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || needle.length > hay.length) return false;
  outer: for (let i = 0; i <= hay.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

/** ASCII (lower/upper hex, with and without `0x`/`sha256:`/`keccak256:` prefix is covered by the bare hex) and raw-byte forms of a hex needle. */
function forms(hexNeedle: string): Uint8Array[] {
  const bare = hexNeedle.replace(/^0x/, '').replace(/^(?:sha256|keccak256):/, '').toLowerCase();
  const te = new TextEncoder();
  return [te.encode(bare), te.encode(bare.toUpperCase()), unhex(bare)];
}

async function scanStore(db: IDBDatabase, carry: Carry): Promise<{ values: number; keys: number; needles: number; hits: number; controlDetected: boolean }> {
  const tx = db.transaction('kv', 'readonly');
  const os = tx.objectStore('kv');
  const values = ((await req(os.getAll())) as Uint8Array[]).map((v) => new Uint8Array(v));
  const keyNames = (await req(os.getAllKeys())) as string[];
  const needles = carry.entries.flatMap((e) => [e.recordId, e.txHash, e.invoiceDigest, e.statementDigest, e.evidenceKeyDigest, ...e.needles]);
  const unique = [...new Set(needles)];
  let hits = 0;
  for (const n of unique) {
    for (const f of forms(n)) {
      for (const v of values) if (includesBytes(v, f)) hits += 1;
      for (const k of keyNames) if (includesBytes(new TextEncoder().encode(k), f)) hits += 1;
    }
  }
  // Positive control: the scanner must find a needle in a plaintext buffer, in both ASCII and raw form.
  const probe = unique[0] ?? '00';
  const ascii = new TextEncoder().encode(`xx${probe.replace(/^0x/, '').replace(/^(?:sha256|keccak256):/, '')}yy`);
  const raw = Uint8Array.from([1, 2, ...unhex(probe.replace(/^0x/, '').replace(/^(?:sha256|keccak256):/, '')), 3]);
  const [fa, , fr] = forms(probe) as [Uint8Array, Uint8Array, Uint8Array];
  return { values: values.length, keys: keyNames.length, needles: unique.length, hits, controlDetected: includesBytes(ascii, fa) && includesBytes(raw, fr) };
}

async function phase2(carry: Carry, stage: 'write' | 'reopen'): Promise<Record<string, unknown>> {
  if (stage === 'write') {
    const { db, key } = await freshDb(DB);
    const reg = registryOver(db, key);
    const phases: Record<string, number> = { locked: 0, submitted: 0, bound: 0 };
    for (const e of carry.entries) {
      const a = await reg.reserve(e.recordId, e.invoiceDigest, e.statementDigest, CHAIN);
      await reg.markSigning(e.recordId, randAttempt());
      const b = await reg.markSubmitted(e.recordId, e.txHash);
      const c = await reg.bindEvidence(e.recordId, CHAIN, e.txHash, e.evidenceKeyDigest);
      if (a.phase === 'locked') phases['locked'] = (phases['locked'] ?? 0) + 1;
      if (b.phase === 'submitted') phases['submitted'] = (phases['submitted'] ?? 0) + 1;
      if (c.phase === 'bound') phases['bound'] = (phases['bound'] ?? 0) + 1;
    }
    // Decisive negative: another record for an already-reserved invoice must be refused.
    const first = carry.entries[0];
    let duplicateInvoice = 'accepted';
    if (first !== undefined) {
      try {
        await reg.reserve(randId(), first.invoiceDigest, randDigest(), CHAIN);
      } catch (e) {
        duplicateInvoice = codeOf(e);
      }
    }
    const listed = await reg.list();
    const scan = await scanStore(db, carry);
    db.close();
    return { stage, transitions: phases, listed: listed.length, duplicateInvoice, scan, localStorage: localStorage.length, sessionStorage: sessionStorage.length };
  }
  const db = await openDb(DB);
  const key = await storedKey(db);
  if (key === undefined) throw new Error('record key not persisted');
  const exportable = await crypto.subtle.exportKey('raw', key).then(() => true, () => false);
  const reg = registryOver(db, key);
  const listed = await reg.list();
  const byId = new Map(listed.map((e) => [e.recordId, e]));
  let matching = 0;
  for (const e of carry.entries) {
    const got = byId.get(e.recordId);
    if (
      got !== undefined &&
      got.phase === 'bound' &&
      got.txHash === e.txHash &&
      got.evidenceKeyDigest === e.evidenceKeyDigest &&
      got.invoiceDigest === e.invoiceDigest &&
      got.statementDigest === e.statementDigest &&
      got.chainId === CHAIN
    ) {
      matching += 1;
    }
  }
  const wrong = registryOver(db, await generateRecordKey());
  let wrongKey = 'opened';
  try {
    await wrong.list();
  } catch (e) {
    wrongKey = codeOf(e);
  }
  const scan = await scanStore(db, carry);
  db.close();
  return {
    stage,
    keyType: `${key.algorithm.name}/${(key.algorithm as AesKeyAlgorithm).length}/${String(key.extractable)}`,
    exportable,
    listed: listed.length,
    bound: listed.filter((e) => e.phase === 'bound').length,
    matching,
    wrongKey,
    scan,
    localStorage: localStorage.length,
    sessionStorage: sessionStorage.length,
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Phase 3: two-tab reservation race (fresh invoice per round, different record ids).
// ---------------------------------------------------------------------------------------------------------------------

interface RaceRound {
  invoiceDigest: string;
  statementDigest: string;
  recordIdA: string;
  recordIdB: string;
}

async function raceSetup(rounds: number): Promise<RaceRound[]> {
  const { db } = await freshDb(RACE_DB);
  db.close();
  return Array.from({ length: rounds }, () => ({ invoiceDigest: randInvoiceDigest(), statementDigest: randDigest(), recordIdA: randId(), recordIdB: randId() }));
}

async function raceReserve(round: RaceRound, who: 'A' | 'B'): Promise<string> {
  const db = await openDb(RACE_DB);
  try {
    const key = await storedKey(db);
    if (key === undefined) return 'no-key';
    const reg = registryOver(db, key);
    await reg.reserve(who === 'A' ? round.recordIdA : round.recordIdB, round.invoiceDigest, round.statementDigest, CHAIN);
    return 'ok';
  } catch (e) {
    return codeOf(e);
  } finally {
    db.close();
  }
}

/** The live record id this tab sees for the round's invoice, and how many live entries claim it. */
async function raceState(round: RaceRound): Promise<{ winner: string | null; claims: number; total: number }> {
  const db = await openDb(RACE_DB);
  try {
    const key = await storedKey(db);
    if (key === undefined) return { winner: null, claims: 0, total: 0 };
    const all = await registryOver(db, key).list();
    const claims = all.filter((e) => e.invoiceDigest === round.invoiceDigest && e.phase !== 'released');
    return { winner: claims[0]?.recordId ?? null, claims: claims.length, total: all.length };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Phase 4: stress.
// ---------------------------------------------------------------------------------------------------------------------

async function stress(n: number): Promise<Record<string, number>> {
  const { db, key } = await freshDb(STRESS_DB);
  const reg = registryOver(db, key);
  const per: number[] = [];
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    const s = performance.now();
    const id = randId();
    const tx = randTx();
    await reg.reserve(id, randInvoiceDigest(), randDigest(), CHAIN);
    await reg.markSigning(id, randAttempt());
    await reg.markSubmitted(id, tx);
    await reg.bindEvidence(id, CHAIN, tx, evidenceKeyDigest(CHAIN, tx));
    per.push(performance.now() - s);
  }
  const totalMs = performance.now() - t0;
  const listed = await reg.list();
  const sealed = (await idbKv(db).get(`p13-settle:${NS}/registry`))?.length ?? 0;
  db.close();
  const sorted = [...per].sort((a, b) => a - b);
  return {
    sequences: n,
    listed: listed.length,
    bound: listed.filter((e) => e.phase === 'bound').length,
    totalMs: Math.round(totalMs),
    meanMs: Math.round((totalMs / n) * 100) / 100,
    p95Ms: Math.round((sorted[Math.min(n - 1, Math.floor(n * 0.95))] ?? 0) * 100) / 100,
    maxMs: Math.round((sorted[n - 1] ?? 0) * 100) / 100,
    sealedBytes: sealed,
  };
}

Object.assign(globalThis, { p13cv: { phase1, phase2, raceSetup, raceReserve, raceState, stress }, p13cvReady: true });
