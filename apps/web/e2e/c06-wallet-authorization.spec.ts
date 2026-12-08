import {
  PERMIT_TYPES,
  eip712DomainSeparator,
  erc20MetadataAbi,
  type Address,
  type Hex,
} from '@ghostpay/chain-adapters';
import { expect, test, type BrowserContext, type Page, type Route } from '@playwright/test';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeFunctionResult, keccak256, toBytes } from 'viem';
import { FAKE_ANNOUNCER, FAKE_FEE_RECIPIENT, FAKE_ROUTER, FAKE_SWEEP_RELAYER } from '../src/test/fakeManifest';
import { auditAccessibility, retainAccessibilityAudit } from './accessibility-audit';
import { ORIGIN, createInvoice, generateKeys, openFresh } from './helpers';
import { approveWalletDisclosures, shownWalletDisclosures } from './walletDisclosure';

const RPC_PRIMARY = 'https://rpc.c06.e2e.test';
const RPC_ALT = 'https://rpc-alt.c06.e2e.test';
const USDC_84532 = '0x036cbd53842c5426634e7929541ec2318f3dcf7e' as Address;
const ORACLE = '0x420000000000000000000000000000000000000f';
const SIGNER = privateKeyToAccount(`0x${'cd'.repeat(32)}`);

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

const word = (v: bigint | string): Hex =>
  `0x${(typeof v === 'bigint' ? v.toString(16) : v.replace(/^0x/, '')).toLowerCase().padStart(64, '0')}`;
const selector = (sig: string): string => keccak256(toBytes(sig)).slice(0, 10);

interface WalletTx {
  from?: string;
  to: string;
  data?: string;
  value?: string;
}

class C06Sim {
  allowance: bigint = 0n;
  rawAllowanceReply: string | undefined;
  nonce: bigint = 0n;
  rawNonceReply: string | undefined;
  permitSupported = false;
  permitReverts = false;
  paymentReverts = false;
  gasPriceWei: bigint = 1_000_000_000n;
  surgeGasOnNextApproval = false;
  rejectNextSend = false;
  rejectNextSign = false;
  signCalls = 0;
  readonly sentTxs: WalletTx[] = [];
  readonly sentHashes = new Map<string, WalletTx>();
  readonly unexpectedRequests: string[] = [];
  private seq = 0;

  resetPerFlow(): void {
    this.allowance = 0n;
    this.rawAllowanceReply = undefined;
    this.nonce = 0n;
    this.rawNonceReply = undefined;
    this.permitSupported = false;
    this.permitReverts = false;
    this.paymentReverts = false;
    this.gasPriceWei = 1_000_000_000n;
    this.surgeGasOnNextApproval = false;
    this.rejectNextSend = false;
    this.rejectNextSign = false;
  }

  async install(context: BrowserContext): Promise<void> {
    await context.routeWebSocket('**/*', (ws) => {
      this.unexpectedRequests.push(`ws:${ws.url()}`);
      return ws.close();
    });
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (url.origin === ORIGIN || ['data:', 'blob:', 'about:'].includes(url.protocol)) return route.continue();
      if (url.origin === RPC_PRIMARY || url.origin === RPC_ALT) return route.continue();
      this.unexpectedRequests.push(`${url.origin}${url.pathname}`);
      return route.abort();
    });
    for (const rpcUrl of [RPC_PRIMARY, RPC_ALT]) {
      await context.route(`${rpcUrl}/**`, (route) => this.handleRpc(route));
    }
    await context.addInitScript(([rpc, origin]: readonly [string, string]) => {
      if (window.location.origin === origin) {
        window.localStorage.setItem('ghostpay.settings.v1', JSON.stringify({ rpcUrls: { '84532': rpc } }));
      }
    }, [RPC_PRIMARY, ORIGIN] as const);
  }

  private async handleRpc(route: Route): Promise<void> {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const body = JSON.parse(route.request().postData() ?? '{}') as { id: number; method: string; params: unknown[] };
    const reply = (result: unknown) => route.fulfill({
      status: 200,
      headers: CORS,
      contentType: 'application/json',
      body: JSON.stringify({ jsonrpc: '2.0', id: body.id, result }),
    });
    const revert = (message = 'execution reverted') => route.fulfill({
      status: 200,
      headers: CORS,
      contentType: 'application/json',
      body: JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: 3, message } }),
    });

    switch (body.method) {
      case 'eth_chainId':
        return reply('0x14a34');
      case 'eth_blockNumber':
        return reply('0x1f4');
      case 'eth_getBlockByNumber':
        return reply({ number: '0x1f4', hash: word('1f4'), parentHash: word('1f3'), timestamp: '0x6b49d200' });
      case 'eth_getCode':
        return reply(CODE[String(body.params[0]).toLowerCase()] ?? '0x');
      case 'eth_getBalance':
        return reply('0x8ac7230489e80000');
      case 'eth_gasPrice':
        return reply(`0x${this.gasPriceWei.toString(16)}`);
      case 'eth_estimateGas':
        return reply('0xfde8');
      case 'eth_call': {
        const call = body.params[0] as { to?: string; data?: string; input?: string };
        const to = (call.to ?? '').toLowerCase();
        const data = (call.data ?? call.input ?? '0x').toLowerCase();
        if (to === FAKE_ROUTER) {
          if (data.startsWith(selector('FEE_RECIPIENT()'))) return reply(word(FAKE_FEE_RECIPIENT));
          if (data.startsWith(selector('ANNOUNCER()'))) return reply(word(FAKE_ANNOUNCER));
          if (data.startsWith(selector('FEE_BPS()'))) return reply(word(25n));
          if (this.paymentReverts) return revert('execution reverted');
          return reply('0x');
        }
        if (to === ORACLE) return reply(word(0n));
        if (to === USDC_84532.toLowerCase()) {
          if (data.startsWith('0xdd62ed3e')) {
            return reply(this.rawAllowanceReply ?? word(this.allowance));
          }
          if (data.startsWith('0x06fdde03')) {
            return reply(encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' }));
          }
          if (data.startsWith('0x7ecebe00')) {
            if (!this.permitSupported) return revert('execution reverted');
            return reply(this.rawNonceReply ?? word(this.nonce));
          }
          if (data.startsWith('0x3644e515')) {
            if (!this.permitSupported) return revert('execution reverted');
            return reply(eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC_84532 }));
          }
          if (data.startsWith('0xd505accf')) {
            if (!this.permitSupported || this.permitReverts) return revert('execution reverted');
            return reply('0x');
          }
          if (data.startsWith('0xa9059cbb')) return reply(word(1n));
        }
        return reply('0x');
      }
      case 'eth_getTransactionByHash': {
        const hash = String(body.params[0]).toLowerCase();
        const tx = this.sentHashes.get(hash);
        if (tx === undefined) return reply(null);
        return reply({
          hash,
          from: (tx.from ?? SIGNER.address).toLowerCase(),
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
        return reply({
          transactionHash: hash,
          status: '0x1',
          blockHash: word('1f4'),
          blockNumber: '0x1f4',
          to: tx.to.toLowerCase(),
          transactionIndex: '0x0',
        });
      }
      default:
        this.unexpectedRequests.push(`rpc:${body.method}`);
        return reply(null);
    }
  }

  walletSend(tx: WalletTx): string {
    if (this.rejectNextSend) {
      this.rejectNextSend = false;
      return '__REJECT_4001__';
    }
    this.sentTxs.push(tx);
    this.seq += 1;
    const hash = keccak256(toBytes(`c06-e2e-${String(this.seq)}-${tx.to}-${tx.data ?? '0x'}`)).toLowerCase();
    this.sentHashes.set(hash, tx);
    if (tx.to.toLowerCase() === USDC_84532.toLowerCase() && (tx.data ?? '').length >= 74) {
      this.allowance = BigInt(`0x${(tx.data ?? '').slice(-64)}`);
      if (this.surgeGasOnNextApproval) {
        this.surgeGasOnNextApproval = false;
        this.gasPriceWei = 10_000_000_000n;
      }
    }
    return hash;
  }

  async walletSignTypedData(rawJson: string): Promise<string> {
    if (this.rejectNextSign) {
      this.rejectNextSign = false;
      throw new Error('User rejected typed-data signature');
    }
    this.signCalls += 1;
    const parsed = JSON.parse(rawJson) as {
      domain: { name: string; version: string; chainId: number; verifyingContract: Address };
      types: { Permit: typeof PERMIT_TYPES.Permit };
      message: Record<string, string>;
    };
    return SIGNER.signTypedData({
      domain: parsed.domain,
      types: { Permit: parsed.types.Permit },
      primaryType: 'Permit',
      message: {
        owner: parsed.message['owner'] as Address,
        spender: parsed.message['spender'] as Address,
        value: BigInt(parsed.message['value'] as string),
        nonce: BigInt(parsed.message['nonce'] as string),
        deadline: BigInt(parsed.message['deadline'] as string),
      },
    });
  }
}

async function installC06Wallet(page: Page, sim: C06Sim): Promise<{ errors: string[]; cspViolations: string[] }> {
  const errors: string[] = [];
  const cspViolations: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (/Content Security Policy|CSP/i.test(text)) cspViolations.push(text);
    }
  });
  await approveWalletDisclosures(page);
  await page.exposeFunction('__c06WalletSend', (tx: WalletTx) => sim.walletSend(tx));
  await page.exposeFunction('__c06WalletSign', (rawJson: string) => sim.walletSignTypedData(rawJson));
  await page.addInitScript((account) => {
    const w = window as unknown as {
      __c06WalletSend: (tx: WalletTx) => Promise<string>;
      __c06WalletSign: (rawJson: string) => Promise<string>;
    };
    const provider = {
      on: (): void => undefined,
      removeListener: (): void => undefined,
      request: async ({ method, params }: { method: string; params?: unknown[] }): Promise<unknown> => {
        switch (method) {
          case 'eth_requestAccounts':
          case 'eth_accounts':
            return [account];
          case 'eth_chainId':
            return '0x14a34';
          case 'net_version':
            return '84532';
          case 'eth_sendTransaction': {
            const hash = await w.__c06WalletSend({ ...(params?.[0] as WalletTx) });
            if (hash === '__REJECT_4001__') {
              const err = new Error('User rejected the request.') as Error & { code: number };
              err.code = 4001;
              throw err;
            }
            return hash;
          }
          case 'eth_signTypedData_v4':
            return w.__c06WalletSign(typeof params?.[1] === 'string' ? params[1] : JSON.stringify(params?.[1] ?? {}));
          default:
            throw new Error(`unsupported ${method}`);
        }
      },
    };
    window.addEventListener('eip6963:requestProvider', () => {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
        detail: { info: { uuid: 'c06-e2e-wallet', name: 'E2E Wallet', icon: '', rdns: 'test.e2e.c06' }, provider },
      }));
    });
  }, SIGNER.address);
  return { errors, cspViolations };
}

test.describe('M08 C06 end-to-end browser QA (full and lean profiles)', () => {
  test.setTimeout(120_000);

  test.afterEach(async ({ page }, info) => {
    await retainAccessibilityAudit(page, info);
  });

  test('native checkout, ERC-2612 permit checkout, and permit-to-approval fallback with separate disclosures', async ({ context, page }) => {
    const sim = new C06Sim();
    await sim.install(context);
    const { errors, cspViolations } = await installC06Wallet(page, sim);

    await page.goto('/');
    await generateKeys(page);
    const nativeLink = await createInvoice(page, { description: 'C06 native checkout' });
    const usdcLink = await createInvoice(page, { description: 'C06 permit checkout', tokenAddress: USDC_84532 });
    const fallbackLink = await createInvoice(page, { description: 'C06 permit fallback', tokenAddress: USDC_84532 });

    // 1. Native-token checkout
    await openFresh(page, nativeLink);
    await expect(page.getByRole('heading', { level: 2, name: 'Review payment' })).toBeVisible();
    await auditAccessibility(page, 'c06-native-review');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await expect(page.getByText('payNative', { exact: true })).toBeVisible();
    await auditAccessibility(page, 'c06-native-prepared');
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();
    expect(sim.sentTxs).toHaveLength(1);
    expect(sim.sentTxs[0]?.to.toLowerCase()).toBe(FAKE_ROUTER);

    // 2. ERC-2612 permit-based checkout (canonical 32-byte nonce & domain)
    sim.resetPerFlow();
    sim.permitSupported = true;
    await openFresh(page, usdcLink);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await expect(page.getByText('payERC20WithPermit', { exact: true })).toBeVisible();
    await auditAccessibility(page, 'c06-permit-prepared');
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();
    expect(sim.signCalls).toBe(1);
    expect(sim.sentTxs).toHaveLength(2);
    expect(await shownWalletDisclosures(page)).toEqual(['eth_requestAccounts', 'eth_signTypedData_v4', 'eth_sendTransaction']);

    // 3. Permit-to-standard-approval fallback triggered by send-time nonce change (no silent downgrade)
    sim.resetPerFlow();
    sim.permitSupported = true;
    await openFresh(page, fallbackLink);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await expect(page.getByText('payERC20WithPermit', { exact: true })).toBeVisible();

    sim.nonce = 1n; // On-chain nonce changed after signing permit: refuse silent downgrade & demand explicit Prepare.
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toHaveCount(0);
    await expect(page.getByRole('alert')).toBeVisible();
    expect(sim.sentTxs).toHaveLength(2); // Zero broadcasts occurred!

    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await expect(page.getByText('payERC20', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();
    expect(sim.sentTxs).toHaveLength(4);
    expect(sim.sentTxs[2]?.to.toLowerCase()).toBe(USDC_84532);
    expect(sim.sentTxs[2]?.data).not.toContain('ffffffffffffffff');
    expect(sim.sentTxs[3]?.to.toLowerCase()).toBe(FAKE_ROUTER);

    expect(sim.unexpectedRequests).toEqual([]);
    expect(cspViolations).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('unknown/malformed allowance refusal, partial allowance revoke, and reapproval continuity after Settings change', async ({ context, page }) => {
    const sim = new C06Sim();
    await sim.install(context);
    const { errors, cspViolations } = await installC06Wallet(page, sim);

    await page.goto('/');
    await generateKeys(page);
    const usdcLink = await createInvoice(page, { description: 'C06 allowance & settings', tokenAddress: USDC_84532 });

    // 1. Unknown/malformed allowance fails closed without reaching final check or wallet prompt.
    sim.rawAllowanceReply = '0x01';
    await openFresh(page, usdcLink);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('alert')).toContainText('unexpected allowance');
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toHaveCount(0);
    expect(sim.sentTxs).toHaveLength(0);

    // 2. Partial allowance refuses payment/blind approval until verified Revoke, and verified generation survives Settings RPC save.
    sim.resetPerFlow();
    sim.allowance = 1n; // Partial (< 500_000)
    await openFresh(page, usdcLink);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByText(/The remaining allowance is 0\.000001 USDC/i)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send payment in my wallet' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' })).toHaveCount(0);
    await auditAccessibility(page, 'c06-partial-allowance');

    await page.getByRole('button', { name: 'Revoke approval' }).click();
    await expect.poll(() => sim.allowance).toBe(0n);
    await expect(page.getByRole('button', { name: 'Revoke approval' })).toHaveCount(0);
    expect(sim.sentTxs).toHaveLength(1);

    // Navigate to Settings, update Base Sepolia RPC URL, save (invalidates active checkout context while keeping revoke generation).
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Settings' }).click();
    const rpcInput = page.getByLabel('Base Sepolia RPC URL', { exact: true });
    await rpcInput.fill(RPC_ALT);
    await page.getByRole('button', { name: 'Save settings' }).click();
    await expect(page.getByText('Settings saved.')).toBeVisible();

    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Pay', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();
    await auditAccessibility(page, 'c06-reapproval-after-settings');

    await page.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();
    expect(sim.sentTxs).toHaveLength(3); // Revoke + exact re-approve + payERC20
    expect(sim.unexpectedRequests).toEqual([]);
    expect(cspViolations).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('wallet rejection duplicate block, stale gas-buffer post-approval revoke recovery, and offline corrupt journal fail-closed check', async ({ context, page }) => {
    const sim = new C06Sim();
    await sim.install(context);
    const { errors, cspViolations } = await installC06Wallet(page, sim);

    await page.goto('/');
    await generateKeys(page);
    const nativeLink = await createInvoice(page, { description: 'C06 wallet rejection' });
    const bufferedLink = await createInvoice(page, { description: 'C06 stale buffer revoke', tokenAddress: USDC_84532 });

    // 1. Wallet rejection blocks blind retry until explicit clear
    await openFresh(page, nativeLink);
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    sim.rejectNextSend = true;
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('alert')).toContainText(/rejected/i);
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('alert')).toContainText(/previous wallet attempt/i);
    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: 'Clear this attempt after checking my wallet' }).click();
    await page.getByRole('button', { name: 'Send payment in my wallet' }).click();
    await expect(page.getByRole('heading', { name: 'Submitted' })).toBeVisible();

    // 2. Stale gas-buffer recovery offers post-stale Revoke approval after approval succeeded and payment stopped pre-send
    sim.resetPerFlow();
    await openFresh(page, bufferedLink);
    await page.getByLabel(/Add a gas buffer/).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByRole('button', { name: /Connect E2E Wallet/ }).click();
    await page.getByRole('button', { name: 'Prepare payment' }).click();
    await expect(page.getByRole('heading', { name: 'Final check before your wallet' })).toBeVisible();

    // Surge RPC gas price above the prepared 20% safety buffer right after the approval tx broadcasts:
    // approval confirms on-chain, payment buffer re-check throws PreparedPaymentStaleError('buffer'), payment never enters wallet.
    sim.surgeGasOnNextApproval = true;
    await page.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' }).click();
    await expect(page.getByRole('alert')).toContainText(/Approval was confirmed, but no payment was sent/i);
    await expect(page.getByRole('button', { name: 'Revoke approval' })).toBeVisible();
    await auditAccessibility(page, 'c06-stale-buffer-revoke');

    // 3. Offline + corrupt journal disables recovery and preparation actions fail-closed, then recovers on reload.
    await page.evaluate(() => { window.localStorage.setItem('ghostpay.wallet-attempts.v1', '{corrupt-json'); });
    await context.setOffline(true);
    await expect(page.getByRole('button', { name: 'Revoke approval' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Send payment in my wallet' })).toHaveCount(0);

    await context.setOffline(false);
    await page.evaluate(() => { window.localStorage.removeItem('ghostpay.wallet-attempts.v1'); });
    await openFresh(page, bufferedLink);
    await expect(page.getByRole('heading', { level: 2, name: 'Review payment' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue' })).toBeEnabled();

    expect(sim.unexpectedRequests).toEqual([]);
    expect(cspViolations).toEqual([]);
    expect(errors).toEqual([]);
  });
});
