import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  RUNTIME_PROFILES,
  SettlementError,
  UINT120_MAX,
  detectRuntime,
  evaluateActivation,
  evaluateBoundActivation,
  feeFromBps,
  formatAmount,
  type FeeDisclosure,
  type PreparedOperation,
  type ProviderDescriptor,
} from '@ghostpay/settlement-provider';
import { authorizationSummary, feeDisclosureView, providerSelectionEntries, validateSelection } from './ui-model.js';
import { durationText, listText, shortAddress } from './ui-model-text.js';
import {
  BANNED_COPY, DORMANT, ENABLED, POLICY, RAILGUN_DESCRIPTOR, SEPOLIA_CANDIDATE, SYNTHETIC_NOW, SYNTHETIC_TUSD, allStrings, preparedFor,
} from './ui-model.testutil.js';

const FULL_RUNTIME = detectRuntime({
  BigInt, crypto: globalThis.crypto, WebAssembly: { validate: () => true }, Worker: function Worker() {}, indexedDB: { open: () => undefined }, crossOriginIsolated: false,
});
const GAS_PAYER = '0x7e57000000000000000000000000000000000abc';

/** Scans our own copy. Provider-supplied step descriptions are passed through (after the settlement-provider wording
 * check) and are excluded here: the mock names its operation id "private-transfer". */
function expectCleanCopy(v: unknown): void {
  const own = typeof v === 'object' && v !== null && 'signs' in v ? { ...v, signs: (v as { signs: readonly { kindText: string }[] }).signs.map((s) => s.kindText) } : v;
  const texts = allStrings(own);
  expect(texts.length).toBeGreaterThan(0);
  for (const t of texts) expect(t, t).not.toMatch(BANNED_COPY);
}

describe('providerSelectionEntries', () => {
  it('shows RAILGUN as dormant by default with the D1 reason, and never selectable', () => {
    const [e] = providerSelectionEntries([{ descriptor: RAILGUN_DESCRIPTOR, activation: DORMANT, runtime: FULL_RUNTIME }], 11155111);
    expect(e).toMatchObject({ id: 'railgun-v2', name: 'RAILGUN', badge: 'dormant', selectable: false, tone: 'neutral', badgeText: 'Dormant: off by default' });
    expect(e?.why.summary).toMatch(/switched off by default/);
    expect(e?.why.details.join(' ')).toMatch(/BN254/);
    expect(Object.isFrozen(e)).toBe(true);
    expectCleanCopy(e);
  });

  it('reports refused or malformed activation as disabled', () => {
    const refused = evaluateActivation(RAILGUN_DESCRIPTOR, 11155111, { approvalId: 'appr-1', scope: 'other-provider', chainIds: [11155111], expiresAt: SYNTHETIC_NOW + 60 }, SYNTHETIC_NOW);
    expect(refused.enabled).toBe(false);
    const [a, b] = providerSelectionEntries([
      { descriptor: RAILGUN_DESCRIPTOR, activation: refused },
      { descriptor: RAILGUN_DESCRIPTOR, activation: { enabled: false, reason: 'no code' } },
    ], 11155111);
    expect(a).toMatchObject({ badge: 'disabled', selectable: false, tone: 'danger' });
    expect(a?.why.summary).toMatch(/does not cover this provider/);
    expect(b?.why.summary).toBe(a?.why.summary);
  });

  it('is selectable only with a real owner approval, on a supported test network, with all runtime features', async () => {
    // R1 (W6S-10): the approval must be bound and authenticated off the local chain (evaluateBoundActivation + verifier).
    const digest = `sha256:${'ab'.repeat(32)}`;
    const approval = {
      approvalId: 'appr-1', scope: 'railgun-v2', chainIds: [11155111], expiresAt: SYNTHETIC_NOW + 3600, issuedAt: SYNTHETIC_NOW - 60, deploymentDigest: digest,
      providerVersion: RAILGUN_DESCRIPTOR.version, signature: 'synthetic-signature',
    };
    const activation = await evaluateBoundActivation(RAILGUN_DESCRIPTOR, 11155111, approval, SYNTHETIC_NOW, { deploymentDigest: digest, deploymentStatus: 'owner-approved', verifier: () => true });
    expect(activation).toMatchObject({ enabled: true, authenticated: true });
    const [e] = providerSelectionEntries([{ descriptor: RAILGUN_DESCRIPTOR, activation, runtime: FULL_RUNTIME, availability: { status: 'available', reason: 'ok', checkedAt: SYNTHETIC_NOW, dependsOn: [] } }], 11155111);
    expect(e).toMatchObject({ badge: 'testnet-only', selectable: true, tone: 'info' });
    expect(e?.why.summary).toBe('Available on Ethereum Sepolia test network with test tokens only.');
    expect(e?.why.details[0]).toMatch(/pre-audit/);
  });

  it('refuses mainnet even when activation claims to be enabled', () => {
    const [e] = providerSelectionEntries([{ descriptor: RAILGUN_DESCRIPTOR, activation: ENABLED }], 1);
    expect(e).toMatchObject({ badge: 'disabled', selectable: false });
    expect(e?.why.summary).toMatch(/Mainnet is never available/);
  });

  it('explains unsupported networks, browsers and unavailable services', () => {
    const entries = providerSelectionEntries([
      { descriptor: RAILGUN_DESCRIPTOR, activation: ENABLED },
      { descriptor: RAILGUN_DESCRIPTOR, activation: ENABLED, runtime: detectRuntime(RUNTIME_PROFILES['tor-browser-safer-like']) },
      { descriptor: RAILGUN_DESCRIPTOR, activation: ENABLED, runtime: { bigint: true } as never },
      { descriptor: RAILGUN_DESCRIPTOR, activation: ENABLED, availability: { status: 'unavailable', reason: 'The RPC provider did not answer.', checkedAt: 1, dependsOn: ['rpc-provider'] } },
    ], 84532);
    expect(entries[0]).toMatchObject({ badge: 'unsupported-network', selectable: false });
    expect(entries[0]?.why.details[0]).toBe('Supported: Local test chain (31337) and Ethereum Sepolia test network.');
    const onSepolia = providerSelectionEntries([
      { descriptor: RAILGUN_DESCRIPTOR, activation: ENABLED, runtime: detectRuntime(RUNTIME_PROFILES['tor-browser-safer-like']) },
      { descriptor: RAILGUN_DESCRIPTOR, activation: ENABLED, runtime: { bigint: true } as never },
      { descriptor: RAILGUN_DESCRIPTOR, activation: ENABLED, availability: { status: 'unavailable', reason: 'The RPC provider did not answer.', checkedAt: 1, dependsOn: ['rpc-provider'] } },
    ], 11155111);
    expect(onSepolia[0]).toMatchObject({ badge: 'unsupported-browser', tone: 'warning', selectable: false });
    expect(onSepolia[0]?.why.details.join(' ')).toMatch(/WebAssembly is unavailable or disabled/);
    expect(onSepolia[1]?.why.details[0]).toMatch(/malformed/);
    expect(onSepolia[2]).toMatchObject({ badge: 'unavailable', selectable: false });
    expect(onSepolia[2]?.why.details[0]).toBe('The RPC provider did not answer.');
    expect(entries).toHaveLength(4);
  });

  it('fails closed on an invalid descriptor and keeps only a safe id', () => {
    const bad = { ...RAILGUN_DESCRIPTOR, enabledByDefault: true } as unknown as ProviderDescriptor;
    const weird = { ...RAILGUN_DESCRIPTOR, id: '<script>', family: 'unknown' } as unknown as ProviderDescriptor;
    const [a, b] = providerSelectionEntries([{ descriptor: bad, activation: ENABLED }, { descriptor: weird, activation: ENABLED }], 31337);
    expect(a).toMatchObject({ id: 'railgun-v2', name: 'Unknown provider', badge: 'disabled', selectable: false });
    expect(b?.id).toBe('invalid-provider');
  });

  it('uses no family notes for other families', () => {
    const mock = { ...RAILGUN_DESCRIPTOR, id: 'pp-v1', family: 'privacy-pools-v1', maturity: 'testnet-candidate' } as ProviderDescriptor;
    const [e] = providerSelectionEntries([{ descriptor: mock, activation: DORMANT }], 31337);
    expect(e).toMatchObject({ name: 'Privacy Pools v1', maturityText: 'Test network candidate, experimental' });
    expect(e?.why.details).toEqual([]);
  });
});

describe('validateSelection', () => {
  const base = { policy: POLICY, descriptor: RAILGUN_DESCRIPTOR };

  it('asks for a network, then reports network problems before looking at the token', () => {
    expect(validateSelection(base)).toEqual({ ok: false, errors: { network: 'Choose a test network.' } });
    expect(validateSelection({ ...base, chainId: 1, asset: SYNTHETIC_TUSD.address }).errors.network).toMatch(/Mainnet is not available/);
    expect(validateSelection({ ...base, chainId: 5 }).errors.network).toMatch(/not on the list of allowed test networks/);
    expect(validateSelection({ ...base, chainId: 84532, asset: 'garbage' }).errors).toEqual({ network: 'The selected provider does not support this network.' });
    const narrow = { ...base, policy: { chainIds: [31337], assets: [SYNTHETIC_TUSD] } };
    expect(validateSelection({ ...narrow, chainId: 11155111 }).errors.network).toMatch(/not on the list/);
  });

  it('asks for a token and explains each token problem', () => {
    expect(validateSelection({ ...base, chainId: 31337 }).errors).toEqual({ asset: 'Choose a token.' });
    expect(validateSelection({ ...base, chainId: 31337, asset: '   ' }).errors).toEqual({ asset: 'Choose a token.' });
    expect(validateSelection({ ...base, chainId: 31337, asset: '0x1234' }).errors.asset).toMatch(/not a valid token address/);
    expect(validateSelection({ ...base, chainId: 31337, asset: '0x' + '1'.repeat(40) }).errors.asset).toMatch(/not on the allowed list/);
    expect(validateSelection({ ...base, chainId: 31337, asset: SEPOLIA_CANDIDATE.address }).errors.asset).toMatch(/different network/);
    expect(validateSelection({ ...base, chainId: 11155111, asset: SEPOLIA_CANDIDATE.address }).errors.asset).toMatch(/not been approved/);
    const throwing = validateSelection({ ...base, chainId: 31337, asset: '0x7E57000000000000000000000000000000000001', checksum: () => { throw new Error('x'); } });
    expect(throwing.errors.asset).toMatch(/not a valid token address/);
  });

  it('parses amounts exactly and explains amount problems', () => {
    const at = (amountText?: string) => validateSelection({ ...base, chainId: 31337, asset: SYNTHETIC_TUSD.address, amountText });
    expect(at(undefined).errors).toEqual({ amount: 'Enter an amount.' });
    expect(at('1,5').errors.amount).toMatch(/digits and at most one dot/);
    expect(at('-1').errors.amount).toMatch(/digits and at most one dot/);
    expect(at('1.1234567').errors.amount).toBe('tUSD allows at most 6 decimal places.');
    expect(at('0').errors.amount).toMatch(/above zero and no more than 1329227995784915872903807060280.344575 tUSD/);
    expect(at('2000000000000000000000000000000').errors.amount).toMatch(/above zero/);
    const ok = at(' 12.5 ');
    expect(ok).toMatchObject({ ok: true, amount: 12_500_000n, amountDisplay: '12.5 tUSD', network: 'Local test chain (31337)', errors: {} });
    expect(ok.asset?.symbol).toBe('tUSD');
  });

  it('round-trips any in-bounds amount exactly (no floating point)', () => {
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: UINT120_MAX }), (units) => {
      const r = validateSelection({ ...base, chainId: 31337, asset: SYNTHETIC_TUSD.address, amountText: formatAmount(units, 6) });
      return r.ok && r.amount === units;
    }), { numRuns: 500, seed: 5 });
  });
});

describe('feeDisclosureView', () => {
  it('lists exact fee lines, totals and a summary for a real mock deposit', async () => {
    const p = await preparedFor('deposit', 'self-submission');
    // R1 (W6-CRYPTO-04): the caller passes the block the contract fees were read at.
    const v = feeDisclosureView(p.fees, { requiredKinds: ['protocol-shield'], nowSeconds: SYNTHETIC_NOW, asOfBlock: 1000 });
    expect(v.status).toBe('ready');
    expect(v.blockingReasons).toEqual([]);
    expect(v.summary).toBe('You send 1 tUSD; 0.9975 tUSD is credited after deducted fees; you also pay between 0.000001 and 0.000003 tETH on top.');
    expect(v.totals).toEqual([
      { label: 'You send', value: '1 tUSD' },
      { label: 'Fees deducted from it', value: '0.0025 tUSD' },
      { label: 'Credited after deducted fees', value: '0.9975 tUSD' },
      { label: 'Also paid on top', value: 'between 0.000001 and 0.000003 tETH' },
    ]);
    const shield = v.lines.find((l) => l.kind === 'protocol-shield');
    expect(shield).toEqual({
      kind: 'protocol-shield', label: 'RAILGUN shield fee', amountText: '0.0025 tUSD', rateText: '0.25%', howText: 'Deducted from the amount', payerText: 'Paid by you',
      sourceText: 'Read from the contract at block 1000', exactness: 'exact', blocking: false,
    });
    expect(v.lines.find((l) => l.kind === 'ghostpay-service')?.amountText).toBe('0 tUSD');
    expect(v.expiresText).toBe('This quote expires in 5 min 00 s.');
    expectCleanCopy(v);
  });

  it('blocks on unknown, missing, non-conserving, expired and malformed disclosures', async () => {
    const p = await preparedFor('private-transfer', 'relayed-submission');
    const d = p.fees;
    const unknownGas: FeeDisclosure = { ...d, components: d.components.map((c) => (c.kind === 'network-gas' ? { ...c, amount: { kind: 'unknown' } } : c)) };
    const u = feeDisclosureView(unknownGas, { requiredKinds: ['broadcaster'], nowSeconds: SYNTHETIC_NOW });
    expect(u.status).toBe('blocked');
    expect(u.blockingReasons).toEqual(['A fee is unknown or not listed, so this cannot be authorized.']);
    expect(u.lines.find((l) => l.kind === 'network-gas')).toMatchObject({ amountText: 'Unknown', blocking: true, exactness: 'unknown' });
    expect(u.summary).toMatch(/an unknown amount of tETH on top/);

    const missing = feeDisclosureView({ ...d, components: d.components.filter((c) => c.kind !== 'broadcaster'), netAmount: d.netAmount + 1000n }, { requiredKinds: ['broadcaster'], nowSeconds: SYNTHETIC_NOW });
    expect(missing.blockingReasons[0]).toMatch(/unknown or not listed/);
    const broken = feeDisclosureView({ ...d, netAmount: d.netAmount - 1n }, { requiredKinds: [], nowSeconds: SYNTHETIC_NOW });
    expect(broken.blockingReasons[0]).toMatch(/do not add up exactly/);
    const expired = feeDisclosureView(d, { requiredKinds: [], nowSeconds: d.expiresAt });
    expect(expired).toMatchObject({ status: 'blocked', expiresText: 'This quote has expired.' });
    expect(expired.blockingReasons[0]).toMatch(/expired/);
    const badRequired = feeDisclosureView(d, { requiredKinds: ['nonsense' as never], nowSeconds: SYNTHETIC_NOW });
    expect(badRequired.blockingReasons[0]).toMatch(/failed its checks/);
    const noClock = feeDisclosureView(d, { requiredKinds: [], nowSeconds: Number.NaN });
    expect(noClock.expiresText).toBeNull();
    const malformed = feeDisclosureView({ ...d, grossAmount: 5 } as unknown as FeeDisclosure, { requiredKinds: [], nowSeconds: SYNTHETIC_NOW });
    expect(malformed).toMatchObject({ status: 'blocked', lines: [], totals: [] });
  });

  it('sums bounded and exact fees paid on top per asset and shows payer and equal bounds', () => {
    const asset = { id: SYNTHETIC_TUSD.address, symbol: 'tUSD', decimals: 6 };
    const eth = { id: 'native', symbol: 'tETH', decimals: 18 };
    const d: FeeDisclosure = {
      asset, grossAmount: 100n, netAmount: 100n, expiresAt: SYNTHETIC_NOW + 7200,
      components: [
        { kind: 'network-gas', payer: 'sender', asset: eth, amount: { kind: 'bounded', min: 5n, max: 5n }, deductedFromAmount: false, source: 'estimate' },
        { kind: 'broadcaster', payer: 'recipient', asset: eth, amount: { kind: 'exact', value: 7n }, deductedFromAmount: false, source: 'quote' },
        { kind: 'ghostpay-service', payer: 'sender', asset, amount: { kind: 'exact', value: 0n }, deductedFromAmount: true, source: 'quote' },
      ],
    };
    const v = feeDisclosureView(d, { requiredKinds: [], nowSeconds: SYNTHETIC_NOW });
    expect(v.lines[0]?.amountText).toBe('0.000000000000000005 tETH');
    expect(v.lines[1]?.payerText).toBe('Paid by the recipient');
    expect(v.totals.at(-1)).toEqual({ label: 'Also paid on top', value: '0.000000000000000012 tETH' });
    expect(v.expiresText).toBe('This quote expires in 2 h 00 min.');
  });

  it('formats any gross amount and rate exactly (property)', () => {
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: UINT120_MAX }), fc.integer({ min: 0, max: 10_000 }), (gross, bps) => {
      const fee = feeFromBps(gross, bps, 'floor');
      const asset = { id: SYNTHETIC_TUSD.address, symbol: 'tUSD', decimals: 18 };
      const v = feeDisclosureView({
        asset, grossAmount: gross, netAmount: gross - fee, expiresAt: SYNTHETIC_NOW + 60,
        components: [
          { kind: 'protocol-shield', payer: 'sender', asset, amount: { kind: 'exact', value: fee }, bps, deductedFromAmount: true, source: 'on-chain-read' },
          { kind: 'network-gas', payer: 'sender', asset: { id: 'native', symbol: 'tETH', decimals: 18 }, amount: { kind: 'exact', value: 1n }, deductedFromAmount: false, source: 'estimate' },
          { kind: 'ghostpay-service', payer: 'sender', asset, amount: { kind: 'exact', value: 0n }, deductedFromAmount: true, source: 'quote' },
        ],
      }, { requiredKinds: ['protocol-shield'], nowSeconds: SYNTHETIC_NOW });
      const text = JSON.stringify(v);
      return v.status === 'ready' && v.totals[0]?.value === `${formatAmount(gross, 18)} tUSD` && v.totals[2]?.value === `${formatAmount(gross - fee, 18)} tUSD`
        && !/e[+-]\d|NaN|Infinity/.test(text) && v.lines[0]?.rateText === `${String(Math.floor(bps / 100))}.${String(bps % 100).padStart(2, '0')}%`;
    }), { numRuns: 400, seed: 7 });
  });
});

describe('authorizationSummary', () => {
  it('names the gas payer, what it links, what is public and what each party sees (self-submitted transfer)', async () => {
    const prepared = await preparedFor('private-transfer', 'self-submission');
    const s = authorizationSummary({ prepared, chainId: 31337, recipient: '0zk1synthetic', gasPayerAddress: GAS_PAYER });
    expect(s.headline).toBe('Shielded transfer of 1 tUSD to 0zk1synthetic on Local test chain (31337).');
    expect(s.gasPayer.address).toBe(GAS_PAYER);
    expect(s.gasPayer.text).toBe(`${GAS_PAYER} signs this transaction and pays its network gas.`);
    expect(s.gasPayer.linkWarning).toContain(`publicly links this address to this transaction`);
    expect(s.signs.map((x) => x.kindText)).toEqual(['Proof generated on this device', 'Transaction you sign']);
    expect(s.observers[0]).toEqual({ party: 'public-chain', partyText: 'Anyone reading the blockchain', sees: ['your public 0x address', 'when it happens'] });
    expect(s.observers.find((o) => o.party === 'rpc-provider')?.sees).toContain('your IP address (network location)');
    expect(s.hiddenOnChain).toContain('the amount');
    // R1 (RG-PRIV-01, RG-PRIV-02): the RPC provider in visibleTo needs consent; device storage is always acknowledged.
    expect(s.acknowledgements.map((a) => a.id)).toEqual(['fees', 'gas-payer-link', 'observers', 'external-services', 'device-storage', 'testnet-experimental']);
    expect(s.acknowledgements[1]?.text).toContain(GAS_PAYER);
    expect(s.submissionText).toMatch(/your own public wallet/);
    expect(Object.isFrozen(s.acknowledgements)).toBe(true);
    expectCleanCopy(s);
  });

  it('describes a relayed operation and asks consent for each external service once', async () => {
    const prepared = await preparedFor('withdrawal', 'relayed-submission');
    const s = authorizationSummary({ prepared, chainId: 31337, recipient: '0x7e570000000000000000000000000000000000aa', externalServices: ['broadcaster', 'p2p-network', 'broadcaster'] });
    expect(s.gasPayer).toMatchObject({ address: null });
    expect(s.gasPayer.text).toMatch(/A broadcaster signs this transaction/);
    // R1 (RG-PRIV-02): device storage is always acknowledged.
    expect(s.acknowledgements.map((a) => a.id)).toEqual(['fees', 'broadcaster', 'observers', 'external-services', 'device-storage', 'testnet-experimental']);
    expect(s.acknowledgements.find((a) => a.id === 'external-services')?.text).toBe('I agree that this contacts a broadcaster and the peer-to-peer broadcaster network.');
    expect(s.headline.startsWith('Unshield of 1 tUSD')).toBe(true);
    expectCleanCopy(s);
  });

  it('says a shield links the shielding address, and falls back to a generic payer for a malformed address', async () => {
    const prepared = await preparedFor('deposit', 'self-submission');
    const s = authorizationSummary({ prepared, chainId: 31337, recipient: '0zk1self', gasPayerAddress: 'not-an-address' });
    expect(s.gasPayer.address).toBeNull();
    expect(s.gasPayer.linkWarning).toBe('Anyone reading the chain sees that your public wallet address sent this transaction. That publicly links this address to this shield.');
    expect(s.hiddenOnChain).toEqual([]);
  });

  it('refuses provider text that makes a forbidden claim', async () => {
    const prepared = await preparedFor('private-transfer', 'self-submission');
    const bad: PreparedOperation = { ...prepared, steps: [{ kind: 'proof', description: 'Makes you fully private' }] };
    expect(() => authorizationSummary({ prepared: bad, chainId: 31337, recipient: '0zk1x' })).toThrow(SettlementError);
  });
});

describe('text helpers', () => {
  it('formats lists, durations and addresses', () => {
    expect(listText([])).toBe('');
    expect(listText(['a'])).toBe('a');
    expect(listText(['a', 'b', 'c'])).toBe('a, b and c');
    expect(durationText(-5)).toBe('0 s');
    expect(durationText(59.9)).toBe('59 s');
    expect(durationText(61)).toBe('1 min 01 s');
    expect(durationText(3600 * 25 + 60)).toBe('25 h 01 min');
    expect(shortAddress(GAS_PAYER)).toBe('0x7e57…0abc');
    expect(shortAddress('0zk1abcdefghijklmnop')).toBe('0zk1abcdefgh');
  });
});
