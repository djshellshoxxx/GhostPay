/**
 * Differential & multi-part execution test against the REAL compiled `GhostPayRouter` and `ERC5564Announcer`
 * running on a local `anvil` node.
 *
 * Skips cleanly when `anvil` or `packages/contracts/out` artifacts are missing locally; setting `REQUIRE_ANVIL=1`
 * (hosted CI) turns missing prerequisites into a hard failure instead of a silent skip.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  assertPreviewMatchesCalldata,
  buildPaymentTx,
  erc5564AnnouncerAbi,
  findChain,
  ghostPayRouterAbi,
  routerFee,
  validateManifest,
  type Address,
  type BuildPaymentInput,
  type Hex,
} from '@ghostpay/chain-adapters';
import {
  createPublicClient,
  createWalletClient,
  decodeEventLog,
  defineChain,
  getAddress,
  hexToBytes,
  http,
  parseAbi,
  type Abi,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { feeDelta, pickBufferPart } from './fees.js';
import { seeded } from './rng.testutil.js';
import { assertDistinctPartKeys, planSplit, type PlanOptions } from './split.js';

const ANVIL =
  process.env['ANVIL_BIN'] ??
  (['/root/.foundry/bin/anvil', '/home/user/tools/anvil', '/home/user/tools/foundry/anvil'].find((p) => existsSync(p)) ??
    'anvil');
const OUT = resolve(import.meta.dirname, '../../contracts/out');
const ART = {
  router: `${OUT}/GhostPayRouter.sol/GhostPayRouter.json`,
  announcer: `${OUT}/ERC5564Announcer.sol/ERC5564Announcer.json`,
  token: `${OUT}/MockERC20.sol/MockERC20.json`,
};
const required = process.env['REQUIRE_ANVIL'] === '1';

function anvilOnPath(): boolean {
  if (ANVIL.includes('/')) return existsSync(ANVIL);
  return (process.env['PATH'] ?? '').split(':').some((d) => existsSync(`${d}/${ANVIL}`));
}
const available = anvilOnPath() && Object.values(ART).every((p) => existsSync(p));

const DEPLOYER_KEY: Hex = `0x${'dd'.repeat(32)}`;
const PAYER_KEY: Hex = `0x${'aa'.repeat(32)}`;
const FEE_RECIPIENT = getAddress('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
const RELAYER_PLACEHOLDER = getAddress('0x0000000000000000000000000000000000000c33');

function artifact(path: string): { abi: Abi; bytecode: Hex } {
  const j = JSON.parse(readFileSync(path, 'utf8')) as { abi: Abi; bytecode: { object: Hex } };
  return { abi: j.abi, bytecode: j.bytecode.object };
}

function startAnvil(): Promise<{ proc: ChildProcess; url: string }> {
  return new Promise((resolveP, reject) => {
    const proc = spawn(ANVIL, ['--port', '0', '--host', '127.0.0.1', '--chain-id', '31337'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buf = '';
    const timer = setTimeout(() => {
      reject(new Error('anvil did not start'));
    }, 20_000);
    proc.stdout?.on('data', (d: Buffer) => {
      buf += d.toString();
      const m = /Listening on ([0-9.]+:[0-9]+)/.exec(buf);
      if (m?.[1] !== undefined) {
        clearTimeout(timer);
        resolveP({ proc, url: `http://${m[1]}` });
      }
    });
    proc.once('error', reject);
    proc.once('exit', () => {
      reject(new Error('anvil exited'));
    });
  });
}

function derivePartRecipient(seedIndex: number): {
  stealthAddress: Address;
  ephemeralPublicKey: BuildPaymentInput['payment']['ephemeralPublicKey'];
  ephemeralPubKeyHex: Hex;
  viewTag: BuildPaymentInput['payment']['viewTag'];
} {
  const key: Hex = `0x${(seedIndex + 10).toString(16).padStart(64, '0')}`;
  const acct = privateKeyToAccount(key);
  const x = acct.publicKey.slice(4, 68);
  const yLast = Number.parseInt(acct.publicKey.slice(130, 132), 16);
  const prefix = (yLast & 1) === 0 ? '02' : '03';
  const compressed = `0x${prefix}${x}` as Hex;
  return {
    stealthAddress: acct.address,
    ephemeralPublicKey: hexToBytes(compressed) as unknown as BuildPaymentInput['payment']['ephemeralPublicKey'],
    ephemeralPubKeyHex: compressed,
    viewTag: new Uint8Array([(seedIndex * 17) & 0xff]),
  };
}

describe('amount-blur differential & multi-part execution vs compiled GhostPayRouter (anvil)', () => {
  it('has anvil and router contract artifacts when REQUIRE_ANVIL=1', () => {
    if (required) {
      expect(available, 'REQUIRE_ANVIL=1 but anvil or contracts/out artifacts are missing (run forge build)').toBe(true);
    }
  });

  describe.skipIf(!available)('on anvil', () => {
    let proc: ChildProcess | undefined;
    let url = '';
    let announcer: Address;
    let router: Address;
    let token: Address;
    const chain = findChain(84532);
    const payer = privateKeyToAccount(PAYER_KEY);
    const erc20 = parseAbi([
      'function balanceOf(address) view returns (uint256)',
      'function mint(address,uint256)',
      'function approve(address,uint256) returns (bool)',
    ]);

    const pub = (): ReturnType<typeof createPublicClient> =>
      createPublicClient({ transport: http(url), pollingInterval: 25 });
    const wallet = (key: Hex): ReturnType<typeof createWalletClient> =>
      createWalletClient({
        account: privateKeyToAccount(key),
        chain: defineChain({
          id: 31337,
          name: 'anvil',
          nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 },
          rpcUrls: { default: { http: [url] } },
        }),
        transport: http(url),
      });

    beforeAll(async () => {
      const a = await startAnvil();
      proc = a.proc;
      url = a.url;
      for (const k of [DEPLOYER_KEY, PAYER_KEY]) {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'anvil_setBalance',
            params: [privateKeyToAccount(k).address, '0x21e19e0c9bab2400000'],
          }),
        });
        expect(res.ok).toBe(true);
      }
      const w = wallet(DEPLOYER_KEY);
      const p = pub();
      const deploy = async (path: string, args: readonly unknown[] = []): Promise<Address> => {
        const art = artifact(path);
        const hash = await w.deployContract({
          abi: art.abi,
          bytecode: art.bytecode,
          args,
          chain: null,
          account: w.account as never,
        });
        return getAddress((await p.waitForTransactionReceipt({ hash })).contractAddress as Address);
      };
      announcer = await deploy(ART.announcer);
      router = await deploy(ART.router, [announcer, FEE_RECIPIENT]);
      token = await deploy(ART.token, ['USD Coin', 'USDC', 6]);
      const mint = await wallet(PAYER_KEY).writeContract({
        address: token,
        abi: erc20,
        functionName: 'mint',
        args: [payer.address, 2n ** 200n],
        chain: null,
        account: payer,
      });
      await p.waitForTransactionReceipt({ hash: mint });
      const appr = await wallet(PAYER_KEY).writeContract({
        address: token,
        abi: erc20,
        functionName: 'approve',
        args: [router, 2n ** 256n - 1n],
        chain: null,
        account: payer,
      });
      await p.waitForTransactionReceipt({ hash: appr });
    }, 60_000);

    afterAll(() => {
      proc?.kill('SIGKILL');
    });

    const deployment = () =>
      validateManifest(
        {
          chainId: 84532,
          announcer,
          router,
          sweepRelayer: RELAYER_PLACEHOLDER,
          feeRecipient: FEE_RECIPIENT,
          feeBps: 25,
          deployTx: { router: `0x${'1'.repeat(64)}`, sweepRelayer: `0x${'2'.repeat(64)}` },
          solcVersion: '0.8.28+commit.7893614a',
          commit: 'a'.repeat(40),
          bytecodeHashes: { router: `0x${'3'.repeat(64)}`, sweepRelayer: `0x${'4'.repeat(64)}` },
          date: '2026-01-01T00:00:00Z',
        },
        84532,
      );

    it.each([
      { label: 'split ERC-20 with single gas buffer (AB-S1..S3, AB-S7, AB-F3)', mode: 'split' as const, invoiceNet: 104_370_000n, roundMaxBps: 100, seedOffset: 0 },
      { label: 'denom ERC-20 with sub-floor remainder (AB-S5)', mode: 'denom' as const, invoiceNet: 100_000_000n, roundMaxBps: 100, seedOffset: 100 },
    ])('$label', async ({ mode, invoiceNet, roundMaxBps, seedOffset }) => {
      if (chain === undefined) throw new Error('chain table lacks 84532');
      const p = pub();
      const opts: PlanOptions = {
        mode,
        chainId: 84532,
        decimals: 6,
        invoiceNet,
        kMin: 3,
        kMax: 3,
        minPartBase: 10_000n,
        gapMinSec: 120,
        gapMaxSec: 900,
        horizonSec: 3600,
        expiresInSec: 86_400,
        roundMaxBps,
        random: seeded(42 + seedOffset),
      };
      const plan = planSplit(opts);
      const bufferPartIdx = pickBufferPart(plan.parts);
      const bufferWei = 100_000_000_000_000n;
      const recipients = plan.parts.map((_, i) => derivePartRecipient(i + 1 + seedOffset));
      assertDistinctPartKeys(
        recipients.map((r) => ({ stealthAddress: r.stealthAddress, ephemeralPubKey: r.ephemeralPubKeyHex })),
      );

      const feeBefore = await p.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [FEE_RECIPIENT] });
      let loggedFeeSum = 0n;
      const announcedStealths = new Set<Address>();
      let netSum = 0n;

      for (let i = 0; i < plan.parts.length; i += 1) {
        const part = plan.parts[i]!;
        const rec = recipients[i]!;
        const built = buildPaymentTx({
          chain,
          deployment: deployment(),
          invoice: { chainId: 84532, token: token.toLowerCase() },
          payment: rec,
          grossAmount: part.gross,
          minNet: part.net,
          deadline: 4_000_000_000n,
          ...(i === bufferPartIdx ? { buffer: { bufferWei } } : {}),
          findTokenFn: (_c, a) => ({ chainId: 84532, address: a as Address, permit: false }) as never,
        });
        assertPreviewMatchesCalldata(built.preview, built.tx, 84532);
        const hash = await wallet(PAYER_KEY).sendTransaction({
          to: built.tx.to,
          data: built.tx.data,
          value: built.tx.value,
          chain: null,
          account: payer,
        });
        const receipt = await p.waitForTransactionReceipt({ hash });
        expect(receipt.status).toBe('success');

        let partAnnouncements = 0;
        for (const log of receipt.logs) {
          if (getAddress(log.address) === router) {
            const ev = decodeEventLog({ abi: ghostPayRouterAbi, data: log.data, topics: log.topics });
            if (ev.eventName === 'FeeCollected') loggedFeeSum += ev.args.amount;
          } else if (getAddress(log.address) === announcer) {
            const ev = decodeEventLog({ abi: erc5564AnnouncerAbi, data: log.data, topics: log.topics });
            if (ev.eventName === 'Announcement') {
              partAnnouncements += 1;
              expect(ev.args.schemeId).toBe(1n);
              expect(getAddress(ev.args.caller)).toBe(router);
              expect(ev.args.ephemeralPubKey.toLowerCase()).toBe(rec.ephemeralPubKeyHex.toLowerCase());
              expect(ev.args.metadata.length).toBe(2 + 57 * 2);
              expect(BigInt(`0x${ev.args.metadata.slice(-64)}`)).toBe(part.net);
              announcedStealths.add(getAddress(ev.args.stealthAddress));
            }
          }
        }
        expect(partAnnouncements).toBe(1);

        const stealthTokenBal = await p.readContract({
          address: token,
          abi: erc20,
          functionName: 'balanceOf',
          args: [rec.stealthAddress],
        });
        expect(stealthTokenBal).toBe(part.net);
        netSum += stealthTokenBal;

        const stealthEthBal = await p.getBalance({ address: rec.stealthAddress });
        expect(stealthEthBal).toBe(i === bufferPartIdx ? bufferWei : 0n);
      }

      const feeAfter = await p.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [FEE_RECIPIENT] });
      expect(feeAfter - feeBefore).toBe(plan.feeTotal);
      expect(loggedFeeSum).toBe(plan.feeTotal);
      expect(netSum).toBe(plan.netTotal);
      expect(netSum).toBeGreaterThanOrEqual(invoiceNet);
      expect(announcedStealths.size).toBe(plan.parts.length);
      expect(await p.readContract({ address: token, abi: erc20, functionName: 'balanceOf', args: [router] })).toBe(0n);
      expect(feeDelta(plan.grossTotal, loggedFeeSum)).toBe(routerFee(plan.grossTotal) - plan.feeTotal);
    });

    it('payNative multi-part split conserves native fee and net on-chain', async () => {
      if (chain === undefined) throw new Error('chain table lacks 84532');
      const p = pub();
      const invoiceNet = 10n ** 16n;
      const plan = planSplit({
        mode: 'split',
        chainId: 84532,
        decimals: 18,
        invoiceNet,
        kMin: 3,
        kMax: 3,
        minPartBase: 10n ** 15n,
        gapMinSec: 60,
        gapMaxSec: 120,
        horizonSec: 3600,
        expiresInSec: 86_400,
        roundMaxBps: 0,
        random: seeded(777),
      });
      const recipients = plan.parts.map((_, i) => derivePartRecipient(i + 300));
      const feeBefore = await p.getBalance({ address: FEE_RECIPIENT });
      let netSum = 0n;

      for (let i = 0; i < plan.parts.length; i += 1) {
        const part = plan.parts[i]!;
        const rec = recipients[i]!;
        const built = buildPaymentTx({
          chain,
          deployment: deployment(),
          invoice: { chainId: 84532, token: 'native' },
          payment: rec,
          grossAmount: part.gross,
          minNet: part.net,
          deadline: 4_000_000_000n,
        });
        const hash = await wallet(PAYER_KEY).sendTransaction({
          to: built.tx.to,
          data: built.tx.data,
          value: built.tx.value,
          chain: null,
          account: payer,
        });
        expect((await p.waitForTransactionReceipt({ hash })).status).toBe('success');
        const bal = await p.getBalance({ address: rec.stealthAddress });
        expect(bal).toBe(part.net);
        netSum += bal;
      }

      const feeAfter = await p.getBalance({ address: FEE_RECIPIENT });
      expect(feeAfter - feeBefore).toBe(plan.feeTotal);
      expect(netSum).toBe(plan.netTotal);
      expect(netSum).toBeGreaterThanOrEqual(invoiceNet);
    });
  });
});
