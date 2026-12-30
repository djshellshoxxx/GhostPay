import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { keccak256, toBytes, type Hex } from 'viem';
import { FAKE_ANNOUNCER, FAKE_FEE_RECIPIENT, FAKE_ROUTER, FAKE_SWEEP_RELAYER } from '../src/test/fakeManifest';
import { checkoutReceipt } from '../src/test/checkoutReceipt';
import { ORIGIN, createInvoice, generateKeys, openFresh } from './helpers';
import { approveWalletDisclosures, shownWalletDisclosures } from './walletDisclosure';

/**
 * GP-1230-S7-FUNDS in a real browser: a native checkout the payer's balance cannot cover is refused at Prepare, before
 * any wallet signature or transaction is requested or disclosed. A balance the RPC cannot read is no refusal: the
 * checkout continues to the wallet and says the balance was not confirmed.
 *
 * The wallet is an injected EIP-6963 stub that records every method it is asked for; the RPC is a mocked route.
 * Amounts: the helper's invoice is 0.5 test ETH on Base Sepolia; gas is 65000 at 1 gwei and the OP Stack oracle
 * reports a zero L1 fee, so the payment's lower-bound fee is exactly 0.000065 ETH.
 */

const RPC = 'https://rpc.funds.e2e.test';
const ORACLE = '0x420000000000000000000000000000000000000f';
const PAYER = '0x00000000000000000000000000000000000f00d5';
const ETH = 10n ** 18n;
const AMOUNT = ETH / 2n;
const SIGN_OR_SEND = /^(?:eth_sendTransaction|eth_signTypedData_v4|eth_sign|personal_sign|eth_signTransaction|wallet_sendCalls)$/;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
};

const CODE: Readonly<Record<string, Hex>> = {
  [FAKE_ROUTER]: '0x60016000',
  [FAKE_SWEEP_RELAYER]: '0x60026000',
  [FAKE_ANNOUNCER.toLowerCase()]: '0x60036000',
};

const quantity = (v: bigint): string => `0x${v.toString(16)}`;
const word = (v: bigint | string): Hex =>
  `0x${(typeof v === 'bigint' ? v.toString(16) : v.replace(/^0x/, '')).toLowerCase().padStart(64, '0')}`;
const selector = (sig: string): string => keccak256(toBytes(sig)).slice(0, 10);

interface WalletTx {
  from?: string;
  to: string;
  data?: string;
  value?: string;
}

/** Mocked RPC plus the Node side of the wallet stub. */
class FundsSim {
  /** The raw `eth_getBalance` result served for the payer. */
  balanceReply: string = quantity(10n * ETH);
  readonly balanceReads: string[] = [];
  /** Every RPC method served, with the first parameter's address when it has one (lowercase). */
  readonly rpcCalls: { readonly method: string; readonly first: string }[] = [];
  readonly walletMethods: string[] = [];
  readonly sentTxs: WalletTx[] = [];
  readonly unexpected: string[] = [];
  private readonly sentHashes = new Map<string, WalletTx>();
  private sendGate: Promise<void> | undefined;
  private releaseSend: (() => void) | undefined;
  private sendReached: (() => void) | undefined;

  /** Holds the next `eth_sendTransaction` in the wallet until `release()`; resolves once the wallet has it. */
  holdNextSend(): { reached: Promise<void>; release: () => void } {
    const reached = new Promise<void>((resolve) => { this.sendReached = resolve; });
    this.sendGate = new Promise<void>((resolve) => { this.releaseSend = resolve; });
    return { reached, release: () => this.releaseSend?.() };
  }

  async install(context: BrowserContext): Promise<void> {
    await context.routeWebSocket('**/*', (ws) => {
      this.unexpected.push(`ws:${ws.url()}`);
      return ws.close();
    });
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === ORIGIN || url.origin === RPC || ['data:', 'blob:', 'about:'].includes(url.protocol)) return route.continue();
      this.unexpected.push(`${url.origin}${url.pathname}`);
      return route.abort();
    });
    await context.route(`${RPC}/**`, (route) => this.answer(route));
    await context.addInitScript(([rpc, origin]: readonly [string, string]) => {
      if (window.location.origin === origin) {
        window.localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
      }
    }, [RPC, ORIGIN] as const);
  }

  private async answer(route: Route): Promise<void> {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const body = JSON.parse(route.request().postData() ?? '{}') as { id: number; method: string; params: unknown[] };
    this.rpcCalls.push({ method: body.method, first: typeof body.params?.[0] === 'string' ? body.params[0].toLowerCase() : '' });
    const reply = (result: unknown): Promise<void> => route.fulfill({
      status: 200,
      headers: CORS,
      contentType: 'application/json',
      body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result }),
    });
    switch (body.method) {
      case 'eth_chainId': return reply('0x14a34');
      case 'eth_blockNumber': return reply('0x1f4');
      case 'eth_getBlockByNumber':
        return reply({ number: '0x1f4', hash: word('1f4'), parentHash: word('1f3'), timestamp: '0x6b49d200' });
      case 'eth_getCode': return reply(CODE[String(body.params[0]).toLowerCase()] ?? '0x');
      case 'eth_getBalance': {
        const owner = String(body.params[0]).toLowerCase();
        this.balanceReads.push(owner);
        return reply(owner === PAYER ? this.balanceReply : '0x0');
      }
      case 'eth_gasPrice': return reply('0x3b9aca00'); // 1 gwei
      case 'eth_estimateGas': return reply('0xfde8'); // 65000
      case 'eth_call': {
        const call = body.params[0] as { to?: string; data?: string; input?: string };
        const to = (call.to ?? '').toLowerCase();
        const data = (call.data ?? call.input ?? '0x').toLowerCase();
        if (to === FAKE_ROUTER) {
          if (data.startsWith(selector('FEE_RECIPIENT()'))) return reply(word(FAKE_FEE_RECIPIENT));
          if (data.startsWith(selector('ANNOUNCER()'))) return reply(word(FAKE_ANNOUNCER));
          if (data.startsWith(selector('FEE_BPS()'))) return reply(word(25n));
          return reply('0x'); // The payNative dry run: success without return data.
        }
        if (to === ORACLE) return reply(word(0n));
        this.unexpected.push(`eth_call:${to}:${data.slice(0, 10)}`);
        return reply('0x');
      }
      case 'eth_getTransactionByHash': {
        const hash = String(body.params[0]).toLowerCase();
        const tx = this.sentHashes.get(hash);
        if (tx === undefined) return reply(null);
        return reply({
          hash,
          from: (tx.from ?? PAYER).toLowerCase(),
          to: tx.to.toLowerCase(),
          input: (tx.data ?? '0x').toLowerCase(),
          value: tx.value ?? '0x0',
          chainId: '0x14a34',
          nonce: '0x0',
          blockHash: word('1f4'),
          blockNumber: '0x1f4',
          transactionIndex: '0x0',
        });
      }
      case 'eth_getTransactionReceipt': {
        const hash = String(body.params[0]).toLowerCase();
        const tx = this.sentHashes.get(hash);
        if (tx === undefined) return reply(null);
        return reply(checkoutReceipt(hash, { ...tx, from: tx.from ?? PAYER }, '0x1', '0x1f4'));
      }
      default:
        this.unexpected.push(`rpc:${body.method}`);
        return reply(null);
    }
  }

  async walletSend(tx: WalletTx): Promise<string> {
    if (this.sendGate !== undefined) {
      const gate = this.sendGate;
      this.sendGate = undefined;
      this.sendReached?.();
      await gate;
    }
    this.sentTxs.push(tx);
    const hash = keccak256(toBytes(`funds-e2e-${String(this.sentTxs.length)}-${tx.to}-${tx.data ?? '0x'}`)).toLowerCase();
    this.sentHashes.set(hash, tx);
    return hash;
  }

  /** Wallet methods that would sign or submit anything. */
  signOrSendRequests(): string[] {
    return this.walletMethods.filter((m) => SIGN_OR_SEND.test(m));
  }
}

async function installWallet(page: Page, sim: FundsSim): Promise<{ errors: string[] }> {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await approveWalletDisclosures(page);
  await page.exposeFunction('__fundsWalletAsked', (method: string) => { sim.walletMethods.push(method); });
  await page.exposeFunction('__fundsWalletSend', (tx: WalletTx) => sim.walletSend(tx));
  await page.addInitScript((account) => {
    const w = window as unknown as {
      __fundsWalletAsked: (method: string) => Promise<void>;
      __fundsWalletSend: (tx: WalletTx) => Promise<string>;
    };
    const provider = {
      on: (): void => undefined,
      removeListener: (): void => undefined,
      request: async ({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> => {
        await w.__fundsWalletAsked(method);
        switch (method) {
          case 'eth_requestAccounts':
          case 'eth_accounts':
            return [account];
          case 'eth_chainId':
            return '0x14a34';
          case 'net_version':
            return '84532';
          case 'eth_sendTransaction':
            return w.__fundsWalletSend({ ...(params?.[0] as WalletTx) });
          default:
            // eth_signTypedData_v4 and every other signing method: recorded above, never answered.
            throw new Error(`unsupported ${method}`);
        }
      },
    };
    window.addEventListener('eip6963:requestProvider', () => {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
        detail: { info: { uuid: 'funds-e2e-wallet', name: 'E2E Wallet', icon: '', rdns: 'test.e2e.funds' }, provider },
      }));
    });
  }, PAYER);
  return { errors };
}

/** Seller creates the native invoice, then the payer opens it, connects the stub wallet and presses Prepare. */
async function prepareNativeCheckout(page: Page, description: string): Promise<void> {
  await page.goto('/');
  await generateKeys(page);
  const link = await createInvoice(page, { description });
  await openFresh(page, link);
  await expect(page.getByRole('heading', { level: 2, name: 'Review payment' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
  await page.getByRole('button', { name: 'Prepare payment' }).click();
}

/** A refusal: no final check, no signing or sending request, and only the account connection was ever disclosed. */
async function expectNoWalletAuthorization(page: Page, sim: FundsSim): Promise<void> {
  await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Send payment in my wallet' })).toHaveCount(0);
  expect(sim.balanceReads).toContain(PAYER);
  expect(sim.signOrSendRequests()).toEqual([]);
  expect(sim.walletMethods.filter((m) => m === 'eth_sendTransaction')).toHaveLength(0);
  expect(sim.walletMethods.filter((m) => m === 'eth_signTypedData_v4')).toHaveLength(0);
  expect(sim.sentTxs).toEqual([]);
  expect(await shownWalletDisclosures(page)).toEqual(['eth_requestAccounts']);
}

test.describe('Checkout affordability (GP-1230-S7-FUNDS)', () => {
  test.setTimeout(120_000);

  test('a native balance below the amount is refused at Prepare without any wallet signing or sending request', async ({ context, page }) => {
    const sim = new FundsSim();
    await sim.install(context);
    const { errors } = await installWallet(page, sim);
    sim.balanceReply = quantity(ETH / 10n); // 0.1 ETH against a 0.5 ETH invoice

    await prepareNativeCheckout(page, 'Funds native short');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Your account holds 0.1 ETH, but this payment sends 0.5 ETH before its network fee.');
    // N1: the balance alone decides this refusal, so no fee is read and the shortfall is the amount gap alone (0.4 ETH,
    // formerly 0.400065 with the 0.000065 ETH lower-bound fee). No gas price or estimate (with the payment calldata) is sent.
    await expect(alert).toContainText('At least 0.4 ETH is missing, plus the network fee.');
    await expect(alert).toContainText('Your wallet was not asked to sign or send anything for this step.');
    await expectNoWalletAuthorization(page, sim);
    expect(sim.rpcCalls.filter((c) => c.method === 'eth_estimateGas' || c.method === 'eth_gasPrice')).toEqual([]);

    expect(sim.unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('a native balance equal to the amount, with the network fee not covered, is refused as an estimated shortfall', async ({ context, page }) => {
    const sim = new FundsSim();
    await sim.install(context);
    const { errors } = await installWallet(page, sim);
    sim.balanceReply = quantity(AMOUNT); // exactly 0.5 ETH: the amount, but nothing for gas

    await prepareNativeCheckout(page, 'Funds estimated shortfall');
    const alert = page.getByRole('alert');
    await expect(alert).toContainText('Your account holds 0.5 ETH. This payment sends 0.5 ETH and its network fee is estimated at 0.000065 ETH or more, so at least 0.000065 ETH is missing.');
    await expect(alert).toContainText('Your wallet sets the final fee.');
    await expect(alert).toContainText('Your wallet was not asked to sign or send anything for this step.');
    await expectNoWalletAuthorization(page, sim);
    // N3: a fee-only shortfall refuses only once the RPC reports the payer account has no code (a plain account).
    expect(sim.rpcCalls).toContainEqual({ method: 'eth_getCode', first: PAYER });

    expect(sim.unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('an unreadable balance does not refuse: the payment reaches the wallet once and the status says the balance was not read', async ({ context, page }) => {
    const sim = new FundsSim();
    await sim.install(context);
    const { errors } = await installWallet(page, sim);
    sim.balanceReply = '0x'; // malformed quantity: no usable answer

    await prepareNativeCheckout(page, 'Funds balance unreadable');
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await expect(page.getByText('payNative', { exact: true })).toBeVisible();
    expect(sim.signOrSendRequests()).toEqual([]);

    const held = sim.holdNextSend();
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await held.reached;
    // While the wallet holds the request, the status says the app did not confirm the payer can afford it.
    await expect(page.getByRole('status').filter({ hasText: 'Your balance could not be read from an RPC' }))
      .toContainText('so this app did not confirm that you can afford this before your wallet was asked.');
    held.release();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();

    expect(sim.walletMethods.filter((m) => m === 'eth_sendTransaction')).toHaveLength(1);
    expect(sim.signOrSendRequests()).toEqual(['eth_sendTransaction']);
    expect(sim.sentTxs).toHaveLength(1);
    expect(sim.sentTxs[0]?.to.toLowerCase()).toBe(FAKE_ROUTER);
    expect(BigInt(sim.sentTxs[0]?.value ?? '0x0')).toBe(AMOUNT);
    expect(await shownWalletDisclosures(page)).toEqual(['eth_requestAccounts', 'eth_sendTransaction']);
    expect(sim.unexpected).toEqual([]);
    expect(errors).toEqual([]);
  });
});
