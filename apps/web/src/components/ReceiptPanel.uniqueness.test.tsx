// @vitest-environment jsdom
import { bytesToHex } from '@noble/hashes/utils.js';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routerNet } from '@ghostpay/chain-adapters';
import { buildErc20Metadata, deriveStealthPayment } from '@ghostpay/core-crypto';
import { createInvoice, encodeFragment, invoiceDigest, parseFragment, signInvoice } from '@ghostpay/invoice-schema';
import { I18nProvider } from '../i18n/context';
import { SOURCE_CATALOG } from '../i18n/catalog';
import type { ReconciliationRecord } from '../lib/reconciliationLedger';
import {
  ReconciliationVault,
  type ReconciliationVaultStore,
} from '../lib/reconciliationVault';
import { checkpointKeyId, type ScanMatch } from '../lib/scanClient';
import { signReceipt } from '../lib/receipts';
import { captureSessionGuard, clearSession, generateSession, revealViewingKey, withSessionSecrets } from '../lib/session';
import { ReceiptPanel } from './ReceiptPanel';

const vaultHook = vi.hoisted(() => ({
  impl: undefined as ((chainId: number, sellerKeyId: string) => Promise<ReconciliationVault>) | undefined,
}));

vi.mock('../lib/reconciliationVault', async (original) => {
  const actual = await original<typeof import('../lib/reconciliationVault')>();
  return {
    ...actual,
    createCurrentReconciliationVault: (chainId: number, sellerKeyId: string) =>
      vaultHook.impl !== undefined
        ? vaultHook.impl(chainId, sellerKeyId)
        : actual.createCurrentReconciliationVault(chainId, sellerKeyId),
  };
});

const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const NET = routerNet(1_000_000n);
const NOW = 1_700_000_000;
const BLOCK_HASH = `0x${'b'.repeat(64)}`;

function makeMemoryStore() {
  const data = new Map<string, string>();
  const store: ReconciliationVaultStore = {
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      guard();
      if ((data.get(key) ?? null) !== expected) return Promise.resolve(false);
      data.set(key, next);
      return Promise.resolve(true);
    },
  };
  return { data, store };
}

let currentSession: ReturnType<typeof generateSession> | undefined;
function generateSessionIfNeeded() {
  if (currentSession === undefined) currentSession = generateSession();
  return currentSession;
}

async function makeSignedInvoice(opts: { timestamp?: number; expiresAt?: number; memo?: string } = {}) {
  const nowWall = Math.floor(Date.now() / 1000);
  const timestamp = opts.timestamp ?? nowWall - 60;
  const expiresAt = opts.expiresAt ?? nowWall + 3600;
  const pub = generateSessionIfNeeded();
  const inv = createInvoice({
    chainId: 84532,
    metaAddress: pub.metaAddress,
    fiat: { currency: 'USD', minorUnits: '0' },
    token: USDC,
    amountPolicy: { mode: 'fixed_token', tokenAmount: '1000000' },
    quote: { source: 'seller:fixed', timestamp, expiresAt: timestamp + 600, maxSlippageBps: 50 },
    expiresAt,
    lineItems: [{ description: opts.memo ?? 'Uniqueness fixture', quantity: '1', unitMinorUnits: '0' }],
    tax: { rateBps: 0, minorUnits: '0' },
    feePolicy: 'seller_pays',
    memo: opts.memo ?? 'Uniqueness fixture memo',
    signer: pub.signerPublicKey,
  });
  const signed = withSessionSecrets((secrets) => signInvoice(inv, secrets.signingKey));
  const link = await encodeFragment(signed);
  const parsed = await parseFragment(link);
  const digest = `0x${bytesToHex(invoiceDigest(signed.invoice))}`;
  return { link, parsed, digest };
}

function makeMatch(metaAddress: string, opts: { txHash?: string; blockTimestamp?: string | undefined; blockHash?: string; blockNumber?: bigint } = {}): ScanMatch {
  const derived = deriveStealthPayment(metaAddress);
  const txHash = opts.txHash ?? `0x${'a'.repeat(64)}`;
  const blockHash = opts.blockHash ?? BLOCK_HASH;
  const blockNumber = opts.blockNumber ?? 120n;
  const announcement = {
    id: `${blockHash}:0`,
    transactionHash: txHash,
    blockNumber,
    blockHash,
    logIndex: 0,
    schemeId: 1n,
    caller: `0x${'1'.repeat(40)}`,
    stealthAddress: derived.stealthAddress,
    ephemeralPublicKey: `0x${Buffer.from(derived.ephemeralPublicKey).toString('hex')}`,
    metadata: `0x${Buffer.from(buildErc20Metadata(derived.viewTag, USDC, NET)).toString('hex')}`,
    ...(opts.blockTimestamp === undefined ? {} : { blockTimestamp: opts.blockTimestamp }),
  };
  return {
    chainId: 84532,
    announcement,
    stealthAddress: derived.stealthAddress,
    metadata: { kind: 'erc20', token: USDC, netAmount: NET, viewTag: derived.viewTag[0]! },
    viaRouter: true,
    tagMatches: true,
    receipt: 'verified',
  } as unknown as ScanMatch;
}

function vaultRecordFor(sellerKeyId: string, match: ScanMatch, overrides: Partial<ReconciliationRecord> = {}): ReconciliationRecord {
  const tx = match.announcement.transactionHash!;
  const blockHash = match.announcement.blockHash;
  const logIndex = match.announcement.logIndex;
  const stealthAddress = match.stealthAddress.toLowerCase();
  const blockNumber = match.announcement.blockNumber.toString();
  return {
    version: 1,
    sellerKeyId,
    chainId: match.chainId,
    transactionHash: tx,
    blockNumber,
    blockHash,
    logIndex,
    stealthAddress,
    asset: USDC,
    amountMinorUnits: NET.toString(),
    viewTagMatched: true,
    blockTimestamp: match.announcement.blockTimestamp ?? String(Math.floor(Date.now() / 1000)),
    recordedAt: Date.now(),
    evidenceStatus: 'verified-at-scan',
    evidenceSource: 'verified-router-scan',
    id: `${sellerKeyId}:${match.chainId}:${tx}:${stealthAddress}:${blockHash}:${logIndex}`,
    ...overrides,
  };
}

async function openSeededVault(store: ReconciliationVaultStore, sellerKeyId: string) {
  const vault = new ReconciliationVault(store, { chainId: 84532, sellerKeyId }, captureSessionGuard());
  await vault.unlock(revealViewingKey());
  return vault;
}

async function validateAndSign(link: string) {
  const user = userEvent.setup();
  fireEvent.change(screen.getByLabelText('Signed invoice link or fragment'), { target: { value: link } });
  await user.click(screen.getByLabelText('I consent to opening this invoice locally to bind the receipt.'));
  await user.click(screen.getByRole('button', { name: 'Validate invoice for receipt' }));
  await screen.findByText(/Validated invoice matches this scan/);
  await user.click(screen.getByLabelText('I consent to signing these invoice and payment facts.'));
  await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
  return user;
}

beforeEach(() => {
  clearSession();
  currentSession = undefined;
  vaultHook.impl = undefined;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('FABLE-P4 and P4-B ReceiptPanel time window and vault uniqueness', () => {
  it('P4 Test 5: validates and signs a receipt for an already-expired invoice settled before expiresAt', async () => {
    const seller = generateSessionIfNeeded();
    const { store } = makeMemoryStore();
    vaultHook.impl = async (chainId, keyId) => {
      const v = new ReconciliationVault(store, { chainId, sellerKeyId: keyId }, captureSessionGuard());
      await v.unlock(revealViewingKey());
      return v;
    };
    const { link, digest } = await makeSignedInvoice({ timestamp: NOW, expiresAt: NOW + 3600 });
    const match = makeMatch(seller.metaAddress, { blockTimestamp: String(NOW + 120) });
    render(<ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />);
    await validateAndSign(link);
    const jsonBox = await screen.findByLabelText<HTMLTextAreaElement>('Signed receipt JSON');
    expect(JSON.parse(jsonBox.value)).toMatchObject({ invoiceDigest: digest, txHash: match.announcement.transactionHash });
  });

  it('P4 Test 7: refuses validation when the scan match lacks announcement.blockTimestamp', async () => {
    const seller = generateSessionIfNeeded();
    const { link } = await makeSignedInvoice();
    const match = makeMatch(seller.metaAddress, { blockTimestamp: undefined });
    render(<ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />);
    const user = userEvent.setup();
    fireEvent.change(screen.getByLabelText('Signed invoice link or fragment'), { target: { value: link } });
    await user.click(screen.getByLabelText('I consent to opening this invoice locally to bind the receipt.'));
    await user.click(screen.getByRole('button', { name: 'Validate invoice for receipt' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('block timestamp is required');
    expect(screen.queryByText(/Validated invoice matches this scan/)).toBeNull();
  });

  it('P4-B (a): refuses signing a bound receipt when the vault links this payment to a different invoice', async () => {
    const seller = generateSessionIfNeeded();
    const keyId = checkpointKeyId(seller.spendingPublicKey, seller.viewingPublicKey);
    const { store } = makeMemoryStore();
    const match = makeMatch(seller.metaAddress, { blockTimestamp: String(Math.floor(Date.now() / 1000)) });
    const invoiceA = await makeSignedInvoice({ memo: 'Invoice A' });
    const invoiceB = await makeSignedInvoice({ memo: 'Invoice B' });

    const seed = await openSeededVault(store, keyId);
    await seed.save(vaultRecordFor(keyId, match, { invoiceDigest: invoiceA.digest }));
    seed.lock();

    vaultHook.impl = async (chainId, id) => {
      const v = new ReconciliationVault(store, { chainId, sellerKeyId: id }, captureSessionGuard());
      await v.unlock(revealViewingKey());
      return v;
    };

    render(<ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />);
    await validateAndSign(invoiceB.link);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('already linked to a different invoice');
    expect(screen.queryByLabelText('Signed receipt JSON')).toBeNull();
  });

  it('P4-B (b): allows signing the same linked invoice and blocks conflicting invoices during pending/unverified states too', async () => {
    const seller = generateSessionIfNeeded();
    const keyId = checkpointKeyId(seller.spendingPublicKey, seller.viewingPublicKey);
    const { store } = makeMemoryStore();
    const match = makeMatch(seller.metaAddress, { blockTimestamp: String(Math.floor(Date.now() / 1000)) });
    const invoiceA = await makeSignedInvoice({ memo: 'Invoice A' });
    const invoiceB = await makeSignedInvoice({ memo: 'Invoice B' });

    const seed = await openSeededVault(store, keyId);
    await seed.save(vaultRecordFor(keyId, match, { invoiceDigest: invoiceA.digest }));
    await seed.quarantineInvoicePayments(match.announcement.blockNumber);
    expect((await seed.read())[0]?.evidenceStatus).toBe('unverified-at-scan');
    seed.lock();

    vaultHook.impl = async (chainId, id) => {
      const v = new ReconciliationVault(store, { chainId, sellerKeyId: id }, captureSessionGuard());
      await v.unlock(revealViewingKey());
      return v;
    };

    const view = render(<ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />);
    await validateAndSign(invoiceB.link);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('already linked to a different invoice');
    expect(screen.queryByLabelText('Signed receipt JSON')).toBeNull();

    view.unmount();
    render(<ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />);
    await validateAndSign(invoiceA.link);
    const jsonBox = await screen.findByLabelText<HTMLTextAreaElement>('Signed receipt JSON');
    expect(JSON.parse(jsonBox.value)).toMatchObject({ invoiceDigest: invoiceA.digest });
    expect(screen.getAllByRole('note').some((n) => n.textContent?.includes('Local encrypted reconciliation vault links were checked'))).toBe(true);
  });

  it('P4-B (c): ignores reorg-invalidated links and allows signing another invoice', async () => {
    const seller = generateSessionIfNeeded();
    const keyId = checkpointKeyId(seller.spendingPublicKey, seller.viewingPublicKey);
    const { store } = makeMemoryStore();
    const oldMatch = makeMatch(seller.metaAddress, { blockTimestamp: String(Math.floor(Date.now() / 1000)), blockHash: `0x${'e'.repeat(64)}`, blockNumber: 120n });
    const alignedReplacement = { ...oldMatch, announcement: { ...oldMatch.announcement, blockHash: `0x${'f'.repeat(64)}` } } as unknown as ScanMatch;
    const invoiceA = await makeSignedInvoice({ memo: 'Invoice A' });
    const invoiceB = await makeSignedInvoice({ memo: 'Invoice B' });

    const seed = await openSeededVault(store, keyId);
    await seed.save(vaultRecordFor(keyId, oldMatch, { invoiceDigest: invoiceA.digest }));
    await seed.invalidateFrom(oldMatch.announcement.blockNumber, [], () => Promise.resolve(`0x${'f'.repeat(64)}`));
    expect((await seed.read())[0]?.evidenceStatus).toBe('invalidated-after-reorg');
    seed.lock();

    vaultHook.impl = async (chainId, id) => {
      const v = new ReconciliationVault(store, { chainId, sellerKeyId: id }, captureSessionGuard());
      await v.unlock(revealViewingKey());
      return v;
    };

    render(<ReceiptPanel match={alignedReplacement} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />);
    await validateAndSign(invoiceB.link);
    const jsonBox = await screen.findByLabelText<HTMLTextAreaElement>('Signed receipt JSON');
    expect(JSON.parse(jsonBox.value)).toMatchObject({ invoiceDigest: invoiceB.digest });
  });

  it('P4-B (d): allows signing with check-could-not-run disclosure when the vault cannot be read (OD-2)', async () => {
    const seller = generateSessionIfNeeded();
    vaultHook.impl = () => Promise.reject(new Error('IndexedDB unavailable'));
    const invoice = await makeSignedInvoice();
    const match = makeMatch(seller.metaAddress, { blockTimestamp: String(Math.floor(Date.now() / 1000)) });

    render(
      <I18nProvider initialPreference="ar" onIssue={() => undefined}>
        <ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />
      </I18nProvider>,
    );
    await validateAndSign(invoice.link);
    await screen.findByLabelText('Signed receipt JSON');
    const notes = screen.getAllByRole('note').map((n) => n.textContent ?? '');
    expect(notes.some((text) => text.includes('check could not run'))).toBe(true);
  });

  it('P4-B (e): prevents duplicate concurrent signing and aborts if match or keys change mid-check', async () => {
    const seller = generateSessionIfNeeded();
    const { store } = makeMemoryStore();
    let releaseRead: (() => void) | undefined;
    let openCalls = 0;
    vaultHook.impl = async (chainId, id) => {
      openCalls += 1;
      const real = new ReconciliationVault(store, { chainId, sellerKeyId: id }, captureSessionGuard());
      await real.unlock(revealViewingKey());
      await new Promise<void>((resolve) => { releaseRead = resolve; });
      return real;
    };
    const match = makeMatch(seller.metaAddress, { blockTimestamp: String(Math.floor(Date.now() / 1000)) });
    const otherMatch = makeMatch(seller.metaAddress, { txHash: `0x${'9'.repeat(64)}`, blockTimestamp: String(Math.floor(Date.now() / 1000)) });
    const invoice = await makeSignedInvoice();

    const view = render(<ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />);
    const user = userEvent.setup();
    fireEvent.change(screen.getByLabelText('Signed invoice link or fragment'), { target: { value: invoice.link } });
    await user.click(screen.getByLabelText('I consent to opening this invoice locally to bind the receipt.'));
    await user.click(screen.getByRole('button', { name: 'Validate invoice for receipt' }));
    await screen.findByText(/Validated invoice matches this scan/);
    await user.click(screen.getByLabelText('I consent to signing these invoice and payment facts.'));

    const signBtn = screen.getByRole('button', { name: 'Sign receipt' });
    fireEvent.click(signBtn);
    fireEvent.click(signBtn);
    expect(openCalls).toBe(1);
    await waitFor(() => { expect(releaseRead).toBeTypeOf('function'); });

    // Change the scan match while the vault read is still pending.
    view.rerender(<ReceiptPanel match={otherMatch} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />);
    releaseRead!();
    await waitFor(() => {
      expect(screen.queryByLabelText('Signed receipt JSON')).toBeNull();
    });
    expect(screen.queryAllByRole('note').some((n) => n.textContent?.includes('Local encrypted reconciliation vault links were checked'))).toBe(false);

    // Also verify keys/session changing mid-await aborts without signing or vault notice.
    cleanup();
    releaseRead = undefined;
    openCalls = 0;
    const invoice2 = await makeSignedInvoice({ memo: 'Key change race' });
    const match2 = makeMatch(seller.metaAddress, { txHash: `0x${'8'.repeat(64)}`, blockTimestamp: String(Math.floor(Date.now() / 1000)) });
    render(<ReceiptPanel match={match2} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />);
    fireEvent.change(screen.getByLabelText('Signed invoice link or fragment'), { target: { value: invoice2.link } });
    await user.click(screen.getByLabelText('I consent to opening this invoice locally to bind the receipt.'));
    await user.click(screen.getByRole('button', { name: 'Validate invoice for receipt' }));
    await screen.findByText(/Validated invoice matches this scan/);
    await user.click(screen.getByLabelText('I consent to signing these invoice and payment facts.'));
    fireEvent.click(screen.getByRole('button', { name: 'Sign receipt' }));
    await waitFor(() => { expect(releaseRead).toBeTypeOf('function'); });
    clearSession();
    generateSessionIfNeeded();
    releaseRead!();
    expect((await screen.findByRole('alert')).textContent).toContain('Seller keys changed');
    expect(screen.queryByLabelText('Signed receipt JSON')).toBeNull();
    expect(screen.queryAllByRole('note').some((n) => n.textContent?.includes('Local encrypted reconciliation vault links were checked'))).toBe(false);
    expect(SOURCE_CATALOG.messages['receipt.sign']).toBe('Sign receipt');
  });

  it('P4-B (f): does not consult archived receipts as a uniqueness conflict at signing (OD-4)', async () => {
    const seller = generateSessionIfNeeded();
    const keyId = checkpointKeyId(seller.spendingPublicKey, seller.viewingPublicKey);
    const { store } = makeMemoryStore();
    const match = makeMatch(seller.metaAddress, { blockTimestamp: String(Math.floor(Date.now() / 1000)) });
    const invoiceA = await makeSignedInvoice({ memo: 'Invoice A' });
    const invoiceB = await makeSignedInvoice({ memo: 'Invoice B' });

    const seed = await openSeededVault(store, keyId);
    const oldReceipt = withSessionSecrets((s) =>
      signReceipt(
        {
          invoiceDigest: invoiceA.digest,
          chainId: 84532,
          txHash: match.announcement.transactionHash!,
          stealthAddress: match.stealthAddress.toLowerCase(),
          asset: USDC,
          amountMinorUnits: NET.toString(),
          issuedAt: Math.floor(Date.now() / 1000),
        },
        s.signingKey,
      ),
    );
    await seed.archiveReceipt(oldReceipt);
    seed.lock();

    vaultHook.impl = async (chainId, id) => {
      const v = new ReconciliationVault(store, { chainId, sellerKeyId: id }, captureSessionGuard());
      await v.unlock(revealViewingKey());
      return v;
    };

    render(<ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} profile="lean" />);
    await validateAndSign(invoiceB.link);
    const jsonBox = await screen.findByLabelText<HTMLTextAreaElement>('Signed receipt JSON');
    expect(JSON.parse(jsonBox.value)).toMatchObject({ invoiceDigest: invoiceB.digest });
  });

  it('P4-B (g): also refuses conflicting manual-digest receipts in full build when payment is bound in vault', async () => {
    const seller = generateSessionIfNeeded();
    const keyId = checkpointKeyId(seller.spendingPublicKey, seller.viewingPublicKey);
    const { store } = makeMemoryStore();
    const match = makeMatch(seller.metaAddress, { blockTimestamp: String(Math.floor(Date.now() / 1000)) });
    const invoiceA = await makeSignedInvoice({ memo: 'Invoice A' });

    const seed = await openSeededVault(store, keyId);
    await seed.save(vaultRecordFor(keyId, match, { invoiceDigest: invoiceA.digest }));
    seed.lock();

    vaultHook.impl = async (chainId, id) => {
      const v = new ReconciliationVault(store, { chainId, sellerKeyId: id }, captureSessionGuard());
      await v.unlock(revealViewingKey());
      return v;
    };

    render(<ReceiptPanel match={match} sellerSignerPublicKey={seller.signerPublicKey} profile="full" />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Invoice digest (entered manually)'), `0x${'d'.repeat(64)}`);
    await user.click(screen.getByRole('button', { name: 'Sign receipt' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('already linked to a different invoice');
    expect(screen.queryByLabelText('Signed receipt JSON')).toBeNull();
  });
});
