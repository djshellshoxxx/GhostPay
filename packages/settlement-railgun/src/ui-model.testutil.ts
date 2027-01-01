// Shared fixtures for the ui-model tests (synthetic only; excluded from build and coverage).
import {
  DEFAULT_ACTIVATION,
  SYNTHETIC_FIXTURES,
  SYNTHETIC_NOW,
  SYNTHETIC_TUSD,
  UINT120_MAX,
  assertPreparedOperation,
  createIntent,
  createMockProvider,
  createNetworkPolicy,
  intentDigest,
  type Operation,
  type PreparedOperation,
  type ProviderDescriptor,
  type SubmissionMode,
} from '@ghostpay/settlement-provider';

/** Words the UI must never show (docs/user/privacy-limits.md; ghostpay-security-invariants section 1). */
export const BANNED_COPY = /anonym|untraceab|unlinkab|\bmix(er|ing)?\b|\bprivate(ly)?\b|\baudited\b|\bdeployed\b|mainnet-ready|guarantee|verified seller/i;

/** Every string reachable from a value (objects, arrays), for wording scans. */
export function allStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) for (const x of v) allStrings(x, out);
  else if (typeof v === 'object' && v !== null) for (const x of Object.values(v)) allStrings(x, out);
  return out;
}

export const RAILGUN_DESCRIPTOR: ProviderDescriptor = Object.freeze({
  id: 'railgun-v2', family: 'railgun', version: '0.1.0', interfaceVersion: 1, maturity: 'research', enabledByDefault: false,
  chainIds: Object.freeze([31337, 11155111]), maxAmount: UINT120_MAX, eligibilityNotRequiredOn: Object.freeze([31337]),
  runtime: Object.freeze(['bigint', 'crypto-random', 'crypto-subtle', 'webassembly', 'web-worker', 'indexeddb'] as const),
  requiredFeeKinds: Object.freeze({ deposit: ['protocol-shield'], 'private-transfer': [], withdrawal: ['protocol-unshield'], 'exit-to-origin': [] } as const),
  provenance: Object.freeze(['synthetic test descriptor']),
});

export const SEPOLIA_CANDIDATE = Object.freeze({ chainId: 11155111, address: '0x1c7d4b196cb0c7b01d743fbc6116a902379c7238', decimals: 6, symbol: 'USDC', status: 'testnet-candidate' as const });

export const POLICY = createNetworkPolicy({ chainIds: [31337, 11155111, 84532], assets: [SYNTHETIC_TUSD, SEPOLIA_CANDIDATE] });

/** R1 (W6S-10): an enabled decision as `evaluateBoundActivation` returns it with a verifier (`authenticated: true`). */
export const ENABLED = Object.freeze({ enabled: true, reason: 'owner approval in force', approvalId: 'synthetic-approval-1', authenticated: true });
export const DORMANT = DEFAULT_ACTIVATION;

/** UI-V2-07: the payment that a review is about (synthetic). */
export const PAYMENT = Object.freeze({
  intentDigest: `sha256:${'a1'.repeat(32)}`, chainId: 31337,
  amount: Object.freeze({ value: 1_500_000n, asset: Object.freeze({ id: SYNTHETIC_TUSD.address, symbol: SYNTHETIC_TUSD.symbol, decimals: SYNTHETIC_TUSD.decimals }) }),
});

let counter = 0;
const deterministic = (b: Uint8Array): Uint8Array => {
  counter += 1;
  b.fill(0);
  b[0] = counter & 0xff;
  b[15] = 0x42;
  return b;
};

/** A real, bound prepared operation from the settlement-provider synthetic mock. */
export async function preparedFor(operation: Operation, submission: SubmissionMode, amount = 1_000_000n): Promise<PreparedOperation> {
  const provider = createMockProvider();
  const intent = createIntent({
    providerId: provider.descriptor.id, operation, submission, chainId: 31337, asset: SYNTHETIC_TUSD.address, amount,
    recipient: SYNTHETIC_FIXTURES.recipient, createdAt: SYNTHETIC_NOW, expiresAt: SYNTHETIC_NOW + 600,
  }, deterministic);
  const method = { deposit: provider.prepareDeposit, 'private-transfer': provider.preparePrivateTransfer, withdrawal: provider.prepareWithdrawal, 'exit-to-origin': provider.prepareExitToOrigin }[operation];
  if (method === undefined) throw new Error('operation not offered by the mock');
  const raw = await method(intent);
  return assertPreparedOperation(raw, intent, await intentDigest(intent), provider.descriptor, SYNTHETIC_NOW);
}

export { SYNTHETIC_NOW, SYNTHETIC_TUSD };
