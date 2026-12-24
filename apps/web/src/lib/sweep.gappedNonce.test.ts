// C5-RX-1: a gapped or skewed pending nonce from an RPC must not strand a one-time address behind its own sweep lock.
import type { Address } from '@ghostpay/chain-adapters';
import { deriveStealthPayment, type PublicAnnouncement } from '@ghostpay/core-crypto';
import { keccak256, parseTransaction } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { mockRpc } from '../test/mockRpc';
import { clearSession, generateSession } from './session';
import { OP_STACK_GAS_PRICE_ORACLE, directSweep, type SweepTarget } from './sweep';

const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const DEST = '0x6666666666666666666666666666666666666666' as Address;
const manifest = fakeManifest(84532);

let target: SweepTarget & { token: Address };

beforeEach(() => {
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
});

function rpcWith(pending: string, latest: string, sent: `0x${string}`[]) {
  const base = mockRpc(84532, (method, params) => {
    switch (method) {
      case 'eth_gasPrice':
        return '0x3b9aca00';
      case 'eth_getTransactionCount':
        return params[1] === 'pending' ? pending : latest;
      case 'eth_getBalance':
        return `0x${(10n ** 17n).toString(16)}`;
      case 'eth_estimateGas':
        return '0xc350';
      case 'eth_call': {
        const call = params[0] as { to?: string };
        return call.to === OP_STACK_GAS_PRICE_ORACLE ? `0x${'0'.repeat(64)}` : `0x${'0'.repeat(63)}1`;
      }
      default:
        throw new Error(method);
    }
  });
  return {
    ...base,
    request: (method: string, params: readonly unknown[]): Promise<unknown> => {
      if (method !== 'eth_sendRawTransaction') return base.request(method, params);
      const raw = params[0] as `0x${string}`;
      sent.push(raw);
      return Promise.resolve(keccak256(raw));
    },
  };
}

describe('directSweep nonce consistency (C5-RX-1)', () => {
  it('refuses before signing when the pending count is above the mined count', async () => {
    const sent: `0x${string}`[] = [];
    await expect(
      directSweep({ target, manifest, destination: DEST, amount: 777n, rpc: rpcWith('0x5', '0x0', sent) }),
    ).rejects.toThrow(/RPC_NONCE_NOT_NEXT/);
    expect(sent).toEqual([]);
  });

  it('refuses before signing when the pending count lags behind the mined count', async () => {
    const sent: `0x${string}`[] = [];
    await expect(
      directSweep({ target, manifest, destination: DEST, amount: 777n, rpc: rpcWith('0x2', '0x3', sent) }),
    ).rejects.toThrow(/RPC_NONCE_NOT_NEXT/);
    expect(sent).toEqual([]);
  });

  it('signs with the agreed nonce when pending and latest match', async () => {
    const sent: `0x${string}`[] = [];
    const res = await directSweep({ target, manifest, destination: DEST, amount: 777n, rpc: rpcWith('0x7', '0x7', sent) });
    expect(sent.map((raw) => parseTransaction(raw).nonce)).toEqual([7]);
    expect(res.attempt.nonce).toBe(7);
  });

  it('still allows same-nonce replacement using latest when pending is higher', async () => {
    const sent: `0x${string}`[] = [];
    const res = await directSweep({
      target,
      manifest,
      destination: DEST,
      amount: 777n,
      rpc: rpcWith('0x9', '0x7', sent),
      replaceNonce: 7,
    });
    expect(sent.map((raw) => parseTransaction(raw).nonce)).toEqual([7]);
    expect(res.attempt.nonce).toBe(7);
  });
});
