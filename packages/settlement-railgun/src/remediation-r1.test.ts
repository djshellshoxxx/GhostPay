// R1 regression tests for the W6 work package B findings and the B extras (W1c D1/D1b/D3/INFO, W5). Each test is named
// with its finding id and was written to fail on the pre-R1 code (red log: scratchpad fixb-red.log).
import {
  InMemoryIntentJournal, SYNTHETIC_TUSD, SettlementError, createIntent, createNetworkPolicy, intentDigest, runProviderConformance, validateCapabilityMatrix,
  validateGuarantees, type ExternalParty, type JournalRecord, type Operation, type SettlementIntent,
} from '@ghostpay/settlement-provider';
import { encodeAbiParameters, keccak256, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { canonicalVkeyDigest, normalizeVkey, officialArtifactPins } from './artifacts.js';
import { ANNOTATION_DATA_BYTES, checkTransact, decodeTransact } from './calldata.js';
import { MAX_LOG_RANGE_BLOCKS, SHIELD_TOPIC, VERIFICATION_BYPASS, decodeUnshieldLog, estimateGasFrom, railgunViewAbi, readLogs } from './chain.js';
import { SEPOLIA_CANDIDATE, railgunDeploymentDigest, validateDeployment } from './deployment.js';
import { TXT } from './disclosures.js';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import { checkPoiLists, checkProved, checkUnsignedTx, type BroadcasterQuote, type ChainLog, type ChainReceipt, type RailgunEnginePort } from './port.js';
import { type AuthorizeContext, type RailgunProviderOptions, type SealContext } from './provider.js';
import { RAILGUN_RECOVERY_REQUIREMENTS } from './recovery/index.js';
import {
  DEPOSITOR, EXIT, FIX, NOW, PAYEE_0ZK, PAYER_0ZK, PIN_01X02, POI_LIST_KEY, PROXY, SUBMITTER, TOKEN, authorizeReviewed, capturedVerifier, FakeChain, fakePort, harness,
  lower, mutateTransact, prepare, receiptOf, syntheticDeployment, toUnsigned, transferProved, transferRules, type Harness, type HarnessOptions,
} from './testkit.testutil.js';
import { BN254_BASE_FIELD, list } from './util.js';
import { VERIFIER_KAT } from './verifier-kat.js';

const SEPOLIA = 11155111;
const intent = (operation: Operation, amount: bigint, recipient: string, over: Partial<SettlementIntent> = {}): SettlementIntent => createIntent({
  providerId: 'railgun-v2', operation, submission: 'self-submission', chainId: 31337, asset: TOKEN, amount, recipient, createdAt: NOW, expiresAt: NOW + 600, ...over,
});
const deposit = (o: Partial<SettlementIntent> = {}) => intent('deposit', 1_000_000n, PAYER_0ZK, o);
const transfer = (o: Partial<SettlementIntent> = {}) => intent('private-transfer', 250_000n, PAYEE_0ZK, o);
const withdrawal = (o: Partial<SettlementIntent> = {}) => intent('withdrawal', 100_000n, EXIT, o);
const ctx: AuthorizeContext = { from: SUBMITTER };
const dctx: AuthorizeContext = { from: DEPOSITOR };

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

const sepoliaDeployment = (over: Record<string, unknown> = {}) =>
  syntheticDeployment({ id: 'sepolia-shaped-test', chainId: SEPOLIA, status: 'owner-approved', poiRequired: true, poiListKeys: [POI_LIST_KEY], artifacts: officialArtifactPins(), ...over });
function sepolia(over: Partial<RailgunProviderOptions> = {}, portOver: Partial<RailgunEnginePort> = {}): Promise<Harness> {
  return harness({
    over: { deployment: sepoliaDeployment(), approvalVerifier: () => true, ...over },
    policy: createNetworkPolicy({ chainIds: [SEPOLIA], assets: [{ ...FIX, chainId: SEPOLIA, status: 'owner-approved' }] }),
    portOver: { status: () => Promise.resolve({ ready: true, chainId: SEPOLIA, proxy: PROXY, poiRequired: true }), poiNodeStatus: () => Promise.resolve('reachable'), ...portOver },
  });
}
const sTransfer = (o: Partial<SettlementIntent> = {}) => transfer({ chainId: SEPOLIA, ...o });
const ack = (...p: ExternalParty[]): AuthorizeContext => ({ ...ctx, acknowledged: p });
const SPEND_ACK: ExternalParty[] = ['eligibility-service', 'indexer', 'artifact-host'];

const H = (s: string): Hex => lower(s);
const transferHash = H(CAPTURE.transfer.receipt.transactionHash);
const unshieldHash = H(CAPTURE.unshield.receipt.transactionHash);
const shieldHash = H(CAPTURE.shield.receipt.transactionHash);

async function submitted(op: 'transfer' | 'withdrawal' | 'deposit', h: HarnessOptions = {}) {
  const s = await harness({ ...h, ...(op === 'withdrawal' ? { wallet: 'payee' as const } : {}) });
  const i = op === 'transfer' ? transfer() : op === 'withdrawal' ? withdrawal() : deposit();
  const out = await authorizeReviewed(s, i, op === 'deposit' ? dctx : ctx);
  return { ...s, i, d: await intentDigest(i), out };
}

// ------------------------------------------------------------------------------------------------ W6-03 / W6-10 / W1c D3

describe('W6-03 / W6-10: receipts are attributed by transaction binding and finality depth', () => {
  it('W6-03: a reverted receipt of a foreign transaction to the proxy is not attributed (needs-scan, never failed)', async () => {
    const a = await submitted('transfer');
    a.chain.receipts.set(unshieldHash, receiptOf(CAPTURE.unshield, 'reverted'));
    const r = await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash });
    expect(r).toMatchObject({ status: 'needs-scan', evidence: 'receipt-not-bound', state: 'submitted' });
    expect((await a.journal.get(a.d))?.state).toBe('submitted');
  });
  it('W6-03: a receipt of our calldata sent by another address is not attributed under self-submission', async () => {
    const a = await submitted('transfer');
    a.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer));
    a.chain.txs.set(transferHash, { hash: transferHash, from: EXIT, to: PROXY, input: CAPTURE.transfer.transaction.data });
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).toMatchObject({ status: 'needs-scan', evidence: 'receipt-not-bound' });
    a.chain.txs.delete(transferHash);
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).evidence).toBe('receipt-not-bound');
  });
  it('W6-03: a bound reverted spend with unspent nullifiers stays pending (replayable proof), never failed', async () => {
    const a = await submitted('transfer');
    a.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer, 'reverted'));
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).toMatchObject({ status: 'pending', evidence: 'reverted-replayable', state: 'submitted' });
    a.chain.spent.add(`0:${lower(CAPTURE.transfer.nullifiers[0] as string)}`);
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).toMatchObject({ status: 'needs-scan', evidence: 'nullifier-spent' });
  });
  it('W6-10: a reverted receipt is final only at the deployment depth; the deployment pins one depth', async () => {
    const a = await submitted('deposit', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield, 'reverted'));
    a.chain.block = BigInt(CAPTURE.shield.receipt.blockNumber);
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).toMatchObject({ status: 'pending', evidence: 'reverted-not-final' });
    a.chain.block += 2n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).toMatchObject({ status: 'failed', state: 'failed' });
    expect(SEPOLIA_CANDIDATE.minConfirmations).toBe(12);
    expect(syntheticDeployment().minConfirmations).toBe(1);
    expect(sepoliaDeployment().minConfirmations).toBe(12);
    expect(await err(() => sepoliaDeployment({ minConfirmations: 2 }))).toBe('INVALID_INPUT/DEPLOYMENT_INVALID');
    expect(await err(() => syntheticDeployment({ minConfirmations: 0 }))).toBe('INVALID_INPUT/DEPLOYMENT_INVALID');
    expect(await err(() => syntheticDeployment({ minConfirmations: 10_001 }))).toBe('INVALID_INPUT/DEPLOYMENT_INVALID');
    expect('minConfirmations' in a.options).toBe(false);
  });
  it('W6-10: a successful receipt is included before the depth and confirmed at it', async () => {
    const a = await submitted('withdrawal', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.receipts.set(unshieldHash, receiptOf(CAPTURE.unshield));
    a.chain.block = BigInt(CAPTURE.unshield.receipt.blockNumber) + 1n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash })).toMatchObject({ status: 'included', state: 'included' });
    a.chain.block += 1n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash })).toMatchObject({ status: 'confirmed', state: 'confirmed', feeCheck: 'match' });
  });
  it('W1c-D3: a successful bound receipt without our Shield note is refused, not confirmed', async () => {
    const a = await submitted('deposit');
    a.chain.receipts.set(shieldHash, { ...receiptOf(CAPTURE.shield), logs: [] });
    expect(await err(a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
  });
});

// ------------------------------------------------------------------------------------------------ W6-04 / RG-REC-06

describe('W6-04 / RG-REC-06: no record is stuck in submitted forever', () => {
  it('RG-REC-06: a deposit without a tx hash reconciles from its Shield log (bound to proxy, calldata and depositor)', async () => {
    const chain = new (await import('./testkit.testutil.js')).FakeChain();
    chain.block = BigInt(CAPTURE.shield.receipt.blockNumber) - 1n;
    const a = await submitted('deposit', { chain });
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', evidence: 'no-receipt', abandonable: false });
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    a.chain.block += 5n;
    const r = await a.provider.reconcile({ intentDigest: a.d });
    expect(r).toMatchObject({ status: 'confirmed', state: 'confirmed', evidence: 'receipt', feeCheck: 'match' });
    expect(a.chain.logQueries[0]?.fromBlock).toBe(BigInt(CAPTURE.shield.receipt.blockNumber) - 1n);
  });
  it('W6-04: a submitted deposit that never lands becomes abandonable at depth, abandon records evidence, late inclusion is still found', async () => {
    const chain = new (await import('./testkit.testutil.js')).FakeChain();
    chain.block = BigInt(CAPTURE.shield.receipt.blockNumber) - 1n;
    const a = await submitted('deposit', { chain });
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.block += 1n;
    expect((await a.provider.reconcile({ intentDigest: a.d })).abandonable).toBe(true);
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: false as never }))).toBe('CONSENT_REQUIRED');
    const ab = await a.provider.abandon({ intentDigest: a.d, txHashes: [`0x${'99'.repeat(32)}`], userAcknowledged: true });
    expect(ab).toMatchObject({ status: 'abandoned', state: 'abandoned' });
    const open = await a.guard.open();
    expect(open.find((x) => x.record.intentDigest === a.d)?.interruption.action).toBe('watch-late-inclusion');
    expect((await a.provider.reconcile({ intentDigest: a.d })).status).toBe('abandoned');
    // The signed shield lands later: reconcile finds it from the log and moves abandoned -> included -> confirmed.
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    a.chain.block += 10n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
  });
  it('W6-04: abandon refuses when a receipt exists, a nullifier is spent, or the state is final; pre-submission records abandon freely', async () => {
    const a = await submitted('transfer');
    a.chain.block += 5n;
    // R1-INT: a bound REVERTED spend at depth with unspent nullifiers is now abandonable (reverted-bound evidence,
    // integration-r1.test.ts); a successful receipt still refuses.
    a.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer));
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [transferHash], userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.receipts.delete(transferHash);
    a.chain.spent.add(`0:${lower(CAPTURE.transfer.nullifiers[0] as string)}`);
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.spent.clear();
    expect((await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true })).status).toBe('abandoned');
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    expect(await err(a.provider.abandon({ intentDigest: `sha256:${'0'.repeat(64)}`, userAcknowledged: true }))).toBe('INVALID_INPUT');
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: ['0x12'], userAcknowledged: true }))).toBe('INVALID_INPUT');
    // A crash while proving leaves `proving`; it blocks exclusive acquisition until abandoned.
    const b = await harness({ portOver: { proveTransfer: () => new Promise(() => undefined) }, over: { timeouts: { prove: 20 } } });
    const i = transfer();
    expect(await err(authorizeReviewed(b, i, ctx))).toBe('DEPENDENCY_UNAVAILABLE/PORT_TIMEOUT');
    const d = await intentDigest(i);
    expect((await b.journal.get(d))?.state).toBe('failed');
    const stuck = await harness();
    const j = transfer();
    const dj = await intentDigest(j);
    const rec = await stuck.guard.acquire(dj, new TextEncoder().encode(JSON.stringify({ v: 2, op: 'private-transfer', tree: 0, nullifiers: [], npk: null, txKeccak: [], submittedAtBlock: null, submitter: null, expected: null, feeCheck: null })));
    await stuck.guard.advance(dj, rec.version, 'proving', rec.payload);
    expect(await err(authorizeReviewed(stuck, withdrawal(), ctx))).toBe('DUPLICATE_AUTHORIZATION');
    expect((await stuck.provider.abandon({ intentDigest: dj, userAcknowledged: true })).state).toBe('abandoned');
  });
  it('W6-04: a failed submitted write on a deposit keeps the original error and does not mark the record failed', async () => {
    const journal = new InMemoryIntentJournal();
    const cas = journal.compareAndSet.bind(journal);
    journal.compareAndSet = (d: string, v: number, next: JournalRecord) => (next.state === 'submitted' ? Promise.reject(new Error('disk full')) : cas(d, v, next));
    const s = await harness({ journal });
    const i = deposit();
    expect(await err(authorizeReviewed(s, i, dctx))).toBe('JOURNAL_UNAVAILABLE');
    expect((await journal.get(await intentDigest(i)))?.state).toBe('authorized');
  });
});

// ------------------------------------------------------------------------------------------------ W6-08 / W6-01

describe('W6-08 / W6-01: authorization is bound to the reviewed quote and re-checks expiry', () => {
  it('W6-08: a fee change since review is refused before any journal write', async () => {
    const s = await harness({ wallet: 'payee' });
    const i = withdrawal();
    const reviewed = await prepare(s.provider, i);
    s.chain.fees.unshieldFee = 20n;
    expect(await err(s.provider.authorize(i, { ...ctx, reviewed }))).toBe('QUOTE_CHANGED');
    expect(await s.journal.list()).toEqual([]);
  });
  it('W6-08: authorize needs the reviewed quote of this intent, and never extends its expiry', async () => {
    const s = await harness();
    const i = transfer();
    expect(await err(s.provider.authorize(i, ctx))).toBe('CONSENT_REQUIRED');
    expect(await err(s.provider.authorize(i, { ...ctx, reviewed: await prepare(s.provider, transfer()) }))).toBe('INVALID_INPUT');
    const reviewed = await prepare(s.provider, i);
    const shorter = { ...reviewed, fees: { ...reviewed.fees, expiresAt: NOW + 60 } };
    const out = await s.provider.authorize(i, { ...ctx, reviewed: shorter });
    expect(out.fees.expiresAt).toBe(NOW + 60);
  });
  it('W6-08: a changed gas bound, deployment term or broadcaster term is refused', async () => {
    const s = await harness();
    const i = transfer();
    const reviewed = await prepare(s.provider, i);
    const gas = reviewed.fees.components.map((c) => (c.kind === 'network-gas' ? { ...c, amount: { kind: 'bounded' as const, min: 0n, max: 1n } } : c));
    expect(await err(s.provider.authorize(i, { ...ctx, reviewed: { ...reviewed, fees: { ...reviewed.fees, components: gas } } }))).toBe('QUOTE_CHANGED');
    expect(await err(s.provider.authorize(i, { ...ctx, reviewed: { ...reviewed, providerData: { ...reviewed.providerData, proxy: EXIT } } }))).toBe('QUOTE_CHANGED/QUOTE_CHANGED');
    expect(await s.journal.list()).toEqual([]);
  });
  it('W6-01: an intent expiry that passes while proving is re-checked before submitted', async () => {
    let t = NOW;
    const s = await harness({ over: { clock: () => t * 1000 }, portOver: { proveTransfer: (r) => { t = NOW + 601; return fakePort().proveTransfer(r); } } });
    const i = transfer();
    expect(await err(authorizeReviewed(s, i, ctx))).toBe('QUOTE_EXPIRED');
    expect((await s.journal.get(await intentDigest(i)))?.state).toBe('failed');
  });
  it('W6-01: a quote (fee disclosure) expiry that passes while proving is re-checked before submitted', async () => {
    let t = NOW;
    const s = await harness({ over: { clock: () => t * 1000 }, portOver: { proveTransfer: (r) => { t = NOW + 301; return fakePort().proveTransfer(r); } } });
    expect(await err(authorizeReviewed(s, transfer(), ctx))).toBe('QUOTE_EXPIRED');
  });
  it('W6-01: an owner approval that expires while proving refuses before submitted', async () => {
    let t = NOW;
    const s = await harness({ over: { clock: () => t * 1000 }, portOver: { proveTransfer: (r) => { t = NOW + 3601; return fakePort().proveTransfer(r); } } });
    const i = transfer();
    expect(await err(authorizeReviewed(s, i, ctx))).toBe('ACTIVATION_REFUSED');
    expect((await s.journal.get(await intentDigest(i)))?.state).toBe('failed');
  });
});

// ------------------------------------------------------------------------------------------------ W6-06

describe('W6-06: EIP-55', () => {
  it('W6-06: a withdrawal recipient with a wrong EIP-55 checksum is refused, not lowercased and paid', async () => {
    const s = await harness({ wallet: 'payee' });
    const good = CAPTURE.eoas.exit;
    const flipped = good.replace(/[a-f]/, (c) => c.toUpperCase());
    expect(flipped).not.toBe(good);
    expect(await err(prepare(s.provider, withdrawal({ recipient: flipped })))).toBe('RECIPIENT_INVALID/RECIPIENT_INVALID');
    expect((await prepare(s.provider, withdrawal({ recipient: good }))).operation).toBe('withdrawal');
    expect((await prepare(s.provider, withdrawal({ recipient: good.toLowerCase() }))).operation).toBe('withdrawal');
    expect(await err(prepare(s.provider, withdrawal({ recipient: `0x${'00'.repeat(20)}` })))).toBe('RECIPIENT_INVALID/RECIPIENT_INVALID');
    expect(await err(prepare(s.provider, withdrawal({ recipient: PROXY })))).toBe('RECIPIENT_INVALID/RECIPIENT_INVALID');
    expect(await err(prepare(s.provider, withdrawal({ recipient: PAYEE_0ZK })))).toBe('RECIPIENT_INVALID/RECIPIENT_INVALID');
  });
});

// ------------------------------------------------------------------------------------------------ W6-05 / W1c D1 / D1b

describe('W6-05 / W1c D1 / D1b: POI and deployment pins', () => {
  it('W1c-D1b/W6-05: the factory re-validates the deployment (a public deployment without POI is refused)', async () => {
    const raw = { ...sepoliaDeployment(), poiRequired: false, poiListKeys: [] } as never;
    expect(await err(sepolia({ deployment: raw }))).toBe('INVALID_INPUT/DEPLOYMENT_INVALID');
    expect(await err(harness({ over: { deployment: { ...syntheticDeployment(), proxy: '0xnope' } as never } }))).toBe('INVALID_INPUT/DEPLOYMENT_INVALID');
  });
  it('W6-05: poiListKeys are pinned exactly when POI is required', async () => {
    expect(SEPOLIA_CANDIDATE.poiListKeys).toEqual([POI_LIST_KEY]);
    expect(await err(() => sepoliaDeployment({ poiListKeys: [] }))).toBe('INVALID_INPUT/DEPLOYMENT_INVALID');
    expect(await err(() => sepoliaDeployment({ poiListKeys: ['ABC'] }))).toBe('INVALID_INPUT/DEPLOYMENT_INVALID');
    expect(await err(() => sepoliaDeployment({ poiListKeys: [POI_LIST_KEY, POI_LIST_KEY] }))).toBe('INVALID_INPUT/DEPLOYMENT_INVALID');
    expect(await err(() => syntheticDeployment({ poiListKeys: [POI_LIST_KEY] }))).toBe('INVALID_INPUT/DEPLOYMENT_INVALID');
    expect(validateDeployment(SEPOLIA_CANDIDATE)).toEqual(SEPOLIA_CANDIDATE);
  });
  it('W1c-D1: spends refuse when the engine enforces other, missing or stale POI lists', async () => {
    const q = { chainId: SEPOLIA, asset: TOKEN, amount: 10n };
    const status = async (portOver: Partial<RailgunEnginePort>) => (await (await sepolia({}, portOver)).provider.checkEligibility?.(q))?.status;
    expect(await status({})).toBe('verified');
    expect(await status({ poiLists: () => Promise.resolve({ listKeys: ['ab'.repeat(32)], refreshedAt: NOW }) })).toBe('unavailable');
    expect(await status({ poiLists: () => Promise.resolve({ listKeys: [POI_LIST_KEY, 'ab'.repeat(32)], refreshedAt: NOW }) })).toBe('unavailable');
    expect(await status({ poiLists: () => Promise.resolve({ listKeys: [], refreshedAt: NOW }) })).toBe('unavailable');
    expect(await status({ poiLists: () => Promise.resolve({ listKeys: [POI_LIST_KEY], refreshedAt: NOW - 601 }) })).toBe('unavailable');
    expect(await status({ poiLists: () => Promise.resolve({ listKeys: [POI_LIST_KEY], refreshedAt: NOW + 1 }) })).toBe('unavailable');
    expect(await status({ poiLists: () => Promise.reject(new Error('x')) })).toBe('unavailable');
    expect(await status({ poiLists: () => Promise.resolve({ listKeys: 'x' } as never) })).toBe('unavailable');
    expect(await status({ poiLists: undefined as never })).toBe('unavailable');
    const s = await sepolia({}, { poiLists: () => Promise.resolve({ listKeys: ['ab'.repeat(32)], refreshedAt: NOW }) });
    expect(await err(authorizeReviewed(s, sTransfer(), ack(...SPEND_ACK)))).toBe('ELIGIBILITY_NOT_MET');
    expect(s.port.calls).not.toContain('proveTransfer');
  });
  it('W1c-D1: the residual (engine-asserted POI buckets) is disclosed', async () => {
    const s = await sepolia();
    expect(validateGuarantees(s.provider.guarantees('private-transfer', 'self-submission')).assumptions).toContain(TXT.poiAsserted);
    expect(validateCapabilityMatrix(s.provider.capabilities(SEPOLIA))['eligibility-check'].disclosures).toContain(TXT.poiAsserted);
  });
});

// ------------------------------------------------------------------------------------------------ W6-07 approval binding

describe('W6-07 (A API wiring): activation is bound to the deployment digest and authenticated off 31337', () => {
  it('W6-07: unbound, foreign-digest, unauthenticated and non-owner-approved approvals are refused', async () => {
    const base = await harness();
    const approval = base.options.approval as NonNullable<RailgunProviderOptions['approval']>;
    expect(base.provider.deploymentDigest).toBe(await railgunDeploymentDigest(syntheticDeployment()));
    const unbound = { approvalId: 'a', scope: 'railgun-v2', chainIds: [31337], expiresAt: NOW + 3600 };
    expect(await err(authorizeReviewed(await harness({ over: { approval: unbound } }), transfer(), ctx))).toBe('ACTIVATION_REFUSED');
    expect(await err(authorizeReviewed(await harness({ over: { approval: { ...approval, deploymentDigest: `sha256:${'1'.repeat(64)}` } } }), transfer(), ctx))).toBe('ACTIVATION_REFUSED');
    const noVerifier = await sepolia({ approvalVerifier: undefined as never });
    expect(await err(authorizeReviewed(noVerifier, sTransfer(), ack(...SPEND_ACK)))).toBe('ACTIVATION_REFUSED');
    const candidate = await sepolia({ deployment: sepoliaDeployment({ status: 'testnet-candidate' }) });
    expect(await err(authorizeReviewed(candidate, sTransfer(), ack(...SPEND_ACK)))).toBe('ACTIVATION_REFUSED');
    expect(await err(harness({ over: { approvalVerifier: 'x' as never } }))).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------ W6-02

describe('W6-02: consent and activation before any external contact', () => {
  it('W6-02: a relayed authorize without consent makes no broadcaster, RPC or engine call', async () => {
    let quotes = 0;
    const quote: BroadcasterQuote = { railgunAddress: PAYEE_0ZK, feeAmount: 1_000n, minGasPrice: 1_000_000_000n, expiresAt: NOW + 120 };
    const s = await sepolia({ broadcaster: { quote: () => { quotes++; return Promise.resolve(quote); } } });
    const relayed = sTransfer({ submission: 'relayed-submission' });
    const reviewed = await prepare(s.provider, relayed);
    quotes = 0;
    s.port.calls.length = 0;
    s.chain.calls.length = 0;
    expect(await err(s.provider.authorize(relayed, { ...ack(...SPEND_ACK), reviewed }))).toBe('CONSENT_REQUIRED');
    expect(quotes).toBe(0);
    expect(s.port.calls).toEqual([]);
    expect(s.chain.calls).toEqual([]);
  });
  it('W6-02: a disabled provider and a missing reviewed quote make no external call', async () => {
    const s = await harness({ over: { approval: undefined as never } });
    expect(await err(s.provider.authorize(transfer(), ctx))).toBe('PROVIDER_DISABLED');
    const t = await harness();
    t.port.calls.length = 0;
    expect(await err(t.provider.authorize(transfer(), ctx))).toBe('CONSENT_REQUIRED');
    expect(t.port.calls).toEqual([]);
    expect(t.chain.calls).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------ W6-12

describe('W6-12: validators read untrusted fields once', () => {
  it('W6-12: a getter cannot pass a check and then store another value', () => {
    let reads = 0;
    const p = transferProved();
    const idx = p.outputs[1]?.commitmentIndex as number;
    const out = {
      role: 'change', random: lower(CAPTURE.transfer.outputs[1]?.random as string), value: 1n,
      get commitmentIndex(): unknown {
        reads++;
        return reads === 1 ? idx : 'x';
      },
    };
    const proved = checkProved({ ...p, outputs: [p.outputs[0], out] }, 31337);
    expect(reads).toBe(1);
    expect(proved.outputs[1]?.commitmentIndex).toBe(idx);
    let gl = 0;
    const tx = { ...toUnsigned(CAPTURE.transfer.transaction), get gasLimit(): bigint { gl++; return gl === 1 ? 1n : 0n; } };
    expect(checkUnsignedTx(tx, 31337).gasLimit).toBe(1n);
    expect(gl).toBe(1);
  });
  it('W6-12: list() reads length and items once', () => {
    let lengthReads = 0;
    const arr = new Proxy([1, 2], { get: (t, k) => { if (k === 'length') { lengthReads++; return lengthReads === 1 ? 2 : 100; } return Reflect.get(t, k) as unknown; } });
    expect(list(arr, 2, 'PORT_OUTPUT_INVALID', 'x')).toEqual([1, 2]);
    expect(lengthReads).toBe(1);
  });
});

// ------------------------------------------------------------------------------------------------ RG-REC-02

describe('RG-REC-02: recovery spend gate and open intents', () => {
  it('RG-REC-02: authorize enforces assertRailgunSpendSafeguards before any journal write', async () => {
    const s = await harness();
    const st = await (s.options.recoveryState as NonNullable<RailgunProviderOptions['recoveryState']>)();
    const noBackup = await harness({ over: { recoveryState: () => Promise.resolve({ ...st, backupConfirmation: null }) } });
    expect(await err(authorizeReviewed(noBackup, transfer(), ctx))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(noBackup.port.calls).not.toContain('proveTransfer');
    expect(await noBackup.journal.list()).toEqual([]);
    const stale = await harness({ over: { recoveryState: () => Promise.resolve({ ...st, local: { ...st.local, scannedToBlock: 1 } }) } });
    expect(await err(authorizeReviewed(stale, transfer(), ctx))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_STALE');
    const broken = await harness({ over: { recoveryState: () => Promise.reject(new Error('vault locked')) } });
    expect(await err(authorizeReviewed(broken, transfer(), ctx))).toBe('RECOVERY_SAFEGUARD_UNMET');
    const malformed = await harness({ over: { recoveryState: () => Promise.resolve(null as never) } });
    expect(await err(authorizeReviewed(malformed, transfer(), ctx))).toBe('RECOVERY_SAFEGUARD_UNMET');
    const other = await harness({ wallet: 'payee' });
    const otherSt = await (other.options.recoveryState as NonNullable<RailgunProviderOptions['recoveryState']>)();
    const foreign = await harness({ over: { recoveryState: () => Promise.resolve(otherSt) } });
    expect(await err(authorizeReviewed(foreign, transfer(), ctx))).toBe('ACTIVATION_REFUSED/ENGINE_MISMATCH');
    expect(await err(harness({ over: { recoveryState: undefined as never } }))).toBe('INVALID_INPUT');
    expect((await harness({ over: { recoveryState: undefined as never, operations: ['deposit'] } })).provider.descriptor.id).toBe('railgun-v2');
  });
  it('RG-REC-02: no new payment while an earlier one may be on chain (spends and deposits)', async () => {
    const a = await submitted('transfer');
    // R1-INT: with the inventory re-exported after the write (testkit 'live'), the gate names the pending intent; with
    // the stale snapshot it refuses the inventory itself.
    expect(await err(authorizeReviewed(a, withdrawal(), ctx))).toBe('RECONCILIATION_REQUIRED/UNRECONCILED_INTENTS');
    const stale = await submitted('transfer', { inventory: 'snapshot' });
    expect(await err(authorizeReviewed(stale, withdrawal(), ctx))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    expect(await err(authorizeReviewed(a, deposit(), dctx))).toBe('RECONCILIATION_REQUIRED');
    expect(await err(authorizeReviewed(a, a.i, ctx))).toBe('DUPLICATE_AUTHORIZATION');
  });
  it('RG-REC-02: recoveryRequirements() is the list the spend gate enforces', async () => {
    const s = await harness();
    expect(s.provider.recoveryRequirements()).toBe(RAILGUN_RECOVERY_REQUIREMENTS);
  });
  it('RG-REC-02 / W6-04: a retry of an abandoned payment must spend the same notes, and waits while the old one may have landed', async () => {
    const a = await submitted('transfer');
    a.chain.block += 2n;
    await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
    // Retry = same payment content (content key), new intent. A proof over other notes is refused even if it verifies.
    const p = transferProved();
    const other: Hex = `0x${'01'.repeat(32)}`;
    const otherNotes = { ...p, nullifiers: [other], transaction: { ...p.transaction, data: mutateTransact(p.transaction.data, (t) => ({ ...t, nullifiers: [other] })) } };
    let armed = false;
    const permissive: RailgunProviderOptions['verifier'] = (vk, sig, pr) => (armed ? Promise.resolve(true) : capturedVerifier(vk, sig, pr));
    const retry = await harness({ chain: a.chain, journal: a.journal, over: { verifier: permissive }, portOver: { proveTransfer: () => Promise.resolve(otherNotes) } });
    armed = true;
    const i = transfer();
    expect(await err(authorizeReviewed(retry, i, ctx))).toBe('RECONCILIATION_REQUIRED/RETRY_NOT_EXCLUSIVE');
    expect((await retry.journal.get(await intentDigest(i)))?.state).toBe('failed');
    // A different payment (other amount) is not a retry and is not constrained by it.
    // Same notes: allowed (only one of the two transactions can ever be included).
    const same = await harness({ chain: a.chain, journal: a.journal });
    expect((await authorizeReviewed(same, transfer(), ctx)).operation).toBe('private-transfer');
  });
  it('RG-REC-02 / W6-04: a retry is refused while the abandoned attempt\'s nullifiers are spent (it may have landed)', async () => {
    const a = await submitted('transfer');
    a.chain.block += 2n;
    await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
    a.chain.spent.add(`0:${lower(CAPTURE.transfer.nullifiers[0] as string)}`);
    const retry = await harness({ chain: a.chain, journal: a.journal });
    const i = transfer();
    expect(await err(authorizeReviewed(retry, i, ctx))).toBe('RECONCILIATION_REQUIRED/NULLIFIER_SPENT');
    expect(await retry.journal.get(await intentDigest(i))).toBeUndefined();
  });
});

// ------------------------------------------------------------------------------------------------ RG-PRIV-01 / RG-PRIV-02 / W6-CRYPTO-01 / W6-CRYPTO-04

describe('RG-PRIV-01 / RG-PRIV-02 / W6-CRYPTO-01 / W6-CRYPTO-04: disclosures', () => {
  it('RG-PRIV-01: off 31337, capabilities, guarantees and availability name the POI node, indexer and artifact host', async () => {
    const s = await sepolia();
    const m = validateCapabilityMatrix(s.provider.capabilities(SEPOLIA));
    expect(m['private-transfer'].externalServices).toEqual(SPEND_ACK);
    expect(m.withdrawal.externalServices).toEqual(SPEND_ACK);
    expect(m['balance-read']).toMatchObject({ status: 'requires-external-service', externalServices: ['indexer', 'eligibility-service'] });
    const g = validateGuarantees(s.provider.guarantees('private-transfer', 'self-submission', SEPOLIA));
    const parties = g.visibleTo.map((v) => v.party);
    expect(parties).toEqual(expect.arrayContaining(['eligibility-service', 'indexer', 'artifact-host']));
    expect(g.visibleTo.find((v) => v.party === 'eligibility-service')?.items).toEqual(expect.arrayContaining(['sender-recipient-link', 'deposit-withdrawal-link', 'sender-public-address']));
    expect(TXT.poi).toMatch(/blinded commitments/);
    expect((await s.provider.availability(SEPOLIA)).dependsOn).toEqual(expect.arrayContaining(['indexer', 'artifact-host', 'eligibility-service']));
    expect(await err(() => s.provider.guarantees('private-transfer', 'self-submission', 31337))).toBe('PROVIDER_CHAIN_UNSUPPORTED');
    // Spends need acknowledgement of every party they contact.
    expect(await err(authorizeReviewed(s, sTransfer(), ack('eligibility-service')))).toBe('CONSENT_REQUIRED');
  });
  it('RG-PRIV-02 / W6-CRYPTO-01 / W6-CRYPTO-04: plaintext-at-rest, delivery semantics and the governance fee window are disclosed', async () => {
    const s = await harness();
    for (const op of ['deposit', 'private-transfer', 'withdrawal'] as const) {
      const a = validateGuarantees(s.provider.guarantees(op, 'self-submission')).assumptions;
      expect(a).toEqual(expect.arrayContaining([TXT.atRest, TXT.confirmed, TXT.governance]));
    }
    expect(validateCapabilityMatrix(s.provider.capabilities(31337))['balance-read'].disclosures).toContain(TXT.atRest);
    const p = await prepare(s.provider, withdrawal());
    expect(p.providerData['feeAsOfBlock']).toBe(s.chain.block.toString());
    expect(p.providerData['feeGovernance']).toMatch(/50%/);
  });
});

// ------------------------------------------------------------------------------------------------ RG-INFO-01

describe('RG-INFO-01: sealed payloads are bound to their record', () => {
  it('RG-INFO-01: seal/open get digest, version and state; a payload moved to another record does not open', async () => {
    const seen: SealContext[] = [];
    const tag = (c: SealContext) => new TextEncoder().encode(`${c.intentDigest}|${String(c.version)}|${c.state}|`);
    const seal = (b: Uint8Array, c: SealContext) => {
      seen.push(c);
      return Promise.resolve(new Uint8Array([...tag(c), ...b]));
    };
    const open = (b: Uint8Array, c: SealContext) => {
      const t = tag(c);
      if (b.length < t.length || t.some((x, k) => b[k] !== x)) return Promise.reject(new Error('aad mismatch'));
      return Promise.resolve(b.slice(t.length));
    };
    const s = await harness({ over: { seal, open } });
    const i = transfer();
    await authorizeReviewed(s, i, ctx);
    const d = await intentDigest(i);
    expect(seen.map((c) => [c.version, c.state])).toEqual([[1, 'authorized'], [2, 'proving'], [3, 'proved'], [4, 'submitted']]);
    expect((await s.provider.reconcile({ intentDigest: d })).status).toBe('pending');
    // Swap the sealed payload into another record at the same state and version: open refuses.
    const other = `sha256:${'2'.repeat(64)}`;
    const rec = await s.journal.get(d) as JournalRecord;
    await s.journal.putIfAbsent({ ...rec, intentDigest: other });
    expect(await err(s.provider.reconcile({ intentDigest: other }))).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------ W6-CRYPTO-01 calldata bounds

describe('W6-CRYPTO-01: memo and annotationData bounds', () => {
  const ct = (f: (c: { annotationData: Hex; memo: Hex }) => { annotationData: Hex; memo: Hex }): Hex => mutateTransact(CAPTURE.transfer.transaction.data, (t) => ({
    ...t, boundParams: { ...t.boundParams, commitmentCiphertext: t.boundParams.commitmentCiphertext.map((c) => ({ ...c, ...f(c) })) },
  }));
  const run = (data: Hex) => () => checkTransact({ ...toUnsigned(CAPTURE.transfer.transaction), data }, { ...transferProved(), transaction: { ...transferProved().transaction, data } }, transferRules());
  it('W6-CRYPTO-01: the captured SDK output has empty memos and 62-byte annotationData', () => {
    const t = decodeTransact(CAPTURE.transfer.transaction.data);
    expect(t.boundParams.commitmentCiphertext.every((c) => c.memo === '0x' && (c.annotationData.length - 2) / 2 === ANNOTATION_DATA_BYTES)).toBe(true);
    expect(ANNOTATION_DATA_BYTES).toBe(62);
  });
  it('W6-CRYPTO-01: a non-empty memo or an annotationData of another length is refused', async () => {
    const reasonOf = async (f: () => unknown) => (await err(f)).split('/')[1];
    expect(await reasonOf(run(ct((c) => ({ ...c, memo: '0x01' }))))).toBe('CALLDATA_INVALID');
    expect(await reasonOf(run(ct((c) => ({ ...c, annotationData: `${c.annotationData}00` as Hex }))))).toBe('CALLDATA_INVALID');
    expect(await reasonOf(run(ct((c) => ({ ...c, annotationData: c.annotationData.slice(0, -2) as Hex }))))).toBe('CALLDATA_INVALID');
    expect(await reasonOf(run(ct((c) => ({ ...c, annotationData: '0x' }))))).toBe('CALLDATA_INVALID');
  });
});

// ------------------------------------------------------------------------------------------------ W6-CRYPTO-02 / 03 / 04 / 06 / 08

describe('W6-CRYPTO-02/03/04/06/08', () => {
  it('W6-CRYPTO-02: an engine reporting another wallet is refused before any journal write; the pin may be a fingerprint', async () => {
    const s = await harness({ portOver: { walletAddress: () => Promise.resolve(PAYEE_0ZK) } });
    expect(await err(authorizeReviewed(s, transfer(), ctx))).toBe('ACTIVATION_REFUSED/ENGINE_MISMATCH');
    expect(await s.journal.list()).toEqual([]);
    const fp = await (await import('./recovery/index.js')).railgunWalletFingerprint(PAYER_0ZK);
    const byFp = await harness({ over: { expectedWallet: fp } });
    expect((await authorizeReviewed(byFp, transfer(), ctx)).operation).toBe('private-transfer');
    expect(await err(harness({ over: { expectedWallet: '0zk1short' } }))).toBe('INVALID_INPUT');
    expect(await err(harness({ over: { expectedWallet: 42 as never } }))).toBe('INVALID_INPUT');
    expect(await err(harness({ over: { contentKeySecret: new Uint8Array(8) } }))).toBe('INVALID_INPUT');
  });
  it('W6-CRYPTO-03: the factory refuses a verifier that fails the known-answer test', async () => {
    for (const v of [() => Promise.resolve(true), () => Promise.resolve(false), () => Promise.resolve(1 as never), () => Promise.reject(new Error('x')), 'nope' as never]) {
      expect(await err(harness({ over: { verifier: v } }))).toBe('RUNTIME_UNSUPPORTED/VERIFIER_KAT_FAILED');
    }
    // Ignores the proof but checks the signals: refused by the swapped-proof case.
    const signalsOnly = (_vk: unknown, s: readonly string[]) => Promise.resolve(JSON.stringify(s) === JSON.stringify(VERIFIER_KAT.publicSignals));
    expect(await err(harness({ over: { verifier: signalsOnly } }))).toBe('RUNTIME_UNSUPPORTED/VERIFIER_KAT_FAILED');
    expect((await harness({ over: { verifier: capturedVerifier } })).provider.descriptor.id).toBe('railgun-v2');
  });
  it('W6-CRYPTO-03: the embedded KAT equals the committed capture and the official 01x02 key', async () => {
    expect(VERIFIER_KAT.publicSignals).toEqual(CAPTURE.transfer.snarkjs.publicSignals);
    expect(VERIFIER_KAT.proof).toEqual(CAPTURE.transfer.snarkjs.proof);
    expect(CAPTURE.transfer.snarkjs.verified).toBe(true);
    const vk = normalizeVkey(VERIFIER_KAT.vkey, 5);
    expect(vk).toEqual(normalizeVkey(CAPTURE.vkey01x02, 5));
    expect(await canonicalVkeyDigest(vk)).toBe(PIN_01X02.vkeyDigest);
  });
  it('W6-CRYPTO-04: reconcile compares the on-chain unshield fee with the disclosure and flags a discrepancy', async () => {
    const a = await submitted('withdrawal');
    const rc = receiptOf(CAPTURE.unshield);
    const unshieldEvent = railgunViewAbi.find((x) => x.type === 'event' && x.name === 'Unshield') as Extract<(typeof railgunViewAbi)[number], { name: 'Unshield' }>;
    const topic = keccak256(new TextEncoder().encode('Unshield(address,(uint8,address,uint256),uint256,uint256)'));
    const logs = rc.logs.map((l) => (l.topics[0] === topic
      ? { ...l, data: encodeAbiParameters(unshieldEvent.inputs, [EXIT, { tokenType: 0, tokenAddress: TOKEN, tokenSubID: 0n }, 99_750n, 251n]) }
      : l));
    expect(logs.some((l, k) => l.data !== rc.logs[k]?.data)).toBe(true);
    // The re-encoded log decodes to our recipient with another net amount and fee: a real discrepancy, not an unreadable log.
    const before = rc.logs.map(decodeUnshieldLog).find((u) => u !== null);
    expect(before).toMatchObject({ to: EXIT, amount: 99_750n, fee: 250n });
    expect(logs.map(decodeUnshieldLog).find((u) => u !== null)).toMatchObject({ to: EXIT, amount: 99_750n, fee: 251n });
    a.chain.receipts.set(unshieldHash, { ...rc, logs } satisfies ChainReceipt);
    a.chain.block = BigInt(CAPTURE.unshield.receipt.blockNumber) + 1n;
    const r = await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash });
    expect(r).toMatchObject({ status: 'fee-discrepancy', state: 'confirmed', feeCheck: 'discrepancy', transactionHash: unshieldHash });
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'fee-discrepancy', feeCheck: 'discrepancy', transactionHash: unshieldHash });
  });
  it('W6-CRYPTO-04: a deposit fee read on chain is compared too (match)', async () => {
    const a = await submitted('deposit');
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).toMatchObject({ status: 'confirmed', feeCheck: 'match' });
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'confirmed', feeCheck: 'match' });
  });
  it('W6-CRYPTO-06 / W6S-06: artifact digests are port-attested (ACCEPTED-RESIDUAL): reported pins pass, other digests are refused', async () => {
    const ok = await harness();
    expect((await authorizeReviewed(ok, transfer(), ctx)).operation).toBe('private-transfer');
    const bad = await harness({ portOver: { artifacts: () => Promise.resolve({ vkey: CAPTURE.vkey01x02, zkeySha256: '0'.repeat(64), wasmSha256: PIN_01X02.wasmSha256 }) } });
    expect(await err(authorizeReviewed(bad, transfer(), ctx))).toBe('INVALID_INPUT/ARTIFACT_MISMATCH');
  });
  it('W6-CRYPTO-08: the base-field range check is load-bearing: a.x + p is refused', async () => {
    const data = mutateTransact(CAPTURE.transfer.transaction.data, (t) => ({ ...t, proof: { ...t.proof, a: { ...t.proof.a, x: t.proof.a.x + BN254_BASE_FIELD } } }));
    expect(await err(() => checkTransact({ ...toUnsigned(CAPTURE.transfer.transaction), data }, { ...transferProved(), transaction: { ...transferProved().transaction, data } }, transferRules())))
      .toBe('INVALID_INPUT/CALLDATA_INVALID');
  });
});

// ------------------------------------------------------------------------------------------------ W1c INFO / W5 extras

describe('W1c INFO / W5 extras', () => {
  it('W1c-INFO: a populated gas limit below the chain or engine estimate is refused', async () => {
    const chainHigh = await harness();
    chainHigh.chain.gasDefault = 2_000_000n;
    const i = transfer();
    expect(await err(authorizeReviewed(chainHigh, i, ctx))).toBe('INVALID_INPUT/GAS_BELOW_ESTIMATE');
    expect((await chainHigh.journal.get(await intentDigest(i)))?.state).toBe('failed');
    expect(chainHigh.chain.estimates.every((e) => e.from === SUBMITTER)).toBe(true);
    const reverts = await harness();
    reverts.chain.gasDefault = null;
    expect(await err(authorizeReviewed(reverts, transfer(), ctx))).toBe('INVALID_INPUT/CALLDATA_INVALID');
    const engineHigh = await harness({ portOver: { estimateGas: () => Promise.resolve({ gasLimit: 1_400_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1n }) } });
    expect(await err(authorizeReviewed(engineHigh, transfer(), ctx))).toBe('INVALID_INPUT/GAS_BELOW_ESTIMATE');
    const approvalShort = await harness();
    approvalShort.chain.gasEstimates.set(TOKEN, 70_000n);
    expect(await err(authorizeReviewed(approvalShort, deposit(), dctx))).toBe('INVALID_INPUT/GAS_BELOW_ESTIMATE');
    const shieldShort = await harness({ portOver: { estimateGas: () => Promise.resolve({ gasLimit: 1_300_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1n }) } });
    expect(await err(authorizeReviewed(shieldShort, deposit(), dctx))).toBe('INVALID_INPUT/GAS_BELOW_ESTIMATE');
  });
  it('W1c-INFO: token decimals on chain must match the asset policy', async () => {
    const s = await harness();
    s.chain.decimals.set(TOKEN, 6);
    expect(await err(prepare(s.provider, transfer()))).toBe('ASSET_INVALID/TOKEN_DECIMALS_MISMATCH');
    s.chain.decimals.delete(TOKEN);
    expect(await err(prepare(s.provider, transfer()))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    s.chain.decimals.set(TOKEN, 18);
    s.chain.garbage.add('decimals');
    expect(await err(prepare(s.provider, transfer()))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    expect(await err(prepare(s.provider, transfer({ asset: SYNTHETIC_TUSD.address })))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
  });
  it('W5: a proving call that never returns times out with DEPENDENCY_UNAVAILABLE, aborts the port signal and marks the journal failed', async () => {
    let seen: AbortSignal | undefined;
    const s = await harness({ over: { timeouts: { prove: 25 } }, portOver: { proveTransfer: (r) => { seen = r.signal; return new Promise(() => undefined); } } });
    const i = transfer();
    expect(await err(authorizeReviewed(s, i, ctx))).toBe('DEPENDENCY_UNAVAILABLE/PORT_TIMEOUT');
    expect(seen?.aborted).toBe(true);
    expect((await s.journal.get(await intentDigest(i)))?.state).toBe('failed');
    const sync = await harness({ over: { timeouts: { sync: 25 } }, portOver: { sync: () => new Promise(() => undefined) } });
    expect(await err(authorizeReviewed(sync, transfer(), ctx))).toBe('DEPENDENCY_UNAVAILABLE/PORT_TIMEOUT');
    expect(await sync.journal.list()).toEqual([]);
    // A verifier that hangs once armed (after the factory known-answer test): the spend verification times out.
    let armed = false;
    const verifier: RailgunProviderOptions['verifier'] = (vk, sig, pr) => (armed ? new Promise<boolean>(() => undefined) : capturedVerifier(vk, sig, pr));
    const v = await harness({ over: { timeouts: { verify: 25 }, verifier } });
    armed = true;
    const j = transfer();
    expect(await err(authorizeReviewed(v, j, ctx))).toBe('DEPENDENCY_UNAVAILABLE/PORT_TIMEOUT');
    expect((await v.journal.get(await intentDigest(j)))?.state).toBe('failed');
    // The factory known-answer test runs under the same watchdog.
    expect(await err(harness({ over: { timeouts: { verify: 25 }, verifier: () => new Promise<boolean>(() => undefined) } }))).toBe('RUNTIME_UNSUPPORTED/VERIFIER_KAT_FAILED');
    expect(await err(harness({ over: { timeouts: { call: 0 } } }))).toBe('INVALID_INPUT');
  });
});

describe('W5: watchdog error mapping', () => {
  it('W5: an untrusted port cannot choose the settlement error code or message; journal failures stay JOURNAL_UNAVAILABLE', async () => {
    const forged = new SettlementError('DUPLICATE_AUTHORIZATION', 'attacker-chosen text');
    const s = await harness({ portOver: { estimateGas: () => Promise.reject(forged) } });
    let thrown: unknown;
    try {
      await prepare(s.provider, transfer());
    } catch (e) {
      thrown = e;
    }
    expect(isRailgunError(thrown) && thrown.reason).toBe('WALLET_UNAVAILABLE');
    expect((thrown as Error).message).not.toMatch(/attacker/);
    const a = await submitted('transfer');
    a.journal.get = () => Promise.reject(new Error('disk'));
    expect(await err(a.provider.reconcile({ intentDigest: a.d }))).toBe('JOURNAL_UNAVAILABLE');
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('JOURNAL_UNAVAILABLE');
  });
});

// ------------------------------------------------------------------------------------------------ R1 chain readers

describe('R1 chain readers (RG-REC-06 / W6-03 / W1c-INFO / W1c-D1)', () => {
  it('RG-REC-06: readLogs reads long ranges in chunks, refuses logs outside the address or range, and stops beyond the scan cap', async () => {
    const c = new FakeChain();
    c.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    // R2 (AB2-NEW-02): the logs come with `complete`; an unfinished search no longer drops what it read.
    const { logs, complete } = await readLogs(c, PROXY, 0n, 12_000n, SHIELD_TOPIC);
    expect(c.logQueries).toEqual([{ fromBlock: 0n, toBlock: 4_999n }, { fromBlock: 5_000n, toBlock: 9_999n }, { fromBlock: 10_000n, toBlock: 12_000n }]);
    expect(logs.map((l) => l.transactionHash)).toEqual([shieldHash]);
    expect(complete).toBe(true);
    expect(await readLogs(c, PROXY, 10n, 9n)).toEqual({ logs: [], complete: true });
    expect(await readLogs(c, PROXY, 0n, MAX_LOG_RANGE_BLOCKS)).toEqual({ logs: [], complete: false });
    const base = (await readLogs(c, PROXY, 0n, 100n)).logs[0] as ChainLog;
    const lie = (l: unknown) => {
      const x = new FakeChain();
      x.getLogs = () => Promise.resolve([l] as never);
      return readLogs(x, PROXY, 0n, 100n);
    };
    expect(await err(lie({ ...base, blockNumber: 101n }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    expect(await err(lie({ ...base, address: TOKEN }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    expect(await err(lie({ ...base, blockNumber: 5 }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    expect(await err(lie({ ...base, transactionHash: '0x12' }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    expect(await err(lie('x'))).toBe('INVALID_INPUT/RECEIPT_INVALID');
  });
  it('RG-REC-06: a deposit older than the scan cap reports log-range-too-large and cannot be abandoned until rescanned', async () => {
    const a = await submitted('deposit');
    a.chain.block += MAX_LOG_RANGE_BLOCKS + 5n;
    expect(await a.provider.reconcile({ intentDigest: a.d })).toMatchObject({ status: 'pending', evidence: 'log-range-too-large', abandonable: false });
    expect(await err(a.provider.abandon({ intentDigest: a.d, userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    // With the hash the receipt is still read directly.
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).status).toBe('confirmed');
  });
  it('W6-03: a malformed transaction lookup is refused, not trusted', async () => {
    const a = await submitted('transfer');
    a.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer));
    a.chain.txs.set(transferHash, { hash: '0x12', from: SUBMITTER, to: PROXY, input: '0x' });
    expect(await err(a.provider.reconcile({ intentDigest: a.d, txHash: transferHash }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    a.chain.txs.set(transferHash, { hash: unshieldHash, from: SUBMITTER, to: PROXY, input: CAPTURE.transfer.transaction.data });
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).evidence).toBe('receipt-not-bound');
  });
  it('W1c-INFO: gas estimation never runs from the verification-bypass origin and refuses malformed estimates', async () => {
    const c = new FakeChain();
    expect(await err(estimateGasFrom(c, PROXY, '0x', VERIFICATION_BYPASS))).toBe('INVALID_INPUT/CALLDATA_INVALID');
    c.gasDefault = 0n;
    expect(await err(estimateGasFrom(c, PROXY, '0x', SUBMITTER))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
    c.gasDefault = 5n;
    expect(await estimateGasFrom(c, PROXY, '0x', SUBMITTER)).toBe(5n);
  });
  it('W1c-D1: the POI list status validator refuses malformed engine output', async () => {
    expect(checkPoiLists({ listKeys: [POI_LIST_KEY], refreshedAt: NOW })).toEqual({ listKeys: [POI_LIST_KEY], refreshedAt: NOW });
    for (const v of [null, { listKeys: [POI_LIST_KEY.toUpperCase()], refreshedAt: NOW }, { listKeys: [POI_LIST_KEY], refreshedAt: -1 }, { listKeys: [POI_LIST_KEY], refreshedAt: 1.5 },
      { listKeys: Array.from({ length: 17 }, () => POI_LIST_KEY), refreshedAt: NOW }]) {
      expect(await err(() => checkPoiLists(v))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
    }
  });
});

// ------------------------------------------------------------------------------------------------ W3-D3 conformance

describe('W3-D3 closed: the three-operation instance passes conformance with per-operation recipients', () => {
  it('W3-D3: runProviderConformance passes for the default instance', async () => {
    const { provider } = await harness();
    const r = await runProviderConformance(provider, {
      chainId: 31337, unsupportedChainId: 84532, asset: FIX, amount: 100_000n, recipient: PAYEE_0ZK, nowSeconds: NOW, acknowledged: [],
      recipients: { deposit: PAYER_0ZK, 'private-transfer': PAYEE_0ZK, withdrawal: EXIT },
    });
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.passed).toBe(true);
  });
});

