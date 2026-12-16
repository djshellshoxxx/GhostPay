import {
  InMemoryIntentJournal, SYNTHETIC_FIXTURES, SYNTHETIC_NOW, SYNTHETIC_TUSD, SettlementError, SettlementGuard, createIntent, createNetworkPolicy, intentDigest,
  runProviderConformance, validateCapabilityMatrix, validateGuarantees, validateRequirements, type ConformanceFixtures, type ExternalParty, type Operation,
  type SettlementIntent, type SubmissionMode,
} from '@ghostpay/settlement-provider';
import { describe, expect, it } from 'vitest';
import { officialArtifactPins } from './artifacts.js';
import { EIP1967_IMPLEMENTATION_SLOT, RAILGUN_PAUSED_SLOT } from './chain.js';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { BroadcasterQuote, RailgunEnginePort } from './port.js';
import { createRailgunSettlementProvider, type AuthorizeContext, type RailgunProviderOptions } from './provider.js';
import {
  EXIT, FakeChain, IMPL, PAYEE_0ZK, PAYER_0ZK, PROXY, SUBMITTER, TOKEN, balances, capturedVerifier, fakePort, lower, receiptOf, syntheticDeployment, unshieldProved,
} from './testkit.testutil.js';
import { toBytes32 } from './util.js';

const NOW = SYNTHETIC_NOW;
const FIX = { chainId: 31337, address: TOKEN, decimals: 18, symbol: 'FIX', status: 'synthetic' as const };
const identity = (b: Uint8Array): Promise<Uint8Array> => Promise.resolve(b);
const approval = (chainIds = [31337]) => ({ approvalId: 'owner-approval-w3-test', scope: 'railgun-v2', chainIds, expiresAt: NOW + 3600 });

function setup(over: Partial<RailgunProviderOptions> = {}, wallet: 'payer' | 'payee' = 'payer', portOver: Partial<RailgunEnginePort> = {}) {
  const chain = new FakeChain();
  const journal = new InMemoryIntentJournal();
  const port = fakePort({ wallet, over: portOver });
  const provider = createRailgunSettlementProvider({
    deployment: syntheticDeployment(), policy: createNetworkPolicy({ chainIds: [31337], assets: [FIX, SYNTHETIC_TUSD] }), port, reader: chain,
    verifier: capturedVerifier, journal, seal: identity, open: identity, approval: approval(), clock: () => NOW * 1000, ...over,
  });
  return { chain, journal, port, provider, guard: new SettlementGuard(journal) };
}

const intent = (operation: Operation, amount: bigint, recipient: string, over: Partial<SettlementIntent> = {}): SettlementIntent => createIntent({
  providerId: 'railgun-v2', operation, submission: 'self-submission', chainId: 31337, asset: TOKEN, amount, recipient, createdAt: NOW, expiresAt: NOW + 600, ...over,
});
const deposit = (o: Partial<SettlementIntent> = {}) => intent('deposit', 1_000_000n, PAYER_0ZK, o);
const transfer = (o: Partial<SettlementIntent> = {}) => intent('private-transfer', 250_000n, PAYEE_0ZK, o);
const withdrawal = (o: Partial<SettlementIntent> = {}) => intent('withdrawal', 100_000n, EXIT, o);
const ctx: AuthorizeContext = { from: SUBMITTER };

async function err(p: unknown): Promise<string> {
  try {
    await (typeof p === 'function' ? (p as () => unknown)() : p);
  } catch (e) {
    if (isRailgunError(e)) return `${e.code}/${e.reason}`;
    if (e instanceof SettlementError) return e.code;
    return `non-settlement:${String(e)}`;
  }
  return 'accepted';
}

describe('settlement-provider conformance (W2 runProviderConformance)', () => {
  it('deposit + private-transfer with a 0zk recipient (captured FIX token)', async () => {
    const { provider } = setup({ operations: ['deposit', 'private-transfer'] });
    const fx: ConformanceFixtures = { chainId: 31337, unsupportedChainId: 84532, asset: FIX, amount: 250_000n, recipient: PAYEE_0ZK, nowSeconds: NOW, acknowledged: [] };
    const r = await runProviderConformance(provider, fx);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.passed).toBe(true);
    expect(r.checks.filter((c) => c.status === 'skip').map((c) => c.id)).toEqual(['capabilities.blocked-refuse'].filter(() => false));
  });
  it('withdrawal with the W2 default synthetic fixtures (0x recipient, tUSD)', async () => {
    const { provider } = setup({ operations: ['withdrawal'] });
    const r = await runProviderConformance(provider, SYNTHETIC_FIXTURES);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.passed).toBe(true);
  });
  it('default instance (all three operations) fails W2 conformance only because one recipient is used for all operations', async () => {
    const { provider } = setup();
    const r = await runProviderConformance(provider, SYNTHETIC_FIXTURES);
    expect(r.checks.filter((c) => c.status === 'fail').map((c) => [c.id, c.detail])).toEqual([['prepare.binding', 'INVALID_INPUT']]);
  });
});

describe('descriptor, capabilities, guarantees', () => {
  it('disabled by default, research maturity, explicit 31337 matrix', () => {
    const { provider } = setup();
    expect(provider.descriptor).toMatchObject({ id: 'railgun-v2', enabledByDefault: false, maturity: 'research', chainIds: [31337], eligibilityNotRequiredOn: [31337] });
    const m = validateCapabilityMatrix(provider.capabilities(31337));
    expect(Object.fromEntries(Object.entries(m).map(([k, v]) => [k, [v.status, v.submissionModes]]))).toEqual({
      deposit: ['supported', ['self-submission']], 'private-transfer': ['supported', ['self-submission']], withdrawal: ['supported', ['self-submission']],
      'exit-to-origin': ['unsupported', []], 'balance-read': ['supported', []], 'eligibility-check': ['supported', []], 'self-submission': ['supported', []],
      'relayed-submission': ['unsupported', []],
    });
    expect(m['self-submission'].disclosures.join(' ')).toMatch(/publicly linked/);
    expect(Object.values(validateCapabilityMatrix(provider.capabilities(11155111))).every((c) => c.status === 'unsupported')).toBe(true);
    validateRequirements(provider.recoveryRequirements());
  });
  it('guarantees state public data honestly and refuse unoffered modes', async () => {
    const { provider } = setup();
    const g = validateGuarantees(provider.guarantees('private-transfer', 'self-submission'));
    expect(g.publiclyObservable).toContain('sender-public-address');
    expect(g.hiddenOnChain).toContain('amount');
    expect(validateGuarantees(provider.guarantees('withdrawal', 'self-submission')).publiclyObservable).toEqual(expect.arrayContaining(['recipient-public-address', 'amount']));
    expect(validateGuarantees(provider.guarantees('deposit', 'self-submission')).publiclyObservable).toEqual(expect.arrayContaining(['sender-public-address', 'amount', 'asset']));
    expect(await err(() => provider.guarantees('private-transfer', 'relayed-submission'))).toBe('CAPABILITY_UNSUPPORTED');
    expect(await err(() => provider.guarantees('exit-to-origin', 'self-submission'))).toBe('CAPABILITY_UNSUPPORTED');
  });
  it('refuses bad construction options', async () => {
    expect(await err(() => setup({ operations: [] }))).toBe('INVALID_INPUT');
    expect(await err(() => setup({ operations: ['exit-to-origin'] }))).toBe('INVALID_INPUT');
    expect(await err(() => setup({ operations: ['deposit', 'deposit'] }))).toBe('INVALID_INPUT');
    expect(await err(() => setup({ maxBroadcasterFeeBps: 20_000 }))).toBe('INVALID_INPUT');
    expect(await err(() => setup({ minConfirmations: 0 }))).toBe('INVALID_INPUT');
    expect(await err(() => setup({ policy: createNetworkPolicy({ chainIds: [84532], assets: [] }) }))).toBe('INVALID_INPUT');
  });
});

describe('quotes (read-only)', () => {
  it('deposit: on-chain shield fee, gas bound incl. approval, GhostPay fee 0', async () => {
    const { provider } = setup();
    const p = await (provider.prepareDeposit as NonNullable<typeof provider.prepareDeposit>)(deposit());
    const by = Object.fromEntries(p.fees.components.map((c) => [c.kind, c]));
    expect(by['protocol-shield']).toMatchObject({ amount: { kind: 'exact', value: 2500n }, bps: 25, deductedFromAmount: true, source: 'on-chain-read' });
    expect(by['network-gas']?.amount).toEqual({ kind: 'bounded', min: 0n, max: (1_500_000n + 100_000n) * 2_000_000_000n });
    expect(by['ghostpay-service']?.amount).toEqual({ kind: 'exact', value: 0n });
    expect(p.fees.netAmount).toBe(997_500n);
    expect(p.providerData['ghostpayServiceFee']).toBe('not applied (D5 open)');
  });
  it('withdrawal: unshield fee from chain; transfer: explicit zero protocol fee', async () => {
    const { provider } = setup();
    const w = await (provider.prepareWithdrawal as NonNullable<typeof provider.prepareWithdrawal>)(withdrawal());
    expect(w.fees.components.find((c) => c.kind === 'protocol-unshield')?.amount).toEqual({ kind: 'exact', value: 250n });
    const t = await (provider.preparePrivateTransfer as NonNullable<typeof provider.preparePrivateTransfer>)(transfer());
    expect(t.fees.components.find((c) => c.kind === 'protocol-transfer')?.amount).toEqual({ kind: 'exact', value: 0n });
    expect(t.fees.netAmount).toBe(250_000n);
  });
  it('refusals: network, mainnet, asset, recipient, expiry, wrong operation, RPC', async () => {
    const { provider, chain } = setup();
    const pt = provider.preparePrivateTransfer as NonNullable<typeof provider.preparePrivateTransfer>;
    expect(await err(pt({ ...transfer(), chainId: 84532 }))).toBe('PROVIDER_CHAIN_UNSUPPORTED');
    expect(await err(pt({ ...transfer(), chainId: 1 }))).toBe('MAINNET_REFUSED');
    expect(await err(pt({ ...transfer(), asset: `0x${'ab'.repeat(20)}` }))).toBe('ASSET_UNKNOWN');
    expect(await err(pt({ ...transfer(), recipient: EXIT }))).toBe('INVALID_INPUT/ADDRESS_INVALID');
    expect(await err(pt({ ...transfer(), recipient: '0zk1qyinvalid' }))).toBe('INVALID_INPUT/ADDRESS_INVALID');
    expect(await err((provider.prepareWithdrawal as NonNullable<typeof provider.prepareWithdrawal>)({ ...withdrawal(), recipient: PAYEE_0ZK }))).toBe('INVALID_INPUT/ADDRESS_INVALID');
    expect(await err((provider.prepareWithdrawal as NonNullable<typeof provider.prepareWithdrawal>)({ ...withdrawal(), recipient: `0x${'00'.repeat(20)}` }))).toBe('INVALID_INPUT/ADDRESS_INVALID');
    expect(await err((provider.prepareWithdrawal as NonNullable<typeof provider.prepareWithdrawal>)({ ...withdrawal(), recipient: PROXY }))).toBe('INVALID_INPUT/ADDRESS_INVALID');
    expect(await err(pt({ ...transfer(), createdAt: NOW - 700, expiresAt: NOW - 1 }))).toBe('QUOTE_EXPIRED');
    expect(await err(pt(deposit()))).toBe('INVALID_INPUT');
    expect(await err(pt({ ...transfer(), submission: 'relayed-submission' }))).toBe('CAPABILITY_UNSUPPORTED');
    expect(await err(pt({ ...transfer(), amount: (1n << 120n) }))).toBe('AMOUNT_OUT_OF_BOUNDS');
    chain.down.add('getCode');
    expect(await err(pt(transfer()))).toBe('CAPABILITY_BLOCKED/RPC_UNAVAILABLE');
  });
  it('code-hash mismatch, implementation swap, pause, fee above pin, chain mismatch, mainnet RPC', async () => {
    const run = async (f: (c: FakeChain) => void): Promise<string> => {
      const { provider, chain } = setup();
      f(chain);
      return err((provider.preparePrivateTransfer as NonNullable<typeof provider.preparePrivateTransfer>)(transfer()));
    };
    expect(await run((c) => c.code.set(PROXY, '0x6001'))).toBe('ACTIVATION_REFUSED/CODE_HASH_MISMATCH');
    expect(await run((c) => c.code.set(IMPL, '0x6001'))).toBe('ACTIVATION_REFUSED/CODE_HASH_MISMATCH');
    expect(await run((c) => c.storage.set(`${PROXY}:${EIP1967_IMPLEMENTATION_SLOT}`, toBytes32(BigInt(SUBMITTER))))).toBe('ACTIVATION_REFUSED/IMPLEMENTATION_CHANGED');
    expect(await run((c) => c.storage.set(`${PROXY}:${RAILGUN_PAUSED_SLOT}`, toBytes32(1n)))).toBe('CAPABILITY_BLOCKED/CONTRACT_PAUSED');
    expect(await run((c) => (c.fees.unshieldFee = 26n))).toBe('ACTIVATION_REFUSED/FEE_ABOVE_PIN');
    expect(await run((c) => (c.chainId = 11155111))).toBe('CHAIN_NOT_ALLOWED/CHAIN_MISMATCH');
    expect(await run((c) => (c.chainId = 1))).toBe('MAINNET_REFUSED');
  });
  it('engine port failure during the gas estimate', async () => {
    const { provider } = setup({}, 'payer', { estimateGas: () => Promise.reject(new Error('engine not started')) });
    expect(await err((provider.preparePrivateTransfer as NonNullable<typeof provider.preparePrivateTransfer>)(transfer()))).toBe('CAPABILITY_BLOCKED/WALLET_UNAVAILABLE');
  });
});

describe('eligibility, balance and availability on 31337', () => {
  it('eligibility is not-required; balance buckets map to spendable/pending/blocked', async () => {
    const { provider } = setup({}, 'payer', { balances: () => Promise.resolve(balances(5n, { ShieldPending: 2n, MissingExternalPOI: 3n, ShieldBlocked: 7n })) });
    expect((await (provider.checkEligibility as NonNullable<typeof provider.checkEligibility>)({ chainId: 31337, asset: TOKEN, amount: 1n })).status).toBe('not-required');
    expect(await (provider.readBalance as NonNullable<typeof provider.readBalance>)({ chainId: 31337, asset: TOKEN })).toEqual({ chainId: 31337, asset: TOKEN, spendable: 5n, pending: 5n, blocked: 7n });
  });
  it('availability reflects deployment and engine state', async () => {
    const a = setup();
    expect((await a.provider.availability(31337)).status).toBe('available');
    expect((await a.provider.availability(84532)).status).toBe('unavailable');
    a.chain.down.add('getChainId');
    expect((await a.provider.availability(31337)).reason).toMatch(/RPC_UNAVAILABLE/);
    expect((await setup({}, 'payer', { status: () => Promise.resolve({ ready: false, chainId: 31337, proxy: PROXY, poiRequired: false }) }).provider.availability(31337)).status).toBe('unavailable');
    expect((await setup({}, 'payer', { status: () => Promise.reject(new Error('x')) }).provider.availability(31337)).status).toBe('unavailable');
  });
});

describe('authorize: happy paths with the captured SDK output', () => {
  it('deposit: approval + shield, journal records submitted before returning, reconcile to confirmed', async () => {
    const { provider, journal, chain, port } = setup();
    const i = deposit();
    const out = await provider.authorize(i, ctx);
    expect(out.transactions.map((t) => t.to)).toEqual([TOKEN, PROXY]);
    expect(out.transactions[1]?.data).toBe(CAPTURE.shield.transaction.data);
    expect(port.calls).toContain('populateShield');
    const d = await intentDigest(i);
    expect((await journal.get(d))?.state).toBe('submitted');
    expect((await provider.reconcile({ intentDigest: d })).status).toBe('pending');
    chain.receipts.set(lower(CAPTURE.shield.receipt.transactionHash), receiptOf(CAPTURE.shield));
    const r = await provider.reconcile({ intentDigest: d, txHash: CAPTURE.shield.receipt.transactionHash });
    expect(r).toMatchObject({ status: 'confirmed', state: 'confirmed' });
    expect((await provider.reconcile({ intentDigest: d })).status).toBe('confirmed');
    expect(await err(provider.authorize(i, ctx))).toBe('DUPLICATE_AUTHORIZATION');
  });
  it('deposit without approval needs the on-chain allowance', async () => {
    const pop = (await fakePort().populateShield({ chainId: 31337, token: TOKEN, amount: 1_000_000n, recipient: PAYER_0ZK, from: SUBMITTER }));
    const s = setup({}, 'payer', { populateShield: () => Promise.resolve({ ...pop, approval: null }) });
    expect(await err(s.provider.authorize(deposit(), ctx))).toBe('INVALID_INPUT/CALLDATA_INVALID');
    const s2 = setup({}, 'payer', { populateShield: () => Promise.resolve({ ...pop, approval: null }) });
    s2.chain.allowance = 1_000_000n;
    expect((await s2.provider.authorize(deposit(), ctx)).transactions).toHaveLength(1);
  });
  it('private transfer: sync, eligibility, proof verified, chain checked, simulated from the submitter', async () => {
    const { provider, journal, chain, port } = setup();
    const progress: string[] = [];
    const i = transfer();
    const out = await provider.authorize(i, { ...ctx, onProgress: (e) => progress.push(`${e.phase}:${e.fraction}`) });
    expect(out.transactions[0]?.data).toBe(CAPTURE.transfer.transaction.data);
    expect(progress).toEqual(['sync:0.5', 'sync:1', 'prove:0.5', 'prove:1']);
    expect(port.calls).toEqual(expect.arrayContaining(['sync', 'proveTransfer', 'artifacts']));
    expect(chain.calls.some((c) => c.from === SUBMITTER)).toBe(true);
    const d = await intentDigest(i);
    expect((await journal.get(d))?.state).toBe('submitted');
    // Interrupted submission: the app restarts; the record demands chain reconciliation before any retry.
    const open = await new SettlementGuard(journal).open();
    expect(open[0]?.interruption).toMatchObject({ action: 'reconcile-chain', mustReconcileBeforeRetry: true });
    expect(await err(provider.authorize(i, ctx))).toBe('DUPLICATE_AUTHORIZATION');
    expect((await provider.reconcile({ intentDigest: d, txHash: `0x${'77'.repeat(32)}` })).status).toBe('pending');
    chain.receipts.set(lower(CAPTURE.transfer.receipt.transactionHash), receiptOf(CAPTURE.transfer));
    chain.block = BigInt(CAPTURE.transfer.receipt.blockNumber);
    const s2 = setup({ minConfirmations: 3 });
    void s2;
    expect((await provider.reconcile({ intentDigest: d, txHash: CAPTURE.transfer.receipt.transactionHash })).status).toBe('confirmed');
  });
  it('withdrawal from the payee wallet; reconcile included before confirmations', async () => {
    const { provider, journal, chain } = setup({ minConfirmations: 3 }, 'payee');
    const i = withdrawal();
    const out = await provider.authorize(i, ctx);
    expect(out.fees.netAmount).toBe(99_750n);
    const d = await intentDigest(i);
    chain.receipts.set(lower(CAPTURE.unshield.receipt.transactionHash), receiptOf(CAPTURE.unshield));
    chain.block = BigInt(CAPTURE.unshield.receipt.blockNumber);
    expect((await provider.reconcile({ intentDigest: d, txHash: CAPTURE.unshield.receipt.transactionHash })).status).toBe('included');
    // Reorg: the receipt disappears, the record goes back to submitted.
    chain.receipts.clear();
    expect((await provider.reconcile({ intentDigest: d, txHash: CAPTURE.unshield.receipt.transactionHash })).state).toBe('submitted');
    chain.receipts.set(lower(CAPTURE.unshield.receipt.transactionHash), receiptOf(CAPTURE.unshield));
    chain.block += 5n;
    expect((await provider.reconcile({ intentDigest: d, txHash: CAPTURE.unshield.receipt.transactionHash })).status).toBe('confirmed');
    expect((await journal.get(d))?.state).toBe('confirmed');
  });
});

describe('reconcile edge cases', () => {
  const submittedTransfer = async () => {
    const s = setup();
    const i = transfer();
    await s.provider.authorize(i, ctx);
    return { ...s, d: await intentDigest(i) };
  };
  it('reverted with unspent nullifiers -> failed; spent elsewhere -> needs-scan; foreign receipt refused', async () => {
    const a = await submittedTransfer();
    a.chain.receipts.set(lower(CAPTURE.transfer.receipt.transactionHash), receiptOf(CAPTURE.transfer, 'reverted'));
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: CAPTURE.transfer.receipt.transactionHash })).status).toBe('failed');
    const b = await submittedTransfer();
    b.chain.spent.add(`0:${lower(CAPTURE.transfer.nullifiers[0] as string)}`);
    expect((await b.provider.reconcile({ intentDigest: b.d })).status).toBe('needs-scan');
    b.chain.receipts.set(lower(CAPTURE.transfer.receipt.transactionHash), receiptOf(CAPTURE.transfer, 'reverted'));
    expect((await b.provider.reconcile({ intentDigest: b.d, txHash: CAPTURE.transfer.receipt.transactionHash })).status).toBe('needs-scan');
    const c = await submittedTransfer();
    c.chain.receipts.set(lower(CAPTURE.unshield.receipt.transactionHash), receiptOf(CAPTURE.unshield));
    expect(await err(c.provider.reconcile({ intentDigest: c.d, txHash: CAPTURE.unshield.receipt.transactionHash }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    c.chain.receipts.set(lower(CAPTURE.shield.receipt.transactionHash), { ...receiptOf(CAPTURE.shield), to: TOKEN });
    expect(await err(c.provider.reconcile({ intentDigest: c.d, txHash: CAPTURE.shield.receipt.transactionHash }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    c.chain.receipts.set(lower(CAPTURE.shield.receipt.transactionHash), { ...receiptOf(CAPTURE.shield, 'reverted'), to: TOKEN });
    expect(await err(c.provider.reconcile({ intentDigest: c.d, txHash: CAPTURE.shield.receipt.transactionHash }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    c.chain.receipts.set(`0x${'12'.repeat(32)}`, { ...receiptOf(CAPTURE.transfer), transactionHash: `0x${'13'.repeat(32)}` });
    expect(await err(c.provider.reconcile({ intentDigest: c.d, txHash: `0x${'12'.repeat(32)}` }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    expect(await err(c.provider.reconcile({ intentDigest: c.d, txHash: '0x1234' }))).toBe('INVALID_INPUT');
    c.chain.receipts.set(`0x${'14'.repeat(32)}`, { status: 'weird' });
    expect(await err(c.provider.reconcile({ intentDigest: c.d, txHash: `0x${'14'.repeat(32)}` }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
  });
  it('unknown intent, unreadable payload, not submitted, deposit reverted', async () => {
    const { provider, guard } = setup({ open: () => Promise.resolve(new TextEncoder().encode('{')) });
    expect(await err(provider.reconcile({ intentDigest: `sha256:${'0'.repeat(64)}` }))).toBe('INVALID_INPUT');
    const d = `sha256:${'1'.repeat(64)}`;
    await guard.acquire(d, new Uint8Array());
    expect((await provider.reconcile({ intentDigest: d })).status).toBe('not-submitted');
    const r = await guard.advance(d, 1, 'submitted', new Uint8Array());
    expect(await err(provider.reconcile({ intentDigest: d }))).toBe('INVALID_INPUT');
    void r;
    const s = setup();
    const i = deposit();
    await s.provider.authorize(i, ctx);
    s.chain.receipts.set(lower(CAPTURE.shield.receipt.transactionHash), receiptOf(CAPTURE.shield, 'reverted'));
    expect((await s.provider.reconcile({ intentDigest: await intentDigest(i), txHash: CAPTURE.shield.receipt.transactionHash })).status).toBe('failed');
    expect((await s.provider.reconcile({ intentDigest: await intentDigest(i) })).status).toBe('failed');
  });
});

describe('authorize refusals (no silent fallback)', () => {
  it('disabled by default and consent rules', async () => {
    const { provider, port } = setup({ approval: undefined as never });
    expect(await err(provider.authorize(transfer(), ctx))).toBe('PROVIDER_DISABLED');
    expect(port.calls).toEqual([]);
    const s = setup({ approval: { ...approval(), scope: 'other' } });
    expect(await err(s.provider.authorize(transfer(), ctx))).toBe('ACTIVATION_REFUSED');
    expect(await err(setup().provider.authorize({ ...transfer(), operation: 'nope' } as never, ctx))).toBe('INVALID_INPUT');
    expect(await err(setup().provider.authorize(transfer({ chainId: 84532 }), ctx))).toBe('PROVIDER_CHAIN_UNSUPPORTED');
    expect(await err(setup().provider.authorize(transfer(), {}))).toBe('INVALID_INPUT/ADDRESS_INVALID');
  });
  it('wallet init failures', async () => {
    const st = (v: unknown) => setup({}, 'payer', { status: () => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v as never)) }).provider.authorize(transfer(), ctx);
    expect(await err(st(new Error('no engine')))).toBe('CAPABILITY_BLOCKED/WALLET_UNAVAILABLE');
    expect(await err(st({ ready: false, chainId: 31337, proxy: PROXY, poiRequired: false }))).toBe('CAPABILITY_BLOCKED/WALLET_UNAVAILABLE');
    expect(await err(st({ ready: true, chainId: 31337, proxy: SUBMITTER, poiRequired: false }))).toBe('ACTIVATION_REFUSED/ENGINE_MISMATCH');
    expect(await err(st({ ready: true, chainId: 31337, proxy: PROXY, poiRequired: true }))).toBe('ACTIVATION_REFUSED/ENGINE_MISMATCH');
    expect(await err(st({ ready: 'yes' }))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
    expect(await err(setup({}, 'payer', { walletAddress: () => Promise.resolve('0zk1bad') }).provider.authorize(transfer(), ctx))).toBe('INVALID_INPUT/ADDRESS_INVALID');
  });
  it('sync failure and abort before proving leave no journal record', async () => {
    const s = setup({}, 'payer', { sync: () => Promise.reject(new Error('rpc')) });
    expect(await err(s.provider.authorize(transfer(), ctx))).toBe('CAPABILITY_BLOCKED/SYNC_FAILED');
    expect(await s.journal.list()).toEqual([]);
    const ac = new AbortController();
    ac.abort();
    expect(await err(setup().provider.authorize(transfer(), { ...ctx, signal: ac.signal }))).toBe('CAPABILITY_BLOCKED/ABORTED');
    const ac2 = new AbortController();
    const s2 = setup({}, 'payer', { sync: () => { ac2.abort(); return Promise.reject(new Error('aborted')); } });
    expect(await err(s2.provider.authorize(transfer(), { ...ctx, signal: ac2.signal }))).toBe('CAPABILITY_BLOCKED/ABORTED');
    const ac3 = new AbortController();
    const s3 = setup({}, 'payer', { sync: () => { ac3.abort(); return Promise.resolve(); } });
    expect(await err(s3.provider.authorize(transfer(), { ...ctx, signal: ac3.signal }))).toBe('CAPABILITY_BLOCKED/ABORTED');
  });
  it('interrupted proof generation -> abandoned; proof failure -> failed', async () => {
    const ac = new AbortController();
    const s = setup({}, 'payer', { proveTransfer: () => { ac.abort(); return Promise.reject(new Error('cancelled')); } });
    const i = transfer();
    expect(await err(s.provider.authorize(i, { ...ctx, signal: ac.signal }))).toBe('CAPABILITY_BLOCKED/ABORTED');
    expect((await s.journal.get(await intentDigest(i)))?.state).toBe('abandoned');
    const ac2 = new AbortController();
    const s2 = setup({}, 'payer', { proveUnshield: () => { ac2.abort(); return Promise.resolve(unshieldProved()); } });
    expect(await err(s2.provider.authorize(withdrawal(), { ...ctx, signal: ac2.signal }))).toBe('CAPABILITY_BLOCKED/ABORTED');
    const s3 = setup({}, 'payer', { proveTransfer: () => Promise.reject(new Error('wasm oom')) });
    expect(await err(s3.provider.authorize(i, ctx))).toBe('CAPABILITY_BLOCKED/PROOF_GENERATION_FAILED');
    expect((await s3.journal.get(await intentDigest(i)))?.state).toBe('failed');
  });
  it('invalid proof, wrong amount, insufficient balance, gas above disclosure, implementation swap while proving', async () => {
    const i = transfer();
    const bad = setup({ verifier: () => Promise.resolve(false) });
    expect(await err(bad.provider.authorize(i, ctx))).toBe('INVALID_INPUT/PROOF_INVALID');
    expect((await bad.journal.get(await intentDigest(i)))?.state).toBe('failed');
    expect(await err(setup().provider.authorize(transfer({ amount: 250_001n }), ctx))).toBe('FEE_CONSERVATION/AMOUNT_MISMATCH');
    expect(await err(setup({}, 'payer', { balances: () => Promise.resolve(balances(249_999n)) }).provider.authorize(i, ctx))).toBe('AMOUNT_OUT_OF_BOUNDS/INSUFFICIENT_BALANCE');
    const cheap = setup({}, 'payer', { estimateGas: () => Promise.resolve({ gasLimit: 1_000_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n }) });
    expect(await err(cheap.provider.authorize(i, ctx))).toBe('FEE_CONSERVATION/AMOUNT_MISMATCH');
    const swap = setup();
    const port2 = fakePort({ over: {} });
    const s = setup({}, 'payer', {
      proveTransfer: async (r) => {
        swap.chain.storage.set(`${PROXY}:${EIP1967_IMPLEMENTATION_SLOT}`, toBytes32(BigInt(SUBMITTER)));
        return port2.proveTransfer(r);
      },
    });
    const swapped = createRailgunSettlementProvider({
      deployment: syntheticDeployment(), policy: createNetworkPolicy({ chainIds: [31337], assets: [FIX] }), port: s.port, reader: swap.chain, verifier: capturedVerifier,
      journal: swap.journal, seal: identity, open: identity, approval: approval(), clock: () => NOW * 1000,
    });
    expect(await err(swapped.authorize(i, ctx))).toBe('ACTIVATION_REFUSED/IMPLEMENTATION_CHANGED');
    expect((await swap.journal.get(await intentDigest(i)))?.state).toBe('failed');
    const sim = setup();
    sim.chain.simulateOk = false;
    expect(await err(sim.provider.authorize(i, ctx))).toBe('INVALID_INPUT/CALLDATA_INVALID');
    const seal = setup({ seal: () => Promise.resolve('x' as never) });
    expect(await err(seal.provider.authorize(i, ctx))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
  });
  it('deposit refusals mark the record failed', async () => {
    const s = setup({}, 'payer', { populateShield: () => Promise.reject(new Error('signature rejected')) });
    const i = deposit();
    expect(await err(s.provider.authorize(i, ctx))).toBe('CAPABILITY_BLOCKED/WALLET_UNAVAILABLE');
    expect((await s.journal.get(await intentDigest(i)))?.state).toBe('failed');
    expect(await err(setup().provider.authorize(deposit({ recipient: PAYEE_0ZK }), ctx))).toBe('INVALID_INPUT/RECIPIENT_MISMATCH');
  });
});

// ------------------------------------------------------------------------------------------------ public testnet shape

const SEPOLIA = 11155111;
function sepolia(over: Partial<RailgunProviderOptions> = {}, portOver: Partial<RailgunEnginePort> = {}) {
  const s = setup({
    deployment: syntheticDeployment({ id: 'sepolia-shaped-test', chainId: SEPOLIA, status: 'testnet-candidate', poiRequired: true, artifacts: officialArtifactPins() }),
    policy: createNetworkPolicy({ chainIds: [SEPOLIA], assets: [{ ...FIX, chainId: SEPOLIA, status: 'owner-approved' }, { ...FIX, chainId: SEPOLIA, address: `0x${'cd'.repeat(20)}`, status: 'testnet-candidate' }] }),
    approval: approval([SEPOLIA]), ...over,
  }, 'payer', {
    status: () => Promise.resolve({ ready: true, chainId: SEPOLIA, proxy: PROXY, poiRequired: true }),
    walletAddress: () => Promise.resolve(PAYER_0ZK), poiNodeStatus: () => Promise.resolve('reachable'), ...portOver,
  });
  s.chain.chainId = SEPOLIA;
  return s;
}
const sIntent = (o: Partial<SettlementIntent> = {}) => transfer({ chainId: SEPOLIA, ...o });
const ack = (...p: ExternalParty[]): AuthorizeContext => ({ ...ctx, acknowledged: p });

describe('public-testnet shaped instance (synthetic chain id 11155111, fake RPC)', () => {
  it('capabilities need the POI service; eligibility maps POI buckets', async () => {
    const { provider } = sepolia();
    const m = validateCapabilityMatrix(provider.capabilities(SEPOLIA));
    expect(m['private-transfer']).toMatchObject({ status: 'requires-external-service', externalServices: ['eligibility-service'] });
    expect(m['relayed-submission'].status).toBe('unsupported');
    expect(provider.descriptor.eligibilityNotRequiredOn).toEqual([]);
    const q = { chainId: SEPOLIA, asset: TOKEN, amount: 10n };
    const at = (b: ReturnType<typeof balances>, node = 'reachable') => sepolia({}, { balances: () => Promise.resolve(b), poiNodeStatus: () => Promise.resolve(node as never) }).provider.checkEligibility?.(q);
    expect((await at(balances(10n)))?.status).toBe('verified');
    expect((await at(balances(5n, { ShieldPending: 5n })))?.status).toBe('pending');
    expect((await at(balances(0n, { ShieldBlocked: 10n })))?.status).toBe('blocked');
    expect((await at(balances(1n)))?.status).toBe('unavailable');
    expect((await at(balances(10n), 'not-configured'))?.status).toBe('unavailable');
    expect((await sepolia({}, { poiNodeStatus: () => Promise.reject(new Error('x')) }).provider.checkEligibility?.(q))?.status).toBe('unavailable');
    expect((await sepolia({}, { balances: () => Promise.reject(new Error('x')) }).provider.checkEligibility?.(q))?.status).toBe('unavailable');
    expect((await sepolia().provider.availability(SEPOLIA)).status).toBe('available');
    expect((await sepolia({}, { poiNodeStatus: () => Promise.resolve('unreachable') }).provider.availability(SEPOLIA)).status).toBe('degraded');
    expect(sepolia().provider.recoveryRequirements().some((r) => r.kind === 'external-service')).toBe(true);
  });
  it('spends need explicit consent and verified eligibility; unapproved assets refused', async () => {
    expect(await err(sepolia().provider.authorize(sIntent(), ctx))).toBe('CONSENT_REQUIRED');
    for (const b of [balances(0n, { ShieldPending: 250_000n }), balances(0n, { ShieldBlocked: 250_000n }), balances(0n)]) {
      expect(await err(sepolia({}, { balances: () => Promise.resolve(b) }).provider.authorize(sIntent(), ack('eligibility-service')))).toBe('ELIGIBILITY_NOT_MET');
    }
    expect(await err(sepolia({}, { poiNodeStatus: () => Promise.resolve('unreachable') }).provider.authorize(sIntent(), ack('eligibility-service')))).toBe('ELIGIBILITY_NOT_MET');
    // Verified: proving runs, but the captured 31337 proof is refused on this chain.
    expect(await err(sepolia().provider.authorize(sIntent(), ack('eligibility-service')))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
    expect(await err(sepolia().provider.preparePrivateTransfer?.(sIntent({ asset: `0x${'cd'.repeat(20)}` })))).toBe('ASSET_NOT_APPROVED');
  });
  it('relayed submission: broadcaster quote checks, no fallback when it is unavailable', async () => {
    const quote: BroadcasterQuote = { railgunAddress: PAYEE_0ZK, feeAmount: 1_000n, minGasPrice: 1_000_000_000n, expiresAt: NOW + 120 };
    const withBr = (q: () => Promise<BroadcasterQuote>, portOver: Partial<RailgunEnginePort> = {}) => sepolia({ broadcaster: { quote: q } }, portOver);
    const relayed = sIntent({ submission: 'relayed-submission' as SubmissionMode });
    const ok = withBr(() => Promise.resolve(quote));
    expect(validateCapabilityMatrix(ok.provider.capabilities(SEPOLIA))['relayed-submission']).toMatchObject({ status: 'requires-external-service', externalServices: ['broadcaster', 'p2p-network'] });
    const p = await ok.provider.preparePrivateTransfer?.(relayed);
    expect(p?.fees.components.find((c) => c.kind === 'broadcaster')).toMatchObject({ amount: { kind: 'exact', value: 1_000n }, deductedFromAmount: false });
    expect(p?.fees.components.find((c) => c.kind === 'network-gas')?.amount).toEqual({ kind: 'exact', value: 0n });
    expect(validateGuarantees(ok.provider.guarantees('private-transfer', 'relayed-submission')).hiddenOnChain).toContain('sender-public-address');
    expect(await err(ok.provider.authorize(relayed, ack('eligibility-service')))).toBe('CONSENT_REQUIRED');
    // Consent given: the captured self-submitted proof has minGasPrice 0, which the relayed terms refuse.
    expect(await err(withBr(() => Promise.resolve(quote)).provider.authorize(relayed, ack('eligibility-service', 'broadcaster', 'p2p-network')))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
    const down = withBr(() => Promise.reject(new Error('waku offline')));
    expect(await err(down.provider.authorize(relayed, ack('eligibility-service', 'broadcaster', 'p2p-network')))).toBe('CAPABILITY_BLOCKED/BROADCASTER_UNAVAILABLE');
    expect(down.port.calls).not.toContain('proveTransfer');
    expect(await down.journal.list()).toEqual([]);
    expect(await err(withBr(() => Promise.resolve({ ...quote, feeAmount: 10_000n })).provider.preparePrivateTransfer?.(relayed))).toBe('AMOUNT_OUT_OF_BOUNDS/BROADCASTER_FEE_TOO_HIGH');
    expect(await err(withBr(() => Promise.resolve({ ...quote, expiresAt: NOW })).provider.preparePrivateTransfer?.(relayed))).toBe('QUOTE_EXPIRED/QUOTE_EXPIRED');
    expect(await err(withBr(() => Promise.resolve({ ...quote, railgunAddress: '0zk1x' })).provider.preparePrivateTransfer?.(relayed))).toBe('INVALID_INPUT/ADDRESS_INVALID');
    expect(await err(withBr(() => Promise.resolve({ ...quote, feeAmount: -1n })).provider.preparePrivateTransfer?.(relayed))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
    expect(await err(sepolia().provider.preparePrivateTransfer?.(relayed))).toBe('CAPABILITY_UNSUPPORTED');
  });
});

void IMPL;
