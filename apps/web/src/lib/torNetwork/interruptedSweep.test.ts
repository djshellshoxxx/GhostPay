// W4 / B4.1 + B4.2: the direct sweep is the one app flow that hands a signed transaction to the RPC itself
// (`eth_sendRawTransaction`). Before the client stopped retrying submissions, a timeout on a slow circuit made the RPC
// client send the same raw bytes again (up to three times). These tests drive `directSweep` through the REAL RPC
// client with a transport that fails the way Tor does and prove: one hand-over, an unknown outcome that carries the
// expected hash, and a hash lookup (which IS retried) that settles it afterwards.
//
// Node only: NOT Tor Browser evidence.
import { ChainAdapterError, RpcHttpError, createClient, findChain, type Address, type RpcClient, type RpcTransport } from '@ghostpay/chain-adapters';
import { deriveStealthPayment, type PublicAnnouncement } from '@ghostpay/core-crypto';
import { encodeAbiParameters, keccak256 } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeManifest } from '../../test/fakeManifest';
import { userMessage } from '../errors';
import { clearSession, generateSession } from '../session';
import { OP_STACK_GAS_PRICE_ORACLE, directSweep, DirectSweepOutcomeUnknownError, reconcileDirectSweep, type SweepTarget } from '../sweep';

const chain = findChain(84532);
if (chain === undefined) throw new Error('Base Sepolia is a known chain');
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const DEST = '0x6666666666666666666666666666666666666666' as Address;
const NOW = 1_800_000_000;
const manifest = fakeManifest(84532);
const NO_FEE = encodeAbiParameters([{ type: 'uint256' }], [0n]);

let target: SweepTarget & { token: Address };
beforeEach(() => {
  const pub = generateSession();
  const p = deriveStealthPayment(pub.metaAddress);
  const announcement: PublicAnnouncement = {
    schemeId: 1n,
    stealthAddress: p.stealthAddress,
    ephemeralPublicKey: `0x${Array.from(p.ephemeralPublicKey, (b) => b.toString(16).padStart(2, '0')).join('')}`,
    metadata: `0x${Array.from(p.viewTag, (b) => b.toString(16).padStart(2, '0')).join('')}`,
  };
  target = { chainId: 84532, token: TOKEN, owner: p.stealthAddress, announcement };
});
afterEach(() => { clearSession(); });

type SendFault = 'timeout' | 'network drop' | 'HTTP 503' | 'HTTP 429 with Retry-After' | 'proxy error page';
const FAULTS: readonly SendFault[] = ['timeout', 'network drop', 'HTTP 503', 'HTTP 429 with Retry-After', 'proxy error page'];

interface Node {
  readonly transport: RpcTransport;
  readonly raws: string[];
  readonly methods: string[];
  /** What a lookup by hash returns, one entry per request; the last repeats. */
  receipts: (() => unknown)[];
}

function sweepNode(sendFault: SendFault): Node {
  const node: Node = { raws: [], methods: [], receipts: [], transport: { send: () => Promise.reject(new Error('unset')) } };
  const reply = (id: number, result: unknown): string => JSON.stringify({ jsonrpc: '2.0', id, result });
  let receiptCalls = 0;
  const transport: RpcTransport = {
    async send(_u, body) {
      const { id, method, params } = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      node.methods.push(method);
      if (method === 'eth_sendRawTransaction') {
        node.raws.push(params[0] as string);
        switch (sendFault) {
          case 'timeout': throw new ChainAdapterError('RPC_FAILURE', 'transport error or timeout', { failure: { kind: 'timeout', attempts: 1, outcomeUnknown: false } });
          case 'network drop': throw new TypeError('Failed to fetch');
          case 'HTTP 503': throw new RpcHttpError(503);
          case 'HTTP 429 with Retry-After': throw new RpcHttpError(429, 2000);
          case 'proxy error page': return '<html>proxy error</html>';
        }
      }
      if (method === 'eth_getTransactionReceipt') {
        const step = node.receipts[Math.min(receiptCalls++, node.receipts.length - 1)];
        return reply(id, await step?.());
      }
      if (method === 'eth_call' && (params[0] as { to?: unknown } | undefined)?.to === OP_STACK_GAS_PRICE_ORACLE) return reply(id, NO_FEE);
      const answers: Record<string, unknown> = {
        eth_chainId: '0x14a34', eth_gasPrice: '0x3b9aca00', eth_getTransactionCount: '0x7', eth_estimateGas: '0xc350',
        eth_getBalance: `0x${(10n ** 17n).toString(16)}`, eth_call: `0x${'0'.repeat(63)}1`,
      };
      if (!(method in answers)) throw new Error(`unexpected ${method}`);
      return reply(id, answers[method]);
    },
  };
  return Object.assign(node, { transport });
}

const rpcOver = (n: Node): Promise<RpcClient> =>
  createClient(chain, 'https://rpc.example.test/v1/PROJECTKEY', { transport: n.transport, sleep: () => Promise.resolve(), random: () => 0, retries: 3, chainRecheckMs: 0 });

describe('a direct sweep whose broadcast is interrupted', () => {
  it.each(FAULTS)('after %s: one hand-over, unknown outcome, expected hash kept', async (fault) => {
    const node = sweepNode(fault);
    const rpc = await rpcOver(node);
    const err: unknown = await directSweep({ target, manifest, destination: DEST, amount: 777n, rpc, nowSeconds: NOW }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DirectSweepOutcomeUnknownError);
    expect(node.raws).toHaveLength(1); // before the fix a timeout sent the same bytes up to three times
    const attempt = (err as DirectSweepOutcomeUnknownError).attempt;
    expect(attempt).toMatchObject({ status: 'unknown-after-handoff', expectedHash: keccak256(node.raws[0] as `0x${string}`), nonce: 7 });
    const text = userMessage(err);
    expect(text).toMatch(/may already have been broadcast/);
    expect(text).not.toMatch(/PROJECTKEY|rpc\.example\.test|Nothing was sent/);
  });

  it('is settled by a lookup by hash, which retries a flaky read but never resends the transaction', async () => {
    const node = sweepNode('timeout');
    const rpc = await rpcOver(node);
    const err = (await directSweep({ target, manifest, destination: DEST, amount: 777n, rpc, nowSeconds: NOW }).catch((e: unknown) => e)) as DirectSweepOutcomeUnknownError;
    const { expectedHash } = err.attempt;
    // The first lookup is cut off by the slow circuit, the second answers with the mined transaction.
    node.receipts = [
      () => { throw new RpcHttpError(503); },
      () => ({ transactionHash: expectedHash, status: '0x1', blockNumber: '0x64' }),
    ];
    const settled = await reconcileDirectSweep(rpc, err.attempt);
    expect(settled.status).toBe('included');
    expect(node.methods.filter((m) => m === 'eth_getTransactionReceipt')).toHaveLength(2);
    expect(node.raws).toHaveLength(1);
  });

  it('keeps "unknown" when the lookup finds nothing yet: absence is not proof that nothing was sent', async () => {
    const node = sweepNode('network drop');
    const rpc = await rpcOver(node);
    const err = (await directSweep({ target, manifest, destination: DEST, amount: 777n, rpc, nowSeconds: NOW }).catch((e: unknown) => e)) as DirectSweepOutcomeUnknownError;
    node.receipts = [() => null];
    const after = await reconcileDirectSweep(rpc, err.attempt);
    expect(after.status).toBe('unknown-after-handoff');
    expect(node.raws).toHaveLength(1);
  });
});
