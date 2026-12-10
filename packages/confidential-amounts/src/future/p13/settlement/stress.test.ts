/**
 * GP-P13-CV bounded stress at each spec section 7 limit, with timings asserted against generous budgets and printed.
 * Covers: receipt logs (1024 / 1025), log data (4096 / 4097) and topics (4 / 5), input proof (S = 32 / 33, 4096 / 4097
 * bytes), registry capacity under the 1 MiB sealed bound with the real AES-GCM sealer, 300 interleaved registry
 * operations from three registry objects under seeded CAS contention, and an oversized statement.
 * Mock-chain fixtures and mock signer keys only; nothing secret is printed.
 */
import { canonicalize } from '@ghostpay/invoice-schema';
import { hashTypedData, toEventSelector } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { describe, expect, it } from 'vitest';
import { UINT64_MAX } from '../../../abi.js';
import { createAesGcmSealer, generateRecordKey, type RecordSealer } from '../cipher.js';
import { P13Error } from '../errors.js';
import { seededBytes } from '../fixtures.testutil.js';
import { SecretAmount } from '../secret.js';
import { createMemoryKv, type KvPort } from '../store.js';
import { ct1Payment, ct1Pins, hexBytes } from './ct1-fixture.testutil.js';
import { verifyPayerEvidence, verifySellerEvidence } from './evidence.js';
import { evidenceKeyDigest } from './evidence-key.js';
import { protocolFixedTerms } from './fee-terms.js';
import { parseInputProof, verifyInputAttestation } from './input-proof.js';
import { LIMITS, type RegistryEntryV1, type SettlementVerdict } from './model.js';
import { createSettlementRegistry, type SettlementRegistry } from './registry.js';
import { buildSellerExpectation, decodePayerStatement, lockPayerStatement } from './statement.js';

const log = (line: string): void => void console.log(`[stress] ${line}`);
const now = (): number => performance.now();
const ms = (t: number): string => `${t.toFixed(1)} ms`;
const word = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;
const sha = (n: string): string => `sha256:${n.repeat(64)}`;
const kec = (n: string): string => `keccak256:${n.repeat(64)}`;
const UINT64_OK = { min: 0n, max: UINT64_MAX };
const secret = (v: bigint): SecretAmount => SecretAmount.from(v, UINT64_OK);
const rngAddr = seededBytes(0xa11c);
const FILLER_ADDRESS = `0x${Buffer.from(rngAddr(20)).toString('hex')}`;

// ---------------------------------------------------------------------------------------------------------------------
// Evidence at the receipt bounds
// ---------------------------------------------------------------------------------------------------------------------

interface LogRec {
  address: string;
  topics: string[];
  data: string;
  logIndex: number;
  transactionHash: string;
  blockHash: string;
  blockNumber: number;
}
interface EvRec {
  tx: Record<string, unknown>;
  receipt: { logs: LogRec[] } & Record<string, unknown>;
  chain: Record<string, unknown>;
  decryptions: Array<Record<string, unknown>>;
  proofBytes?: Uint8Array;
}

function evidenceFixture() {
  const p = ct1Payment('seller-pays-1e6');
  const pins = ct1Pins(0);
  const deadline = BigInt(p.deadline);
  const terms = protocolFixedTerms('seller_pays');
  const proof = hexBytes(p.inputProof);
  const { statement, amounts } = lockPayerStatement({
    invoiceDigest: kec('1'),
    invoiceExpiresAt: Number(deadline) + 1,
    feePolicy: 'seller_pays',
    assetDigest: sha('2'),
    planDigest: sha('3'),
    disclosureDigest: sha('4'),
    recordId: '00112233445566778899aabbccddeeff',
    pins,
    payer: p.payer,
    stealth: p.stealth,
    amountHandle: p.amountHandle,
    inputProof: proof,
    amount: SecretAmount.from(BigInt(p.gross)),
    feeTerms: terms,
    deadline,
    maxBufferWei: BigInt(p.maxBufferWei),
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    sessionEpoch: 3,
    nowSec: Number(deadline) - 100,
    rng: seededBytes(1),
  });
  const gross = BigInt(p.gross);
  const net = gross - gross / 400n;
  const { expectation } = buildSellerExpectation({
    pins,
    invoiceDigest: kec('1'),
    stealth: p.stealth,
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    feeTerms: terms,
  });
  const evidence = (view: 'payer' | 'seller', extraLogs: LogRec[] = []): EvRec => {
    const { nonce: _nonce, ...tx } = p.tx;
    void _nonce;
    const receipt = structuredClone(p.receipt) as unknown as EvRec['receipt'];
    receipt.logs.push(...extraLogs);
    return {
      tx: structuredClone(tx),
      receipt,
      chain: { headNumber: p.receipt.blockNumber + 2, canonicalHashAtReceiptHeight: p.receipt.blockHash, minConfirmations: 3 },
      decryptions:
        view === 'payer'
          ? [
              { handle: p.handles.transferred, contractAddress: pins.token, value: secret(BigInt(p.decrypted.payerTransferred)), source: 'user-decrypt' },
              { handle: p.handles.netSent, contractAddress: pins.token, value: secret(BigInt(p.decrypted.payerNetSent)), source: 'user-decrypt' },
            ]
          : [{ handle: p.handles.netSent, contractAddress: pins.token, value: secret(BigInt(p.decrypted.stealthNetSent)), source: 'user-decrypt' }],
      ...(view === 'payer' ? { proofBytes: new Uint8Array(proof) } : {}),
    };
  };
  const filler = (count: number, shape: (i: number) => Pick<LogRec, 'address' | 'topics' | 'data'>): LogRec[] =>
    Array.from({ length: count }, (_v, i) => ({
      ...shape(i),
      logIndex: p.receipt.logs.length + i,
      transactionHash: p.receipt.transactionHash,
      blockHash: p.receipt.blockHash,
      blockNumber: p.receipt.blockNumber,
    }));
  return {
    p,
    pins,
    fixtureLogs: p.receipt.logs.length,
    evidence,
    filler,
    payer: (ev: unknown): Promise<SettlementVerdict> => verifyPayerEvidence(statement, amounts, ev, pins),
    seller: (ev: unknown): Promise<SettlementVerdict> => verifySellerEvidence(expectation, secret(net), ev, pins),
  };
}

async function timedVerdict(label: string, fn: () => Promise<SettlementVerdict>, budgetMs: number): Promise<SettlementVerdict> {
  const t = now();
  const v = await fn();
  const dt = now() - t;
  log(`${label}: ${v.state}/${v.reason} in ${ms(dt)} (budget ${String(budgetMs)} ms)`);
  expect(dt, `${label} exceeded its time budget`).toBeLessThan(budgetMs);
  return v;
}

describe('receipt log bounds (spec 5.1, 7): 1024 logs, 4096 data bytes, 4 topics', () => {
  const fx = evidenceFixture();
  const smallFiller = (i: number) => ({ address: FILLER_ADDRESS, topics: [word(i + 1)], data: `0x${i.toString(16).padStart(8, '0')}` });
  const heavyFiller = (i: number) => ({
    address: FILLER_ADDRESS,
    topics: [word(i + 1), word(i + 2), word(i + 3), word(i + 4)],
    data: `0x${'ab'.repeat(LIMITS.logDataBytes)}`,
  });

  it(`exactly LIMITS.receiptLogs (${String(LIMITS.receiptLogs)}) logs verify in both views; +1 is refused without throwing`, async () => {
    const n = LIMITS.receiptLogs - fx.fixtureLogs;
    for (const view of ['payer', 'seller'] as const) {
      const run = view === 'payer' ? fx.payer : fx.seller;
      const at = await timedVerdict(`${view} ${String(LIMITS.receiptLogs)} logs (small filler)`, () => run(fx.evidence(view, fx.filler(n, smallFiller))), 10_000);
      expect(at).toMatchObject({ state: 'verified', reason: 'delivered' });
      const over = await timedVerdict(`${view} ${String(LIMITS.receiptLogs + 1)} logs`, () => run(fx.evidence(view, fx.filler(n + 1, smallFiller))), 10_000);
      expect(over.state).not.toBe('verified');
      expect(over).toMatchObject({ state: 'unknown', reason: 'ambiguous-logs', retryable: false });
    }
  });

  it('the worst-case payload (1024 logs, each 4 topics and 4096 data bytes, ~8.4 MB of hex) verifies within budget', async () => {
    const n = LIMITS.receiptLogs - fx.fixtureLogs;
    for (const view of ['payer', 'seller'] as const) {
      const run = view === 'payer' ? fx.payer : fx.seller;
      const v = await timedVerdict(`${view} ${String(LIMITS.receiptLogs)} heavy logs`, () => run(fx.evidence(view, fx.filler(n, heavyFiller))), 20_000);
      expect(v).toMatchObject({ state: 'verified', reason: 'delivered' });
    }
  });

  it('decode-heavy filler: 988 well-formed pinned executor TrivialEncrypt logs of an unrelated caller verify', async () => {
    const n = LIMITS.receiptLogs - fx.fixtureLogs;
    const executor = fx.pins.executor as string;
    const callerTopic = `0x${'00'.repeat(12)}${FILLER_ADDRESS.slice(2)}`;
    const trivialEncryptTopic = toEventSelector('event TrivialEncrypt(address indexed caller, uint256 pt, uint8 toType, bytes32 result)');
    expect(fx.p.receipt.logs.some((l) => l.address.toLowerCase() === executor && l.topics[0] === trivialEncryptTopic), 'the fixture has TrivialEncrypt logs').toBe(true);
    const shape = (i: number) => ({
      address: executor,
      topics: [trivialEncryptTopic, callerTopic],
      data: `0x${(BigInt(i) + 7n).toString(16).padStart(64, '0')}${'05'.padStart(64, '0')}${i.toString(16).padStart(64, '0')}`,
    });
    for (const view of ['payer', 'seller'] as const) {
      const run = view === 'payer' ? fx.payer : fx.seller;
      const v = await timedVerdict(`${view} ${String(LIMITS.receiptLogs)} pinned-decoded logs`, () => run(fx.evidence(view, fx.filler(n, shape))), 20_000);
      expect(v, 'unrelated well-formed executor logs of another caller must not break a payment').toMatchObject({ state: 'verified', reason: 'delivered' });
    }
  });

  it('log data of exactly LIMITS.logDataBytes at a non-pinned address is accepted; +1 byte is refused', async () => {
    const mk = (bytes: number) => fx.filler(1, () => ({ address: FILLER_ADDRESS, topics: [word(1)], data: `0x${'cd'.repeat(bytes)}` }));
    for (const view of ['payer', 'seller'] as const) {
      const run = view === 'payer' ? fx.payer : fx.seller;
      expect((await run(fx.evidence(view, mk(LIMITS.logDataBytes)))).state).toBe('verified');
      const over = await run(fx.evidence(view, mk(LIMITS.logDataBytes + 1)));
      expect(over).toMatchObject({ state: 'unknown', reason: 'ambiguous-logs' });
      // an odd hex length at the bound is also refused, never throws
      const odd = await run(fx.evidence(view, fx.filler(1, () => ({ address: FILLER_ADDRESS, topics: [word(1)], data: `0x${'c'.repeat(2 * LIMITS.logDataBytes - 1)}` }))));
      expect(odd.state).not.toBe('verified');
    }
  });

  it('exactly LIMITS.logTopics topics are accepted; one more is refused', async () => {
    const mk = (topics: number) => fx.filler(1, () => ({ address: FILLER_ADDRESS, topics: Array.from({ length: topics }, (_v, i) => word(i)), data: '0x' }));
    for (const view of ['payer', 'seller'] as const) {
      const run = view === 'payer' ? fx.payer : fx.seller;
      expect((await run(fx.evidence(view, mk(LIMITS.logTopics)))).state).toBe('verified');
      expect(await run(fx.evidence(view, mk(LIMITS.logTopics + 1)))).toMatchObject({ state: 'unknown', reason: 'ambiguous-logs' });
    }
  });

  it('calldata of exactly LIMITS.calldataBytes is within the size gate; +1 byte is refused in both views', async () => {
    for (const view of ['payer', 'seller'] as const) {
      const run = view === 'payer' ? fx.payer : fx.seller;
      const at = fx.evidence(view);
      at.tx['input'] = `0x${'00'.repeat(LIMITS.calldataBytes)}`;
      // the seller view does not bind calldata (spec 5.2), so the maximal size only has to pass the size gate there;
      // the payer view refuses it as a different call. Neither may throw.
      const v = await run(at);
      if (view === 'seller') expect(v.state).toBe('verified');
      else expect(v.state).not.toBe('verified');
      const over = fx.evidence(view);
      over.tx['input'] = `0x${'00'.repeat(LIMITS.calldataBytes + 1)}`;
      expect((await run(over)).state).not.toBe('verified');
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Input proof bounds
// ---------------------------------------------------------------------------------------------------------------------

describe('input proof bounds (spec 4, 7): S = 32 / 33 signatures, 4096 / 4097 bytes', () => {
  const p = ct1Payment('seller-pays-1e6');
  const pins = ct1Pins(0);
  const iv = pins.inputVerification as NonNullable<typeof pins.inputVerification>;
  const expectArg = { chainId: 31337, amountHandle: p.amountHandle };

  function layout(sigs: readonly Uint8Array[]): Uint8Array {
    const out = new Uint8Array(2 + 32 + 65 * sigs.length + 1);
    out[0] = 1;
    out[1] = sigs.length;
    out.set(hexBytes(p.amountHandle), 2);
    sigs.forEach((s, k) => out.set(s, 34 + 65 * k));
    return out;
  }
  const synthetic = (S: number): Uint8Array =>
    layout(
      Array.from({ length: S }, (_v, k) => {
        const s = new Uint8Array(65);
        s.fill(k + 1, 0, 32);
        s.fill(0x01, 32, 64);
        s[64] = 27 + (k % 2);
        return s;
      }),
    );
  const refusalOf = (fn: () => unknown): P13Error => {
    try {
      fn();
    } catch (e) {
      return e as P13Error;
    }
    throw new Error('expected a refusal');
  };

  it('S = 32 (layout-valid, synthetic) parses; S = 33 and S = 0 are refused with the signature-count message', () => {
    const t = now();
    const parsed = parseInputProof(synthetic(LIMITS.signers), expectArg);
    log(`parseInputProof S=${String(LIMITS.signers)} (${String(synthetic(LIMITS.signers).length)} bytes): ${ms(now() - t)}`);
    expect(parsed.signatures).toHaveLength(32);
    expect(parsed.handles).toEqual([p.amountHandle]);
    const e33 = refusalOf(() => parseInputProof(synthetic(LIMITS.signers + 1), expectArg));
    expect(e33).toBeInstanceOf(P13Error);
    expect(e33.code).toBe('P13_RECORD_INVALID');
    expect(e33.message).toBe('unsupported signature count');
    expect(refusalOf(() => parseInputProof(synthetic(0), expectArg)).message).toBe('unsupported signature count');
    // S = 62 is the largest count whose bytes (4065) fit the size gate: still a count refusal; S = 63 (4130 bytes) is a size refusal
    expect(synthetic(62).length).toBeLessThanOrEqual(LIMITS.inputProofBytes);
    expect(refusalOf(() => parseInputProof(synthetic(62), expectArg)).message).toBe('unsupported signature count');
    expect(synthetic(63).length).toBeGreaterThan(LIMITS.inputProofBytes);
    expect(refusalOf(() => parseInputProof(synthetic(63), expectArg)).message).toBe('input proof length out of range');
  });

  it('4096-byte inputs pass the size gate (and fail the layout); 4097 bytes and 0 bytes fail the size gate', () => {
    const at = new Uint8Array(LIMITS.inputProofBytes);
    at[0] = 1;
    at[1] = 32;
    expect(refusalOf(() => parseInputProof(at, expectArg)).message).toBe('input proof length mismatch');
    const allZero = new Uint8Array(LIMITS.inputProofBytes);
    expect(refusalOf(() => parseInputProof(allZero, expectArg)).message).toBe('unsupported handle count');
    const over = new Uint8Array(LIMITS.inputProofBytes + 1);
    over[0] = 1;
    over[1] = 32;
    expect(refusalOf(() => parseInputProof(over, expectArg)).message).toBe('input proof length out of range');
    expect(refusalOf(() => parseInputProof(new Uint8Array(0), expectArg)).message).toBe('input proof length out of range');
    expect(refusalOf(() => parseInputProof(new Uint8Array(1 << 20), expectArg)).message).toBe('input proof length out of range');
  });

  it('32 mock coprocessor signers with threshold 32 attest `ok` on 32 signatures and `failed` on 31; time printed', async () => {
    const accounts = Array.from({ length: 32 }, (_v, i) => privateKeyToAccount(`0x${Buffer.from(seededBytes(0x7000 + i)(32)).toString('hex')}`));
    const hash = hashTypedData({
      domain: { name: 'InputVerification', version: '1', chainId: iv.domain.chainId, verifyingContract: iv.domain.verifyingContract as `0x${string}` },
      types: {
        CiphertextVerification: [
          { name: 'ctHandles', type: 'bytes32[]' },
          { name: 'userAddress', type: 'address' },
          { name: 'contractAddress', type: 'address' },
          { name: 'contractChainId', type: 'uint256' },
          { name: 'extraData', type: 'bytes' },
        ],
      },
      primaryType: 'CiphertextVerification',
      message: { ctHandles: [p.amountHandle as `0x${string}`], userAddress: p.payer as `0x${string}`, contractAddress: pins.router as `0x${string}`, contractChainId: 31337n, extraData: '0x00' },
    });
    const sigs = await Promise.all(
      accounts.map(async (a) => {
        const raw = hexBytes(await a.sign({ hash }));
        expect(raw).toHaveLength(65);
        if (raw[64] === 0 || raw[64] === 1) raw[64] = (raw[64] as number) + 27;
        return raw;
      }),
    );
    const bigPins = { ...pins, inputVerification: { ...iv, signers: accounts.map((a) => a.address.toLowerCase()), threshold: 32 } };
    const ctx = { payer: p.payer.toLowerCase(), router: pins.router, chainId: 31337 };
    const t = now();
    const ok = await verifyInputAttestation(parseInputProof(layout(sigs), expectArg), ctx, bigPins);
    const dt = now() - t;
    log(`verifyInputAttestation, 32 signatures / 32 pinned signers: ${ok} in ${ms(dt)}`);
    expect(ok).toBe('ok');
    expect(dt).toBeLessThan(5_000);
    expect(await verifyInputAttestation(parseInputProof(layout(sigs.slice(0, 31)), expectArg), ctx, bigPins)).toBe('failed');
    const tampered = sigs.map((s) => new Uint8Array(s));
    const last = tampered[31] as Uint8Array;
    last[10] = (last[10] as number) ^ 1;
    expect(await verifyInputAttestation(parseInputProof(layout(tampered), expectArg), ctx, bigPins)).toBe('failed');
  });

  it('a proof of exactly 4096 bytes in evidence reaches the calldata binding (refused, never throws); 4097 is refused earlier', async () => {
    const fx = evidenceFixture();
    for (const size of [LIMITS.inputProofBytes, LIMITS.inputProofBytes + 1]) {
      const ev = fx.evidence('payer');
      ev.proofBytes = new Uint8Array(size).fill(1);
      const v = await fx.payer(ev);
      expect(v.state).not.toBe('verified');
      expect(v.reason).toBe('binding-mismatch');
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Registry capacity and contention
// ---------------------------------------------------------------------------------------------------------------------

const NS = 'p13:stress:eip155-31337';
const KEY = `p13-settle:${NS}/registry`;
const SCHEMA = 'ghostpay.p13.settlement-registry/v1';
const AAD = new TextEncoder().encode(`${SCHEMA}|${KEY}`);
const hex = (n: number, width: number): string => n.toString(16).padStart(width, '0');
const CHAIN = 11155111;

/** Entry with every field bound (non-null), unique ids; sizes are what a long-lived device accumulates. */
const boundEntry = (i: number, chainId: number): RegistryEntryV1 => {
  const txHash = `0x${hex(i + 1, 64)}`;
  return {
    recordId: hex(i + 1, 32),
    invoiceDigest: `keccak256:${hex(i + 1, 64)}`,
    statementDigest: `sha256:${hex(i + 1, 63)}b`,
    phase: 'bound',
    chainId,
    txHash,
    evidenceKeyDigest: evidenceKeyDigest(chainId, txHash),
    attempt: null,
  };
};
const fullEntry = (i: number): RegistryEntryV1 => boundEntry(i, CHAIN);
/**
 * Largest legal entry: bound, with the longest legal chain id, a keccak256 invoice digest (P13's own form) and sha256
 * statement and evidence-key digests (the only legal forms). Measured with the real sealer: 462 bytes canonical (463 with
 * its comma); a cancelled tombstone is 362.
 */
const maxEntry = (i: number): RegistryEntryV1 => boundEntry(i, Number.MAX_SAFE_INTEGER);
/** Smallest legal entry: `locked`, no tx, no evidence, one-digit chain id. */
const minEntry = (i: number): RegistryEntryV1 => ({
  recordId: hex(i + 1, 32),
  invoiceDigest: `keccak256:${hex(i + 1, 64)}`,
  statementDigest: `sha256:${hex(i + 1, 63)}b`,
  phase: 'locked',
  chainId: 1,
  txHash: null,
  evidenceKeyDigest: null,
  attempt: null,
});
/**
 * The largest canonical entry of every phase (longest chain id, every field that phase can hold at full length), so the
 * worst-case document is derived from what any phase may hold, not assumed to be the bound entry. A cancelled signing
 * attempt is a released entry with an attempt and no tx.
 */
const phaseMaxEntries = (i: number): Readonly<Record<string, RegistryEntryV1>> => {
  const bound = maxEntry(i);
  const base = { ...bound, txHash: null, evidenceKeyDigest: null, attempt: null };
  const attempt = 'f'.repeat(32);
  return {
    locked: { ...base, phase: 'locked' },
    signing: { ...base, phase: 'signing', attempt },
    submitted: { ...bound, phase: 'submitted', evidenceKeyDigest: null },
    bound,
    released: { ...bound, phase: 'released', evidenceKeyDigest: null },
    cancelled: { ...base, phase: 'released', attempt },
    'manual-review': { ...bound, phase: 'manual-review', evidenceKeyDigest: null },
  };
};
const docJson = (entries: readonly RegistryEntryV1[], generation: number): string => canonicalize({ schema: SCHEMA, generation, entries });
/** AES-GCM sealed length: nonce(12) + plaintext + tag(16). */
const sealedLength = (entries: readonly RegistryEntryV1[], generation: number): number => 12 + new TextEncoder().encode(docJson(entries, generation)).length + 16;

async function newSealer(seed: number): Promise<RecordSealer> {
  return createAesGcmSealer(await generateRecordKey(), { subtle: globalThis.crypto.subtle, rng: seededBytes(seed) });
}
const codeOf = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? 'other';
  }
};

/** Largest n with `sealedLength(make(0..n-1)) <= LIMITS.registrySealedBytes` (monotone in n). */
function capacityOf(make: (i: number) => RegistryEntryV1, generation: number): number {
  let lo = 0;
  let hi = 8192;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (sealedLength(Array.from({ length: mid }, (_v, i) => make(i)), generation) <= LIMITS.registrySealedBytes) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

describe('registry capacity (entry cap binds before the 1 MiB sealed bound, worst case included)', () => {
  it('measures capacity with the real AES-GCM sealer and enforces P13_RECORD_LIMIT at LIMITS.registryEntries', async () => {
    const worstGeneration = Number.MAX_SAFE_INTEGER;
    const capFull = capacityOf(fullEntry, 1);
    const capMax = capacityOf(maxEntry, worstGeneration);
    const capMin = capacityOf(minEntry, 1);
    const perFull = sealedLength([fullEntry(1), fullEntry(2)], 1) - sealedLength([fullEntry(1)], 1);
    const perMax = sealedLength([maxEntry(1), maxEntry(2)], 1) - sealedLength([maxEntry(1)], 1);
    const perMin = sealedLength([minEntry(1), minEntry(2)], 1) - sealedLength([minEntry(1)], 1);
    log(`bytes per sealed entry: full(all fields bound, chain ${String(CHAIN)})=${String(perFull)}, largest(bound, 16-digit chain)=${String(perMax)}, minimal(locked, chain 1)=${String(perMin)}; base document=${String(sealedLength([], 1))} bytes`);
    log(`MEASURED CAPACITY under ${String(LIMITS.registrySealedBytes)} sealed bytes: full entries=${String(capFull)}, largest entries (generation ${String(worstGeneration)})=${String(capMax)}, minimal entries=${String(capMin)}; LIMITS.registryEntries=${String(LIMITS.registryEntries)}`);
    // the worst-case entry is the largest canonical entry any phase can hold (a cancelled attempt carries no tx, so it is smaller)
    const sizes = Object.fromEntries(Object.entries(phaseMaxEntries(1)).map(([phase, e]) => [phase, canonicalize(e).length]));
    log(`largest canonical entry per phase (16-digit chain id): ${JSON.stringify(sizes)}`);
    expect(Math.max(...Object.values(sizes))).toBe(sizes['bound']);
    expect(sizes['cancelled']).toBeLessThan(sizes['bound'] as number);
    expect([sizes['bound'], sizes['cancelled']]).toEqual([462, 362]);
    expect(sealedLength(Array.from({ length: LIMITS.registryEntries }, (_v, i) => maxEntry(i)), worstGeneration)).toBe(948_342); // 2048 bound entries (462 bytes each plus a comma), generation 2^53-1: headroom 100,234 below 1,048,576
    expect(capFull).toBeGreaterThan(1000);
    expect(capMin).toBeGreaterThanOrEqual(capFull);
    expect(capFull).toBeGreaterThanOrEqual(capMax);
    // The entry cap binds first even for the worst-case document, so no transition can hit the byte cap.
    expect(capMax).toBeGreaterThanOrEqual(LIMITS.registryEntries);
    log(`registryEntries (${String(LIMITS.registryEntries)}) reachable under the size bound: ${String(capMax >= LIMITS.registryEntries)}; headroom at the entry cap: ${String(LIMITS.registrySealedBytes - sealedLength(Array.from({ length: LIMITS.registryEntries }, (_v, i) => maxEntry(i)), worstGeneration))} bytes`);

    const sealer = await newSealer(0x5ea1);
    const kv = createMemoryKv();
    const reg = createSettlementRegistry({ kv, sealer, namespace: NS });
    const plant = async (entries: readonly RegistryEntryV1[], generation: number): Promise<number> => {
      const sealed = await sealer.seal(AAD, new TextEncoder().encode(docJson(entries, generation)));
      kv.raw.set(KEY, sealed);
      return sealed.length;
    };
    const cap = LIMITS.registryEntries;

    // exactly at the entry cap with the largest entries: readable and under the byte cap; one entry more is refused
    const atCap = await plant(Array.from({ length: cap }, (_v, i) => maxEntry(i)), worstGeneration);
    expect(atCap).toBeLessThanOrEqual(LIMITS.registrySealedBytes);
    let t = now();
    expect(await reg.list()).toHaveLength(cap);
    log(`list() at the entry cap (${String(cap)} largest entries, ${String(atCap)} sealed bytes): ${ms(now() - t)}`);
    const overCap = await plant(Array.from({ length: cap + 1 }, (_v, i) => maxEntry(i)), worstGeneration);
    expect(overCap).toBeLessThanOrEqual(LIMITS.registrySealedBytes);
    expect(await codeOf(() => createSettlementRegistry({ kv, sealer, namespace: NS }).list())).toBe('P13_RECORD_LIMIT');
    // minimal entries: the byte cap is further away still
    await plant(Array.from({ length: cap }, (_v, i) => minEntry(i)), 1);
    expect(await createSettlementRegistry({ kv, sealer, namespace: NS }).list()).toHaveLength(cap);
    // a value past the byte cap is refused by size before it is opened
    kv.raw.set(KEY, new Uint8Array(LIMITS.registrySealedBytes + 1));
    expect(await codeOf(() => createSettlementRegistry({ kv, sealer, namespace: NS }).list())).toBe('P13_RECORD_LIMIT');

    // per-write time grows with the document (each write reopens, decodes, validates, canonicalizes and reseals it all)
    const curve: string[] = [];
    for (const n of [0, 100, 500, 1000, cap - 1]) {
      const fresh = createMemoryKv();
      const r = createSettlementRegistry({ kv: fresh, sealer, namespace: NS });
      if (n > 0) fresh.raw.set(KEY, await sealer.seal(AAD, new TextEncoder().encode(docJson(Array.from({ length: n }, (_v, i) => fullEntry(i)), 1))));
      t = now();
      await r.reserve(hex(900_000 + n, 32), `keccak256:${hex(900_000 + n, 64)}`, sha('f'), CHAIN);
      curve.push(`${String(n)}->${ms(now() - t)}`);
    }
    log(`one reserve() write at n entries (read + decode + invariants + canonicalize + seal + CAS): ${curve.join(', ')}`);

    // real writes up to the real limit: plant cap-8 largest entries, then reserve until the registry refuses
    await plant(Array.from({ length: cap - 8 }, (_v, i) => maxEntry(i)), 1);
    const live = createSettlementRegistry({ kv, sealer, namespace: NS });
    let accepted = 0;
    let lastOkMs = 0;
    let refused = 'none';
    let refusedMs = 0;
    for (let k = 0; k < 64 && refused === 'none'; k++) {
      const start = now();
      const code = await codeOf(() => live.reserve(hex(0x7000_0000 + k, 32), `keccak256:${hex(0x7000_0000 + k, 64)}`, sha('f'), Number.MAX_SAFE_INTEGER));
      const dt = now() - start;
      if (code === 'ok') {
        accepted++;
        lastOkMs = dt;
      } else {
        refused = code;
        refusedMs = dt;
      }
    }
    const stored = kv.raw.get(KEY) as Uint8Array;
    const entriesAtLimit = (await live.list()).length;
    log(`real reserve() until refusal: ${String(accepted)} accepted after ${String(cap - 8)} planted; last accepted write ${ms(lastOkMs)}; refusal ${refused} in ${ms(refusedMs)}; stored ${String(stored.length)} bytes, ${String(entriesAtLimit)} entries`);
    expect(refused).toBe('P13_RECORD_LIMIT');
    expect(entriesAtLimit).toBe(cap);
    expect(accepted).toBe(8);
    expect(stored.length).toBeLessThanOrEqual(LIMITS.registrySealedBytes);
    expect(lastOkMs).toBeLessThan(5_000);
    // a refused write changes nothing; at the cap every transition still works on the last entry (the byte cap is never hit)
    const before = Buffer.from(stored).toString('hex');
    expect(await codeOf(() => live.reserve(hex(0x7fff_0000, 32), `keccak256:${hex(0x7fff_0000, 64)}`, sha('f'), CHAIN))).toBe('P13_RECORD_LIMIT');
    expect(Buffer.from(kv.raw.get(KEY) as Uint8Array).toString('hex')).toBe(before);
    expect(await live.get(maxEntry(0).recordId)).toMatchObject({ phase: 'bound' });
    const lastId = hex(0x7000_0000 + 7, 32);
    const lastTx = `0x${hex(0x7000_0000 + 7, 64)}`;
    t = now();
    expect((await live.markSigning(lastId, 'a1'.repeat(16))).phase).toBe('signing');
    expect((await live.markSubmitted(lastId, lastTx)).phase).toBe('submitted');
    expect((await live.bindEvidence(lastId, Number.MAX_SAFE_INTEGER, lastTx, evidenceKeyDigest(Number.MAX_SAFE_INTEGER, lastTx))).phase).toBe('bound');
    log(`3 transitions on the last entry of a full registry (${String(cap)} entries): ${ms(now() - t)}`);
    expect((kv.raw.get(KEY) as Uint8Array).length).toBeLessThanOrEqual(LIMITS.registrySealedBytes);
  }, 120_000);
});

/** Seeded PRNG (mulberry32) so a failing seed reproduces exactly. */
function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface ContentionStats {
  attempts: number;
  injectedFailures: number;
  lostAcks: number;
  applied: number;
}

/** CAS wrapper: with probability `pFail` the swap is dropped, with `pLost` it is applied but reported as failed. */
function contended(inner: KvPort, rng: () => number, pFail: number, pLost: number): { kv: KvPort; stats: ContentionStats } {
  const stats: ContentionStats = { attempts: 0, injectedFailures: 0, lostAcks: 0, applied: 0 };
  const kv: KvPort = {
    get: (k) => inner.get(k),
    keys: (p) => inner.keys(p),
    compareAndSet: async (k, expected, next) => {
      stats.attempts++;
      const r = rng();
      if (r < pFail) {
        stats.injectedFailures++;
        return false;
      }
      const won = await inner.compareAndSet(k, expected, next);
      if (won) stats.applied++;
      if (won && r < pFail + pLost) {
        stats.lostAcks++;
        return false;
      }
      return won;
    },
  };
  return { kv, stats };
}

type Phase = 'none' | 'locked' | 'signing' | 'submitted' | 'bound' | 'released-tx' | 'released-notx';
const PHASE_OF: Readonly<Record<Phase, string>> = {
  none: 'none',
  locked: 'locked',
  signing: 'signing',
  submitted: 'submitted',
  bound: 'bound',
  'released-tx': 'released',
  'released-notx': 'released',
};

describe('300 interleaved registry operations from 3 registry objects under CAS contention', () => {
  const OPS = 300;
  const RECORDS = 12;
  const ROUNDS = OPS / 3;
  const ids = Array.from({ length: RECORDS }, (_v, i) => hex(i + 1, 32));
  const inv = (i: number): string => `keccak256:${hex(0xa00 + i, 64)}`;
  const stm = (i: number): string => `sha256:${hex(0xb00 + i, 64)}`;
  const evd = (i: number): string => evidenceKeyDigest(CHAIN, tx(i));
  const tx = (i: number): string => `0x${hex(0xd00 + i, 64)}`;
  const AT = 'a1'.repeat(16);

  for (const seed of [0x13c0de01, 0x13c0de02, 0x13c0de03]) {
    it(`ends consistent (seed 0x${seed.toString(16)})`, async () => {
      const rng = prng(seed);
      const sealer = await newSealer(seed);
      const inner = createMemoryKv();
      const { kv, stats } = contended(inner, prng(seed ^ 0x9e3779b9), 0.2, 0.1);
      const regs: SettlementRegistry[] = [0, 1, 2].map(() => createSettlementRegistry({ kv, sealer, namespace: NS }));
      const checker = createSettlementRegistry({ kv: inner, sealer, namespace: NS });
      const model = new Map<number, Phase>(ids.map((_id, i) => [i, 'none']));
      const generationOf = async (): Promise<number> => {
        const bytes = await inner.get(KEY);
        if (bytes === undefined) return 0;
        return (JSON.parse(new TextDecoder().decode(await sealer.open(AAD, bytes))) as { generation: number }).generation;
      };
      type Op = { name: string; run: (r: SettlementRegistry) => Promise<unknown>; post: Phase };
      const opsFor = (i: number): Op[] => {
        const id = ids[i] as string;
        const phase = model.get(i) as Phase;
        const reserve: Op = { name: 'reserve', run: (r) => r.reserve(id, inv(i), stm(i), CHAIN), post: phase === 'none' ? 'locked' : phase };
        switch (phase) {
          case 'none':
            return [reserve];
          case 'locked':
            return [
              { name: 'markSigning', run: (r) => r.markSigning(id, AT), post: 'signing' },
              { name: 'markSigning', run: (r) => r.markSigning(id, AT), post: 'signing' },
              { name: 'abandon', run: (r) => r.abandon(id), post: 'released-notx' },
              { name: 'reserve(repeat)', run: reserve.run, post: 'locked' },
            ];
          case 'signing':
            return [
              { name: 'markSubmitted', run: (r) => r.markSubmitted(id, tx(i)), post: 'submitted' },
              { name: 'markSubmitted', run: (r) => r.markSubmitted(id, tx(i)), post: 'submitted' },
              { name: 'cancelSigning', run: (r) => r.cancelSigning(id, AT), post: 'released-notx' },
              { name: 'markSigning(repeat)', run: (r) => r.markSigning(id, AT), post: 'signing' },
            ];
          case 'submitted':
            return [
              { name: 'bindEvidence', run: (r) => r.bindEvidence(id, CHAIN, tx(i), evd(i)), post: 'bound' },
              { name: 'bindEvidence', run: (r) => r.bindEvidence(id, CHAIN, tx(i), evd(i)), post: 'bound' },
              { name: 'release(reverted)', run: (r) => r.release(id, 'reverted', CHAIN, tx(i)), post: 'released-tx' },
              { name: 'markSubmitted(repeat)', run: (r) => r.markSubmitted(id, tx(i)), post: 'submitted' },
            ];
          case 'bound':
            return [
              { name: 'release(reorged)', run: (r) => r.release(id, 'reorged', CHAIN, tx(i)), post: 'submitted' },
              { name: 'release(reverted)', run: (r) => r.release(id, 'reverted', CHAIN, tx(i)), post: 'released-tx' },
              { name: 'bindEvidence(repeat)', run: (r) => r.bindEvidence(id, CHAIN, tx(i), evd(i)), post: 'bound' },
            ];
          case 'released-tx':
            return [
              { name: 'bindEvidence(re-included)', run: (r) => r.bindEvidence(id, CHAIN, tx(i), evd(i)), post: 'bound' },
              { name: 'release(reverted, repeat)', run: (r) => r.release(id, 'reverted', CHAIN, tx(i)), post: 'released-tx' },
            ];
          default:
            return [{ name: 'reserve(repeat)', run: reserve.run, post: phase }];
        }
      };

      let busy = 0;
      let lastGeneration = 0;
      let done = 0;
      for (let round = 0; round < ROUNDS; round++) {
        const picks = [...ids.keys()].sort(() => rng() - 0.5).slice(0, 3);
        const chosen = picks.map((i) => {
          const options = opsFor(i);
          return { i, op: options[Math.floor(rng() * options.length)] as Op, pre: model.get(i) as Phase };
        });
        const results = await Promise.allSettled(chosen.map((c, k) => c.op.run(regs[k] as SettlementRegistry)));
        const truth = new Map((await checker.list()).map((e) => [e.recordId, e]));
        results.forEach((res, k) => {
          const c = chosen[k] as (typeof chosen)[number];
          const entry = truth.get(ids[c.i] as string);
          const actual = ((): Phase => {
            if (entry === undefined) return 'none';
            if (entry.phase === 'released') return entry.txHash === null ? 'released-notx' : 'released-tx';
            return entry.phase as Phase;
          })();
          if (res.status === 'fulfilled') {
            expect(actual, `round ${String(round)} ${c.op.name} on record ${String(c.i)}`).toBe(c.op.post);
          } else {
            const e = res.reason as P13Error;
            expect(e, `round ${String(round)} ${c.op.name}: only an exhausted CAS budget may fail`).toBeInstanceOf(P13Error);
            expect(e.code).toBe('P13_RECORD_CONFLICT');
            expect(e.retryable).toBe(true);
            busy++;
            // the write may or may not have landed (lost ack on the last attempt), never anything else
            expect([c.pre, c.op.post]).toContain(actual);
          }
          model.set(c.i, actual);
          done++;
        });
        const generation = await generationOf();
        expect(generation).toBeGreaterThanOrEqual(lastGeneration);
        lastGeneration = generation;
        expect(generation, 'generation advances exactly once per applied compare-and-set').toBe(stats.applied);
      }
      expect(done).toBe(OPS);
      // final state: a fresh registry object reads exactly the model; document invariants held on every decode
      const fresh = createSettlementRegistry({ kv: inner, sealer, namespace: NS });
      const entries = await fresh.list();
      const sorted = entries.map((e) => e.recordId);
      expect(sorted).toEqual([...sorted].sort());
      expect(new Set(sorted).size).toBe(sorted.length);
      const byId = new Map(entries.map((e) => [e.recordId, e]));
      for (const [i, phase] of model) {
        const e = byId.get(ids[i] as string);
        expect(e?.phase ?? 'none', `record ${String(i)}`).toBe(PHASE_OF[phase]);
        if (e !== undefined) {
          expect(e.txHash === null).toBe(phase === 'locked' || phase === 'signing' || phase === 'released-notx');
          expect(e.attempt === null || phase === 'signing' || phase === 'released-notx').toBe(true);
          expect(e.evidenceKeyDigest === null).toBe(phase !== 'bound');
        }
      }
      const txs = entries.flatMap((e) => (e.txHash === null ? [] : [e.txHash]));
      expect(new Set(txs).size).toBe(txs.length);
      const liveInvoices = entries.filter((e) => e.phase !== 'released' && e.phase !== 'manual-review').map((e) => e.invoiceDigest);
      expect(new Set(liveInvoices).size).toBe(liveInvoices.length);
      expect(stats.injectedFailures + stats.lostAcks).toBeGreaterThan(0);
      log(
        `seed 0x${seed.toString(16)}: ${String(OPS)} ops, final generation ${String(lastGeneration)}, CAS attempts ${String(stats.attempts)}, injected failures ${String(stats.injectedFailures)}, lost acks ${String(stats.lostAcks)}, busy refusals ${String(busy)}, phases ${[...model.values()].join(',')}`,
      );
    }, 60_000);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Statement size
// ---------------------------------------------------------------------------------------------------------------------

describe('statement size bound (spec 7: statement JSON <= 64 KiB)', () => {
  const fx = (() => {
    const p = ct1Payment('seller-pays-1e6');
    const pins = ct1Pins(0);
    const deadline = BigInt(p.deadline);
    const { statement } = lockPayerStatement({
      invoiceDigest: kec('1'),
      invoiceExpiresAt: Number(deadline) + 1,
      feePolicy: 'seller_pays',
      assetDigest: sha('2'),
      planDigest: sha('3'),
      disclosureDigest: sha('4'),
      recordId: '00112233445566778899aabbccddeeff',
      pins,
      payer: p.payer,
      stealth: p.stealth,
      amountHandle: p.amountHandle,
      inputProof: hexBytes(p.inputProof),
      amount: SecretAmount.from(BigInt(p.gross)),
      feeTerms: protocolFixedTerms('seller_pays'),
      deadline,
      maxBufferWei: BigInt(p.maxBufferWei),
      ephemeralPubKey: p.ephemeralPubKey,
      viewTag: p.viewTag,
      sessionEpoch: 3,
      nowSec: Number(deadline) - 100,
      rng: seededBytes(1),
    });
    return statement;
  })();
  const LIMIT = LIMITS.statementJsonBytes;

  /** Canonical JSON of the statement plus a padding key sized so the whole canonical text is exactly `target` bytes. */
  const padded = (target: number): Record<string, unknown> => {
    const base = canonicalize({ ...fx, pad: '' }).length;
    return { ...fx, pad: 'x'.repeat(target - base) };
  };

  it('a canonical statement JSON of 64 KiB + 1 byte is refused with P13_RECORD_INVALID, quickly', () => {
    expect(LIMIT).toBe(64 * 1024);
    const over = padded(LIMIT + 1);
    expect(canonicalize(over)).toHaveLength(LIMIT + 1);
    const t = now();
    let code = 'ok';
    try {
      decodePayerStatement(over);
    } catch (e) {
      code = (e as P13Error).code;
    }
    const dt = now() - t;
    log(`decodePayerStatement(${String(LIMIT + 1)}-byte canonical JSON): ${code} in ${ms(dt)}`);
    expect(code).toBe('P13_RECORD_INVALID');
    expect(dt).toBeLessThan(1_000);
    // the same text as a string is not a statement object either
    expect(() => decodePayerStatement(canonicalize(over))).toThrow(P13Error);
  });

  it('exactly 64 KiB is refused too (extra key), and the largest VALID statement is far below the bound', () => {
    expect(() => decodePayerStatement(padded(LIMIT))).toThrow(P13Error);
    const valid = canonicalize(fx).length;
    log(`canonical size of a valid statement: ${String(valid)} bytes (bound ${String(LIMIT)}); every field has a fixed shape, so the bound is a defense in depth only`);
    expect(valid).toBeLessThan(LIMIT / 8);
    expect(() => decodePayerStatement(fx)).not.toThrow();
  });

  it('a 64 KiB + 1 byte value in a known field is refused, not truncated or accepted', () => {
    for (const key of ['assetDigest', 'recordId', 'ephemeralPubKey', 'viewTag', 'maxBufferWei', 'value']) {
      const base = canonicalize({ ...fx, [key]: '' }).length;
      const bad = { ...fx, [key]: '1'.repeat(LIMIT + 1 - base) };
      expect(() => decodePayerStatement(bad), key).toThrow(P13Error);
    }
  });
});
