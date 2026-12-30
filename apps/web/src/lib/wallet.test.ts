import { ANNOUNCEMENT_TOPIC } from '@ghostpay/chain-adapters';
import { describe, expect, it, vi } from 'vitest';
import { MOCK_ACCOUNT, MockWallet } from '../test/mockWallet';
import { UserFacingError } from './errors';
import { buildApproveTx } from './pay';
import {
  SubmissionMismatchError,
  connectWallet,
  discoverWallets,
  pollReceipt,
  recheckWallet,
  sendViaWallet,
  signTypedDataViaWallet,
  verifySubmission,
  walletAttemptKey,
  type TxRequest,
  type WalletInfo,
  type WindowLike,
} from './wallet';

function info(w: MockWallet): WalletInfo {
  return { id: 'mock', name: 'Mock', kind: 'injected', provider: w };
}
const ROUTER = '0x1111111111111111111111111111111111111111';
const HASH = `0x${'9'.repeat(64)}`;

class FakeWindow extends EventTarget implements WindowLike {
  public ethereum?: unknown;
  public announce(detail: unknown): void {
    this.addEventListener('eip6963:requestProvider', () => {
      this.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }));
    });
  }
}

describe('discoverWallets (EIP-6963)', () => {
  it('collects announced providers, sanitizing untrusted metadata', async () => {
    const w = new FakeWindow();
    const p = new MockWallet();
    w.announce({ info: { uuid: 'u1', name: '  My\u0007Wallet  ', icon: 'data:image/png;base64,AAAA', rdns: 'com.example' }, provider: p });
    w.announce({ info: { uuid: 'u1', name: 'Duplicate', icon: '' }, provider: p });
    w.announce({ info: { uuid: 'u2', name: 'Bad icon', icon: 'https://evil.test/x.png' }, provider: p });
    w.announce({ info: { uuid: 'u3', name: 'x'.repeat(100), icon: `data:image/png;base64,${'A'.repeat(70_000)}` }, provider: p });
    w.announce({ info: { uuid: 'u4', name: 'No provider' }, provider: {} });
    w.announce({ info: { name: 'No uuid' }, provider: p });
    w.announce(null);
    const list = await discoverWallets(w, 1);
    expect(list.map((x) => x.name)).toEqual(['MyWallet', 'Bad icon', 'x'.repeat(40)]);
    expect(list[0]?.icon).toBe('data:image/png;base64,AAAA');
    expect(list[0]?.rdns).toBe('com.example');
    expect(list[1]?.icon).toBeUndefined();
    expect(list[2]?.icon).toBeUndefined();
    expect(list.every((x) => x.kind === 'eip6963')).toBe(true);
    expect(list.every((x) => x.requireLifecycleEvents === true)).toBe(true);
  });
  it('falls back to a labelled injected provider only when nothing announced', async () => {
    const w = new FakeWindow();
    w.ethereum = new MockWallet();
    const list = await discoverWallets(w, 1);
    expect(list).toHaveLength(1);
    expect(list[0]?.kind).toBe('injected');
    expect(list[0]?.requireLifecycleEvents).toBe(true);
    expect(list[0]?.name).toMatch(/EIP-1193/);
    const none = new FakeWindow();
    none.ethereum = { notAProvider: true };
    expect(await discoverWallets(none, 1)).toEqual([]);
  });
});

describe('connectWallet', () => {
  it.each([false, true])('refuses an unobservable browser wallet before requesting access (partial lifecycle: %s)', async (partial) => {
    const window = new FakeWindow();
    const provider = new MockWallet();
    const request = vi.fn(provider.request.bind(provider));
    window.ethereum = { request, ...(partial ? { on: () => undefined } : {}) };
    const [discovered] = await discoverWallets(window, 1);
    if (discovered === undefined) throw new Error('Expected discovered synthetic browser wallet');
    expect(discovered.requireLifecycleEvents).toBe(true);
    await expect(connectWallet(discovered, 84532)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
  it('connects when everything is consistent', async () => {
    const w = new MockWallet();
    const s = await connectWallet(info(w), 84532);
    expect(s.account).toBe('0x5555555555555555555555555555555555555555');
    expect(s.chainId).toBe(84532);
  });
  it('switches network once when the wallet is on another chain', async () => {
    const w = new MockWallet({ chainId: 1 });
    const s = await connectWallet(info(w), 84532);
    expect(s.chainId).toBe(84532);
    expect(w.calls.some((c) => c.method === 'wallet_switchEthereumChain')).toBe(true);
  });
  it('names the invoice testnet when the wallet does not know it (4902) and sends no further request', async () => {
    const w = new MockWallet({ chainId: 1, failSwitch: true });
    const error = await connectWallet(info(w), 84532).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(UserFacingError);
    expect((error as UserFacingError).translation).toEqual({ key: 'error.wallet.invoiceChainUnknownToWallet', values: { network: 'Base Sepolia', expected: '84532' } });
    expect((error as Error).message).toBe('Your wallet does not know the network Base Sepolia (chain ID 84532). Add this testnet in your wallet, then reconnect.');
    expect(w.calls.map((c) => c.method)).toEqual(['eth_requestAccounts', 'eth_accounts', 'eth_chainId', 'net_version', 'wallet_switchEthereumChain', 'eth_chainId', 'net_version']);
  });
  it.each([[-32603], [4100], [4200], [undefined]])('keeps the generic chain mismatch for a switch failure with code %s', async (code) => {
    const w = new MockWallet({ chainId: 1 });
    const request = w.request.bind(w);
    w.request = (args) => args.method === 'wallet_switchEthereumChain' ? Promise.reject(Object.assign(new Error('no'), { code })) : request(args);
    const error = await connectWallet(info(w), 84532).catch((cause: unknown) => cause);
    expect((error as UserFacingError).translation).toEqual({ key: 'error.wallet.invoiceChainMismatch', values: { chain: '1', expected: '84532' } });
    expect((error as Error).message).toMatch(/chain 1 but this invoice requires chain 84532/);
  });
  it.each([[31337], [8453]])('keeps the generic chain mismatch on 4902 for chain %s, which is not a bundled enabled testnet', async (expected) => {
    const w = new MockWallet({ chainId: 1, failSwitch: true });
    const error = await connectWallet(info(w), expected).catch((cause: unknown) => cause);
    expect((error as UserFacingError).translation).toEqual({ key: 'error.wallet.invoiceChainMismatch', values: { chain: '1', expected: String(expected) } });
  });
  it('refuses a provider that lies about accounts', async () => {
    await expect(connectWallet(info(new MockWallet({ lieAboutAccounts: true })), 84532)).rejects.toThrow(/inconsistent accounts/);
  });
  it('refuses a provider that gives contradictory chain ids', async () => {
    await expect(connectWallet(info(new MockWallet({ lieAboutChain: true })), 84532)).rejects.toThrow(/contradictory chain ids/);
  });
  it('rejects invalid shapes from the provider', async () => {
    const mk = (answers: Record<string, unknown>): WalletInfo => ({
      id: 'x',
      name: 'x',
      kind: 'injected',
      provider: { request: ({ method }) => (method in answers ? Promise.resolve(answers[method]) : Promise.reject(new Error('unsupported'))) },
    });
    await expect(connectWallet(mk({ eth_requestAccounts: [] }), 1)).rejects.toThrow(/no accounts/);
    await expect(connectWallet(mk({ eth_requestAccounts: ['nope'] }), 1)).rejects.toThrow(/invalid account/);
    await expect(connectWallet(mk({ eth_requestAccounts: [MOCK_ACCOUNT], eth_accounts: [MOCK_ACCOUNT], eth_chainId: 'abc' }), 1)).rejects.toThrow(/invalid chain id/);
    await expect(connectWallet(mk({ eth_requestAccounts: [MOCK_ACCOUNT], eth_accounts: [MOCK_ACCOUNT], eth_chainId: '0x0' }), 1)).rejects.toThrow(/invalid chain id/);
    await expect(connectWallet(mk({ eth_requestAccounts: 'x' }), 1)).rejects.toThrow(/no accounts/);
    await expect(connectWallet(mk({}), 1)).rejects.toThrow(/Wallet call failed/);
    // net_version unsupported is fine
    const s = await connectWallet(mk({ eth_requestAccounts: [MOCK_ACCOUNT], eth_accounts: [MOCK_ACCOUNT], eth_chainId: '0x1' }), 1);
    expect(s.chainId).toBe(1);
  });
  it('reports a user rejection plainly', async () => {
    const p: WalletInfo = { id: 'x', name: 'x', kind: 'injected', provider: { request: () => Promise.reject(Object.assign(new Error('r'), { code: 4001 })) } };
    await expect(connectWallet(p, 1)).rejects.toThrow(/rejected the request/);
  });
});

describe('sending', () => {
  it('rechecks account and chain, then sends and shape-checks the hash', async () => {
    const w = new MockWallet();
    const s = await connectWallet(info(w), 84532);
    const hash = await sendViaWallet(s, { to: ROUTER, data: '0xdeadbeef', value: 10n });
    expect(hash).toBe(HASH);
    expect(w.sent).toMatchObject({ from: MOCK_ACCOUNT, to: ROUTER, data: '0xdeadbeef', value: '0xa', chainId: '0x14a34' });
  });
  it('refuses to send if the account or chain changed after connecting', async () => {
    const w = new MockWallet();
    const s = await connectWallet(info(w), 84532);
    w.chainId = 1;
    await expect(recheckWallet(s)).rejects.toThrow(/network changed/);
    await expect(sendViaWallet(s, { to: ROUTER, data: '0x', value: 0n })).rejects.toThrow(/network changed/);
    const w2 = new MockWallet();
    const s2 = await connectWallet(info(w2), 84532);
    const swapped: WalletInfo = { ...info(w2), provider: { request: (a) => (a.method === 'eth_accounts' ? Promise.resolve(['0x7777777777777777777777777777777777777777']) : w2.request(a)) } };
    await expect(recheckWallet({ ...s2, wallet: swapped })).rejects.toThrow(/account changed/);
  });
  it('checks application authority again after wallet network awaits and before sending', async () => {
    const base = new MockWallet();
    let current = true;
    const session = await connectWallet(info(base), 84532);
    const wrapped = { ...session, wallet: { ...session.wallet, provider: {
      request: async (args: Parameters<MockWallet['request']>[0]) => {
        const value = await base.request(args);
        if (args.method === 'net_version') current = false;
        return value;
      },
    } } };
    await expect(sendViaWallet(wrapped, { to: ROUTER, data: '0x', value: 0n }, () => {
      if (!current) throw new Error('authority changed');
    })).rejects.toThrow('authority changed');
    expect(base.sent).toBeUndefined();
  });
  it('rechecks authority after wallet awaits before asking for a permit signature', async () => {
    const base = new MockWallet();
    const session = await connectWallet(info(base), 84532);
    let current = true;
    const wrapped = { ...session, wallet: { ...session.wallet, provider: {
      request: async (args: Parameters<MockWallet['request']>[0]) => {
        const value = await base.request(args);
        if (args.method === 'net_version') current = false;
        return value;
      },
    } } };
    await expect(signTypedDataViaWallet(wrapped, '{}', () => {
      if (!current) throw new Error('authority changed');
    })).rejects.toThrow('authority changed');
    expect(base.calls.some((call) => call.method === 'eth_signTypedData_v4')).toBe(false);
  });
  it('refuses a provider account-change event during the network check', async () => {
    const base = new MockWallet();
    const session = await connectWallet(info(base), 84532);
    const listeners = new Map<string, () => void>();
    const provider = {
      on: (event: string, listener: () => void) => { listeners.set(event, listener); },
      removeListener: (event: string) => { listeners.delete(event); },
      request: async (args: Parameters<MockWallet['request']>[0]) => {
        const value = await base.request(args);
        if (args.method === 'net_version') listeners.get('accountsChanged')?.();
        return value;
      },
    };
    await expect(sendViaWallet({ ...session, wallet: { ...session.wallet, provider } }, { to: ROUTER, data: '0x', value: 0n })).rejects.toThrow(/changed/);
    expect(base.sent).toBeUndefined();
    expect(listeners.size).toBe(0);
  });
  it('rejects bad hashes and signatures from the wallet', async () => {
    const mk = (send: unknown, sig: unknown): ReturnType<typeof connectWallet> => {
      const w = new MockWallet();
      const base = info(w);
      return connectWallet({ ...base, provider: { request: (a) => (a.method === 'eth_sendTransaction' ? Promise.resolve(send) : a.method === 'eth_signTypedData_v4' ? Promise.resolve(sig) : w.request(a)) } }, 84532);
    };
    const s = await mk('0x123', 'nope');
    await expect(sendViaWallet(s, { to: ROUTER, data: '0x', value: 0n })).rejects.toThrow(/valid transaction hash/);
    await expect(signTypedDataViaWallet(s, '{}')).rejects.toThrow(/invalid signature/);
  });
  it('signs typed data through the wallet', async () => {
    const w = new MockWallet({ typedDataSignature: `0x${'a'.repeat(130)}` });
    const s = await connectWallet(info(w), 84532);
    expect(await signTypedDataViaWallet(s, '{"a":1}')).toBe(`0x${'a'.repeat(130)}`);
  });
  it('treats a user rejection during send as such', async () => {
    const w = new MockWallet({ rejectSend: true });
    const s = await connectWallet(info(w), 84532);
    await expect(sendViaWallet(s, { to: ROUTER, data: '0x', value: 0n })).rejects.toThrow(/rejected the request/);
  });
  it('keys an approval attempt by its invoice and its calldata, and a payment by its invoice only (L2-I3)', async () => {
    const s = await connectWallet(info(new MockWallet()), 84532);
    const approve = buildApproveTx(ROUTER, `0x${'2'.repeat(40)}`, 100n);
    const revoke = buildApproveTx(ROUTER, `0x${'2'.repeat(40)}`, 0n);
    const approval = (tx: TxRequest, scope?: string): string => walletAttemptKey(s, tx, scope === undefined ? { kind: 'approval' } : { kind: 'approval', scope });
    expect(approval(approve, 'invoice-a')).toBe(approval(approve, 'invoice-a'));
    expect(approval(approve, 'invoice-a')).not.toBe(approval(approve, 'invoice-b'));
    // Approve and revoke for one invoice are different actions; the scope narrows the calldata key, it does not replace it.
    expect(approval(approve, 'invoice-a')).not.toBe(approval(revoke, 'invoice-a'));
    expect(approval(approve)).not.toBe(approval(revoke));
    expect(approval(approve)).not.toBe(approval(approve, 'invoice-a'));
    // A payment's calldata carries fresh stealth randomness, so one invoice stays one payment action.
    expect(walletAttemptKey(s, approve, { kind: 'payment', scope: 'invoice-a' })).toBe(walletAttemptKey(s, revoke, { kind: 'payment', scope: 'invoice-a' }));
  });
});

const EXPECT = { from: MOCK_ACCOUNT as `0x${string}`, to: ROUTER as `0x${string}`, data: '0xabcd' as `0x${string}`, value: 5n, chainId: 84532 };
const seen = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  hash: HASH,
  from: MOCK_ACCOUNT,
  to: ROUTER,
  input: '0xabcd',
  value: '0x5',
  chainId: '0x14a34',
  ...patch,
});
const rpc = (answer: () => unknown) => ({ request: () => Promise.resolve(answer()) });
const noSleep = (): Promise<void> => Promise.resolve();

describe('verifySubmission (provider mutation / chain lies caught on the user RPC)', () => {
  it('verifies an identical transaction', async () => {
    expect(await verifySubmission(rpc(() => seen()), HASH as `0x${string}`, EXPECT, noSleep)).toBe('verified');
    expect(await verifySubmission(rpc(() => seen({ chainId: undefined, input: undefined, data: '0xabcd' })), HASH as `0x${string}`, EXPECT, noSleep)).toBe('verified');
  });
  const textFields = [
    { label: 'hash', value: HASH, patch: (value: unknown) => ({ hash: value }) },
    { label: 'input', value: EXPECT.data, patch: (value: unknown) => ({ input: value }) },
    { label: 'fallback data', value: EXPECT.data, patch: (value: unknown) => ({ input: undefined, data: value }) },
  ] as const;
  it.each(textFields)('rejects a JSON array in $label before claiming verification', async ({ value, patch }) => {
    await expect(verifySubmission(rpc(() => seen(patch([value]))), HASH as `0x${string}`, EXPECT, noSleep, 1)).rejects.toMatchObject({
      translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedTransactionShape' },
    });
  });
  it.each(textFields)('rejects non-string $label values with a safe shape error', async ({ label, value, patch }) => {
    const invalid: readonly (readonly [string, unknown])[] = [
      ['number', 0], ['boolean', false], ['bigint', 1n], ['symbol', Symbol(value)],
      ['null', null], ['undefined', undefined], ['empty array', []], ['object', {}],
      ['array-like object', { 0: value, length: 1 }], ['boxed string', Object(value) as unknown],
      ['coercible object', { toString: () => value }],
    ];
    for (const [kind, input] of invalid) {
      await expect(verifySubmission(rpc(() => seen(patch(input))), HASH as `0x${string}`, EXPECT, noSleep, 1), `${label}: ${kind}`).rejects.toMatchObject({
        translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedTransactionShape' },
      });
    }
  });
  it.each(textFields)('does not inspect coercion hooks on non-string $label values', async ({ patch }) => {
    for (const key of [Symbol.toPrimitive, 'toString']) {
      const inspect = vi.fn(() => { throw new Error('private provider diagnostic'); });
      const value = Object.defineProperty({}, key, { get: inspect });
      await expect(verifySubmission(rpc(() => seen(patch(value))), HASH as `0x${string}`, EXPECT, noSleep, 1)).rejects.toMatchObject({
        translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedTransactionShape' },
      });
      expect(inspect).not.toHaveBeenCalled();
    }
  });
  it('preserves case-insensitive matching of primitive hash and input strings', async () => {
    expect(await verifySubmission(rpc(() => seen({ hash: HASH.toUpperCase(), input: EXPECT.data.toUpperCase() })), HASH as `0x${string}`, EXPECT, noSleep, 1)).toBe('verified');
  });
  it.each([undefined, null])('preserves valid data fallback when input is %s', async (input) => {
    expect(await verifySubmission(rpc(() => seen({ input, data: EXPECT.data })), HASH as `0x${string}`, EXPECT, noSleep, 1)).toBe('verified');
  });
  it('does not read fallback data when a primitive input is present', async () => {
    const inspect = vi.fn(() => { throw new Error('unused fallback'); });
    const transaction = Object.defineProperty(seen(), 'data', { get: inspect });
    expect(await verifySubmission(rpc(() => transaction), HASH as `0x${string}`, EXPECT, noSleep, 1)).toBe('verified');
    expect(inspect).not.toHaveBeenCalled();
  });
  it('preserves empty primitive call data', async () => {
    expect(await verifySubmission(rpc(() => seen({ input: '0x' })), HASH as `0x${string}`, { ...EXPECT, data: '0x' }, noSleep, 1)).toBe('verified');
  });
  it('reports not-visible-yet after retries', async () => {
    let n = 0;
    const r = { request: () => { n++; return Promise.resolve(null); } };
    expect(await verifySubmission(r, HASH as `0x${string}`, EXPECT, noSleep, 3)).toBe('not-visible-yet');
    expect(n).toBe(3);
  });
  it.each([
    ['call data', { input: '0xabce' }],
    ['value', { value: '0x6' }],
    ['destination contract', { to: '0x2222222222222222222222222222222222222222' }],
    ['sender', { from: '0x2222222222222222222222222222222222222222' }],
    ['chain', { chainId: '0x1' }],
    ['hash', { hash: `0x${'8'.repeat(64)}` }],
  ])('throws on a mutated %s', async (field, patch) => {
    const p = verifySubmission(rpc(() => seen(patch)), HASH as `0x${string}`, EXPECT, noSleep);
    await expect(p).rejects.toThrow(SubmissionMismatchError);
    await expect(p).rejects.toMatchObject({ field });
  });
  it('throws on a contract-creation tx and on malformed shapes', async () => {
    await expect(verifySubmission(rpc(() => seen({ to: null })), HASH as `0x${string}`, EXPECT, noSleep)).rejects.toThrow(SubmissionMismatchError);
    await expect(verifySubmission(rpc(() => 'garbage'), HASH as `0x${string}`, EXPECT, noSleep)).rejects.toThrow(/unexpected transaction shape/);
    await expect(verifySubmission(rpc(() => seen({ value: 'zzz' })), HASH as `0x${string}`, EXPECT, noSleep)).rejects.toThrow(/unexpected transaction shape/);
  });
});

describe('pollReceipt', () => {
  const receipt = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({ transactionHash: HASH, status: '0x1', blockNumber: '0x10', to: ROUTER, ...patch });
  it('returns success and reverted states', async () => {
    expect(await pollReceipt(rpc(() => receipt()), HASH as `0x${string}`, ROUTER, noSleep)).toEqual({ status: 'success', blockNumber: 16n });
    expect((await pollReceipt(rpc(() => receipt({ status: '0x0' })), HASH as `0x${string}`, ROUTER, noSleep))?.status).toBe('reverted');
  });
  it('returns undefined if no receipt appears and errors on bad shapes or destination mismatches', async () => {
    expect(await pollReceipt(rpc(() => null), HASH as `0x${string}`, ROUTER, noSleep, 2)).toBeUndefined();
    await expect(pollReceipt(rpc(() => 5), HASH as `0x${string}`, ROUTER, noSleep)).rejects.toThrow(/receipt shape/);
    await expect(pollReceipt(rpc(() => receipt({ status: 'x' })), HASH as `0x${string}`, ROUTER, noSleep)).rejects.toThrow(/receipt shape/);
    await expect(pollReceipt(rpc(() => receipt({ to: '0x2222222222222222222222222222222222222222' })), HASH as `0x${string}`, ROUTER, noSleep)).rejects.toThrow(SubmissionMismatchError);
    await expect(pollReceipt(rpc(() => receipt({ to: null })), HASH as `0x${string}`, ROUTER, noSleep)).rejects.toMatchObject({ field: 'receipt destination' });
    const withoutTo = receipt();
    delete withoutTo['to'];
    await expect(pollReceipt(rpc(() => withoutTo), HASH as `0x${string}`, ROUTER, noSleep)).rejects.toMatchObject({
      translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' },
    });
  });
  it.each(['0x2', '0x3', '0xf', '0x10', '0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff'])(
    'rejects unsupported EIP-658 status %s without claiming a revert', async (status) => {
      await expect(pollReceipt(rpc(() => receipt({ status })), HASH as `0x${string}`, ROUTER, noSleep)).rejects.toMatchObject({
        translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' },
      });
    },
  );
  it.each(['0x1', '0x0'])('rejects a receipt for another transaction with status %s', async (status) => {
    const p = pollReceipt(rpc(() => receipt({ transactionHash: `0x${'8'.repeat(64)}`, status })), HASH as `0x${string}`, ROUTER, noSleep);
    await expect(p).rejects.toThrow(SubmissionMismatchError);
    await expect(p).rejects.toMatchObject({ field: 'hash' });
  });
  it('rejects a receipt without a transaction hash', async () => {
    const missing = receipt();
    delete missing['transactionHash'];
    const p = pollReceipt(rpc(() => missing), HASH as `0x${string}`, ROUTER, noSleep);
    await expect(p).rejects.toThrow(UserFacingError);
    await expect(p).rejects.toMatchObject({ translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' } });
  });
  it.each<[string, unknown]>([
    ['undefined', undefined],
    ['null', null],
    ['number', 9],
    ['boolean', true],
    ['array', [HASH]],
    ['array-like object', { 0: HASH, length: 1 }],
    ['object', {}],
    ['symbol', Symbol('hash')],
    ['empty', ''],
    ['short', `0x${'9'.repeat(63)}`],
    ['long', `0x${'9'.repeat(65)}`],
    ['nonhex', `0x${'z'.repeat(64)}`],
    ['missing prefix', '9'.repeat(64)],
    ['uppercase prefix', `0X${'9'.repeat(64)}`],
  ])('rejects a malformed receipt transaction hash: %s', async (_label, transactionHash) => {
    const p = pollReceipt(rpc(() => receipt({ transactionHash })), HASH as `0x${string}`, ROUTER, noSleep);
    await expect(p).rejects.toThrow(UserFacingError);
    await expect(p).rejects.toMatchObject({ translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' } });
  });
  it('rejects an object hash without invoking its coercion hook', async () => {
    const coerce = vi.fn(() => HASH);
    const p = pollReceipt(rpc(() => receipt({ transactionHash: { [Symbol.toPrimitive]: coerce } })), HASH as `0x${string}`, ROUTER, noSleep);
    await expect(p).rejects.toThrow(UserFacingError);
    await expect(p).rejects.toMatchObject({ translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' } });
    expect(coerce).not.toHaveBeenCalled();
  });
  it.each([
    [`0x${'ab'.repeat(32)}`, `0x${'AB'.repeat(32)}`],
    [`0x${'AB'.repeat(32)}`, `0x${'ab'.repeat(32)}`],
  ] as const)('compares the bytes of requested %s with receipt %s', async (requestedHash, transactionHash) => {
    expect(await pollReceipt(rpc(() => receipt({ transactionHash })), requestedHash, ROUTER, noSleep)).toEqual({ status: 'success', blockNumber: 16n });
  });
  it('keeps polling null receipts and accepts a later matching receipt', async () => {
    let calls = 0;
    const request = vi.fn(() => Promise.resolve(++calls === 3 ? receipt() : null));
    const sleep = vi.fn(noSleep);
    expect(await pollReceipt({ request }, HASH as `0x${string}`, ROUTER, sleep, 3)).toEqual({ status: 'success', blockNumber: 16n });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request).toHaveBeenCalledWith('eth_getTransactionReceipt', [HASH]);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });
  it('checks receipt.from against expectedFrom and rejects malformed sender', async () => {
    const FROM = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as const;
    const OTHER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as const;
    expect(await pollReceipt(rpc(() => receipt({ from: FROM.toUpperCase().replace('0X', '0x') })), HASH as `0x${string}`, ROUTER, noSleep, 1, { expectedFrom: FROM })).toEqual({ status: 'success', blockNumber: 16n });
    await expect(pollReceipt(rpc(() => receipt({ from: OTHER })), HASH as `0x${string}`, ROUTER, noSleep, 1, { expectedFrom: FROM })).rejects.toMatchObject({ field: 'sender' });
    await expect(pollReceipt(rpc(() => receipt({ from: 'not-an-address' })), HASH as `0x${string}`, ROUTER, noSleep, 1)).rejects.toMatchObject({
      translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' },
    });
  });
  it('verifies receipt.blockHash against eth_getBlockByNumber when supported and rejects mismatches', async () => {
    const BLOCK_HASH = `0x${'12'.repeat(32)}`;
    const OTHER_HASH = `0x${'34'.repeat(32)}`;
    const withBlock = (blockAnswer: () => unknown) => ({
      request: vi.fn((method: string) => {
        if (method === 'eth_getTransactionReceipt') return Promise.resolve(receipt({ blockHash: BLOCK_HASH }));
        if (method === 'eth_getBlockByNumber') return Promise.resolve(blockAnswer());
        throw new Error(`unexpected ${method}`);
      }),
    });

    const okRpc = withBlock(() => ({ number: '0x10', hash: BLOCK_HASH.toUpperCase().replace('0X', '0x') }));
    expect(await pollReceipt(okRpc, HASH as `0x${string}`, ROUTER, noSleep, 1)).toEqual({ status: 'success', blockNumber: 16n });
    expect(okRpc.request).toHaveBeenCalledWith('eth_getBlockByNumber', ['0x10', false]);

    await expect(pollReceipt(withBlock(() => ({ number: '0x10', hash: OTHER_HASH })), HASH as `0x${string}`, ROUTER, noSleep, 1)).rejects.toMatchObject({
      translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' },
    });
    await expect(pollReceipt(withBlock(() => ({ number: '0x11', hash: BLOCK_HASH })), HASH as `0x${string}`, ROUTER, noSleep, 1)).rejects.toMatchObject({
      translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' },
    });
    await expect(pollReceipt(withBlock(() => Promise.reject(Object.assign(new Error('Method not found'), { code: -32601 }))), HASH as `0x${string}`, ROUTER, noSleep, 1)).rejects.toThrow('Method not found');
    await expect(pollReceipt(withBlock(() => null), HASH as `0x${string}`, ROUTER, noSleep, 1)).rejects.toThrow(UserFacingError);
    await expect(pollReceipt(withBlock(() => Promise.reject(new Error('rpc connection dropped'))), HASH as `0x${string}`, ROUTER, noSleep, 1)).rejects.toThrow('rpc connection dropped');
    await expect(pollReceipt(rpc(() => receipt({ blockHash: 'bad' })), HASH as `0x${string}`, ROUTER, noSleep, 1)).rejects.toMatchObject({
      translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' },
    });
  });
  it('asks again while the RPC reports a receipt but not yet its block, and refuses when the block never appears', async () => {
    const BLOCK_HASH = `0x${'12'.repeat(32)}`;
    // A load-balanced RPC: one backend has the receipt, the next one is still behind.
    const lagging = (missing: number) => {
      let blockReads = 0;
      return {
        request: vi.fn((method: string) => {
          if (method === 'eth_getTransactionReceipt') return Promise.resolve(receipt({ from: MOCK_ACCOUNT, blockHash: BLOCK_HASH }));
          if (method === 'eth_getBlockByNumber') return Promise.resolve(++blockReads <= missing ? null : { number: '0x10', hash: BLOCK_HASH });
          throw new Error(`unexpected ${method}`);
        }),
      };
    };
    const opts = { expectedFrom: MOCK_ACCOUNT, standardApproval: true } as const;
    const sleep = vi.fn(noSleep);
    const late = lagging(2);
    await expect(pollReceipt(late, HASH as `0x${string}`, ROUTER, sleep, 3, opts)).resolves.toEqual({ status: 'success', blockNumber: 16n });
    // The receipt is read again each time: it may have moved to another block.
    expect(late.request.mock.calls.filter(([method]) => method === 'eth_getTransactionReceipt')).toHaveLength(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    await expect(pollReceipt(lagging(3), HASH as `0x${string}`, ROUTER, noSleep, 3, opts)).rejects.toMatchObject({
      translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' },
    });
  });
  it('requires canonical sender, block and matching ERC-5564 evidence for router payments', async () => {
    const ANNOUNCER = '0xcccccccccccccccccccccccccccccccccccccccc' as const;
    const STEALTH = '0xdddddddddddddddddddddddddddddddddddddddd' as const;
    const OTHER = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' as const;
    const BLOCK_HASH = `0x${'12'.repeat(32)}`;
    const topicAddr = (a: string): string => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
    const validLog = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
      address: ANNOUNCER,
      topics: [ANNOUNCEMENT_TOPIC, `0x${'0'.repeat(63)}1`, topicAddr(STEALTH), topicAddr(ROUTER)],
      transactionHash: HASH,
      blockHash: BLOCK_HASH,
      blockNumber: '0x10',
      data: '0xabcd',
      removed: false,
      ...patch,
    });
    const opts = { expectedFrom: MOCK_ACCOUNT, expectedAnnouncer: ANNOUNCER, expectedStealth: STEALTH, expectedAnnouncementData: '0xabcd' } as const;
    const rpcWith = (patch: Record<string, unknown>, block: unknown = { number: '0x10', hash: BLOCK_HASH }) => ({
      request: (method: string) => {
        if (method === 'eth_getTransactionReceipt') return Promise.resolve(receipt({ from: MOCK_ACCOUNT, blockHash: BLOCK_HASH, ...patch }));
        if (method === 'eth_getBlockByNumber') return Promise.resolve(block);
        throw new Error(`unexpected ${method}`);
      },
    });

    await expect(pollReceipt(rpcWith({ logs: [validLog()] }), HASH as `0x${string}`, ROUTER, noSleep, 1, opts)).resolves.toEqual({ status: 'success', blockNumber: 16n });
    await expect(pollReceipt(rpcWith({ status: '0x0', logs: [] }), HASH as `0x${string}`, ROUTER, noSleep, 1, opts)).resolves.toEqual({ status: 'reverted', blockNumber: 16n });
    for (const sparse of [
      rpcWith({}),
      rpcWith({ from: undefined, logs: [validLog()] }),
      rpcWith({ blockHash: undefined, logs: [validLog()] }),
      rpcWith({ logs: [validLog()] }, { hash: BLOCK_HASH }),
      rpcWith({ status: '0x0', blockNumber: '0xffffffffffffffff' }, { number: '0xffffffffffffffff', hash: BLOCK_HASH }),
    ]) {
      await expect(pollReceipt(sparse, HASH as `0x${string}`, ROUTER, noSleep, 1, opts)).rejects.toMatchObject({
        translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' },
      });
    }

    for (const badLogs of [
      [],
      'not-an-array',
      [validLog({ removed: true })],
      [validLog({ removed: 'false' })],
      [validLog({ blockNumber: undefined })],
      [validLog({ blockHash: undefined })],
      [validLog({ transactionHash: undefined })],
      [validLog({ data: undefined })],
      [validLog({ data: '0xabce' })],
      [validLog({ blockNumber: '0x11' })],
      [validLog({ blockNumber: 'invalid' })],
      [validLog({ address: OTHER })],
      [validLog({ topics: [ANNOUNCEMENT_TOPIC, `0x${'0'.repeat(63)}1`, topicAddr(OTHER), topicAddr(ROUTER)] })],
      [validLog({ topics: [ANNOUNCEMENT_TOPIC, `0x${'0'.repeat(63)}1`, topicAddr(STEALTH), topicAddr(OTHER)] })],
      [validLog({ transactionHash: `0x${'1'.repeat(64)}` })],
      [validLog({ blockHash: `0x${'2'.repeat(64)}` })],
    ]) {
      await expect(pollReceipt(rpcWith({ logs: badLogs }), HASH as `0x${string}`, ROUTER, noSleep, 1, opts)).rejects.toMatchObject({
        translation: { key: 'error.wallet.yourRPCReturnedAnUnexpectedReceiptShape' },
      });
    }
  });
});
