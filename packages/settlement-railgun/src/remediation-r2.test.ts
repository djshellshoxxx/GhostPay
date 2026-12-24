// R2 regression tests (GP-RAILGUN-01 remediation round 2, work package AB2: settlement-railgun outside recovery/ and
// ui-model). Each test name starts with the W6 pass-2 finding id (or docs item) it closes; the scenarios are the
// verified proofs of concept from the W6 pass-2 reports, with their expectations turned into the required behaviour.
// Synthetic data only: FakeChain, fake engine port, captured anvil fixtures. No network.
import {
  InMemoryIntentJournal, SettlementError, SettlementGuard, createIntent, intentContentKey, intentDigest, type JournalRecord, type Operation, type SettlementIntent,
} from '@ghostpay/settlement-provider';
import { bech32m } from '@scure/base';
import { getAddress, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeRailgunAddressFor } from './address.js';
import { decodeTransact } from './calldata.js';
import { MAX_LOGS_PER_CALL, NULLIFIED_TOPIC, readLogs } from './chain.js';
import { SEPOLIA_CANDIDATE, verifyDeployment } from './deployment.js';
import { TXT, guaranteeFor } from './disclosures.js';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { ChainLog, ChainReceipt } from './port.js';
import {
  createRailgunSettlementProvider, railgunContentIntent, type RailgunProviderOptions, type RailgunRecoveryState, type SealContext,
} from './provider.js';
import {
  InMemoryRestoreSessionStore, applyReconciliation, buildInventory, decodeInventory, encodeInventory, railgunWalletFingerprint, restoreRailgunWallet,
  type LocalEngineState, type RailgunRestorePort, type ReceiptEvidence, type VerifiedRailgunInventory,
} from './recovery/index.js';
import {
  DEPOSITOR, EXIT, FakeChain, NOW, PAYEE_0ZK, PAYER_0ZK, PROXY, SUBMITTER, TOKEN, authorizeReviewed, capturedVerifier, harness, lower, mutateTransact, prepare,
  receiptOf, syntheticDeployment, transferProved, type Harness, type HarnessOptions,
} from './testkit.testutil.js';

const intent = (operation: Operation, amount: bigint, recipient: string, over: Partial<SettlementIntent> = {}): SettlementIntent => createIntent({
  providerId: 'railgun-v2', operation, submission: 'self-submission', chainId: 31337, asset: TOKEN, amount, recipient, createdAt: NOW, expiresAt: NOW + 600, ...over,
});
const deposit = (o: Partial<SettlementIntent> = {}): SettlementIntent => intent('deposit', 1_000_000n, PAYER_0ZK, o);
const transfer = (o: Partial<SettlementIntent> = {}): SettlementIntent => intent('private-transfer', 250_000n, PAYEE_0ZK, o);
const withdrawal = (o: Partial<SettlementIntent> = {}): SettlementIntent => intent('withdrawal', 100_000n, EXIT, o);
const transferHash = lower(CAPTURE.transfer.receipt.transactionHash);
const shieldHash = lower(CAPTURE.shield.receipt.transactionHash);
const NULLIFIER = lower(CAPTURE.transfer.nullifiers[0] as string);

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
async function errMsg(p: unknown): Promise<string> {
  try {
    await (typeof p === 'function' ? (p as () => unknown)() : p);
  } catch (e) {
    return `${(e as { code?: string }).code ?? '?'}: ${(e as Error).message}`;
  }
  return 'accepted';
}

type Submitted = Harness & { readonly i: SettlementIntent; readonly d: string };
async function submitted(op: 'transfer' | 'withdrawal' | 'deposit', h: HarnessOptions = {}): Promise<Submitted> {
  const s = await harness({ ...h, ...(op === 'withdrawal' ? { wallet: 'payee' as const } : {}) });
  const i = op === 'transfer' ? transfer() : op === 'withdrawal' ? withdrawal() : deposit();
  await authorizeReviewed(s, i, { from: op === 'deposit' ? DEPOSITOR : SUBMITTER });
  return { ...s, i, d: await intentDigest(i) };
}

/** Same 0zk recipient (master and viewing key), encoded for one EVM chain instead of "all chains" (W6 PoC REG-02). */
function chainEncoded(addr: string, chainId: number): string {
  const dec = bech32m.decode(addr as `0zk1${string}`, 127);
  const data = Uint8Array.from(bech32m.fromWords(dec.words));
  const net = new Uint8Array(8);
  let id = BigInt(chainId);
  for (let i = 7; i >= 1; i--) {
    net[i] = Number(id & 0xffn);
    id >>= 8n;
  }
  const xor = new TextEncoder().encode('railgun');
  for (let i = 0; i < 8; i++) data[33 + i] = i < 7 ? (net[i] as number) ^ (xor[i] as number) : (net[i] as number);
  return bech32m.encode('0zk', bech32m.toWords(data), 127);
}

/**
 * Copy of the project's TEST-ONLY context-bound sealer (tools/railgun-qualification/src/port-testkit.mjs testSealer):
 * it binds (intentDigest, version, state) like associated data and refuses any other context. NOT encryption.
 */
function testSealer(): { readonly seal: RailgunProviderOptions['seal']; readonly open: RailgunProviderOptions['open'] } {
  const tag = new TextEncoder().encode('ghostpay-test-seal-NOT-ENCRYPTION/v2:');
  const ctxBytes = (c: SealContext): Uint8Array => new TextEncoder().encode(JSON.stringify([c.intentDigest, c.version, c.state]));
  return {
    seal: (plain, c) => {
      const cb = ctxBytes(c);
      const out = new Uint8Array(tag.length + 4 + cb.length + plain.length);
      out.set(tag);
      new DataView(out.buffer, tag.length, 4).setUint32(0, cb.length);
      out.set(cb, tag.length + 4);
      out.set(plain, tag.length + 4 + cb.length);
      return Promise.resolve(out);
    },
    open: (s, c) => {
      if (s.length < tag.length + 4 || tag.some((b, i) => s[i] !== b)) return Promise.reject(new Error('not a test-sealed payload'));
      const n = new DataView(s.buffer, s.byteOffset + tag.length, 4).getUint32(0);
      const got = s.subarray(tag.length + 4, tag.length + 4 + n);
      const want = ctxBytes(c);
      if (want.length !== got.length || want.some((b, i) => got[i] !== b)) return Promise.reject(new Error('seal context does not match'));
      return Promise.resolve(s.slice(tag.length + 4 + n));
    },
  };
}
const SEALER = testSealer();
const sealed = { seal: SEALER.seal, open: SEALER.open };

/** Every record of `journal` opens with the sealer under its own (intentDigest, version, state). */
async function allReadable(journal: InMemoryIntentJournal): Promise<boolean> {
  for (const r of await journal.list()) {
    if ((await SEALER.open(r.payload, { intentDigest: r.intentDigest, version: r.version, state: r.state }).then(() => true, () => false)) === false) return false;
  }
  return true;
}

function restorePortOver(s: Pick<Harness, 'chain'>, fp: string): RailgunRestorePort {
  const local: LocalEngineState = { walletLoaded: true, scannedToBlock: Number(s.chain.block), scannedAt: NOW, walletFingerprint: fp, scannedFromBlock: 0 };
  return {
    deriveRailgunAddress: () => Promise.resolve(PAYER_0ZK),
    readLocalState: () => Promise.resolve(local),
    headBlock: () => Promise.resolve(Number(s.chain.block)),
    scan: async (_c, _from, checkpoint) => {
      await checkpoint(Number(s.chain.block));
      return Number(s.chain.block);
    },
    nullifierStatus: (_c, _t, n) => Promise.resolve(s.chain.spent.has(`0:${n}`) ? { spent: true, blockNumber: 1 } : { spent: false }),
    receipt: async (_c, h): Promise<ReceiptEvidence> => {
      const rc = await s.chain.getTransactionReceipt(h as Hex);
      const tx = await s.chain.getTransaction(h as Hex);
      if (rc === null || tx === null) return { status: 'not-found' };
      return { status: rc.status, blockNumber: Number(rc.blockNumber), to: rc.to, input: tx.input, logs: rc.logs };
    },
    findShieldTransaction: (_c, npk) => {
      for (const [h, r] of s.chain.receipts) if ((r as { logs: { data: string }[] }).logs.some((l) => l.data.includes(npk.slice(2)))) return Promise.resolve(h);
      return Promise.resolve(null);
    },
  };
}

/** Restore report for a confirmed deposit `a` (restore recommends `confirmed`), as the R1 recovery path produces it. */
async function restoreConfirmedDeposit(a: Submitted) {
  a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
  const b = await a.provider.recoveryBindings();
  const fp = await railgunWalletFingerprint(PAYER_0ZK);
  const inventory = await decodeInventory(await encodeInventory(buildInventory({
    walletFingerprint: fp, derivationIndex: 0, usesMnemonicPassword: false, sequence: 1, journalCoverage: 'complete', journalRecordCount: b.journalRecordCount,
    intents: b.intents, chains: [{ chainId: 31337, creationBlock: 0, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }],
  })));
  const report = await restoreRailgunWallet({
    inventory, port: restorePortOver(a, fp), sessions: new InMemoryRestoreSessionStore(), now: () => NOW, journal: b.journal, railgunProxies: b.railgunProxies,
    minConfirmations: b.minConfirmations,
  });
  const rec = report.reconciliations.find((r) => r.intentDigest === a.d);
  expect(rec?.recommendedState).toBe('confirmed');
  return rec as NonNullable<typeof rec>;
}

/** The authorized-state stub payload the provider writes at `acquire`, sealed for `ctx` (to plant an older payload). */
const stubBytes = (op: Operation, ctx: SealContext): Promise<Uint8Array> => SEALER.seal(new TextEncoder().encode(JSON.stringify({
  v: 2, op, tree: 0, nullifiers: [], npk: null, txKeccak: [], submittedAtBlock: null, submitter: null, expected: null, feeCheck: null,
})), ctx);

async function replacePayload(journal: InMemoryIntentJournal, digest: string, payload: Uint8Array): Promise<JournalRecord> {
  const rec = (await journal.get(digest)) as JournalRecord;
  await journal.compareAndSet(digest, rec.version, { ...rec, payload });
  return rec;
}

/** A spend harness whose engine proves with other notes (nullifier 0x02..02); its verifier accepts after construction. */
async function freshNotes(chain: FakeChain, journal: InMemoryIntentJournal): Promise<Harness> {
  const p = transferProved();
  const other: Hex = `0x${'02'.repeat(32)}`;
  const proved = { ...p, nullifiers: [other], transaction: { ...p.transaction, data: mutateTransact(p.transaction.data, (t) => ({ ...t, nullifiers: [other] })) } };
  let armed = false;
  const verifier: RailgunProviderOptions['verifier'] = (vk, sig, pr) => (armed ? Promise.resolve(true) : capturedVerifier(vk, sig, pr));
  const h = await harness({ chain, journal, over: { verifier }, portOver: { proveTransfer: () => Promise.resolve(proved) } });
  armed = true;
  return h;
}

/** A successful proxy receipt at `hash` that spends our captured transfer nullifier but creates other commitments. */
function foreignSpend(hash: Hex, blockNumber: bigint): ChainReceipt {
  const own = receiptOf(CAPTURE.transfer).logs.find((l) => l.topics[0] === NULLIFIED_TOPIC);
  const base = receiptOf(CAPTURE.unshield);
  return { ...base, transactionHash: hash, blockNumber, logs: base.logs.map((l) => (l.topics[0] === NULLIFIED_TOPIC ? (own as typeof l) : l)) };
}

// ------------------------------------------------------------------------------------------------ REG-04 / REG-04b

describe('REG-04 / REG-04b: with a context-binding seal no journal write leaves an unreadable record', () => {
  it('REG-04: every provider write path (authorize, reconcile, abandon, failed proof, release) re-seals; every record opens', async () => {
    const a = await submitted('deposit', { over: sealed });
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).state).toBe('confirmed');
    expect((await a.provider.release({ intentDigest: a.d, userAcknowledged: true })).state).toBe('confirmed');
    const t = await authorizeReviewed(a, transfer(), { from: SUBMITTER });
    a.chain.block += 5n;
    expect((await a.provider.abandon({ intentDigest: t.intentDigest, userAcknowledged: true })).state).toBe('abandoned');
    const broken = await harness({ chain: a.chain, journal: a.journal, over: sealed, portOver: { proveTransfer: () => Promise.reject(new Error('prover down')) } });
    expect(await err(authorizeReviewed(broken, transfer({ amount: 1n }), { from: SUBMITTER }))).toBe('DEPENDENCY_UNAVAILABLE/PROOF_GENERATION_FAILED');
    expect((await a.journal.list()).map((r) => r.state).sort()).toEqual(['abandoned', 'confirmed', 'failed']);
    expect(await allReadable(a.journal)).toBe(true);
    expect((await a.provider.recoveryBindings()).journal).toHaveLength(3);
  });

  it('REG-04: applyReconciliation through provider.journalGuard() re-seals each step; reconcile, bindings and spends keep working', async () => {
    const a = await submitted('deposit', { over: sealed });
    const rec = await restoreConfirmedDeposit(a);
    const record = (await a.journal.get(a.d)) as JournalRecord;
    expect((await applyReconciliation(a.provider.journalGuard(), record, rec)).state).toBe('confirmed');
    expect(await allReadable(a.journal)).toBe(true);
    expect((await a.provider.reconcile({ intentDigest: a.d })).status).toBe('confirmed');
    expect((await a.provider.recoveryBindings()).journal).toHaveLength(1);
    const spender = await harness({ chain: a.chain, journal: a.journal, wallet: 'payee', over: sealed });
    expect((await authorizeReviewed(spender, withdrawal(), { from: SUBMITTER })).operation).toBe('withdrawal');
    // The guard adapter keeps the compare-and-set and type checks of SettlementGuard.advanceTo.
    expect(await err(a.provider.journalGuard().advanceTo(a.d, 1, 'confirmed', new Uint8Array()))).toBe('JOURNAL_CONFLICT');
    expect(await err(a.provider.journalGuard().advanceTo(a.d, 1, 'confirmed', 'x' as never))).toBe('INVALID_INPUT');
    expect(await err(a.provider.journalGuard().advanceTo(`sha256:${'9'.repeat(64)}`, 1, 'confirmed', new Uint8Array()))).toBe('INVALID_INPUT');
  });

  it('REG-04: a record a byte-reusing guard left sealed for an earlier version fails closed; repairJournalPayload recovers it', async () => {
    const a = await submitted('deposit', { over: sealed });
    const rec = await restoreConfirmedDeposit(a);
    await applyReconciliation(new SettlementGuard(a.journal), (await a.journal.get(a.d)) as JournalRecord, rec);
    expect(await errMsg(a.provider.reconcile({ intentDigest: a.d }))).toBe('INVALID_INPUT: journal payload unreadable');
    expect(await errMsg(a.provider.recoveryBindings())).toBe('INVALID_INPUT: journal payload unreadable');
    expect(await err(a.provider.repairJournalPayload({ intentDigest: a.d } as never))).toBe('CONSENT_REQUIRED');
    const before = (await a.journal.get(a.d)) as JournalRecord;
    expect(await a.provider.repairJournalPayload({ intentDigest: a.d, userAcknowledged: true })).toEqual({ intentDigest: a.d, journalVersion: before.version + 1, repaired: true });
    expect(await allReadable(a.journal)).toBe(true);
    expect((await a.provider.reconcile({ intentDigest: a.d })).status).toBe('confirmed');
    expect((await a.provider.recoveryBindings()).journal).toHaveLength(1);
    // A readable record is left unchanged.
    expect(await a.provider.repairJournalPayload({ intentDigest: a.d, userAcknowledged: true })).toEqual({ intentDigest: a.d, journalVersion: before.version + 1, repaired: false });
  });

  it('REG-04b: SettlementGuard.release without a payload fails closed afterwards and is repairable; provider.release re-seals directly', async () => {
    const a = await submitted('deposit', { over: sealed });
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash });
    await a.guard.release(a.d, ((await a.journal.get(a.d)) as JournalRecord).version);
    expect(await errMsg(a.provider.recoveryBindings())).toBe('INVALID_INPUT: journal payload unreadable');
    expect((await a.provider.repairJournalPayload({ intentDigest: a.d, userAcknowledged: true })).repaired).toBe(true);
    expect((await a.provider.recoveryBindings()).journal).toEqual([{ intentDigest: a.d, state: 'confirmed', everSubmitted: true }]);
    const b = await submitted('deposit', { over: sealed });
    b.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    await b.provider.reconcile({ intentDigest: b.d, txHash: shieldHash });
    expect(await b.provider.release({ intentDigest: b.d, userAcknowledged: true })).toMatchObject({ status: 'confirmed', state: 'confirmed', feeCheck: 'match' });
    expect((await b.journal.get(b.d))?.released).toBe(true);
    expect(await allReadable(b.journal)).toBe(true);
    expect((await b.provider.reconcile({ intentDigest: b.d })).status).toBe('confirmed');
  });

  it('REG-04 / RG-INFO-01: a payload moved from another record never opens, not even through repair; a pre-submission stub cannot stand in for a submitted payload', async () => {
    const a = await submitted('deposit', { over: sealed });
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash });
    const t = await authorizeReviewed(a, transfer(), { from: SUBMITTER });
    const moved = (await a.journal.get(a.d)) as JournalRecord;
    await replacePayload(a.journal, t.intentDigest, moved.payload);
    expect(await errMsg(a.provider.reconcile({ intentDigest: t.intentDigest }))).toBe('INVALID_INPUT: journal payload unreadable');
    expect(await errMsg(a.provider.repairJournalPayload({ intentDigest: t.intentDigest, userAcknowledged: true })))
      .toBe('INVALID_INPUT: journal payload unrecoverable: restore the wallet from its recovery inventory');
    // The intent's own authorized-state stub (version 1) opens, but a submitted record needs its submission payload.
    await replacePayload(a.journal, t.intentDigest, await stubBytes('private-transfer', { intentDigest: t.intentDigest, version: 1, state: 'authorized' }));
    expect(await err(a.provider.repairJournalPayload({ intentDigest: t.intentDigest, userAcknowledged: true }))).toBe('INVALID_INPUT');
    expect((await a.journal.get(t.intentDigest))?.state).toBe('submitted');
  });
});

// ------------------------------------------------------------------------------------------------ REG-09

describe('REG-09: an identical repeat payment has a user-acknowledged exit through the provider', () => {
  it('REG-09: refused while the earlier one is confirmed and unreleased; provider.release lets it through', async () => {
    const a = await submitted('deposit', { over: sealed });
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).state).toBe('confirmed');
    expect(await err(authorizeReviewed(a, deposit(), { from: DEPOSITOR }))).toBe('DUPLICATE_AUTHORIZATION');
    expect(await err(a.provider.release({ intentDigest: a.d } as never))).toBe('CONSENT_REQUIRED');
    expect((await a.provider.release({ intentDigest: a.d, userAcknowledged: true })).status).toBe('confirmed');
    expect((await authorizeReviewed(a, deposit(), { from: DEPOSITOR })).operation).toBe('deposit');
    expect(await allReadable(a.journal)).toBe(true);
  });

  it('REG-09: release refuses a record that may be on chain or is watched, and unknown or malformed requests', async () => {
    const a = await submitted('transfer');
    expect(await err(a.provider.release({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.block += 5n;
    await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
    expect(await err(a.provider.release({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    expect(await err(a.provider.release({ intentDigest: `sha256:${'9'.repeat(64)}`, userAcknowledged: true }))).toBe('INVALID_INPUT');
    expect(await err(a.provider.release(null as never))).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------ REG-01 / FV2-01 / W6-12

describe('REG-01 / FV2-01 / W6-12: authorize reads the caller intent once; review, journal and transaction share it', () => {
  const REVIEWED_TO = '0x1111111111111111111111111111111111111111';

  it('REG-01: a mutable intent changed after the call is authorized exactly as reviewed', async () => {
    const s = await harness({ wallet: 'payee' });
    const shown = withdrawal();
    const reviewed = await prepare(s.provider, shown);
    const mutable: Record<string, unknown> = { ...shown };
    const pending = s.provider.authorize(mutable as unknown as SettlementIntent, { from: SUBMITTER, reviewed });
    mutable['recipient'] = REVIEWED_TO;
    const out = await pending;
    expect(out.intentDigest).toBe(await intentDigest(shown));
    expect(BigInt(decodeTransact((out.transactions[0] as { data: Hex }).data).unshieldPreimage.npk)).toBe(BigInt(EXIT));
  });

  it('FV2-01: a reviewed recipient replaced during authorize is never paid; the review binding refuses', async () => {
    const s = await harness({ wallet: 'payee' });
    const shown = withdrawal({ recipient: REVIEWED_TO });
    const reviewed = await prepare(s.provider, shown);
    const mutable: Record<string, unknown> = { ...shown };
    const pending = s.provider.authorize(mutable as unknown as SettlementIntent, { from: SUBMITTER, reviewed });
    mutable['recipient'] = EXIT; // the engine (and the captured proof) pays EXIT
    expect(await err(pending)).toBe('INVALID_INPUT/RECIPIENT_MISMATCH');
    expect((await s.journal.list()).some((r) => r.state === 'submitted')).toBe(false);
  });

  it('W6-12: a Proxy intent and a Proxy context are each read once per field', async () => {
    const s = await harness({ wallet: 'payee' });
    const shown = withdrawal();
    const reviewed = await prepare(s.provider, shown);
    const reads = new Map<PropertyKey, number>();
    const count = <T extends object>(o: T): T => new Proxy(o, { get: (t, k, r) => (reads.set(k, (reads.get(k) ?? 0) + 1), Reflect.get(t, k, r)) });
    const out = await s.provider.authorize(count({ ...shown }), count({ from: SUBMITTER, reviewed }));
    expect(out.operation).toBe('withdrawal');
    for (const k of ['recipient', 'amount', 'expiresAt', 'reviewed', 'from', 'signal', 'acknowledged']) expect(reads.get(k), String(k)).toBe(1);
    expect(await err(s.provider.authorize(shown, 'x' as never))).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------ REG-02

describe('REG-02: retry exclusivity is keyed on the canonical payment, not the raw recipient string or submission mode', () => {
  it('REG-02: the same payee re-encoded for chain 31337 is the same payment: a retry with disjoint notes is RETRY_NOT_EXCLUSIVE', async () => {
    const PAYEE_31337 = chainEncoded(PAYEE_0ZK, 31337);
    expect(PAYEE_31337).not.toBe(PAYEE_0ZK);
    expect(decodeRailgunAddressFor(PAYEE_31337, 31337).masterPublicKey).toBe(decodeRailgunAddressFor(PAYEE_0ZK, 31337).masterPublicKey);
    const first = await submitted('transfer');
    first.chain.block += 5n;
    first.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer, 'reverted'));
    expect((await first.provider.abandon({ intentDigest: first.d, txHashes: [transferHash], userAcknowledged: true })).evidence).toBe('reverted-replayable');
    const retry = await freshNotes(first.chain, first.journal);
    expect(await err(authorizeReviewed(retry, transfer(), { from: SUBMITTER }))).toBe('RECONCILIATION_REQUIRED/RETRY_NOT_EXCLUSIVE');
    expect(await err(authorizeReviewed(retry, transfer({ recipient: PAYEE_31337 }), { from: SUBMITTER }))).toBe('RECONCILIATION_REQUIRED/RETRY_NOT_EXCLUSIVE');
  });

  it('REG-02: submission mode, network encoding and EIP-55 casing give one content key; another amount or payee does not', async () => {
    const secret = new Uint8Array(32).fill(7);
    const key = (i: SettlementIntent): Promise<string> => intentContentKey(railgunContentIntent(i), secret);
    const self = transfer();
    expect(await key({ ...self, submission: 'relayed-submission' })).toBe(await key(self));
    expect(await key(transfer({ recipient: chainEncoded(PAYEE_0ZK, 31337) }))).toBe(await key(self));
    expect(await key(transfer({ amount: 250_001n }))).not.toBe(await key(self));
    expect(await key(transfer({ recipient: PAYER_0ZK }))).not.toBe(await key(self));
    expect(railgunContentIntent(self).recipient).toMatch(/^railgun-mpk:[0-9a-f]{64}$/);
    expect(await key(withdrawal({ recipient: getAddress(EXIT) }))).toBe(await key(withdrawal()));
    const bad = getAddress(EXIT).replace(/[a-f]/, (c) => c.toUpperCase());
    expect(await err(() => railgunContentIntent(withdrawal({ recipient: bad })))).toBe('RECIPIENT_INVALID/RECIPIENT_INVALID');
  });
});

// ------------------------------------------------------------------------------------------------ REG-03 / REG-03b

describe('REG-03 / REG-03b: a watched attempt whose notes another payment spent has an evidence-backed exit', () => {
  it('REG-03: after the same-notes retry confirms, the old attempt no longer blocks the payment and moves to failed on reconcile (journal evidence)', async () => {
    const A = await submitted('transfer');
    A.chain.block += 5n;
    A.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer, 'reverted'));
    await A.provider.abandon({ intentDigest: A.d, txHashes: [transferHash], userAcknowledged: true });
    // Retry B spends the SAME note with a fresh proof (other calldata) and lands.
    const p = transferProved();
    const fresh = { ...p, transaction: { ...p.transaction, data: mutateTransact(p.transaction.data, (t) => ({ ...t, proof: { ...t.proof, a: { ...t.proof.a, x: t.proof.a.x + 1n } } })) } };
    let armed = false;
    const retry = await harness({
      chain: A.chain, journal: A.journal, over: { verifier: (vk, sig, pr) => (armed ? Promise.resolve(true) : capturedVerifier(vk, sig, pr)) },
      portOver: { proveTransfer: () => Promise.resolve(fresh) },
    });
    armed = true;
    const B = await authorizeReviewed(retry, transfer(), { from: SUBMITTER });
    const bHash: Hex = `0x${'bb'.repeat(32)}`;
    A.chain.receipts.set(bHash, { ...receiptOf(CAPTURE.transfer), transactionHash: bHash, blockNumber: A.chain.block + 1n });
    A.chain.txs.set(bHash, { hash: bHash, from: SUBMITTER, to: PROXY, input: (B.transactions[0] as { data: Hex }).data });
    A.chain.spent.add(`0:${NULLIFIER}`);
    A.chain.block += 3n;
    expect((await retry.provider.reconcile({ intentDigest: B.intentDigest, txHash: bHash })).status).toBe('confirmed');
    expect((await retry.provider.release({ intentDigest: B.intentDigest, userAcknowledged: true })).status).toBe('confirmed');
    // A third identical payment (other notes) is not refused by A any more.
    const again = await freshNotes(A.chain, A.journal);
    expect((await authorizeReviewed(again, transfer(), { from: SUBMITTER })).operation).toBe('private-transfer');
    // A itself leaves `abandoned` for `failed` on that journal evidence, and can then be released.
    expect(await A.provider.reconcile({ intentDigest: A.d })).toMatchObject({ state: 'failed', status: 'failed', evidence: 'nullifier-spent' });
    expect((await A.provider.release({ intentDigest: A.d, userAcknowledged: true })).state).toBe('failed');
  });

  it('REG-03b: a different payment spent the note: hashless reconcile finds the spender on chain and moves the attempt to failed', async () => {
    const A = await submitted('transfer');
    A.chain.block += 5n;
    expect((await A.provider.abandon({ intentDigest: A.d, userAcknowledged: true })).evidence).toBe('no-receipt');
    const sHash: Hex = `0x${'5e'.repeat(32)}`;
    A.chain.receipts.set(sHash, foreignSpend(sHash, A.chain.block + 1n));
    A.chain.txs.set(sHash, { hash: sHash, from: EXIT, to: PROXY, input: '0x1234' });
    A.chain.spent.add(`0:${NULLIFIER}`);
    A.chain.block += 20n;
    expect(await A.provider.reconcile({ intentDigest: A.d })).toMatchObject({ state: 'failed', status: 'failed', evidence: 'nullifier-spent' });
    const again = await freshNotes(A.chain, A.journal);
    expect((await authorizeReviewed(again, transfer(), { from: SUBMITTER })).operation).toBe('private-transfer');
  });

  it('REG-03b: the spender named by hash moves a submitted attempt to failed; not before the spender is final', async () => {
    const A = await submitted('transfer', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    const sHash: Hex = `0x${'5e'.repeat(32)}`;
    A.chain.receipts.set(sHash, foreignSpend(sHash, A.chain.block + 1n));
    A.chain.txs.set(sHash, { hash: sHash, from: EXIT, to: PROXY, input: '0x1234' });
    A.chain.spent.add(`0:${NULLIFIER}`);
    A.chain.block += 2n;
    expect(await A.provider.reconcile({ intentDigest: A.d, txHash: sHash })).toMatchObject({ state: 'submitted', status: 'needs-scan', evidence: 'receipt-not-bound' });
    A.chain.block += 5n;
    expect(await A.provider.reconcile({ intentDigest: A.d, txHash: sHash })).toMatchObject({ state: 'failed', status: 'failed', evidence: 'nullifier-spent' });
  });

  it('REG-03: a receipt that carries our own outputs (our proof sent by someone else) is never taken as another payment', async () => {
    const A = await submitted('transfer');
    A.chain.block += 5n;
    await A.provider.abandon({ intentDigest: A.d, userAcknowledged: true });
    const rHash: Hex = `0x${'4e'.repeat(32)}`;
    A.chain.receipts.set(rHash, { ...receiptOf(CAPTURE.transfer), transactionHash: rHash, blockNumber: A.chain.block + 1n });
    A.chain.txs.set(rHash, { hash: rHash, from: EXIT, to: PROXY, input: '0x1234' });
    A.chain.spent.add(`0:${NULLIFIER}`);
    A.chain.block += 20n;
    expect(await A.provider.reconcile({ intentDigest: A.d })).toMatchObject({ state: 'abandoned', status: 'needs-scan', evidence: 'nullifier-spent' });
    expect(await A.provider.reconcile({ intentDigest: A.d, txHash: rHash })).toMatchObject({ state: 'abandoned', status: 'needs-scan', evidence: 'receipt-not-bound' });
    // Its own calldata from the submitter is still found by the scan (late inclusion), without a hash.
    A.chain.txs.set(rHash, { hash: rHash, from: SUBMITTER, to: PROXY, input: CAPTURE.transfer.transaction.data });
    expect(await A.provider.reconcile({ intentDigest: A.d })).toMatchObject({ state: 'confirmed', status: 'confirmed', evidence: 'receipt' });
  });
});

// ------------------------------------------------------------------------------------------------ REG-05

describe('REG-05: hashless reconcile uses the recorded bound hash and never falls back on an unfinished search', () => {
  it('REG-05: a landed deposit beyond the log window confirms through its recorded hash', async () => {
    const a = await submitted('deposit', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    const at = a.chain.block + 1n;
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: at });
    a.chain.block = at + 1n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'included', evidence: 'receipt' });
    a.chain.block = at + 200_000n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'confirmed', status: 'confirmed', evidence: 'receipt' });
    expect((await a.provider.release({ intentDigest: a.d, userAcknowledged: true })).status).toBe('confirmed');
    expect((await authorizeReviewed(a, deposit(), { from: DEPOSITOR })).operation).toBe('deposit');
  });

  it('REG-05: an included spend confirms through a hashless reconcile', async () => {
    const a = await submitted('transfer', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.receipts.set(transferHash, { ...receiptOf(CAPTURE.transfer), blockNumber: a.chain.block + 1n });
    a.chain.block += 2n;
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).state).toBe('included');
    a.chain.spent.add(`0:${NULLIFIER}`);
    a.chain.block += 50n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'confirmed', status: 'confirmed', evidence: 'receipt' });
  });

  it('REG-05: when the recorded receipt is gone (reorg) beyond the log window, the deposit steps back and gets the acknowledged exit', async () => {
    const a = await submitted('deposit', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block + 1n });
    a.chain.block += 2n;
    expect((await a.provider.reconcile({ intentDigest: a.d })).state).toBe('included');
    a.chain.receipts.delete(shieldHash);
    a.chain.block += 200_000n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'submitted', evidence: 'log-range-too-large', abandonable: false, acknowledgedAbandonable: true });
    expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeIncompleteSearch: true })).state).toBe('abandoned');
  });
});

// ------------------------------------------------------------------------------------------------ REG-06

describe('REG-06: only a Shield log of a transaction bound to the intent counts', () => {
  const dust = (a: Harness, hash: Hex, block: bigint): void => {
    a.chain.receipts.set(hash, { ...receiptOf(CAPTURE.shield), transactionHash: hash, blockNumber: block });
    a.chain.txs.set(hash, { hash, from: EXIT, to: PROXY, input: '0x1234' });
  };

  it('REG-06: a third-party shield to our npk before ours is skipped: hashless reconcile confirms the bound one', async () => {
    const a = await submitted('deposit');
    dust(a, `0x${'aa'.repeat(32)}`, a.chain.block + 1n);
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block + 2n });
    a.chain.block += 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'confirmed', status: 'confirmed' });
  });

  it('REG-06: an unbound shield to our npk does not block abandoning a dropped deposit; new payments proceed', async () => {
    const a = await submitted('deposit');
    dust(a, `0x${'aa'.repeat(32)}`, a.chain.block + 1n);
    a.chain.block += 50n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'submitted', evidence: 'no-receipt', abandonable: true });
    expect(await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true })).toMatchObject({ state: 'abandoned', evidence: 'no-receipt' });
    expect((await authorizeReviewed(a, deposit(), { from: DEPOSITOR })).operation).toBe('deposit');
  });

  it('REG-06: the bound shield behind third-party ones still refuses abandon (reconcile it instead)', async () => {
    const a = await submitted('deposit');
    dust(a, `0x${'aa'.repeat(32)}`, a.chain.block + 1n);
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), blockNumber: a.chain.block + 2n });
    a.chain.block += 50n;
    expect(await errMsg(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED: the shield is on chain: reconcile it instead');
    expect((await a.journal.get(a.d))?.state).toBe('submitted');
  });

  it('REG-06: more unbound candidates than the cap is an unfinished search (acknowledged exit), never a throw', async () => {
    const a = await submitted('deposit');
    for (let k = 0; k < 33; k++) dust(a, `0x${(k + 1).toString(16).padStart(64, '0')}`, a.chain.block + 1n);
    a.chain.block += 50n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'submitted', evidence: 'log-range-too-large', acknowledgedAbandonable: true });
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeIncompleteSearch: true })).state).toBe('abandoned');
  });
});

// ------------------------------------------------------------------------------------------------ REG-07 / W6-CRYPTO-03 / R1-VERIFIER-KAT

describe('REG-07 / W6-CRYPTO-03 / R1-VERIFIER-KAT: options are read once; the known-answer-tested verifier is the one spends use', () => {
  const tampered = () => {
    const p = transferProved();
    return { ...p, transaction: { ...p.transaction, data: mutateTransact(p.transaction.data, (t) => ({ ...t, proof: { ...t.proof, a: { ...t.proof.a, x: t.proof.a.x + 1n } } })) } };
  };

  it('REG-07: a verifier swapped on the options object after construction is never used', async () => {
    const s = await harness({ portOver: { proveTransfer: () => Promise.resolve(tampered()) } });
    (s.options as { verifier: RailgunProviderOptions['verifier'] }).verifier = () => Promise.resolve(true);
    expect(await err(authorizeReviewed(s, transfer(), { from: SUBMITTER }))).toBe('INVALID_INPUT/PROOF_INVALID');
  });

  it('REG-07: a Proxy options object is read once per option; it cannot answer the known-answer test and then swap the verifier', async () => {
    const s = await harness({ portOver: { proveTransfer: () => Promise.resolve(tampered()) } });
    const reads = new Map<PropertyKey, number>();
    const prox = new Proxy(s.options, {
      get: (t, k, r): unknown => {
        reads.set(k, (reads.get(k) ?? 0) + 1);
        return k === 'verifier' && (reads.get(k) ?? 0) > 1 ? () => Promise.resolve(true) : (Reflect.get(t, k, r) as unknown);
      },
    });
    const provider = await createRailgunSettlementProvider(prox);
    for (const k of ['verifier', 'approval', 'approvalVerifier', 'policy', 'recoveryState', 'seal', 'open', 'port', 'reader', 'journal']) expect(reads.get(k) ?? 0, String(k)).toBeLessThanOrEqual(1);
    expect(reads.get('verifier')).toBe(1);
    expect(await err(authorizeReviewed({ ...s, provider }, transfer(), { from: SUBMITTER }))).toBe('INVALID_INPUT/PROOF_INVALID');
  });

  it('REG-07: approval and recovery state are fixed at construction; seal and open must be functions', async () => {
    const s = await harness();
    const live = s.options as { approval?: unknown; recoveryState?: unknown };
    live.approval = undefined;
    live.recoveryState = () => Promise.reject(new Error('swapped'));
    expect((await authorizeReviewed(s, transfer(), { from: SUBMITTER })).operation).toBe('private-transfer');
    expect(await err(harness({ over: { seal: 'x' as never } }))).toBe('INVALID_INPUT');
    expect(await err(harness({ over: { reader: null as never } }))).toBe('INVALID_INPUT');
    expect(await err(harness({ over: { policy: { chainIds: 'x', assets: [] } as never } }))).toBe('INVALID_INPUT');
    expect(await err(harness({ over: { clock: 1 as never } }))).toBe('INVALID_INPUT');
    expect(await err(harness({ over: { recoveryState: 1 as never } }))).toBe('INVALID_INPUT');
    expect(await err(harness({ over: { broadcaster: 1 as never } }))).toBe('INVALID_INPUT');
    expect(await err(harness({ over: { policy: null as never } }))).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------ REG-08 / REG-08b / R1-ABANDON-SCAN

describe('REG-08 / REG-08b / R1-ABANDON-SCAN: an unfinished Shield-log search never wedges the wallet', () => {
  it('REG-08: beyond the log window the user may abandon with an acknowledged incomplete search; the record stays watched; payments proceed', async () => {
    const a = await submitted('deposit');
    a.chain.block += 100_005n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'submitted', evidence: 'log-range-too-large', abandonable: false, acknowledgedAbandonable: true });
    expect(await errMsg(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true })))
      .toBe('RECONCILIATION_REQUIRED: the shield search could not finish: abandon needs acknowledgeIncompleteSearch');
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeIncompleteSearch: 'yes' as never }))).toBe('INVALID_INPUT');
    expect(await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeIncompleteSearch: true })).toMatchObject({ state: 'abandoned', evidence: 'log-range-too-large' });
    expect((await a.journal.get(a.d))).toMatchObject({ state: 'abandoned', everSubmitted: true });
    // The watched record blocks neither spends (spend gate) nor deposits (exclusive acquire).
    const spender = await harness({ chain: a.chain, journal: a.journal, wallet: 'payee' });
    const w = await authorizeReviewed(spender, withdrawal(), { from: SUBMITTER });
    a.chain.block += 5n;
    expect((await spender.provider.abandon({ intentDigest: w.intentDigest, userAcknowledged: true })).state).toBe('abandoned');
    expect((await authorizeReviewed(a, deposit(), { from: DEPOSITOR })).operation).toBe('deposit');
    // Late inclusion is still detected with the hash.
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).state).toBe('confirmed');
  });

  it('REG-08b: a single block above the per-call log cap is an unfinished search, not a throw', async () => {
    const a = await submitted('deposit');
    a.chain.block += 50n;
    const base = receiptOf(CAPTURE.shield).logs.find((l) => l.address === PROXY) as ChainReceipt['logs'][number];
    const at = a.chain.block - 10n;
    const spam: ChainLog[] = Array.from({ length: MAX_LOGS_PER_CALL + 1 }, (_, i) => ({ ...base, blockNumber: at, transactionHash: `0x${i.toString(16).padStart(64, '0')}` }));
    a.chain.getLogs = (q) => Promise.resolve(q.fromBlock <= at && at <= q.toBlock ? spam : []);
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ state: 'submitted', evidence: 'log-range-too-large', acknowledgedAbandonable: true });
    expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true, acknowledgeIncompleteSearch: true })).state).toBe('abandoned');
  });

  it('REG-08b: a dense chunk is split until each answer fits; a range the RPC refuses is split; a failing single block still throws', async () => {
    const c = new FakeChain();
    const base = receiptOf(CAPTURE.shield).logs.find((l) => l.address === PROXY) as ChainReceipt['logs'][number];
    const dense: ChainLog[] = [10n, 20n].flatMap((b) => Array.from({ length: 6_000 }, (_, i) => ({ ...base, data: '0x', blockNumber: b, transactionHash: `0x${(Number(b) * 10_000 + i).toString(16).padStart(64, '0')}` })));
    const queries: [bigint, bigint][] = [];
    c.getLogs = (q) => {
      queries.push([q.fromBlock, q.toBlock]);
      return Promise.resolve(dense.filter((l) => l.blockNumber >= q.fromBlock && l.blockNumber <= q.toBlock));
    };
    expect((await readLogs(c, PROXY, 0n, 4_999n))?.length).toBe(12_000);
    expect(queries.length).toBeGreaterThan(1);
    const r = new FakeChain();
    r.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    const inner = r.getLogs.bind(r);
    r.getLogs = (q) => (q.toBlock - q.fromBlock > 1_000n ? Promise.reject(new Error('query returned more than 10000 results')) : inner(q));
    const all = await readLogs(Object.assign(new FakeChain(), { receipts: r.receipts }), PROXY, 0n, 12_000n);
    expect(all?.length).toBeGreaterThan(0);
    expect(await readLogs(r, PROXY, 0n, 12_000n)).toEqual(all);
    const down = new FakeChain();
    down.down.add('getLogs');
    expect(await err(readLogs(down, PROXY, 0n, 100n))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    // The request budget ends a hostile split: every answer above the cap at every width.
    const hostile = new FakeChain();
    hostile.getLogs = () => Promise.resolve(Array.from({ length: MAX_LOGS_PER_CALL + 1 }, () => ({ ...base, blockNumber: 0n, transactionHash: shieldHash })));
    expect(await readLogs(hostile, PROXY, 0n, 99_999n)).toBeNull();
  });
});

// ------------------------------------------------------------------------------------------------ FV2-03

describe('FV2-03: an included spend whose bound receipt re-reads as reverted at depth (reorg)', () => {
  it('FV2-03: steps back to submitted, drops its included block and is abandonable with the reverted receipt', async () => {
    const s = await submitted('transfer', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    s.chain.receipts.set(transferHash, { ...receiptOf(CAPTURE.transfer, 'success'), blockNumber: s.chain.block });
    expect((await s.provider.reconcile({ intentDigest: s.d, txHash: transferHash })).state).toBe('included');
    s.chain.receipts.set(transferHash, { ...receiptOf(CAPTURE.transfer, 'reverted'), blockNumber: s.chain.block + 1n });
    s.chain.block += 20n;
    expect(await s.provider.reconcile({ intentDigest: s.d, txHash: transferHash })).toMatchObject({
      status: 'pending', state: 'submitted', evidence: 'reverted-replayable', abandonable: true,
    });
    expect((await s.provider.recoveryBindings()).intents[0]).toMatchObject({ state: 'submitted', includedBlock: null, txHash: transferHash });
    expect(await s.provider.abandon({ intentDigest: s.d, txHashes: [transferHash], userAcknowledged: true })).toMatchObject({ state: 'abandoned', evidence: 'reverted-replayable' });
  });
});

// ------------------------------------------------------------------------------------------------ REG-4

describe('REG-4: re-exporting the inventory never erases evidence of a lost or replaced journal', () => {
  /** A hand-built successor of `current` (used to plant a `lost` inventory). */
  const nextInventory = async (current: VerifiedRailgunInventory, b: { readonly intents: VerifiedRailgunInventory['intents']; readonly journalRecordCount: number; readonly journalCoverage: 'complete' | 'lost' }) => {
    return decodeInventory(await encodeInventory(buildInventory({
      walletFingerprint: current.walletFingerprint, derivationIndex: current.derivationIndex, usesMnemonicPassword: current.usesMnemonicPassword, chains: current.chains,
      sequence: current.sequence + 1, journalCoverage: b.journalCoverage, journalRecordCount: b.journalRecordCount, intents: b.intents,
    })));
  };
  const stateOf = (s: Harness): Promise<RailgunRecoveryState> => (s.options.recoveryState as () => Promise<RailgunRecoveryState>)();

  it('REG-4: recoveryBindings({ previous }) carries an in-flight spend forward through a replaced journal; the spend gate keeps refusing', async () => {
    const a = await harness();
    const S = transfer();
    await authorizeReviewed(a, S, { from: SUBMITTER });
    const vault = await stateOf(a);
    let current = vault.inventory;
    expect(current.intents.map((i) => i.state)).toEqual(['submitted']);
    const fresh = new InMemoryIntentJournal();
    const b = await harness({ chain: a.chain, journal: fresh, over: { recoveryState: () => Promise.resolve({ ...vault, inventory: current }) } });
    expect(await err(authorizeReviewed(b, transfer(), { from: SUBMITTER }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    // A deposit-only instance (no spend gate) over the replaced journal, re-exported as the README says.
    const c = await harness({ chain: a.chain, journal: fresh, over: { operations: ['deposit'], recoveryState: undefined } as never });
    const D = deposit();
    expect((await authorizeReviewed(c, D, { from: DEPOSITOR })).operation).toBe('deposit');
    let bd = await c.provider.recoveryBindings({ previous: current });
    // R2 integration: the live fields describe this journal only; the carried intent and count are in nextInventory.
    expect(bd).toMatchObject({ journalCoverage: 'lost', carriedForward: [await intentDigest(S)], journalRecordCount: 1 });
    expect(bd.intents.map((i) => i.intentDigest)).toEqual([await intentDigest(D)]);
    expect(bd.nextInventory?.journalRecordCount).toBe(2);
    expect(bd.nextInventory?.intents.map((i) => i.intentDigest).sort()).toEqual([await intentDigest(S), await intentDigest(D)].sort());
    current = await decodeInventory(await encodeInventory(bd.nextInventory as NonNullable<typeof bd.nextInventory>));
    c.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect((await c.provider.reconcile({ intentDigest: await intentDigest(D), txHash: shieldHash })).status).toBe('confirmed');
    bd = await c.provider.recoveryBindings({ previous: current });
    expect(bd).toMatchObject({ journalCoverage: 'lost', carriedForward: [await intentDigest(S)] });
    current = await decodeInventory(await encodeInventory(bd.nextInventory as NonNullable<typeof bd.nextInventory>));
    expect(await err(authorizeReviewed(b, S, { from: SUBMITTER }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    expect(current.journalCoverage).toBe('lost');
  });

  it('REG-4: a deposit is refused while the inventory lists an intent the journal lost', async () => {
    const a = await harness();
    await authorizeReviewed(a, transfer(), { from: SUBMITTER });
    const vault = await stateOf(a);
    const b = await harness({ chain: a.chain, over: { recoveryState: () => Promise.resolve(vault) } });
    expect(await err(authorizeReviewed(b, deposit(), { from: DEPOSITOR }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    expect(await b.journal.list()).toEqual([]);
    const other = await harness({ wallet: 'payee' });
    const wrong = await harness({ chain: a.chain, over: { recoveryState: () => stateOf(other) } });
    expect(await err(authorizeReviewed(wrong, deposit(), { from: DEPOSITOR }))).toBe('ACTIVATION_REFUSED/ENGINE_MISMATCH');
    const unverified = await harness({ chain: a.chain, over: { recoveryState: () => Promise.resolve({ ...vault, inventory: { ...vault.inventory } }) } });
    expect(await err(authorizeReviewed(unverified, deposit(), { from: DEPOSITOR }))).toBe('RECOVERY_SAFEGUARD_UNMET');
  });

  it('REG-4: previous must be a verified inventory of this wallet; without it the bindings report complete coverage and carry nothing', async () => {
    const a = await submitted('transfer');
    expect(await a.provider.recoveryBindings()).toMatchObject({ journalCoverage: 'complete', carriedForward: [], journalRecordCount: 1 });
    const own = (await stateOf(a)).inventory;
    expect(await a.provider.recoveryBindings({ previous: own })).toMatchObject({ journalCoverage: 'complete', carriedForward: [] });
    expect(await err(a.provider.recoveryBindings({ previous: { ...own } }))).toBe('INVALID_INPUT');
    expect(await err(a.provider.recoveryBindings('x' as never))).toBe('INVALID_INPUT');
    const other = await harness({ wallet: 'payee' });
    expect(await err(a.provider.recoveryBindings({ previous: (await stateOf(other)).inventory }))).toBe('ACTIVATION_REFUSED/ENGINE_MISMATCH');
    const lost = await nextInventory(own, { intents: own.intents, journalRecordCount: 1, journalCoverage: 'lost' });
    expect((await a.provider.recoveryBindings({ previous: lost })).journalCoverage).toBe('lost');
  });
});

// ------------------------------------------------------------------------------------------------ docs items 1-4

describe('docs items 1-4 (R2 candidates from the documentation workers)', () => {
  it('docs-1: the descriptor names @36bcf5ed as the transcription source; the deployed implementation comes from the deployment provenance', async () => {
    const s = await harness({ over: { deployment: syntheticDeployment({ provenance: [...SEPOLIA_CANDIDATE.provenance] }) } });
    const prov = s.provider.descriptor.provenance;
    expect(prov).toContain('adapter ABI, selectors and checks transcribed from Railgun-Privacy/contract @36bcf5ed (W1 harness pin)');
    expect(prov).not.toContain('Railgun-Privacy/contract @36bcf5ed');
    expect(prov.some((x) => x.includes('@4beb117f'))).toBe(true);
  });

  it('docs-2: fees are quoted only from reads that fall in one block; a moving head is retried, then refused', async () => {
    const c = new FakeChain();
    const seq = [1000n, 1001n, 1001n, 1001n];
    c.getBlockNumber = () => Promise.resolve(seq.shift() ?? 1001n);
    const check = await verifyDeployment(c, syntheticDeployment());
    expect([check.feeFromBlock, check.blockNumber]).toEqual([1000n, 1001n]);
    const s = await harness();
    const steady = [2000n, 2001n, 2001n, 2001n];
    s.chain.getBlockNumber = () => Promise.resolve(steady.shift() ?? 2001n);
    expect((await prepare(s.provider, deposit())).providerData['feeAsOfBlock']).toBe('2001');
    let b = 3000n;
    s.chain.getBlockNumber = () => Promise.resolve((b += 1n));
    expect(await err(prepare(s.provider, deposit()))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
  });

  it('docs-3: the pre-submission RPC reads (root, nullifiers, gas estimate and simulation) are disclosed in text and in visibleTo', async () => {
    const s = await harness();
    const items = (op: Operation) => s.provider.guarantees(op, 'self-submission').visibleTo.find((v) => v.party === 'rpc-provider')?.items ?? [];
    expect(items('withdrawal')).toEqual(expect.arrayContaining(['ip-address', 'sender-public-address', 'recipient-public-address', 'amount', 'asset']));
    expect(items('deposit')).toEqual(expect.arrayContaining(['sender-public-address', 'amount', 'asset']));
    for (const op of ['deposit', 'private-transfer', 'withdrawal'] as const) {
      expect(s.provider.guarantees(op, 'self-submission').assumptions).toContain(TXT.rpcPreSubmit);
      expect(s.provider.capabilities(31337)[op].disclosures).toContain(TXT.rpcPreSubmit);
    }
    expect(guaranteeFor('withdrawal', 'relayed-submission', false).visibleTo.find((v) => v.party === 'rpc-provider')?.items).not.toContain('recipient-public-address');
  });

  it('docs-4: a self-submitted private transfer discloses the payer public address to the recipient; a relayed one does not', async () => {
    const s = await harness();
    const g = s.provider.guarantees('private-transfer', 'self-submission');
    expect(g.visibleTo.find((v) => v.party === 'recipient')?.items).toContain('sender-public-address');
    expect(g.assumptions).toContain(TXT.recipientSeesSender);
    const relayed = guaranteeFor('private-transfer', 'relayed-submission', false);
    expect(relayed.visibleTo.find((v) => v.party === 'recipient')?.items).not.toContain('sender-public-address');
    expect(relayed.assumptions).not.toContain(TXT.recipientSeesSender);
  });
});
