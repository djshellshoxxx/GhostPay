import type { Address, Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SPONSORSHIP_SETTINGS,
  PayerSponsorError,
  authorizeSponsorship,
  buildSendCallsRequest,
  parsePaymasterEndpoint,
  planSponsorship,
  readSponsoredCallsStatus,
  sendSponsoredCalls,
  type Eip1193Like,
  type PlanSponsorshipInput,
  type ReviewedCall,
  type SponsorshipOffer,
  type SponsorshipPlan,
} from './index.js';
import { ACCOUNT, NOW, PM_URL, REVIEWED, ROUTER, SEPOLIA, SEPOLIA_HEX, STEALTH, mockWallet, rpcError, type Handler } from './wallet.testutil.js';

const SUPPORTED_CAPS = { [SEPOLIA_HEX]: { paymasterService: { supported: true }, atomic: { status: 'supported' } } };
const ON = { enabled: true, paymaster: parsePaymasterEndpoint({ url: PM_URL, context: { policyId: 'testnet-policy' } }) };

function input(provider: Eip1193Like, over: Partial<PlanSponsorshipInput> = {}): PlanSponsorshipInput {
  return { provider, settings: ON, chainId: SEPOLIA, account: ACCOUNT, calls: REVIEWED, nowMs: NOW, notAfterMs: NOW + 600_000, ...over };
}

async function offerFor(caps: unknown = SUPPORTED_CAPS, over: Partial<PlanSponsorshipInput> = {}): Promise<SponsorshipOffer> {
  const plan = await planSponsorship(input(mockWallet({ wallet_getCapabilities: () => caps }).provider, over));
  if (plan.kind !== 'offer') throw new Error(`expected an offer, got ${plan.kind}`);
  return plan.offer;
}

const fixedBytes = (b: Uint8Array): Uint8Array => b.fill(7);
const ack = { acknowledged: true, nowMs: NOW + 1_000 } as const;

describe('planSponsorship: default off, eligibility and capability detection', () => {
  it('is off by default and never contacts the wallet', async () => {
    const w = mockWallet({});
    expect(await planSponsorship(input(w.provider, { settings: DEFAULT_SPONSORSHIP_SETTINGS }))).toEqual({ kind: 'off' });
    expect(await planSponsorship(input(w.provider, { settings: { enabled: 'true' as unknown as boolean, paymaster: ON.paymaster } }))).toEqual({ kind: 'off' });
    expect(w.requests).toEqual([]);
  });

  it('refuses chains off the testnet allowlist, a missing URL and an expired payment before asking the wallet', async () => {
    const w = mockWallet({ wallet_getCapabilities: () => SUPPORTED_CAPS });
    const reasons = await Promise.all([
      planSponsorship(input(w.provider, { chainId: 1 })),
      planSponsorship(input(w.provider, { chainId: 8453 })),
      planSponsorship(input(w.provider, { settings: { enabled: true } })),
    ]);
    expect(reasons.map((p) => (p.kind === 'unavailable' ? p.reason : p.kind))).toEqual(['CHAIN_NOT_ALLOWED', 'CHAIN_NOT_ALLOWED', 'NO_PAYMASTER_URL']);
    expect(await planSponsorship(input(w.provider, { notAfterMs: NOW }))).toEqual({ kind: 'expired' });
    expect(w.requests).toEqual([]);
  });

  it('asks wallet_getCapabilities once, for this account and chain only', async () => {
    const w = mockWallet({ wallet_getCapabilities: () => SUPPORTED_CAPS });
    expect((await planSponsorship(input(w.provider))).kind).toBe('offer');
    expect(w.requests).toEqual([{ method: 'wallet_getCapabilities', params: [ACCOUNT, [SEPOLIA_HEX]] }]);
  });

  const reason = (p: SponsorshipPlan): string => (p.kind === 'unavailable' ? p.reason : p.kind);
  it.each([
    ['per-chain support', SUPPORTED_CAPS, 'offer'],
    ['all-chain 0x0 support', { '0x0': { paymasterService: { supported: true }, atomic: { status: 'supported' } } }, 'offer'],
    ['upper-case hex chain key', { '0xAA36A7': SUPPORTED_CAPS[SEPOLIA_HEX] }, 'offer'],
    ['chain entry overrides 0x0', { '0x0': { paymasterService: { supported: true }, atomic: { status: 'supported' } }, [SEPOLIA_HEX]: { paymasterService: { supported: false } } }, 'PAYMASTER_UNSUPPORTED'],
    ['only another chain', { '0x14a34': SUPPORTED_CAPS[SEPOLIA_HEX] }, 'PAYMASTER_UNSUPPORTED'],
    ['supported is not literally true', { [SEPOLIA_HEX]: { paymasterService: { supported: 'yes' }, atomic: { status: 'supported' } } }, 'PAYMASTER_UNSUPPORTED'],
    ['duplicate keys for one chain', { [SEPOLIA_HEX]: SUPPORTED_CAPS[SEPOLIA_HEX], '0xAA36A7': SUPPORTED_CAPS[SEPOLIA_HEX] }, 'PAYMASTER_UNSUPPORTED'],
    ['duplicate 0x0 keys', { '0x0': SUPPORTED_CAPS[SEPOLIA_HEX], '0x00': SUPPORTED_CAPS[SEPOLIA_HEX] }, 'PAYMASTER_UNSUPPORTED'],
    ['decimal chain key', { '11155111': SUPPORTED_CAPS[SEPOLIA_HEX] }, 'PAYMASTER_UNSUPPORTED'],
    ['array result', [SUPPORTED_CAPS], 'PAYMASTER_UNSUPPORTED'],
    ['null result', null, 'PAYMASTER_UNSUPPORTED'],
    ['non-object chain entry', { [SEPOLIA_HEX]: true }, 'PAYMASTER_UNSUPPORTED'],
  ])('%s', async (_name, caps, expected) => {
    expect(reason(await planSponsorship(input(mockWallet({ wallet_getCapabilities: () => caps }).provider)))).toBe(expected);
  });

  it.each([
    [4100, 'UNAUTHORIZED'],
    [4200, 'NO_EIP5792'],
    [-32601, 'NO_EIP5792'],
    [-32004, 'NO_EIP5792'],
    [-32603, 'CAPABILITY_QUERY_FAILED'],
    [4001, 'CAPABILITY_QUERY_FAILED'],
  ])('maps a wallet_getCapabilities error %i to %s', async (code, expected) => {
    const w = mockWallet({ wallet_getCapabilities: () => { throw rpcError(code); } });
    expect(reason(await planSponsorship(input(w.provider)))).toBe(expected);
  });

  it('treats a thrown value without a readable code as a failed query', async () => {
    const hostile = new Error('provider error');
    Object.defineProperty(hostile, 'code', { get: () => { throw new Error('hostile getter'); } });
    const w = mockWallet({ wallet_getCapabilities: () => { throw hostile; } });
    expect(reason(await planSponsorship(input(w.provider)))).toBe('CAPABILITY_QUERY_FAILED');
  });

  it('needs atomic support for a multi-call batch and discloses an account upgrade for atomic: ready', async () => {
    const caps = (status?: string): unknown => ({ [SEPOLIA_HEX]: { paymasterService: { supported: true }, ...(status === undefined ? {} : { atomic: { status } }) } });
    for (const status of ['unsupported', 'bogus', undefined]) {
      expect(reason(await planSponsorship(input(mockWallet({ wallet_getCapabilities: () => caps(status) }).provider)))).toBe('ATOMIC_UNSUPPORTED');
    }
    const ready = await offerFor(caps('ready'));
    expect(ready.summary.accountUpgradeMayBePrompted).toBe(true);
    expect(ready.summary.notices.map((n) => n.code)).toContain('ACCOUNT_UPGRADE');
    const supported = await offerFor(caps('supported'));
    expect(supported.summary.accountUpgradeMayBePrompted).toBe(false);
    expect(supported.summary.notices.map((n) => n.code)).not.toContain('ACCOUNT_UPGRADE');
    // One call needs no atomicity at all.
    const single = await offerFor(caps(undefined), { calls: REVIEWED.slice(1) });
    expect(single.summary.accountUpgradeMayBePrompted).toBe(false);
    expect(authorizeSponsorship(single, ack, fixedBytes).request.atomicRequired).toBe(false);
  });

  it('bounds the offer by the validity window and the payment deadline', async () => {
    expect((await offerFor(SUPPORTED_CAPS)).expiresAtMs).toBe(NOW + 120_000);
    expect((await offerFor(SUPPORTED_CAPS, { validForMs: 10_000 })).expiresAtMs).toBe(NOW + 10_000);
    expect((await offerFor(SUPPORTED_CAPS, { notAfterMs: NOW + 5_000 })).expiresAtMs).toBe(NOW + 5_000);
    const w = mockWallet({});
    for (const validForMs of [9_999, 300_001, 1.5]) {
      await expect(planSponsorship(input(w.provider, { validForMs }))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
  });

  it.each([
    ['no calls', { calls: [] }],
    ['nine calls', { calls: Array.from({ length: 9 }, () => REVIEWED[1] as ReviewedCall) }],
    ['bad to', { calls: [{ to: '0x12', data: '0x', value: 0n }] }],
    ['mis-checksummed to', { calls: [{ to: '0x2222222222222222222222222222222222222222'.replace('22', 'Aa') as Address, data: '0x', value: 0n }] }],
    ['odd data', { calls: [{ to: ROUTER, data: '0xabc', value: 0n }] }],
    ['negative value', { calls: [{ to: ROUTER, data: '0x', value: -1n }] }],
    ['number value', { calls: [{ to: ROUTER, data: '0x', value: 1 as unknown as bigint }] }],
    ['oversized data', { calls: [{ to: ROUTER, data: `0x${'00'.repeat(128 * 1024 + 1)}`, value: 0n }] }],
    ['bad account', { account: '0xnope' }],
    ['bad chain', { chainId: 0 }],
    ['bad clock', { nowMs: -1 }],
    ['bad deadline', { notAfterMs: Number.NaN }],
  ])('rejects malformed input: %s', async (_name, over) => {
    await expect(planSponsorship(input(mockWallet({}).provider, over as Partial<PlanSponsorshipInput>))).rejects.toBeInstanceOf(PayerSponsorError);
  });
});

describe('transaction integrity: sponsorship only adds the capability', () => {
  it('sponsored and unsponsored requests carry byte-identical reviewed calls', () => {
    const args = { chainId: SEPOLIA, from: ACCOUNT, calls: REVIEWED, id: '0x01' } as const;
    const unsponsored = buildSendCallsRequest(args);
    const sponsored = buildSendCallsRequest({ ...args, paymaster: { url: ON.paymaster.url, context: ON.paymaster.context } });
    expect(JSON.stringify(sponsored.calls)).toBe(JSON.stringify(unsponsored.calls));
    const { capabilities, ...rest } = sponsored;
    expect(rest).toEqual(unsponsored);
    expect('capabilities' in unsponsored).toBe(false);
    // Non-optional on purpose: a wallet without paymaster support must refuse (5700), not charge gas silently.
    expect(capabilities).toEqual({ paymasterService: { url: ON.paymaster.url, context: { policyId: 'testnet-policy' } } });
    sponsored.calls.forEach((c, i) => {
      expect(c.to).toBe(REVIEWED[i]?.to);
      expect(c.data).toBe(REVIEWED[i]?.data);
      expect('value' in c).toBe(false);
    });
    const native = buildSendCallsRequest({ ...args, calls: [{ to: ROUTER, data: '0x', value: 10n ** 18n }] });
    expect(native.calls).toEqual([{ to: ROUTER, data: '0x', value: '0xde0b6b3a7640000' }]);
    expect(native.atomicRequired).toBe(false);
    expect(Object.isFrozen(sponsored) && Object.isFrozen(sponsored.calls) && Object.isFrozen(sponsored.calls[0])).toBe(true);
  });

  it('the wallet receives exactly the authorized request, whatever the caller does to its calls afterwards', async () => {
    const calls = REVIEWED.map((c) => ({ ...c }));
    const offer = await offerFor(SUPPORTED_CAPS, { calls });
    (calls[1] as { data: Hex }).data = '0xdeadbeef';
    calls.push({ to: STEALTH, data: '0x', value: 1n });
    const auth = authorizeSponsorship(offer, ack, fixedBytes);
    const w = mockWallet({ wallet_sendCalls: () => ({ id: auth.request.id }) });
    expect(await sendSponsoredCalls(w.provider, auth, NOW + 2_000)).toEqual({ kind: 'submitted', id: auth.request.id });
    expect(w.requests).toEqual([{ method: 'wallet_sendCalls', params: [JSON.parse(JSON.stringify(auth.request))] }]);
    const sent = (w.requests[0]?.params as [{ calls: unknown; capabilities: unknown; from: string; chainId: string; id: string }])[0];
    const unsponsored = buildSendCallsRequest({ chainId: SEPOLIA, from: ACCOUNT, calls: REVIEWED, id: auth.request.id });
    expect(JSON.stringify(sent.calls)).toBe(JSON.stringify(unsponsored.calls));
    expect(sent).toMatchObject({ from: ACCOUNT, chainId: SEPOLIA_HEX, id: `0x${'07'.repeat(32)}`, atomicRequired: true });
    expect(Object.keys(sent.capabilities as object)).toEqual(['paymasterService']);
  });
});

describe('authorization, expiry and sending', () => {
  it('requires explicit acknowledgement inside the offer window', async () => {
    const offer = await offerFor();
    expect(() => authorizeSponsorship(offer, { acknowledged: false as unknown as true, nowMs: NOW })).toThrow(PayerSponsorError);
    for (const nowMs of [NOW - 1, offer.expiresAtMs, offer.expiresAtMs + 1, Number.NaN]) {
      expect(() => authorizeSponsorship(offer, { acknowledged: true, nowMs })).toThrow(expect.objectContaining({ code: 'QUOTE_EXPIRED' }) as Error);
    }
    expect(() => authorizeSponsorship({ ...offer, chainId: 1 }, ack)).toThrow(expect.objectContaining({ code: 'MAINNET_FORBIDDEN' }) as Error);
    expect(authorizeSponsorship(offer, ack).request.id).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('sends once; a used, copied or forged authorization is refused', async () => {
    const auth = authorizeSponsorship(await offerFor(), ack, fixedBytes);
    const w = mockWallet({ wallet_sendCalls: () => auth.request.id });
    expect(await sendSponsoredCalls(w.provider, auth, NOW + 2_000)).toEqual({ kind: 'submitted', id: auth.request.id });
    await expect(sendSponsoredCalls(w.provider, auth, NOW + 2_000)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(sendSponsoredCalls(w.provider, { ...auth }, NOW + 2_000)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(w.requests).toHaveLength(1);
  });

  it('does not ask the wallet once the authorization expired or the clock moved backwards', async () => {
    const offer = await offerFor();
    const w = mockWallet({ wallet_sendCalls: () => ({ id: '0x01' }) });
    for (const nowMs of [offer.expiresAtMs, ack.nowMs - 1]) {
      expect(await sendSponsoredCalls(w.provider, authorizeSponsorship(offer, ack, fixedBytes), nowMs)).toEqual({ kind: 'expired' });
    }
    expect(w.requests).toEqual([]);
  });

  it.each([
    [4001, 'USER_REJECTED'],
    [4100, 'UNAUTHORIZED'],
    [4200, 'NO_EIP5792'],
    [-32601, 'NO_EIP5792'],
    [-32602, 'INVALID_PARAMS'],
    [5700, 'PAYMASTER_UNSUPPORTED'],
    [5710, 'CHAIN_UNSUPPORTED'],
    [5740, 'BUNDLE_TOO_LARGE'],
    [5750, 'UPGRADE_REJECTED'],
    [5760, 'ATOMIC_UNSUPPORTED'],
  ])('refusal %i (%s) falls back to the unchanged reviewed calls, only by user choice', async (code, expected) => {
    const auth = authorizeSponsorship(await offerFor(), ack, fixedBytes);
    const out = await sendSponsoredCalls(mockWallet({ wallet_sendCalls: () => { throw rpcError(code); } }).provider, auth, NOW + 2_000);
    expect(out).toEqual({ kind: 'not-sent', reason: expected, fallback: { calls: REVIEWED, requiresUserChoice: true } });
  });

  it.each([
    ['internal error', () => { throw rpcError(-32603); }],
    ['duplicate id', () => { throw rpcError(5720); }],
    ['disconnected', () => { throw rpcError(4900); }],
    ['no code', () => { throw new Error('timeout'); }],
    ['empty result', () => ({})],
    ['id with whitespace', () => ({ id: 'a b' })],
    ['oversized id', () => ({ id: 'a'.repeat(8195) })],
  ])('an uncertain send (%s) never offers a fallback', async (_name, handler) => {
    const auth = authorizeSponsorship(await offerFor(), ack, fixedBytes);
    const out = await sendSponsoredCalls(mockWallet({ wallet_sendCalls: handler }).provider, auth, NOW + 2_000);
    expect(out).toEqual({ kind: 'outcome-unknown', id: auth.request.id });
  });
});

describe('readSponsoredCallsStatus', () => {
  const H = `0x${'ab'.repeat(32)}`;
  async function status(handler: Handler, id?: string): Promise<unknown> {
    const auth = authorizeSponsorship(await offerFor(), ack, fixedBytes);
    return readSponsoredCallsStatus(mockWallet({ wallet_getCallsStatus: handler }).provider, auth, id ?? auth.request.id);
  }
  const fallback = { calls: REVIEWED, requiresUserChoice: true };

  it.each([
    [{ status: 100 }, { state: 'pending', transactionHashes: [] }],
    [{ status: 120, chainId: SEPOLIA_HEX }, { state: 'pending', transactionHashes: [] }],
    [{ status: 200, chainId: SEPOLIA_HEX, receipts: [{ transactionHash: H }] }, { state: 'confirmed', transactionHashes: [H] }],
    [{ status: 400 }, { state: 'not-included', transactionHashes: [], fallback }],
    [{ status: 500, receipts: [{ transactionHash: H }] }, { state: 'reverted', transactionHashes: [H] }],
    [{ status: 600, receipts: [] }, { state: 'partially-reverted', transactionHashes: [] }],
    [{ status: 201 }, { state: 'unknown', transactionHashes: [] }],
    [{ status: '200' }, { state: 'unknown', transactionHashes: [] }],
    [{ status: 200, chainId: '0x1' }, { state: 'unknown', transactionHashes: [] }],
    [{ status: 200, chainId: 11155111 }, { state: 'unknown', transactionHashes: [] }],
    [{ status: 200, receipts: [{ transactionHash: '0x12' }] }, { state: 'unknown', transactionHashes: [] }],
    [{ status: 200, receipts: {} }, { state: 'unknown', transactionHashes: [] }],
    [null, { state: 'unknown', transactionHashes: [] }],
  ])('maps %j', async (raw, expected) => {
    expect(await status(() => raw)).toEqual(expected);
  });

  it('5730 for our own id means the wallet never received it; other failures stay unknown', async () => {
    expect(await status(() => { throw rpcError(5730); })).toEqual({ state: 'unknown-to-wallet', fallback });
    expect(await status(() => { throw rpcError(5730); }, 'another-id')).toEqual({ state: 'unknown', transactionHashes: [] });
    expect(await status(() => { throw rpcError(-32603); })).toEqual({ state: 'unknown', transactionHashes: [] });
  });

  it('refuses an authorization it did not issue', async () => {
    const auth = authorizeSponsorship(await offerFor(), ack, fixedBytes);
    await expect(readSponsoredCallsStatus(mockWallet({}).provider, { ...auth }, auth.request.id)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('cost and disclosure summary', () => {
  it('names who pays gas, adds no fee or call, and shows only the paymaster origin', async () => {
    const { summary } = await offerFor();
    expect(summary).toMatchObject({ gasPayer: 'paymaster-requested', paymasterOrigin: 'https://paymaster.example', addedCalls: 0, addedTokenFee: 0n });
    expect(summary.notices.map((n) => n.code)).toEqual([
      'GAS_PAYER', 'WALLET_DECIDES', 'NO_ADDED_FEE', 'URL_TO_WALLET', 'THIRD_PARTY', 'SPONSOR_SEES', 'PAYER_PUBLIC', 'TESTNET_ONLY',
    ]);
    const text = summary.notices.map((n) => n.text).join(' ');
    expect(text).toContain('https://paymaster.example');
    expect(text).not.toContain('SECRET-KEY-123');
    expect(text).not.toContain('/rpc/v1');
    expect(text).not.toMatch(/\b(?:anonymous|anonymity|unlinkable|untraceable|audited|deployed|hosted|mainnet-ready|verified seller)\b/i);
    expect(Object.isFrozen(summary.notices)).toBe(true);
  });
});
