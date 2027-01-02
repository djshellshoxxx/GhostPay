import { buildPaymentTx, ChainAdapterError, FEE_SCHEDULE, PERMIT_TYPES, createClient, erc20Abi, findChain, type Address, type ChainConfig, type Hex, type PermitTypedData } from '@ghostpay/chain-adapters';
import { parseCompressedPoint } from '@ghostpay/core-crypto';
import { encodeFunctionData } from 'viem/utils';
import { afterEach, describe, expect, it } from 'vitest';
import { FAKE_ROUTER, FAKE_SWEEP_RELAYER, fakeManifest } from '../test/fakeManifest';
import { NOW, USDC_84532, makeParsed } from '../test/invoiceFixtures';
import { MockWallet } from '../test/mockWallet';
import { mockRpc } from '../test/mockRpc';
import { createPayContext, reviewInvoice, buildFinal } from './pay';
import { sendPayment, type Runtime } from './payExec';
import { clearSession } from './session';
import { DIRECT_MAX_FEE_SHARE_BPS, guardApprove, guardPermit, guardRouterPayment, guardTx, guardTypedData, reviewPolicy, simulateCall } from './txGuard';
import { connectWallet, type WalletInfo } from './wallet';

afterEach(() => {
  clearSession();
});

const manifest = fakeManifest(84532);
const USDC = '0x036CbD53842c5426634e7929541eC2318f3dCF7e' as Address;
const EVIL = '0x00000000000000000000000000000000deadbeef' as Address;
const ACCOUNT = '0x1111111111111111111111111111111111111111' as Address;
const approve = (token: Address, spender: Address, amount: bigint) => ({
  to: token,
  data: encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [spender, amount] }),
  value: 0n,
});

describe('reviewPolicy', () => {
  it('is built from the manifest and the compiled allowlist only', () => {
    const p = reviewPolicy(manifest, 84532);
    expect(p.contracts).toEqual({ router: manifest.router, sweepRelayer: manifest.sweepRelayer, announcer: manifest.announcer });
    expect(p.feeRecipient).toBe(manifest.feeRecipient);
    expect(p.feeCaps.maxFeeShareBps).toBe(Number(FEE_SCHEDULE.SPONSOR_CAP_BPS));
    expect([...(p.tokens.get(84532) ?? [])].map((t) => t.toLowerCase())).toContain(USDC.toLowerCase());
    expect(reviewPolicy(manifest, 84532, { maxFeeShareBps: DIRECT_MAX_FEE_SHARE_BPS, feeRecipient: ACCOUNT }).feeRecipient).toBe(ACCOUNT);
  });
});

describe('approval review (S3-19)', () => {
  const ok = { token: USDC, spender: manifest.router, amount: 1_000n };
  it('accepts exactly the payment gross to the manifest router', () => {
    expect(() => guardApprove(approve(USDC, manifest.router, 1_000n), 84532, ok, manifest, NOW)).not.toThrow();
  });
  it('refuses an approval above the gross, to another spender, or on a token off the allowlist', () => {
    expect(() => guardApprove(approve(USDC, manifest.router, 2_000n), 84532, { ...ok, amount: 2_000n }, manifest, NOW)).not.toThrow(); // reviewed amount is the gross itself
    expect(() => guardApprove(approve(USDC, manifest.router, 2_000n), 84532, ok, manifest, NOW)).toThrow(/MISMATCH_AMOUNT/);
    expect(() => guardApprove(approve(USDC, manifest.router, (1n << 256n) - 1n), 84532, ok, manifest, NOW)).toThrow(/MISMATCH_AMOUNT/);
    expect(() => guardApprove(approve(USDC, EVIL, 1_000n), 84532, ok, manifest, NOW)).toThrow(/SPENDER_NOT_ROUTER/);
    expect(() => guardApprove(approve(EVIL, manifest.router, 1_000n), 84532, { ...ok, token: EVIL }, manifest, NOW)).toThrow(/TOKEN_NOT_ALLOWLISTED/);
  });
  it('refuses calldata that is not an approval at all', () => {
    expect(() => guardTx({ chainId: 84532, to: USDC, data: '0xdeadbeef', value: 0n }, { kind: 'erc20_approve', chainId: 84532, token: USDC, spender: manifest.router, amount: 1n }, reviewPolicy(manifest, 84532), NOW)).toThrow(/UNKNOWN_SELECTOR/);
    expect(() => guardTypedData({ domain: {}, types: {}, primaryType: 'Mail', message: {} }, { kind: 'erc20_approve', chainId: 84532, token: USDC, spender: manifest.router, amount: 1n }, reviewPolicy(manifest, 84532), NOW)).toThrow(/UNKNOWN_TYPED_DATA/);
  });
  it('reports a malformed policy as a safe refusal, not a crash', () => {
    const bad = { ...reviewPolicy(manifest, 84532), maxDeadlineSeconds: 0 };
    expect(() => guardTx({ chainId: 84532, to: USDC, data: '0x', value: 1n }, { kind: 'erc20_approve', chainId: 84532, token: USDC, spender: manifest.router, amount: 1n }, bad, NOW)).toThrow(/could not run/);
  });
});

describe('simulateCall', () => {
  const call = { from: ACCOUNT, to: USDC, data: '0x' as const, value: 5n };
  it('passes, reports unavailable, and refuses reverts', async () => {
    expect(await simulateCall(mockRpc(84532, () => '0x'), call)).toBe('ok');
    expect(await simulateCall(mockRpc(84532, () => { throw new Error('method eth_call not supported'); }), call)).toBe('unavailable');
    expect(await simulateCall(mockRpc(84532, () => 42), call)).toBe('unavailable');
    expect(await simulateCall(mockRpc(84532, () => '0x'), call, true)).toBe('ok'); // non-standard token returning nothing
    await expect(simulateCall(mockRpc(84532, () => { throw new Error('execution reverted: ERC20: transfer amount exceeds balance'); }), call)).rejects.toThrow(/would revert/);
    await expect(simulateCall(mockRpc(84532, () => `0x${'0'.repeat(64)}`), call, true)).rejects.toThrow(/returned false/);
  });

  it('treats malformed ERC-20 bool return values as unavailable, not a successful simulation', async () => {
    // A legacy ERC-20 may return nothing, while a canonical ABI bool is exactly 32 bytes: 0 or 1.
    // Never treat a malformed/short word or an encoded number other than 1 as success.
    for (const answer of [
      '0x00', // short false-looking byte is not a canonical ABI bool
      '0x01', // short true-looking byte is not a canonical ABI bool
      '0x1234',
      `0x${'0'.repeat(63)}2`,
      `0x${'f'.repeat(64)}`,
    ]) {
      expect(await simulateCall(mockRpc(84532, () => answer), call, true)).toBe('unavailable');
    }
    expect(await simulateCall(mockRpc(84532, () => `0x${'0'.repeat(63)}1`), call, true)).toBe('ok');
    expect(await simulateCall(mockRpc(84532, () => '0x'), call, true)).toBe('ok'); // legacy no-return
    await expect(simulateCall(mockRpc(84532, () => `0x${'0'.repeat(64)}`), call, true)).rejects.toThrow(/returned false/);
    // Untyped eth_call results retain their existing generic success behavior.
    expect(await simulateCall(mockRpc(84532, () => '0x1234'), call)).toBe('ok');
  });

  describe('L2-F1: through the verified RPC client, which drops the node text and keeps only a revert flag', () => {
    /** A node-like JSON-RPC endpoint behind the production client; `error` answers every call but eth_chainId. */
    const nodeClient = (error: unknown, seen: unknown[] = []) =>
      createClient(findChain(84532) as ChainConfig, 'https://rpc.test', {
        retries: 0,
        transport: {
          send: (_u, body) => {
            const req = JSON.parse(body) as { id: number; method: string; params: unknown[] };
            if (req.method === 'eth_chainId') return Promise.resolve(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '0x14a34' }));
            seen.push(req.params);
            return Promise.resolve(JSON.stringify(error === undefined ? { jsonrpc: '2.0', id: req.id, result: '0x' } : { jsonrpc: '2.0', id: req.id, error }));
          },
        },
      });
    it.each([
      ['code 3 with revert data', { code: 3, message: 'execution reverted: ERC20: transfer amount exceeds balance', data: '0x08c379a0' }],
      ['-32000 without revert data', { code: -32000, message: 'execution reverted' }],
      // B-R2: with the signed gas limit in the dry run, these are the signed transaction failing too.
      ['-32000 out of gas', { code: -32000, message: 'out of gas' }],
      ['-32000 invalid opcode', { code: -32000, message: 'invalid opcode: INVALID' }],
      // B-R8: reth and op-reth answer a halted call with -32003; Nethermind names a bad opcode "invalid instruction".
      ['-32003 out of gas (reth, op-reth)', { code: -32003, message: 'out of gas: gas required exceeds: 21000' }],
      ['-32003 EVM halt (reth, op-reth)', { code: -32003, message: 'EVM error: OpcodeNotFound' }],
      ['-32015 invalid instruction (nethermind)', { code: -32015, message: 'VM execution error.', data: 'invalid instruction' }],
    ])('refuses a node revert (%s)', async (_n, error) => {
      await expect(simulateCall(await nodeClient(error), { ...call, gas: 21_000n })).rejects.toThrow(/would revert/);
    });
    it('B-R8: a -32003 rejection before execution (reth: insufficient funds) is reported unavailable, not refused', async () => {
      const error = { code: -32003, message: 'insufficient funds for gas * price + value: have 0 want 21005' };
      expect(await simulateCall(await nodeClient(error), { ...call, gas: 21_000n })).toBe('unavailable');
    });
    it('a node that cannot run the call is reported unavailable, not refused', async () => {
      expect(await simulateCall(await nodeClient({ code: -32601, message: 'the method eth_call does not exist' }), call)).toBe('unavailable');
      expect(await simulateCall(await nodeClient({ code: -32000, message: 'header not found' }), call)).toBe('unavailable');
    });
    it('only the flag of a verified-client error counts; its fixed text is never matched', async () => {
      const rpc = mockRpc(84532, () => { throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error 3', { reverted: true }); });
      await expect(simulateCall(rpc, call)).rejects.toThrow(/would revert/);
      expect(await simulateCall(mockRpc(84532, () => { throw new ChainAdapterError('RPC_FAILURE', 'json-rpc error 3'); }), call)).toBe('unavailable');
    });
    it('passes the gas limit to the dry run when one is given', async () => {
      const seen: unknown[] = [];
      expect(await simulateCall(await nodeClient(undefined, seen), { ...call, gas: 21_000n })).toBe('ok');
      expect(await simulateCall(await nodeClient(undefined, seen), call)).toBe('ok');
      expect(seen).toEqual([
        [{ from: ACCOUNT, to: USDC, data: '0x', value: '0x5', gas: '0x5208' }, 'latest'],
        [{ from: ACCOUNT, to: USDC, data: '0x', value: '0x5' }, 'latest'],
      ]);
    });
  });
});

describe('router payment review before the wallet prompt', () => {
  const winfo = (w: MockWallet): WalletInfo => ({ id: 'm', name: 'Mock', kind: 'injected', provider: w });
  async function setup() {
    const { parsed } = await makeParsed({ token: 'native', tokenAmount: '0.5' });
    const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest }), undefined, { nowSeconds: NOW });
    const wallet = new MockWallet();
    const session = await connectWallet(winfo(wallet), 84532);
    return { ctx, session, wallet };
  }

  it('refuses a deadline beyond the policy window and never reaches the wallet', async () => {
    const { ctx, session, wallet } = await setup();
    const built = buildFinal(ctx, { nowSeconds: NOW, deadlineSeconds: NOW + 4_000 });
    const rt: Runtime = { rpc: undefined, nowSeconds: () => NOW };
    await expect(sendPayment(session, ctx, built, rt, () => undefined)).rejects.toThrow(/DEADLINE_BEYOND_POLICY/);
    expect(wallet.sent).toBeUndefined();
  });

  it('dry-runs the payment on the user RPC and stops on a revert', async () => {
    const { ctx, session, wallet } = await setup();
    const built = buildFinal(ctx, { nowSeconds: NOW });
    const rpc = mockRpc(84532, (m) => {
      if (m === 'eth_chainId') return '0x14a34';
      if (m === 'eth_call') throw new Error('execution reverted');
      throw new Error(`unexpected ${m}`);
    });
    await expect(sendPayment(session, ctx, built, { rpc, nowSeconds: () => NOW }, () => undefined)).rejects.toThrow(/would revert/);
    expect(wallet.sent).toBeUndefined();
  });

  it('refuses calldata whose bytes differ from the preview, and a router the manifest does not name', async () => {
    const { ctx } = await setup();
    const built = buildFinal(ctx, { nowSeconds: NOW });
    const tampered = { ...built.tx, data: `${built.tx.data.slice(0, -2)}ff` as `0x${string}` };
    expect(() => guardRouterPayment(tampered, built.preview, manifest, NOW)).toThrow(/MISMATCH|MALFORMED|NON_CANONICAL|INVALID_PAYMENT/);
    const other = fakeManifest(84532);
    expect(() => guardRouterPayment(built.tx, built.preview, { ...other, router: FAKE_SWEEP_RELAYER }, NOW)).toThrow(/UNKNOWN_TO/);
    expect(guardRouterPayment(built.tx, built.preview, manifest, NOW)).toBe('reviewed');
    const relabelled = { ...built.preview, method: 'payERC20WithBuffer' };
    expect(() => guardRouterPayment(built.tx, relabelled, manifest, NOW)).toThrow(/MISMATCH_METHOD/);
    expect(() => guardRouterPayment(built.tx, relabelled, manifest, NOW)).not.toThrow(/TOKEN_NOT_ALLOWLISTED/);
    void FAKE_ROUTER;
  });

  it("reviews a buffer payment's final bytes", async () => {
    const { parsed } = await makeParsed({ token: USDC_84532, tokenAmount: '10' });
    const ctx = await createPayContext(reviewInvoice(parsed, NOW, { status: 'loaded', manifest }), undefined, { nowSeconds: NOW });
    const q = { bufferWei: 240_000_000_000_000n, maxFeePerGas: 2_000_000_000n, gasLimit: 100_000n, safetyBps: 2000n, quotedAt: NOW, expiresAt: NOW + 60, gasSource: 'default' } as const;
    const deadline = NOW + 1_800;
    const built = buildFinal(ctx, { nowSeconds: NOW, deadlineSeconds: deadline, buffer: q });

    expect(guardRouterPayment(built.tx, built.preview, manifest, NOW)).toBe('reviewed-buffer');
    expect(guardRouterPayment(built.tx, built.preview, manifest, deadline - 1_800)).toBe('reviewed-buffer');
    expect(guardRouterPayment(built.tx, built.preview, manifest, deadline - 1)).toBe('reviewed-buffer');

    const otherManifest = { ...fakeManifest(84532), router: FAKE_SWEEP_RELAYER };
    expect(() => guardRouterPayment(built.tx, built.preview, otherManifest, NOW)).toThrow(/UNKNOWN_TO/);
    expect(() => guardRouterPayment(built.tx, built.preview, manifest, deadline)).toThrow(/DEADLINE_EXPIRED/);
    expect(() => guardRouterPayment(built.tx, built.preview, manifest, deadline - 1_801)).toThrow(/DEADLINE_BEYOND_POLICY/);
    expect(() => guardRouterPayment(built.tx, { ...built.preview, stealth: ACCOUNT }, manifest, NOW)).toThrow(/MISMATCH_STEALTH/);
    expect(() => guardRouterPayment(built.tx, { ...built.preview, gross: built.preview.gross + 1n }, manifest, NOW)).toThrow(/MISMATCH_GROSS/);
    expect(() => guardRouterPayment(built.tx, { ...built.preview, metadata: '0x00' }, manifest, NOW)).toThrow(/MISMATCH_METADATA/);

    const spoofedNonBuffer = { ...built.preview, method: 'payERC20' };
    expect(() => guardRouterPayment(built.tx, spoofedNonBuffer, manifest, NOW)).toThrow(/MISMATCH_METHOD/);
    expect(() => guardRouterPayment(built.tx, spoofedNonBuffer, manifest, NOW)).not.toThrow(/BUFFER_PAYMENT_UNSUPPORTED/);

    expect(() => guardRouterPayment({ ...built.tx, value: 0n }, built.preview, manifest, NOW)).toThrow(/BUFFER_PAYMENT_UNSUPPORTED|MISMATCH_METADATA/);
    const lastByteTampered = { ...built.tx, data: `${built.tx.data.slice(0, -2)}${built.tx.data.endsWith('ff') ? '00' : 'ff'}` as Hex };
    expect(() => guardRouterPayment(lastByteTampered, built.preview, manifest, NOW)).toThrow(/BUFFER_PAYMENT_UNSUPPORTED|MISMATCH_METADATA/);

    // Unlisted token allowed by test override must be refused by reviewPolicy's compiled token allowlist.
    const chainCfg = findChain(84532);
    if (chainCfg === undefined) throw new Error('Base Sepolia config missing');
    const hex = built.preview.ephemeralPublicKey.slice(2);
    const eph = new Uint8Array(hex.length / 2);
    for (let i = 0; i < eph.length; i++) eph[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    const unlistedToken = '0x9999999999999999999999999999999999999999' as Address;
    const unlistedBuilt = buildPaymentTx({
      chain: chainCfg,
      deployment: manifest,
      invoice: { chainId: 84532, token: unlistedToken },
      payment: {
        stealthAddress: built.preview.stealth,
        ephemeralPublicKey: parseCompressedPoint(eph),
        viewTag: Uint8Array.of(Number.parseInt(built.preview.metadata.slice(2, 4), 16)),
      },
      grossAmount: built.preview.gross,
      deadline: built.preview.deadline,
      now: BigInt(NOW),
      buffer: { bufferWei: q.bufferWei, maxBufferWei: q.bufferWei },
      findTokenFn: (chainId, address) => ({
        chainId,
        address: address as Address,
        symbol: 'FAKE',
        decimals: 6,
        permit: false,
      }),
    });
    expect(() => guardRouterPayment(unlistedBuilt.tx, unlistedBuilt.preview, manifest, NOW)).toThrow(/TOKEN_NOT_ALLOWLISTED/);

    // Invalid clock fails closed rather than bypassing deadline checks or throwing raw RangeError.
    expect(() => guardRouterPayment(built.tx, built.preview, manifest, -1)).toThrow(/INVALID_INPUT/);
    expect(() => guardRouterPayment(built.tx, built.preview, manifest, Number.NaN)).toThrow(/INVALID_INPUT/);
    expect(() => guardRouterPayment(built.tx, built.preview, manifest, 1.5)).toThrow(/INVALID_INPUT/);

    // Tampered buffer value or maxBufferWei differing from preview or exceeding MAX_BUFFER_WEI (10^16) is refused.
    expect(() => guardRouterPayment({ ...built.tx, value: built.tx.value - 1n }, built.preview, manifest, NOW)).toThrow(/MISMATCH_VALUE/);
    const oversizedBuilt = buildPaymentTx({
      chain: chainCfg,
      deployment: manifest,
      invoice: { chainId: 84532, token: USDC_84532 },
      payment: {
        stealthAddress: built.preview.stealth,
        ephemeralPublicKey: parseCompressedPoint(eph),
        viewTag: Uint8Array.of(Number.parseInt(built.preview.metadata.slice(2, 4), 16)),
      },
      grossAmount: built.preview.gross,
      deadline: built.preview.deadline,
      now: BigInt(NOW),
      buffer: { bufferWei: 10n ** 16n + 1n, maxBufferWei: 10n ** 16n + 1n },
    });
    const { value: omittedValue, maxBufferWei: omittedMaxBuffer, ...previewWithoutBuffer } = oversizedBuilt.preview;
    void omittedValue;
    void omittedMaxBuffer;
    expect(() => guardRouterPayment(oversizedBuilt.tx, previewWithoutBuffer, manifest, NOW)).toThrow(/FEE_PER_GAS_ABOVE_CAP/);
    const validPreview = built.preview;
    const { value: v2, maxBufferWei: m2, ...validWithoutBuffer } = validPreview;
    void v2;
    void m2;
    expect(() => guardRouterPayment(built.tx, validWithoutBuffer, manifest, NOW)).toThrow(/MISMATCH_VALUE/);
  });
});

describe('permit review (guardPermit)', () => {
  const validPermit = (): PermitTypedData => ({
    domain: { name: 'USDC', version: '2', chainId: 84532, verifyingContract: USDC },
    types: PERMIT_TYPES,
    primaryType: 'Permit',
    message: { owner: ACCOUNT, spender: manifest.router, value: 1_000n, nonce: 0n, deadline: BigInt(NOW + 1200) },
  });
  const expected = {
    chainId: 84532,
    token: USDC,
    owner: ACCOUNT,
    spender: manifest.router,
    value: 1_000n,
    nonce: 0n,
    deadline: BigInt(NOW + 1200),
  };

  it('accepts a canonical ERC-2612 permit targeting the manifest router and reviewed terms', () => {
    expect(() => guardPermit(validPermit(), expected, manifest, NOW)).not.toThrow();
  });

  it('refuses non-router spenders (including sweepRelayer), wrong token/chain/owner/amount/deadline, and injected keys', () => {
    const base = validPermit();
    expect(() => guardPermit(base, { ...expected, spender: FAKE_SWEEP_RELAYER }, manifest, NOW)).toThrow(/SPENDER_NOT_ROUTER/);
    expect(() => guardPermit({ ...base, message: { ...base.message, spender: FAKE_SWEEP_RELAYER } }, expected, manifest, NOW)).toThrow(/MISMATCH_SPENDER/);
    expect(() => guardPermit({ ...base, domain: { ...base.domain, chainId: 1 } }, expected, manifest, NOW)).toThrow(/CHAIN_MISMATCH/);
    expect(() => guardPermit({ ...base, domain: { ...base.domain, verifyingContract: EVIL } }, expected, manifest, NOW)).toThrow(/MISMATCH_TOKEN/);
    expect(() => guardPermit({ ...base, message: { ...base.message, owner: EVIL } }, expected, manifest, NOW)).toThrow(/MISMATCH_OWNER/);
    expect(() => guardPermit({ ...base, message: { ...base.message, value: 1_001n } }, expected, manifest, NOW)).toThrow(/MISMATCH_VALUE/);
    expect(() => guardPermit({ ...base, message: { ...base.message, nonce: 1n } }, expected, manifest, NOW)).toThrow(/MISMATCH_NONCE/);
    expect(() => guardPermit({ ...base, message: { ...base.message, deadline: BigInt(NOW) } }, { ...expected, deadline: BigInt(NOW) }, manifest, NOW)).toThrow(/DEADLINE_EXPIRED/);
    expect(() => guardPermit({ ...base, domain: { ...base.domain, extra: 'x' } } as unknown as PermitTypedData, expected, manifest, NOW)).toThrow(/INVALID_TYPED_DATA/);
    expect(() => guardPermit({ ...base, message: { ...base.message, extra: 1n } } as unknown as PermitTypedData, expected, manifest, NOW)).toThrow(/INVALID_TYPED_DATA/);
  });
});
