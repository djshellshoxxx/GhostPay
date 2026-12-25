import type { BrowserContext, Page, Route } from '@playwright/test';
import { decodeAbiParameters, encodeFunctionData, encodeFunctionResult, keccak256, toBytes } from 'viem';
import { eip712DomainSeparator, erc20MetadataAbi, findChain, ghostPayRouterAbi, grossForNet, type Address, type Hex } from '@ghostpay/chain-adapters';
import { parseMetadata } from '@ghostpay/core-crypto';
import { makeLog } from '../src/test/announcements';
import { checkoutReceipt } from '../src/test/checkoutReceipt';
import { FAKE_ANNOUNCER, FAKE_FEE_RECIPIENT, FAKE_ROUTER, FAKE_SWEEP_RELAYER, fakeManifestJson } from '../src/test/fakeManifest';
import { ORIGIN } from './helpers';

// Shared fake manifest + mock JSON-RPC network for e2e specs (moved verbatim from flows.spec.ts, exports only added).

/** Tiny fake runtime code per contract; the served manifest carries their real keccak256 so the on-chain read-back passes. */
export const FAKE_CODE: Record<string, `0x${string}`> = {
  [FAKE_ROUTER]: '0x60016000',
  [FAKE_SWEEP_RELAYER]: '0x60026000',
  [FAKE_ANNOUNCER.toLowerCase()]: '0x60036000',
};
export const word = (hex: string): string => `0x${hex.replace(/^0x/, '').toLowerCase().padStart(64, '0')}`;
export const SEL = (sig: string): string => keccak256(toBytes(sig)).slice(0, 10);
/** Manifest served to the app: bytecodeHashes match FAKE_CODE so the fail-closed on-chain verification succeeds. */
export function e2eManifestJson(chainId: number): string {
  const m = JSON.parse(fakeManifestJson(chainId)) as { bytecodeHashes: Record<string, string> };
  m.bytecodeHashes = {
    router: keccak256(FAKE_CODE[FAKE_ROUTER] as `0x${string}`),
    sweepRelayer: keccak256(FAKE_CODE[FAKE_SWEEP_RELAYER] as `0x${string}`),
  };
  return JSON.stringify(m);
}
export const TEST_USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e' as const;
export const RPC = 'https://rpc.e2e.test';
/** Head of the mock Base Sepolia chain: everything up to block 400 is final. */
export const MOCK_HEAD = 400 + findChain(84532)!.finalityDepth;
export const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
};

export interface SentTx {
  from: string;
  to: string;
  data: string;
  value: string;
}

/** Serves the (test-only, fake) manifest and a tiny JSON-RPC node; everything else off-origin stays blocked. */
export async function mockNetwork(
  context: BrowserContext | Page,
  state: {
    sent?: SentTx;
    usdcCheckout?: 'already allowed' | 'permit' | 'approval';
    logs?: unknown[];
    /** Canonical header time in seconds, fixed for the staged payment rather than scan wall-clock time. */
    blockTimestamp?: number;
    /** First replaced block of the synthetic canonical fork. Earlier block hashes stay unchanged. */
    forkFromBlock?: number;
    /** Canonical transactions and receipts for staged verified ERC-20 payments, keyed by transaction hash. */
    evidence?: Map<string, { transaction: unknown; receipt: unknown }>;
  },
): Promise<{ requests: string[] }> {
  const requests: string[] = [];
  // Specific routes below run first; any unexpected off-origin request is refused before leaving the browser.
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    return url.origin === ORIGIN || ['data:', 'blob:', 'about:'].includes(url.protocol) ? route.continue() : route.abort();
  });
  await context.route('**/deployments/84532.json', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: e2eManifestJson(84532) }),
  );
  await context.route(`${RPC}/**`, async (route: Route) => {
    const req = route.request();
    requests.push(req.url());
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS });
      return;
    }
    const body = JSON.parse(req.postData() ?? '{}') as { id: number; method: string; params: unknown[] };
    const reply = (result: unknown): Promise<void> =>
      route.fulfill({
        status: 200,
        headers: { ...CORS, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result }),
      });
    switch (body.method) {
      case 'eth_chainId':
        return reply('0x14a34');
      case 'eth_blockNumber':
        return reply(`0x${MOCK_HEAD.toString(16)}`);
      case 'eth_getBlockByNumber': {
        const n = parseInt(String(body.params[0]), 16);
        const h = (height: number): string => {
          const forkOffset = state.forkFromBlock !== undefined && height >= state.forkFromBlock ? 0x1000000 : 0;
          return `0x${(height + forkOffset).toString(16).padStart(64, '0')}`;
        };
        return reply({
          number: `0x${n.toString(16)}`, hash: h(n), parentHash: h(n - 1),
          ...(state.blockTimestamp === undefined ? {} : { timestamp: `0x${state.blockTimestamp.toString(16)}` }),
        });
      }
      case 'eth_getLogs': {
        const f = body.params[0] as {
          fromBlock: string;
          toBlock: string;
          address?: string | string[];
          topics?: (string | string[] | null)[];
        };
        const from = parseInt(f.fromBlock, 16);
        const to = parseInt(f.toBlock, 16);
        const wantAddresses =
          f.address === undefined ? undefined : (Array.isArray(f.address) ? f.address : [f.address]).map((a) => a.toLowerCase());
        return reply(
          (state.logs ?? []).filter((raw) => {
            const l = raw as { blockNumber: string; address: string; topics: string[] };
            const n = parseInt(l.blockNumber, 16);
            if (n < from || n > to) return false;
            if (wantAddresses !== undefined && !wantAddresses.includes(l.address.toLowerCase())) return false;
            return (f.topics ?? []).every((want, i) => {
              if (want === null || want === undefined) return true;
              return (Array.isArray(want) ? want : [want]).some((w) => w.toLowerCase() === l.topics[i]?.toLowerCase());
            });
          }),
        );
      }
      case 'eth_getTransactionByHash':
        if (state.evidence !== undefined) {
          return reply(state.evidence.get(String(body.params[0]).toLowerCase())?.transaction ?? null);
        }
        return reply(
          state.sent === undefined
            ? null
            : {
                hash: body.params[0],
                from: state.sent.from,
                to: state.sent.to,
                input: state.sent.data,
                value: state.sent.value,
                chainId: '0x14a34',
              },
        );
      case 'eth_getTransactionReceipt':
        if (state.evidence !== undefined) {
          return reply(state.evidence.get(String(body.params[0]).toLowerCase())?.receipt ?? null);
        }
        return reply(checkoutReceipt(body.params[0], state.sent, '0x1', '0x1f4'));
      case 'eth_gasPrice':
        return reply('0x3b9aca00');
      case 'eth_getCode':
        return reply(FAKE_CODE[String(body.params[0]).toLowerCase()] ?? '0x');
      case 'eth_call': {
        const call = body.params[0] as { to: string; data: string };
        const sel = call.data.slice(0, 10);
        if (state.usdcCheckout !== undefined && call.to.toLowerCase() === TEST_USDC) {
          if (sel === SEL('allowance(address,address)')) return reply(word(state.usdcCheckout === 'already allowed' ? 'ffffffff' : '0'));
          if (state.usdcCheckout === 'permit') {
            if (sel === SEL('name()')) return reply(encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' }));
            if (sel === SEL('nonces(address)')) return reply(word('0'));
            if (sel === SEL('DOMAIN_SEPARATOR()')) return reply(eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: TEST_USDC }));
          }
        }
        if (call.to.toLowerCase() === FAKE_ROUTER) {
          if (sel === SEL('FEE_RECIPIENT()')) return reply(word(FAKE_FEE_RECIPIENT));
          if (sel === SEL('ANNOUNCER()')) return reply(word(FAKE_ANNOUNCER));
          if (sel === SEL('FEE_BPS()')) return reply(word((25).toString(16)));
        }
        return reply(null);
      }
      default:
        return reply(null);
    }
  });
  return { requests };
}

export async function configureRpc(page: Page): Promise<void> {
  await page.addInitScript((rpc) => {
    window.localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
  }, RPC);
}

/** Mock network state that {@link mockNetwork} serves (logs plus canonical transaction/receipt evidence). */
export type MockNetworkState = Parameters<typeof mockNetwork>[1];

/**
 * Adds one router-verified ERC-20 payment to `metaAddress` in the mock network: the announcement,
 * its Transfer log and full canonical evidence, derived from public data only (same shape as Scan.test.tsx).
 */
export function stageVerifiedErc20Payment(state: MockNetworkState, metaAddress: string, block = 120): { mine: ReturnType<typeof makeLog>; parsed: { readonly token: Address; readonly netAmount: bigint }; txHash: string } {
  const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress, block, index: 1, caller: FAKE_ROUTER });
  const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const topicAddress = (a: string): string => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
  const [ephemeral, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], mine.log.data as Hex);
  const parsed = parseMetadata(metadata);
  if (parsed.kind !== 'erc20') throw new Error('ERC20 fixture required');
  const txHash = mine.log.transactionHash as string;
  const payer = `0x${'7'.repeat(40)}`;
  const transfer = {
    address: parsed.token.toLowerCase(),
    topics: [TRANSFER_TOPIC, topicAddress(payer), topicAddress(mine.stealthAddress)],
    data: `0x${parsed.netAmount.toString(16).padStart(64, '0')}`,
    blockNumber: mine.log.blockNumber,
    blockHash: mine.log.blockHash,
    transactionHash: txHash,
    logIndex: '0x0',
  };
  const common = { to: FAKE_ROUTER, from: payer, blockHash: mine.log.blockHash, blockNumber: mine.log.blockNumber };
  (state.logs ??= []).push(mine.log, transfer);
  (state.evidence ??= new Map()).set(txHash.toLowerCase(), {
    transaction: {
      ...common,
      hash: txHash,
      value: '0x0',
      input: encodeFunctionData({ abi: ghostPayRouterAbi, functionName: 'payERC20', args: [parsed.token, mine.stealthAddress as Address, grossForNet(parsed.netAmount), parsed.netAmount, 9999999999n, ephemeral, metadata] }),
    },
    receipt: { ...common, status: '0x1', transactionHash: txHash, logs: [transfer, mine.log] },
  });
  return { mine, parsed, txHash };
}
