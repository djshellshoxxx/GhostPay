// R2 regression tests for the W6 pass 2 findings on the adapter (GP-RAILGUN-01). Each test is named with its finding id
// and was written to fail on the R1 code, unless its comment says that it is a control.
import { bech32m } from '@scure/base';
import {
  SettlementGuard, SettlementError, createIntent, intentDigest, validateGuarantees, type JournalRecord, type Operation, type SettlementIntent,
} from '@ghostpay/settlement-provider';
import { decodeEventLog, encodeAbiParameters, type AbiParameter, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeRailgunAddress } from './address.js';
import { LOG_CHUNK_BLOCKS, MAX_LOG_QUERIES, MAX_LOG_RANGE_BLOCKS, NULLIFIED_TOPIC, SHIELD_TOPIC, railgunAbi, readLogs } from './chain.js';
import { verifyDeployment } from './deployment.js';
import { TXT, guaranteeFor } from './disclosures.js';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { ChainLog, ChainReceipt } from './port.js';
import type { AuthorizeContext, RailgunProviderOptions, SealContext } from './provider.js';
import { applyReconciliation, buildInventory, decodeInventory, encodeInventory, type InventoryIntent, type VerifiedRailgunInventory } from './recovery/index.js';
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

/** The captured `Shield` log with one field of its note or its fee changed. */
function shieldLog(over: { readonly token?: Hex; readonly value?: bigint; readonly fee?: bigint } = {}): ChainReceipt['logs'][number] {
  const log = receiptOf(CAPTURE.shield).logs.find((l) => l.topics[0] === SHIELD_TOPIC) as ChainReceipt['logs'][number];
  type Args = { readonly treeNumber: bigint; readonly startPosition: bigint; readonly commitments: readonly { readonly npk: Hex; readonly token: object; readonly value: bigint }[]; readonly shieldCiphertext: unknown; readonly fees: readonly bigint[] };
  const a = decodeEventLog({ abi: railgunAbi, eventName: 'Shield', data: log.data, topics: log.topics as [Hex] }).args as unknown as Args;
  const c = a.commitments[0] as Args['commitments'][number];
  const note = { ...c, token: { ...c.token, ...(over.token === undefined ? {} : { tokenAddress: over.token }) }, value: over.value ?? c.value };
  const inputs = (railgunAbi.find((x) => x.type === 'event' && x.name === 'Shield') as { readonly inputs: readonly AbiParameter[] }).inputs;
  return { ...log, data: encodeAbiParameters(inputs, [a.treeNumber, a.startPosition, [note], a.shieldCiphertext, [over.fee ?? a.fees[0]]]) };
}
/** An RPC that refuses `eth_getLogs` over more than `limit` blocks. */
function limitRange(chain: FakeChain, limit: number): void {
  const base = chain.getLogs.bind(chain);
  chain.getLogs = (q) => (q.toBlock - q.fromBlock >= BigInt(limit) ? Promise.reject(new Error('block range too wide')) : base(q));
}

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
    a.chain.block = at + 5n * MAX_LOG_RANGE_BLOCKS; // W4-FUNDS-2: also below the four windows that are searched after the first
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
  // AB2-NEW-07: dust, not the full amount. A shield of exactly this deposit counts as a possible landing (see there).
  const dust = (chain: FakeChain, block: bigint, hash = h32(0xd057)): void => {
    chain.receipts.set(hash, { ...receiptOf(CAPTURE.shield), logs: [shieldLog({ value: 1n, fee: 0n })], transactionHash: hash, blockNumber: block });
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
    const r = await readLogs(c, PROXY, 0n, 9_999n, SHIELD_TOPIC);
    expect({ hashes: r.logs.map((l) => l.transactionHash), complete: r.complete }).toEqual({ hashes: [shieldHash], complete: true });
    const dense = new FakeChain();
    spam(dense, 10_001, 7n, 7n);
    expect(await readLogs(dense, PROXY, 0n, 100n)).toEqual({ logs: [], complete: false });
    const narrow = new FakeChain();
    spam(narrow, 0, 0n, 0n, 10);
    expect(await readLogs(narrow, PROXY, 0n, 49_999n)).toEqual({ logs: [], complete: false });
    expect(narrow.logQueries.length).toBeLessThanOrEqual(MAX_LOG_QUERIES);
    const down = new FakeChain();
    down.down.add('getLogs');
    expect(await err(readLogs(down, PROXY, 0n, 49_999n))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    expect(down.logQueries.length).toBeLessThan(20);
  });
});

// ------------------------------------------------------------------------------------------------ verification round

describe('AB2-NEW-01 / AB2-NEW-07 / REG-06 / R1-ABANDON-SCAN: a shield that could be this deposit is never read as "not there"', () => {
  const plain = { userAcknowledged: true } as const;
  const unsearched = { userAcknowledged: true, acknowledgeUnsearched: true } as const;
  const matching = { userAcknowledged: true, acknowledgeMatchingDeposit: true } as const;
  const possible = { status: 'needs-scan', state: 'submitted', evidence: 'receipt-not-bound', abandonable: false, matchingDeposit: true };
  const refusesSecondPayment = async (a: Awaited<ReturnType<typeof submitted>>): Promise<void> => {
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject(possible);
    for (const q of [plain, unsearched]) expect(await err(a.provider.abandon({ intentDigest: a.d, ...q }))).toBe('RECONCILIATION_REQUIRED');
    expect(await err(authorizeReviewed(a, deposit(), dctx))).toBe('RECONCILIATION_REQUIRED');
  };
  it('AB2-NEW-01: the own Shield log is on chain but its transaction cannot be read: null, another hash, or a failing call', async () => {
    const lookups: readonly ((c: FakeChain) => void)[] = [
      (c) => void c.txs.delete(shieldHash), (c) => void c.txs.set(shieldHash, foreignTx(h32(5))), (c) => void c.down.add('getTransaction'),
    ];
    for (const broken of lookups) {
      const a = await submitted('deposit');
      const tx = a.chain.txs.get(shieldHash);
      a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block + 1n });
      a.chain.block += 5n;
      broken(a.chain);
      await refusesSecondPayment(a);
      a.chain.down.clear();
      a.chain.txs.set(shieldHash, tx);
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
    }
  });
  it('AB2-NEW-01: a shield of another amount whose transaction cannot be read leaves the search incomplete', async () => {
    const a = await submitted('deposit');
    a.chain.receipts.set(h32(6), { ...receiptOf(CAPTURE.shield), logs: [shieldLog({ value: 1n, fee: 0n })], transactionHash: h32(6), blockNumber: a.chain.block + 1n });
    a.chain.block += 5n;
    const r = await a.provider.reconcile({ intentDigest: a.d });
    expect(r).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
    expect(r).not.toHaveProperty('matchingDeposit');
    expect(await err(a.provider.abandon({ intentDigest: a.d, ...plain }))).toBe('RECONCILIATION_REQUIRED');
    expect(await a.provider.abandon({ intentDigest: a.d, ...unsearched })).toMatchObject({ status: 'abandoned', evidence: 'log-range-too-large' });
  });
  const wrapped = (chain: FakeChain, log = shieldLog(), hash = h32(0xabc)): void => {
    chain.receipts.set(hash, { ...receiptOf(CAPTURE.shield), logs: [log], transactionHash: hash, blockNumber: chain.block + 1n, to: DEPOSITOR });
    chain.txs.set(hash, foreignTx(hash, '0xdeadbeef', DEPOSITOR, DEPOSITOR));
    chain.block += 5n;
  };
  it('AB2-NEW-07: a deposit landed through a wrapping wallet (same note, token and amount) needs its own acknowledgement', async () => {
    const a = await submitted('deposit');
    wrapped(a.chain);
    await refusesSecondPayment(a);
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeMatchingDeposit: 'yes' as never }))).toBe('INVALID_INPUT');
    // Naming the wrapping transaction gives the same answer; `abandon` still refuses a hash that has a receipt.
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: h32(0xabc) })).toMatchObject(possible);
    expect(await err(a.provider.abandon({ intentDigest: a.d, ...matching, txHashes: [h32(0xabc)] }))).toBe('RECONCILIATION_REQUIRED');
    expect(await a.provider.abandon({ intentDigest: a.d, ...matching })).toMatchObject({ status: 'abandoned', state: 'abandoned', evidence: 'receipt-not-bound', matchingDeposit: true });
    expect((await authorizeReviewed(a, deposit(), dctx)).operation).toBe('deposit');
  });
  it('AB2-NEW-07: the gross amount counts, so a fee changed by governance does not hide the match; another token or amount is no match', async () => {
    const raised = await submitted('deposit');
    wrapped(raised.chain, shieldLog({ value: 990_000n, fee: 10_000n }));
    await refusesSecondPayment(raised);
    for (const log of [shieldLog({ token: EXIT }), shieldLog({ value: 997_499n })]) {
      const other = await submitted('deposit');
      wrapped(other.chain, log);
      expect(await other.provider.reconcile({ intentDigest: other.d })).toMatchObject({ status: 'pending', evidence: 'no-receipt', abandonable: true });
      expect((await other.provider.abandon({ intentDigest: other.d, ...plain })).evidence).toBe('no-receipt');
    }
  });
  it('AB2-NEW-07: the acknowledgement of a matching deposit never replaces a receipt, an own shield, or an unsearched range without a match', async () => {
    const a = await submitted('deposit');
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block + 1n });
    a.chain.block += 5n;
    for (const q of [{}, { txHashes: [shieldHash] }]) expect(await err(a.provider.abandon({ intentDigest: a.d, ...matching, ...q }))).toBe('RECONCILIATION_REQUIRED');
    const far = await submitted('deposit');
    far.chain.block += MAX_LOG_RANGE_BLOCKS + 5n;
    expect(await err(far.provider.abandon({ intentDigest: far.d, ...matching }))).toBe('RECONCILIATION_REQUIRED');
  });
  it('AB2-NEW-07 / AB2-NEW-05: an included deposit that left the chain while a matching one is there steps back and has a way on', async () => {
    const a = await submitted('deposit', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block });
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).state).toBe('included');
    a.chain.receipts.clear();
    wrapped(a.chain);
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject(possible);
    expect((await a.provider.abandon({ intentDigest: a.d, ...matching })).state).toBe('abandoned');
  });
});

describe('AB2-NEW-02 / REG-03 / REG-08 / REG-08b: logs that were read count, also when the search could not finish', () => {
  const ack = { userAcknowledged: true, acknowledgeUnsearched: true } as const;
  /** `n` extra proxy logs in `block`. */
  const denseBlock = (chain: FakeChain, block: bigint, n = 10_001): void => {
    const base = chain.getLogs.bind(chain);
    const junk = receiptOf(CAPTURE.transfer).logs[0] as ChainReceipt['logs'][number];
    chain.getLogs = async (q) => {
      const own = await base(q);
      return q.fromBlock > block || q.toBlock < block ? own : [...own, ...Array.from({ length: n }, (): ChainLog => ({ ...junk, address: PROXY, topics: [NULLIFIED_TOPIC], data: '0x', blockNumber: block, transactionHash: h32(5) }))];
    };
  };
  /** `block` never answers. */
  const deadBlock = (chain: FakeChain, block: bigint): void => {
    const base = chain.getLogs.bind(chain);
    chain.getLogs = (q) => (q.fromBlock <= block && q.toBlock >= block ? Promise.reject(new Error('response too large')) : base(q));
  };
  it('AB2-NEW-02 / REG-08: an own shield that was read confirms and refuses the acknowledged abandon although the range is not covered', async () => {
    const cases: readonly ((c: FakeChain, start: bigint) => void)[] = [
      (c) => { c.block += 60_000n; limitRange(c, 500); },
      (c, start) => { c.block += 60n; denseBlock(c, start + 50n); },
      (c, start) => { c.block += 60n; denseBlock(c, start + 1n); },
      (c, start) => { c.block += 60n; deadBlock(c, start + 50n); },
      (c, start) => { c.block += 60n; deadBlock(c, start + 1n); },
    ];
    for (const limit of cases) {
      const a = await submitted('deposit');
      const start = a.chain.block;
      a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: start + 3n });
      limit(a.chain, start);
      expect(await err(a.provider.abandon({ intentDigest: a.d, ...ack }))).toBe('RECONCILIATION_REQUIRED');
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
    }
  });
  it('AB2-NEW-02 / REG-08: without an own shield the same limits still say "not searched", and only the acknowledgement opens the way', async () => {
    const a = await submitted('deposit');
    a.chain.block += 60_000n;
    limitRange(a.chain, 100); // AB2-R3-06: a 500-block limit is covered now
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    expect((await a.provider.abandon({ intentDigest: a.d, ...ack })).evidence).toBe('log-range-too-large');
  });
  it('AB2-NEW-02 / REG-03: a superseding spender that was read closes the attempt with a range-limited RPC', async () => {
    const T = h32(0xb0b);
    for (const named of [false, true]) {
      const a = await submitted('transfer');
      const at = a.chain.block + 5n;
      a.chain.block = at;
      await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
      a.chain.spent.add(`0:${NULLIFIER}`);
      a.chain.receipts.set(T, spendReceipt(T, at, [[NULLIFIER]], [h32(8)]));
      a.chain.txs.set(T, foreignTx(T));
      a.chain.block += 60_000n;
      limitRange(a.chain, 500);
      expect(await a.provider.reconcile({ intentDigest: a.d, ...(named ? { searchFromBlock: Number(at) } : {}) })).toMatchObject({ status: 'failed', state: 'failed', evidence: 'nullifier-spent' });
    }
  });
  it('AB2-NEW-02: readLogs returns what it read with complete: false, and still throws when nothing answered', async () => {
    const c = new FakeChain();
    c.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: 20n });
    deadBlock(c, 40n);
    const r = await readLogs(c, PROXY, 0n, 100n, SHIELD_TOPIC);
    expect({ hashes: r.logs.map((l) => l.transactionHash), complete: r.complete }).toEqual({ hashes: [shieldHash], complete: false });
    c.down.add('getLogs');
    expect(await err(readLogs(c, PROXY, 0n, 100n))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    expect(await err(readLogs(c, PROXY, 7n, 7n))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
  });
});

/** The inventory exported last by the harness of `a` (a verified one, as read back from the vault). */
const vaultOf = async (a: { readonly options: RailgunProviderOptions }): Promise<VerifiedRailgunInventory> =>
  (await (a.options.recoveryState as NonNullable<RailgunProviderOptions['recoveryState']>)()).inventory;
/** Damages the stored payload of `d`: it does not open with any context. */
async function damage(a: Awaited<ReturnType<typeof submitted>>, over: Partial<JournalRecord> = {}): Promise<JournalRecord> {
  const cur = await record(a, a.d);
  await a.journal.compareAndSet(a.d, cur.version, { ...cur, version: cur.version + 1, payload: new Uint8Array([1, 2, 3]), ...over });
  return record(a, a.d);
}
/** `inv` with its intents or its chain record changed, encoded and decoded again. */
async function variant(inv: VerifiedRailgunInventory, intents: (i: InventoryIntent) => InventoryIntent, creationBlock: number | null = 0): Promise<VerifiedRailgunInventory> {
  const next: Record<string, unknown> = { ...inv, intents: inv.intents.map(intents), chains: inv.chains.map((c) => ({ ...c, creationBlock })) };
  delete next['backupVersion'];
  return decodeInventory(await encodeInventory(buildInventory(next as unknown as Parameters<typeof buildInventory>[0])));
}

describe('AB2-NEW-03 / REG-04: an open record whose payload is lost gets its evidence back from the previous inventory', () => {
  const pinned = { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } };
  it('AB2-NEW-03: a payment that never landed can be given up again, at the pinned depth counted from the repair', async () => {
    for (const op of ['transfer', 'deposit'] as const) {
      const a = await submitted(op, pinned);
      const previous = await vaultOf(a);
      const before = await a.provider.recoveryBindings();
      await damage(a);
      a.chain.block += 50n;
      expect(await err(a.provider.reconcile({ intentDigest: a.d }))).toBe('INVALID_INPUT');
      expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('INVALID_INPUT');
      expect(await a.provider.reconcile({ intentDigest: a.d, previous })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'no-receipt', abandonable: false });
      // The inventory sorts the calldata digests.
      expect(await a.provider.recoveryBindings()).toMatchObject({ unreadable: [], intents: before.intents.map((i) => ({ ...i, txKeccak: [...(i.txKeccak ?? [])].sort() })) });
      expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
      a.chain.block += 3n;
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ evidence: 'no-receipt', abandonable: true });
      expect(await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true })).toMatchObject({ status: 'abandoned', state: 'abandoned' });
      const next = await harness({ chain: a.chain, journal: a.journal, over: { ...sealed, ...pinned.over } });
      expect((await authorizeReviewed(next, op === 'deposit' ? deposit() : transfer(), op === 'deposit' ? dctx : ctx)).operation).toBe(op === 'deposit' ? 'deposit' : 'private-transfer');
    }
  });
  it('AB2-NEW-03: a payment that did land is found with the recovered evidence, also one sent long before the repair', async () => {
    const dep = await submitted('deposit');
    const depInv = await vaultOf(dep);
    await damage(dep);
    dep.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: dep.chain.block + 2n });
    dep.chain.block += 90_000n;
    expect(await dep.provider.reconcile({ intentDigest: dep.d, previous: depInv })).toMatchObject({ status: 'confirmed', state: 'confirmed', feeCheck: 'not-applicable' });
    const sp = await submitted('transfer');
    const spInv = await vaultOf(sp);
    await damage(sp);
    sp.chain.receipts.set(transferHash, { ...receiptOf(CAPTURE.transfer), blockNumber: sp.chain.block + 2n });
    sp.chain.spent.add(`0:${NULLIFIER}`);
    sp.chain.block += 90_000n;
    expect(await sp.provider.reconcile({ intentDigest: sp.d, previous: spInv })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
  });
  it('AB2-NEW-03: the inventory sorts nullifiers, so their order in the event does not make the own landed spend another payment', async () => {
    const rebuilt = async () => {
      const a = await submitted('transfer');
      const previous = await variant(await vaultOf(a), (i) => ({ ...i, nullifiers: [{ treeNumber: 0, nullifier: h32(1) }, { treeNumber: 0, nullifier: NULLIFIER }] }));
      await damage(a);
      for (const n of [NULLIFIER, h32(1)]) a.chain.spent.add(`0:${n}`);
      return { ...a, previous, at: a.chain.block + 2n };
    };
    const a = await rebuilt();
    a.chain.receipts.set(transferHash, spendReceipt(transferHash, a.at, [[NULLIFIER, h32(1)]], TRANSFER_COMMITMENTS));
    a.chain.block += 10n;
    expect(await a.provider.reconcile({ intentDigest: a.d, previous: a.previous })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
    // The same notes in a transaction that cannot be told apart: not decided. Another set of notes: another payment.
    for (const [lists, want] of [[[[NULLIFIER, h32(1)]], 'needs-scan'], [[[NULLIFIER, h32(2)]], 'failed'], [[[h32(1)]], 'failed']] as const) {
      const b = await rebuilt();
      const T = h32(0xb0c);
      b.chain.receipts.set(T, spendReceipt(T, b.at, lists, [h32(8)]));
      b.chain.txs.set(T, foreignTx(T));
      b.chain.block += 10n;
      expect((await b.provider.reconcile({ intentDigest: b.d, previous: b.previous })).status).toBe(want);
    }
  });
  it('AB2-NEW-03: without a known creation block the search starts in the newest window and stays "not searched"', async () => {
    const a = await submitted('deposit');
    const previous = await variant(await vaultOf(a), (i) => i, null);
    await damage(a);
    a.chain.block += 2n * MAX_LOG_RANGE_BLOCKS;
    a.chain.logQueries.length = 0;
    expect(await a.provider.reconcile({ intentDigest: a.d, previous })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
    // AB2-R3-06: from the head backwards, down to the start of the window
    expect(a.chain.logQueries[0]?.toBlock).toBe(a.chain.block);
    expect(a.chain.logQueries.at(-1)?.fromBlock).toBe(a.chain.block - MAX_LOG_RANGE_BLOCKS + 1n);
    a.chain.block += 5n;
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    // The amount is not in the inventory: any shield to the note that cannot be bound may be this deposit.
    a.chain.receipts.set(h32(6), { ...receiptOf(CAPTURE.shield), logs: [shieldLog({ value: 1n, fee: 0n })], transactionHash: h32(6), blockNumber: a.chain.block });
    a.chain.txs.set(h32(6), foreignTx(h32(6)));
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED');
    expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeMatchingDeposit: true })).state).toBe('abandoned');
  });
  it('AB2-NEW-03: an older inventory without calldata digests never binds a transaction: the user has to decide', async () => {
    const a = await submitted('deposit');
    const previous = await variant(await vaultOf(a), (i) => ({ ...i, txKeccak: [] }));
    await damage(a);
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block + 1n });
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d, previous })).toMatchObject({ status: 'needs-scan', state: 'submitted', evidence: 'receipt-not-bound', matchingDeposit: true });
  });
  it('AB2-NEW-03: an included or watched record is repaired too, and a confirmed one is left alone', async () => {
    const a = await submitted('withdrawal', pinned);
    a.chain.receipts.set(unshieldHash, { ...receiptOf(CAPTURE.unshield), blockNumber: a.chain.block });
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash })).state).toBe('included');
    const included = await vaultOf(a);
    await damage(a);
    expect(await a.provider.reconcile({ intentDigest: a.d, previous: included })).toMatchObject({ status: 'included', state: 'included' });
    expect((await a.provider.recoveryBindings()).intents).toEqual(included.intents);
    a.chain.block += 5n;
    expect((await a.provider.reconcile({ intentDigest: a.d })).status).toBe('confirmed');
    await damage(a);
    expect(await err(a.provider.reconcile({ intentDigest: a.d, previous: included }))).toBe('INVALID_INPUT');
    const w = await submitted('transfer');
    w.chain.block += 5n;
    await w.provider.abandon({ intentDigest: w.d, userAcknowledged: true });
    const watched = await vaultOf(w);
    await damage(w);
    expect(await w.provider.reconcile({ intentDigest: w.d, previous: watched })).toMatchObject({ status: 'abandoned', state: 'abandoned' });
  });
  it('AB2-NEW-03: nothing is replaced by a wrong, foreign or empty inventory, or while the sealer does not work', async () => {
    const a = await submitted('transfer');
    const previous = await vaultOf(a);
    const other = await submitted('withdrawal');
    const broken = await damage(a);
    const bad: readonly [unknown, string][] = [
      [{ ...previous }, 'INVALID_INPUT'], [await vaultOf(other), 'INVALID_INPUT'],
      [await vaultOf(await harness({ over: sealed })), 'RECONCILIATION_REQUIRED'],
      [await variant(previous, (i) => ({ ...i, nullifiers: [] })), 'RECONCILIATION_REQUIRED'],
      [await variant(previous, (i) => ({ ...i, nullifiers: [...i.nullifiers, { treeNumber: 1, nullifier: h32(3) }] })), 'RECONCILIATION_REQUIRED'],
    ];
    for (const [p, code] of bad) expect(await err(a.provider.reconcile({ intentDigest: a.d, previous: p as never }))).toBe(code);
    expect(await record(a, a.d)).toEqual(broken);
    let mode: 'locked' | 'blink' | 'ok' = 'ok';
    const flaky = {
      seal, open: (b: Uint8Array, c: SealContext) => {
        if (mode === 'locked') return Promise.reject(new Error('locked'));
        if (mode === 'blink') { mode = 'ok'; return Promise.reject(new Error('blink')); }
        return open(b, c);
      },
    };
    const l = await submitted('transfer', { over: flaky });
    const inv = await vaultOf(l);
    const kept = await record(l, l.d);
    mode = 'locked';
    expect(await err(l.provider.reconcile({ intentDigest: l.d, previous: inv }))).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
    mode = 'ok';
    // One failed `open` of a good payload does not cost its richer evidence. R2 records are asked again after the probe.
    const cur = await record(l, l.d);
    await l.journal.compareAndSet(l.d, cur.version, { ...cur, version: cur.version + 1, payload: await seal(await open(cur.payload, { intentDigest: l.d, version: cur.version, state: cur.state }), { intentDigest: l.d, version: cur.version + 1, state: cur.state }) });
    let calls = 0;
    const once = await harness({ chain: l.chain, journal: l.journal, over: { seal, open: (b: Uint8Array, c: SealContext) => (calls++ < 13 ? Promise.reject(new Error('blink')) : open(b, c)) } });
    calls = 0;
    expect((await once.provider.reconcile({ intentDigest: l.d, previous: inv })).status).toBe('pending');
    expect(await record(l, l.d)).toMatchObject({ version: kept.version + 1 });
  });
});

describe('SWP-3: a payload that could not be opened now is not replaced by the poorer evidence of the inventory', () => {
  const never = () => new Promise<Uint8Array>(() => undefined);
  const no = (code?: string) => () => Promise.reject(Object.assign(new Error('engine detail'), { code }));
  it.each([['unavailable', no('unavailable'), false], ['locked', no('locked'), false], ['no answer', never, false], ['corrupt', no('corrupt'), true], ['no code', no(), true]] as const)('%s', async (_name, answer, replaced) => {
    let theirs: Uint8Array | null = null; // only this payload fails: the probe of the sealer works
    const own = { seal, open: (b: Uint8Array, c: SealContext) => (theirs !== null && String(b) === String(theirs) ? answer() : open(b, c)), timeouts: { call: 200 } };
    const a = await submitted('transfer', { over: own });
    const previous = await vaultOf(a);
    const before = await record(a, a.d);
    theirs = before.payload;
    const check = a.provider.reconcile({ intentDigest: a.d, previous });
    if (replaced) expect((await check).status).toBe('pending');
    else expect(await err(check)).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
    expect((await record(a, a.d)).version).toBe(before.version + (replaced ? 1 : 0));
    if (!replaced) expect(await record(a, a.d)).toEqual(before);
  });

  /** Two attempts at one withdrawal without change over one note. The first is given up, the second is in the capture. */
  async function twice() {
    let theirs: Uint8Array | null = null;
    const a = await submitted('withdrawal', { over: { seal, open: (b: Uint8Array, c: SealContext) => (theirs !== null && String(b) === String(theirs) ? no('unavailable')() : open(b, c)) } });
    const cur = await record(a, a.d);
    const next = { intentDigest: a.d, version: cur.version + 1, state: cur.state };
    const own = JSON.parse(new TextDecoder().decode(await open(cur.payload, { ...next, version: cur.version }))) as object;
    await a.journal.compareAndSet(a.d, cur.version, { ...cur, version: next.version, payload: await seal(new TextEncoder().encode(JSON.stringify({ ...own, commitments: [], txKeccak: [h32(0xabc)] })), next) });
    a.chain.block += 5n;
    await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
    const again = withdrawal();
    const second = await intentDigest(again);
    await authorizeReviewed(a, again, ctx);
    a.chain.block += 5n;
    const payload = (await record(a, second)).payload;
    return { a, second, blink: (on: boolean) => { theirs = on ? payload : null; } };
  }
  it('LCO-1: a first attempt does not take the transaction of a retry whose payload could not be opened now', async () => {
    const { a, second, blink } = await twice();
    for (const n of CAPTURE.unshield.nullifiers) a.chain.spent.add(`0:${lower(n)}`);
    a.chain.receipts.set(unshieldHash, { ...receiptOf(CAPTURE.unshield), blockNumber: a.chain.block - 2n });
    blink(true);
    expect(await err(a.provider.reconcile({ intentDigest: a.d }))).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
    expect((await record(a, a.d)).state).toBe('abandoned');
    blink(false);
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'failed', evidence: 'nullifier-spent' });
    expect(await a.provider.reconcile({ intentDigest: second })).toMatchObject({ state: 'confirmed', transactionHash: unshieldHash });
  });
  it('LCO-2: such a payload is not listed as damaged, and giving it up can be tried again', async () => {
    const { a, second, blink } = await twice();
    blink(true);
    expect(await err(a.provider.recoveryBindings())).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
    expect(await err(a.provider.reconcile({ intentDigest: second }))).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
    expect(await err(a.provider.abandon({ intentDigest: second, userAcknowledged: true }))).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
    blink(false);
    expect((await a.provider.recoveryBindings()).unreadable).toEqual([]);
    expect((await a.provider.abandon({ intentDigest: second, userAcknowledged: true })).state).toBe('abandoned');
  });
});

describe('AB2-NEW-04 / REG-04 / REG-04b: records moved by R1 code stay readable after later writes', () => {
  /** What the R1 guard did: next version and state, payload kept, no `sealedFor`. */
  const r1Move = async (a: Awaited<ReturnType<typeof submitted>>, ...states: readonly JournalRecord['state'][]): Promise<JournalRecord> => {
    for (const state of states) {
      const cur = await record(a, a.d);
      await a.journal.compareAndSet(a.d, cur.version, { ...cur, version: cur.version + 1, state });
    }
    return record(a, a.d);
  };
  it('AB2-NEW-04: an R1 move followed by an R2 advanceTo or release still opens', async () => {
    const back = await submitted('withdrawal');
    const inc = await r1Move(back, 'included');
    await back.guard.advanceTo(back.d, inc.version, 'submitted', inc.payload, { reconciled: true });
    expect((await back.provider.recoveryBindings()).unreadable).toEqual([]);
    expect(await back.provider.reconcile({ intentDigest: back.d })).toMatchObject({ status: 'pending', state: 'submitted' });
    const fwd = await submitted('withdrawal');
    const inc2 = await r1Move(fwd, 'included');
    await fwd.guard.advanceTo(fwd.d, inc2.version, 'confirmed', inc2.payload, { reconciled: true });
    expect((await fwd.provider.reconcile({ intentDigest: fwd.d })).status).toBe('confirmed');
    const rel = await submitted('withdrawal');
    const conf = await r1Move(rel, 'included', 'confirmed');
    await rel.guard.release(rel.d, conf.version);
    expect((await rel.provider.recoveryBindings()).unreadable).toEqual([]);
  });
  it('AB2-NEW-04: a watched record that R1 code moved to included or confirmed still opens', async () => {
    for (const states of [['included'], ['included', 'confirmed']] as const) {
      const a = await submitted('withdrawal');
      a.chain.block += 5n;
      await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
      const cur = await r1Move(a, ...states);
      expect((await a.provider.recoveryBindings()).unreadable).toEqual([]);
      if (cur.state === 'included') {
        a.chain.receipts.set(unshieldHash, { ...receiptOf(CAPTURE.unshield), blockNumber: a.chain.block });
        expect((await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash })).status).toBe('confirmed');
      }
    }
  });
});

describe('AB2-NEW-05 / REG-05: one missing receipt does not erase the recorded hash', () => {
  it('AB2-NEW-05: an included deposit or spend keeps its hash when a lagging node returns no receipt, and confirms from it later', async () => {
    for (const op of ['deposit', 'withdrawal'] as const) {
      const a = await submitted(op, { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
      const [hash, cap] = op === 'deposit' ? [shieldHash, CAPTURE.shield] : [unshieldHash, CAPTURE.unshield];
      a.chain.receipts.set(hash, { ...receiptOf(cap), blockNumber: a.chain.block });
      expect((await a.provider.reconcile({ intentDigest: a.d, txHash: hash })).state).toBe('included');
      a.chain.block += 60_000n;
      a.chain.down.add('getLogs');
      const real = a.chain.getTransactionReceipt.bind(a.chain);
      const logs = a.chain.getLogs.bind(a.chain);
      a.chain.getTransactionReceipt = () => Promise.resolve(null);
      a.chain.getLogs = () => Promise.resolve([]);
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', state: 'submitted' });
      expect((await a.provider.recoveryBindings()).intents[0]).toMatchObject({ state: 'submitted', txHash: hash, includedBlock: null });
      a.chain.getTransactionReceipt = real;
      a.chain.getLogs = logs; // no log search helps from here on
      expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED');
      expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
    }
  });
  it('AB2-NEW-05 / REG-05: an included record that is mined again in another block records that block', async () => {
    const a = await submitted('withdrawal', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    const at = a.chain.block;
    a.chain.receipts.set(unshieldHash, { ...receiptOf(CAPTURE.unshield), blockNumber: at });
    const first = await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash });
    expect((await a.provider.reconcile({ intentDigest: a.d })).journalVersion).toBe(first.journalVersion);
    a.chain.block = at + 1n;
    a.chain.receipts.set(unshieldHash, { ...receiptOf(CAPTURE.unshield), blockNumber: at + 1n });
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'included', state: 'included', journalVersion: first.journalVersion + 1 });
    expect((await a.provider.recoveryBindings()).intents[0]).toMatchObject({ txHash: unshieldHash, includedBlock: Number(at) + 1 });
  });
  it('AB2-NEW-05: a recorded receipt that now reads as reverted, with an unreadable transaction, is not "gone"', async () => {
    const a = await submitted('deposit', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block });
    await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash });
    a.chain.block += 10n;
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield, 'reverted'), logs: [], blockNumber: a.chain.block });
    a.chain.txs.delete(shieldHash);
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'needs-scan', state: 'included', evidence: 'receipt-not-bound', abandonable: false });
  });
});

describe('AB2-NEW-09: a deposit whose calldata was sent twice', () => {
  const R = h32(0x11);
  const reverted = async (h: HarnessOptions = {}) => {
    const a = await submitted('deposit', h);
    a.chain.receipts.set(R, { ...receiptOf(CAPTURE.shield, 'reverted'), transactionHash: R, logs: [], blockNumber: a.chain.block + 1n });
    a.chain.txs.set(R, foreignTx(R, CAPTURE.shield.transaction.data, DEPOSITOR));
    return a;
  };
  it('AB2-NEW-09: the landed copy is preferred over the hash of the reverted one; without one the deposit is failed', async () => {
    const a = await reverted();
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block + 2n });
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: R })).toMatchObject({ status: 'confirmed', state: 'confirmed', feeCheck: 'match' });
    expect((await a.provider.recoveryBindings()).intents).toEqual([]);
    const only = await reverted();
    only.chain.block += 5n;
    expect(await only.provider.reconcile({ intentDigest: only.d, txHash: R })).toMatchObject({ status: 'failed', state: 'failed', evidence: 'receipt' });
  });
  it('AB2-NEW-09: a second copy that cannot be ruled out keeps the record, with the acknowledged way out', async () => {
    const a = await reverted();
    a.chain.block += MAX_LOG_RANGE_BLOCKS + 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: R })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'log-range-too-large', abandonable: false });
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [R], userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    expect(await a.provider.abandon({ intentDigest: a.d, txHashes: [R], userAcknowledged: true, acknowledgeUnsearched: true })).toMatchObject({ status: 'abandoned', evidence: 'log-range-too-large' });
    // A complete search has a better answer than `abandoned`: reconcile it to `failed`.
    const near = await reverted();
    near.chain.block += 5n;
    expect(await err(near.provider.abandon({ intentDigest: near.d, txHashes: [R], userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED');
    // A copy sent by somebody else with the same calldata: possible, not proven to be this deposit.
    const copied = await reverted();
    copied.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: copied.chain.block + 2n });
    copied.chain.txs.set(shieldHash, foreignTx(shieldHash, CAPTURE.shield.transaction.data));
    copied.chain.block += 5n;
    expect(await copied.provider.reconcile({ intentDigest: copied.d, txHash: R })).toMatchObject({ status: 'needs-scan', state: 'submitted', evidence: 'receipt-not-bound', matchingDeposit: true });
    expect(await err(copied.provider.abandon({ intentDigest: copied.d, txHashes: [R], userAcknowledged: true, acknowledgeUnsearched: true }))).toBe('RECONCILIATION_REQUIRED');
    expect((await copied.provider.abandon({ intentDigest: copied.d, txHashes: [R], userAcknowledged: true, acknowledgeMatchingDeposit: true })).state).toBe('abandoned');
  });
  it('AB2-NEW-09 / FV2-03: an included deposit that now reads as reverted steps back before it is judged', async () => {
    const a = await submitted('deposit', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block });
    await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash });
    a.chain.block += MAX_LOG_RANGE_BLOCKS + 5n;
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield, 'reverted'), logs: [], blockNumber: a.chain.block - 5n });
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', state: 'submitted', evidence: 'log-range-too-large' });
    expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeUnsearched: true })).state).toBe('abandoned');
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
