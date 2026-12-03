// @vitest-environment jsdom
import { ANNOUNCEMENT_TOPIC, ChainAdapterError, eip712DomainSeparator, erc20Abi, erc20MetadataAbi, erc2612PermitAbi, ghostPaySweepRelayerAbi, type RpcLog } from '@ghostpay/chain-adapters';
import { buildNativeMetadata, deriveStealthPayment } from '@ghostpay/core-crypto';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseTransaction } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Services } from '../lib/services';
import * as sweepLib from '../lib/sweep';
import { clearSession, generateSession } from '../lib/session';
import { notifyAppLock } from '../lib/appLock';
import * as appState from '../state';
import { MemoryKeyVaultStore, saveEncryptedVault, setKeyVaultStoreForTests } from '../lib/keyVault';
import { SETTINGS_KEY } from '../lib/settings';
import { SWEEP_JOURNAL_KEY } from '../lib/sweepAttemptJournal';
import { makeLog } from '../test/announcements';
import { FAKE_ANNOUNCER, FAKE_FEE_RECIPIENT, FAKE_ROUTER, FAKE_SWEEP_RELAYER } from '../test/fakeManifest';
import { FAKE_CODE, backedManifest, withManifestChain } from '../test/manifestChain';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';

beforeEach(() => {
  clearSession();
  vaultStore = new MemoryKeyVaultStore();
  setKeyVaultStoreForTests(vaultStore);
  window.localStorage.clear();
  window.sessionStorage.clear();
  appState.resetSweepAttemptsForTests();
  window.history.replaceState(null, '', '/');
});

afterEach(() => { setKeyVaultStoreForTests(undefined); });

const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const DEST = '0x6666666666666666666666666666666666666666';
const NONCE_USED_SELECTOR = encodeFunctionData({ abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', args: [DEST, 0n] }).slice(0, 10);
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const VAULT_PASS = 'violet comet maple lantern';
const REVIEW_DIRECT = 'Review the direct sweep';
const SIGN_DIRECT = 'Sign and broadcast directly';
const REVIEW_RESIGN = 'Review a replacement with the same nonce';
const SIGN_RESIGN = 'Sign and broadcast the replacement';

/** G07-D2: computes the direct sweep, waits for its review, and signs exactly the reviewed transaction. */
async function signDirectly(user: ReturnType<typeof userEvent.setup>, timeout = 1000): Promise<void> {
  await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
  await user.click(await screen.findByRole('button', { name: SIGN_DIRECT }, { timeout }));
}

/** Reviews and signs a same-nonce replacement of the recorded direct lock. */
async function resignDirectly(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  // The replacement review also sends the destination to the RPC: its disclosure must be on screen before the click.
  expect(screen.getAllByText(/Pressing Review sends this one-time address/).length).toBeGreaterThan(0);
  await user.click(screen.getByRole('button', { name: REVIEW_RESIGN }));
  await user.click(await screen.findByRole('button', { name: SIGN_RESIGN }));
}
let vaultStore = new MemoryKeyVaultStore();

interface RawSink {
  raw?: string; sendFail?: boolean; sendHang?: boolean; receiptOk?: boolean; calls?: string[]; blockTimestamp?: number; nonceUsed?: boolean;
  /** Every raw transaction handed to the RPC, in order. */
  raws?: string[];
  /** The node rejects this many sends first (a JSON-RPC error: nothing enters the mempool). */
  failSends?: number;
  /** OP Stack L1 data fee: the GasPriceOracle quotes it and, like op-geth, the node refuses a tx whose cost plus this fee exceeds the balance. */
  l1Fee?: bigint;
  estimate?: string;
  gasPrice?: string;
  /** Holds the eth_gasPrice read until the returned promise settles (takes precedence over `gasPrice`). */
  gasPriceHold?: () => Promise<string>;
  finalizedNonce?: string;
  /** The dry-run eth_call (transfer or plain value call) fails the way a node without eth_call support answers. */
  dryRunBlind?: boolean;
  /** Index in `raws` of the transaction that is mined: only its hash has a receipt (overrides `receiptOk`). */
  mined?: number;
  pendingAbsent?: boolean;
  receiptFailed?: boolean;
  /** Answer for eth_getTransactionCount at 'pending' (default 0x0). */
  pendingNonce?: string;
}

const ORACLE = '0x420000000000000000000000000000000000000F';
const oracleAbi = parseAbi(['function getL1Fee(bytes _data) view returns (uint256)', 'function getOperatorFee(uint256 _gasUsed) view returns (uint256)']);

function extra(balance: bigint, nativeBalance: bigint, rawSink: RawSink) {
  return (method: string, params: readonly unknown[]): unknown => {
    rawSink.calls?.push(method);
    switch (method) {
      case 'eth_getBalance':
        return `0x${nativeBalance.toString(16)}`;
      case 'eth_gasPrice':
        return rawSink.gasPriceHold?.() ?? rawSink.gasPrice ?? '0x3b9aca00';
      case 'eth_getTransactionCount':
        if (params[1] === 'pending' && rawSink.pendingNonce !== undefined) return rawSink.pendingNonce;
        return params[1] === 'finalized' && rawSink.finalizedNonce !== undefined ? rawSink.finalizedNonce : '0x0';
      case 'eth_estimateGas':
        return rawSink.estimate ?? '0xc350';
      case 'eth_sendRawTransaction': {
        rawSink.raw = params[0] as string;
        rawSink.raws?.push(rawSink.raw);
        if ((rawSink.failSends ?? 0) > 0) {
          rawSink.failSends = (rawSink.failSends ?? 0) - 1;
          throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32000');
        }
        if (rawSink.l1Fee !== undefined) {
          // op-geth's txpool check: gas at the fee cap + value + L1 data fee must fit the balance.
          const tx = parseTransaction(rawSink.raw as `0x${string}`);
          if ((tx.gas ?? 0n) * (tx.maxFeePerGas ?? 0n) + (tx.value ?? 0n) + rawSink.l1Fee > nativeBalance) throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32000');
        }
        if (rawSink.sendFail === true) throw new ChainAdapterError('RPC_FAILURE', 'connection reset after write');
        if (rawSink.sendHang === true) return new Promise(() => undefined);
        return keccak256(params[0] as `0x${string}`);
      }
      case 'eth_getBlockByNumber':
        if (params[0] === 'finalized' && rawSink.blockTimestamp !== undefined) return { hash: `0x${'f1'.repeat(32)}`, number: '0x64', timestamp: `0x${rawSink.blockTimestamp.toString(16)}` };
        if (params[0] === 'finalized') throw new ChainAdapterError('RPC_FAILURE', 'finalized not supported');
        return undefined;
      case 'eth_getTransactionByHash':
        return rawSink.pendingAbsent === true ? null : { hash: params[0] };
      case 'eth_getTransactionReceipt': {
        if (rawSink.receiptFailed === true) throw new Error('receipt unavailable');
        if (rawSink.mined !== undefined) {
          const mined = rawSink.raws?.[rawSink.mined];
          return mined !== undefined && keccak256(mined as `0x${string}`) === params[0] ? { transactionHash: params[0], status: '0x1' } : null;
        }
        return rawSink.receiptOk === true && rawSink.raw !== undefined ? { transactionHash: keccak256(rawSink.raw as `0x${string}`), status: '0x1' } : null;
      }
      case 'eth_call': {
        const data = (params[0] as { data: string }).data;
        if ((params[0] as { to: string }).to === ORACLE) {
          const d = decodeFunctionData({ abi: oracleAbi, data: data as `0x${string}` });
          return encodeAbiParameters([{ type: 'uint256' }], [d.functionName === 'getL1Fee' ? (rawSink.l1Fee ?? 0n) : 0n]);
        }
        if (rawSink.dryRunBlind === true && (data === '0x' || data.startsWith('0xa9059cbb'))) throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error -32601');
        // The fixture must model a successful ERC-20 transfer dry run with ABI bool true.
        // A domain-separator hash is non-boolean and makes simulateCall report "unavailable".
        if (data.startsWith('0xa9059cbb')) return encodeFunctionResult({ abi: erc20Abi, functionName: 'transfer', result: true });
        if (data.startsWith(NONCE_USED_SELECTOR)) {
          if ((params[0] as { to: string }).to !== FAKE_SWEEP_RELAYER) throw new Error('nonceUsed must target the signed sweep relayer');
          return encodeFunctionResult({ abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', result: rawSink.nonceUsed === true });
        }
        if (data.startsWith('0x70a08231')) return `0x${balance.toString(16).padStart(64, '0')}`;
        if (data.startsWith('0x06fdde03')) return encodeFunctionResult({ abi: erc20MetadataAbi, functionName: 'name', result: 'USDC' });
        if (data.startsWith('0x7ecebe00')) return encodeFunctionResult({ abi: erc2612PermitAbi, functionName: 'nonces', result: 0n });
        return eip712DomainSeparator({ name: 'USDC', version: '2', chainId: 84532, verifyingContract: TOKEN });
      }
      default:
        return undefined;
    }
  };
}

/** A router announcement for a native-coin payment (the default invoice asset), as the RPC would return it. */
function nativeLog(metaAddress: string): RpcLog {
  const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  const word = (a: string): string => `0x${a.slice(2).toLowerCase().padStart(64, '0')}`;
  const p = deriveStealthPayment(metaAddress);
  return {
    address: FAKE_ANNOUNCER,
    topics: [ANNOUNCEMENT_TOPIC, `0x${'1'.padStart(64, '0')}`, word(p.stealthAddress), word(FAKE_ROUTER)],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [`0x${hex(p.ephemeralPublicKey)}`, `0x${hex(buildNativeMetadata(p.viewTag, 10n ** 17n))}`]),
    blockNumber: '0x32',
    blockHash: `0x${(50).toString(16).padStart(64, '0')}`,
    logIndex: '0x0',
    transactionHash: `0x${'5'.repeat(64)}`,
  };
}

/** Scans one payment, then opens the Sweep view for it. */
async function toSweep(opts: { balance?: bigint; native?: bigint; relayer?: boolean; fetchFn?: Services['fetchFn']; raw?: RawSink; code?: Record<string, string>; unsigned?: boolean; vaultPass?: string; nativePayment?: boolean; wrongTag?: boolean; secondPayment?: (stealthAddress: string) => void } = {}): Promise<ReturnType<typeof userEvent.setup>> {
  const pub = generateSession();
  if (opts.vaultPass !== undefined) await saveEncryptedVault(opts.vaultPass, { N: 1 << 14 });
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, ...(opts.relayer === true ? { relayerUrl: 'https://relay.test' } : {}) }));
  const mine = opts.nativePayment === true
    ? { log: nativeLog(pub.metaAddress) }
    : makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 50, index: 0, caller: FAKE_ROUTER, amount: 5_000_000n, ...(opts.wrongTag === true ? { wrongTag: true } : {}) });
  // A second payment to the same keys, later in the range, so its one-time address is a known own address.
  const second = opts.secondPayment === undefined ? undefined : makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 60, index: 0, caller: FAKE_ROUTER, amount: 5_000_000n });
  if (second !== undefined) opts.secondPayment?.(second.stealthAddress);
  const rpc = chainWithLogs(84532, 100, second === undefined ? [mine.log] : [mine.log, second.log], extra(opts.balance ?? 5_000_000n, opts.native ?? 10n ** 17n, opts.raw ?? {}));
  const user = userEvent.setup();
  renderApp(makeServices({ loadManifest: opts.unsigned === true ? (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST (test)' }) : loaded, createRpc: () => Promise.resolve(withManifestChain(rpc, { code: opts.code ?? FAKE_CODE })), ...(opts.fetchFn === undefined ? {} : { fetchFn: opts.fetchFn }) }));
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
  await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
  await user.type(screen.getByLabelText('Start block'), '0');
  if (opts.wrongTag === true) await user.click(screen.getByLabelText('Deep scan (also check wrong view tags)'));
  await user.click(screen.getByRole('button', { name: 'Start scan' }));
  await user.click((await screen.findAllByRole('button', { name: 'Sweep this payment' }))[0]!);
  await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
  return user;
}

describe('Sweep', () => {
  it('models successful and unavailable ERC-20 transfer dry runs distinctly', () => {
    const transfer = { to: TOKEN, data: '0xa9059cbb' };
    // A successful ERC-20 transfer returns ABI bool true, not an unrelated 32-byte hash.
    expect(extra(5_000_000n, 10n ** 17n, {})('eth_call', [transfer, 'latest']))
      .toBe(`0x${'0'.repeat(63)}1`);
    expect(() => extra(5_000_000n, 10n ** 17n, { dryRunBlind: true })('eth_call', [transfer, 'latest']))
      .toThrow(/-32601/);
  });

  it('asks to choose a payment first', async () => {
    const user = userEvent.setup();
    renderApp(makeServices());
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Sweep' }));
    expect(screen.getByText('Choose a payment to sweep from Scan and receive.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Go to Scan and receive' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Scan and receive' })).toBeTruthy();
  });

  it('accepts a pasted destination only after the chain and address checks pass', async () => {
    const user = await toSweep();
    await screen.findByText('5 USDC');
    const paste = screen.getByLabelText('Or paste QR text');
    await user.type(paste, 'not-an-address');
    await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/valid destination/);
    expect(screen.getByLabelText<HTMLInputElement>('Destination address (your own wallet)').value).toBe('');
    await user.clear(paste);
    await user.type(paste, DEST);
    await user.click(screen.getByRole('button', { name: 'Use pasted text' }));
    expect(screen.getByLabelText<HTMLInputElement>('Destination address (your own wallet)').value).toBe(DEST);
  });

  it('requires a fresh vault passphrase before spending from saved keys', async () => {
    const raw: { raw?: string } = {};
    const user = await toSweep({ raw, vaultPass: VAULT_PASS });
    await screen.findByText('5 USDC');
    await user.click(await screen.findByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
    expect((await screen.findByRole('alert', {}, { timeout: 30_000 })).textContent).toMatch(/Wrong passphrase/);
    expect(raw.raw).toBeUndefined();

    // Computing the review needs the passphrase, and signing it needs the passphrase again.
    const pass = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>('Vault passphrase (required for each sweep action)');
    await user.type(pass(), VAULT_PASS);
    await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
    const sign = await screen.findByRole('button', { name: SIGN_DIRECT }, { timeout: 30_000 });
    expect(pass().value).toBe('');
    await user.click(sign);
    expect((await screen.findByRole('alert', {}, { timeout: 30_000 })).textContent).toMatch(/Wrong passphrase/);
    expect(raw.raw).toBeUndefined();

    await user.type(pass(), VAULT_PASS);
    await user.click(screen.getByRole('button', { name: SIGN_DIRECT }));
    expect(await screen.findByText('Submitted', {}, { timeout: 30_000 })).toBeTruthy();
    expect(raw.raw).toMatch(/^0x02/);
    expect(pass().value).toBe('');
  });

  it('shows the on-chain balance, the linkability notice, and sweeps directly with a verified signed transaction', async () => {
    const raw: { raw?: string } = {};
    const user = await toSweep({ raw });
    expect(await screen.findByText('5 USDC')).toBeTruthy();
    expect(screen.getByText('The payer can follow this sweep')).toBeTruthy();
    expect(screen.getByText(/never shown or stored/)).toBeTruthy();
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), 'nope');
    await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/valid destination/);
    await user.clear(screen.getByLabelText('Destination address (your own wallet)'));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), FAKE_ROUTER);
    await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/GhostPay contract or the fee recipient/);
    await user.clear(screen.getByLabelText('Destination address (your own wallet)'));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await signDirectly(user);
    expect(await screen.findByText('Submitted')).toBeTruthy();
    expect(raw.raw).toMatch(/^0x02/);
    expect(screen.getByText(keccak256(raw.raw as `0x${string}`))).toBeTruthy();
    // A subsequent choice can be intentional; bookkeeping alone never prompts a signature.
    const destination = screen.getByLabelText('Destination address (your own wallet)');
    expect(await screen.findByText(/previously submitted a sweep to this destination/)).toBeTruthy();
    await user.clear(destination);
    expect(screen.queryByText(/previously submitted a sweep/)).toBeNull();
  });

  it('warns, without blocking, when the destination is another one-time address of these keys', async () => {
    let secondAddress = '';
    const raw: { raw?: string } = {};
    const user = await toSweep({ raw, secondPayment: (a) => { secondAddress = a; } });
    expect(await screen.findByText('5 USDC')).toBeTruthy();
    expect(secondAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    const destination = screen.getByLabelText('Destination address (your own wallet)');
    // [0] is the first payment (block 50); if the order ever changed, the selected address would be refused below.
    await user.type(destination, secondAddress.toLowerCase());
    expect(await screen.findByText(/another one-time address announced as a payment to these keys/)).toBeTruthy();
    expect(raw.raw).toBeUndefined();
    await user.clear(destination);
    await user.type(destination, DEST);
    expect(screen.queryByText(/another one-time address/)).toBeNull();
    // The warning is advisory: the seller can still sweep into that address deliberately.
    await user.clear(destination);
    await user.type(destination, secondAddress.toLowerCase());
    expect(await screen.findByText(/another one-time address announced/)).toBeTruthy();
    await user.click(screen.getByLabelText(/Directly/));
    await signDirectly(user);
    expect(await screen.findByText('Submitted')).toBeTruthy();
    expect(raw.raw).toMatch(/^0x02/);
  });

  it('WEB-APP-01: re-verifies the manifest on chain before signing and refuses on mismatch', async () => {
    const code: Record<string, string> = { ...FAKE_CODE };
    const raw: { raw?: string } = {};
    const user = await toSweep({ code, raw });
    await screen.findByText('5 USDC');
    for (const k of Object.keys(code)) code[k] = '0x00';
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/do not match the deployment manifest/);
    expect(raw.raw).toBeUndefined();
  });

  it('WEB-APP-01: shows the unsigned-dev banner', async () => {
    await toSweep({ unsigned: true });
    expect(await screen.findByText('UNSIGNED DEV MANIFEST (test)')).toBeTruthy();
  });

  it('explains when the one-time address has no gas for a direct sweep', async () => {
    const user = await toSweep({ native: 0n });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    // G07-D1: the gas-funding linkage is explained before and in the refusal.
    expect(screen.getByText('Funding gas can link your wallet to this payment')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
    const alert = (await screen.findByRole('alert')).textContent ?? '';
    expect(alert).toMatch(/no native coin for gas/);
    expect(alert).toMatch(/Sending it from a wallet you use elsewhere publicly links that wallet to this payment/);
    expect(screen.queryByRole('button', { name: SIGN_DIRECT })).toBeNull();
  });

  it('no relayer request, including the public-settings read, fires before the user asks for a quote or to sign', async () => {
    const posted: string[] = [];
    const fetchFn: Services['fetchFn'] = (url) => {
      posted.push(new URL(url).pathname);
      if (url.endsWith('/v1/quote')) return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_100, quoteToken: 'tok' })));
      if (url.endsWith('/v1/info')) return Promise.resolve(new Response('{}'));
      return Promise.resolve(new Response(JSON.stringify({ txHash: `0x${'34'.repeat(32)}` }), { status: 200 }));
    };
    const user = await toSweep({ relayer: true, fetchFn });
    await screen.findByText('5 USDC');
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    expect(posted).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Get relayer quote' }));
    await screen.findByText(/Relayer fee: 0\.025 USDC/);
    expect(posted).toEqual(['/v1/quote']);
    await user.click(screen.getByRole('button', { name: 'Sign and submit to relayer' }));
    await screen.findAllByText('Submitted');
    expect(posted).toEqual(['/v1/quote', '/v1/info', '/v1/sweep']);
  });

  it('a relayer URL changed after the page opened stops the relayed sweep before any relayer request, the settings read included', async () => {
    const posted: string[] = [];
    const fetchFn: Services['fetchFn'] = (url) => {
      posted.push(new URL(url).pathname);
      if (url.endsWith('/v1/quote')) return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_100, quoteToken: 'tok' })));
      return Promise.resolve(new Response('{}'));
    };
    const user = await toSweep({ relayer: true, fetchFn });
    await screen.findByText('5 USDC');
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await user.click(screen.getByRole('button', { name: 'Get relayer quote' }));
    await screen.findByText(/Relayer fee: 0\.025 USDC/);
    // Another tab points the relayer elsewhere: the page's authorization was for the URL it was opened with.
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' }, relayerUrl: 'https://other-relay.test' }));
    await user.click(screen.getByRole('button', { name: 'Sign and submit to relayer' }));
    expect((await screen.findAllByText(/Nothing was sent: the RPC, relayer or scan privacy settings changed/)).length).toBeGreaterThan(0);
    expect(posted).toEqual(['/v1/quote']);
  });

  it('relayer path: shows the quoted fee and net, then signs and submits', async () => {
    const posted: string[] = [];
    const fetchFn: Services['fetchFn'] = (url) => {
      posted.push(url);
      if (url.endsWith('/v1/quote')) return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_100, quoteToken: 'tok' })));
      return Promise.resolve(new Response(JSON.stringify({ txHash: `0x${'34'.repeat(32)}` }), { status: 200 }));
    };
    const user = await toSweep({ relayer: true, fetchFn });
    await screen.findByText('5 USDC');
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await user.click(screen.getByRole('button', { name: 'Get relayer quote' }));
    expect(await screen.findByText(/Relayer fee: 0\.025 USDC/)).toBeTruthy();
    expect(screen.getByText(/You receive: 4\.975 USDC/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Sign and submit to relayer' }));
    // The submitted hash is shown in the result and in the pending-attempt panel that keeps signing disarmed.
    expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(`0x${'34'.repeat(32)}`).length).toBeGreaterThan(0);
    expect(posted).toEqual(['https://relay.test/v1/quote', 'https://relay.test/v1/info', 'https://relay.test/v1/sweep']);
  });

  it('relayer path: an accepted relayed sweep disarms direct signing until its status is resolved', async () => {
    const fetchFn: Services['fetchFn'] = (url) => {
      if (url.endsWith('/v1/quote')) return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_100, quoteToken: 'tok' })));
      return Promise.resolve(new Response(JSON.stringify({ txHash: `0x${'35'.repeat(32)}` }), { status: 200 }));
    };
    const user = await toSweep({ relayer: true, fetchFn });
    await screen.findByText('5 USDC');
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await user.click(screen.getByRole('button', { name: 'Get relayer quote' }));
    await screen.findByText(/Relayer fee: 0\.025 USDC/);
    await user.click(screen.getByRole('button', { name: 'Sign and submit to relayer' }));
    expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);
    expect(screen.getByText(/previously submitted a sweep to this destination/)).toBeTruthy();
    // The relayed transaction may still be pending: a fresh direct signature from the same address must not be offered.
    await user.click(screen.getByLabelText(/Directly/));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
  });

  it('relayer path: refuses a fee above the published cap', async () => {
    const fetchFn: Services['fetchFn'] = () => Promise.resolve(new Response(JSON.stringify({ fee: '1000000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_100, quoteToken: 'tok' })));
    const user = await toSweep({ relayer: true, fetchFn });
    await screen.findByText('5 USDC');
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await user.click(screen.getByRole('button', { name: 'Get relayer quote' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/above the published cap/);
    expect(screen.queryByRole('button', { name: 'Sign and submit to relayer' })).toBeNull();
  });

  it('relayer mode is unavailable without a relayer URL', async () => {
    await toSweep();
    await screen.findByText('5 USDC');
    expect(screen.getByText(/Relayer sweeps need a relayer URL in Settings/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Get relayer quote' }).disabled).toBe(true);
  });

  it('clears the selected payment and destination when their keys leave memory', async () => {
    const sink: RawSink = { calls: [], raws: [] };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    const destination = screen.getByLabelText<HTMLInputElement>('Destination address (your own wallet)');
    await user.type(destination, DEST);
    const reads = [...(sink.calls ?? [])];
    act(() => { clearSession(); });
    expect(screen.getByText('Choose a payment to sweep from Scan and receive.')).toBeTruthy();
    expect(destination.isConnected).toBe(false);
    expect(screen.queryByDisplayValue(DEST)).toBeNull();
    expect(screen.queryByText('5 USDC')).toBeNull();
    expect(screen.queryByRole('button', { name: REVIEW_DIRECT })).toBeNull();
    expect(sink.calls).toEqual(reads);
    expect(sink.raws).toEqual([]);
    expect(JSON.parse(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([]);
  });

  it('refuses a direct sweep end to end when the session is cleared while the pre-handoff gas price read is held', async () => {
    let release: (price: string) => void = () => undefined;
    const held = new Promise<string>((resolve) => { release = resolve; });
    let settled: () => void = () => undefined;
    const completed = new Promise<void>((resolve) => { settled = resolve; });
    const original = sweepLib.reviewDirectSweep;
    const wrapper = vi.spyOn(sweepLib, 'reviewDirectSweep').mockImplementation(async (...args: Parameters<typeof original>) => {
      try { return await original(...args); } finally { settled(); }
    });
    const raws: string[] = [];
    const sink: RawSink = { calls: [], raws, gasPriceHold: () => held };
    const user = await toSweep({ raw: sink });
    try {
      await screen.findByText('5 USDC');
      await user.click(screen.getByLabelText(/Directly/));
      await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
      await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
      await waitFor(() => { expect(sink.calls).toContain('eth_gasPrice'); });
      expect(raws).toHaveLength(0);
      expect(wrapper).toHaveBeenCalledTimes(1);
      const reads = [...(sink.calls ?? [])];

      await act(async () => {
        clearSession();
        release('0x3b9aca00');
        await completed;
      });

      expect(screen.getByText('Choose a payment to sweep from Scan and receive.')).toBeTruthy();
      expect(screen.queryByLabelText('Destination address (your own wallet)')).toBeNull();
      expect(screen.queryByRole('button', { name: REVIEW_DIRECT })).toBeNull();
      expect(sink.calls).toEqual(reads);
      expect(raws).toHaveLength(0);
      expect(sink.calls).not.toContain('eth_sendRawTransaction');
      expect(JSON.parse(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([]);
      expect(screen.queryByText('Submitted')).toBeNull();
      expect(screen.queryByText('Outcome unknown')).toBeNull();
    } finally {
      release('0x3b9aca00');
      wrapper.mockRestore();
    }
  });

  it('disables sweeping an empty balance', async () => {
    const user = await toSweep({ balance: 0n });
    await waitFor(() => { expect(screen.getByText('0 USDC')).toBeTruthy(); });
    await user.click(screen.getByLabelText(/Directly/));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
  });
  it('GP-SWEEP-OUTCOME-01: an uncertain broadcast shows the expected hash and keeps signing disarmed across navigation', async () => {
    (appState as unknown as { resetSweepAttemptsForTests?: () => void }).resetSweepAttemptsForTests?.();
    const sink: RawSink = { sendFail: true, calls: [] };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    const countOf = (m: string): number => (sink.calls ?? []).filter((c) => c === m).length;
    await signDirectly(user);
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    const expectedHash = keccak256(sink.raw as `0x${string}`);
    expect(screen.getByText(expectedHash)).toBeTruthy();
    expect(screen.queryByText('Submitted')).toBeNull();
    const sends = countOf('eth_sendRawTransaction');
    const nonceReads = countOf('eth_getTransactionCount');
    expect(sends).toBe(1);
    const sign = screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT });
    expect(sign.disabled).toBe(true);
    await user.click(sign);
    expect(countOf('eth_sendRawTransaction')).toBe(sends);
    expect(countOf('eth_getTransactionCount')).toBe(nonceReads);

    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
    await user.click(nav.getByRole('button', { name: 'Sweep' }));
    await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    expect(screen.getByText('Outcome unknown')).toBeTruthy();
    expect(screen.getByText(expectedHash)).toBeTruthy();
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    const again = screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT });
    expect(again.disabled).toBe(true);
    await user.click(again);
    expect(countOf('eth_sendRawTransaction')).toBe(sends);
    expect(countOf('eth_getTransactionCount')).toBe(nonceReads);
  });

  it('GP-SWEEP-OUTCOME-01: an uncertain broadcast keeps signing disarmed after the tab reloads', async () => {
    const sink: RawSink = { sendFail: true, calls: [] };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await signDirectly(user);
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    const expectedHash = keccak256(sink.raw as `0x${string}`);
    const sends = (sink.calls ?? []).filter((c) => c === 'eth_sendRawTransaction').length;
    expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toContain(expectedHash);

    // Reload: in-memory state is gone, the tab journal remains.
    appState.resetSweepAttemptsForTests({ keepStorage: true });
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
    await user.click(nav.getByRole('button', { name: 'Sweep' }));
    await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    expect(screen.getByText('Outcome unknown')).toBeTruthy();
    expect(screen.getByText(expectedHash)).toBeTruthy();
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    const again = screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT });
    expect(again.disabled).toBe(true);
    await user.click(again);
    expect((sink.calls ?? []).filter((c) => c === 'eth_sendRawTransaction').length).toBe(sends);
  });

  it('GP-SWEEP-OUTCOME-01: an unreadable sweep journal disarms signing instead of trusting empty memory', async () => {
    window.sessionStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    appState.resetSweepAttemptsForTests({ keepStorage: true });
    const sink: RawSink = { calls: [] };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    expect(screen.getByText('Signing disabled in this tab')).toBeTruthy();
    const sign = screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT });
    expect(sign.disabled).toBe(true);
    await user.click(sign);
    expect(sink.calls ?? []).not.toContain('eth_sendRawTransaction');
  });

  it('GP-SWEEP-OUTCOME-01: the lock is persisted before handoff, so a reload during a pending send stays disarmed; resolving it re-arms', async () => {
    const sink: RawSink = { sendHang: true, calls: [] };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await signDirectly(user);
    await waitFor(() => { expect(sink.calls).toContain('eth_sendRawTransaction'); });
    const expectedHash = keccak256(sink.raw as `0x${string}`);
    expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toContain(expectedHash);
    expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).not.toContain(DEST.slice(2));

    // Reload while eth_sendRawTransaction is still pending.
    appState.resetSweepAttemptsForTests({ keepStorage: true });
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
    await user.click(nav.getByRole('button', { name: 'Sweep' }));
    await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    expect(screen.getByText('Outcome unknown')).toBeTruthy();
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);

    sink.receiptOk = true;
    await user.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByText('Included on chain')).toBeTruthy();
    expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toContain('"included"');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(false);
  });

  it('GP-SWEEP-OUTCOME-01: if the lock cannot be persisted before handoff, nothing is broadcast', async () => {
    const sink: RawSink = { calls: [] };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    const proto = Object.getPrototypeOf(window.sessionStorage) as Storage;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'setItem')!;
    const original = descriptor.value as (this: Storage, k: string, v: string) => void;
    proto.setItem = function (this: Storage, k: string, v: string): void {
      if (k === SWEEP_JOURNAL_KEY) throw new DOMException('quota', 'QuotaExceededError');
      original.call(this, k, v);
    };
    try {
      await signDirectly(user);
      expect(await screen.findByText('Signing disabled in this tab')).toBeTruthy();
    } finally {
      Object.defineProperty(proto, 'setItem', descriptor);
    }
    expect(sink.calls ?? []).not.toContain('eth_sendRawTransaction');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
  });

  describe('L2-F2: native sweeps on OP Stack, and unjamming a lock by a same-nonce replacement', () => {
    const fill = async (user: ReturnType<typeof userEvent.setup>): Promise<void> => {
      await user.click(screen.getByLabelText(/Directly/));
      await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    };

    it('a native payment on Base Sepolia is swept with the L1 data fee kept back, so the node accepts it', async () => {
      const sink: RawSink = { calls: [], estimate: '0x5208', l1Fee: 3_000_000_000_000n };
      const user = await toSweep({ nativePayment: true, raw: sink });
      expect(await screen.findByText('0.1 ETH')).toBeTruthy();
      await fill(user);
      await signDirectly(user);
      expect(await screen.findByText('Submitted')).toBeTruthy();
      const tx = parseTransaction(sink.raw as `0x${string}`);
      expect(tx.value).toBe(10n ** 17n - 21_000n * 2_000_000_000n - 2n * 3_000_000_000_000n);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
    });

    it('B-R3: an ERC-20 sweep whose native coin covers the gas but not the L1 data fee is refused before signing, so no lock jams', async () => {
      const sink: RawSink = { calls: [], raws: [], l1Fee: 5_000_000_000_000n };
      const user = await toSweep({ raw: sink, native: 60_000n * 2_000_000_000n + 1n });
      await screen.findByText('5 USDC');
      await fill(user);
      await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
      expect((await screen.findByRole('alert')).textContent).toMatch(/not hold enough native coin for the network fee, including the L1 data fee/);
      expect(sink.raws).toHaveLength(0);
      expect(screen.queryByText('Outcome unknown')).toBeNull();
      expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(false);
    });

    it('a sweep the node rejected keeps its lock; a replacement with the same nonce takes it over and can resolve it', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      const first = keccak256(sink.raws?.[0] as `0x${string}`);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
      expect(screen.getByText(/so at most one of them can ever be included/)).toBeTruthy();

      // Direct mode already shows the disclosure above the review button: it is not repeated beside the replacement button.
      expect(screen.getAllByText(/Pressing Review sends this one-time address/)).toHaveLength(1);
      sink.gasPrice = '0x77359400'; // the fee moved meanwhile, so the replacement differs from the first transaction
      await resignDirectly(user);
      expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);
      expect(sink.raws).toHaveLength(2);
      const second = keccak256(sink.raws?.[1] as `0x${string}`);
      expect(second).not.toBe(first);
      expect(parseTransaction(sink.raws?.[1] as `0x${string}`).nonce).toBe(parseTransaction(sink.raws?.[0] as `0x${string}`).nonce);
      // B-R5: the lock tracks the replacement and still records the first transaction, which could be the one mined.
      expect(JSON.parse(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY) ?? '')).toMatchObject([{ expectedHash: second, otherHashes: [first], status: 'submitted' }]);
      expect(screen.getByText(second)).toBeTruthy();
      // The node accepted the replacement: no further same-nonce re-sign is offered.
      expect(screen.queryByRole('button', { name: REVIEW_RESIGN })).toBeNull();
      // Still unresolved: a new sweep (another nonce) stays disarmed until the replacement's receipt is seen.
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
      sink.receiptOk = true;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Included on chain')).toBeTruthy();
      expect(screen.queryByRole('button', { name: REVIEW_RESIGN })).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(false);
    });

    describe('the replacement review discloses its RPC use wherever it can be started (R2 LOW)', () => {
      const NOTE = /Pressing Review sends this one-time address/;

      /** The note is shown once, beside the replacement button, and nothing is sent to the RPC until that button is used. */
      async function expectNoteBesideResign(user: ReturnType<typeof userEvent.setup>, sink: RawSink): Promise<void> {
        const note = screen.getAllByText(NOTE);
        expect(note).toHaveLength(1);
        const button = screen.getByRole('button', { name: REVIEW_RESIGN });
        expect(button.parentElement?.contains(note[0]!)).toBe(true);
        const before = sink.calls?.length ?? 0;
        expect(screen.queryByRole('button', { name: SIGN_RESIGN })).toBeNull();
        await user.click(button);
        expect(await screen.findByRole('button', { name: SIGN_RESIGN })).toBeTruthy();
        expect((sink.calls?.length ?? 0) > before).toBe(true);
      }

      it('shows it beside the replacement button after switching to relayer mode', async () => {
        const sink: RawSink = { calls: [], raws: [], failSends: 1 };
        const user = await toSweep({ raw: sink });
        await screen.findByText('5 USDC');
        await fill(user);
        await signDirectly(user);
        expect(await screen.findByText('Outcome unknown')).toBeTruthy();
        await user.click(screen.getByLabelText(/Through the relayer/));
        await expectNoteBesideResign(user, sink);
      });

      it('shows it beside the replacement button after the view is remounted into its default relayer mode', async () => {
        const sink: RawSink = { calls: [], raws: [], failSends: 1 };
        const user = await toSweep({ raw: sink });
        await screen.findByText('5 USDC');
        await fill(user);
        await signDirectly(user);
        expect(await screen.findByText('Outcome unknown')).toBeTruthy();
        const nav = screen.getByRole('navigation', { name: 'Main' });
        await user.click(within(nav).getByRole('button', { name: 'Scan and receive' }));
        await user.click(within(nav).getByRole('button', { name: 'Sweep' }));
        await user.click(await screen.findByRole('button', { name: 'Read balance from the Settings RPC' }));
        await screen.findByText('5 USDC');
        expect(screen.queryByLabelText<HTMLInputElement>(/Directly/)?.checked ?? false).toBe(false);
        const destination = screen.getByLabelText<HTMLInputElement>('Destination address (your own wallet)');
        if (destination.value === '') await user.type(destination, DEST);
        await expectNoteBesideResign(user, sink);
      });
    });

    it('refuses replacement at the journal hash limit before signing, including after reload', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      await screen.findByText('Outcome unknown');
      const lock = (JSON.parse(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]') as import('../lib/sweep').SweepLock[])[0]!;
      act(() => { appState.recordSweepAttempt({ ...lock, otherHashes: [1, 2, 3].map((n) => `0x${n.toString(16).padStart(64, '0')}` as const) }); });
      expect(screen.queryByRole('button', { name: REVIEW_RESIGN })).toBeNull();
      expect(screen.getByText(/Replacement limit reached/)).toBeTruthy();
      // A submitted-at-cap lock can become uncertain again, but still cannot gain another hash slot.
      sink.pendingAbsent = true;
      act(() => { appState.recordSweepAttempt({ ...appState.getSweepAttempt(lock.chainId, lock.owner)!, status: 'submitted' }); });
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText(/The configured RPC no longer reports/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: REVIEW_RESIGN })).toBeNull();
      appState.resetSweepAttemptsForTests({ keepStorage: true });
      const nav = within(screen.getByRole('navigation', { name: 'Main' }));
      await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
      await user.click(nav.getByRole('button', { name: 'Sweep' }));
      await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
      await screen.findByText('5 USDC');
      await user.click(screen.getByLabelText(/Directly/));
      expect(screen.queryByRole('button', { name: REVIEW_RESIGN })).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
      expect(sink.raws).toHaveLength(1);
    });

    it('recovers a submitted transaction absent from the RPC without unlocking a new nonce', async () => {
      const sink: RawSink = { calls: [], raws: [], pendingAbsent: true };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      await screen.findByText('Submitted');
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      expect(screen.getByText(/does not prove they were dropped/)).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
      sink.gasPrice = '0x77359400';
      await resignDirectly(user);
      await waitFor(() => { expect(sink.raws).toHaveLength(2); });
      expect(parseTransaction(sink.raws![1] as `0x${string}`).nonce).toBe(parseTransaction(sink.raws![0] as `0x${string}`).nonce);
      // Even after recovery, the earlier transaction can still be the one mined.
      sink.mined = 0;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Included on chain')).toBeTruthy();
    });

    it('reports an inconclusive receipt check without claiming no receipt was found', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      await screen.findByText('Outcome unknown');
      // The funds may have moved: the destination was remembered at handoff, not only after a confirmed broadcast.
      expect(screen.getByText(/previously submitted a sweep to this destination/)).toBeTruthy();
      sink.receiptFailed = true;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText(/outcome is still unknown/)).toBeTruthy();
      expect(screen.queryByText(/No receipt found/)).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
    });

    it('B-R7: the unknown-outcome notice of a direct lock agrees with the same-nonce replacement it offers', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      expect(screen.getByText(/so a new sweep is disabled/)).toBeTruthy();
      expect(screen.queryByText(/signing a new one is disabled/i)).toBeNull();
      expect(screen.getByRole('button', { name: REVIEW_RESIGN })).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
    });

    // #286 item 5: the error alert is spoken aloud, so it names no transaction hash. The expected hash stays on screen in
    // the recorded attempt (outside any live region), with its copy button, so the user can still look it up.
    it('keeps the expected hash of an uncertain direct sweep out of the alert and on screen in the attempt', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      const expected = keccak256(sink.raws?.[0] as `0x${string}`);
      const alerts = screen.getAllByRole('alert');
      expect(alerts.some((a) => /may already have been broadcast/.test(a.textContent ?? ''))).toBe(true);
      for (const alert of alerts) expect(alert.textContent).not.toMatch(/0x[0-9a-f]{64}/i);
      const shown = screen.getAllByText(expected);
      expect(shown.length).toBeGreaterThan(0);
      for (const node of shown) expect(node.closest('[role="status"], [role="alert"], [aria-live]')).toBeNull();
      expect(screen.getAllByRole('button', { name: 'Copy hash' }).length).toBeGreaterThan(0);
    });

    it('the replacement lock is persisted before handoff: a reload during its send shows the new hash and stays disarmed', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1, sendHang: true };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      sink.gasPrice = '0x77359400';
      await resignDirectly(user);
      await waitFor(() => { expect(sink.raws).toHaveLength(2); });
      const second = keccak256(sink.raws?.[1] as `0x${string}`);
      expect(JSON.parse(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY) ?? '')).toMatchObject([{ expectedHash: second, otherHashes: [keccak256(sink.raws?.[0] as `0x${string}`)], status: 'unknown-after-handoff' }]);

      appState.resetSweepAttemptsForTests({ keepStorage: true });
      const nav = within(screen.getByRole('navigation', { name: 'Main' }));
      await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
      await user.click(nav.getByRole('button', { name: 'Sweep' }));
      await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
      await screen.findByText('5 USDC');
      await user.click(screen.getByLabelText(/Directly/));
      expect(screen.getByText('Outcome unknown')).toBeTruthy();
      expect(screen.getByText(second)).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
    });

    it('if the replacement lock cannot be persisted, nothing is broadcast and signing is disarmed', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      const proto = Object.getPrototypeOf(window.sessionStorage) as Storage;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'setItem')!;
      const original = descriptor.value as (this: Storage, k: string, v: string) => void;
      proto.setItem = function (this: Storage, k: string, v: string): void {
        if (k === SWEEP_JOURNAL_KEY) throw new DOMException('quota', 'QuotaExceededError');
        original.call(this, k, v);
      };
      try {
        await resignDirectly(user);
        expect(await screen.findByText('Signing disabled in this tab')).toBeTruthy();
      } finally {
        Object.defineProperty(proto, 'setItem', descriptor);
      }
      expect(sink.raws).toHaveLength(1);
      expect(screen.queryByRole('button', { name: REVIEW_RESIGN })).toBeNull();
    });

    it('B-R5: a direct sweep the node accepted (submitted) offers no same-nonce re-sign', async () => {
      const sink: RawSink = { calls: [], raws: [] };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);
      expect(screen.getByRole('button', { name: 'Check status' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: REVIEW_RESIGN })).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
    });

    it('B-R5: when the first transaction reached the network after all and is mined, the re-signed lock resolves as included', async () => {
      // The first send's answer is lost after the write: the transaction is in the mempool.
      const sink: RawSink = { calls: [], raws: [], sendFail: true };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      const first = keccak256(sink.raws?.[0] as `0x${string}`);
      // The replacement pays 5 % more, so the node refuses it as underpriced; its outcome is unknown again.
      sink.sendFail = false;
      sink.failSends = 1;
      sink.gasPrice = '0x3e95ba80';
      await resignDirectly(user);
      await waitFor(() => { expect(sink.raws).toHaveLength(2); });
      const second = keccak256(sink.raws?.[1] as `0x${string}`);
      expect(await screen.findByText(second)).toBeTruthy();
      expect(screen.getByText('Outcome unknown')).toBeTruthy();
      // The first transaction is mined (before its nonce is final).
      sink.mined = 0;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Included on chain')).toBeTruthy();
      expect(screen.getByText(first)).toBeTruthy();
      expect(screen.queryByText(second)).toBeNull();
      expect(JSON.parse(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY) ?? '')).toMatchObject([{ expectedHash: first, otherHashes: [second], status: 'included' }]);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(false);
    });

    it('Check status resolves the lock as replaced once its nonce is final without its own receipt', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await signDirectly(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText(/No receipt found for this hash yet/)).toBeTruthy();
      sink.finalizedNonce = '0x1';
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Replaced on chain')).toBeTruthy();
      expect(screen.getByText(/can never be included/)).toBeTruthy();
      expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toContain('"replaced"');
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(false);
    });

    it('a relayed order lock offers no direct replacement', async () => {
      const fetchFn: Services['fetchFn'] = (url) => {
        if (url.endsWith('/v1/quote')) return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_100, quoteToken: 'tok' })));
        return Promise.reject(new TypeError('connection reset'));
      };
      const user = await toSweep({ relayer: true, fetchFn });
      await screen.findByText('5 USDC');
      await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
      await user.click(screen.getByRole('button', { name: 'Get relayer quote' }));
      await screen.findByText(/Relayer fee: 0\.025 USDC/);
      await user.click(screen.getByRole('button', { name: 'Sign and submit to relayer' }));
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      expect(screen.queryByRole('button', { name: REVIEW_RESIGN })).toBeNull();
    });
  });

  it('L2-F1: a sweep whose dry run the RPC cannot run is still sent, with a visible warning', async () => {
    const sink: RawSink = { calls: [], dryRunBlind: true };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await signDirectly(user);
    expect(await screen.findByText('Submitted')).toBeTruthy();
    expect(screen.getByText(/could not dry-run this sweep/)).toBeTruthy();
  });

  it('B-R6: the skipped-dry-run warning is shown also when the outcome after handoff is unknown', async () => {
    const sink: RawSink = { calls: [], dryRunBlind: true, sendFail: true };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await signDirectly(user);
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    expect(screen.getByText(/could not dry-run this sweep/)).toBeTruthy();
  });

  it('B-R6: an unknown outcome after a dry run that did run shows no skipped-dry-run warning', async () => {
    const sink: RawSink = { calls: [], sendFail: true };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await signDirectly(user);
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    expect(sink.calls).toContain('eth_sendRawTransaction');
    expect(screen.queryByText(/could not dry-run this sweep/)).toBeNull();
  });

  describe('G07-D2: a direct sweep is shown before the in-page key signs it', () => {
    it('shows the amount, destination, worst-case fee, fee reserve and leftover, sends nothing, then signs exactly that', async () => {
      const sink: RawSink = { calls: [], raws: [], estimate: '0x5208', l1Fee: 3_000_000_000_000n };
      const user = await toSweep({ nativePayment: true, raw: sink });
      expect(await screen.findByText('0.1 ETH')).toBeTruthy();
      await user.click(screen.getByLabelText(/Directly/));
      await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
      // A native sweep pays gas from the swept amount: no top-up, so no gas-funding notice.
      expect(screen.queryByText('Funding gas can link your wallet to this payment')).toBeNull();
      expect(screen.queryByRole('button', { name: SIGN_DIRECT })).toBeNull();
      await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
      const review = await screen.findByRole('group', { name: 'Check this sweep before you sign it' });
      const text = review.textContent ?? '';
      // 0.1 ETH - 21 000 gas at 2 gwei - twice the 0.000003 ETH L1 data fee.
      expect(text).toContain('Sends 0.099952 ETH to');
      expect(within(review).getByText(DEST)).toBeTruthy();
      expect(text).toContain('Network fee: at most 0.000042 ETH (gas limit 21000, at most 2 gwei per unit of gas).');
      expect(text).toContain('Also kept back for the OP Stack L1 data and operator fees: 0.000006 ETH.');
      expect(text).toContain('Of the 0.000048 ETH kept back, whatever the network does not charge stays at the one-time address');
      expect(text).toMatch(/valid for 2 minutes/);
      expect(sink.calls).not.toContain('eth_sendRawTransaction');
      expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
      // The fee moves before the click: the signed transaction is still the reviewed one.
      sink.gasPrice = '0x77359400';
      await user.click(within(review).getByRole('button', { name: SIGN_DIRECT }));
      expect(await screen.findByText('Submitted')).toBeTruthy();
      const tx = parseTransaction(sink.raw as `0x${string}`);
      expect(tx.value).toBe(99_952_000_000_000_000n);
      expect(tx.maxFeePerGas).toBe(2_000_000_000n);
      expect(tx.gas).toBe(21_000n);
      // One review, one signature.
      expect(screen.queryByRole('group', { name: 'Check this sweep before you sign it' })).toBeNull();
    });

    it.each(['destination', 'mode', 'balance read', 'app lock'] as const)('drops a shown review when the %s changes; nothing is signed', async (change) => {
      const sink: RawSink = { calls: [], raws: [] };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await user.click(screen.getByLabelText(/Directly/));
      const destination = screen.getByLabelText('Destination address (your own wallet)');
      await user.type(destination, DEST);
      await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
      expect(await screen.findByRole('button', { name: SIGN_DIRECT })).toBeTruthy();
      if (change === 'destination') await user.type(destination, '7');
      if (change === 'mode') await user.click(screen.getByLabelText(/Through the relayer/));
      if (change === 'balance read') {
        await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
        await screen.findByText('5 USDC');
      }
      if (change === 'app lock') act(() => { notifyAppLock('idle'); });
      await waitFor(() => { expect(screen.queryByRole('button', { name: SIGN_DIRECT })).toBeNull(); });
      expect(sink.raws).toEqual([]);
      expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull();
    });

    it('a review that turns out of date at signing is dropped with a reason; nothing is signed', async () => {
      const sink: RawSink = { calls: [], raws: [] };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await user.click(screen.getByLabelText(/Directly/));
      await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
      await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
      const sign = await screen.findByRole('button', { name: SIGN_DIRECT });
      sink.pendingNonce = '0x1';
      await user.click(sign);
      expect((await screen.findByRole('alert')).textContent).toMatch(/changed since you reviewed this sweep/);
      expect(screen.queryByRole('button', { name: SIGN_DIRECT })).toBeNull();
      expect(sink.raws).toEqual([]);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(false);
    });

    it('G07-D1: a token sweep in direct mode explains that funding its gas links a wallet; the relayer mode does not show it', async () => {
      const user = await toSweep();
      await screen.findByText('5 USDC');
      expect(screen.queryByText('Funding gas can link your wallet to this payment')).toBeNull();
      await user.click(screen.getByLabelText(/Directly/));
      expect(screen.getByText(/Sending that coin from a wallet you use elsewhere publicly links that wallet to this payment/)).toBeTruthy();
    });
  });

  it('L4-02: a deep-scan payment whose announced view tag is wrong can be swept', async () => {
    const sink: RawSink = { calls: [] };
    const user = await toSweep({ raw: sink, wrongTag: true });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await signDirectly(user);
    expect(await screen.findByText('Submitted')).toBeTruthy();
    expect(sink.raw).toMatch(/^0x02/);
  });

  describe('M1: relayed sweep lock', () => {
    const DEADLINE = 1_800_000_000 + 1200;
    const quoteThen = (sweep: () => Promise<Response>): Services['fetchFn'] => (url) => {
      if (url.endsWith('/v1/quote')) return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_100, quoteToken: 'tok' })));
      // The relayer's public settings (deadline window); an answer without one keeps the default deadline.
      if (url.endsWith('/v1/info')) return Promise.resolve(new Response('{}'));
      return sweep();
    };
    async function submitRelayed(fetchFn: Services['fetchFn'], sink: RawSink): Promise<ReturnType<typeof userEvent.setup>> {
      const user = await toSweep({ relayer: true, fetchFn, raw: sink });
      await screen.findByText('5 USDC');
      await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
      await user.click(screen.getByRole('button', { name: 'Get relayer quote' }));
      await screen.findByText(/Relayer fee: 0\.025 USDC/);
      await user.click(screen.getByRole('button', { name: 'Sign and submit to relayer' }));
      return user;
    }
    const directDisabled = async (user: ReturnType<typeof userEvent.setup>): Promise<boolean> => {
      await user.click(screen.getByLabelText(/Directly/));
      return screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled;
    };

    it('an unreachable relayer keeps signing disarmed across a reload until the order is past deadline + margin', async () => {
      const sink: RawSink = { calls: [] };
      const user = await submitRelayed(quoteThen(() => Promise.reject(new TypeError('connection reset'))), sink);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      expect(screen.getByText(/signed order was handed to the relayer/)).toBeTruthy();
      const journal = window.sessionStorage.getItem(SWEEP_JOURNAL_KEY) ?? '';
      expect(journal).toContain(`"deadline":${String(DEADLINE)}`);
      expect(journal).not.toContain(DEST.slice(2));

      appState.resetSweepAttemptsForTests({ keepStorage: true });
      const nav = within(screen.getByRole('navigation', { name: 'Main' }));
      await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
      await user.click(nav.getByRole('button', { name: 'Sweep' }));
      await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
      await screen.findByText('5 USDC');
      expect(screen.getByText('Outcome unknown')).toBeTruthy();
      expect(await directDisabled(user)).toBe(true);

      // Within the margin after the deadline the order is not yet final.
      sink.blockTimestamp = DEADLINE + 600;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText(/no finalized block is far enough past its deadline/)).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);

      sink.blockTimestamp = DEADLINE + 601;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Order expired unused')).toBeTruthy();
      expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toContain('"expired"');
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(false);
    });

    it('a used order nonce resolves the lock as executed', async () => {
      const sink: RawSink = { calls: [] };
      const user = await submitRelayed(quoteThen(() => Promise.resolve(new Response(JSON.stringify({ error: 'send_failed' }), { status: 503 }))), sink);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      expect(await directDisabled(user)).toBe(true);
      // Without a finalized block the check fails honestly instead of claiming "not executed".
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText(/Could not check the order on chain/)).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(true);
      sink.blockTimestamp = 1_800_000_010;
      sink.nonceUsed = true;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Order executed on chain')).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(false);
    });

    it.each([
      ['permit_expired', 422, /permit had already expired/, false],
      ['permit_failed', 422, /simulation failed while a permit was in use/, true],
      ['permit_not_supported', 422, /does not accept standard ERC-2612 permits/, true],
      ['permit_value_too_low', 422, /permit did not cover the full amount/, false],
      ['insufficient_allowance', 422, /no allowance and no usable permit/, true],
      ['owner_failure_limit', 429, /too many failed sweep attempts/, false],
    ])('%s: shows a specific permit message, releases the lock, and never retries', async (code, status, re, direct) => {
      const sink: RawSink = { calls: [] };
      let submits = 0;
      const user = await submitRelayed(quoteThen(() => { submits += 1; return Promise.resolve(new Response(JSON.stringify({ error: { code } }), { status })); }), sink);
      expect(await screen.findByText(re)).toBeTruthy();
      expect(submits).toBe(1);
      expect(screen.queryByText(/The relayer refused the request: HTTP/)).toBeNull();
      if (direct) expect(screen.getByText(/sweep directly instead/)).toBeTruthy();
      else expect(screen.queryByText(/sweep directly instead/)).toBeNull();
      expect(await screen.findByText('Relayer refused the order')).toBeTruthy();
      expect(await directDisabled(user)).toBe(false);
    });

    it('permit_failed: does not claim the token rejected the permit, since the token transfer itself may have failed', async () => {
      // The relayer maps both a generic simulation revert and token_transfer_failed (e.g. a fee-on-transfer token) to
      // permit_failed while a permit is in use, so the copy must not assert that the permit was the cause.
      const sink: RawSink = { calls: [] };
      await submitRelayed(quoteThen(() => Promise.resolve(new Response(JSON.stringify({ error: { code: 'permit_failed' } }), { status: 422 }))), sink);
      const shown = await screen.findByText(/while a permit was in use/);
      const text = shown.textContent ?? '';
      expect(text).not.toMatch(/token rejected the permit/i);
      expect(text).toMatch(/token transfer itself/);
      expect(text).toMatch(/fee on transfer/);
      expect(text).toMatch(/Nothing was moved/);
      expect(text).toMatch(/not be retried automatically/);
    });

    it.each([
      ['409 nonce_used', 409, JSON.stringify({ error: { code: 'nonce_used' } })],
      ['503 send_failed', 503, JSON.stringify({ error: { code: 'send_failed' } })],
      ['403 from a CDN/WAF without the relayer envelope', 403, '<html>blocked</html>'],
      ['422 with an unknown class', 422, JSON.stringify({ error: { code: 'brand_new_code' } })],
    ])('%s: the order may have been broadcast, so the lock stays', async (_n, status, body) => {
      const sink: RawSink = { calls: [] };
      const user = await submitRelayed(quoteThen(() => Promise.resolve(new Response(body, { status }))), sink);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      expect(await directDisabled(user)).toBe(true);
    });

    it('an accepted order keeps its lock until the chain shows it executed; the relayer hash is labelled unverified', async () => {
      const sink: RawSink = { calls: [] };
      const user = await submitRelayed(quoteThen(() => Promise.resolve(new Response(JSON.stringify({ txHash: `0x${'36'.repeat(32)}` }), { status: 200 }))), sink);
      expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);
      expect(screen.getByText(/reported by the relayer, not verified/)).toBeTruthy();
      expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toContain('"order"');
      expect(await directDisabled(user)).toBe(true);
      sink.blockTimestamp = 1_800_000_010;
      sink.nonceUsed = true;
      const before = (sink.calls ?? []).length;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Order executed on chain')).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: REVIEW_DIRECT }).disabled).toBe(false);
      expect((sink.calls ?? []).slice(before)).not.toContain('eth_getTransactionReceipt');
    });

    it('an explicit pre-broadcast refusal (HTTP 4xx) releases the lock', async () => {
      const sink: RawSink = { calls: [] };
      const user = await submitRelayed(quoteThen(() => Promise.resolve(new Response(JSON.stringify({ error: { code: 'quote_expired' } }), { status: 410 }))), sink);
      expect(await screen.findByText('Relayer refused the order')).toBeTruthy();
      expect(screen.getByText(/relies on the relayer/)).toBeTruthy();
      expect(screen.getByText(/HTTP 410 \(quote_expired\)/)).toBeTruthy();
      expect(window.sessionStorage.getItem(SWEEP_JOURNAL_KEY)).toContain('"refused"');
      expect(await directDisabled(user)).toBe(false);
    });

    it('nothing is posted to the relayer when the lock cannot be persisted', async () => {
      const posted: string[] = [];
      const fetchFn: Services['fetchFn'] = (url) => {
        posted.push(url);
        if (url.endsWith('/v1/quote')) return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_100, quoteToken: 'tok' })));
        return Promise.resolve(new Response(JSON.stringify({ txHash: `0x${'34'.repeat(32)}` })));
      };
      const user = await toSweep({ relayer: true, fetchFn });
      await screen.findByText('5 USDC');
      await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
      await user.click(screen.getByRole('button', { name: 'Get relayer quote' }));
      await screen.findByText(/Relayer fee: 0\.025 USDC/);
      const proto = Object.getPrototypeOf(window.sessionStorage) as Storage;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'setItem')!;
      const original = descriptor.value as (this: Storage, k: string, v: string) => void;
      proto.setItem = function (this: Storage, k: string, v: string): void {
        if (k === SWEEP_JOURNAL_KEY) throw new DOMException('quota', 'QuotaExceededError');
        original.call(this, k, v);
      };
      try {
        await user.click(screen.getByRole('button', { name: 'Sign and submit to relayer' }));
        expect(await screen.findByText('Signing disabled in this tab')).toBeTruthy();
      } finally {
        Object.defineProperty(proto, 'setItem', descriptor);
      }
      // Only the quote and the relayer's public settings were requested; no order was posted.
      expect(posted).toEqual(['https://relay.test/v1/quote', 'https://relay.test/v1/info']);
    });
  });
});

describe('L1-02: the vault step-up belongs to the loaded keys', () => {
  it('keeps asking for the vault passphrase after the saved vault is deleted', async () => {
    const raw: RawSink = {};
    const user = await toSweep({ raw, vaultPass: VAULT_PASS });
    await screen.findByText('5 USDC');
    await vaultStore.delete((await vaultStore.get())!);   // another tab, or "clear site data"
    // Leave and come back: the view now finds no saved vault, but these keys stay tied to it.
    const nav = within(screen.getByRole('navigation', { name: 'Main' }));
    await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
    await user.click(nav.getByRole('button', { name: 'Sweep' }));
    await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
    await screen.findByText('5 USDC');
    expect(screen.getByLabelText('Vault passphrase (required for each sweep action)')).toBeTruthy();
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
    expect((await screen.findByRole('alert', {}, { timeout: 30_000 })).textContent).toMatch(/Wrong passphrase/);
    expect(raw.raw).toBeUndefined();
    await user.type(screen.getByLabelText('Vault passphrase (required for each sweep action)'), VAULT_PASS);
    await user.click(screen.getByRole('button', { name: REVIEW_DIRECT }));
    const sign = await screen.findByRole('button', { name: SIGN_DIRECT }, { timeout: 30_000 });
    await user.type(screen.getByLabelText('Vault passphrase (required for each sweep action)'), VAULT_PASS);
    await user.click(sign);
    expect(await screen.findByText('Submitted', {}, { timeout: 30_000 })).toBeTruthy();
    expect(raw.raw).toMatch(/^0x02/);
  });
});

describe('G2-05: the vault passphrase field keeps nothing typed', () => {
  it('an idle lock clears a typed vault passphrase and its value attribute, also while the keys stay loaded', async () => {
    await toSweep({ vaultPass: VAULT_PASS });
    await screen.findByText('5 USDC');
    const field = screen.getByLabelText<HTMLInputElement>('Vault passphrase (required for each sweep action)');
    fireEvent.change(field, { target: { value: VAULT_PASS } });
    expect(field.getAttribute('value')).toBe(VAULT_PASS);
    act(() => { notifyAppLock('idle'); });
    expect(field.value).toBe('');
    expect(field.getAttribute('value') ?? '').toBe('');
  });
});

describe('G2-06: the sweep step-up is not offered to the browser password manager', () => {
  it('uses autocomplete="off" and a non-credential name, and says not to let the browser save it', async () => {
    await toSweep({ vaultPass: VAULT_PASS });
    await screen.findByText('5 USDC');
    const field = screen.getByLabelText('Vault passphrase (required for each sweep action)');
    expect(field.getAttribute('autocomplete')).toBe('off');
    expect(field.getAttribute('name')).toBe('ghostpay-step-up-sweep');
    expect(document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent).toMatch(/Do not let your browser save it\.$/);
  });
});
