// R2 regression tests for the W6 pass 2 findings on the adapter (GP-RAILGUN-01). Each test is named with its finding id
// and was written to fail on the R1 code, unless its comment says that it is a control.
import { bech32m } from '@scure/base';
import {
  SettlementGuard, SettlementError, createIntent, intentDigest, validateGuarantees, type JournalRecord, type Operation, type SettlementIntent,
} from '@ghostpay/settlement-provider';
import type { Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeRailgunAddress } from './address.js';
import { LOG_CHUNK_BLOCKS, MAX_LOG_QUERIES, MAX_LOG_RANGE_BLOCKS, SHIELD_TOPIC, readLogs } from './chain.js';
import { verifyDeployment } from './deployment.js';
import { TXT, guaranteeFor } from './disclosures.js';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { ChainLog, ChainReceipt } from './port.js';
import type { AuthorizeContext, RailgunProviderOptions, SealContext } from './provider.js';
import { applyReconciliation } from './recovery/index.js';
import {
  DEPOSITOR, EXIT, FakeChain, NOW, PAYEE_0ZK, PAYER_0ZK, PROXY, SUBMITTER, TOKEN, authorizeReviewed, capturedVerifier, eventLog, harness, lower, mutateTransact, prepare,
  receiptOf, spendReceipt, syntheticDeployment, transferProved, unshieldProved, type HarnessOptions,
} from './testkit.testutil.js';

const intent = (operation: Operation, amount: bigint, recipient: string, over: Partial<SettlementIntent> = {}): SettlementIntent => createIntent({
  providerId: 'railgun-v2', operation, submission: 'self-submission', chainId: 31337, asset: TOKEN, amount, recipient, createdAt: NOW, expiresAt: NOW + 600, ...over,
});
const deposit = (recipient = PAYER_0ZK) => intent('deposit', 1_000_000n, recipient);
const transfer = (recipient = PAYEE_0ZK) => intent('private-transfer', 250_000n, recipient);
const withdrawal = (recipient: string = EXIT) => intent('withdrawal', 100_000n, recipient);
const ctx: AuthorizeContext = { from: SUBMITTER };
const dctx: AuthorizeContext = { from: DEPOSITOR };
const transferHash = lower(CAPTURE.transfer.receipt.transactionHash);
const unshieldHash = lower(CAPTURE.unshield.receipt.transactionHash);
const shieldHash = lower(CAPTURE.shield.receipt.transactionHash);
const NULLIFIER = lower(CAPTURE.transfer.nullifiers[0] as string);
const h32 = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;

async function err(p: unknown): Promise<string> {
  try {
    await (typeof p === 'function' ? (p as () => unknown)() : p);
  } catch (e) {
    if (isRailgunError(e)) return `${e.code}/${e.reason}`;
    if (e instanceof SettlementError) return `${e.code}${'reason' in e ? `/${String((e as { reason: unknown }).reason)}` : ''}`;
    return `non-settlement:${String(e)}`;
  }
  return 'accepted';
}

/**
 * TEST-ONLY seal that binds the SealContext like the harness `testSealer` (tools/railgun-qualification port-testkit.mjs):
 * `open` refuses any other context. Not encryption.
 */
const ctxText = (c: SealContext): string => JSON.stringify([c.intentDigest, c.version, c.state]);
const seal = (plain: Uint8Array, c: SealContext): Promise<Uint8Array> => Promise.resolve(new TextEncoder().encode(JSON.stringify([ctxText(c), [...plain]])));
const open = (sealed: Uint8Array, c: SealContext): Promise<Uint8Array> => {
  const [text, plain] = JSON.parse(new TextDecoder().decode(sealed)) as [string, number[]];
  return text === ctxText(c) ? Promise.resolve(new Uint8Array(plain)) : Promise.reject(new Error('seal context does not match'));
};
const sealed = { seal, open } as const;

async function submitted(op: 'transfer' | 'withdrawal' | 'deposit', h: HarnessOptions = {}) {
  const s = await harness({ ...h, over: { ...sealed, ...h.over }, ...(op === 'withdrawal' ? { wallet: 'payee' as const } : {}) });
  const i = op === 'transfer' ? transfer() : op === 'withdrawal' ? withdrawal() : deposit();
  const out = await authorizeReviewed(s, i, op === 'deposit' ? dctx : ctx);
  return { ...s, i, d: await intentDigest(i), out };
}
const record = async (s: { readonly guard: SettlementGuard }, d: string): Promise<JournalRecord> => (await s.guard.records()).find((r) => r.intentDigest === d) as JournalRecord;

const foreignTx = (hash: Hex, input: Hex = '0x12345678', from: Hex = EXIT, to: Hex = PROXY) => ({ hash, from, to, input });
const OUTPUTS = transferProved().transaction.data;
const TRANSFER_COMMITMENTS = CAPTURE.transfer.outputs.map((o) => lower(o.commitment));

// ------------------------------------------------------------------------------------------------ one read of caller objects

describe('REG-01 / FV2-01 / W6-12: authorize uses one snapshot of the intent and the context', () => {
  const OTHER = '0x00000000000000000000000000000000000a11ce';
  it('REG-01 / FV2-01: an intent object changed while authorize awaits never pays the changed recipient', async () => {
    const s = await harness({ wallet: 'payee' });
    const reviewedIntent = withdrawal(OTHER);
    const reviewed = await prepare(s.provider, reviewedIntent);
    const mutable = { ...reviewedIntent };
    const pending = s.provider.authorize(mutable, { ...ctx, reviewed });
    mutable.recipient = EXIT;
    expect(await err(pending)).toBe('INVALID_INPUT/RECIPIENT_MISMATCH');
    expect((await s.journal.get(await intentDigest(reviewedIntent)))?.state).toBe('failed');
  });
  it('FV2-01 / W6-12: a Proxy intent is read once per field, so it cannot show the review another recipient', async () => {
    const s = await harness({ wallet: 'payee' });
    const reviewedIntent = withdrawal(OTHER);
    const reviewed = await prepare(s.provider, reviewedIntent);
    const reads: Record<string, number> = {};
    const lying = new Proxy({ ...reviewedIntent }, {
      get: (t, k) => {
        reads[String(k)] = (reads[String(k)] ?? 0) + 1;
        return k === 'recipient' && (reads['recipient'] ?? 0) > 1 ? EXIT : t[k as keyof SettlementIntent];
      },
    });
    expect(await err(s.provider.authorize(lying, { ...ctx, reviewed }))).toBe('INVALID_INPUT/RECIPIENT_MISMATCH');
    expect(Object.values(reads).every((n) => n === 1)).toBe(true);
  });
  it('REG-01: the authorize context is read once, before the first await', async () => {
    const s = await harness();
    const i = transfer();
    const reads: Record<string, number> = {};
    const plain: AuthorizeContext = { from: SUBMITTER, reviewed: await prepare(s.provider, i), acknowledged: [] };
    const counted = new Proxy(plain, {
      get: (t, k) => {
        reads[String(k)] = (reads[String(k)] ?? 0) + 1;
        return t[k as keyof AuthorizeContext];
      },
    });
    const pending = s.provider.authorize(i, counted);
    const before = { ...reads };
    expect((await pending).operation).toBe('private-transfer');
    expect(reads).toEqual(before);
    expect(Object.values(reads).every((n) => n === 1)).toBe(true);
  });
});

describe('W6-12: other caller objects', () => {
  it('W6-12: eligibility and balance queries, reconcile and abandon read each argument field once', async () => {
    const a = await submitted('deposit');
    a.chain.block += 5n;
    const counted = <T extends object>(o: T): { readonly q: T; readonly reads: Record<string, number> } => {
      const reads: Record<string, number> = {};
      return { reads, q: new Proxy(o, { get: (t, k) => {
        reads[String(k)] = (reads[String(k)] ?? 0) + 1;
        return t[k as keyof T];
      } }) };
    };
    const e = counted({ chainId: 31337, asset: TOKEN, amount: 5n });
    await a.provider.checkEligibility?.(e.q);
    const b = counted({ chainId: 31337, asset: TOKEN });
    await a.provider.readBalance?.(b.q);
    const r = counted({ intentDigest: a.d });
    await a.provider.reconcile(r.q);
    const g = counted({ intentDigest: a.d, userAcknowledged: true as const });
    await a.provider.abandon(g.q);
    for (const x of [e, b, r, g]) expect(Object.values(x.reads).every((n) => n === 1)).toBe(true);
    expect(await err(a.provider.authorize(deposit(), null as never))).toBe('INVALID_INPUT');
    expect(await err(a.provider.reconcile(null as never))).toBe('INVALID_INPUT');
  });
});

describe('REG-07 / R1-VERIFIER-KAT / W6-CRYPTO-03: options are read once, at construction', () => {
  const tampered = () => {
    const p = transferProved();
    const data = mutateTransact(p.transaction.data, (t) => ({ ...t, proof: { ...t.proof, a: t.proof.c, c: t.proof.a } }));
    return { ...p, transaction: { ...p.transaction, data } };
  };
  it('REG-07: a verifier, seal or approval swapped on the options object after construction is not used', async () => {
    const s = await harness({ portOver: { proveTransfer: () => Promise.resolve(tampered()) } });
    const live = { ...s.options } as { -readonly [K in keyof RailgunProviderOptions]: RailgunProviderOptions[K] };
    const { createRailgunSettlementProvider } = await import('./provider.js');
    const provider = await createRailgunSettlementProvider(live);
    live.verifier = () => Promise.resolve(true);
    live.seal = () => Promise.reject(new Error('swapped'));
    expect(await err(authorizeReviewed({ ...s, provider }, transfer(), ctx))).toBe('INVALID_INPUT/PROOF_INVALID');
    const off = await createRailgunSettlementProvider({ ...s.options, approval: undefined as never });
    const enabling = { ...s.options } as { approval?: unknown };
    delete enabling.approval;
    const later = await createRailgunSettlementProvider(enabling as RailgunProviderOptions);
    enabling.approval = s.options.approval;
    expect(await err(authorizeReviewed({ ...s, provider: off }, transfer(), ctx))).toBe('PROVIDER_DISABLED');
    expect(await err(authorizeReviewed({ ...s, provider: later }, transfer(), ctx))).toBe('PROVIDER_DISABLED');
  });
  it('REG-07: a Proxy options object is read once per option, so it cannot answer the known-answer test and then swap', async () => {
    const s = await harness({ portOver: { proveTransfer: () => Promise.resolve(tampered()) } });
    const reads: Record<string, number> = {};
    const opts = new Proxy({ ...s.options }, {
      get: (t, k) => {
        reads[String(k)] = (reads[String(k)] ?? 0) + 1;
        return k === 'verifier' && (reads['verifier'] ?? 0) > 1 ? () => Promise.resolve(true) : t[k as keyof RailgunProviderOptions];
      },
    });
    const { createRailgunSettlementProvider } = await import('./provider.js');
    const provider = await createRailgunSettlementProvider(opts);
    expect(await err(authorizeReviewed({ ...s, provider }, transfer(), ctx))).toBe('INVALID_INPUT/PROOF_INVALID');
    expect(Object.entries(reads).filter(([, n]) => n > 1)).toEqual([]);
  });
  it('REG-07: seal, open and clock must be functions; port, reader and journal objects', async () => {
    for (const k of ['seal', 'open', 'port', 'reader', 'journal'] as const) expect(await err(harness({ over: { [k]: undefined as never } }))).toBe('INVALID_INPUT');
    expect(await err(harness({ over: { clock: 5 as never } }))).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------ duplicate and retry rules

/** `address` re-encoded for one EVM chain (engine 9.9.1 bech32.js layout; the same keys, another string). */
function forChain(address: string, chainId: number): string {
  const data = bech32m.fromWords(bech32m.decode(address as `0zk1${string}`, 127).words);
  const net = new Uint8Array(8);
  new DataView(net.buffer).setBigUint64(0, BigInt(chainId));
  const xor = new TextEncoder().encode('railgun');
  data.set(net.map((b, i) => (i < xor.length ? b ^ (xor[i] as number) : b)), 33);
  return bech32m.encode('0zk', bech32m.toWords(data), 127);
}

describe('REG-02 / R1-CONTENT-KEY-GUARD: retry exclusivity keys on the decoded recipient', () => {
  it('REG-02: the same payee encoded for one chain is the same payment: a retry over other notes is refused', async () => {
    const alias = forChain(PAYEE_0ZK, 31337);
    expect(alias).not.toBe(PAYEE_0ZK);
    expect(decodeRailgunAddress(alias)).toMatchObject({ masterPublicKey: decodeRailgunAddress(PAYEE_0ZK).masterPublicKey, chain: { type: 0, id: 31337 } });
    const a = await submitted('transfer');
    a.chain.block += 5n;
    await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
    const p = transferProved();
    const otherNotes = { ...p, nullifiers: [h32(2)], transaction: { ...p.transaction, data: mutateTransact(p.transaction.data, (t) => ({ ...t, nullifiers: [h32(2)] })) } };
    let armed = false;
    const verifier: RailgunProviderOptions['verifier'] = (vk, sig, pr) => (armed ? Promise.resolve(true) : capturedVerifier(vk, sig, pr));
    const retry = await harness({ chain: a.chain, journal: a.journal, over: { ...sealed, verifier }, portOver: { proveTransfer: () => Promise.resolve(otherNotes) } });
    armed = true;
    expect(await err(authorizeReviewed(retry, transfer(alias), ctx))).toBe('RECONCILIATION_REQUIRED/RETRY_NOT_EXCLUSIVE');
  });
  it('REG-02: a deposit to the re-encoded address of a confirmed deposit is a repeat of the same payment', async () => {
    const a = await submitted('deposit');
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).status).toBe('confirmed');
    expect(await err(authorizeReviewed(a, deposit(forChain(PAYER_0ZK, 31337)), dctx))).toBe('DUPLICATE_AUTHORIZATION/REPEAT_PAYMENT');
  });
});

describe('REG-09 / R1-CONTENT-KEY-GUARD: an identical payment after confirmation', () => {
  it('REG-09: refused with REPEAT_PAYMENT by default, accepted with repeatPayment: true, never while the first is pending', async () => {
    const a = await submitted('deposit');
    expect(await err(authorizeReviewed(a, deposit(), { ...dctx, repeatPayment: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash });
    expect(await err(authorizeReviewed(a, deposit(), dctx))).toBe('DUPLICATE_AUTHORIZATION/REPEAT_PAYMENT');
    expect(await err(authorizeReviewed(a, deposit(), { ...dctx, repeatPayment: 'yes' as never }))).toBe('INVALID_INPUT');
    expect((await authorizeReviewed(a, deposit(), { ...dctx, repeatPayment: true })).operation).toBe('deposit');
  });
});

// ------------------------------------------------------------------------------------------------ sealed payloads

describe('REG-04 / REG-04b: journal moves outside the provider keep payloads readable (context-binding seal)', () => {
  const rec = (intentDigestValue: string, outcome: 'confirmed' | 'included') => ({
    intentDigest: intentDigestValue, chainId: 31337, outcome, recommendedState: outcome, action: 'none', evidence: 'receipt', includedBlock: 5,
  }) as never;
  it('REG-04: after a restore outcome is applied, reconcile, recoveryBindings and a new spend still work', async () => {
    const a = await submitted('withdrawal');
    const done = await applyReconciliation(a.guard, await record(a, a.d), rec(a.d, 'confirmed'));
    expect(done).toMatchObject({ state: 'confirmed', version: 6 });
    expect((await a.provider.recoveryBindings()).journal).toHaveLength(1);
    expect((await a.provider.reconcile({ intentDigest: a.d })).status).toBe('confirmed');
    const next = await harness({ chain: a.chain, journal: a.journal, over: sealed });
    expect((await authorizeReviewed(next, transfer(), ctx)).operation).toBe('private-transfer');
  });
  it('REG-04: a single applied step (included) stays reconcilable', async () => {
    const a = await submitted('withdrawal');
    await applyReconciliation(a.guard, await record(a, a.d), rec(a.d, 'included'));
    a.chain.receipts.set(unshieldHash, receiptOf(CAPTURE.unshield));
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash })).toMatchObject({ status: 'confirmed', feeCheck: 'match' });
  });
  it('REG-04b: releasing a confirmed record keeps recoveryBindings and spends working', async () => {
    const a = await submitted('withdrawal');
    a.chain.receipts.set(unshieldHash, receiptOf(CAPTURE.unshield));
    await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash });
    await a.guard.release(a.d, (await record(a, a.d)).version);
    expect((await a.provider.recoveryBindings()).ownActivity).toEqual({ firstBlock: CAPTURE.unshield.receipt.blockNumber, lastBlock: CAPTURE.unshield.receipt.blockNumber });
    const next = await harness({ chain: a.chain, journal: a.journal, over: sealed });
    expect((await authorizeReviewed(next, transfer(), ctx)).operation).toBe('private-transfer');
  });
  it('REG-04: a record left unreadable by the R1 code (payload kept, no sealedFor) is opened with its earlier context', async () => {
    const a = await submitted('withdrawal');
    const cur = await record(a, a.d);
    await a.journal.compareAndSet(a.d, cur.version, { ...cur, version: cur.version + 1, state: 'included' });
    await a.journal.compareAndSet(a.d, cur.version + 1, { ...cur, version: cur.version + 2, state: 'confirmed' });
    expect((await a.provider.reconcile({ intentDigest: a.d })).status).toBe('confirmed');
    expect((await a.provider.recoveryBindings()).unreadable).toEqual([]);
  });
  it('RG-INFO-01 / REG-04: a payload moved to another record, or one sealed before submission, still does not open', async () => {
    const a = await submitted('withdrawal');
    const cur = await record(a, a.d);
    const other = `sha256:${'5'.repeat(64)}`;
    await a.journal.putIfAbsent({ ...cur, intentDigest: other });
    expect(await err(a.provider.reconcile({ intentDigest: other }))).toBe('INVALID_INPUT');
    // The write-ahead stub of the same record, presented as if a later write had kept it.
    const stub = await seal(new TextEncoder().encode(JSON.stringify({ v: 2, op: 'withdrawal', tree: 0, nullifiers: [], npk: null, txKeccak: [], submittedAtBlock: null, submitter: null, expected: null, feeCheck: null })),
      { intentDigest: a.d, version: 1, state: 'authorized' });
    await a.journal.compareAndSet(a.d, cur.version, { ...cur, version: cur.version + 1, payload: stub, sealedFor: { version: 1, state: 'authorized' } });
    expect(await err(a.provider.reconcile({ intentDigest: a.d }))).toBe('INVALID_INPUT');
  });
  it('REG-04: one unreadable record does not brick recoveryBindings; an open one keeps the spend gate closed', async () => {
    const a = await submitted('withdrawal');
    const cur = await record(a, a.d);
    const garbage = new Uint8Array([1, 2, 3]);
    await a.journal.compareAndSet(a.d, cur.version, { ...cur, version: cur.version + 1, payload: garbage });
    const b = await a.provider.recoveryBindings();
    expect(b.unreadable).toEqual([a.d]);
    expect(b.intents).toEqual([expect.objectContaining({ intentDigest: a.d, state: 'submitted', txHash: null, nullifiers: [], npk: null })]);
    expect(await err(a.provider.reconcile({ intentDigest: a.d }))).toBe('INVALID_INPUT');
    const next = await harness({ chain: a.chain, journal: a.journal, over: sealed });
    expect(await err(authorizeReviewed(next, transfer(), ctx))).toMatch(/^(RECONCILIATION_REQUIRED|RECOVERY_SAFEGUARD_UNMET)\//);
    // A confirmed record has nothing left to protect: it is counted and listed, not exported as an intent.
    await a.journal.compareAndSet(a.d, cur.version + 1, { ...cur, version: cur.version + 2, state: 'confirmed', payload: garbage });
    expect(await a.provider.recoveryBindings()).toMatchObject({ unreadable: [a.d], intents: [], journalRecordCount: 1, ownActivity: null });
    expect((await authorizeReviewed(next, transfer(), ctx)).operation).toBe('private-transfer');
  });
  it('REG-04 / REG-4: the evidence of an unreadable open record is taken from the previous inventory', async () => {
    const a = await submitted('withdrawal');
    const previous = (await (a.options.recoveryState as NonNullable<RailgunProviderOptions['recoveryState']>)()).inventory;
    const before = await a.provider.recoveryBindings();
    const cur = await record(a, a.d);
    await a.journal.compareAndSet(a.d, cur.version, { ...cur, version: cur.version + 1, payload: new Uint8Array([1, 2, 3]) });
    const b = await a.provider.recoveryBindings({ previous });
    expect(b.unreadable).toEqual([a.d]);
    expect(b.intents).toEqual(before.intents);
    expect(b.intents[0]?.nullifiers).toHaveLength(1);
    // Only a verified inventory of this wallet is evidence.
    expect(await err(a.provider.recoveryBindings({ previous: { ...previous } }))).toBe('INVALID_INPUT');
    const other = await harness({ over: sealed });
    expect(await err(a.provider.recoveryBindings({ previous: (await (other.options.recoveryState as NonNullable<RailgunProviderOptions['recoveryState']>)()).inventory }))).toBe('INVALID_INPUT');
  });
  it('REG-04: a locked or failing sealer is reported, never exported as unreadable records', async () => {
    let locked = false;
    const lockable = { seal, open: (b: Uint8Array, c: SealContext) => (locked ? Promise.reject(new Error('locked')) : open(b, c)) };
    const a = await submitted('withdrawal', { over: lockable });
    locked = true;
    expect(await err(a.provider.recoveryBindings())).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
    locked = false;
    expect((await a.provider.recoveryBindings()).intents[0]?.nullifiers).toHaveLength(1);
  });
  it('REG-04: a pre-submission record can be abandoned even when its payload is unreadable (nothing was sent)', async () => {
    const s = await harness({ over: sealed });
    const d = `sha256:${'6'.repeat(64)}`;
    await s.guard.acquire(d, new Uint8Array([9]));
    expect(await s.provider.abandon({ intentDigest: d, userAcknowledged: true })).toMatchObject({ status: 'abandoned', state: 'abandoned' });
  });
});

// ------------------------------------------------------------------------------------------------ REG-03: spent elsewhere

describe('REG-03: an attempt whose notes another transaction spent can be closed with chain evidence', () => {
  const abandoned = async (h: HarnessOptions = {}) => {
    const a = await submitted('transfer', h);
    a.chain.block += 5n;
    await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
    return a;
  };
  const T = h32(0xb0b);
  it('REG-03: another own payment that spent the note closes the old attempt, and the payment can be made again', async () => {
    const a = await abandoned();
    // B: a different payment (withdrawal) over the same note, from the same journal.
    const p = unshieldProved();
    const data = mutateTransact(p.transaction.data, (t) => ({ ...t, nullifiers: [NULLIFIER] }));
    let armed = false;
    const verifier: RailgunProviderOptions['verifier'] = (vk, sig, pr) => (armed ? Promise.resolve(true) : capturedVerifier(vk, sig, pr));
    const b = await harness({ chain: a.chain, journal: a.journal, wallet: 'payee', over: { ...sealed, verifier }, portOver: { proveUnshield: () => Promise.resolve({ ...p, nullifiers: [NULLIFIER], transaction: { ...p.transaction, data } }) } });
    armed = true;
    const i = withdrawal();
    await authorizeReviewed(b, i, ctx);
    const rc = receiptOf(CAPTURE.unshield);
    const nullified = eventLog('Nullified', [0, [NULLIFIER]]);
    a.chain.receipts.set(unshieldHash, { ...rc, blockNumber: a.chain.block, logs: rc.logs.map((l) => (l.topics[0] === nullified.topics[0] ? nullified : l)) });
    a.chain.txs.set(unshieldHash, foreignTx(unshieldHash, data, SUBMITTER));
    a.chain.spent.add(`0:${NULLIFIER}`);
    expect((await b.provider.reconcile({ intentDigest: await intentDigest(i), txHash: unshieldHash })).status).toBe('confirmed');
    expect(await err(authorizeReviewed(await harness({ chain: a.chain, journal: a.journal, over: sealed }), transfer(), ctx))).toBe('RECONCILIATION_REQUIRED/NULLIFIER_SPENT');
    a.chain.down.add('getLogs');
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'failed', state: 'failed', evidence: 'nullifier-spent', abandonable: false });
    a.chain.spent.clear(); // the fake engine only has one proof to offer: free its note again
    const again = await harness({ chain: a.chain, journal: a.journal, over: sealed });
    expect((await authorizeReviewed(again, transfer(), ctx)).operation).toBe('private-transfer');
  });
  it('REG-03: a spender unknown to the journal is found from the Nullified logs, or taken from the given hash', async () => {
    for (const given of [false, true]) {
      for (const [sets, notes] of [[[[NULLIFIER, h32(7)]], []], [[[NULLIFIER]], [h32(8), h32(9)]]] as const) {
        const a = await abandoned();
        a.chain.receipts.set(T, spendReceipt(T, a.chain.block, sets, notes));
        a.chain.txs.set(T, foreignTx(T));
        expect((await a.provider.reconcile({ intentDigest: a.d })).status).toBe('abandoned'); // the chain does not report the note as spent
        a.chain.spent.add(`0:${NULLIFIER}`);
        if (given) a.chain.down.add('getLogs');
        expect(await a.provider.reconcile({ intentDigest: a.d, ...(given ? { txHash: T } : {}) })).toMatchObject({ status: 'failed', state: 'failed', evidence: 'nullifier-spent' });
      }
    }
  });
  it('REG-03: nothing is closed before the spender is final, on a revert, in another tree, or without evidence of the outputs', async () => {
    const stays = { status: 'needs-scan', evidence: 'nullifier-spent', state: 'abandoned' };
    const a = await abandoned({ over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.spent.add(`0:${NULLIFIER}`);
    const superseding = spendReceipt(T, a.chain.block, [[NULLIFIER]], [h32(8)]);
    a.chain.receipts.set(T, superseding);
    a.chain.txs.set(T, foreignTx(T));
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject(stays);
    a.chain.block += 2n;
    a.chain.receipts.set(T, { ...superseding, status: 'reverted' });
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: T })).toMatchObject(stays);
    a.chain.receipts.set(T, spendReceipt(T, superseding.blockNumber, [[NULLIFIER]], [h32(8)], 1));
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: T })).toMatchObject(stays);
    // Same input notes and only part of our outputs: neither our proof nor clearly another one.
    a.chain.receipts.set(T, spendReceipt(T, superseding.blockNumber, [[NULLIFIER]], [TRANSFER_COMMITMENTS[0] as Hex]));
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: T })).toMatchObject(stays);
    a.chain.receipts.set(T, superseding);
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'failed', state: 'failed' });
  });
  it('REG-03: a payload without recorded outputs is not closed by a spender of exactly the same notes', async () => {
    const a = await abandoned();
    const cur = await record(a, a.d);
    const p = JSON.parse(new TextDecoder().decode(await open(cur.payload, { intentDigest: a.d, version: cur.version, state: cur.state }))) as Record<string, unknown>;
    expect(p['commitments']).toEqual(TRANSFER_COMMITMENTS);
    delete p['commitments'];
    const older = await seal(new TextEncoder().encode(JSON.stringify(p)), { intentDigest: a.d, version: cur.version + 1, state: cur.state });
    await a.journal.compareAndSet(a.d, cur.version, { ...cur, version: cur.version + 1, payload: older });
    a.chain.spent.add(`0:${NULLIFIER}`);
    a.chain.receipts.set(T, spendReceipt(T, a.chain.block, [[NULLIFIER]], [h32(8)]));
    a.chain.txs.set(T, foreignTx(T));
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'needs-scan', evidence: 'nullifier-spent' });
    a.chain.receipts.set(T, spendReceipt(T, a.chain.block, [[NULLIFIER, h32(7)]], [h32(8)]));
    expect((await a.provider.reconcile({ intentDigest: a.d })).status).toBe('failed');
  });
  it('REG-03: our own proof landed through another sender or a wrapper contract counts as this payment', async () => {
    for (const to of [PROXY, EXIT]) {
      const a = await abandoned();
      a.chain.spent.add(`0:${NULLIFIER}`);
      a.chain.receipts.set(T, { ...spendReceipt(T, a.chain.block, [[NULLIFIER]], TRANSFER_COMMITMENTS), to });
      a.chain.txs.set(T, foreignTx(T, to === PROXY ? OUTPUTS : '0xdeadbeef', DEPOSITOR, to));
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed', evidence: 'receipt' });
    }
  });
  it('REG-03 / REG-05: a payment landed by another sender confirms from its recorded hash, and a reorg of it can be abandoned', async () => {
    const landedByOther = async () => {
      const a = await submitted('transfer', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
      a.chain.spent.add(`0:${NULLIFIER}`);
      const rc = spendReceipt(T, a.chain.block, [[NULLIFIER]], TRANSFER_COMMITMENTS);
      a.chain.receipts.set(T, rc);
      a.chain.txs.set(T, foreignTx(T, OUTPUTS, DEPOSITOR));
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'included', state: 'included' });
      a.chain.block += 5n;
      return { ...a, rc };
    };
    const kept = await landedByOther();
    kept.chain.down.add('getLogs');
    expect(await kept.provider.reconcile({ intentDigest: kept.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
    const reorged = await landedByOther();
    reorged.chain.spent.clear();
    expect(await reorged.provider.reconcile({ intentDigest: reorged.d })).toMatchObject({ status: 'needs-scan', state: 'included', evidence: 'receipt-not-bound' }); // contradictory RPC
    reorged.chain.receipts.set(T, { ...reorged.rc, status: 'reverted', logs: [] });
    expect(await reorged.provider.reconcile({ intentDigest: reorged.d })).toMatchObject({ status: 'pending', state: 'submitted', abandonable: true });
    expect(await reorged.provider.abandon({ intentDigest: reorged.d, userAcknowledged: true })).toMatchObject({ status: 'abandoned', state: 'abandoned' });
  });
  it('REG-03: an unshield without change is told apart by its Unshield event', async () => {
    const setup = async () => {
      const a = await submitted('withdrawal');
      const cur = await record(a, a.d);
      const p = JSON.parse(new TextDecoder().decode(await open(cur.payload, { intentDigest: a.d, version: cur.version, state: cur.state }))) as Record<string, unknown>;
      expect(p['commitments']).toEqual(CAPTURE.unshield.outputs.map((o) => lower(o.commitment)));
      const noChange = await seal(new TextEncoder().encode(JSON.stringify({ ...p, commitments: [] })), { intentDigest: a.d, version: cur.version + 1, state: cur.state });
      await a.journal.compareAndSet(a.d, cur.version, { ...cur, version: cur.version + 1, payload: noChange });
      for (const n of CAPTURE.unshield.nullifiers) a.chain.spent.add(`0:${lower(n)}`);
      a.chain.block += 5n;
      a.chain.txs.set(T, foreignTx(T));
      return a;
    };
    const rc = { ...receiptOf(CAPTURE.unshield), transactionHash: T };
    const paid = await setup();
    paid.chain.receipts.set(T, { ...rc, blockNumber: paid.chain.block });
    expect(await paid.provider.reconcile({ intentDigest: paid.d })).toMatchObject({ status: 'confirmed', feeCheck: 'match' });
    const elsewhere = await setup();
    elsewhere.chain.receipts.set(T, spendReceipt(T, elsewhere.chain.block, [CAPTURE.unshield.nullifiers.map(lower)], [h32(8)]));
    expect(await elsewhere.provider.reconcile({ intentDigest: elsewhere.d })).toMatchObject({ status: 'failed', state: 'failed' });
  });
  it('REG-03: a spender beyond the log window is reached with searchFromBlock', async () => {
    const a = await abandoned();
    a.chain.spent.add(`0:${NULLIFIER}`);
    const at = a.chain.block + MAX_LOG_RANGE_BLOCKS + 10n;
    a.chain.receipts.set(T, spendReceipt(T, at, [[NULLIFIER]], [h32(8)]));
    a.chain.txs.set(T, foreignTx(T));
    a.chain.block = at + 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'needs-scan', evidence: 'nullifier-spent' });
    for (const bad of [-1, 1.5, '5']) expect(await err(a.provider.reconcile({ intentDigest: a.d, searchFromBlock: bad as never }))).toBe('INVALID_INPUT');
    expect(await a.provider.reconcile({ intentDigest: a.d, searchFromBlock: Number(at) - 5 })).toMatchObject({ status: 'failed', state: 'failed' });
  });
});

// ------------------------------------------------------------------------------------------------ REG-05 / FV2-03

describe('REG-05 / FV2-03: reconcile uses the recorded hash and never keeps a stale included state', () => {
  const deep = { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } };
  it('REG-05: an included deposit and an included spend confirm without a hash, also past the log window', async () => {
    for (const op of ['deposit', 'withdrawal'] as const) {
      const a = await submitted(op, deep);
      const [hash, cap] = op === 'deposit' ? [shieldHash, CAPTURE.shield] : [unshieldHash, CAPTURE.unshield];
      a.chain.receipts.set(hash, { ...receiptOf(cap), blockNumber: a.chain.block });
      expect((await a.provider.reconcile({ intentDigest: a.d, txHash: hash })).state).toBe('included');
      a.chain.block += MAX_LOG_RANGE_BLOCKS + 5n;
      for (const n of op === 'withdrawal' ? CAPTURE.unshield.nullifiers : []) a.chain.spent.add(`0:${lower(n)}`);
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
    }
  });
  it('REG-05: a wrong given hash does not move an included record back', async () => {
    const a = await submitted('deposit', deep);
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block });
    await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash });
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: h32(99) })).toMatchObject({ status: 'included', state: 'included' });
  });
  it('REG-05: an included deposit whose recorded receipt is gone steps back, whether or not the caller names that hash', async () => {
    for (const named of [false, true]) {
      const a = await submitted('deposit', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
      const sentAt = a.chain.block;
      a.chain.block = BigInt(CAPTURE.shield.receipt.blockNumber);
      a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
      expect((await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).state).toBe('included');
      a.chain.receipts.clear();
      a.chain.block = sentAt + MAX_LOG_RANGE_BLOCKS + 100n; // past the search window from the submission block
      expect(await a.provider.reconcile({ intentDigest: a.d, ...(named ? { txHash: shieldHash } : {}) })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'log-range-too-large', abandonable: false });
    }
  });
  it('W6-03 / REG-05: a hash that is not this deposit is answered as such; the search runs when no hash is named', async () => {
    const a = await submitted('deposit');
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block });
    const approve = h32(0xaa);
    a.chain.receipts.set(approve, { ...receiptOf(CAPTURE.shield), transactionHash: approve, blockNumber: a.chain.block, to: TOKEN, logs: [] });
    a.chain.txs.set(approve, foreignTx(approve, '0x095ea7b3', DEPOSITOR, TOKEN));
    a.chain.block += 3n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: approve })).toMatchObject({ status: 'needs-scan', evidence: 'receipt-not-bound', state: 'submitted' });
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
  });
  it('REG-05: an included record without a recorded hash keeps its state when the search cannot cover the range', async () => {
    const a = await submitted('deposit');
    const cur = await record(a, a.d);
    await a.guard.advanceTo(a.d, cur.version, 'included', cur.payload, { reconciled: true });
    a.chain.block += MAX_LOG_RANGE_BLOCKS + 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'needs-scan', state: 'included', evidence: 'log-range-too-large', abandonable: false });
  });
  it('FV2-03: an included spend whose receipt re-reads as reverted (reorg) steps back to submitted and can be abandoned', async () => {
    const a = await submitted('transfer', deep);
    a.chain.receipts.set(transferHash, { ...receiptOf(CAPTURE.transfer), blockNumber: a.chain.block });
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).state).toBe('included');
    a.chain.receipts.set(transferHash, { ...receiptOf(CAPTURE.transfer, 'reverted'), blockNumber: a.chain.block + 1n });
    a.chain.block += 20n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'reverted-replayable', abandonable: true });
    expect((await a.provider.recoveryBindings()).intents[0]?.includedBlock).toBeNull();
    expect(await a.provider.abandon({ intentDigest: a.d, txHashes: [transferHash], userAcknowledged: true })).toMatchObject({ status: 'abandoned', evidence: 'reverted-replayable' });
  });
});

// ------------------------------------------------------------------------------------------------ REG-06 / REG-08 / REG-08b

describe('REG-06 / R1-ABANDON-SCAN: a third-party shield to the same note key does not wedge a deposit', () => {
  const dust = (chain: FakeChain, block: bigint, hash = h32(0xd057)): void => {
    chain.receipts.set(hash, { ...receiptOf(CAPTURE.shield), transactionHash: hash, blockNumber: block });
    chain.txs.set(hash, foreignTx(hash, '0x11112222'));
  };
  it('REG-06: the reconcile without a hash skips unbound shields and finds the own one', async () => {
    const a = await submitted('deposit');
    dust(a.chain, a.chain.block);
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block + 1n });
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
  });
  it('REG-06: a dropped deposit can be abandoned although a third party shielded to its note key', async () => {
    const a = await submitted('deposit');
    dust(a.chain, a.chain.block + 1n);
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', evidence: 'no-receipt', abandonable: true });
    expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true })).status).toBe('abandoned');
  });
  it('REG-06: an own Shield log whose receipt the RPC does not return is not "no receipt"', async () => {
    const a = await submitted('deposit');
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block + 1n });
    a.chain.block += 5n;
    a.chain.getTransactionReceipt = () => Promise.resolve(null);
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
  });
  it('REG-06: more unbound candidates than the lookup limit is "not searched", never "not found"', async () => {
    const a = await submitted('deposit');
    for (let n = 0; n < 257; n++) dust(a.chain, a.chain.block + 1n, h32(0x10000 + n));
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
  });
});

describe('REG-08 / REG-08b / R1-ABANDON-SCAN: the deposit search is bounded and never a dead end', () => {
  it('REG-08: an unsent deposit older than the log window can be abandoned with an explicit extra acknowledgement', async () => {
    const a = await submitted('deposit');
    a.chain.block += MAX_LOG_RANGE_BLOCKS + 5n;
    // A hash that was never broadcast must not make the plain abandon look possible.
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: h32(5) })).toMatchObject({ evidence: 'log-range-too-large', abandonable: false });
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeUnsearched: 'yes' as never }))).toBe('INVALID_INPUT');
    expect(await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeUnsearched: true })).toMatchObject({ status: 'abandoned', evidence: 'log-range-too-large' });
    expect((await a.guard.open())[0]?.interruption.action).toBe('watch-late-inclusion');
    expect((await authorizeReviewed(a, deposit(), dctx)).operation).toBe('deposit');
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block });
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).status).toBe('confirmed');
  });
  it('REG-08: the first window after submission is still searched: an own shield in it refuses the acknowledged abandon', async () => {
    const a = await submitted('deposit');
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block + 3n });
    a.chain.block += MAX_LOG_RANGE_BLOCKS + 5n;
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED');
    expect((await a.provider.reconcile({ intentDigest: a.d })).status).toBe('confirmed');
  });
  it('REG-08: an RPC that has no logs for the range blocks the plain abandon only; the acknowledgement never replaces other evidence', async () => {
    const a = await submitted('deposit');
    a.chain.down.add('getLogs');
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED'); // not deep enough
    a.chain.block += 5n;
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [shieldHash], userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.receipts.clear();
    expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeUnsearched: true })).status).toBe('abandoned');
    const t = await submitted('transfer');
    t.chain.block += 5n;
    t.chain.spent.add(`0:${NULLIFIER}`);
    expect(await err(t.provider.abandon({ intentDigest: t.d, userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED');
  });

  const spam = (chain: FakeChain, perBlock: number, from: bigint, to: bigint, limit = Number.POSITIVE_INFINITY): void => {
    const log = receiptOf(CAPTURE.transfer).logs[0] as ChainReceipt['logs'][number];
    const base = chain.getLogs.bind(chain);
    chain.getLogs = async (q) => {
      if (Number(q.toBlock - q.fromBlock) + 1 > limit) throw new Error('block range too wide');
      const own = await base(q);
      const out: ChainLog[] = [];
      for (let b = q.fromBlock > from ? q.fromBlock : from; b <= q.toBlock && b <= to; b++) for (let n = 0; n < perBlock; n++) out.push({ ...log, address: PROXY, blockNumber: b, transactionHash: h32(Number(b)) });
      return [...out, ...own];
    };
  };
  it('REG-08b: a chunk with more than 10,000 logs is split; reconcile and abandon still work', async () => {
    const a = await submitted('deposit');
    const start = a.chain.block;
    a.chain.block += LOG_CHUNK_BLOCKS;
    spam(a.chain, 11, start + 100n, start + 1_100n);
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ evidence: 'no-receipt', abandonable: true });
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: start + 600n });
    expect((await a.provider.reconcile({ intentDigest: a.d })).status).toBe('confirmed');
  });
  it('REG-08b: an RPC with a smaller range limit is served by splitting; one dense block or too many queries ends the search', async () => {
    const c = new FakeChain();
    c.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    spam(c, 0, 0n, 0n, 1_000);
    expect((await readLogs(c, PROXY, 0n, 9_999n, SHIELD_TOPIC))?.map((l) => l.transactionHash)).toEqual([shieldHash]);
    const dense = new FakeChain();
    spam(dense, 10_001, 7n, 7n);
    expect(await readLogs(dense, PROXY, 0n, 100n)).toBeNull();
    const narrow = new FakeChain();
    spam(narrow, 0, 0n, 0n, 10);
    expect(await readLogs(narrow, PROXY, 0n, 49_999n)).toBeNull();
    expect(narrow.logQueries.length).toBeLessThanOrEqual(MAX_LOG_QUERIES);
    const down = new FakeChain();
    down.down.add('getLogs');
    expect(await err(readLogs(down, PROXY, 0n, 49_999n))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    expect(down.logQueries.length).toBeLessThan(20);
  });
});

// ------------------------------------------------------------------------------------------------ REG-4

describe('REG-4: an inventory carried forward keeps the evidence of a lost journal', () => {
  it('REG-4: after the journal is wiped and a deposit confirms, the spend gate still refuses (control for the README rule)', async () => {
    const a = await submitted('transfer');
    const vault = (await (a.options.recoveryState as NonNullable<RailgunProviderOptions['recoveryState']>)()).inventory;
    expect(vault.intents.map((i) => i.intentDigest)).toEqual([a.d]);
    const fresh = await harness({ chain: a.chain, over: sealed, previousInventory: vault });
    expect(await err(authorizeReviewed(fresh, transfer(), ctx))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    const i = deposit();
    await authorizeReviewed(fresh, i, dctx);
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect((await fresh.provider.reconcile({ intentDigest: await intentDigest(i), txHash: shieldHash })).status).toBe('confirmed');
    expect(await err(authorizeReviewed(fresh, transfer(), ctx))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
  });
});

// ------------------------------------------------------------------------------------------------ DOC-1..DOC-4

describe('DOC-1 / DOC-2 / DOC-3 / DOC-4: provenance, fee block and disclosures', () => {
  it('DOC-1: the descriptor says what the 36bcf5ed reference covers and names the deployment provenance', async () => {
    const { provider } = await harness();
    const lines = provider.descriptor.provenance;
    expect(lines).toEqual(expect.arrayContaining([...provider.deployment.provenance]));
    expect(lines.filter((l) => l.includes('36bcf5ed'))).toEqual([expect.stringMatching(/^adapter ABI and checks transcribed from Railgun-Privacy\/contract @36bcf5ed; the deployed implementation is named by the deployment/)]);
  });
  it('DOC-2: the block a fee is labelled with is never later than the block the fee was read at', async () => {
    const c = new FakeChain();
    const call = c.call.bind(c);
    let feeReadAt = 0n;
    c.call = (r) => {
      feeReadAt = c.block;
      c.block += 1n;
      return call(r);
    };
    const start = c.block;
    const check = await verifyDeployment(c, syntheticDeployment());
    expect(feeReadAt).toBeGreaterThanOrEqual(start);
    expect(check.blockNumber).toBe(start);
  });
  it('DOC-3: the RPC provider is listed with everything it learns before submission', () => {
    const rpc = (op: Operation, mode: 'self-submission' | 'relayed-submission' = 'self-submission') =>
      validateGuarantees(guaranteeFor(op, mode, true)).visibleTo.find((v) => v.party === 'rpc-provider')?.items ?? [];
    expect(rpc('deposit')).toEqual(expect.arrayContaining(['sender-public-address', 'amount', 'asset', 'fee-amount', 'ip-address']));
    expect(rpc('withdrawal')).toEqual(expect.arrayContaining(['sender-public-address', 'recipient-public-address', 'amount', 'asset', 'fee-amount']));
    expect(rpc('private-transfer')).toEqual(expect.arrayContaining(['sender-public-address', 'asset']));
    expect(rpc('private-transfer')).not.toContain('amount');
    expect(rpc('private-transfer', 'relayed-submission')).not.toContain('sender-public-address');
    expect(TXT.rpc).toMatch(/gas estimate/);
    expect(TXT.rpc).toMatch(/nullifiers/);
  });
  it('DOC-4: the payee of a self-submitted private transfer can learn the payer public address', () => {
    const items = (mode: 'self-submission' | 'relayed-submission') => validateGuarantees(guaranteeFor('private-transfer', mode, false)).visibleTo.find((v) => v.party === 'recipient')?.items;
    expect(items('self-submission')).toEqual(expect.arrayContaining(['sender-public-address', 'amount', 'asset', 'timing']));
    expect(items('relayed-submission')).not.toContain('sender-public-address');
    expect(guaranteeFor('private-transfer', 'self-submission', true).assumptions).toContain(TXT.payeeSees);
    expect(guaranteeFor('private-transfer', 'relayed-submission', true).assumptions).not.toContain(TXT.payeeSees);
  });
});
