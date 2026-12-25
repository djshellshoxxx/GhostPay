import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { ghostPayRouterAbi, grossForNet, type Address, type Hex } from '@ghostpay/chain-adapters';
import { parseMetadata } from '@ghostpay/core-crypto';
import { decodeAbiParameters, encodeFunctionData, keccak256, parseTransaction, toBytes } from 'viem';
import { makeLog } from '../src/test/announcements';
import { FAKE_ANNOUNCER, FAKE_FEE_RECIPIENT, FAKE_ROUTER, FAKE_SWEEP_RELAYER } from '../src/test/fakeManifest';
import { MOCK_HEAD } from './flowMocks';
import { acknowledgeBackupWaiver, generateKeys, ORIGIN } from './helpers';
import { reviewSweep } from './sweep-review';

test.setTimeout(180_000);

const PASS = 'violet comet maple lantern harbor';
const SWEEP_RPC = 'https://rpc.c12-sweep.e2e.test';
const SWEEP_JOURNAL = 'ghostpay.sweep-attempts.v1';
const DESTINATION = '0x6666666666666666666666666666666666666666' as Address;
const ORACLE = '0x420000000000000000000000000000000000000f';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
};

const oracleAbi = [
  { type: 'function', name: 'getL1Fee', stateMutability: 'view', inputs: [{ name: '_data', type: 'bytes' }], outputs: [{ name: '', type: 'uint256' }] },
  { type: 'function', name: 'getOperatorFee', stateMutability: 'view', inputs: [{ name: '_gasUsed', type: 'uint256' }], outputs: [{ name: '', type: 'uint256' }] },
] as const;

const L1_FEE_SELECTOR = encodeFunctionData({ abi: oracleAbi, functionName: 'getL1Fee', args: ['0x'] }).slice(0, 10);
const OP_FEE_SELECTOR = encodeFunctionData({ abi: oracleAbi, functionName: 'getOperatorFee', args: [0n] }).slice(0, 10);

const word = (value: string): Hex => `0x${value.replace(/^0x/, '').toLowerCase().padStart(64, '0')}`;
const wordBig = (value: bigint): Hex => `0x${value.toString(16).padStart(64, '0')}`;
const selector = (signature: string): string => keccak256(toBytes(signature)).slice(0, 10);

const CODE: Readonly<Record<string, Hex>> = {
  [FAKE_ROUTER]: '0x60016000',
  [FAKE_SWEEP_RELAYER]: '0x60026000',
  [FAKE_ANNOUNCER.toLowerCase()]: '0x60036000',
};

interface C12JournalLock {
  chainId: number;
  owner: string;
  nonce?: number;
  expectedHash?: string;
  otherHashes?: string[];
  status: string;
}

const nav = (page: Page) => page.getByRole('navigation', { name: 'Main' });
const keys = (page: Page) => page.locator('section[aria-labelledby="keys-h"]');
const sweepSection = (page: Page) => page.locator('section[aria-labelledby="sw-h"]');
const reviewDirect = (page: Page) => sweepSection(page).getByRole('button', { name: 'Review direct sweep' });
const pendingAttempt = (page: Page) => sweepSection(page).getByRole('note').filter({
  has: page.getByRole('button', { name: 'Check status', exact: true }),
});
const signDirect = (page: Page) => sweepSection(page).getByRole('button', { name: 'Sign and broadcast directly' });
const resignSameNonce = (page: Page) => sweepSection(page).getByRole('button', { name: 'Sign a replacement with the same nonce' });

async function readLocalJournal(page: Page): Promise<C12JournalLock[]> {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? '[]') as C12JournalLock[], SWEEP_JOURNAL);
}

async function installC12Network(context: BrowserContext, page: Page) {
  const state = {
    owner: '',
    asset: '',
    amount: 0n,
    logs: [] as unknown[],
    evidence: undefined as { txHash: string; transaction: unknown; receipt: unknown } | undefined,
    ethBalanceWei: 100_000_000_000_000_000n, // 0.1 ETH
    gasPriceWei: 1_000_000_000n, // 1 gwei
    oracleMode: 'normal' as 'normal' | 'pre-isthmus-revert' | 'non-revert-error' | 'malformed-hex',
    l1FeeWei: 0n,
    operatorFeeWei: 0n,
    broadcastMode: 'success' as 'success' | 'abort',
    minedHash: undefined as string | undefined,
    raws: [] as Hex[],
    handoffLocks: [] as C12JournalLock[][],
    unexpected: [] as string[],
  };

  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    if (url.origin === ORIGIN || ['data:', 'blob:', 'about:'].includes(url.protocol)) {
      return route.continue();
    }
    state.unexpected.push(url.origin);
    return route.abort();
  });

  await context.route(`${SWEEP_RPC}/**`, async (route) => {
    if (route.request().method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: CORS });
    }
    const body = JSON.parse(route.request().postData() ?? '{}') as { id: number; method: string; params: unknown[] };
    const reply = (result: unknown) =>
      route.fulfill({
        status: 200,
        headers: CORS,
        contentType: 'application/json',
        body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result }),
      });
    const rpcError = (code: number, message: string, data?: string) =>
      route.fulfill({
        status: 200,
        headers: CORS,
        contentType: 'application/json',
        body: JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code, message, ...(data === undefined ? {} : { data }) } }),
      });

    switch (body.method) {
      case 'eth_chainId':
        return reply('0x14a34');
      case 'eth_blockNumber':
        return reply(`0x${MOCK_HEAD.toString(16)}`);
      case 'eth_getBlockByNumber': {
        const n = body.params[0] === 'finalized' ? MOCK_HEAD : Number.parseInt(String(body.params[0]), 16);
        return reply({
          number: `0x${n.toString(16)}`,
          hash: word(n.toString(16)),
          parentHash: word((n - 1).toString(16)),
          timestamp: '0x6b49d200',
        });
      }
      case 'eth_getLogs': {
        const filter = body.params[0] as { fromBlock: string; toBlock: string; address?: string | string[]; topics?: (string | string[] | null)[] };
        const addresses = filter.address === undefined ? undefined : [filter.address].flat().map((a) => a.toLowerCase());
        return reply(state.logs.filter((raw) => {
          const log = raw as { blockNumber: string; address: string; topics: string[] };
          const block = Number.parseInt(log.blockNumber, 16);
          return block >= Number.parseInt(filter.fromBlock, 16)
            && block <= Number.parseInt(filter.toBlock, 16)
            && (addresses === undefined || addresses.includes(log.address.toLowerCase()))
            && (filter.topics ?? []).every((topic, i) => topic === null || [topic].flat().some((t) => t.toLowerCase() === log.topics[i]?.toLowerCase()));
        }));
      }
      case 'eth_getCode':
        return reply(CODE[String(body.params[0]).toLowerCase()] ?? '0x');
      case 'eth_getBalance':
        return reply(`0x${state.ethBalanceWei.toString(16)}`);
      case 'eth_gasPrice':
        return reply(`0x${state.gasPriceWei.toString(16)}`);
      case 'eth_getTransactionCount':
        return reply('0x0');
      case 'eth_estimateGas':
        return reply('0xc350'); // 50,000
      case 'eth_call': {
        const call = body.params[0] as { to: string; data: string };
        const to = call.to.toLowerCase();
        if (to === FAKE_ROUTER) {
          if (call.data.startsWith(selector('FEE_RECIPIENT()'))) return reply(word(FAKE_FEE_RECIPIENT));
          if (call.data.startsWith(selector('ANNOUNCER()'))) return reply(word(FAKE_ANNOUNCER));
          if (call.data.startsWith(selector('FEE_BPS()'))) return reply(word('19'));
        }
        if (to === ORACLE) {
          if (call.data.startsWith(L1_FEE_SELECTOR)) {
            if (state.oracleMode === 'malformed-hex') return reply('0x1234');
            return reply(wordBig(state.l1FeeWei));
          }
          if (call.data.startsWith(OP_FEE_SELECTOR)) {
            if (state.oracleMode === 'pre-isthmus-revert') return rpcError(3, 'execution reverted', '0x');
            if (state.oracleMode === 'non-revert-error') return rpcError(-32000, 'internal oracle error');
            return reply(wordBig(state.operatorFeeWei));
          }
        }
        if (to === state.asset.toLowerCase() && call.data.startsWith('0x70a08231')) return reply(wordBig(state.amount));
        if (to === state.asset.toLowerCase() && call.data.startsWith('0xa9059cbb')) return reply(word('1'));
        state.unexpected.push(`eth_call:${to}:${call.data.slice(0, 10)}`);
        return reply(null);
      }
      case 'eth_getTransactionByHash': {
        const hash = String(body.params[0]).toLowerCase();
        if (state.evidence !== undefined && hash === state.evidence.txHash.toLowerCase()) return reply(state.evidence.transaction);
        const known = state.raws.some((raw) => keccak256(raw).toLowerCase() === hash);
        if (state.broadcastMode === 'abort' && state.minedHash === undefined) return reply(null);
        return reply(known ? { hash } : null);
      }
      case 'eth_getTransactionReceipt': {
        const hash = String(body.params[0]).toLowerCase();
        if (state.evidence !== undefined && hash === state.evidence.txHash.toLowerCase()) return reply(state.evidence.receipt);
        if (state.minedHash !== undefined && hash === state.minedHash.toLowerCase()) {
          return reply({ transactionHash: hash, status: '0x1', blockNumber: '0x1f4', blockHash: word('1f4') });
        }
        return reply(null);
      }
      case 'eth_sendRawTransaction': {
        const raw = body.params[0] as Hex;
        const tx = parseTransaction(raw);
        expect(tx.chainId).toBe(84532);
        state.raws.push(raw);
        state.handoffLocks.push(await readLocalJournal(page));
        if (state.broadcastMode === 'abort') return route.abort('connectionreset');
        return reply(keccak256(raw));
      }
      default:
        state.unexpected.push(body.method);
        return reply(null);
    }
  });

  return {
    state,
    setPayment(metaAddress: string) {
      const mine = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress, block: 120, index: 1, caller: FAKE_ROUTER, amount: 5_000_000n });
      const [ephemeral, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], mine.log.data as Hex);
      const parsed = parseMetadata(metadata);
      if (parsed.kind !== 'erc20') throw new Error('ERC20 fixture required');
      const payer = `0x${'7'.repeat(40)}`;
      const txHash = mine.log.transactionHash as string;
      const transfer = {
        address: parsed.token.toLowerCase(),
        topics: [TRANSFER, word(payer), word(mine.stealthAddress)],
        data: wordBig(parsed.netAmount),
        blockNumber: mine.log.blockNumber,
        blockHash: mine.log.blockHash,
        transactionHash: txHash,
        logIndex: '0x0',
      };
      const common = { to: FAKE_ROUTER, from: payer, blockHash: mine.log.blockHash, blockNumber: mine.log.blockNumber };
      state.logs = [mine.log, transfer];
      state.owner = mine.stealthAddress;
      state.asset = parsed.token;
      state.amount = parsed.netAmount;
      state.evidence = {
        txHash,
        transaction: {
          ...common,
          hash: txHash,
          value: '0x0',
          input: encodeFunctionData({
            abi: ghostPayRouterAbi,
            functionName: 'payERC20',
            args: [parsed.token, mine.stealthAddress as Address, grossForNet(parsed.netAmount), parsed.netAmount, 9999999999n, ephemeral, metadata],
          }),
        },
        receipt: { ...common, status: '0x1', transactionHash: txHash, logs: [transfer, mine.log] },
      };
      return mine;
    },
  };
}

async function setupScannedPayment(page: Page, net: Awaited<ReturnType<typeof installC12Network>>, existingMeta?: string): Promise<string> {
  const rescan = existingMeta !== undefined;
  let meta = existingMeta ?? '';
  if (!rescan) {
    await page.goto('/');
    meta = await generateKeys(page);
    await keys(page).getByLabel('New vault passphrase (14+ characters)').fill(PASS);
    await keys(page).getByLabel('Repeat vault passphrase').fill(PASS);
    await keys(page).getByRole('button', { name: 'Save encrypted vault in this browser' }).click();
    await expect(keys(page).getByText('Encrypted seller vault saved in this browser. The passphrase was cleared.', { exact: true })).toBeVisible({ timeout: 30_000 });
    net.setPayment(meta);
  } else {
    await nav(page).getByRole('button', { name: 'Seller keys' }).click();
    await keys(page).getByLabel('Vault passphrase', { exact: true }).fill(PASS);
    await keys(page).getByRole('button', { name: 'Unlock saved vault' }).click();
    await acknowledgeBackupWaiver(page);
    await expect(keys(page).locator('code', { hasText: meta })).toBeVisible({ timeout: 30_000 });
  }

  await nav(page).getByRole('button', { name: 'Scan and receive' }).click();
  await page.getByLabel('Chain', { exact: true }).selectOption({ label: 'Base Sepolia' });
  if (rescan) {
    const resume = page.getByRole('checkbox', { name: 'Resume from checkpoint', exact: true });
    if (await resume.isChecked()) await resume.uncheck();
  }
  await page.getByLabel('Start block').fill('0');
  await page.getByRole('button', { name: 'Start scan' }).click();
  await expect(page.getByText(/Finished\. 1 announcements checked, 1 payments found\./)).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Sweep this payment' }).click();
  await sweepSection(page).getByRole('button', { name: 'Read balance from the Settings RPC' }).click();
  await expect(sweepSection(page).getByText('5 USDC', { exact: true })).toBeVisible();
  await sweepSection(page).getByLabel(/Directly/).check();
  return meta;
}

test.describe('C12 sweep safety, OP Stack fee reserve, and re-sign Chrome QA', () => {
  test('enforces OP Stack L1 + operator fee reserve before signing and completes once funded', async ({ context, page }) => {
    const net = await installC12Network(context, page);
    net.state.ethBalanceWei = 200_000_000_000_000n; // Covers L2 gas (120e12), fails with (100e12 + 50e12)*2 reserve (total 420e12)
    net.state.l1FeeWei = 100_000_000_000_000n;
    net.state.operatorFeeWei = 50_000_000_000_000n;

    await page.addInitScript((rpc) => {
      localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
    }, SWEEP_RPC);

    await setupScannedPayment(page, net);
    await sweepSection(page).getByLabel('Destination address (your own wallet)').fill(DESTINATION);
    await sweepSection(page).getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
    await reviewDirect(page).click();

    await expect(sweepSection(page).getByText(/The stealth address does not hold enough native coin for the network fee, including the L1 data fee\./)).toBeVisible({ timeout: 30_000 });
    await expect(signDirect(page)).toBeDisabled();
    expect(net.state.raws).toHaveLength(0);
    expect(await readLocalJournal(page)).toEqual([]);

    net.state.ethBalanceWei = 100_000_000_000_000_000n;
    await sweepSection(page).getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
    await reviewSweep(sweepSection(page), { asset: 'USDC', balance: net.state.amount, destination: DESTINATION, reserve: 300_000_000_000_000n });
    expect(net.state.raws).toHaveLength(0);
    await signDirect(page).click();

    await expect(pendingAttempt(page).locator('.notice-title', { hasText: 'Submitted' })).toBeVisible({ timeout: 30_000 });
    expect(net.state.raws).toHaveLength(1);
    const locks = await readLocalJournal(page);
    expect(locks).toHaveLength(1);
    expect(locks[0]).toMatchObject({ chainId: 84532, owner: net.state.owner, status: 'submitted' });
    expect(net.state.unexpected).toEqual([]);
  });

  test('fails closed on non-revert oracle error and malformed hex while accepting pre-Isthmus revert', async ({ context, page }) => {
    const net = await installC12Network(context, page);
    net.state.l1FeeWei = 50_000_000_000_000n;
    net.state.oracleMode = 'non-revert-error';

    await page.addInitScript((rpc) => {
      localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
    }, SWEEP_RPC);

    await setupScannedPayment(page, net);
    await sweepSection(page).getByLabel('Destination address (your own wallet)').fill(DESTINATION);

    await sweepSection(page).getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
    await reviewDirect(page).click();
    await expect(sweepSection(page).getByText(/Could not read the L1 data fee from this chain's fee oracle/)).toBeVisible({ timeout: 30_000 });
    await expect(signDirect(page)).toBeDisabled();
    expect(net.state.raws).toHaveLength(0);

    net.state.oracleMode = 'malformed-hex';
    await sweepSection(page).getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
    await reviewDirect(page).click();
    await expect(sweepSection(page).getByText(/Could not read the L1 data fee from this chain's fee oracle/)).toBeVisible({ timeout: 30_000 });
    await expect(signDirect(page)).toBeDisabled();
    expect(net.state.raws).toHaveLength(0);
    expect(await readLocalJournal(page)).toEqual([]);

    net.state.oracleMode = 'pre-isthmus-revert';
    await sweepSection(page).getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
    await reviewSweep(sweepSection(page), { asset: 'USDC', balance: net.state.amount, destination: DESTINATION, reserve: 100_000_000_000_000n });
    expect(net.state.raws).toHaveLength(0);
    await signDirect(page).click();
    await expect(pendingAttempt(page).locator('.notice-title', { hasText: 'Submitted' })).toBeVisible({ timeout: 30_000 });
    expect(net.state.raws).toHaveLength(1);
    expect(net.state.unexpected).toEqual([]);
  });

  test('fails closed on hybrid nonce+order corrupt journal and preserves raw localStorage entry', async ({ context, page }) => {
    const net = await installC12Network(context, page);
    const hybridRaw = JSON.stringify([{
      chainId: 84532,
      owner: `0x${'11'.repeat(20)}`,
      nonce: 1,
      expectedHash: `0x${'aa'.repeat(32)}`,
      order: { relayer: FAKE_SWEEP_RELAYER, nonce: '7', deadline: 1_800_001_200 },
      status: 'submitted',
    }]);

    await page.addInitScript(({ rpc, journalKey, raw }) => {
      localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
      if (localStorage.getItem(journalKey) === null) localStorage.setItem(journalKey, raw);
    }, { rpc: SWEEP_RPC, journalKey: SWEEP_JOURNAL, raw: hybridRaw });

    await setupScannedPayment(page, net);
    await expect(sweepSection(page).getByText(/Signing disabled until the sweep record is reviewed/)).toBeVisible();
    await sweepSection(page).getByLabel('Destination address (your own wallet)').fill(DESTINATION);
    await expect(signDirect(page)).toBeDisabled();
    await expect(reviewDirect(page)).toBeDisabled();
    expect(net.state.raws).toHaveLength(0);
    expect(await page.evaluate((k) => localStorage.getItem(k), SWEEP_JOURNAL)).toBe(hybridRaw);
    expect(net.state.unexpected).toEqual([]);
  });

  test('recovers interrupted direct sweep via same-nonce replacement retaining prior hashes and settles when first tx mines', async ({ context, page }) => {
    const net = await installC12Network(context, page);
    net.state.broadcastMode = 'abort';

    await page.addInitScript((rpc) => {
      localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
    }, SWEEP_RPC);

    const meta = await setupScannedPayment(page, net);
    await sweepSection(page).getByLabel('Destination address (your own wallet)').fill(DESTINATION);
    await sweepSection(page).getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
    await reviewSweep(sweepSection(page), { asset: 'USDC', balance: net.state.amount, destination: DESTINATION });
    expect(net.state.raws).toHaveLength(0);
    await signDirect(page).click();

    await expect(sweepSection(page).getByRole('status').filter({ hasText: 'Working…' })).toHaveCount(0, { timeout: 30_000 });
    await expect(sweepSection(page).locator('.notice-title', { hasText: 'Outcome unknown' })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => net.state.raws.length).toBeGreaterThanOrEqual(1);
    const firstHash = keccak256(net.state.raws[0]!);

    await page.reload();
    await setupScannedPayment(page, net, meta);
    await expect(sweepSection(page).getByRole('button', { name: 'Review replacement' })).toBeEnabled();
    await expect(resignSameNonce(page)).toBeDisabled();
    await expect(signDirect(page)).toBeDisabled();

    net.state.gasPriceWei = 1_500_000_000n;
    net.state.broadcastMode = 'success';
    await sweepSection(page).getByLabel('Destination address (your own wallet)').fill(DESTINATION);
    await sweepSection(page).getByLabel('Vault passphrase (required for each sweep action)').fill(PASS);
    const beforeReplacement = net.state.raws.length;
    const replacement = await reviewSweep(sweepSection(page), { asset: 'USDC', balance: net.state.amount, destination: DESTINATION, replacement: true });
    expect(net.state.raws).toHaveLength(beforeReplacement);
    await resignSameNonce(page).click();

    await expect(pendingAttempt(page).locator('.notice-title', { hasText: 'Submitted' })).toBeVisible({ timeout: 30_000 });
    const secondRaw = net.state.raws[beforeReplacement];
    if (secondRaw === undefined) throw new Error('Expected a signed same-nonce replacement.');
    const second = parseTransaction(secondRaw);
    expect(second.nonce).toBe(parseTransaction(net.state.raws[0]!).nonce);
    expect((second.gas ?? 0n) * (second.maxFeePerGas ?? 0n)).toBe(replacement.gas);
    expect(keccak256(secondRaw)).not.toBe(firstHash);
    const preHandoffSecond = net.state.handoffLocks.at(-1)?.[0];
    expect(preHandoffSecond?.otherHashes).toEqual([firstHash]);

    // First tx mines on chain instead of the replacement.
    net.state.minedHash = firstHash;
    await sweepSection(page).getByRole('button', { name: 'Check status', exact: true }).click();
    const included = sweepSection(page).getByRole('note').filter({
      has: page.locator('.notice-title', { hasText: 'Included on chain' }),
    });
    await expect(included).toHaveCount(1);
    await expect(included.locator('code')).toHaveText(firstHash);

    const settled = await readLocalJournal(page);
    expect(settled[0]).toMatchObject({ chainId: 84532, owner: net.state.owner, expectedHash: firstHash, status: 'included' });

    const serializedStorage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
    expect(serializedStorage).not.toContain(PASS);
    expect(serializedStorage).not.toContain(DESTINATION.slice(2));
    expect(net.state.unexpected).toEqual([]);
  });
});
