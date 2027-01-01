import {
  SYNTHETIC_FIXTURES, SettlementError, SettlementGuard, createIntent, createNetworkPolicy, intentDigest,
  runProviderConformance, validateCapabilityMatrix, validateGuarantees, validateRequirements, type ConformanceFixtures, type ExternalParty, type Operation,
  type SettlementIntent, type SubmissionMode,
} from '@ghostpay/settlement-provider';
import { describe, expect, it } from 'vitest';
import { officialArtifactPins } from './artifacts.js';
import { EIP1967_IMPLEMENTATION_SLOT, RAILGUN_PAUSED_SLOT } from './chain.js';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { BroadcasterQuote, RailgunEnginePort } from './port.js';
import type { AuthorizeContext, RailgunProviderOptions } from './provider.js';
import {
  DEPOSITOR, EXIT, FIX, FakeChain, IMPL, NOW, PAYEE_0ZK, PAYER_0ZK, POI_LIST_KEY, PROXY, SUBMITTER, TOKEN, authorizeReviewed, balances, capturedVerifier, fakePort,
  harness, lower, prepare, receiptOf, syntheticDeployment, unshieldProved, type Harness,
} from './testkit.testutil.js';
import { toBytes32 } from './util.js';

// R1: the factory is async and needs the wallet pin, content-key secret, recovery state and a deployment-bound approval;
// `setup` is now the shared `harness`. `authorize` takes the reviewed quote (W6-08): tests authorize through
// `authorizeReviewed`, which prepares the quote first, as the UI does. Expectations changed by R1 are marked `R1:`.
const setup = (over: Partial<RailgunProviderOptions> = {}, wallet: 'payer' | 'payee' = 'payer', portOver: Partial<RailgunEnginePort> = {}, chain?: FakeChain): Promise<Harness> =>
  harness({ over, wallet, portOver, ...(chain === undefined ? {} : { chain }) });

const intent = (operation: Operation, amount: bigint, recipient: string, over: Partial<SettlementIntent> = {}): SettlementIntent => createIntent({
  providerId: 'railgun-v2', operation, submission: 'self-submission', chainId: 31337, asset: TOKEN, amount, recipient, createdAt: NOW, expiresAt: NOW + 600, ...over,
});
const deposit = (o: Partial<SettlementIntent> = {}) => intent('deposit', 1_000_000n, PAYER_0ZK, o);
const transfer = (o: Partial<SettlementIntent> = {}) => intent('private-transfer', 250_000n, PAYEE_0ZK, o);
const withdrawal = (o: Partial<SettlementIntent> = {}) => intent('withdrawal', 100_000n, EXIT, o);
const ctx: AuthorizeContext = { from: SUBMITTER };
// R1 (W6-03): a deposit receipt binds only when it was sent by the address that authorized it (the captured payer EOA).
const dctx: AuthorizeContext = { from: DEPOSITOR };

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
    const { provider } = await setup({ operations: ['deposit', 'private-transfer'] });
    const fx: ConformanceFixtures = { chainId: 31337, unsupportedChainId: 84532, asset: FIX, amount: 250_000n, recipient: PAYEE_0ZK, nowSeconds: NOW, acknowledged: [] };
    const r = await runProviderConformance(provider, fx);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.passed).toBe(true);
    expect(r.checks.filter((c) => c.status === 'skip').map((c) => c.id)).toEqual(['capabilities.blocked-refuse'].filter(() => false));
  });
  it('withdrawal with the W2 default synthetic fixtures (0x recipient, tUSD)', async () => {
    const { provider } = await setup({ operations: ['withdrawal'] });
    const r = await runProviderConformance(provider, SYNTHETIC_FIXTURES);
    expect(r.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(r.passed).toBe(true);
  });
  it('default instance (all three operations) fails W2 conformance with one recipient for all operations (per-op recipients: remediation-r1 W3-D3)', async () => {
    const { provider } = await setup();
    const r = await runProviderConformance(provider, SYNTHETIC_FIXTURES);
    expect(r.checks.filter((c) => c.status === 'fail').map((c) => [c.id, c.detail])).toEqual([['prepare.binding', 'INVALID_INPUT']]);
  });
});

describe('descriptor, capabilities, guarantees', () => {
  it('disabled by default, research maturity, explicit 31337 matrix', async () => {
    const { provider } = await setup();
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
    const { provider } = await setup();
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
    // R1 (W6-10): the confirmation depth is a deployment field, re-validated by the factory.
    expect(await err(() => setup({ deployment: { ...syntheticDeployment(), minConfirmations: 0 } }))).toBe('INVALID_INPUT/DEPLOYMENT_INVALID');
    expect(await err(() => setup({ policy: createNetworkPolicy({ chainIds: [84532], assets: [] }) }))).toBe('INVALID_INPUT');
  });
});

describe('quotes (read-only)', () => {
  it('deposit: on-chain shield fee, gas bound incl. approval, GhostPay fee 0', async () => {
    const { provider } = await setup();
    const p = await (provider.prepareDeposit as NonNullable<typeof provider.prepareDeposit>)(deposit());
    const by = Object.fromEntries(p.fees.components.map((c) => [c.kind, c]));
    expect(by['protocol-shield']).toMatchObject({ amount: { kind: 'exact', value: 2500n }, bps: 25, deductedFromAmount: true, source: 'on-chain-read' });
    // R1 (testkit): the fake engine's shield estimate is 1,000,000 (below the captured 1,200,000 limit, for the W1c gas floor).
    expect(by['network-gas']?.amount).toEqual({ kind: 'bounded', min: 0n, max: (1_000_000n + 100_000n) * 2_000_000_000n });
    expect(by['ghostpay-service']?.amount).toEqual({ kind: 'exact', value: 0n });
    expect(p.fees.netAmount).toBe(997_500n);
    expect(p.providerData['ghostpayServiceFee']).toBe('not applied (D5 open)');
  });
  it('withdrawal: unshield fee from chain; transfer: explicit zero protocol fee', async () => {
    const { provider } = await setup();
    const w = await (provider.prepareWithdrawal as NonNullable<typeof provider.prepareWithdrawal>)(withdrawal());
    expect(w.fees.components.find((c) => c.kind === 'protocol-unshield')?.amount).toEqual({ kind: 'exact', value: 250n });
    const t = await (provider.preparePrivateTransfer as NonNullable<typeof provider.preparePrivateTransfer>)(transfer());
    expect(t.fees.components.find((c) => c.kind === 'protocol-transfer')?.amount).toEqual({ kind: 'exact', value: 0n });
    expect(t.fees.netAmount).toBe(250_000n);
  });
  it('refusals: network, mainnet, asset, recipient, expiry, wrong operation, RPC', async () => {
    const { provider, chain } = await setup();
    const pt = provider.preparePrivateTransfer as NonNullable<typeof provider.preparePrivateTransfer>;
    expect(await err(pt({ ...transfer(), chainId: 84532 }))).toBe('PROVIDER_CHAIN_UNSUPPORTED');
    expect(await err(pt({ ...transfer(), chainId: 1 }))).toBe('MAINNET_REFUSED');
    expect(await err(pt({ ...transfer(), asset: `0x${'ab'.repeat(20)}` }))).toBe('ASSET_UNKNOWN');
    expect(await err(pt({ ...transfer(), recipient: EXIT }))).toBe('INVALID_INPUT/ADDRESS_INVALID');
    expect(await err(pt({ ...transfer(), recipient: '0zk1qyinvalid' }))).toBe('INVALID_INPUT/ADDRESS_INVALID');
    // R1 (W6-06): withdrawal recipients go through settlement-provider canonicalRecipientAddress (RECIPIENT_INVALID).
    expect(await err((provider.prepareWithdrawal as NonNullable<typeof provider.prepareWithdrawal>)({ ...withdrawal(), recipient: PAYEE_0ZK }))).toBe('RECIPIENT_INVALID/RECIPIENT_INVALID');
    expect(await err((provider.prepareWithdrawal as NonNullable<typeof provider.prepareWithdrawal>)({ ...withdrawal(), recipient: `0x${'00'.repeat(20)}` }))).toBe('RECIPIENT_INVALID/RECIPIENT_INVALID');
    expect(await err((provider.prepareWithdrawal as NonNullable<typeof provider.prepareWithdrawal>)({ ...withdrawal(), recipient: PROXY }))).toBe('RECIPIENT_INVALID/RECIPIENT_INVALID');
    expect(await err(pt({ ...transfer(), createdAt: NOW - 700, expiresAt: NOW - 1 }))).toBe('QUOTE_EXPIRED');
    expect(await err(pt(deposit()))).toBe('INVALID_INPUT');
    expect(await err(pt({ ...transfer(), submission: 'relayed-submission' }))).toBe('CAPABILITY_UNSUPPORTED');
    expect(await err(pt({ ...transfer(), amount: (1n << 120n) }))).toBe('AMOUNT_OUT_OF_BOUNDS');
    chain.down.add('getCode');
    // R1 (W3-D7): transport failures map to DEPENDENCY_UNAVAILABLE.
    expect(await err(pt(transfer()))).toBe('DEPENDENCY_UNAVAILABLE/RPC_UNAVAILABLE');
  });
  it('code-hash mismatch, implementation swap, pause, fee above pin, chain mismatch, mainnet RPC', async () => {
    const run = async (f: (c: FakeChain) => void): Promise<string> => {
      const { provider, chain } = await setup();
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
    const { provider } = await setup({}, 'payer', { estimateGas: () => Promise.reject(new Error('engine not started')) });
    expect(await err((provider.preparePrivateTransfer as NonNullable<typeof provider.preparePrivateTransfer>)(transfer()))).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
  });
});

describe('eligibility, balance and availability on 31337', () => {
  it('eligibility is not-required; balance buckets map to spendable/pending/blocked', async () => {
    const { provider } = await setup({}, 'payer', { balances: () => Promise.resolve(balances(5n, { ShieldPending: 2n, MissingExternalPOI: 3n, ShieldBlocked: 7n })) });
    expect((await (provider.checkEligibility as NonNullable<typeof provider.checkEligibility>)({ chainId: 31337, asset: TOKEN, amount: 1n })).status).toBe('not-required');
    expect(await (provider.readBalance as NonNullable<typeof provider.readBalance>)({ chainId: 31337, asset: TOKEN })).toEqual({ chainId: 31337, asset: TOKEN, spendable: 5n, pending: 5n, blocked: 7n });
  });
  it('availability reflects deployment and engine state', async () => {
    const a = await setup();
    expect((await a.provider.availability(31337)).status).toBe('available');
    expect((await a.provider.availability(84532)).status).toBe('unavailable');
    a.chain.down.add('getChainId');
    expect((await a.provider.availability(31337)).reason).toMatch(/RPC_UNAVAILABLE/);
    expect((await (await setup({}, 'payer', { status: () => Promise.resolve({ ready: false, chainId: 31337, proxy: PROXY, poiRequired: false }) })).provider.availability(31337)).status).toBe('unavailable');
    expect((await (await setup({}, 'payer', { status: () => Promise.reject(new Error('x')) })).provider.availability(31337)).status).toBe('unavailable');
  });
});

describe('authorize: happy paths with the captured SDK output', () => {
  it('deposit: approval + shield, journal records submitted before returning, reconcile to confirmed', async () => {
    const s = await setup();
    const { provider, journal, chain, port } = s;
    const i = deposit();
    const out = await authorizeReviewed(s, i, dctx);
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
    expect(await err(authorizeReviewed(s, i, dctx))).toBe('DUPLICATE_AUTHORIZATION');
  });
  it('deposit without approval needs the on-chain allowance', async () => {
    const pop = (await fakePort().populateShield({ chainId: 31337, token: TOKEN, amount: 1_000_000n, recipient: PAYER_0ZK, from: DEPOSITOR }));
    const s = await setup({}, 'payer', { populateShield: () => Promise.resolve({ ...pop, approval: null }) });
    expect(await err(authorizeReviewed(s, deposit(), dctx))).toBe('INVALID_INPUT/CALLDATA_INVALID');
    const s2 = await setup({}, 'payer', { populateShield: () => Promise.resolve({ ...pop, approval: null }) });
    s2.chain.allowance = 1_000_000n;
    expect((await authorizeReviewed(s2, deposit(), dctx)).transactions).toHaveLength(1);
  });
  it('private transfer: sync, eligibility, proof verified, chain checked, simulated from the submitter', async () => {
    const s = await setup();
    const { provider, journal, chain, port } = s;
    const progress: string[] = [];
    const i = transfer();
    const out = await authorizeReviewed(s, i, { ...ctx, onProgress: (e) => progress.push(`${e.phase}:${e.fraction}`) });
    expect(out.transactions[0]?.data).toBe(CAPTURE.transfer.transaction.data);
    expect(progress).toEqual(['sync:0.5', 'sync:1', 'prove:0.5', 'prove:1']);
    expect(port.calls).toEqual(expect.arrayContaining(['sync', 'proveTransfer', 'artifacts']));
    expect(chain.calls.some((c) => c.from === SUBMITTER)).toBe(true);
    const d = await intentDigest(i);
    expect((await journal.get(d))?.state).toBe('submitted');
    // Interrupted submission: the app restarts; the record demands chain reconciliation before any retry.
    const open = await new SettlementGuard(journal).open();
    expect(open[0]?.interruption).toMatchObject({ action: 'reconcile-chain', mustReconcileBeforeRetry: true });
    expect(await err(authorizeReviewed(s, i, ctx))).toBe('DUPLICATE_AUTHORIZATION');
    expect((await provider.reconcile({ intentDigest: d, txHash: `0x${'77'.repeat(32)}` })).status).toBe('pending');
    chain.receipts.set(lower(CAPTURE.transfer.receipt.transactionHash), receiptOf(CAPTURE.transfer));
    chain.block = BigInt(CAPTURE.transfer.receipt.blockNumber);
    // R1: the unused `setup({ minConfirmations: 3 })` line was removed (no-op; the option moved to the deployment).
    expect((await provider.reconcile({ intentDigest: d, txHash: CAPTURE.transfer.receipt.transactionHash })).status).toBe('confirmed');
  });
  it('withdrawal from the payee wallet; reconcile included before confirmations', async () => {
    // R1 (W6-10): the depth comes from the deployment.
    const s = await setup({ deployment: syntheticDeployment({ minConfirmations: 3 }) }, 'payee');
    const { provider, journal, chain } = s;
    const i = withdrawal();
    const out = await authorizeReviewed(s, i, ctx);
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
    const s = await setup();
    const i = transfer();
    await authorizeReviewed(s, i, ctx);
    return { ...s, d: await intentDigest(i) };
  };
  it('reverted with unspent nullifiers -> pending (replayable); spent elsewhere -> needs-scan; foreign receipt not attributed', async () => {
    const a = await submittedTransfer();
    a.chain.receipts.set(lower(CAPTURE.transfer.receipt.transactionHash), receiptOf(CAPTURE.transfer, 'reverted'));
    // R1 (W6-03/W6-10): was `failed`. A reverted spend whose nullifiers are unspent keeps a valid, resendable proof.
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: CAPTURE.transfer.receipt.transactionHash })).status).toBe('pending');
    const b = await submittedTransfer();
    b.chain.spent.add(`0:${lower(CAPTURE.transfer.nullifiers[0] as string)}`);
    expect((await b.provider.reconcile({ intentDigest: b.d })).status).toBe('needs-scan');
    b.chain.receipts.set(lower(CAPTURE.transfer.receipt.transactionHash), receiptOf(CAPTURE.transfer, 'reverted'));
    expect((await b.provider.reconcile({ intentDigest: b.d, txHash: CAPTURE.transfer.receipt.transactionHash })).status).toBe('needs-scan');
    const c = await submittedTransfer();
    // R1 (W6-03): was RECEIPT_INVALID. A receipt of a transaction this intent did not hand out is not attributed to it.
    c.chain.receipts.set(lower(CAPTURE.unshield.receipt.transactionHash), receiptOf(CAPTURE.unshield));
    expect(await c.provider.reconcile({ intentDigest: c.d, txHash: CAPTURE.unshield.receipt.transactionHash })).toMatchObject({ status: 'needs-scan', evidence: 'receipt-not-bound' });
    c.chain.receipts.set(lower(CAPTURE.shield.receipt.transactionHash), { ...receiptOf(CAPTURE.shield), to: TOKEN });
    expect(await c.provider.reconcile({ intentDigest: c.d, txHash: CAPTURE.shield.receipt.transactionHash })).toMatchObject({ status: 'needs-scan', evidence: 'receipt-not-bound' });
    c.chain.receipts.set(lower(CAPTURE.shield.receipt.transactionHash), { ...receiptOf(CAPTURE.shield, 'reverted'), to: TOKEN });
    expect(await c.provider.reconcile({ intentDigest: c.d, txHash: CAPTURE.shield.receipt.transactionHash })).toMatchObject({ status: 'needs-scan', evidence: 'receipt-not-bound' });
    expect((await c.journal.get(c.d))?.state).toBe('submitted');
    c.chain.receipts.set(`0x${'12'.repeat(32)}`, { ...receiptOf(CAPTURE.transfer), transactionHash: `0x${'13'.repeat(32)}` });
    expect(await err(c.provider.reconcile({ intentDigest: c.d, txHash: `0x${'12'.repeat(32)}` }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
    expect(await err(c.provider.reconcile({ intentDigest: c.d, txHash: '0x1234' }))).toBe('INVALID_INPUT');
    c.chain.receipts.set(`0x${'14'.repeat(32)}`, { status: 'weird' });
    expect(await err(c.provider.reconcile({ intentDigest: c.d, txHash: `0x${'14'.repeat(32)}` }))).toBe('INVALID_INPUT/RECEIPT_INVALID');
  });
  it('unknown intent, unreadable payload, not submitted, deposit reverted', async () => {
    const { provider, guard } = await setup({ open: () => Promise.resolve(new TextEncoder().encode('{')) });
    expect(await err(provider.reconcile({ intentDigest: `sha256:${'0'.repeat(64)}` }))).toBe('INVALID_INPUT');
    const d = `sha256:${'1'.repeat(64)}`;
    await guard.acquire(d, new Uint8Array());
    expect((await provider.reconcile({ intentDigest: d })).status).toBe('not-submitted');
    const r = await guard.advance(d, 1, 'submitted', new Uint8Array());
    expect(await err(provider.reconcile({ intentDigest: d }))).toBe('INVALID_INPUT');
    void r;
    const s = await setup();
    const i = deposit();
    await authorizeReviewed(s, i, dctx);
    s.chain.receipts.set(lower(CAPTURE.shield.receipt.transactionHash), receiptOf(CAPTURE.shield, 'reverted'));
    expect((await s.provider.reconcile({ intentDigest: await intentDigest(i), txHash: CAPTURE.shield.receipt.transactionHash })).status).toBe('failed');
    expect((await s.provider.reconcile({ intentDigest: await intentDigest(i) })).status).toBe('failed');
  });
});

describe('authorize refusals (no silent fallback)', () => {
  it('disabled by default and consent rules', async () => {
    const { provider, port } = await setup({ approval: undefined as never });
    expect(await err(provider.authorize(transfer(), ctx))).toBe('PROVIDER_DISABLED');
    expect(port.calls).toEqual([]);
    const base = await setup();
    const s = await setup({ approval: { ...(base.options.approval as NonNullable<RailgunProviderOptions['approval']>), scope: 'other' } });
    expect(await err(authorizeReviewed(s, transfer(), ctx))).toBe('ACTIVATION_REFUSED');
    expect(await err(authorizeReviewed(base, { ...transfer(), operation: 'nope' } as never, ctx))).toBe('INVALID_INPUT');
    expect(await err(authorizeReviewed(base, transfer({ chainId: 84532 }), ctx))).toBe('PROVIDER_CHAIN_UNSUPPORTED');
    expect(await err(authorizeReviewed(base, transfer(), {}))).toBe('INVALID_INPUT/ADDRESS_INVALID');
  });
  it('wallet init failures', async () => {
    const st = async (v: unknown) => authorizeReviewed(await setup({}, 'payer', { status: () => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v as never)) }), transfer(), ctx);
    // R1 (W3-D7): engine unavailability is DEPENDENCY_UNAVAILABLE.
    expect(await err(st(new Error('no engine')))).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
    expect(await err(st({ ready: false, chainId: 31337, proxy: PROXY, poiRequired: false }))).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
    expect(await err(st({ ready: true, chainId: 31337, proxy: SUBMITTER, poiRequired: false }))).toBe('ACTIVATION_REFUSED/ENGINE_MISMATCH');
    expect(await err(st({ ready: true, chainId: 31337, proxy: PROXY, poiRequired: true }))).toBe('ACTIVATION_REFUSED/ENGINE_MISMATCH');
    expect(await err(st({ ready: 'yes' }))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
    expect(await err(authorizeReviewed(await setup({}, 'payer', { walletAddress: () => Promise.resolve('0zk1bad') }), transfer(), ctx))).toBe('INVALID_INPUT/ADDRESS_INVALID');
  });
  it('sync failure and abort before proving leave no journal record', async () => {
    const s = await setup({}, 'payer', { sync: () => Promise.reject(new Error('rpc')) });
    expect(await err(authorizeReviewed(s, transfer(), ctx))).toBe('DEPENDENCY_UNAVAILABLE/SYNC_FAILED');
    expect(await s.journal.list()).toEqual([]);
    const ac = new AbortController();
    ac.abort();
    expect(await err(authorizeReviewed(await setup(), transfer(), { ...ctx, signal: ac.signal }))).toBe('CAPABILITY_BLOCKED/ABORTED');
    const ac2 = new AbortController();
    const s2 = await setup({}, 'payer', { sync: () => { ac2.abort(); return Promise.reject(new Error('aborted')); } });
    expect(await err(authorizeReviewed(s2, transfer(), { ...ctx, signal: ac2.signal }))).toBe('CAPABILITY_BLOCKED/ABORTED');
    const ac3 = new AbortController();
    const s3 = await setup({}, 'payer', { sync: () => { ac3.abort(); return Promise.resolve(); } });
    expect(await err(authorizeReviewed(s3, transfer(), { ...ctx, signal: ac3.signal }))).toBe('CAPABILITY_BLOCKED/ABORTED');
  });
  it('interrupted proof generation -> abandoned; proof failure -> failed', async () => {
    const ac = new AbortController();
    const s = await setup({}, 'payer', { proveTransfer: () => { ac.abort(); return Promise.reject(new Error('cancelled')); } });
    const i = transfer();
    expect(await err(authorizeReviewed(s, i, { ...ctx, signal: ac.signal }))).toBe('CAPABILITY_BLOCKED/ABORTED');
    expect((await s.journal.get(await intentDigest(i)))?.state).toBe('abandoned');
    const ac2 = new AbortController();
    const s2 = await setup({}, 'payer', { proveUnshield: () => { ac2.abort(); return Promise.resolve(unshieldProved()); } });
    expect(await err(authorizeReviewed(s2, withdrawal(), { ...ctx, signal: ac2.signal }))).toBe('CAPABILITY_BLOCKED/ABORTED');
    const s3 = await setup({}, 'payer', { proveTransfer: () => Promise.reject(new Error('wasm oom')) });
    expect(await err(authorizeReviewed(s3, i, ctx))).toBe('DEPENDENCY_UNAVAILABLE/PROOF_GENERATION_FAILED');
    expect((await s3.journal.get(await intentDigest(i)))?.state).toBe('failed');
  });
  it('invalid proof, wrong amount, insufficient balance, gas above disclosure, implementation swap while proving', async () => {
    const i = transfer();
    // R1 (W6-CRYPTO-03): a verifier that always says false fails the factory known-answer test; this one passes it, then refuses.
    let armed = false;
    const bad = await setup({ verifier: (vk, sig, p) => (armed ? Promise.resolve(false) : capturedVerifier(vk, sig, p)) });
    armed = true;
    expect(await err(authorizeReviewed(bad, i, ctx))).toBe('INVALID_INPUT/PROOF_INVALID');
    expect((await bad.journal.get(await intentDigest(i)))?.state).toBe('failed');
    expect(await err(authorizeReviewed(await setup(), transfer({ amount: 250_001n }), ctx))).toBe('FEE_CONSERVATION/AMOUNT_MISMATCH');
    expect(await err(authorizeReviewed(await setup({}, 'payer', { balances: () => Promise.resolve(balances(249_999n)) }), i, ctx))).toBe('AMOUNT_OUT_OF_BOUNDS/INSUFFICIENT_BALANCE');
    const cheap = await setup({}, 'payer', { estimateGas: () => Promise.resolve({ gasLimit: 1_000_000n, maxFeePerGas: 1_000_000_000n, maxPriorityFeePerGas: 1n }) });
    expect(await err(authorizeReviewed(cheap, i, ctx))).toBe('FEE_CONSERVATION/AMOUNT_MISMATCH');
    const chain = new FakeChain();
    const port2 = fakePort({ over: {} });
    const swapped = await setup({}, 'payer', {
      proveTransfer: async (r) => {
        chain.storage.set(`${PROXY}:${EIP1967_IMPLEMENTATION_SLOT}`, toBytes32(BigInt(SUBMITTER)));
        return port2.proveTransfer(r);
      },
    }, chain);
    expect(await err(authorizeReviewed(swapped, i, ctx))).toBe('ACTIVATION_REFUSED/IMPLEMENTATION_CHANGED');
    expect((await swapped.journal.get(await intentDigest(i)))?.state).toBe('failed');
    const sim = await setup();
    sim.chain.simulateOk = false;
    expect(await err(authorizeReviewed(sim, i, ctx))).toBe('INVALID_INPUT/CALLDATA_INVALID');
    const seal = await setup({ seal: () => Promise.resolve('x' as never) });
    expect(await err(authorizeReviewed(seal, i, ctx))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
  });
  it('deposit refusals mark the record failed', async () => {
    const s = await setup({}, 'payer', { populateShield: () => Promise.reject(new Error('signature rejected')) });
    const i = deposit();
    expect(await err(authorizeReviewed(s, i, dctx))).toBe('DEPENDENCY_UNAVAILABLE/WALLET_UNAVAILABLE');
    expect((await s.journal.get(await intentDigest(i)))?.state).toBe('failed');
    expect(await err(authorizeReviewed(await setup(), deposit({ recipient: PAYEE_0ZK }), dctx))).toBe('INVALID_INPUT/RECIPIENT_MISMATCH');
  });
});

// ------------------------------------------------------------------------------------------------ public testnet shape

const SEPOLIA = 11155111;
// R1: off 31337 the deployment must be owner-approved, pin its POI lists, and the approval must be authenticated (A API).
function sepolia(over: Partial<RailgunProviderOptions> = {}, portOver: Partial<RailgunEnginePort> = {}): Promise<Harness> {
  return harness({
    over: {
      deployment: syntheticDeployment({ id: 'sepolia-shaped-test', chainId: SEPOLIA, status: 'owner-approved', poiRequired: true, poiListKeys: [POI_LIST_KEY], artifacts: officialArtifactPins() }),
      approvalVerifier: () => true, ...over,
    },
    policy: createNetworkPolicy({ chainIds: [SEPOLIA], assets: [{ ...FIX, chainId: SEPOLIA, status: 'owner-approved' }, { ...FIX, chainId: SEPOLIA, address: `0x${'cd'.repeat(20)}`, status: 'testnet-candidate' }] }),
    portOver: { status: () => Promise.resolve({ ready: true, chainId: SEPOLIA, proxy: PROXY, poiRequired: true }), poiNodeStatus: () => Promise.resolve('reachable'), ...portOver },
  });
}
const sIntent = (o: Partial<SettlementIntent> = {}) => transfer({ chainId: SEPOLIA, ...o });
const ack = (...p: ExternalParty[]): AuthorizeContext => ({ ...ctx, acknowledged: p });
// R1 (RG-PRIV-01): a public-testnet spend contacts the POI node, the indexer (quick sync) and the artifact host.
const SPEND: ExternalParty[] = ['eligibility-service', 'indexer', 'artifact-host'];

describe('public-testnet shaped instance (synthetic chain id 11155111, fake RPC)', () => {
  it('capabilities need the POI service; eligibility maps POI buckets', async () => {
    const { provider } = await sepolia();
    const m = validateCapabilityMatrix(provider.capabilities(SEPOLIA));
    // R1 (RG-PRIV-01): was ['eligibility-service'].
    expect(m['private-transfer']).toMatchObject({ status: 'requires-external-service', externalServices: SPEND });
    expect(m['relayed-submission'].status).toBe('unsupported');
    expect(provider.descriptor.eligibilityNotRequiredOn).toEqual([]);
    const q = { chainId: SEPOLIA, asset: TOKEN, amount: 10n };
    const at = async (b: ReturnType<typeof balances>, node = 'reachable') => (await sepolia({}, { balances: () => Promise.resolve(b), poiNodeStatus: () => Promise.resolve(node as never) })).provider.checkEligibility?.(q);
    expect((await at(balances(10n)))?.status).toBe('verified');
    expect((await at(balances(5n, { ShieldPending: 5n })))?.status).toBe('pending');
    expect((await at(balances(0n, { ShieldBlocked: 10n })))?.status).toBe('blocked');
    expect((await at(balances(1n)))?.status).toBe('unavailable');
    expect((await at(balances(10n), 'not-configured'))?.status).toBe('unavailable');
    expect((await (await sepolia({}, { poiNodeStatus: () => Promise.reject(new Error('x')) })).provider.checkEligibility?.(q))?.status).toBe('unavailable');
    expect((await (await sepolia({}, { balances: () => Promise.reject(new Error('x')) })).provider.checkEligibility?.(q))?.status).toBe('unavailable');
    expect((await (await sepolia()).provider.availability(SEPOLIA)).status).toBe('available');
    expect((await (await sepolia({}, { poiNodeStatus: () => Promise.resolve('unreachable') })).provider.availability(SEPOLIA)).status).toBe('degraded');
    expect((await sepolia()).provider.recoveryRequirements().some((r) => r.kind === 'external-service')).toBe(true);
  });
  it('spends need explicit consent and verified eligibility; unapproved assets refused', async () => {
    expect(await err(authorizeReviewed(await sepolia(), sIntent(), ctx))).toBe('CONSENT_REQUIRED');
    // R1 (RG-PRIV-01): acknowledging only the POI node is no longer enough.
    expect(await err(authorizeReviewed(await sepolia(), sIntent(), ack('eligibility-service')))).toBe('CONSENT_REQUIRED');
    for (const b of [balances(0n, { ShieldPending: 250_000n }), balances(0n, { ShieldBlocked: 250_000n }), balances(0n)]) {
      expect(await err(authorizeReviewed(await sepolia({}, { balances: () => Promise.resolve(b) }), sIntent(), ack(...SPEND)))).toBe('ELIGIBILITY_NOT_MET');
    }
    expect(await err(authorizeReviewed(await sepolia({}, { poiNodeStatus: () => Promise.resolve('unreachable') }), sIntent(), ack(...SPEND)))).toBe('ELIGIBILITY_NOT_MET');
    // Verified: proving runs, but the captured 31337 proof is refused on this chain.
    expect(await err(authorizeReviewed(await sepolia(), sIntent(), ack(...SPEND)))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
    expect(await err((await sepolia()).provider.preparePrivateTransfer?.(sIntent({ asset: `0x${'cd'.repeat(20)}` })))).toBe('ASSET_NOT_APPROVED');
  });
  it('relayed submission: broadcaster quote checks, no fallback when it is unavailable', async () => {
    const quote: BroadcasterQuote = { railgunAddress: PAYEE_0ZK, feeAmount: 1_000n, minGasPrice: 1_000_000_000n, expiresAt: NOW + 120 };
    const withBr = (q: () => Promise<BroadcasterQuote>, portOver: Partial<RailgunEnginePort> = {}) => sepolia({ broadcaster: { quote: q } }, portOver);
    const relayed = sIntent({ submission: 'relayed-submission' as SubmissionMode });
    const all = ack(...SPEND, 'broadcaster', 'p2p-network');
    const ok = await withBr(() => Promise.resolve(quote));
    expect(validateCapabilityMatrix(ok.provider.capabilities(SEPOLIA))['relayed-submission']).toMatchObject({ status: 'requires-external-service', externalServices: ['broadcaster', 'p2p-network'] });
    const p = await ok.provider.preparePrivateTransfer?.(relayed);
    expect(p?.fees.components.find((c) => c.kind === 'broadcaster')).toMatchObject({ amount: { kind: 'exact', value: 1_000n }, deductedFromAmount: false });
    expect(p?.fees.components.find((c) => c.kind === 'network-gas')?.amount).toEqual({ kind: 'exact', value: 0n });
    expect(validateGuarantees(ok.provider.guarantees('private-transfer', 'relayed-submission')).hiddenOnChain).toContain('sender-public-address');
    expect(await err(authorizeReviewed(ok, relayed, ack(...SPEND)))).toBe('CONSENT_REQUIRED');
    // Consent given: the captured self-submitted proof has minGasPrice 0, which the relayed terms refuse.
    expect(await err(authorizeReviewed(await withBr(() => Promise.resolve(quote)), relayed, all))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
    // R1 (W3-D7, W6-08): an unreachable broadcaster refuses the quote (DEPENDENCY_UNAVAILABLE); when it goes away after
    // review, authorize refuses before proving and before any journal write.
    expect(await err((await withBr(() => Promise.reject(new Error('waku offline')))).provider.preparePrivateTransfer?.(relayed))).toBe('DEPENDENCY_UNAVAILABLE/BROADCASTER_UNAVAILABLE');
    let online = true;
    const down = await withBr(() => (online ? Promise.resolve(quote) : Promise.reject(new Error('waku offline'))));
    const reviewed = await prepare(down.provider, relayed);
    online = false;
    down.port.calls.length = 0;
    expect(await err(down.provider.authorize(relayed, { ...all, reviewed }))).toBe('DEPENDENCY_UNAVAILABLE/BROADCASTER_UNAVAILABLE');
    expect(down.port.calls).not.toContain('proveTransfer');
    expect(await down.journal.list()).toEqual([]);
    expect(await err((await withBr(() => Promise.resolve({ ...quote, feeAmount: 10_000n }))).provider.preparePrivateTransfer?.(relayed))).toBe('AMOUNT_OUT_OF_BOUNDS/BROADCASTER_FEE_TOO_HIGH');
    expect(await err((await withBr(() => Promise.resolve({ ...quote, expiresAt: NOW }))).provider.preparePrivateTransfer?.(relayed))).toBe('QUOTE_EXPIRED/QUOTE_EXPIRED');
    expect(await err((await withBr(() => Promise.resolve({ ...quote, railgunAddress: '0zk1x' }))).provider.preparePrivateTransfer?.(relayed))).toBe('INVALID_INPUT/ADDRESS_INVALID');
    expect(await err((await withBr(() => Promise.resolve({ ...quote, feeAmount: -1n }))).provider.preparePrivateTransfer?.(relayed))).toBe('INVALID_INPUT/PORT_OUTPUT_INVALID');
    expect(await err((await sepolia()).provider.preparePrivateTransfer?.(relayed))).toBe('CAPABILITY_UNSUPPORTED');
  });
});

void IMPL;
void SettlementGuard;
