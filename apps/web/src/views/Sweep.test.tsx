// @vitest-environment jsdom
import { ANNOUNCEMENT_TOPIC, ChainAdapterError, eip712DomainSeparator, erc20Abi, erc20MetadataAbi, erc2612PermitAbi, ghostPaySweepRelayerAbi, type RpcLog } from '@ghostpay/chain-adapters';
import { buildNativeMetadata, deriveStealthPayment } from '@ghostpay/core-crypto';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseTransaction } from 'viem/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Services } from '../lib/services';
import * as sweepLib from '../lib/sweep';
import { clearSession, generateSession, getSessionPublic } from '../lib/session';
import { checkDestinationReuse } from '../lib/destinationReuse';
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

beforeEach(async () => {
  // Drain a refresh the previous test left in flight, so it cannot write the mirror after storage is cleared.
  await appState.refreshSweepAttemptsForTests(true);
  clearSession();
  vaultStore = new MemoryKeyVaultStore();
  setKeyVaultStoreForTests(vaultStore);
  window.localStorage.clear();
  window.sessionStorage.clear();
  appState.resetSweepAttemptsForTests();
  await appState.refreshSweepAttemptsForTests();
  window.history.replaceState(null, '', '/');
});

afterEach(() => { setKeyVaultStoreForTests(undefined); });

const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id) });
const DEST = '0x6666666666666666666666666666666666666666';
const NONCE_USED_SELECTOR = encodeFunctionData({ abi: ghostPaySweepRelayerAbi, functionName: 'nonceUsed', args: [DEST, 0n] }).slice(0, 10);
const TOKEN = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const minedBlock = { number: '0x64', hash: `0x${'f1'.repeat(32)}` };
const minedReceipt = (transactionHash: unknown) =>
  ({ transactionHash, status: '0x1', blockNumber: minedBlock.number, blockHash: minedBlock.hash });
const VAULT_PASS = 'violet comet maple lantern';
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
  latestNonce?: string;
  pendingNonce?: string;
  /** The dry-run eth_call (transfer or plain value call) fails the way a node without eth_call support answers. */
  dryRunBlind?: boolean;
  /** Index in `raws` of the transaction that is mined: only its hash has a receipt (overrides `receiptOk`). */
  mined?: number;
  pendingAbsent?: boolean;
  receiptFailed?: boolean;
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
        if (params[1] === 'finalized') return rawSink.finalizedNonce ?? '0x0';
        return (params[1] === 'pending' ? rawSink.pendingNonce ?? rawSink.latestNonce : rawSink.latestNonce) ?? '0x0';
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
        if (params[0] === minedBlock.number) return minedBlock;
        if (params[0] === 'finalized' && rawSink.blockTimestamp !== undefined) return { hash: `0x${'f1'.repeat(32)}`, number: '0x64', timestamp: `0x${rawSink.blockTimestamp.toString(16)}` };
        if (params[0] === 'finalized') throw new ChainAdapterError('RPC_FAILURE', 'finalized not supported');
        return undefined;
      case 'eth_getTransactionByHash':
        return rawSink.pendingAbsent === true ? null : { hash: params[0] };
      case 'eth_getTransactionReceipt': {
        if (rawSink.receiptFailed === true) throw new Error('receipt unavailable');
        if (rawSink.mined !== undefined) {
          const mined = rawSink.raws?.[rawSink.mined];
          return mined !== undefined && keccak256(mined as `0x${string}`) === params[0] ? minedReceipt(params[0]) : null;
        }
        return rawSink.receiptOk === true && rawSink.raw !== undefined ? minedReceipt(keccak256(rawSink.raw as `0x${string}`)) : null;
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
  await user.click((await screen.findAllByRole('button', { name: /^Sweep this payment\b/ }))[0]!);
  await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
  return user;
}

async function submitDirect(user: ReturnType<typeof userEvent.setup>, replacement = false): Promise<void> {
  const review = screen.getByRole<HTMLButtonElement>('button', { name: replacement ? 'Review replacement' : 'Review direct sweep' });
  await user.click(review);
  await waitFor(() => { expect(review.disabled).toBe(false); });
  const sign = screen.getByRole<HTMLButtonElement>('button', { name: replacement ? 'Sign a replacement with the same nonce' : 'Sign and broadcast directly' });
  if (!sign.disabled) await user.click(sign);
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
    await submitDirect(user);
    expect((await screen.findByRole('alert', {}, { timeout: 30_000 })).textContent).toMatch(/Wrong passphrase/);
    expect(raw.raw).toBeUndefined();

    await user.type(screen.getByLabelText('Vault passphrase (required for each sweep action)'), VAULT_PASS);
    await submitDirect(user);
    expect(await screen.findByText('Submitted', {}, { timeout: 30_000 })).toBeTruthy();
    expect(raw.raw).toMatch(/^0x02/);
    expect(screen.getByLabelText<HTMLInputElement>('Vault passphrase (required for each sweep action)').value).toBe('');
  });

  it('shows the on-chain balance, the linkability notice, and sweeps directly with a verified signed transaction', async () => {
    const raw: { raw?: string } = {};
    const user = await toSweep({ raw });
    expect(await screen.findByText('5 USDC')).toBeTruthy();
    expect(screen.getByText('The payer can follow this sweep')).toBeTruthy();
    expect(screen.getByText(/never shown or stored/)).toBeTruthy();
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), 'nope');
    await submitDirect(user);
    expect((await screen.findByRole('alert')).textContent).toMatch(/valid destination/);
    await user.clear(screen.getByLabelText('Destination address (your own wallet)'));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), FAKE_ROUTER);
    await submitDirect(user);
    expect((await screen.findByRole('alert')).textContent).toMatch(/GhostPay contract or the fee recipient/);
    await user.clear(screen.getByLabelText('Destination address (your own wallet)'));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await submitDirect(user);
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
    await submitDirect(user);
    expect(await screen.findByText('Submitted')).toBeTruthy();
    expect(raw.raw).toMatch(/^0x02/);
  });

  it('renders the address-reuse warning for a destination this tab already swept to, for this or another seller profile', async () => {
    // Destination-reuse records live in sessionStorage, which the shared beforeEach no longer clears (the sweep journal
    // moved to localStorage in REC-P1-03). Start from an empty record so an earlier test's sweep to DEST cannot leak in.
    window.sessionStorage.clear();
    const raw: { raw?: string } = {};
    const user = await toSweep({ raw });
    expect(await screen.findByText('5 USDC')).toBeTruthy();
    const seller = getSessionPublic()?.metaAddress;
    expect(seller).toMatch(/^st:/);
    const destination = screen.getByLabelText('Destination address (your own wallet)');
    // A fresh destination raises no reuse warning.
    await user.type(destination, DEST);
    expect(screen.queryByText(/You previously submitted a sweep to this destination/)).toBeNull();
    // An earlier accepted sweep from this seller profile to DEST on Base Sepolia, recorded the way Sweep records it.
    checkDestinationReuse({ kind: 'sweep', metaAddress: seller! }, 84532, DEST, true);
    await user.clear(destination);
    await user.type(destination, DEST);
    expect(await screen.findByText(/You previously submitted a sweep to this destination from this seller profile on this network/)).toBeTruthy();
    // The same destination used by a different seller profile in this tab: linking the two profiles is named.
    window.sessionStorage.clear();
    checkDestinationReuse({ kind: 'sweep', metaAddress: 'st:eth:0xother' }, 84532, DEST, true);
    await user.clear(destination);
    await user.type(destination, DEST);
    expect(await screen.findByText(/from a different seller profile on this network in this tab/)).toBeTruthy();
    // Advisory only: the sweep stays available.
    await user.click(screen.getByLabelText(/Directly/));
    await submitDirect(user);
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
    await submitDirect(user);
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
    await submitDirect(user);
    expect((await screen.findByRole('alert')).textContent).toMatch(/no native coin for gas.*publicly links that wallet to this payment/);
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
    // The journal panel keeps signing disarmed and displays the relayed hash once.
    expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);
    expect(screen.getAllByText(`0x${'34'.repeat(32)}`)).toHaveLength(1);
    expect(posted).toEqual(['https://relay.test/v1/quote', 'https://relay.test/v1/sweep']);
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
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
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
    expect(screen.getByLabelText<HTMLInputElement>(/^Through the relayer/).disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>(/^Directly/).checked).toBe(true);
    expect(screen.queryByRole('button', { name: 'Get relayer quote' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false);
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
    expect(screen.queryByRole('button', { name: 'Sign and broadcast directly' })).toBeNull();
    expect(sink.calls).toEqual(reads);
    expect(sink.raws).toEqual([]);
    expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([]);
  });

  it('refuses a direct sweep end to end when the session is cleared while the pre-handoff gas price read is held', async () => {
    let release: (price: string) => void = () => undefined;
    const held = new Promise<string>((resolve) => { release = resolve; });
    let settled: () => void = () => undefined;
    const completed = new Promise<void>((resolve) => { settled = resolve; });
    const original = sweepLib.directSweep;
    const wrapper = vi.spyOn(sweepLib, 'directSweep').mockImplementation(async (...args: Parameters<typeof original>) => {
      try { return await original(...args); } finally { settled(); }
    });
    const raws: string[] = [];
    const sink: RawSink = { calls: [], raws };
    const user = await toSweep({ raw: sink });
    try {
      await screen.findByText('5 USDC');
      await user.click(screen.getByLabelText(/Directly/));
      await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
      await user.click(screen.getByRole('button', { name: 'Review direct sweep' }));
      await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false); });
      sink.gasPriceHold = () => held;
      await user.click(screen.getByRole('button', { name: 'Sign and broadcast directly' }));
      await waitFor(() => { expect(sink.calls?.filter((method) => method === 'eth_gasPrice')).toHaveLength(2); });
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
      expect(screen.queryByRole('button', { name: 'Sign and broadcast directly' })).toBeNull();
      expect(sink.calls).toEqual(reads);
      expect(raws).toHaveLength(0);
      expect(sink.calls).not.toContain('eth_sendRawTransaction');
      expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([]);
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
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
  });
  it('GP-SWEEP-OUTCOME-01: an uncertain broadcast shows the expected hash and keeps signing disarmed across navigation', async () => {
    (appState as unknown as { resetSweepAttemptsForTests?: () => void }).resetSweepAttemptsForTests?.();
    const sink: RawSink = { sendFail: true, calls: [] };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    const countOf = (m: string): number => (sink.calls ?? []).filter((c) => c === m).length;
    await submitDirect(user);
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    const expectedHash = keccak256(sink.raw as `0x${string}`);
    expect(screen.getByText(expectedHash)).toBeTruthy();
    expect(screen.queryByText('Submitted')).toBeNull();
    // The bytes may be on the network, so the page must not say that nothing was sent.
    expect(screen.queryByText(/Nothing was sent|sent nothing/)).toBeNull();
    const sends = countOf('eth_sendRawTransaction');
    const nonceReads = countOf('eth_getTransactionCount');
    expect(sends).toBe(1);
    const sign = screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' });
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
    const again = screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' });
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
    await submitDirect(user);
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    const expectedHash = keccak256(sink.raw as `0x${string}`);
    const sends = (sink.calls ?? []).filter((c) => c === 'eth_sendRawTransaction').length;
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toContain(expectedHash);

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
    const again = screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' });
    expect(again.disabled).toBe(true);
    await user.click(again);
    expect((sink.calls ?? []).filter((c) => c === 'eth_sendRawTransaction').length).toBe(sends);
  });

  it('GP-SWEEP-OUTCOME-01: an unreadable sweep journal disarms signing instead of trusting empty memory', async () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    appState.resetSweepAttemptsForTests({ keepStorage: true });
    const sink: RawSink = { calls: [] };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    expect(screen.getByText('Signing disabled until the sweep record is reviewed')).toBeTruthy();
    const sign = screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' });
    expect(sign.disabled).toBe(true);
    await user.click(sign);
    expect(sink.calls ?? []).not.toContain('eth_sendRawTransaction');
  });

  it('REC-P1-03: an unreadable journal is discarded only by an explicit two-step action, then signing is armed again', async () => {
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, '{not json');
    appState.resetSweepAttemptsForTests({ keepStorage: true });
    const user = await toSweep({ raw: { calls: [] } });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    expect(screen.getByText(/check every address you swept from/i).textContent).toMatch(/different nonces or relayed orders/);
    await user.click(screen.getByRole('button', { name: 'Review and discard conflicting or unreadable records' }));
    // One click only asks for confirmation: the record is still there and signing is still disarmed.
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBe('{not json');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'I checked every address. Discard the conflicting or unreadable records.' }));
    await waitFor(() => { expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toBeNull(); });
    expect(screen.queryByText('Signing disabled until the sweep record is reviewed')).toBeNull();
    await waitFor(() => { expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false); });
  });

  it('discarding the unreadable part keeps the saved lock of another address in the journal', async () => {
    const other = { chainId: 84532, owner: '0x6666666666666666666666666666666666666666', nonce: 2, expectedHash: `0x${'b2'.repeat(32)}`, status: 'submitted' };
    window.localStorage.setItem(SWEEP_JOURNAL_KEY, JSON.stringify([other, { chainId: 'bad' }]));
    appState.resetSweepAttemptsForTests({ keepStorage: true });
    const user = await toSweep({ raw: { calls: [] } });
    await screen.findByText('5 USDC');
    await user.click(screen.getByRole('button', { name: 'Review and discard conflicting or unreadable records' }));
    await user.click(screen.getByRole('button', { name: 'I checked every address. Discard the conflicting or unreadable records.' }));
    await waitFor(() => { expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([other]); });
    expect(screen.queryByText('Signing disabled until the sweep record is reviewed')).toBeNull();
  });

  it('GP-SWEEP-OUTCOME-01: the lock is persisted before handoff, so a reload during a pending send stays disarmed; resolving it re-arms', async () => {
    const sink: RawSink = { sendHang: true, calls: [] };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await submitDirect(user);
    await waitFor(() => { expect(sink.calls).toContain('eth_sendRawTransaction'); });
    const expectedHash = keccak256(sink.raw as `0x${string}`);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toContain(expectedHash);
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).not.toContain(DEST.slice(2));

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
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);

    sink.receiptOk = true;
    await user.click(screen.getByRole('button', { name: 'Check status' }));
    expect(await screen.findByText('Included on chain')).toBeTruthy();
    expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toContain('"included"');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false);
  });

  it('GP-SWEEP-OUTCOME-01: if the lock cannot be persisted before handoff, nothing is broadcast', async () => {
    const sink: RawSink = { calls: [] };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    const proto = Object.getPrototypeOf(window.localStorage) as Storage;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'setItem')!;
    const original = descriptor.value as (this: Storage, k: string, v: string) => void;
    proto.setItem = function (this: Storage, k: string, v: string): void {
      if (k === SWEEP_JOURNAL_KEY) throw new DOMException('quota', 'QuotaExceededError');
      original.call(this, k, v);
    };
    try {
      await submitDirect(user);
      expect(await screen.findByText('Signing disabled until the sweep record is reviewed')).toBeTruthy();
      expect(screen.getByText(/signed transaction may already be on the network/)).toBeTruthy();
      expect(screen.getByText(/close tabs running older versions of GhostPay/)).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Re-read the saved record' }));
      expect(await screen.findByText(/could not complete recovery/)).toBeTruthy();
      expect(screen.queryByText(/record could not be removed/)).toBeNull();
    } finally {
      Object.defineProperty(proto, 'setItem', descriptor);
    }
    expect(sink.calls ?? []).not.toContain('eth_sendRawTransaction');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Re-read the saved record' }));
    await waitFor(() => { expect(screen.queryByText('Signing disabled until the sweep record is reviewed')).toBeNull(); });
    expect(screen.queryByText(/saved sweep attempt record is unavailable or invalid/)).toBeNull();
    expect(screen.getByText('Outcome unknown')).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
    expect(sink.calls ?? []).not.toContain('eth_sendRawTransaction');
  });

  describe('L2-F2: native sweeps on OP Stack, and unjamming a lock by a same-nonce replacement', () => {
    const fill = async (user: ReturnType<typeof userEvent.setup>): Promise<void> => {
      await user.click(screen.getByLabelText(/Directly/));
      await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    };
    const RESIGN = 'Sign a replacement with the same nonce';

    it('a native payment on Base Sepolia is swept with the L1 data fee kept back, so the node accepts it', async () => {
      const sink: RawSink = { calls: [], estimate: '0x5208', l1Fee: 3_000_000_000_000n };
      const user = await toSweep({ nativePayment: true, raw: sink });
      expect(await screen.findByText('0.1 ETH')).toBeTruthy();
      await fill(user);
      expect(screen.getByLabelText<HTMLInputElement>(/^Directly/).checked).toBe(true);
      expect(screen.getByLabelText<HTMLInputElement>(/^Through the relayer/).disabled).toBe(true);
      const sign = screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' });
      expect(sign.disabled).toBe(true);
      await user.click(screen.getByRole('button', { name: 'Review direct sweep' }));
      const preview = await screen.findByRole('region', { name: 'Review direct sweep' });
      expect(preview.textContent).toContain(DEST);
      expect(preview.textContent).toContain('0.000042 ETH');
      expect(preview.textContent).toContain('0.000006 ETH');
      expect(preview.textContent).toContain('0.000048 ETH');
      expect(preview.textContent).toContain('0.099952 ETH');
      expect(preview.textContent).toContain('Transfer simulation succeeded.');
      expect(sink.calls).not.toContain('eth_sendRawTransaction');
      expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([]);
      await user.click(sign);
      expect(await screen.findByText('Submitted')).toBeTruthy();
      const tx = parseTransaction(sink.raw as `0x${string}`);
      expect(tx.value).toBe(10n ** 17n - 21_000n * 2_000_000_000n - 2n * 3_000_000_000_000n);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
    });

    it.each([
      { asset: 'native coin', native: true, balance: '0.1 ETH', gas: '21000',
        cap: 'You pay at most 0.000048 ETH in network fees. Any part the network does not use stays at the one-time address.' },
      { asset: 'token', native: false, balance: '5 USDC', gas: '60000',
        cap: 'You should pay at most 0.000126 ETH in network fees. This chain sets part of the fee when it processes the transaction, so a sudden price rise could make it higher. Any part the network does not use stays at the one-time address.' },
    ])('the $asset review shows the gas limit, the price cap, the most to pay and where unused fees stay', async ({ native, balance, gas, cap }) => {
      const user = await toSweep({ nativePayment: native, raw: { ...(native ? { estimate: '0x5208' } : {}), l1Fee: 3_000_000_000_000n } });
      expect(await screen.findByText(balance)).toBeTruthy();
      await fill(user);
      await user.click(screen.getByRole('button', { name: 'Review direct sweep' }));
      const preview = within(await screen.findByRole('region', { name: 'Review direct sweep' }));
      expect(preview.getByText('Gas limit').nextElementSibling?.textContent).toBe(gas);
      expect(preview.getByText('Highest price per unit of gas').nextElementSibling?.textContent).toBe('2 gwei');
      expect(preview.getByText(cap)).toBeTruthy();
    });

    it.each(['fee reserve', 'gas price', 'simulation'] as const)('requires a fresh review when the %s changes before confirmation', async (change) => {
      const sink: RawSink = { calls: [], l1Fee: 100n };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await user.click(screen.getByRole('button', { name: 'Review direct sweep' }));
      const preview = await screen.findByRole('region', { name: 'Review direct sweep' });
      expect(preview.textContent).toContain('5 USDC');
      expect(preview.textContent).toContain('0.0001200000000002 ETH');
      if (change === 'fee reserve') sink.l1Fee = 101n;
      if (change === 'gas price') sink.gasPrice = '0x77359400';
      if (change === 'simulation') sink.dryRunBlind = true;
      await user.click(screen.getByRole('button', { name: 'Sign and broadcast directly' }));
      expect((await screen.findByRole('alert')).textContent).toMatch(/review changed/i);
      expect(screen.queryByRole('region', { name: 'Review direct sweep' })).toBeNull();
      expect(sink.calls).not.toContain('eth_sendRawTransaction');
      expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([]);
      await submitDirect(user);
      expect(await screen.findByText('Submitted')).toBeTruthy();
    });

    it('a confirmation that fails on a read leads back to a fresh review, which can then be signed', async () => {
      const sink: RawSink = { calls: [], raws: [] };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await user.click(screen.getByRole('button', { name: 'Review direct sweep' }));
      await screen.findByRole('region', { name: 'Review direct sweep' });
      sink.gasPriceHold = () => Promise.reject(new ChainAdapterError('RPC_FAILURE', 'connection reset'));
      await user.click(screen.getByRole('button', { name: 'Sign and broadcast directly' }));
      expect((await screen.findByRole('alert')).textContent).toMatch(/This attempt sent nothing\. Review the sweep again before signing\./);
      expect(screen.queryByRole('region', { name: 'Review direct sweep' })).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false);
      expect(sink.raws).toEqual([]);
      delete sink.gasPriceHold;
      await submitDirect(user);
      expect(await screen.findByText('Submitted')).toBeTruthy();
      expect(sink.raws).toHaveLength(1);
    });

    // An earlier transfer moved the money, or may have: the page must not say that nothing was sent or ask for a new review.
    const SENT_NOTHING = /sent nothing|Nothing was sent|Review the sweep again/;

    it('a sweep that another browser may have sent is reported without advice to review again', async () => {
      const sink: RawSink = { calls: [], raws: [] };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await user.click(screen.getByRole('button', { name: 'Review direct sweep' }));
      await screen.findByRole('region', { name: 'Review direct sweep' });
      sink.pendingNonce = '0x1';
      await user.click(screen.getByRole('button', { name: 'Sign and broadcast directly' }));
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toMatch(/may still be pending\. Check its status/);
      expect(alert.textContent).not.toMatch(SENT_NOTHING);
      expect(sink.raws).toEqual([]);
    });

    it('a replacement refused because the first sweep was mined is reported without advice to review again', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
      await screen.findByText('Outcome unknown');
      await user.click(screen.getByRole('button', { name: 'Review replacement' }));
      await screen.findByRole('region', { name: 'Review replacement' });
      sink.latestNonce = '0x1';
      await user.click(screen.getByRole('button', { name: RESIGN }));
      const alert = await screen.findByText(/already on chain, so a replacement could never be included/);
      expect(alert.textContent).not.toMatch(SENT_NOTHING);
      expect(screen.queryByText(SENT_NOTHING)).toBeNull();
      expect(sink.raws).toHaveLength(1);
    });

    it('B-R3: an ERC-20 sweep whose native coin covers the gas but not the L1 data fee is refused before signing, so no lock jams', async () => {
      const sink: RawSink = { calls: [], raws: [], l1Fee: 5_000_000_000_000n };
      const user = await toSweep({ raw: sink, native: 60_000n * 2_000_000_000n + 1n });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
      expect((await screen.findByRole('alert')).textContent).toMatch(
        /not hold enough native coin for the network fee, including the L1 data fee.*publicly links that wallet to this payment/,
      );
      expect(sink.raws).toHaveLength(0);
      expect(screen.queryByText('Outcome unknown')).toBeNull();
      // The authoritative journal is mirrored after every commit (FABLE-P1), so an empty journal reads as `[]`, not as a
      // missing key: what matters is that no lock was recorded.
      expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]')).toEqual([]);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false);
    });

    it('a sweep the node rejected keeps its lock; a replacement with the same nonce takes it over and can resolve it', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      const first = keccak256(sink.raws?.[0] as `0x${string}`);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
      expect(screen.getByText(/so at most one of them can ever be included/)).toBeTruthy();

      sink.gasPrice = '0x77359400'; // the fee moved meanwhile, so the replacement differs from the first transaction
      await submitDirect(user, true);
      expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);
      expect(sink.raws).toHaveLength(2);
      const second = keccak256(sink.raws?.[1] as `0x${string}`);
      expect(second).not.toBe(first);
      expect(parseTransaction(sink.raws?.[1] as `0x${string}`).nonce).toBe(parseTransaction(sink.raws?.[0] as `0x${string}`).nonce);
      // B-R5: the lock tracks the replacement and still records the first transaction, which could be the one mined.
      expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '')).toMatchObject([{ expectedHash: second, otherHashes: [first], status: 'submitted' }]);
      expect(screen.getByText(second)).toBeTruthy();
      // The node accepted the replacement: no further same-nonce re-sign is offered.
      expect(screen.queryByRole('button', { name: RESIGN })).toBeNull();
      // Still unresolved: a new sweep (another nonce) stays disarmed until the replacement's receipt is seen.
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
      sink.receiptOk = true;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Included on chain')).toBeTruthy();
      expect(screen.queryByRole('button', { name: RESIGN })).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false);
    });

    it('refuses replacement at the journal hash limit before signing, including after reload', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
      await screen.findByText('Outcome unknown');
      const lock = (JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '[]') as import('../lib/sweep').SweepLock[])[0]!;
      await act(async () => { await appState.recordSweepAttempt({ ...lock, otherHashes: [1, 2, 3].map((n) => `0x${n.toString(16).padStart(64, '0')}` as const) }); });
      expect(screen.queryByRole('button', { name: RESIGN })).toBeNull();
      expect(screen.getByText(/Replacement limit reached/)).toBeTruthy();
      // A submitted-at-cap lock can become uncertain again, but still cannot gain another hash slot.
      sink.pendingAbsent = true;
      await act(async () => { await appState.recordSweepAttempt({ ...appState.getSweepAttempt(lock.chainId, lock.owner)!, status: 'submitted' }); });
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText(/The configured RPC no longer reports/)).toBeTruthy();
      expect(screen.queryByRole('button', { name: RESIGN })).toBeNull();
      appState.resetSweepAttemptsForTests({ keepStorage: true });
      const nav = within(screen.getByRole('navigation', { name: 'Main' }));
      await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
      await user.click(nav.getByRole('button', { name: 'Sweep' }));
      await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
      await screen.findByText('5 USDC');
      await user.click(screen.getByLabelText(/Directly/));
      expect(screen.queryByRole('button', { name: RESIGN })).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
      expect(sink.raws).toHaveLength(1);
    });

    it('recovers a submitted transaction absent from the RPC without unlocking a new nonce', async () => {
      const sink: RawSink = { calls: [], raws: [], pendingAbsent: true };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
      await screen.findByText('Submitted');
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      expect(screen.getByText(/does not prove they were dropped/)).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
      sink.gasPrice = '0x77359400';
      await submitDirect(user, true);
      expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);
      expect(sink.raws).toHaveLength(2);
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
      await submitDirect(user);
      await screen.findByText('Outcome unknown');
      // The funds may have moved: the destination was remembered at handoff, not only after a confirmed broadcast.
      expect(screen.getByText(/previously submitted a sweep to this destination/)).toBeTruthy();
      sink.receiptFailed = true;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText(/outcome is still unknown/)).toBeTruthy();
      expect(screen.queryByText(/No receipt found/)).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
    });

    it('B-R7: the unknown-outcome notice of a direct lock agrees with the same-nonce replacement it offers', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      expect(screen.getByText(/so a new sweep is disabled/)).toBeTruthy();
      expect(screen.queryByText(/signing a new one is disabled/i)).toBeNull();
      expect(screen.getByRole('button', { name: RESIGN })).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
    });

    // #286 item 5: the error alert is spoken aloud, so it names no transaction hash. The expected hash stays on screen in
    // the recorded attempt (outside any live region), with its copy button, so the user can still look it up.
    it('keeps the expected hash of an uncertain direct sweep out of the alert and on screen in the attempt', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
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
      await submitDirect(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      sink.gasPrice = '0x77359400';
      await submitDirect(user, true);
      await waitFor(() => { expect(sink.raws).toHaveLength(2); });
      const second = keccak256(sink.raws?.[1] as `0x${string}`);
      expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '')).toMatchObject([{ expectedHash: second, otherHashes: [keccak256(sink.raws?.[0] as `0x${string}`)], status: 'unknown-after-handoff' }]);

      appState.resetSweepAttemptsForTests({ keepStorage: true });
      const nav = within(screen.getByRole('navigation', { name: 'Main' }));
      await user.click(nav.getByRole('button', { name: 'Scan and receive' }));
      await user.click(nav.getByRole('button', { name: 'Sweep' }));
      await user.click(screen.getByRole('button', { name: 'Read balance from the Settings RPC' }));
      await screen.findByText('5 USDC');
      await user.click(screen.getByLabelText(/Directly/));
      expect(screen.getByText('Outcome unknown')).toBeTruthy();
      expect(screen.getByText(second)).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
    });

    it('if the replacement lock cannot be persisted, nothing is broadcast and signing is disarmed', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      // The replacement must differ from the first transaction, so a new lock has to be persisted: an identical re-sign
      // adds nothing to the journal (the authoritative record already holds it and the mirror already matches).
      sink.gasPrice = '0x77359400';
      const proto = Object.getPrototypeOf(window.localStorage) as Storage;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'setItem')!;
      const original = descriptor.value as (this: Storage, k: string, v: string) => void;
      proto.setItem = function (this: Storage, k: string, v: string): void {
        if (k === SWEEP_JOURNAL_KEY) throw new DOMException('quota', 'QuotaExceededError');
        original.call(this, k, v);
      };
      try {
        await submitDirect(user, true);
        expect(await screen.findByText('Signing disabled until the sweep record is reviewed')).toBeTruthy();
      } finally {
        Object.defineProperty(proto, 'setItem', descriptor);
      }
      expect(sink.raws).toHaveLength(1);
      expect(screen.queryByRole('button', { name: RESIGN })).toBeNull();
    });

    it('B-R5: a direct sweep the node accepted (submitted) offers no same-nonce re-sign', async () => {
      const sink: RawSink = { calls: [], raws: [] };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
      expect((await screen.findAllByText('Submitted')).length).toBeGreaterThan(0);
      expect(screen.getByRole('button', { name: 'Check status' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: RESIGN })).toBeNull();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
    });

    it('B-R5: when the first transaction reached the network after all and is mined, the re-signed lock resolves as included', async () => {
      // The first send's answer is lost after the write: the transaction is in the mempool.
      const sink: RawSink = { calls: [], raws: [], sendFail: true };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      const first = keccak256(sink.raws?.[0] as `0x${string}`);
      // The replacement pays 5 % more, so the node refuses it as underpriced; its outcome is unknown again.
      sink.sendFail = false;
      sink.failSends = 1;
      sink.gasPrice = '0x3e95ba80';
      await submitDirect(user, true);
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
      expect(JSON.parse(window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '')).toMatchObject([{ expectedHash: first, otherHashes: [second], status: 'included' }]);
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false);
    });

    it('Check status resolves the lock as replaced once its nonce is final without its own receipt', async () => {
      const sink: RawSink = { calls: [], raws: [], failSends: 1 };
      const user = await toSweep({ raw: sink });
      await screen.findByText('5 USDC');
      await fill(user);
      await submitDirect(user);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText(/No receipt found for this hash yet/)).toBeTruthy();
      sink.finalizedNonce = '0x1';
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Replaced on chain')).toBeTruthy();
      expect(screen.getByText(/can never be included/)).toBeTruthy();
      expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toContain('"replaced"');
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false);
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
      expect(screen.queryByRole('button', { name: RESIGN })).toBeNull();
    });
  });

  it('L2-F1: a sweep whose dry run the RPC cannot run is still sent, with a visible warning', async () => {
    const sink: RawSink = { calls: [], dryRunBlind: true };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await user.click(screen.getByRole('button', { name: 'Review direct sweep' }));
    const review = await screen.findByRole('region', { name: 'Review direct sweep' });
    expect(review.textContent).toMatch(/could not simulate this transfer/);
    expect(sink.calls).not.toContain('eth_sendRawTransaction');
    await user.click(screen.getByRole('button', { name: 'Sign and broadcast directly' }));
    expect(await screen.findByText('Submitted')).toBeTruthy();
    expect(screen.getByText(/could not dry-run this sweep/)).toBeTruthy();
  });

  it('B-R6: the skipped-dry-run warning is shown also when the outcome after handoff is unknown', async () => {
    const sink: RawSink = { calls: [], dryRunBlind: true, sendFail: true };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await submitDirect(user);
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    expect(screen.getByText(/could not dry-run this sweep/)).toBeTruthy();
  });

  it('B-R6: an unknown outcome after a dry run that did run shows no skipped-dry-run warning', async () => {
    const sink: RawSink = { calls: [], sendFail: true };
    const user = await toSweep({ raw: sink });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await submitDirect(user);
    expect(await screen.findByText('Outcome unknown')).toBeTruthy();
    expect(sink.calls).toContain('eth_sendRawTransaction');
    expect(screen.queryByText(/could not dry-run this sweep/)).toBeNull();
  });

  it('L4-02: a deep-scan payment whose announced view tag is wrong can be swept', async () => {
    const sink: RawSink = { calls: [] };
    const user = await toSweep({ raw: sink, wrongTag: true });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    await submitDirect(user);
    expect(await screen.findByText('Submitted')).toBeTruthy();
    expect(sink.raw).toMatch(/^0x02/);
  });

  describe('M1: relayed sweep lock', () => {
    const DEADLINE = 1_800_000_000 + 1200;
    const quoteThen = (sweep: () => Promise<Response>): Services['fetchFn'] => (url) => {
      if (url.endsWith('/v1/quote')) return Promise.resolve(new Response(JSON.stringify({ fee: '25000', feeTo: FAKE_FEE_RECIPIENT, expiresAt: 1_800_000_100, quoteToken: 'tok' })));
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
      return screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled;
    };

    it('an unreachable relayer keeps signing disarmed across a reload until the order is past deadline + margin', async () => {
      const sink: RawSink = { calls: [] };
      const user = await submitRelayed(quoteThen(() => Promise.reject(new TypeError('connection reset'))), sink);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      expect(screen.getByText(/relayer may have received the signed order/)).toBeTruthy();
      const journal = window.localStorage.getItem(SWEEP_JOURNAL_KEY) ?? '';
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
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);

      sink.blockTimestamp = DEADLINE + 601;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Order expired unused')).toBeTruthy();
      expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toContain('"expired"');
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false);
    });

    it('a used order nonce resolves the lock as executed', async () => {
      const sink: RawSink = { calls: [] };
      const user = await submitRelayed(quoteThen(() => Promise.resolve(new Response(JSON.stringify({ error: 'send_failed' }), { status: 503 }))), sink);
      expect(await screen.findByText('Outcome unknown')).toBeTruthy();
      expect(await directDisabled(user)).toBe(true);
      // Without a finalized block the check fails honestly instead of claiming "not executed".
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText(/Could not check the order on chain/)).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Sign and broadcast directly' }).disabled).toBe(true);
      sink.blockTimestamp = 1_800_000_010;
      sink.nonceUsed = true;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Order executed on chain')).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false);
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
      // The relayer's hash is recorded on the lock by an awaited compare-and-swap after the response.
      expect(await screen.findByText(/reported by the relayer, not verified/)).toBeTruthy();
      expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toContain('"order"');
      expect(await directDisabled(user)).toBe(true);
      sink.blockTimestamp = 1_800_000_010;
      sink.nonceUsed = true;
      const before = (sink.calls ?? []).length;
      await user.click(screen.getByRole('button', { name: 'Check status' }));
      expect(await screen.findByText('Order executed on chain')).toBeTruthy();
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' }).disabled).toBe(false);
      expect((sink.calls ?? []).slice(before)).not.toContain('eth_getTransactionReceipt');
    });

    it('an explicit pre-broadcast refusal (HTTP 4xx) releases the lock', async () => {
      const sink: RawSink = { calls: [] };
      const user = await submitRelayed(quoteThen(() => Promise.resolve(new Response(JSON.stringify({ error: { code: 'quote_expired' } }), { status: 410 }))), sink);
      expect(await screen.findByText('Relayer refused the order')).toBeTruthy();
      expect(screen.getByText(/relies on the relayer/)).toBeTruthy();
      expect(screen.getByText(/HTTP 410 \(quote_expired\)/)).toBeTruthy();
      expect(window.localStorage.getItem(SWEEP_JOURNAL_KEY)).toContain('"refused"');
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
      const proto = Object.getPrototypeOf(window.localStorage) as Storage;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'setItem')!;
      const original = descriptor.value as (this: Storage, k: string, v: string) => void;
      proto.setItem = function (this: Storage, k: string, v: string): void {
        if (k === SWEEP_JOURNAL_KEY) throw new DOMException('quota', 'QuotaExceededError');
        original.call(this, k, v);
      };
      try {
        await user.click(screen.getByRole('button', { name: 'Sign and submit to relayer' }));
        expect(await screen.findByText('Signing disabled until the sweep record is reviewed')).toBeTruthy();
      } finally {
        Object.defineProperty(proto, 'setItem', descriptor);
      }
      expect(posted).toEqual(['https://relay.test/v1/quote']);
      // A failed write offers a re-read of the saved record, not a discard; nothing is removed.
      expect(screen.queryByRole('button', { name: 'Review and discard conflicting or unreadable records' })).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Re-read the saved record' }));
      await waitFor(() => { expect(screen.queryByText('Signing disabled until the sweep record is reviewed')).toBeNull(); });
      expect(screen.queryByText(/saved sweep attempt record is unavailable or invalid/)).toBeNull();
      expect(screen.getByText(/relayer may have received the signed order/)).toBeTruthy();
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
    await submitDirect(user);
    expect((await screen.findByRole('alert', {}, { timeout: 30_000 })).textContent).toMatch(/Wrong passphrase/);
    expect(raw.raw).toBeUndefined();
    await user.type(screen.getByLabelText('Vault passphrase (required for each sweep action)'), VAULT_PASS);
    await submitDirect(user);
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
    expect(document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent).toMatch(/Do not let your browser save it\. If the saved vault is damaged .* before you remove the vault\.$/);
  });

  it('HD-12: shows Verify backup recovery guidance inside the error alert when the saved vault cannot open', async () => {
    const user = await toSweep({ vaultPass: VAULT_PASS });
    await screen.findByText('5 USDC');
    await user.click(screen.getByLabelText(/Directly/));
    await user.type(screen.getByLabelText('Destination address (your own wallet)'), DEST);
    const review = screen.getByRole<HTMLButtonElement>('button', { name: 'Review direct sweep' });
    await user.click(review);
    await waitFor(() => { expect(review.disabled).toBe(false); });
    await user.type(screen.getByLabelText('Vault passphrase (required for each sweep action)'), 'wrong passphrase here');
    await user.click(screen.getByRole('button', { name: 'Sign and broadcast directly' }));
    const alert = await screen.findByRole('alert', undefined, { timeout: 15_000 });
    expect(alert.textContent).toMatch(/Verify backup.*Seller keys/i);
  });
});
