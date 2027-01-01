// @vitest-environment jsdom
import { checkoutBlock, checkoutReceipt } from '../test/checkoutReceipt';
import { SIGNING_DOMAIN, canonicalize, decodeBase64Url, encodeBase64Url, invoiceDigest, openFragment, parseFragment, type Invoice } from '@ghostpay/invoice-schema';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { subscribeAppLock } from '../lib/appLock';
import { buildInvoiceLink } from '../lib/invoiceCreate';
import { clearSession, generateSession, hasSession } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import { paymentAttemptKey, type WalletInfo } from '../lib/wallet';
import { FAKE_FEE_RECIPIENT, FAKE_ROUTER } from '../test/fakeManifest';
import { BASE_FORM, NOW, USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { MockWallet } from '../test/mockWallet';
import { mockRpc } from '../test/mockRpc';
import { makeServices, renderApp, setHash } from '../test/render';
import type { Services } from '../lib/services';
import { receiptJson, signReceipt } from '../lib/receipts';
import * as payExec from '../lib/payExec';
import { buildApproveTx } from '../lib/pay';
import * as embedHost from '../lib/embedHost';
import { withSessionSecrets } from '../lib/session';
import { PERMIT_TYPES, eip712DomainSeparator, erc20Abi, erc20MetadataAbi, type Hex } from '@ghostpay/chain-adapters';
import { privateKeyToAccount } from 'viem/accounts';
import { decodeFunctionData, encodeFunctionData, encodeFunctionResult, getAddress } from 'viem/utils';
import { useAutoApprovedWalletDisclosures } from '../test/walletDisclosure';
import { ATTEMPT_JOURNAL_KEY, ATTEMPT_JOURNAL_LOCK, beginAttempt, readAttempts, withAttemptJournal } from '../lib/duplicateAttemptJournal';

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.sessionStorage.clear();
  setHash('');
});

const loaded = (id: number): Services['loadManifest'] => () => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const walletInfo = (w: MockWallet): WalletInfo => ({ id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: w });

/** Chain that only answers the manifest read-back (enough to build a payment; nothing else is seen on it). */
const readBackRpc = (): Services['createRpc'] => () => Promise.resolve(withManifestChain(mockRpc(84532, (m) => m === 'eth_chainId' ? '0x14a34' : (m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt' ? null : '0x'))));
const withRpcSetting = (): void => {
  const cur = JSON.parse(window.localStorage.getItem(SETTINGS_KEY) ?? '{}') as Record<string, unknown>;
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, ...cur }));
};

// Suites written before the wallet disclosure gate approve each real dialog as a user would; the methods it showed are recorded.
const disclosures = useAutoApprovedWalletDisclosures();

function openWith(fragment: string, services: Services, opts: { noRpcSetting?: boolean } = {}): ReturnType<typeof userEvent.setup> {
  if (opts.noRpcSetting !== true) withRpcSetting();
  setHash(fragment);
  renderApp(services);
  return userEvent.setup();
}

function chainSeeing(wallet: MockWallet) {
  return mockRpc(84532, (method, params) => {
    if (method === 'eth_chainId') return '0x14a34';
    if (method === 'eth_getTransactionByHash') {
      const s = wallet.sent;
      return s === undefined ? null : { hash: params[0], from: s['from'], to: s['to'], input: s['data'], value: s['value'], chainId: '0x14a34' };
    }
    if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
    if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], wallet.sent);
    if (method === 'eth_gasPrice') return '0x3b9aca00';
    // Base Sepolia is OP Stack: its GasPriceOracle prices no L1 data or operator fee here.
    if (method === 'eth_call' && (params[0] as { to?: unknown }).to === '0x420000000000000000000000000000000000000F') return `0x${'0'.repeat(64)}`;
    throw new Error(`unexpected ${method}`);
  });
}

/** The buffered checkout starts at zero. Only a mined approval changes the payer's router allowance. */
function bufferApprovalChain(wallet: MockWallet, beforeReceipt?: () => Promise<void>, externalAllowance?: () => bigint | undefined) {
  const base = chainSeeing(wallet);
  const read = encodeFunctionData({ abi: erc20Abi, functionName: 'allowance', args: [getAddress(wallet.account), FAKE_ROUTER] });
  let allowance = 0n;
  return mockRpc(84532, async (method, params) => {
    if (method === 'eth_call') {
      const call = params[0] as { to: string; data: string };
      if (call.to.toLowerCase() === USDC_84532 && call.data === read) {
        return encodeFunctionResult({ abi: erc20Abi, functionName: 'allowance', result: externalAllowance?.() ?? allowance });
      }
      return `0x${'0'.repeat(64)}`; // No permit domain or OP fee in this fixture.
    }
    if (method === 'eth_estimateGas') return '0xfde8';
    if (method !== 'eth_getTransactionReceipt') return base.request(method, params);
    await beforeReceipt?.();
    const sent = wallet.sent;
    const receipt = checkoutReceipt(params[0], sent);
    if (receipt?.status === '0x1' && sent !== undefined && sent['from'] === wallet.account) {
      if (String(sent['to']).toLowerCase() === USDC_84532) {
        const tx = decodeFunctionData({ abi: erc20Abi, data: sent['data'] as Hex });
        if (tx.functionName === 'approve' && tx.args[0].toLowerCase() === FAKE_ROUTER) allowance = tx.args[1];
      } else if (sent['to'] === FAKE_ROUTER) {
        allowance = 0n; // The successful payment consumes the exact grant.
      }
    }
    return receipt;
  });
}

describe('Pay: invoice reading and review', () => {
  it('allows the same receipt file after a failed read and preserves a newer selection while the old read finishes', async () => {
    const { parsed, fragment } = await makeParsed();
    const receipt = withSessionSecrets((secrets) => signReceipt({
      invoiceDigest: `0x${bytesToHex(invoiceDigest(parsed.invoice))}`,
      chainId: parsed.invoice.chainId, txHash: `0x${'a'.repeat(64)}`,
      stealthAddress: `0x${'b'.repeat(40)}`, asset: parsed.invoice.token, amountMinorUnits: '99750000', issuedAt: NOW,
    }, secrets.signingKey));
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await screen.findByText('Seller receives (net)');
    await user.click(screen.getByLabelText('I consent to opening private receipt details on this screen.'));
    const input = screen.getByLabelText<HTMLInputElement>('Signed seller receipt JSON');
    const file = new File([receiptJson(receipt)], 'receipt.json', { type: 'application/json' });
    let finishRead: ((text: string) => void) | undefined;
    const read = vi.spyOn(File.prototype, 'text').mockImplementationOnce(() => new Promise<string>((resolve) => { finishRead = resolve; })).mockResolvedValue(receiptJson(receipt));
    try {
      await user.upload(input, file);
      await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
      expect(input.files).toHaveLength(0);
      await user.upload(input, file);
      expect(input.files?.[0]).toBe(file);
      await act(async () => { finishRead?.('invalid JSON'); await Promise.resolve(); });
      await screen.findByText('Receipt not accepted');
      expect(input.files?.[0]).toBe(file);
      await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
      await screen.findByText(/The signature matches the valid invoice-signing key/);
      expect(read).toHaveBeenCalledTimes(2);
      expect(input.files).toHaveLength(0);
    } finally { read.mockRestore(); }
  });

  it('accepts a signed receipt only when its invoice digest and expected payment fields match', async () => {
    const { parsed, fragment } = await makeParsed();
    const receiptFields = {
      invoiceDigest: `0x${bytesToHex(invoiceDigest(parsed.invoice))}`,
      chainId: parsed.invoice.chainId,
      txHash: `0x${'a'.repeat(64)}`,
      stealthAddress: `0x${'b'.repeat(40)}`,
      asset: parsed.invoice.token,
      amountMinorUnits: '99750000',
      issuedAt: NOW,
    };
    const correct = withSessionSecrets((secrets) => signReceipt(receiptFields, secrets.signingKey));
    const wrongInvoice = withSessionSecrets((secrets) => signReceipt({ ...receiptFields, invoiceDigest: `0x${'e'.repeat(64)}` }, secrets.signingKey));
    const separatelyTrustedKey = new Uint8Array(32).fill(77);
    const separatelySigned = signReceipt(receiptFields, separatelyTrustedKey);
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await screen.findByText('Seller receives (net)', {}, { timeout: 30_000 });
    await user.click(screen.getByLabelText('I consent to opening private receipt details on this screen.'));
    const upload = screen.getByLabelText('Signed seller receipt JSON');
    await user.upload(upload, new File(['x'.repeat(65_537)], 'oversized.json', { type: 'application/json' }));
    await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
    expect(await screen.findByText('Receipt not accepted')).toBeTruthy();
    expect(screen.queryByText(/The signature matches/)).toBeNull();
    await user.upload(upload, new File([receiptJson(wrongInvoice)], 'receipt.json', { type: 'application/json' }));
    await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
    expect(await screen.findByText('Receipt not accepted')).toBeTruthy();
    await user.upload(upload, new File([receiptJson(correct)], 'receipt.json', { type: 'application/json' }));
    await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
    expect(await screen.findByText(/The signature matches the valid invoice-signing key/)).toBeTruthy();
    await user.clear(screen.getByLabelText('Explicitly trusted signer key (optional)'));
    await user.type(screen.getByLabelText('Explicitly trusted signer key (optional)'), bytesToHex(secp256k1.getPublicKey(separatelyTrustedKey)));
    await user.upload(upload, new File([receiptJson(separatelySigned)], 'trusted.json', { type: 'application/json' }));
    await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
    expect(await screen.findByText(/The signature matches the explicitly trusted key/)).toBeTruthy();
    expect(screen.getByText(/does not independently prove an on-chain payment/)).toBeTruthy();
    // The trusted key is still entered. A receipt signed by the valid invoice key, but not by the key the payer
    // named, must be refused rather than accepted through the invoice key.
    await user.upload(upload, new File([receiptJson(correct)], 'invoice-key.json', { type: 'application/json' }));
    await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
    expect(await screen.findByText('Receipt not accepted')).toBeTruthy();
    expect(screen.queryByText(/The signature matches/)).toBeNull();
    const next = await makeParsed({ tokenAmount: '101' });
    window.history.replaceState(null, '', `/${next.fragment}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await screen.findByRole('heading', { name: 'Review payment' });
    await waitFor(() => { expect(screen.queryByText('Receipt matches this invoice')).toBeNull(); });
  });

  it('does not read private receipt details without explicit consent', async () => {
    const { fragment } = await makeParsed();
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await screen.findByText('Seller receives (net)');
    const text = vi.spyOn(File.prototype, 'text').mockResolvedValue('private details');
    try {
      await user.upload(screen.getByLabelText('Signed seller receipt JSON'), new File(['private details'], 'receipt.json', { type: 'application/json' }));
      await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
      expect(await screen.findByText(/Consent is required before opening/)).toBeTruthy();
      expect(text).not.toHaveBeenCalled();
      expect(screen.queryByText('Receipt matches this invoice')).toBeNull();
    } finally { text.mockRestore(); }
  });

  it('does not accept a receipt under a trusted key that changed during file reading', async () => {
    const { parsed, fragment } = await makeParsed();
    const receipt = withSessionSecrets((secrets) => signReceipt({
      invoiceDigest: `0x${bytesToHex(invoiceDigest(parsed.invoice))}`,
      chainId: parsed.invoice.chainId,
      txHash: `0x${'a'.repeat(64)}`,
      stealthAddress: `0x${'b'.repeat(40)}`,
      asset: parsed.invoice.token,
      amountMinorUnits: '99750000',
      issuedAt: NOW,
    }, secrets.signingKey));
    let resolveText!: (value: string) => void;
    const deferredText = new Promise<string>((resolve) => { resolveText = resolve; });
    const textSpy = vi.spyOn(File.prototype, 'text').mockReturnValue(deferredText);
    try {
      const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
      await screen.findByText('Seller receives (net)');
      await user.click(screen.getByLabelText('I consent to opening private receipt details on this screen.'));
      await user.upload(screen.getByLabelText('Signed seller receipt JSON'), new File(['deferred'], 'receipt.json', { type: 'application/json' }));
      await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
      await user.type(screen.getByLabelText('Explicitly trusted signer key (optional)'), `02${'1'.repeat(64)}`);
      resolveText(receiptJson(receipt));
      await waitFor(() => { expect(screen.getByRole('button', { name: 'Check receipt against this invoice' }).getAttribute('disabled')).toBeNull(); });
      expect(screen.queryByText(/The signature matches/)).toBeNull();
    } finally {
      textSpy.mockRestore();
    }
  });

  it('accepts bounded QR text only through the same strict receipt verification flow', async () => {
    const { parsed, fragment } = await makeParsed();
    const receipt = withSessionSecrets((secrets) => signReceipt({
      invoiceDigest: `0x${bytesToHex(invoiceDigest(parsed.invoice))}`,
      chainId: parsed.invoice.chainId,
      txHash: `0x${'a'.repeat(64)}`,
      stealthAddress: `0x${'b'.repeat(40)}`,
      asset: parsed.invoice.token,
      amountMinorUnits: '99750000',
      issuedAt: NOW,
    }, secrets.signingKey));
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await screen.findByText('Seller receives (net)', {}, { timeout: 30_000 });

    await user.click(screen.getByLabelText('I consent to opening private receipt details on this screen.'));
    const paste = screen.getByLabelText('Or paste QR text');
    fireEvent.change(paste, { target: { value: JSON.stringify({ ...receipt, extra: 'unrecognized' }) } });
    await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
    expect(await screen.findByText('Receipt not accepted')).toBeTruthy();
    expect(screen.queryByText('Receipt matches this invoice')).toBeNull();

    fireEvent.change(paste, { target: { value: receiptJson(receipt) } });
    await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
    expect(await screen.findByText('Receipt matches this invoice')).toBeTruthy();

    fireEvent.change(paste, { target: { value: 'x'.repeat(65_537) } });
    await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
    expect(await screen.findByText('QR text exceeds the 64 KiB safety limit.')).toBeTruthy();
    expect(screen.queryByText('Receipt matches this invoice')).toBeNull();
  });

  it('keeps a late context refresh from replacing the currently opened invoice', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ autoClearFragment: false, rpcUrls: { '84532': 'https://rpc.test' } }));
    const first = await makeParsed({ tokenAmount: '100' });
    const second = await makeParsed({ tokenAmount: '200' });
    let resolveFirst!: (value: Awaited<ReturnType<Services['createRpc']>>) => void;
    const firstRpc = new Promise<Awaited<ReturnType<Services['createRpc']>>>((resolve) => { resolveFirst = resolve; });
    const readyRpc = withManifestChain(mockRpc(84532, (method) => (method === 'eth_getTransactionByHash' || method === 'eth_getTransactionReceipt' ? null : '0x')));
    let calls = 0;
    const services = makeServices({
      loadManifest: loaded(84532),
      createRpc: () => (++calls === 1 ? firstRpc : Promise.resolve(readyRpc)),
    });
    openWith(first.fragment, services);
    await screen.findByRole('heading', { name: 'Review payment' });
    window.history.replaceState(null, '', `/${second.fragment}`);
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await screen.findByRole('heading', { name: 'Review payment' });
    act(() => { resolveFirst(readyRpc); });
    expect(await screen.findByText('199.5 USDC')).toBeTruthy();
    await waitFor(() => { expect(screen.getByText('199.5 USDC')).toBeTruthy(); });
    expect(screen.queryByText('99.75 USDC')).toBeNull();
  });

  it('opens a link, shows the review, uses the required signature wording and clears the fragment', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5', memo: 'Thanks' });
    openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Review payment' }, { timeout: 15_000 })).toBeTruthy();
    const sig = screen.getByText(/Signature matches key/);
    expect(sig.textContent).toMatch(/\(not pinned\)/);
    expect(document.body.textContent?.toLowerCase()).not.toContain('verified seller');
    expect(window.location.hash).toBe('');
    expect(screen.getByText('Base Sepolia')).toBeTruthy();
    expect(await screen.findByText('You pay (gross)')).toBeTruthy();
    expect(screen.getAllByText(/0\.5 ETH/, { selector: 'dd' }).length).toBeGreaterThan(0);
    expect(screen.getByText(FAKE_ROUTER)).toBeTruthy();
    expect(screen.getAllByText(FAKE_FEE_RECIPIENT).length).toBeGreaterThan(0);
    expect(screen.getByText(/GhostPay charges 0\.25 % on payments made through its checkout contract/)).toBeTruthy();
    expect(screen.getByText(/Paying the stealth address directly costs no GhostPay fee/)).toBeTruthy();
    expect(screen.getByText('What becomes public')).toBeTruthy();
    expect(screen.getByText('Thanks')).toBeTruthy();
  });

  it('keeps the fragment when the user turns auto-clear off, and offers to remove it', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ autoClearFragment: false }));
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await screen.findByRole('heading', { name: 'Review payment' });
    expect(window.location.hash).toBe(fragment);
    await user.click(screen.getByRole('button', { name: 'Remove link from address bar' }));
    expect(window.location.hash).toBe('');
  });

  it('manually clears an invoice fragment on a double-slash pathname while preserving origin, path and query', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ autoClearFragment: false, rpcUrls: { '84532': 'https://rpc.test' } }));
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const origin = window.location.origin;
    const pathAndQuery = '//other.test/invoice?view=pay';
    window.history.replaceState(null, '', `${origin}${pathAndQuery}${fragment}`);
    renderApp(makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    const user = userEvent.setup();
    await screen.findByRole('heading', { name: 'Review payment' });
    expect(window.location.hash).toBe(fragment);
    await user.click(screen.getByRole('button', { name: 'Remove link from address bar' }));
    expect(window.location.origin).toBe(origin);
    expect(`${window.location.pathname}${window.location.search}`).toBe(pathAndQuery);
    expect(window.location.hash).toBe('');
  });

  it('prompts for a passphrase, rejects a wrong one, and opens the invoice only after decryption', async () => {
    const passphrase = 'cedar orbit velvet lantern meadow';
    generateSession();
    const created = await buildInvoiceLink({ ...BASE_FORM, memo: 'private note', passphrase }, 'https://app.test/', NOW);
    expect((await openFragment(created.fragment)).status).toBe('needsPassphrase');
    const user = openWith(created.fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    expect(await screen.findByText('Passphrase-protected invoice')).toBeTruthy();
    await user.type(screen.getByLabelText('Invoice passphrase'), 'wrong phrase here');
    await user.click(screen.getByRole('button', { name: 'Open invoice' }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toMatch(/did not open this invoice/); }, { timeout: 120_000 });
    expect(screen.queryByRole('heading', { name: 'Review payment' })).toBeNull();
    await user.clear(screen.getByLabelText('Invoice passphrase'));
    await user.type(screen.getByLabelText('Invoice passphrase'), passphrase);
    await user.click(screen.getByRole('button', { name: 'Open invoice' }));
    await waitFor(() => { expect(screen.getByRole('heading', { name: 'Review payment' })).toBeTruthy(); }, { timeout: 120_000 });
    expect(screen.getByText('private note')).toBeTruthy();
    expect(window.location.hash).toBe('');
  // Three production-cost scrypt operations exceed the ordinary test bound under V8 coverage.
  }, 360_000);

  it('says payments are disabled on a chain with no manifest and offers no way forward', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    openWith(fragment, makeServices());
    expect(await screen.findByText('This payment cannot proceed')).toBeTruthy();
    expect(screen.getAllByText(/Payments disabled on this chain/).length).toBeGreaterThan(0);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
  });

  it('renders hostile text from the invoice as inert text', async () => {
    const evil = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
    generateSession();
    const created = await buildInvoiceLink({ ...BASE_FORM, token: 'native', tokenAmount: '0.1', lineItems: [{ description: evil, quantity: '1', unitPrice: '1.00' }], memo: evil }, 'https://app.test/', NOW);
    openWith(created.fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await screen.findByRole('heading', { name: 'Review payment' });
    expect(document.querySelector('main img')).toBeNull();
    expect(document.querySelector('main script')).toBeNull();
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
    expect(screen.getAllByText(evil).length).toBe(2);
  });

  it('fails closed on a tampered fragment (corrupted encoding)', async () => {
    const { fragment } = await makeParsed();
    const body = fragment.slice('#gpi=v1.'.length);
    const mid = Math.floor(body.length / 2);
    const tampered = `#gpi=v1.${body.slice(0, mid)}${body[mid] === 'A' ? 'B' : 'A'}${body.slice(mid + 1)}`;
    openWith(tampered, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    expect((await screen.findByText('Invoice rejected')).textContent).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Review payment' })).toBeNull();
    expect(window.location.hash).toBe('');
  });

  it('treats a re-signed-less edit as an INVALID signature hard stop', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const json = new TextDecoder().decode(decodeBase64Url(fragment.slice('#gpi=v1.'.length)));
    const edited = json.replace('Consulting', 'Consultinh');
    expect(edited).not.toBe(json);
    const forged = `#gpi=v1.${encodeBase64Url(new TextEncoder().encode(edited))}`;
    const parsed = await parseFragment(forged);
    expect(parsed.trust).toBe('invalid-signature');
    const user = openWith(forged, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    expect((await screen.findAllByText(/signature is INVALID/)).length).toBeGreaterThan(0);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
    void user;
  });

  it('fails closed with a rejection, not a blank page, for a validly signed link whose expiry is 2^53-1 (G1-01)', async () => {
    // Signed by hand: the seller's own key signs a hostile invoice the schema used to accept.
    const { parsed } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const hostile: Invoice = { ...parsed.invoice, expiresAt: Number.MAX_SAFE_INTEGER };
    const digest = keccak_256(concatBytes(utf8ToBytes(SIGNING_DOMAIN), utf8ToBytes(canonicalize(hostile))));
    const sig = withSessionSecrets((secrets) => bytesToHex(secp256k1.sign(digest, secrets.signingKey, { prehash: false, lowS: true })));
    const fragment = `#gpi=v1.${encodeBase64Url(utf8ToBytes(canonicalize({ alg: 'none', inv: hostile, sig })))}`;
    openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    expect(await screen.findByText('Invoice rejected')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('not valid and was rejected');
    expect(screen.getByRole('alert').textContent).not.toContain('expiresAt');
    expect(screen.getByRole('heading', { name: 'Pay an invoice' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Review payment' })).toBeNull();
  });

  it('shows a fixed token amount as the total, the fiat figure as the seller’s unchecked statement, and warns on a mismatch (L2-F4)', async () => {
    const { fragment } = await makeParsed({ tokenAmount: '1000', lineItems: [{ description: 'Consulting', quantity: '1', unitPrice: '10.00' }] });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await screen.findByText('Seller receives (net)');
    const row = (label: string): string | null | undefined => screen.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent;
    expect(row('Invoice total')).toBe('1000 USDC (fixed token amount)');
    expect(row('Seller-stated fiat total')).toBe('USD 10.00 (not converted or checked by this app)');
    expect(screen.getByText('Check the amount')).toBeTruthy();
    expect(screen.getByText(/fixed amount of 1000 USDC differs by more than 1 % from the seller-stated total of USD 10\.00/)).toBeTruthy();
    // A warning only: nothing blocks the payment.
    expect(screen.queryByText('This payment cannot proceed')).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(false);
    // The printed bill names the same amount due.
    window.print = vi.fn();
    await user.click(screen.getByRole('button', { name: 'Print bill' }));
    const bill = screen.getByTestId('printable-bill');
    expect(within(bill).getByText('Amount due', { selector: 'dt' }).nextElementSibling?.textContent).toBe('1000 USDC');
    expect(within(bill).queryByText('Total', { selector: 'dt' })).toBeNull();
  });

  it('labels the fiat figure of a fixed-token invoice as unchecked, without a warning when it matches the stablecoin amount', async () => {
    const { fragment } = await makeParsed();
    openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await screen.findByText('Seller receives (net)');
    expect(screen.getByText('Seller-stated fiat total', { selector: 'dt' }).nextElementSibling?.textContent).toMatch(/^USD 100\.00 \(not converted or checked/);
    expect(screen.getByText('Invoice total', { selector: 'dt' }).nextElementSibling?.textContent).toBe('100 USDC (fixed token amount)');
    expect(screen.queryByText('Check the amount')).toBeNull();
  });

  it('shows the fixed amount of a token off the allowlist in base units with its address, not scaled by assumed decimals (B2-R3)', async () => {
    // Signed by hand: the Create page offers allowlisted tokens only.
    const { parsed } = await makeParsed();
    const unlisted = `0x${'ab'.repeat(20)}`;
    const inv: Invoice = { ...parsed.invoice, token: unlisted, amountPolicy: { mode: 'fixed_token', tokenAmount: '1000000' } };
    const digest = keccak_256(concatBytes(utf8ToBytes(SIGNING_DOMAIN), utf8ToBytes(canonicalize(inv))));
    const sig = withSessionSecrets((secrets) => bytesToHex(secp256k1.sign(digest, secrets.signingKey, { prehash: false, lowS: true })));
    const fragment = `#gpi=v1.${encodeBase64Url(utf8ToBytes(canonicalize({ alg: 'none', inv, sig })))}`;
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    expect(await screen.findByText('This token is not on the allowlist for this chain.')).toBeTruthy();
    const amount = `1000000 base units of token ${unlisted}`;
    const row = (label: string): string | null | undefined => screen.getByText(label, { selector: 'dt' }).nextElementSibling?.textContent;
    expect(row('Invoice total')).toBe(`${amount} (fixed token amount)`);
    expect(row('Pricing')).toBe(`Fixed: ${amount}`);
    window.print = vi.fn();
    await user.click(screen.getByRole('button', { name: 'Print bill' }));
    const bill = screen.getByTestId('printable-bill');
    expect(within(bill).getByText('Amount due', { selector: 'dt' }).nextElementSibling?.textContent).toBe(amount);
    expect(within(bill).getByText('Pay with', { selector: 'dt' }).nextElementSibling?.textContent).toBe(unlisted);
  });

  it('rejects an oversized fragment', async () => {
    openWith(`#gpi=v1.${'A'.repeat(30_000)}`, makeServices());
    expect((await screen.findByRole('alert')).textContent).toMatch(/16 KiB/);
  });

  it('rejects non-invoice hashes silently and accepts pasted links', async () => {
    const { link } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    setHash('#something-else');
    const user = userEvent.setup();
    renderApp(makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Pay' }));
    expect(screen.getByRole('heading', { name: 'Pay an invoice' })).toBeTruthy();
    const box = screen.getByLabelText('Paste an invoice link');
    await user.type(box, 'https://app.test/nothing here');
    await user.click(screen.getByRole('button', { name: 'Read invoice' }));
    expect(screen.getByRole('alert').textContent).toMatch(/not a GhostPay v1/);
    await user.clear(box);
    await user.click(box);
    await user.paste(link);
    await user.click(screen.getByRole('button', { name: 'Read invoice' }));
    expect(await screen.findByRole('heading', { name: 'Review payment' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Forget this invoice' }));
    expect(screen.getByRole('heading', { name: 'Pay an invoice' })).toBeTruthy();
  });

  it('reacts to a link pasted into the address bar while the app is open', async () => {
    renderApp(makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    act(() => {
      setHash(fragment);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByRole('heading', { name: 'Review payment' })).toBeTruthy();
    expect(window.location.hash).toBe('');
  });

  it('blocks expired invoices', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc(), nowMs: () => (NOW + 48 * 3600) * 1000 }));
    expect(await screen.findByText('This invoice has expired.')).toBeTruthy();
  });

  it('allows verifying a matching seller receipt on an expired signature-valid invoice while keeping payment blocked', async () => {
    const { parsed, fragment } = await makeParsed();
    const fields = {
      invoiceDigest: `0x${bytesToHex(invoiceDigest(parsed.invoice))}`,
      chainId: parsed.invoice.chainId,
      txHash: `0x${'a'.repeat(64)}`,
      stealthAddress: `0x${'b'.repeat(40)}`,
      asset: parsed.invoice.token,
      amountMinorUnits: '99750000',
      issuedAt: NOW,
    };
    const matching = withSessionSecrets((secrets) => signReceipt(fields, secrets.signingKey));
    const wrongDigest = withSessionSecrets((secrets) => signReceipt({ ...fields, invoiceDigest: `0x${'e'.repeat(64)}` }, secrets.signingKey));
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc(), nowMs: () => (NOW + 48 * 3600) * 1000 }));
    expect(await screen.findByText('This invoice has expired.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Prepare|Approve|Send payment/i })).toBeNull();
    const continueBtn = screen.queryByRole('button', { name: 'Continue' });
    if (continueBtn !== null) expect((continueBtn as HTMLButtonElement).disabled).toBe(true);

    await user.click(screen.getByLabelText('I consent to opening private receipt details on this screen.'));
    const upload = screen.getByLabelText('Signed seller receipt JSON');
    await user.upload(upload, new File([receiptJson(wrongDigest)], 'wrong.json', { type: 'application/json' }));
    await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
    expect(await screen.findByText('Receipt not accepted')).toBeTruthy();

    await user.upload(upload, new File([receiptJson(matching)], 'matching.json', { type: 'application/json' }));
    await user.click(screen.getByRole('button', { name: 'Check receipt against this invoice' }));
    expect(await screen.findByText('Receipt matches this invoice')).toBeTruthy();
    expect(screen.getByText(/The signature matches the valid invoice-signing key/)).toBeTruthy();
  });

  it('does not allow seller receipt verification on an expired invoice with an invalid signature', async () => {
    const { fragment } = await makeParsed();
    const dot = fragment.indexOf('.');
    const env = JSON.parse(new TextDecoder().decode(decodeBase64Url(fragment.slice(dot + 1)))) as { sig: string; [k: string]: unknown };
    env.sig = `${env.sig.slice(0, -1)}${env.sig.endsWith('a') ? 'b' : 'a'}`;
    const tampered = `${fragment.slice(0, dot + 1)}${encodeBase64Url(utf8ToBytes(canonicalize(env)))}`;
    openWith(tampered, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc(), nowMs: () => (NOW + 48 * 3600) * 1000 }));
    expect(await screen.findByText('This invoice has expired.')).toBeTruthy();
    expect(screen.queryByLabelText('Signed seller receipt JSON')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check receipt against this invoice' })).toBeNull();
  });

  it('shows the no-feed message for fiat-priced invoices', async () => {
    // OP Sepolia has no registered feed (Base Sepolia gained ETH/USD and USDC/USD from the saved Chainlink evidence).
    const { fragment } = await makeParsed({ amountMode: 'fiat_quote', chainId: 11155420, token: '0x5fd84259d66cd46123540766be93dfe6d43130d7' });
    const rpc = mockRpc(11155420, () => '0x');
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '11155420': 'https://rpc.test' } }));
    openWith(fragment, makeServices({ loadManifest: loaded(11155420), createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    expect(await screen.findByText(/No price feed is configured for USDC\/USD/)).toBeTruthy();
  });
});

describe('Pay: sending', () => {
  it('shows the connected wallet chain ID ungrouped', async () => {
    const wallet = new MockWallet();
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = openWith(fragment, makeServices({
      loadManifest: loaded(84532),
      createRpc: readBackRpc(),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    expect(await screen.findByText(/chain 84532\b/)).toBeTruthy();
    expect(screen.queryByText(/84,532/)).toBeNull();
  });

  async function toPrepared(wallet: MockWallet, services: Services): Promise<ReturnType<typeof userEvent.setup>> {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = openWith(fragment, { ...services, discoverWallets: () => Promise.resolve([walletInfo(wallet)]) });
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    return user;
  }

  it('discards a deferred preparation when the opened invoice changes', async () => {
    const first = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const second = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    let releasePreparation!: () => void;
    const preparationGate = new Promise<void>((resolve) => { releasePreparation = resolve; });
    const originalPrepare = payExec.preparePayment;
    const prepareSpy = vi.spyOn(payExec, 'preparePayment').mockImplementation(async (...args) => {
      const built = await originalPrepare(...args);
      await preparationGate;
      return built;
    });
    const wallet = new MockWallet();
    try {
      const user = openWith(first.fragment, makeServices({
        loadManifest: loaded(84532),
        createRpc: readBackRpc(),
        discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
      }));
      await user.click(await screen.findByRole('button', { name: 'Continue' }));
      await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
      await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
      await waitFor(() => { expect(prepareSpy).toHaveBeenCalled(); });
      window.history.replaceState(null, '', `/${second.fragment}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await screen.findByText('Seller receives (net)');
      act(() => { releasePreparation(); });
      await waitFor(() => { expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull(); });
      expect(wallet.calls.some((call) => call.method === 'eth_sendTransaction')).toBe(false);
    } finally {
      prepareSpy.mockRestore();
      releasePreparation();
    }
  });

  it('shows decoded calldata, sends only after the explicit click, and reports an unverified result honestly (the RPC cannot see the transaction yet)', async () => {
    const wallet = new MockWallet();
    const user = await toPrepared(wallet, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
    expect(screen.getByText('payNative')).toBeTruthy();
    expect(screen.getByText('One-time destination')).toBeTruthy();
    expect(screen.getByText(new RegExp(`to ${FAKE_FEE_RECIPIENT}`))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    expect(await screen.findByRole('heading', { name: 'Submitted' })).toBeTruthy();
    expect(wallet.sent?.['to']).toBe(FAKE_ROUTER);
    expect(screen.getByText(/Your RPC does not show the transaction yet/)).toBeTruthy();
    expect(screen.getByText(/not yet confirmed/)).toBeTruthy();
    // Account access and the payment were each shown and approved before reaching the wallet.
    expect(disclosures.methods).toEqual(['eth_requestAccounts', 'eth_sendTransaction']);
  });

  it.each(['verified', 'pending'] as const)('retains a %s submission when notifying the embedding page fails', async (state) => {
    const wallet = new MockWallet();
    const notify = vi.spyOn(embedHost, 'notifyEmbedDone').mockImplementation(() => { throw new Error('parent postMessage failed'); });
    try {
      const createRpc = state === 'verified' ? () => Promise.resolve(withManifestChain(chainSeeing(wallet))) : readBackRpc();
      const user = await toPrepared(wallet, makeServices({ loadManifest: loaded(84532), createRpc }));
      await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
      await screen.findByRole('heading', { name: 'Submitted' });
      const hash = `0x${'9'.repeat(64)}`;
      expect(notify).toHaveBeenCalledWith({ status: 'submitted', chainId: 84532, txHash: hash });
      expect(document.body.textContent).toContain(hash);
      expect(screen.queryByRole('button', { name: 'Send payment in my wallet' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Download local receipt' })).toBeTruthy();
      expect(screen.getByText(state === 'verified' ? /included in block 100/ : /not yet confirmed/)).toBeTruthy();
      expect(document.body.textContent).not.toContain('parent postMessage failed');
      expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
    } finally { notify.mockRestore(); }
  });

  it('verifies on the user RPC when one is configured and offers a local receipt', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const wallet = new MockWallet();
    const rpc = chainSeeing(wallet);
    const user = await toPrepared(wallet, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    expect(await screen.findByText(/Independently verified on your RPC/)).toBeTruthy();
    expect(screen.getByText(/included in block 100/)).toBeTruthy();
    const download = vi.fn();
    URL.createObjectURL = (): string => 'blob:x';
    URL.revokeObjectURL = (): void => undefined;
    HTMLAnchorElement.prototype.click = download;
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    await user.click(screen.getByRole('button', { name: 'Download local receipt' }));
    expect(download).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Download local receipt' }));
    expect(download).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('proof-disclaimer').textContent).toMatch(/not independent proof of payment/i);
    await user.click(screen.getByRole('button', { name: 'Show proof QR' }));
    expect(document.querySelector('[data-qr-kind="proof"], [data-qr-kind="caution"]')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Copy proof JSON' })).toBeTruthy();
    // The printable bill is part of the review page and carries the bearer-link warning for a non-passphrase link.
    const printSpy = vi.fn();
    window.print = printSpy;
    await user.click(screen.getByRole('button', { name: 'Print bill' }));
    expect(printSpy).toHaveBeenCalledOnce();
    expect(screen.getByTestId('bearer-warning').textContent).toMatch(/anyone who sees this paper/i);
  });

  it.each(['0x0', '0x1'])('keeps an unmatched receipt with status %s unverified in the review and proof', async (receiptStatus) => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const wallet = new MockWallet();
    // The RPC has a receipt for the hash but never returns the transaction itself.
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_getTransactionByHash') return null;
      if (method === 'eth_getBlockByNumber') return checkoutBlock(params[0]);
      if (method === 'eth_getTransactionReceipt') return checkoutReceipt(params[0], wallet.sent, receiptStatus);
      if (method === 'eth_gasPrice') return '0x3b9aca00';
      throw new Error(`unexpected ${method}`);
    });
    const user = await toPrepared(wallet, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    expect(await screen.findByRole('heading', { name: 'Submitted' })).toBeTruthy();
    expect(screen.getByText(/did not return the transaction itself, so it could not be compared with the preview/)).toBeTruthy();
    expect(screen.getByText(/Status: unverified/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/included in block|Independently verified|Nothing was paid/);
    await user.click(screen.getByRole('button', { name: 'Show proof QR' }));
    expect(document.querySelector('[data-qr-kind="caution"]')).not.toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>('Proof of payment text').value).toContain('"status": "unconfirmed"');
  });

  it('REFUSES (shows an error, not success) when the wallet mutates the transaction', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const wallet = new MockWallet({ mutateTx: (tx) => ({ ...tx, value: '0x1' }) });
    const rpc = chainSeeing(wallet);
    const user = await toPrepared(wallet, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/differs from the preview \(value\)/);
    expect(screen.queryByRole('heading', { name: 'Submitted' })).toBeNull();
  });

  it('REFUSES a wallet that lies about its accounts or chain', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    for (const [opts, re] of [
      [{ lieAboutAccounts: true }, /inconsistent accounts/],
      [{ lieAboutChain: true }, /contradictory chain ids/],
    ] as const) {
      const wallet = new MockWallet(opts);
      withRpcSetting();
      setHash(fragment);
      const view = renderApp(makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc(), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
      const user = userEvent.setup();
      await user.click(await screen.findByRole('button', { name: 'Continue' }));
      await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
      expect((await screen.findByRole('alert')).textContent).toMatch(re);
      expect(screen.queryByRole('button', { name: 'Prepare payment' })).toBeNull();
      view.unmount();
      clearSession();
    }
  });

  it('directs checkout back to the original private invoice link when no wallet is found', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    const guidance = await screen.findByText(/No browser wallet found/);
    expect(window.location.hash).toBe('');
    expect(guidance.textContent).toBe('No browser wallet found. Unlock a wallet you trust and try again. For checkout, reopen the original private invoice link.');
    // Checkout has an invoice link to move, so its notice also says what another browser exposes.
    const elsewhere = within(guidance.closest<HTMLElement>('.notice') ?? document.body).getByText(/If you open it in another browser/);
    expect(elsewhere.textContent).toBe('If you open it in another browser, that browser connects on its own and can show your network address to the sites and RPC providers it contacts, unless it uses Tor or another network path you trust. The link carries the invoice, and may carry the key to its private fields, so move it only over a private channel.');
  });

  it('keeps a rejected wallet handoff guarded even after dismissing the visible attempt', async () => {
    const wallet = new MockWallet({ rejectSend: true });
    const user = await toPrepared(wallet, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/rejected the request/);
    expect(screen.getByRole('button', { name: 'Send payment in my wallet' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/previous wallet attempt/);
    expect(screen.getByRole('alert').textContent).toContain('If you still need to pay, ask the seller for a new invoice.');
    expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      await user.click(screen.getByRole('button', { name: 'Clear this attempt after checking my wallet' }));
      await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
      expect((await screen.findByRole('alert')).textContent).toMatch(/previous wallet attempt/);
      expect(screen.getByRole('alert').textContent).toContain('If you still need to pay, ask the seller for a new invoice.');
      expect(wallet.calls.filter((call) => call.method === 'eth_sendTransaction')).toHaveLength(1);
    } finally { confirm.mockRestore(); }
  });
});

describe('Pay: optional delay (Feature 6) and gas buffer (Feature 1)', () => {
  it('delay: nothing is signed while waiting, can be cancelled, or skipped with "send now"', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ delayMinSec: 60, delayMaxSec: 60 }));
    const wallet = new MockWallet();
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc(), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByLabelText(/Wait a random time first/));
    await user.click(screen.getByRole('button', { name: 'Start the delay' }));
    expect(await screen.findByText('Scheduled locally. Nothing has been signed or broadcast.')).toBeTruthy();
    expect(screen.getByText(/Time left: /)).toBeTruthy();
    expect(wallet.calls).toEqual([]);
    expect(screen.queryByRole('button', { name: /Connect/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Start the delay' })).toBeTruthy();
    expect(wallet.calls).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Start the delay' }));
    await user.click(await screen.findByRole('button', { name: 'Send now' }));
    expect(await screen.findByRole('button', { name: /Connect Mock Wallet/ })).toBeTruthy();
    expect(wallet.calls).toEqual([]);
  });

  it('delay: revalidates at the due time and stops if the invoice expired while waiting', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ delayMinSec: 60, delayMaxSec: 60 }));
    let clock = NOW * 1000;
    const wallet = new MockWallet();
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc(), nowMs: () => clock, discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByLabelText(/Wait a random time first/));
    await user.click(screen.getByRole('button', { name: 'Start the delay' }));
    await screen.findByText('Scheduled locally. Nothing has been signed or broadcast.');
    clock = (NOW + 48 * 3600) * 1000;
    await user.click(screen.getByRole('button', { name: 'Send now' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/expired while waiting/);
    expect(screen.queryByRole('button', { name: /Connect/ })).toBeNull();
    expect(wallet.calls).toEqual([]);
  });

  it('delay: becomes ready by itself after the (zero) interval', async () => {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ delayMinSec: 0, delayMaxSec: 0 }));
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc(), discoverWallets: () => Promise.resolve([walletInfo(new MockWallet())]) }));
    await user.click(await screen.findByLabelText(/Wait a random time first/));
    await user.click(screen.getByRole('button', { name: 'Start the delay' }));
    expect(await screen.findByRole('button', { name: /Connect Mock Wallet/ }, { timeout: 4000 })).toBeTruthy();
  });

  it('gas buffer: default off; enabling shows the native amount and the public-linkage notice; needs an RPC', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainSeeing(wallet);
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    const box = await screen.findByLabelText<HTMLInputElement>(/Add a gas buffer/);
    expect(box.checked).toBe(false);
    await user.click(box);
    expect(await screen.findByText(/This publicly links your payment, the one-time address and the buffer/)).toBeTruthy();
    expect(screen.getByText(/Extra 0\.00024 ETH \(native, not USDC\)/)).toBeTruthy();
    expect(screen.getByText('Public linkage')).toBeTruthy();
  });

  it('gas buffer without an RPC explains what is missing', async () => {
    const { fragment } = await makeParsed();
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }), { noRpcSetting: true });
    await user.click(await screen.findByLabelText(/Add a gas buffer/));
    expect((await screen.findAllByRole('alert')).map((a) => a.textContent).join(' ')).toMatch(/needs an RPC/);
  });

  it('v2 invoice whose seller declines buffers offers none (ADR-0023)', async () => {
    const { fragment } = await makeParsed({ bufferPolicy: { accepted: false, maxWei: '0', minWei: '0', refund: 'none' } });
    openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    expect(await screen.findByText('The seller does not accept a gas buffer for this invoice.')).toBeTruthy();
    expect(screen.queryByLabelText(/Add a gas buffer/)).toBeNull();
  });

  it('v2 invoice with a seller minimum raises a smaller estimate to it and says so (ADR-0023)', async () => {
    const { fragment } = await makeParsed({ bufferPolicy: { accepted: true, maxWei: '1000000000000000', minWei: '500000000000000', refund: 'none' } });
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = chainSeeing(wallet);
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.click(await screen.findByLabelText(/Add a gas buffer/));
    const notice = await screen.findByText(/Extra 0\.0005 ETH/);
    expect(notice.textContent).toMatch(/Raised to the seller's minimum/);
    expect(notice.textContent).toMatch(/never refunded/);
  });

  it('native invoices offer no gas buffer', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: readBackRpc() }));
    await screen.findByRole('heading', { name: 'Review payment' });
    expect(screen.queryByLabelText(/Add a gas buffer/)).toBeNull();
  });

  it('ERC-20 flow with a buffer: previews the exact approval, then approves and sends', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = bufferApprovalChain(wallet);
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByLabelText(/Add a gas buffer/));
    await screen.findByText(/Extra 0\.00024 ETH/);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText('payERC20WithBuffer')).toBeTruthy();
    expect(screen.getByText(/gas buffer, public/)).toBeTruthy();
    expect(screen.getByText('Exact amount requested').parentElement?.textContent).toContain('100 USDC');
    await user.click(screen.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' }));
    await waitFor(() => { expect(screen.getByRole('heading', { name: 'Submitted' })).toBeTruthy(); }, { timeout: 5000 });
    expect(wallet.sent?.['to']).toBe(FAKE_ROUTER);
    expect(rpc.calls.some((c) => c.method === 'eth_estimateGas')).toBe(true);
    // The exact approval and the payment are separate wallet requests, each disclosed first.
    const approval = wallet.calls.find((c) => c.method === 'eth_sendTransaction')?.params as [{ data: string }];
    expect(approval[0].data).toBe(buildApproveTx(USDC_84532, FAKE_ROUTER, 100_000_000n).data);
    expect(disclosures.methods).toEqual(['eth_requestAccounts', 'eth_sendTransaction', 'eth_sendTransaction']);
  });

  it('permit token whose permit domain cannot be verified falls back to the exact approval path without a signature prompt (spec 04)', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const base = chainSeeing(wallet);
    // Every eth_call answers with an allowance word: name() cannot decode, so the permit domain is unverifiable.
    const rpc = mockRpc(84532, (method, params) => (method === 'eth_call' ? `0x${'0'.repeat(64)}` : base.request(method, params)));
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText('payERC20')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' })).toBeTruthy();
    expect(wallet.calls.some((c) => c.method === 'eth_signTypedData_v4')).toBe(false);
  });

  it.each([
    { stage: 'initial classification', goodReads: 0, signatures: 0 },
    { stage: 'typed data preparation', goodReads: 1, signatures: 0 },
    { stage: 'after disclosure', goodReads: 2, signatures: 0 },
    { stage: 'post-sign check', goodReads: 3, signatures: 1 },
    { stage: 'canonical throughout', goodReads: Infinity, signatures: 1 },
  ])('ERC-2612 nonce at checkout: $stage', async ({ stage, goodReads, signatures }) => {
    const { fragment } = await makeParsed();
    const usdc = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
    const payer = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
    const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: usdc } as const;
    const amount = 100_000_000n;
    const signature = await payer.signTypedData({
      domain, types: PERMIT_TYPES, primaryType: 'Permit',
      message: { owner: payer.address, spender: FAKE_ROUTER, value: amount, nonce: 0n, deadline: BigInt(NOW + 20 * 60) },
    });
    const wallet = new MockWallet({ account: payer.address, typedDataSignature: signature });
    const base = chainSeeing(wallet);
    const zeroWord = `0x${'0'.repeat(64)}`;
    let nonceReads = 0;
    const rpc = mockRpc(84532, (method, params) => {
      if (method !== 'eth_call') return base.request(method, params);
      const { data } = params[0] as { data: string };
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x3644e515')) return eip712DomainSeparator(domain);
      if (data.startsWith('0x7ecebe00')) return ++nonceReads <= goodReads ? zeroWord : '0x00';
      if (data.startsWith('0xd505accf')) return '0x';
      if (data.startsWith('0xdd62ed3e') && String(wallet.sent?.['to']).toLowerCase() === usdc.toLowerCase()) return `0x${amount.toString(16).padStart(64, '0')}`;
      return zeroWord;
    });
    const user = openWith(fragment, makeServices({
      loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    const transactions = () => wallet.calls.filter((call) => call.method === 'eth_sendTransaction')
      .map((call) => (call.params as [{ to: string; data: string }])[0]);
    const fallback = stage === 'initial classification';
    const ready = fallback || stage === 'canonical throughout';
    if (ready) {
      await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
      expect(screen.getByText(fallback ? 'payERC20' : 'payERC20WithPermit')).toBeTruthy();
    } else {
      await screen.findByText('Your RPC returned an unexpected result.');
      expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Approve exactly, then send payment in my wallet' })).toBeNull();
    }
    expect(nonceReads).toBeGreaterThan(0);
    expect(wallet.calls.filter((call) => call.method === 'eth_signTypedData_v4')).toHaveLength(signatures);
    expect(transactions()).toEqual([]);
    const priorDisclosures = signatures === 0 && stage !== 'after disclosure' ? ['eth_requestAccounts'] : ['eth_requestAccounts', 'eth_signTypedData_v4'];
    expect(disclosures.methods).toEqual(priorDisclosures);
    if (!ready) return;
    if (fallback) expect(screen.getByText('Exact amount requested').parentElement?.textContent).toContain('100 USDC');
    await user.click(screen.getByRole('button', { name: fallback ? 'Approve exactly, then send payment in my wallet' : 'Send payment in my wallet' }));
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    expect(wallet.calls.filter((call) => call.method === 'eth_signTypedData_v4')).toHaveLength(signatures);
    const sent = transactions();
    if (fallback) expect(sent[0]?.data).toBe(buildApproveTx(usdc, FAKE_ROUTER, amount).data);
    expect(sent.map((tx) => tx.to.toLowerCase())).toEqual(fallback ? [usdc.toLowerCase(), FAKE_ROUTER.toLowerCase()] : [FAKE_ROUTER.toLowerCase()]);
    expect(disclosures.methods).toEqual([...priorDisclosures, ...sent.map(() => 'eth_sendTransaction')]);
  });

  it('drops stale permit preview on send-time nonce change and requires explicit Prepare + separate approval disclosures', async () => {
    const { fragment } = await makeParsed();
    const usdc = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
    const payer = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
    const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: usdc } as const;
    const amount = 100_000_000n;
    const sig = await payer.signTypedData({
      domain, types: PERMIT_TYPES, primaryType: 'Permit',
      message: { owner: payer.address, spender: FAKE_ROUTER, value: amount, nonce: 0n, deadline: BigInt(NOW + 20 * 60) },
    });
    const wallet = new MockWallet({ account: payer.address, typedDataSignature: sig });
    const base = chainSeeing(wallet);
    let currentNonce = 0n;
    const rpc = mockRpc(84532, (method, params) => {
      if (method !== 'eth_call') return base.request(method, params);
      const { data } = params[0] as { data: string };
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x3644e515')) return eip712DomainSeparator(domain);
      if (data.startsWith('0x7ecebe00')) return `0x${currentNonce.toString(16).padStart(64, '0')}`;
      if (data.startsWith('0xd505accf')) return '0x';
      if (data.startsWith('0xdd62ed3e') && String(wallet.sent?.['to']).toLowerCase() === usdc.toLowerCase()) return `0x${amount.toString(16).padStart(64, '0')}`;
      return `0x${'0'.repeat(64)}`;
    });
    const user = openWith(fragment, makeServices({
      loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)),
      discoverWallets: () => Promise.resolve([walletInfo(wallet)]),
    }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText('payERC20WithPermit')).toBeTruthy();

    // Nonce advances on-chain before Send is clicked; allowance remains 0.
    currentNonce = 1n;
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    await waitFor(() => { expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull(); });
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(0);
    expect(screen.getAllByRole('alert').map((a) => a.textContent ?? '').join(' ')).toMatch(/nonce|permit/i);

    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText('payERC20')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' }));
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    expect(disclosures.methods).toEqual(['eth_requestAccounts', 'eth_signTypedData_v4', 'eth_sendTransaction', 'eth_sendTransaction']);
  });

  it('a signed permit the token rejects is explained, nothing is sent, and the next Prepare uses an exact approval (spec 04)', async () => {
    const { fragment } = await makeParsed();
    const payer = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
    const usdc = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
    const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: usdc } as const;
    const sig = await payer.signTypedData({ domain, types: PERMIT_TYPES, primaryType: 'Permit', message: { owner: payer.address, spender: FAKE_ROUTER, value: 100_000_000n, nonce: 0n, deadline: BigInt(NOW + 20 * 60) } });
    const wallet = new MockWallet({ account: payer.address, typedDataSignature: sig });
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const base = chainSeeing(wallet);
    const rpc = mockRpc(84532, (method, params) => {
      if (method !== 'eth_call') return base.request(method, params);
      const data = (params[0] as { data: string }).data;
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x3644e515')) return eip712DomainSeparator(domain);
      if (data.startsWith('0xd505accf')) throw new Error('execution reverted'); // token refuses the permit
      return `0x${'0'.repeat(64)}`; // allowance 0, nonces 0
    });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    expect((await screen.findAllByRole('alert', {}, { timeout: 5000 })).map((a) => a.textContent).join(' ')).toMatch(/token rejected this permit signature/);
    expect(wallet.calls.filter((c) => c.method === 'eth_signTypedData_v4')).toHaveLength(1);
    expect(wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText('payERC20')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' })).toBeTruthy();
    expect(wallet.calls.filter((c) => c.method === 'eth_signTypedData_v4')).toHaveLength(1);
    // The permit signature was shown before the wallet was asked; nothing else was sent.
    expect(disclosures.methods).toEqual(['eth_requestAccounts', 'eth_signTypedData_v4']);
  });

  it('permit token with enough allowance already skips the permit signature (spec 04 already_allowed)', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const base = chainSeeing(wallet);
    const rpc = mockRpc(84532, (method, params) => (method === 'eth_call' ? `0x${(10n ** 12n).toString(16).padStart(64, '0')}` : base.request(method, params)));
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText('payERC20')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve exactly, then send payment in my wallet' })).toBeNull();
    expect(wallet.calls.some((c) => c.method === 'eth_signTypedData_v4')).toBe(false);
  });

  it('ERC-20 flow with a buffer fails closed when the token transfer cannot be simulated (spec 13)', async () => {
    const { fragment } = await makeParsed();
    const wallet = new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const base = chainSeeing(wallet);
    const rpc = mockRpc(84532, (method, params) => {
      if (method === 'eth_call') return `0x${'0'.repeat(64)}`;
      if (method === 'eth_estimateGas') throw new Error('execution reverted');
      return base.request(method, params);
    });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByLabelText(/Add a gas buffer/));
    await screen.findByText(/default table value/);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByText(/could not be simulated/);
    expect(screen.queryByRole('heading', { name: 'Final check before your wallet' })).toBeNull();
    expect(wallet.sent).toBeUndefined();
  });
});

describe('Pay: validity is rechecked before the initial approval', () => {
  /** ERC-20 buffer flow (approval required) prepared at `startSeconds`; returns a clock setter and the wallet. */
  async function toPreparedBuffer(startSeconds: (expiresAt: number) => number, opts: {
    wallet?: MockWallet;
    beforeReceipt?: () => Promise<void>;
    externalAllowance?: () => bigint | undefined;
    around?: (client: ReturnType<typeof mockRpc>) => ReturnType<typeof mockRpc>;
  } = {}) {
    const { fragment, parsed } = await makeParsed();
    const wallet = opts.wallet ?? new MockWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const rpc = bufferApprovalChain(wallet, opts.beforeReceipt, opts.externalAllowance);
    const expiresAt = parsed.invoice.expiresAt;
    let clock = startSeconds(expiresAt) * 1000;
    const user = openWith(fragment, makeServices({ nowMs: () => clock, loadManifest: loaded(84532), createRpc: () => Promise.resolve((opts.around ?? ((c) => c))(withManifestChain(rpc) as ReturnType<typeof mockRpc>)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByLabelText(/Add a gas buffer/));
    await screen.findByText(/Extra 0\.00024 ETH/);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    return { user, wallet, setNow: (sec: number) => { clock = sec * 1000; }, expiresAt, invoice: parsed.invoice };
  }
  const approveButton = (): HTMLElement => screen.getByRole('button', { name: 'Approve exactly, then send payment in my wallet' });

  it('P1: an invoice that expired after prepare asks the wallet for nothing, not even the approval', async () => {
    const t = await toPreparedBuffer((e) => e - 30);
    t.setNow(t.expiresAt);
    await t.user.click(approveButton());
    await screen.findByText(/invoice has expired/);
    expect(t.wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });
  it('P2: a buffer quote past its 60 s TTL asks the wallet for nothing, not even the approval', async () => {
    const t = await toPreparedBuffer(() => NOW);
    t.setNow(NOW + 61);
    await t.user.click(approveButton());
    await screen.findByText(/gas buffer quote expired/);
    expect(t.wallet.calls.some((c) => c.method === 'eth_sendTransaction')).toBe(false);
  });

  it.each(['invoice', 'buffer'] as const)('keeps the confirmed approval and hash when the %s expires before payment', async (expiry) => {
    let releaseSend: (() => void) | undefined;
    class DeferredApprovalWallet extends MockWallet {
      public override async request(args: Parameters<MockWallet['request']>[0]): Promise<unknown> {
        const result = await super.request(args);
        if (args.method === 'eth_sendTransaction') await new Promise<void>((resolve) => { releaseSend = resolve; });
        return result;
      }
    }
    const wallet = new DeferredApprovalWallet();
    const t = await toPreparedBuffer((expiresAt) => expiry === 'invoice' ? expiresAt - 30 : NOW, { wallet });
    await t.user.click(approveButton());
    await waitFor(() => expect(releaseSend).toBeDefined());
    t.setNow(expiry === 'invoice' ? t.expiresAt : NOW + 61);
    act(() => { releaseSend?.(); });
    await screen.findByText(/approval was confirmed.*but no payment was sent/i);
    expect(document.body.textContent).toMatch(/no payment was sent/i);
    expect(document.body.textContent).toContain(`0x${'9'.repeat(64)}`);
    expect(document.body.textContent).not.toMatch(/Nothing was sent/i);
    expect(screen.queryByText('Token approval needed first')).toBeNull();
    if (expiry === 'invoice') {
      // An expired invoice cannot be prepared again: the confirmed approval stays revocable in place.
      expect(screen.getByRole('button', { name: 'Revoke approval' })).toBeTruthy();
      await t.user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
      await screen.findByText(/approval was confirmed.*but no payment was sent/i);
      expect(screen.getByText('Token approval confirmed')).toBeTruthy();
      expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
      return;
    }
    // Bug hunt #4: a stale buffer drops the stale build (no Send of it remains) and offers preparing again. The
    // confirmed approval stays revocable meanwhile.
    expect(screen.queryByRole('button', { name: 'Send payment in my wallet' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Revoke approval' })).toBeTruthy();
    const again = screen.queryByRole('button', { name: 'Prepare payment' }) ?? screen.getByRole('button', { name: 'Continue' });
    if (again.textContent === 'Continue') await t.user.click(again);
    await t.user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    // The confirmed approval is reused and still revocable; it is never requested again.
    expect(screen.getByRole('button', { name: 'Revoke approval' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send payment in my wallet' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Approve exactly/ })).toBeNull();
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('drops a chain check still running when a revoke is asked of the wallet', async () => {
    let releaseRevoke: (() => void) | undefined;
    class HeldRevokeWallet extends MockWallet {
      public override async request(args: Parameters<MockWallet['request']>[0]): Promise<unknown> {
        const result = await super.request(args);
        if (args.method === 'eth_sendTransaction' && this.calls.filter((c) => c.method === 'eth_sendTransaction').length === 2) {
          await new Promise<void>((resolve) => { releaseRevoke = resolve; });
        }
        return result;
      }
    }
    let holdCheck = false;
    const failCheck: (() => void)[] = [];
    const external: { allowance?: bigint } = {};
    const t = await toPreparedBuffer(() => NOW, {
      wallet: new HeldRevokeWallet(),
      beforeReceipt: () => { t.setNow(NOW + 61); return Promise.resolve(); },
      externalAllowance: () => external.allowance,
      around: (client) => ({ ...client, request: (method, params) => (holdCheck && method === 'eth_getCode'
        ? new Promise((_, reject) => { failCheck.push(() => { reject(new Error('timeout')); }); })
        : client.request(method, params)) }),
    });
    await t.user.click(approveButton());
    await screen.findByText(/approval was confirmed.*but no payment was sent/i);

    holdCheck = true;
    await t.user.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(failCheck.length).toBeGreaterThan(0));
    holdCheck = false;
    await t.user.click(screen.getByRole('button', { name: 'Revoke approval' }));
    await waitFor(() => expect(releaseRevoke).toBeDefined());
    await act(async () => { for (const fail of failCheck) fail(); await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(document.body.textContent).not.toMatch(/try again/i);
    // The revoke's outcome still reaches the page.
    external.allowance = 0n;
    act(() => { releaseRevoke?.(); });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(false), { timeout: 5000 });
    expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull();
  });

  it.each(['rpc error', 'manifest unavailable'] as const)(
    'keeps amounts and Revoke approval visible when Continue fails (%s) after an expired buffer',
    async (failure) => {
      let failContinue = false;
      const t = await toPreparedBuffer(() => NOW, {
        beforeReceipt: () => { t.setNow(NOW + 61); return Promise.resolve(); },
        around: (client) => ({
          ...client,
          request: (method, params) => {
            if (failContinue && failure === 'rpc error' && method === 'eth_getCode') {
              return Promise.reject(new Error('timeout'));
            }
            if (failContinue && failure === 'manifest unavailable' && method === 'eth_getCode') {
              return Promise.resolve('0x');
            }
            return client.request(method, params);
          },
        }),
      });
      await t.user.click(approveButton());
      await screen.findByText(/approval was confirmed.*but no payment was sent/i);

      failContinue = true;
      await t.user.click(screen.getByRole('button', { name: 'Continue' }));
      await screen.findByText(/can no longer be paid as reviewed/i, undefined, { timeout: 5000 });
      expect(screen.queryByRole('button', { name: 'Prepare payment' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Send payment in my wallet' })).toBeNull();
      expect(document.querySelector('dl.amounts')).not.toBeNull();
      const revokeBtn = screen.getByRole('button', { name: 'Revoke approval' });
      expect(revokeBtn).toBeTruthy();

      await t.user.click(revokeBtn);
      await waitFor(() => {
        expect(screen.getAllByText(/could not be read from your RPC|do not match the deployment manifest/i)).toHaveLength(2);
        expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Revoke approval' }).disabled).toBe(false);
      }, { timeout: 5000 });
      expect(t.wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);

      failContinue = false;
      await t.user.click(screen.getByRole('button', { name: 'Revoke approval' }));
      await waitFor(() => expect(t.wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(2), { timeout: 5000 });
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull(), { timeout: 5000 });
    },
  );

  it.each(['no payment', 'another tab requested payment', 'reconnect during journal read', 'unreadable journal', 'partial allowance'] as const)(
    're-prepares an expired buffer with a changed confirmed grant and %s', async (scenario) => {
      const external: { allowance?: bigint } = {};
      const t = await toPreparedBuffer(() => NOW, {
        beforeReceipt: () => { t.setNow(NOW + 61); return Promise.resolve(); },
        externalAllowance: () => external.allowance,
      });
      await t.user.click(approveButton());
      await screen.findByText(/approval was confirmed.*but no payment was sent/i);
      const hash = `0x${'9'.repeat(64)}`;
      expect(readAttempts()).toMatchObject([{ kind: 'approval', status: 'submitted', hash }]);

      external.allowance = scenario === 'partial allowance' ? 1n : 0n;
      if (scenario === 'another tab requested payment' || scenario === 'reconnect during journal read') {
        await withAttemptJournal(store => beginAttempt({
          key: paymentAttemptKey(84532, bytesToHex(invoiceDigest(t.invoice))),
          chainId: 84532, kind: 'payment', account: t.wallet.account,
        }, store));
      }
      if (scenario === 'unreadable journal') window.localStorage.setItem(ATTEMPT_JOURNAL_KEY, '{corrupt');
      const resume = screen.queryByRole('button', { name: 'Continue' });
      if (resume) await t.user.click(resume);
      const prepare = await screen.findByRole('button', { name: 'Prepare payment' });
      if (scenario === 'reconnect during journal read') {
        await navigator.locks.request(ATTEMPT_JOURNAL_LOCK, async () => {
          const requests = vi.spyOn(navigator.locks, 'request');
          try {
            await t.user.click(prepare);
            await waitFor(() => expect(requests.mock.calls.some(([key]) => key === ATTEMPT_JOURNAL_LOCK)).toBe(true));
            const blocked = await screen.findByRole<HTMLButtonElement>('button', { name: /Approve exactly/ });
            expect(blocked.disabled).toBe(true);
            expect(blocked.closest('.panel')?.textContent).toContain(hash);
            expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull();
            expect(document.body.textContent).not.toMatch(/ask the seller for a new invoice/i);
            act(() => {
              window.dispatchEvent(new Event('offline'));
              window.dispatchEvent(new Event('online'));
            });
          } finally { requests.mockRestore(); }
        });
      } else {
        await t.user.click(prepare);
      }
      const final = await screen.findByRole('heading', { name: 'Final check before your wallet' });
      expect(final.closest('.panel')?.textContent).toContain(hash);
      expect(screen.queryByRole('button', { name: 'Send payment in my wallet' })).toBeNull();
      if (scenario === 'partial allowance') {
        expect(screen.queryByRole('button', { name: /Approve exactly/ })).toBeNull();
        expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Revoke approval' }).disabled).toBe(false);
      } else {
        expect(screen.getByRole<HTMLButtonElement>('button', { name: /Approve exactly/ }).disabled).toBe(true);
        expect(screen.queryByRole('button', { name: 'Revoke approval' })).toBeNull();
        if (scenario === 'no payment') {
          await screen.findByText(/can no longer be paid as reviewed/i);
          expect(screen.getByText(/ask the seller for a new invoice/i)).toBeTruthy();
        } else {
          await screen.findByText(/unknown outcome and may already have been submitted/i);
          expect(document.body.textContent).not.toMatch(/no payment was sent|ask the seller for a new invoice/i);
        }
      }
      expect(t.wallet.calls.filter(c => c.method === 'eth_sendTransaction')).toHaveLength(1);
    },
  );

  it('keeps payment ambiguity when the wallet loses its payment response after confirmed approval', async () => {
    class LostPaymentResponseWallet extends MockWallet {
      public override async request(args: Parameters<MockWallet['request']>[0]): Promise<unknown> {
        const result = await super.request(args);
        if (args.method === 'eth_sendTransaction' && this.calls.filter((c) => c.method === 'eth_sendTransaction').length === 2) throw new Error('wallet disconnected after handoff');
        return result;
      }
    }
    const wallet = new LostPaymentResponseWallet();
    const t = await toPreparedBuffer(() => NOW, { wallet });
    await t.user.click(approveButton());
    await screen.findByText(/unknown outcome and may already have been submitted/i);
    expect(document.body.textContent).not.toMatch(/no payment was sent/i);
    expect(screen.getByText('Token approval confirmed')).toBeTruthy();
    t.setNow(NOW + 61);
    await t.user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    await screen.findByText(/gas buffer quote expired/i);
    expect(document.body.textContent).not.toMatch(/no payment was sent/i);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(2);
  });

  it('keeps the approval hash account-scoped when the invoice changes after broadcast but before confirmation', async () => {
    let releaseReceipt: (() => void) | undefined;
    const t = await toPreparedBuffer(() => NOW, {
      beforeReceipt: () => new Promise<void>((resolve) => { releaseReceipt = resolve; }),
    });
    await t.user.click(approveButton());
    await waitFor(() => expect(releaseReceipt).toBeDefined());
    const next = await makeParsed({ tokenAmount: '101' });
    act(() => {
      window.history.replaceState(null, '', `/${next.fragment}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await screen.findByRole('heading', { name: 'Review payment' });
    act(() => { releaseReceipt?.(); });
    const reference = `0x${'9'.repeat(64)}`;
    await waitFor(() => { expect(readAttempts()).toMatchObject([{ status: 'submitted', hash: reference, kind: 'approval', account: t.wallet.account }]); });
    expect(document.body.textContent).not.toContain(reference);
    expect(await screen.findByText(/A previous wallet request may already have been submitted/)).toBeTruthy();
    await t.user.selectOptions(screen.getByLabelText('Network for wallet history'), '84532');
    await t.user.click(screen.getByRole('button', { name: 'Find wallet for history' }));
    await t.user.click(await screen.findByRole('button', { name: 'Connect Mock Wallet' }));
    const shown = await screen.findByText(reference, { exact: true });
    expect(shown.closest('[role="status"], [role="alert"], [aria-live]')).toBeNull();
    expect(screen.queryByText('Token approval confirmed')).toBeNull();
    expect(t.wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  });
});

describe('Pay: manifest read-back and post-broadcast safety (WEB-APP-01, WEB-APP-02)', () => {
  async function toPreparedWith(wallet: MockWallet, rpc: ReturnType<typeof mockRpc>): Promise<ReturnType<typeof userEvent.setup>> {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    return user;
  }

  it('WEB-APP-02: after the wallet broadcast, a verification failure never re-enables Send and never says nothing was sent', async () => {
    const wallet = new MockWallet();
    const rpc = mockRpc(84532, (method) => {
      if (method === 'eth_chainId') return '0x14a34';
      if (method === 'eth_gasPrice') return '0x3b9aca00';
      throw new Error('HTTP 500');
    });
    const user = await toPreparedWith(wallet, rpc);
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    await screen.findByText(/already sent this transaction/);
    expect(screen.queryByRole('button', { name: 'Send payment in my wallet' })).toBeNull();
    expect(document.body.textContent).not.toContain('Nothing was sent');
    expect(document.body.textContent).toContain('9'.repeat(64));
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('WEB-APP-01: refuses to build a payment when the contracts on chain do not match the manifest', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const bad = withManifestChain(mockRpc(84532, () => '0x'), { feeRecipient: '0x00000000000000000000000000000000deadbeef' });
    openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(bad) }));
    expect(await screen.findByText(/do not match the deployment manifest/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
  });

  it('WEB-APP-01: without an RPC the manifest cannot be verified, so no payment is built', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    openWith(fragment, makeServices({ loadManifest: loaded(84532) }), { noRpcSetting: true });
    expect(await screen.findByText(/RPC for this chain is needed to verify/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
  });

  it('WEB-APP-01: shows the unsigned-dev banner', async () => {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    openWith(fragment, makeServices({ loadManifest: () => Promise.resolve({ status: 'loaded', manifest: backedManifest(84532), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST (test)' }) }));
    expect(await screen.findByText('UNSIGNED DEV MANIFEST (test)')).toBeTruthy();
  });
});

describe('Pay: a retry after a payment request with an unknown outcome never says nothing was sent (R05-1)', () => {
  /** Records the payment as handed to the wallet, then loses the response: the outcome is unknown. */
  class LostResponseWallet extends MockWallet {
    public override async request(args: Parameters<MockWallet['request']>[0]): Promise<unknown> {
      const result = await super.request(args);
      if (args.method === 'eth_sendTransaction') throw new Error('wallet disconnected after handoff');
      return result;
    }
  }
  const sendButton = (): HTMLElement => screen.getByRole('button', { name: 'Send payment in my wallet' });

  async function sendTwice(wallet: MockWallet, user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(sendButton());
    await screen.findByText(/unknown outcome and may already have been submitted/i);
    expect(document.body.textContent).not.toMatch(/Nothing was sent/i);
    // The retry is refused before the wallet is asked (the first payment was mined, so the dry run reverts).
    await user.click(sendButton());
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Send payment in my wallet' }).disabled).toBe(false); });
    const alerts = screen.getAllByRole('alert').map((a) => a.textContent ?? '').join(' | ');
    expect(alerts).toMatch(/may already have been submitted/i);
    expect(alerts).toMatch(/Check your wallet/i);
    expect(document.body.textContent).not.toMatch(/Nothing was sent/i);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  }

  it('native payment: a failing dry run on the retry keeps the unknown-outcome warning', async () => {
    const wallet = new LostResponseWallet();
    const rpc = withManifestChain(mockRpc(84532, (m) => {
      if (m === 'eth_chainId') return '0x14a34';
      if (m === 'eth_call' && wallet.sent !== undefined) throw new Error('execution reverted');
      return m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt' ? null : '0x';
    }));
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(rpc), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    await sendTwice(wallet, user);
  });

  it('native payment: an invoice that expired before the retry keeps the unknown-outcome warning', async () => {
    const wallet = new LostResponseWallet();
    const { fragment, parsed } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    let clock = NOW * 1000;
    const user = openWith(fragment, makeServices({ nowMs: () => clock, loadManifest: loaded(84532), createRpc: readBackRpc(), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    await user.click(sendButton());
    await screen.findByText(/unknown outcome and may already have been submitted/i);
    clock = parsed.invoice.expiresAt * 1000;
    await user.click(sendButton());
    await screen.findByText(/The invoice expired/);
    expect(document.body.textContent).toMatch(/may already have been submitted/i);
    expect(document.body.textContent).not.toMatch(/Nothing was sent/i);
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  });

  it('ERC-2612 permit payment: a failing dry run on the retry keeps the unknown-outcome warning', async () => {
    const { fragment } = await makeParsed();
    const payer = privateKeyToAccount(`0x${'cd'.repeat(32)}`);
    const usdc = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as const;
    const domain = { name: 'USDC', version: '2', chainId: 84532, verifyingContract: usdc } as const;
    const sig = await payer.signTypedData({ domain, types: PERMIT_TYPES, primaryType: 'Permit', message: { owner: payer.address, spender: FAKE_ROUTER, value: 100_000_000n, nonce: 0n, deadline: BigInt(NOW + 20 * 60) } });
    const wallet = new LostResponseWallet({ account: payer.address, typedDataSignature: sig });
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const base = chainSeeing(wallet);
    const rpc = mockRpc(84532, (method, params) => {
      if (method !== 'eth_call') return base.request(method, params);
      if (wallet.sent !== undefined) throw new Error('execution reverted');
      const data = (params[0] as { data: string }).data;
      if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
      if (data.startsWith('0x3644e515')) return eip712DomainSeparator(domain);
      return `0x${'0'.repeat(64)}`; // allowance 0, nonces 0, permit simulation succeeds
    });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText('payERC20WithPermit')).toBeTruthy();
    await sendTwice(wallet, user);
  });

  it('pre-approved ERC-20 payment: a failing dry run on the retry keeps the unknown-outcome warning', async () => {
    const { fragment } = await makeParsed();
    const wallet = new LostResponseWallet();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const base = chainSeeing(wallet);
    const rpc = mockRpc(84532, (method, params) => {
      if (method !== 'eth_call') return base.request(method, params);
      if (wallet.sent !== undefined) throw new Error('execution reverted');
      return `0x${(10n ** 12n).toString(16).padStart(64, '0')}`;
    });
    const user = openWith(fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.getByText('payERC20')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Approve exactly, then send payment in my wallet' })).toBeNull();
    await sendTwice(wallet, user);
  });
});

describe('Pay: invoice expiry never hides a payment that was already handed to the wallet (R05-2)', () => {
  async function toPreparedAt(clock: () => number, createRpc: Services['createRpc'], wallet: MockWallet): Promise<ReturnType<typeof userEvent.setup>> {
    const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const user = openWith(fragment, makeServices({ nowMs: clock, loadManifest: loaded(84532), createRpc, discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    return user;
  }

  it('keeps the Submitted panel, receipt download and proof after the review tick sees the invoice expire', async () => {
    let clock = NOW * 1000;
    const wallet = new MockWallet();
    const user = await toPreparedAt(() => clock, readBackRpc(), wallet);
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    await screen.findByRole('heading', { name: 'Submitted' });
    expect(screen.getByRole('button', { name: 'Download local receipt' })).toBeTruthy();

    clock = (NOW + 24 * 3600 + 1) * 1000;
    // The real 5-second review tick observes the expiry.
    await screen.findByText('This invoice has expired.', {}, { timeout: 8000 });
    // Let the context refresh that the expiry triggers settle before checking what is still shown.
    await act(() => new Promise((resolve) => { setTimeout(resolve, 300); }));
    expect(screen.queryByRole('heading', { name: 'Submitted' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Download local receipt' })).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'Submitted' }).parentElement?.textContent).toContain('9'.repeat(64));
  }, 20000);

  it('records a send that completes after the expiry tick as submitted for this invoice and leaves the busy state', async () => {
    let clock = NOW * 1000;
    let releaseLookup: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { releaseLookup = resolve; });
    const createRpc: Services['createRpc'] = () => Promise.resolve(withManifestChain(mockRpc(84532, (m) => {
      if (m === 'eth_chainId') return '0x14a34';
      if (m === 'eth_getTransactionByHash') return gate.then(() => null);
      return m === 'eth_getTransactionReceipt' ? null : '0x';
    })));
    const wallet = new MockWallet();
    const user = await toPreparedAt(() => clock, createRpc, wallet);
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    await waitFor(() => { expect(wallet.sent).toBeDefined(); });
    // The wallet returned the hash; verification is still running when the invoice expires.
    clock = (NOW + 24 * 3600 + 1) * 1000;
    await screen.findByText('This invoice has expired.', {}, { timeout: 8000 });
    act(() => { releaseLookup?.(); });
    await screen.findByRole('heading', { name: 'Submitted' }, { timeout: 5000 });
    expect(screen.getByRole('button', { name: 'Download local receipt' })).toBeTruthy();
    expect(screen.queryByText('Previous invoice transaction may have been submitted')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send payment in my wallet' })).toBeNull();
    expect(wallet.calls.filter((c) => c.method === 'eth_sendTransaction')).toHaveLength(1);
  }, 20000);

  it('keeps the Submitted panel, receipt download and plain fragment when AppShell idle-locks without seller keys', async () => {
    const origDateNow = Date.now.bind(Date);
    const origPerfNow = performance.now.bind(performance);
    let offsetMs = 0;
    const dateSpy = vi.spyOn(Date, 'now').mockImplementation(() => origDateNow() + offsetMs);
    const perfSpy = vi.spyOn(performance, 'now').mockImplementation(() => origPerfNow() + offsetMs);
    const reasons: string[] = [];
    const stop = subscribeAppLock((reason) => { reasons.push(reason); });
    try {
      window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, lockTimeoutMin: 1, autoClearFragment: false }));
      const wallet = new MockWallet();
      const { fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
      // makeParsed() calls generateSession() to sign the fixture invoice; a payer-only checkout has no seller keys.
      clearSession();
      expect(hasSession()).toBe(false);
      const user = openWith(fragment, makeServices({ nowMs: () => NOW * 1000, loadManifest: loaded(84532), createRpc: readBackRpc(), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
      await user.click(await screen.findByRole('button', { name: 'Continue' }));
      await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
      await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
      await screen.findByRole('heading', { name: 'Final check before your wallet' });
      await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
      await screen.findByRole('heading', { name: 'Submitted' });
      expect(screen.getByRole('button', { name: 'Download local receipt' })).toBeTruthy();
      const savedHash = window.location.hash;
      expect(savedHash).toMatch(/^#gpi=/);

      offsetMs = 120_000;
      act(() => { window.dispatchEvent(new Event('focus')); });
      await act(() => new Promise((resolve) => { setTimeout(resolve, 100); }));

      expect(reasons).toEqual(['idle']);
      expect(screen.getByRole('heading', { name: 'Submitted' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Download local receipt' })).toBeTruthy();
      expect(screen.getByRole('heading', { name: 'Submitted' }).parentElement?.textContent).toContain('9'.repeat(64));
      expect(window.location.hash).toBe(savedHash);
    } finally {
      stop();
      dateSpy.mockRestore();
      perfSpy.mockRestore();
    }
  }, 20000);
});

describe('Pay: the gas buffer opt-in belongs to one invoice (R05-3)', () => {
  function bufferChain(wallet: MockWallet): ReturnType<typeof mockRpc> {
    const base = chainSeeing(wallet);
    return mockRpc(84532, (method, params) => {
      if (method === 'eth_call') return `0x${'0'.repeat(64)}`;
      if (method === 'eth_estimateGas') return '0xfde8';
      return base.request(method, params);
    });
  }
  async function switchTo(fragment: string): Promise<void> {
    act(() => {
      window.history.replaceState(null, '', `/${fragment}`);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await screen.findByRole('heading', { name: 'Review payment' });
  }

  it('a newly opened ERC-20 invoice starts with the gas buffer unticked and no stale estimate', async () => {
    const first = await makeParsed();
    const second = await makeParsed({ tokenAmount: '101' });
    const wallet = new MockWallet();
    const rpc = bufferChain(wallet);
    const user = openWith(first.fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)) }));
    await user.click(await screen.findByLabelText<HTMLInputElement>(/Add a gas buffer/));
    await screen.findByText(/Extra 0\.00024 ETH/);

    await switchTo(second.fragment);
    await screen.findByText('Fixed: 101 USDC');
    const box = await screen.findByLabelText<HTMLInputElement>(/Add a gas buffer/);
    expect(box.checked).toBe(false);
    expect(screen.queryByText(/Extra 0\.00024 ETH/)).toBeNull();
  });

  it('a seller-declined v2 invoice opened after ticking the buffer elsewhere can still be prepared', async () => {
    const first = await makeParsed();
    const second = await makeParsed({ bufferPolicy: { accepted: false, maxWei: '0', minWei: '0', refund: 'none' } });
    const wallet = new MockWallet();
    const rpc = bufferChain(wallet);
    const user = openWith(first.fragment, makeServices({ loadManifest: loaded(84532), createRpc: () => Promise.resolve(withManifestChain(rpc)), discoverWallets: () => Promise.resolve([walletInfo(wallet)]) }));
    await user.click(await screen.findByLabelText<HTMLInputElement>(/Add a gas buffer/));
    await screen.findByText(/Extra 0\.00024 ETH/);

    await switchTo(second.fragment);
    expect(await screen.findByText('The seller does not accept a gas buffer for this invoice.')).toBeTruthy();
    expect(screen.queryByLabelText(/Add a gas buffer/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' }, { timeout: 5000 });
    expect(screen.queryAllByRole('alert').map((a) => a.textContent ?? '').join(' | ')).not.toMatch(/does not accept a gas buffer/);
    expect(screen.queryByText('payERC20WithBuffer')).toBeNull();
  });
});

describe('Pay: expiry at the final send (A3-2)', () => {
  it('refuses with nothing sent when the invoice expires between final check and send, before the review tick', async () => {
    const { parsed, fragment } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const exp = parsed.invoice.expiresAt;
    let clock = (exp - 60) * 1000;
    const wallet = new MockWallet();
    const info: WalletInfo = { id: 'mock', name: 'Mock Wallet', kind: 'eip6963', provider: wallet };
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    setHash(fragment);
    renderApp(makeServices({
      loadManifest: (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) }),
      createRpc: () => Promise.resolve(withManifestChain(mockRpc(84532, (m) => (m === 'eth_getTransactionByHash' || m === 'eth_getTransactionReceipt' ? null : '0x')))),
      nowMs: () => clock,
      discoverWallets: () => Promise.resolve([info]),
    }));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Continue' }));
    await user.click(await screen.findByRole('button', { name: /Connect Mock Wallet/ }));
    await user.click(await screen.findByRole('button', { name: 'Prepare payment' }));
    await screen.findByRole('heading', { name: 'Final check before your wallet' });
    clock = (exp + 30) * 1000;
    await user.click(screen.getByRole('button', { name: 'Send payment in my wallet' }));
    expect(await screen.findByText(/invoice has expired/i)).toBeTruthy();
    expect(wallet.sent).toBeUndefined();
    expect(screen.queryByRole('heading', { name: 'Submitted' })).toBeNull();
  });
});
