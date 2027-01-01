import { describe, expect, it } from 'vitest';
import { SettlementError } from './errors.js';
import { createIntent, intentDigest } from './lifecycle.js';
import { SYNTHETIC_FIXTURES, createMockProvider } from './mock.js';
import {
  CAPABILITIES, CAPABILITY_METHOD, assertNoForbiddenClaims, assertPreparedOperation, requireCapability, requireOperation, validateCapabilityMatrix,
  validateDescriptor, validateGuarantees, type SettlementProvider,
} from './provider.js';

const F = SYNTHETIC_FIXTURES;
const code = async (f: () => unknown): Promise<string> => {
  try {
    await f();
  } catch (e) {
    if (e instanceof SettlementError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};
const intent = (over: Record<string, unknown> = {}) => createIntent({
  providerId: 'mock-synthetic', operation: 'deposit', submission: 'self-submission', chainId: F.chainId, asset: F.asset.address,
  amount: F.amount, recipient: F.recipient, createdAt: F.nowSeconds, expiresAt: F.nowSeconds + 600, ...over,
});

describe('descriptor', () => {
  const d = createMockProvider().descriptor;
  it('validates and freezes', () => {
    expect(validateDescriptor(d)).toEqual(d);
    expect(Object.isFrozen(validateDescriptor(d).requiredFeeKinds)).toBe(true);
  });
  it('refuses malformed descriptors and mainnet chains', async () => {
    const bad: [Record<string, unknown>, string][] = [
      [{ id: 'Bad' }, 'INVALID_INPUT'], [{ family: 'tornado' }, 'INVALID_INPUT'], [{ maturity: 'production' }, 'INVALID_INPUT'],
      [{ version: '1' }, 'INVALID_INPUT'], [{ interfaceVersion: 2 }, 'INVALID_INPUT'], [{ maxAmount: 0n }, 'INVALID_INPUT'],
      [{ maxAmount: 2n ** 256n }, 'INVALID_INPUT'], [{ chainIds: [] }, 'INVALID_INPUT'], [{ chainIds: [31337, 31337] }, 'INVALID_INPUT'],
      [{ chainIds: [1] }, 'MAINNET_REFUSED'], [{ chainIds: [5] }, 'CHAIN_NOT_ALLOWED'], [{ eligibilityNotRequiredOn: [11155111] }, 'INVALID_INPUT'],
      [{ requiredFeeKinds: { deposit: [] } }, 'INVALID_INPUT'], [{ requiredFeeKinds: { ...d.requiredFeeKinds, deposit: ['tip'] } }, 'INVALID_INPUT'],
      [{ runtime: ['bigint', 'bigint'] }, 'INVALID_INPUT'], [{ provenance: [''] }, 'INVALID_INPUT'], [{ enabledByDefault: undefined }, 'ACTIVATION_REFUSED'],
    ];
    for (const [over, c] of bad) expect(await code(() => validateDescriptor({ ...d, ...over }))).toBe(c);
    expect(await code(() => validateDescriptor(7))).toBe('INVALID_INPUT');
  });
});

describe('capabilities', () => {
  it('every capability maps to a method or explicitly to none (submission modes)', () => {
    expect(Object.keys(CAPABILITY_METHOD).sort()).toEqual([...CAPABILITIES].sort());
  });

  it('requireCapability gates status, consent, chain and method presence', async () => {
    const p = createMockProvider();
    expect(requireCapability(p, 31337, 'deposit').status).toBe('supported');
    expect(await code(() => requireCapability(p, 31337, 'exit-to-origin'))).toBe('CAPABILITY_UNSUPPORTED');
    expect(await code(() => requireCapability(p, 31337, 'relayed-submission'))).toBe('CONSENT_REQUIRED');
    expect(await code(() => requireCapability(p, 31337, 'relayed-submission', ['broadcaster']))).toBe('CONSENT_REQUIRED');
    expect(requireCapability(p, 31337, 'relayed-submission', ['broadcaster', 'p2p-network']).status).toBe('requires-external-service');
    expect(await code(() => requireCapability(p, 1, 'deposit'))).toBe('MAINNET_REFUSED');
    expect(await code(() => requireCapability(p, 11155111, 'deposit'))).toBe('PROVIDER_CHAIN_UNSUPPORTED');
    expect(await code(() => requireCapability(p, 31337, 'teleport' as never))).toBe('INVALID_INPUT');
    const blocked = createMockProvider({ capabilities: { withdrawal: 'blocked' } });
    expect(await code(() => requireCapability(blocked, 31337, 'withdrawal'))).toBe('CAPABILITY_BLOCKED');
    const liar: SettlementProvider = { ...p, prepareDeposit: undefined } as unknown as SettlementProvider;
    expect(await code(() => requireCapability(liar, 31337, 'deposit'))).toBe('CAPABILITY_UNSUPPORTED');
    const enabled = { ...p, descriptor: { ...p.descriptor, enabledByDefault: true } } as unknown as SettlementProvider;
    expect(await code(() => requireCapability(enabled, 31337, 'deposit'))).toBe('ACTIVATION_REFUSED');
    expect(await code(() => requireCapability(p, 31337, 'relayed-submission', 'broadcaster' as never))).toBe('INVALID_INPUT');
  });

  it('matrix validation refuses gaps, extras, malformed reports and forbidden claims', async () => {
    const m = createMockProvider().capabilities(31337);
    expect(validateCapabilityMatrix(m)).toEqual(m);
    const missing = Object.fromEntries(Object.entries(m).filter(([k]) => k !== 'deposit'));
    expect(await code(() => validateCapabilityMatrix(missing))).toBe('INVALID_INPUT');
    expect(await code(() => validateCapabilityMatrix({ ...missing, teleport: m.deposit }))).toBe('INVALID_INPUT');
    expect(await code(() => validateCapabilityMatrix({ ...m, deposit: { ...m.deposit, capability: 'withdrawal' } }))).toBe('INVALID_INPUT');
    expect(await code(() => validateCapabilityMatrix({ ...m, deposit: { ...m.deposit, reason: 'makes you anonymous' } }))).toBe('INVALID_INPUT');
    expect(await code(() => validateCapabilityMatrix({ ...m, deposit: { ...m.deposit, disclosures: 'x' } }))).toBe('INVALID_INPUT');
    expect(await code(() => validateCapabilityMatrix({ ...m, deposit: { ...m.deposit, status: 'requires-external-service', externalServices: [] } }))).toBe('INVALID_INPUT');
    expect(await code(() => validateCapabilityMatrix({ ...m, deposit: { ...m.deposit, externalServices: ['ghostpay-server'] } }))).toBe('INVALID_INPUT');
    expect(await code(() => validateCapabilityMatrix(null))).toBe('INVALID_INPUT');
    expect(await code(() => validateCapabilityMatrix({ ...m, deposit: { ...m.deposit, submissionModes: [] } }))).toBe('INVALID_INPUT');
    expect(await code(() => validateCapabilityMatrix({ ...m, deposit: { ...m.deposit, submissionModes: ['pigeon'] } }))).toBe('INVALID_INPUT');
    expect(await code(() => validateCapabilityMatrix({ ...m, 'balance-read': { ...m['balance-read'], submissionModes: ['self-submission'] } }))).toBe('INVALID_INPUT');
  });

  it('submission modes are per operation: a deposit cannot be relayed, a withdrawal can', async () => {
    const p = createMockProvider();
    const ack = ['broadcaster', 'p2p-network'] as const;
    expect(p.capabilities(31337).deposit.submissionModes).toEqual(['self-submission']);
    expect(requireOperation(p, 31337, 'withdrawal', 'relayed-submission', ack).capability).toBe('withdrawal');
    expect(await code(() => requireOperation(p, 31337, 'deposit', 'relayed-submission', ack))).toBe('CAPABILITY_UNSUPPORTED');
    expect(await code(() => requireOperation(p, 31337, 'withdrawal', 'relayed-submission'))).toBe('CONSENT_REQUIRED');
    expect(await code(() => requireOperation(p, 31337, 'balance-read' as never, 'self-submission'))).toBe('INVALID_INPUT');
    expect(await code(() => p.prepareDeposit!(intent({ submission: 'relayed-submission' })))).toBe('CAPABILITY_UNSUPPORTED');
    expect(await code(() => p.guarantees('deposit', 'relayed-submission'))).toBe('CAPABILITY_UNSUPPORTED');
    expect(await code(() => p.guarantees('teleport' as never, 'self-submission'))).toBe('INVALID_INPUT');
    expect(await code(() => p.guarantees('balance-read' as never, 'self-submission'))).toBe('CAPABILITY_UNSUPPORTED');
  });
});

describe('guarantees and wording', () => {
  it('refuses anonymity-style claims, including negated ones', async () => {
    for (const t of ['Anonymous payments', 'untraceable', 'Unlinkable transfers', 'fully private', 'does not make you anonymous']) {
      expect(await code(() => assertNoForbiddenClaims(t))).toBe('INVALID_INPUT');
    }
    expect(assertNoForbiddenClaims('Hides the amount from chain observers.')).toBe('Hides the amount from chain observers.');
    expect(await code(() => assertNoForbiddenClaims(''))).toBe('INVALID_INPUT');
    expect(await code(() => assertNoForbiddenClaims('x'.repeat(501)))).toBe('INVALID_INPUT');
  });

  it('an item cannot be both hidden and publicly observable', async () => {
    const g = createMockProvider().guarantees('private-transfer', 'self-submission');
    expect(validateGuarantees(g)).toEqual(g);
    expect(await code(() => validateGuarantees({ ...g, publiclyObservable: [...g.publiclyObservable, 'amount'] }))).toBe('INVALID_INPUT');
    expect(await code(() => validateGuarantees({ ...g, visibleTo: [{ party: 'ghostpay', items: [] }] }))).toBe('INVALID_INPUT');
    expect(await code(() => validateGuarantees({ ...g, assumptions: [] }))).toBe('INVALID_INPUT');
    expect(await code(() => validateGuarantees({ ...g, operation: 'swap' }))).toBe('INVALID_INPUT');
    expect(await code(() => validateGuarantees({ ...g, visibleTo: [null] }))).toBe('INVALID_INPUT');
  });
});

describe('assertPreparedOperation (binding to the reviewed intent)', () => {
  it('accepts the mock output and refuses any rebinding', async () => {
    const p = createMockProvider();
    const i = intent();
    const digest = await intentDigest(i);
    const prepared = await p.prepareDeposit!(i);
    const ok = assertPreparedOperation(prepared, i, digest, p.descriptor, F.nowSeconds);
    expect(ok.intentDigest).toBe(digest);
    const other = 'sha256:' + '0'.repeat(64);
    expect(await code(() => assertPreparedOperation(prepared, i, other, p.descriptor, F.nowSeconds))).toBe('INVALID_INPUT');
    expect(await code(() => assertPreparedOperation({ ...prepared, operation: 'withdrawal' }, i, digest, p.descriptor, F.nowSeconds))).toBe('INVALID_INPUT');
    expect(await code(() => assertPreparedOperation({ ...prepared, fees: { ...prepared.fees, grossAmount: prepared.fees.grossAmount + 1n, netAmount: prepared.fees.netAmount + 1n } }, i, digest, p.descriptor, F.nowSeconds))).toBe('FEE_CONSERVATION');
    expect(await code(() => assertPreparedOperation(prepared, i, digest, p.descriptor, prepared.fees.expiresAt))).toBe('QUOTE_EXPIRED');
    expect(await code(() => assertPreparedOperation({ ...prepared, guarantees: p.guarantees('withdrawal', 'self-submission') }, i, digest, p.descriptor, F.nowSeconds))).toBe('INVALID_INPUT');
    expect(await code(() => assertPreparedOperation({ ...prepared, steps: [] }, i, digest, p.descriptor, F.nowSeconds))).toBe('INVALID_INPUT');
    expect(await code(() => assertPreparedOperation({ ...prepared, steps: [{ kind: 'teleport', description: 'x' }] }, i, digest, p.descriptor, F.nowSeconds))).toBe('INVALID_INPUT');
    expect(await code(() => assertPreparedOperation({ ...prepared, steps: [{ kind: 'proof', description: 'untraceable proof' }] }, i, digest, p.descriptor, F.nowSeconds))).toBe('INVALID_INPUT');
    expect(await code(() => assertPreparedOperation({ ...prepared, providerData: { k: 1 } }, i, digest, p.descriptor, F.nowSeconds))).toBe('INVALID_INPUT');
    expect(await code(() => assertPreparedOperation(prepared, i, digest, p.descriptor, i.expiresAt))).toBe('QUOTE_EXPIRED');
    expect(await code(() => assertPreparedOperation(prepared, { ...i, amount: 0n }, digest, p.descriptor, F.nowSeconds))).toBe('AMOUNT_OUT_OF_BOUNDS');
    const noShield = { ...prepared, fees: { ...prepared.fees, netAmount: prepared.fees.grossAmount, components: prepared.fees.components.filter((c) => c.kind !== 'protocol-shield') } };
    expect(await code(() => assertPreparedOperation(noShield, i, digest, p.descriptor, F.nowSeconds))).toBe('FEE_DISCLOSURE_INCOMPLETE');
  });
});

describe('relayed submission', () => {
  it('requires an explicit broadcaster fee component', async () => {
    const p = createMockProvider();
    const i = intent({ operation: 'withdrawal', submission: 'relayed-submission' });
    const digest = await intentDigest(i);
    const prepared = await p.prepareWithdrawal!(i);
    expect(assertPreparedOperation(prepared, i, digest, p.descriptor, F.nowSeconds).fees.components.map((c) => c.kind)).toContain('broadcaster');
    const broadcaster = prepared.fees.components.find((c) => c.kind === 'broadcaster')!;
    const amount = broadcaster.amount.kind === 'exact' ? broadcaster.amount.value : 0n;
    const without = { ...prepared, fees: { ...prepared.fees, netAmount: prepared.fees.netAmount + amount, components: prepared.fees.components.filter((c) => c.kind !== 'broadcaster') } };
    expect(await code(() => assertPreparedOperation(without, i, digest, p.descriptor, F.nowSeconds))).toBe('FEE_DISCLOSURE_INCOMPLETE');
  });
});
