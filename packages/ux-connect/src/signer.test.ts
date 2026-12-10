import { describe, expect, it, vi } from 'vitest';
import {
  createGuardedSigner,
  createInMemorySigner,
} from './signer.js';
import type { Signer, TxSignRequest, TypedDataSignRequest } from './hwsigner.js';
import { ADDR_A, ADDR_B, SIG, TOKEN } from './fixtures.testutil.js';

const tx = (over: Partial<TxSignRequest> = {}): TxSignRequest => ({
  kind: 'transaction',
  chainId: 1,
  to: ADDR_B,
  value: 1_000_000_000_000_000_000n,
  data: '0x',
  nonce: 3,
  gasLimit: 21_000n,
  maxFeePerGas: 30_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
  ...over,
});

const typed = (over: Record<string, unknown> = {}): TypedDataSignRequest => ({
  kind: 'typedData',
  chainId: 1,
  typedData: {
    domain: { name: 'Token', version: '1', chainId: 1, verifyingContract: TOKEN },
    primaryType: 'Permit',
    types: { Permit: [{ name: 'owner', type: 'address' }] },
    message: { owner: ADDR_A, spender: ADDR_B, value: '100', nonce: 0, deadline: 1900000000 },
    ...over,
  },
});

describe('createInMemorySigner (HWSIG-1 / HWSIG-2)', () => {
  it('isolates private key in closure, defensively copies input, wipes ephemeral call copy, and zeroizes on destroy', async () => {
    const callerKey = new Uint8Array(32).fill(0x42);
    const seenKeyRefs: Uint8Array[] = [];
    const created = createInMemorySigner({
      address: ADDR_A.toUpperCase().replace('0X', '0x'),
      privateKey: callerKey,
      signTransactionWithKey: (_req, key) => {
        seenKeyRefs.push(key);
        expect(key[0]).toBe(0x42);
        return SIG;
      },
      signTypedDataWithKey: (_req, key) => {
        seenKeyRefs.push(key);
        expect(key[0]).toBe(0x42);
        return SIG;
      },
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const signer = created.value;
    // Caller wipes their own buffer immediately: signer keeps working from its isolated copy.
    callerKey.fill(0);
    expect(signer.address).toBe(ADDR_A);
    expect(JSON.stringify(signer)).not.toContain('42');
    expect(Object.keys(signer)).not.toContain('privateKey');

    const sig1 = await signer.signTransaction(tx());
    expect(sig1).toBe(SIG);
    // Ephemeral key copy passed to callback is zeroized right after signing.
    expect(seenKeyRefs[0]?.every((b) => b === 0)).toBe(true);

    const sig2 = await signer.signTypedData(typed());
    expect(sig2).toBe(SIG);
    expect(seenKeyRefs[1]?.every((b) => b === 0)).toBe(true);

    expect(signer.isDestroyed()).toBe(false);
    signer.destroy();
    expect(signer.isDestroyed()).toBe(true);
    await expect(signer.signTransaction(tx())).rejects.toMatchObject({ code: 'device-disconnected' });
    await expect(signer.signTypedData(typed())).rejects.toMatchObject({ code: 'device-disconnected' });
  });

  it('rejects bad address, bad/zero private key, bad requests, and 32-byte key returned as signature (HWSIG-2)', async () => {
    const key = new Uint8Array(32).fill(7);
    expect(
      createInMemorySigner({
        address: '0x123',
        privateKey: key,
        signTransactionWithKey: () => SIG,
        signTypedDataWithKey: () => SIG,
      }).ok,
    ).toBe(false);
    expect(
      createInMemorySigner({
        address: ADDR_A,
        privateKey: new Uint8Array(31).fill(7),
        signTransactionWithKey: () => SIG,
        signTypedDataWithKey: () => SIG,
      }).ok,
    ).toBe(false);
    expect(
      createInMemorySigner({
        address: ADDR_A,
        privateKey: new Uint8Array(32), // all zeros
        signTransactionWithKey: () => SIG,
        signTypedDataWithKey: () => SIG,
      }).ok,
    ).toBe(false);

    // Buggy callback leaks 32-byte key instead of 65-byte signature: HWSIG-2 blocks it!
    const leaky = createInMemorySigner({
      address: ADDR_A,
      privateKey: key,
      signTransactionWithKey: () => '0x' + '07'.repeat(32),
      signTypedDataWithKey: () => '0x' + '07'.repeat(32),
    });
    if (!leaky.ok) throw new Error(leaky.error);
    await expect(leaky.value.signTransaction(tx())).rejects.toMatchObject({ code: 'malformed-signature' });
    await expect(leaky.value.signTypedData(typed())).rejects.toMatchObject({ code: 'malformed-signature' });
    await expect(leaky.value.signTransaction(tx({ chainId: 0 }))).rejects.toMatchObject({ code: 'unknown' });
  });
});

describe('createGuardedSigner (HWSIG-4 / T-2)', () => {
  it('builds and validates display BEFORE calling signer, and signs on approval', async () => {
    const order: string[] = [];
    const inner: Signer = {
      address: ADDR_A,
      signTransaction: vi.fn(async () => {
        order.push('signTransaction');
        return SIG;
      }),
      signTypedData: vi.fn(async () => {
        order.push('signTypedData');
        return SIG;
      }),
    };
    let now = 10_000;
    const created = createGuardedSigner({
      signer: inner,
      nowMs: () => now,
      review: (display) => {
        order.push(`review:${display.lines.length}`);
        return { approved: true };
      },
      recoverAddress: () => ADDR_A,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const r1 = await created.value.sign(tx());
    expect(r1.ok).toBe(true);
    if (r1.ok) {
      expect(r1.signature).toBe(SIG);
      expect(r1.session.status).toBe('signed');
    }
    expect(order[0]).toMatch(/^review:/);
    expect(order[1]).toBe('signTransaction');

    now += 1000;
    const r2 = await created.value.sign(typed());
    expect(r2.ok).toBe(true);
    expect(inner.signTypedData).toHaveBeenCalledTimes(1);
  });

  it('refuses signing without calling underlying signer when review declines or blind signing is unacknowledged', async () => {
    const signTransaction = vi.fn(async () => SIG);
    const inner: Signer = { address: ADDR_A, signTransaction, signTypedData: vi.fn(async () => SIG) };

    const declined = createGuardedSigner({
      signer: inner,
      nowMs: () => 1_000,
      review: () => ({ approved: false }),
    });
    if (!declined.ok) throw new Error(declined.error);
    const d1 = await declined.value.sign(tx());
    expect(d1.ok).toBe(false);
    if (!d1.ok) expect(d1.error.code).toBe('user-rejected');
    expect(signTransaction).not.toHaveBeenCalled();

    // Unknown calldata -> blind: true; approved without blindSigningAcked -> refused!
    const noBlindAck = createGuardedSigner({
      signer: inner,
      nowMs: () => 1_000,
      review: () => ({ approved: true }),
    });
    if (!noBlindAck.ok) throw new Error(noBlindAck.error);
    const d2 = await noBlindAck.value.sign(tx({ data: '0xdeadbeef00' }));
    expect(d2.ok).toBe(false);
    if (!d2.ok) expect(d2.error.code).toBe('blind-signing-disabled');
    expect(signTransaction).not.toHaveBeenCalled();

    // Explicit blindSigningAcked: true proceeds.
    const withBlindAck = createGuardedSigner({
      signer: inner,
      nowMs: () => 1_000,
      review: () => ({ approved: true, blindSigningAcked: true }),
    });
    if (!withBlindAck.ok) throw new Error(withBlindAck.error);
    const d3 = await withBlindAck.value.sign(tx({ data: '0xdeadbeef00' }));
    expect(d3.ok).toBe(true);
    expect(signTransaction).toHaveBeenCalledTimes(1);
  });

  it('enforces timeout, AbortSignal cancellation, late-signature discard, wrong-account check, error classification, and destroy', async () => {
    let now = 5_000;
    let resolveLate!: (sig: string) => void;
    let markEntered!: () => void;
    const signerEntered = new Promise<void>((r) => { markEntered = r; });
    const inner: Signer = {
      address: ADDR_A,
      signTransaction: () => new Promise<string>((r) => {
        resolveLate = r;
        markEntered();
      }),
      signTypedData: async () => { throw { code: 4001, message: 'User rejected on Ledger' }; },
    };

    const created = createGuardedSigner({
      signer: inner,
      nowMs: () => now,
      timeoutMs: 10_000,
      review: () => ({ approved: true }),
    });
    if (!created.ok) throw new Error(created.error);

    // T-2: underlying signer rejects -> classified user-rejected cancel message.
    const rej = await created.value.sign(typed());
    expect(rej.ok).toBe(false);
    if (!rej.ok) {
      expect(rej.error.code).toBe('user-rejected');
      expect(rej.error.message).toMatch(/declined/);
    }

    // AbortSignal cancellation while signer pending -> fails closed, late signature discarded.
    const ac = new AbortController();
    const pending = created.value.sign(tx(), { signal: ac.signal });
    await signerEntered;
    ac.abort();
    const aborted = await pending;
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.error.code).toBe('user-rejected');
    // Resolving late does not throw or leak.
    resolveLate(SIG);
    await Promise.resolve();

    // Clock advances past deadline during signing -> expired + lateSignatureDiscarded.
    const slow: Signer = {
      address: ADDR_A,
      signTransaction: async () => {
        now += 20_000;
        return SIG;
      },
      signTypedData: async () => SIG,
    };
    const slowGuarded = createGuardedSigner({
      signer: slow,
      nowMs: () => now,
      timeoutMs: 10_000,
      review: () => ({ approved: true }),
    });
    if (!slowGuarded.ok) throw new Error(slowGuarded.error);
    const expired = await slowGuarded.value.sign(tx());
    expect(expired.ok).toBe(false);
    if (!expired.ok) {
      expect(expired.error.code).toBe('timeout');
      expect(expired.session?.lateSignatureDiscarded).toBe(true);
    }

    // Wrong recovered account -> rejected with wrong-account.
    const wrongAcct = createGuardedSigner({
      signer: { address: ADDR_A, signTransaction: async () => SIG, signTypedData: async () => SIG },
      nowMs: () => now,
      review: () => ({ approved: true }),
      recoverAddress: () => ADDR_B,
    });
    if (!wrongAcct.ok) throw new Error(wrongAcct.error);
    const wrongRes = await wrongAcct.value.sign(tx());
    expect(wrongRes.ok).toBe(false);
    if (!wrongRes.ok) expect(wrongRes.error.code).toBe('wrong-account');

    // Destroyed guarded signer fails closed.
    created.value.destroy();
    expect(created.value.isDestroyed()).toBe(true);
    const afterDestroy = await created.value.sign(tx());
    expect(afterDestroy.ok).toBe(false);
    if (!afterDestroy.ok) expect(afterDestroy.error.code).toBe('device-disconnected');
  });
});
