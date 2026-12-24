import {
  eip712DomainSeparator,
  erc20MetadataAbi,
  erc2612PermitAbi,
  signDigest,
  signPermit,
  signSweep,
  type Address,
} from '@ghostpay/chain-adapters';
import { deriveStealthPayment, deriveStealthSecret, type PublicAnnouncement } from '@ghostpay/core-crypto';
import { SecretBox } from '@ghostpay/secret-box';
import { encodeFunctionResult, keccak256 } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { mockRpc } from '../test/mockRpc';
import { clearSession, generateSession, suspendSession } from './session';
import { DIRECT_SWEEP_REVIEW_TTL_SECONDS, directSweep, reconcileSweepLock, relayedSweep, reviewDirectSweep, type SweepTarget } from './sweep';

vi.mock('@ghostpay/chain-adapters', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ghostpay/chain-adapters')>();
  return {
    ...actual,
    signDigest: vi.fn(actual.signDigest),
    signPermit: vi.fn(actual.signPermit),
    signSweep: vi.fn(actual.signSweep),
  };
});

vi.mock('@ghostpay/core-crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ghostpay/core-crypto')>();
  return {
    ...actual,
    deriveStealthSecret: vi.fn(actual.deriveStealthSecret),
  };
});

const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const DEST = '0x6666666666666666666666666666666666666666' as Address;
const NOW = 1_800_000_000;
const BALANCE = 10n ** 17n;
const HASH = `0x${'12'.repeat(32)}`;

let target: SweepTarget & { token: Address };

beforeEach(() => {
  vi.clearAllMocks();
  const payment = deriveStealthPayment(generateSession().metaAddress);
  const hex = (bytes: Uint8Array): `0x${string}` => `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  const announcement: PublicAnnouncement = {
    schemeId: 1n,
    stealthAddress: payment.stealthAddress,
    ephemeralPublicKey: hex(payment.ephemeralPublicKey),
    metadata: hex(payment.viewTag),
  };
  target = { chainId: 84532, token: TOKEN, owner: payment.stealthAddress, announcement };
});

afterEach(() => {
  clearSession();
  vi.restoreAllMocks();
});

function makeDirectRpc(chainId: number | undefined, log?: string[], nonce = '0x7') {
  const rpc = mockRpc(chainId ?? 11155111, (method, params) => {
    log?.push(`rpc:${method}`);
    switch (method) {
      case 'eth_gasPrice':
        return '0x3b9aca00';
      case 'eth_getTransactionCount':
        return nonce;
      case 'eth_getBalance':
        return `0x${BALANCE.toString(16)}`;
      case 'eth_estimateGas':
        return '0x5208';
      case 'eth_call':
        return '0x';
      case 'eth_sendRawTransaction':
        return keccak256(params[0] as `0x${string}`);
      default:
        throw new Error(method);
    }
  });
  return chainId === undefined ? { request: rpc.request.bind(rpc), calls: rpc.calls } : rpc;
}

function makeRelayedRpc(chainId: number, log?: string[]) {
  return mockRpc(chainId, (method, params) => {
    log?.push(`rpc:${method}`);
    const data = (params[0] as { data: string }).data;
    if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
    if (data.startsWith('0x7ecebe00')) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: 4n });
    return eip712DomainSeparator({ name: 'USDC', version: '2', chainId, verifyingContract: TOKEN });
  });
}

describe('sweep C01 safety invariants', () => {
  it('rejects manifest and RPC chainId mismatches before any RPC call or key derivation', async () => {
    const wrongManifest = fakeManifest(11155111);
    const rpc84532 = makeDirectRpc(84532);
    await expect(directSweep({
      target: { ...target, chainId: 84532, token: 'native' },
      manifest: wrongManifest,
      destination: DEST,
      amount: BALANCE,
      rpc: rpc84532,
      nowSeconds: NOW,
    })).rejects.toThrow(/MANIFEST_CHAIN_MISMATCH/);
    expect(rpc84532.calls).toHaveLength(0);
    expect(vi.mocked(deriveStealthSecret)).not.toHaveBeenCalled();

    const wrongRpc = makeDirectRpc(84532);
    await expect(reconcileSweepLock(wrongRpc, {
      owner: target.owner, chainId: 11155111, expectedHash: `0x${'11'.repeat(32)}`, status: 'submitted',
    })).rejects.toThrow(/RPC_CHAIN_MISMATCH/);
    expect(wrongRpc.calls).toHaveLength(0);
    await expect(directSweep({
      target: { ...target, chainId: 11155111, token: 'native' },
      manifest: fakeManifest(11155111),
      destination: DEST,
      amount: BALANCE,
      rpc: wrongRpc,
      nowSeconds: NOW,
    })).rejects.toThrow(/RPC_CHAIN_MISMATCH/);
    expect(wrongRpc.calls).toHaveLength(0);
    expect(vi.mocked(deriveStealthSecret)).not.toHaveBeenCalled();

    const manifest84532 = fakeManifest(84532);
    const rpc11155111 = makeRelayedRpc(11155111);
    await expect(relayedSweep({
      target,
      manifest: fakeManifest(11155111),
      destination: DEST,
      amount: 1_000_000n,
      quote: { fee: 5000n, feeTo: fakeManifest(11155111).feeRecipient, expiresAt: NOW + 60, quoteToken: 'tok' },
      relayerUrl: 'https://relay.test',
      rpc: rpc84532,
      nowSeconds: () => NOW,
    })).rejects.toThrow(/MANIFEST_CHAIN_MISMATCH/);
    await expect(relayedSweep({
      target,
      manifest: manifest84532,
      destination: DEST,
      amount: 1_000_000n,
      quote: { fee: 5000n, feeTo: manifest84532.feeRecipient, expiresAt: NOW + 60, quoteToken: 'tok' },
      relayerUrl: 'https://relay.test',
      rpc: rpc11155111,
      nowSeconds: () => NOW,
    })).rejects.toThrow(/RPC_CHAIN_MISMATCH/);
    expect(rpc11155111.calls).toHaveLength(0);
    expect(vi.mocked(deriveStealthSecret)).not.toHaveBeenCalled();
  });

  it('refuses an unsafe RPC nonce before it can round to a different signing nonce', async () => {
    const rpc = makeDirectRpc(11155111, undefined, '0x20000000000001');
    await expect(directSweep({
      target: { ...target, chainId: 11155111, token: 'native' }, rpc,
      manifest: fakeManifest(11155111), destination: DEST, amount: BALANCE, nowSeconds: NOW,
    })).rejects.toThrow(/RPC_NONCE_OUT_OF_RANGE/);
    expect(vi.mocked(deriveStealthSecret)).not.toHaveBeenCalled();
    expect(vi.mocked(signDigest)).not.toHaveBeenCalled();
  });

  it('reviews without a spending key and refuses a changed nonce before derivation or handoff', async () => {
    const input = {
      target: { ...target, chainId: 11155111, token: 'native' as const }, manifest: fakeManifest(11155111),
      destination: DEST, amount: BALANCE, rpc: makeDirectRpc(11155111), nowSeconds: NOW,
    };
    const review = await reviewDirectSweep(input);
    expect(deriveStealthSecret).not.toHaveBeenCalled();
    const changed = makeDirectRpc(11155111, [], '0x8');
    const onBeforeHandoff = vi.fn();
    await expect(directSweep({ ...input, review, rpc: changed, onBeforeHandoff })).rejects.toThrow(/review changed/i);
    expect(deriveStealthSecret).not.toHaveBeenCalled();
    expect(signDigest).not.toHaveBeenCalled();
    expect(onBeforeHandoff).not.toHaveBeenCalled();
    expect([...input.rpc.calls, ...changed.calls].map((c) => c.method)).not.toContain('eth_sendRawTransaction');
  });

  it('rejects a review expiring during signing before any journal admission or broadcast', async () => {
    let now = NOW;
    const input = {
      target: { ...target, chainId: 11155111, token: 'native' as const }, manifest: fakeManifest(11155111),
      destination: DEST, amount: BALANCE, rpc: makeDirectRpc(11155111), nowSeconds: () => now,
    };
    const review = await reviewDirectSweep(input);
    const chain = await vi.importActual<typeof import('@ghostpay/chain-adapters')>('@ghostpay/chain-adapters');
    vi.mocked(signDigest).mockImplementationOnce(async (digest, secret) => {
      const signature = await chain.signDigest(digest, secret);
      now += DIRECT_SWEEP_REVIEW_TTL_SECONDS + 1;
      return signature;
    });
    const onBeforeHandoff = vi.fn();
    await expect(directSweep({ ...input, review, onBeforeHandoff })).rejects.toThrow(/expired/);
    expect(signDigest).toHaveBeenCalledOnce();
    expect(onBeforeHandoff).not.toHaveBeenCalled();
    expect(input.rpc.calls.map((c) => c.method)).not.toContain('eth_sendRawTransaction');
  });

  it('derives stealth key only after unsigned RPC reads & simulation in directSweep, without unboxing signing key', async () => {
    const order: string[] = [];
    const labels: string[] = [];
    const proto = SecretBox.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'use')?.value as SecretBox['use'];
    vi.spyOn(proto, 'use').mockImplementation(function (this: SecretBox, fn) {
      labels.push(this.label);
      return desc.call(this, fn);
    });
    const actualCrypto = await vi.importActual<typeof import('@ghostpay/core-crypto')>('@ghostpay/core-crypto');
    vi.mocked(deriveStealthSecret).mockImplementation((...args) => {
      order.push('deriveStealthSecret');
      return actualCrypto.deriveStealthSecret(...args);
    });
    const actualChain = await vi.importActual<typeof import('@ghostpay/chain-adapters')>('@ghostpay/chain-adapters');
    vi.mocked(signDigest).mockImplementation((...args) => {
      order.push('signDigest');
      return actualChain.signDigest(...args);
    });

    // Inline RPC without a chainId property still works cleanly.
    const rpc = makeDirectRpc(undefined, order);
    await directSweep({
      target: { ...target, chainId: 11155111, token: 'native' },
      manifest: fakeManifest(11155111),
      destination: DEST,
      amount: BALANCE,
      rpc,
      nowSeconds: NOW,
    });

    const deriveIdx = order.indexOf('deriveStealthSecret');
    const signIdx = order.indexOf('signDigest');
    const sendIdx = order.indexOf('rpc:eth_sendRawTransaction');
    expect(deriveIdx).toBeGreaterThan(order.lastIndexOf('rpc:eth_call'));
    expect(signIdx).toBe(deriveIdx + 1);
    expect(sendIdx).toBeGreaterThan(signIdx);
    expect(labels.sort()).toEqual(['spending', 'viewing']);
    expect(labels).not.toContain('signing');
  });

  it('derives stealth key only after buildPermit RPC reads in relayedSweep', async () => {
    const order: string[] = [];
    const manifest = fakeManifest(84532);
    const rpc = makeRelayedRpc(84532, order);
    const actualCrypto = await vi.importActual<typeof import('@ghostpay/core-crypto')>('@ghostpay/core-crypto');
    vi.mocked(deriveStealthSecret).mockImplementation((...args) => {
      order.push('deriveStealthSecret');
      return actualCrypto.deriveStealthSecret(...args);
    });
    const actualChain = await vi.importActual<typeof import('@ghostpay/chain-adapters')>('@ghostpay/chain-adapters');
    vi.mocked(signSweep).mockImplementation((...args) => {
      order.push('signSweep');
      return actualChain.signSweep(...args);
    });
    vi.mocked(signPermit).mockImplementation((...args) => {
      order.push('signPermit');
      return actualChain.signPermit(...args);
    });
    const fetchFn = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ txHash: HASH }))));

    await expect(relayedSweep({
      target,
      manifest,
      destination: DEST,
      amount: 1_000_000n,
      quote: { fee: 5000n, feeTo: manifest.feeRecipient, expiresAt: NOW + 60, quoteToken: 'tok' },
      relayerUrl: 'https://relay.test',
      rpc,
      nowSeconds: () => NOW,
      randomNonce: () => 42n,
      fetchFn,
    })).resolves.toBe(HASH);

    const lastPermitReadIdx = order.lastIndexOf('rpc:eth_call');
    const deriveIdx = order.indexOf('deriveStealthSecret');
    expect(lastPermitReadIdx).toBeGreaterThanOrEqual(0);
    expect(deriveIdx).toBeGreaterThan(lastPermitReadIdx);
    expect(order.indexOf('signSweep')).toBe(deriveIdx + 1);
    expect(order.indexOf('signPermit')).toBe(deriveIdx + 2);
  });

  it('immediately zeroes tracked ephemeral stealth secret if suspendSession occurs during signing', async () => {
    const rpc = makeDirectRpc(11155111);
    let capturedSecret: Uint8Array | undefined;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const actualChain = await vi.importActual<typeof import('@ghostpay/chain-adapters')>('@ghostpay/chain-adapters');
    vi.mocked(signDigest).mockImplementationOnce(async (digest, secret) => {
      capturedSecret = secret;
      const signed = await actualChain.signDigest(digest, secret);
      await paused;
      return signed;
    });

    const pending = directSweep({
      target: { ...target, chainId: 11155111, token: 'native' },
      manifest: fakeManifest(11155111),
      destination: DEST,
      amount: BALANCE,
      rpc,
      nowSeconds: NOW,
    });
    await vi.waitFor(() => { expect(capturedSecret).toBeDefined(); });
    expect(capturedSecret!.some((b) => b !== 0)).toBe(true);

    // Suspending the session while signing is in flight wipes the tracked stealth secret immediately.
    suspendSession();
    expect(Array.from(capturedSecret!).every((b) => b === 0)).toBe(true);

    release();
    await expect(pending).rejects.toThrow(/changed during this action/);
    expect(rpc.calls.map((c) => c.method)).not.toContain('eth_sendRawTransaction');
  });

  it('immediately zeroes tracked ephemeral stealth secret during relayed signSweep on suspendSession and clearSession', async () => {
    const manifest = fakeManifest(84532);
    const rpc = makeRelayedRpc(84532);
    let capturedSecret: Uint8Array | undefined;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const actualChain = await vi.importActual<typeof import('@ghostpay/chain-adapters')>('@ghostpay/chain-adapters');
    vi.mocked(signSweep).mockImplementationOnce(async (td, secret) => {
      capturedSecret = secret;
      const signed = await actualChain.signSweep(td, secret);
      await paused;
      return signed;
    });
    const fetchFn = vi.fn();

    const pending = relayedSweep({
      target,
      manifest,
      destination: DEST,
      amount: 1_000_000n,
      quote: { fee: 5000n, feeTo: manifest.feeRecipient, expiresAt: NOW + 60, quoteToken: 'tok' },
      relayerUrl: 'https://relay.test',
      rpc,
      nowSeconds: () => NOW,
      randomNonce: () => 42n,
      fetchFn,
    });
    await vi.waitFor(() => { expect(capturedSecret).toBeDefined(); });
    clearSession();
    expect(Array.from(capturedSecret!).every((b) => b === 0)).toBe(true);

    release();
    await expect(pending).rejects.toThrow(/changed during this action/);
    expect(vi.mocked(signPermit)).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
