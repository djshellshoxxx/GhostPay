/** Deterministic synthetic keys, clock, port spy and fixtures for the P06 provider tests. Test-only. */
import { readFileSync } from 'node:fs';
import { createInvoice, signerPublicKeyHex, type Invoice } from '@ghostpay/invoice-schema';
import { createBoxedKeyMaterial, type BoxedKeyMaterial } from './boxedPort.js';
import { createKeyRoleProvider, type KeyRoleProvider } from './provider.js';
import type { KeyMaterialPort, LentSecrets } from './port.js';
import type { KeyGrantV1 } from './grant.js';
import type { OperationContext } from './result.js';
import type { SecretRole } from './roles.js';

export const fill = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);
export const SPEND = fill(0x11);
export const VIEW = fill(0x22);
export const SIGN = fill(0x33);
export const SCOPE = 'seller-main';
export const T0 = 1_800_000_000_000;

interface Vector {
  spendingPublicKey: string;
  viewingPublicKey: string;
  stealthAddress: string;
  ephemeralPublicKey: string;
  metadata: { erc20: string };
}
const vectors = JSON.parse(readFileSync(new URL('../../../test-vectors/scheme1.json', import.meta.url), 'utf8')) as {
  vectors: Array<Vector & { id: string }>;
};
export const V1 = vectors.vectors.find((v) => v.id === 'scheme1-001') as Vector;

export const announcement = (): { stealthAddress: string; ephemeralPublicKey: string; metadata: string } => ({
  stealthAddress: V1.stealthAddress,
  ephemeralPublicKey: V1.ephemeralPublicKey,
  metadata: V1.metadata.erc20,
});

export function boxed(scope = SCOPE): BoxedKeyMaterial {
  const r = createBoxedKeyMaterial({ spendingSecret: SPEND, viewingSecret: VIEW, signingSecret: SIGN, profileScope: scope });
  if (!r.ok) throw new Error(`fixture: ${r.code}`);
  return r.value;
}

export interface SpyPort extends KeyMaterialPort {
  readonly calls: SecretRole[][];
  readonly lentSets: LentSecrets[];
  onRun?: () => void;
  failLend: boolean;
  hidePublic: boolean;
  publicOverride?: (role: SecretRole) => Uint8Array | undefined;
}

/** Wraps a port, recording every lend and keeping references to lent temporaries so tests can prove they are wiped. */
export function spy(inner: KeyMaterialPort): SpyPort {
  const port: SpyPort = {
    profileScope: inner.profileScope,
    calls: [],
    lentSets: [],
    failLend: false,
    hidePublic: false,
    epoch: () => inner.epoch(),
    publicKey: (role) => {
      if (port.hidePublic) return undefined;
      return port.publicOverride ? port.publicOverride(role) : inner.publicKey(role);
    },
    lend: <T>(roles: readonly SecretRole[], fn: (s: LentSecrets) => T): T => {
      port.calls.push([...roles]);
      if (port.failLend) throw new Error('lend refused');
      return inner.lend(roles, (secrets) => {
        port.lentSets.push(secrets);
        port.onRun?.();
        return fn(secrets);
      });
    },
  };
  return port;
}

export interface Rig {
  clock: { t: number };
  keys: BoxedKeyMaterial;
  port: SpyPort;
  provider: KeyRoleProvider;
  ctx(overrides?: Partial<OperationContext>): OperationContext;
}

export function rig(): Rig {
  const clock = { t: T0 };
  const keys = boxed();
  const port = spy(keys);
  const provider = createKeyRoleProvider({ port, now: () => clock.t });
  return {
    clock,
    keys,
    port,
    provider,
    ctx: (o = {}) => ({
      operationId: 'op-1',
      sessionEpoch: keys.epoch(),
      signal: new AbortController().signal,
      deadlineMs: clock.t + 10_000,
      ...o,
    }),
  };
}

export const grant = (
  role: 'view' | 'spend' | 'invoice-sign',
  purposes: string[],
  expiresAt = T0 + 3_600_000,
  profileScope = SCOPE,
): KeyGrantV1 =>
  ({ version: 1, role, allowedPurposes: purposes, expiresAt: String(expiresAt), profileScope }) as KeyGrantV1;

// Typed grants yield role-typed handles; `grant()` above stays role-erased for runtime-only negative cases.
export const viewGrant = (): KeyGrantV1<'view'> => grant('view', ['scan.check-announcement']) as KeyGrantV1<'view'>;
export const spendGrant = (): KeyGrantV1<'spend'> => grant('spend', ['sweep.verify-control']) as KeyGrantV1<'spend'>;
export const signGrant = (): KeyGrantV1<'invoice-sign'> =>
  grant('invoice-sign', ['invoice.sign', 'receipt.sign']) as KeyGrantV1<'invoice-sign'>;

export const SIGNER_HEX = signerPublicKeyHex(SIGN);

export function invoice(signer = SIGNER_HEX): Invoice {
  const now = 1_800_000_000;
  return createInvoice({
    chainId: 8453,
    metaAddress: `st:eth:0x${V1.spendingPublicKey.slice(2)}${V1.viewingPublicKey.slice(2)}`,
    fiat: { currency: 'USD', minorUnits: '12345' },
    token: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    amountPolicy: { mode: 'fiat_quote' },
    quote: { source: 'chainlink:usdc-usd', timestamp: now, expiresAt: now + 600, maxSlippageBps: 50 },
    expiresAt: now + 3600,
    lineItems: [{ description: 'Consulting', quantity: '2', unitMinorUnits: '5000' }],
    tax: { rateBps: 500, minorUnits: '345' },
    feePolicy: 'seller_pays',
    signer,
  });
}

export const receiptFields = (): Record<string, unknown> => ({
  invoiceDigest: `0x${'a'.repeat(64)}`,
  chainId: 84532,
  txHash: `0x${'b'.repeat(64)}`,
  stealthAddress: `0x${'c'.repeat(40)}`,
  asset: 'native',
  amountMinorUnits: '1000',
  issuedAt: 1_800_000_000,
});

export const allZero = (b: Uint8Array): boolean => b.every((x) => x === 0);
