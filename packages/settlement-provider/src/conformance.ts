import { evaluateActivation } from './activation.js';
import { ELIGIBILITY_STATUSES, eligibilityRequirement } from './eligibility.js';
import { SettlementError } from './errors.js';
import { OPERATIONS, SUBMISSION_MODES, createIntent, intentDigest, type Operation, type SettlementIntent, type SubmissionMode } from './lifecycle.js';
import { SYNTHETIC_FIXTURES, type ConformanceFixtures } from './mock.js';
import { isMainnet } from './network.js';
import {
  CAPABILITIES, CAPABILITY_METHOD, EXTERNAL_PARTIES, assertNoForbiddenClaims, assertPreparedOperation,
  validateCapabilityMatrix, validateDescriptor, validateGuarantees, type CapabilityMatrix, type ExternalParty,
  type PreparedOperation, type ProviderDescriptor, type SettlementProvider,
} from './provider.js';
import { validateRequirements } from './recovery.js';

export type CheckStatus = 'pass' | 'fail' | 'skip';
/** `detail` holds only check text or a SettlementError code, never provider messages (they may carry data). */
export interface ConformanceCheck {
  readonly id: string;
  readonly status: CheckStatus;
  readonly detail: string;
}
export interface ConformanceReport {
  readonly providerId: string;
  readonly passed: boolean;
  readonly checks: readonly ConformanceCheck[];
}

export const CONFORMANCE_CHECK_IDS: readonly string[] = Object.freeze([
  'descriptor.valid', 'descriptor.disabled-by-default', 'descriptor.no-mainnet', 'descriptor.runtime',
  'capabilities.matrix', 'capabilities.methods-match', 'capabilities.unsupported-explicit', 'capabilities.blocked-refuse',
  'guarantees.valid', 'prepare.binding', 'prepare.refuses-mainnet', 'prepare.refuses-unsupported-chain', 'prepare.amount-bounds',
  'prepare.wrong-provider', 'prepare.wrong-asset', 'eligibility.shape', 'balance.shape', 'availability.shape', 'recovery.requirements',
]);

class Violation extends Error {}
const must = (ok: boolean, detail: string): void => {
  if (!ok) throw new Violation(detail);
};
type Prepare = (i: SettlementIntent) => Promise<PreparedOperation>;

async function refused(f: () => unknown, codes: readonly string[]): Promise<void> {
  try {
    await f();
  } catch (e) {
    must(e instanceof SettlementError && codes.includes(e.code), `refused with an unexpected error (expected ${codes.join('|')})`);
    return;
  }
  throw new Violation(`accepted; expected refusal with ${codes.join('|')}`);
}

/**
 * Framework-agnostic conformance suite: any provider (RAILGUN, Privacy Pools v1/v2, mock) can run it with its own
 * fixtures. It calls provider methods directly and never signs, submits or touches a network itself.
 */
export async function runProviderConformance(provider: SettlementProvider, fx: ConformanceFixtures = SYNTHETIC_FIXTURES): Promise<ConformanceReport> {
  const checks: ConformanceCheck[] = [];
  const skipRest = (reason: string): void => {
    for (const id of CONFORMANCE_CHECK_IDS.slice(checks.length)) checks.push({ id, status: 'skip', detail: reason });
  };
  const run = async (id: string, f: () => unknown): Promise<boolean> => {
    try {
      const out = await f();
      checks.push({ id, status: typeof out === 'string' && out.startsWith('skip:') ? 'skip' : 'pass', detail: typeof out === 'string' ? out : 'ok' });
      return true;
    } catch (e) {
      const detail = e instanceof Violation ? e.message : e instanceof SettlementError ? e.code : 'non-SettlementError thrown';
      checks.push({ id, status: 'fail', detail });
      return false;
    }
  };
  const done = (): ConformanceReport => Object.freeze({
    providerId: String((provider.descriptor as { id?: unknown } | undefined)?.id), passed: checks.every((c) => c.status !== 'fail'), checks: Object.freeze(checks),
  });

  let d: ProviderDescriptor | undefined;
  if (!(await run('descriptor.valid', () => { d = validateDescriptor(provider.descriptor); }))) {
    skipRest('descriptor invalid');
    return done();
  }
  const desc = d as ProviderDescriptor;
  await run('descriptor.disabled-by-default', () => must(!evaluateActivation(desc, fx.chainId, undefined, fx.nowSeconds).enabled, 'enabled without approval'));
  await run('descriptor.no-mainnet', () => must(!desc.chainIds.some(isMainnet), 'mainnet listed'));
  await run('descriptor.runtime', () => must(['bigint', 'crypto-random', 'crypto-subtle'].every((f) => desc.runtime.includes(f as 'bigint')), 'must declare bigint, crypto-random, crypto-subtle'));

  let m: CapabilityMatrix | undefined;
  if (!(await run('capabilities.matrix', () => { m = validateCapabilityMatrix(provider.capabilities(fx.chainId)); }))) {
    skipRest('capability matrix invalid');
    return done();
  }
  const matrix = m as CapabilityMatrix;
  const usable = (c: (typeof CAPABILITIES)[number]): boolean => matrix[c].status === 'supported' || matrix[c].status === 'requires-external-service';
  const method = (op: Operation): Prepare | undefined => provider[CAPABILITY_METHOD[op] as 'prepareDeposit'];
  const modesFor = (op: Operation): readonly SubmissionMode[] => (usable(op) ? matrix[op].submissionModes.filter(usable) : []);
  const ops = OPERATIONS.filter((op) => modesFor(op).length > 0);
  const recipientFor = (op: Operation): string => (fx.recipients !== undefined && Object.hasOwn(fx.recipients, op) ? (fx.recipients[op] as string) : fx.recipient);
  const intent = (op: Operation, submission = modesFor(op)[0] ?? 'self-submission'): SettlementIntent => createIntent({
    providerId: desc.id, operation: op, submission, chainId: fx.chainId, asset: fx.asset.address, amount: fx.amount, recipient: recipientFor(op),
    createdAt: fx.nowSeconds, expiresAt: fx.nowSeconds + 600,
  }, fx.random);
  const query = { chainId: fx.chainId, asset: fx.asset.address, amount: fx.amount };

  await run('capabilities.methods-match', () => {
    for (const c of CAPABILITIES) {
      const name = CAPABILITY_METHOD[c];
      if (name !== null) must((typeof provider[name] === 'function') === (matrix[c].status !== 'unsupported'), `${c}: method presence does not match status`);
    }
  });
  await run('capabilities.unsupported-explicit', async () => {
    for (const op of OPERATIONS) {
      for (const mode of SUBMISSION_MODES) {
        if (!modesFor(op).includes(mode)) await refused(() => provider.guarantees(op, mode, fx.chainId), ['CAPABILITY_UNSUPPORTED', 'CAPABILITY_BLOCKED']);
      }
    }
  });
  await run('capabilities.blocked-refuse', async () => {
    const blocked = CAPABILITIES.filter((c) => matrix[c].status === 'blocked' && CAPABILITY_METHOD[c] !== null);
    for (const c of blocked) {
      const call = c === 'eligibility-check' ? () => provider.checkEligibility?.(query) : c === 'balance-read' ? () => provider.readBalance?.(query) : () => method(c as Operation)?.(intent(c as Operation));
      await refused(call, ['CAPABILITY_BLOCKED']);
    }
    return blocked.length === 0 ? 'none blocked' : 'ok';
  });
  await run('guarantees.valid', () => {
    for (const op of ops) for (const mode of modesFor(op)) must(validateGuarantees(provider.guarantees(op, mode, fx.chainId)).operation === op, `${op}/${mode}: wrong operation`);
  });
  await run('prepare.binding', async () => {
    for (const op of ops) {
      for (const mode of modesFor(op)) {
        const i = intent(op, mode);
        assertPreparedOperation(await (method(op) as Prepare)(i), i, await intentDigest(i), desc, fx.nowSeconds);
      }
    }
  });
  const probe = ops[0];
  const reject = async (id: string, cases: readonly [Partial<Record<keyof SettlementIntent, unknown>>, readonly string[]][]): Promise<void> => {
    await run(id, async () => {
      if (probe === undefined) return 'skip: no usable operation';
      for (const [over, codes] of cases) await refused(() => (method(probe) as Prepare)({ ...intent(probe), ...over } as SettlementIntent), codes);
      return 'ok';
    });
  };
  await reject('prepare.refuses-mainnet', [[{ chainId: 1 }, ['MAINNET_REFUSED']], [{ chainId: 8453 }, ['MAINNET_REFUSED']]]);
  await reject('prepare.refuses-unsupported-chain', [[{ chainId: fx.unsupportedChainId }, ['PROVIDER_CHAIN_UNSUPPORTED', 'CHAIN_NOT_ALLOWED']]]);
  await reject('prepare.amount-bounds', [[{ amount: 0n }, ['AMOUNT_OUT_OF_BOUNDS', 'AMOUNT_INVALID']], [{ amount: desc.maxAmount + 1n }, ['AMOUNT_OUT_OF_BOUNDS']]]);
  await reject('prepare.wrong-provider', [[{ providerId: 'someone-else' }, ['INVALID_INPUT']]]);
  await reject('prepare.wrong-asset', [[{ asset: '0x' + 'e'.repeat(40) }, ['ASSET_UNKNOWN', 'ASSET_CHAIN_MISMATCH', 'ASSET_NOT_APPROVED']]]);

  await run('eligibility.shape', async () => {
    if (!usable('eligibility-check')) return 'skip: eligibility-check not usable';
    const r = await (provider.checkEligibility as NonNullable<SettlementProvider['checkEligibility']>)(query);
    must(ELIGIBILITY_STATUSES.includes(r.status) && typeof r.reason === 'string' && typeof r.source === 'string' && Number.isSafeInteger(r.checkedAt), 'malformed result');
    must(r.status !== 'not-required' || eligibilityRequirement(desc, fx.chainId) === 'not-required', 'not-required contradicts the descriptor');
    return `status ${r.status}`;
  });
  await run('balance.shape', async () => {
    if (!usable('balance-read')) return 'skip: balance-read not usable';
    const b = await (provider.readBalance as NonNullable<SettlementProvider['readBalance']>)(query);
    must(b.chainId === fx.chainId && b.asset === fx.asset.address && [b.spendable, b.pending, b.blocked].every((v) => typeof v === 'bigint' && v >= 0n), 'malformed balance');
  });
  await run('availability.shape', async () => {
    const a = await provider.availability(fx.chainId);
    must(['available', 'degraded', 'unavailable'].includes(a.status) && Number.isSafeInteger(a.checkedAt) && Array.isArray(a.dependsOn) &&
      a.dependsOn.every((p) => EXTERNAL_PARTIES.includes(p as ExternalParty)), 'malformed availability');
    assertNoForbiddenClaims(a.reason);
  });
  await run('recovery.requirements', () => {
    const reqs = validateRequirements(provider.recoveryRequirements());
    must(reqs.some((r) => r.kind === 'secret-material' && r.mandatory), 'no mandatory secret-material requirement');
  });
  return done();
}
