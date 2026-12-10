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
    const signTxMock = vi.fn(() => {
      order.push('signTransaction');
      return Promise.resolve(SIG);
    });
    const signTdMock = vi.fn(() => {
      order.push('signTypedData');
      return Promise.resolve(SIG);
    });
    const inner: Signer = {
      address: ADDR_A,
      signTransaction: signTxMock,
      signTypedData: signTdMock,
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
    expect(signTdMock).toHaveBeenCalledTimes(1);
  });

  it('refuses signing without calling underlying signer when review declines or blind signing is unacknowledged', async () => {
    const signTransaction = vi.fn(() => Promise.resolve(SIG));
    const inner: Signer = { address: ADDR_A, signTransaction, signTypedData: vi.fn(() => Promise.resolve(SIG)) };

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
      signTypedData: () => Promise.reject(Object.assign(new Error('User rejected on Ledger'), { code: 4001 })),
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
      signTransaction: () => {
        now += 20_000;
        return Promise.resolve(SIG);
      },
      signTypedData: () => Promise.resolve(SIG),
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
      signer: { address: ADDR_A, signTransaction: () => Promise.resolve(SIG), signTypedData: () => Promise.resolve(SIG) },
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
    created.value.destroy(); // idempotent
    expect(created.value.isDestroyed()).toBe(true);
    const afterDestroy = await created.value.sign(tx());
    expect(afterDestroy.ok).toBe(false);
    if (!afterDestroy.ok) expect(afterDestroy.error.code).toBe('device-disconnected');
  });

  it('validates factory options, handles review errors/expiry/destroy/abort, recoverAddress throw, and full InMemorySigner integration', async () => {
    const validInner: Signer = {
      address: ADDR_A,
      signTransaction: () => Promise.resolve(SIG),
      signTypedData: () => Promise.resolve(SIG),
    };
    expect(createGuardedSigner(null as unknown as Parameters<typeof createGuardedSigner>[0]).ok).toBe(false);
    expect(
      createGuardedSigner({ signer: { address: 'bad' } as unknown as Signer, review: () => ({ approved: true }), nowMs: () => 1 }).ok,
    ).toBe(false);
    expect(
      createGuardedSigner({ signer: validInner, review: null as unknown as () => { approved: true }, nowMs: () => 1 }).ok,
    ).toBe(false);
    expect(
      createGuardedSigner({ signer: validInner, review: () => ({ approved: true }), nowMs: null as unknown as () => number }).ok,
    ).toBe(false);
    expect(
      createGuardedSigner({ signer: validInner, review: () => ({ approved: true }), nowMs: () => 1, timeoutMs: 1 }).ok,
    ).toBe(false);
    expect(
      createGuardedSigner({
        signer: validInner,
        review: () => ({ approved: true }),
        nowMs: () => 1,
        nextId: 'bad' as unknown as () => string,
      }).ok,
    ).toBe(false);
    expect(
      createGuardedSigner({
        signer: validInner,
        review: () => ({ approved: true }),
        nowMs: () => 1,
        recoverAddress: 'bad' as unknown as () => string,
      }).ok,
    ).toBe(false);

    // createInMemorySigner bad options & error inside callback still wipes ephemeral key.
    expect(createInMemorySigner(null as unknown as Parameters<typeof createInMemorySigner>[0]).ok).toBe(false);
    expect(
      createInMemorySigner({
        address: ADDR_A,
        privateKey: new Uint8Array(32).fill(9),
        signTransactionWithKey: null as unknown as () => string,
        signTypedDataWithKey: () => SIG,
      }).ok,
    ).toBe(false);
    const leakedKeys: Uint8Array[] = [];
    const throwingMem = createInMemorySigner({
      address: ADDR_A,
      privateKey: new Uint8Array(32).fill(9),
      signTransactionWithKey: (_r, k) => {
        leakedKeys.push(k);
        throw new Error('boom');
      },
      signTypedDataWithKey: () => SIG,
    });
    if (!throwingMem.ok) throw new Error(throwingMem.error);
    await expect(throwingMem.value.signTransaction(tx())).rejects.toMatchObject({ code: 'unknown' });
    expect(leakedKeys[0]?.every((b) => b === 0)).toBe(true);
    await expect(throwingMem.value.signTypedData(typed({ domain: { chainId: 999 } }))).rejects.toMatchObject({
      code: 'chain-mismatch',
    });
    throwingMem.value.destroy();
    throwingMem.value.destroy(); // idempotent

    // Destroy mid-async signing in createInMemorySigner fails closed.
    let resolveAsyncSign!: (v: string) => void;
    const asyncMem = createInMemorySigner({
      address: ADDR_A,
      privateKey: new Uint8Array(32).fill(5),
      signTransactionWithKey: () => new Promise<string>((r) => { resolveAsyncSign = r; }),
      signTypedDataWithKey: () => SIG,
    });
    if (!asyncMem.ok) throw new Error(asyncMem.error);
    const pendingMem = asyncMem.value.signTransaction(tx());
    asyncMem.value.destroy();
    resolveAsyncSign(SIG);
    await expect(pendingMem).rejects.toMatchObject({ code: 'device-disconnected' });

    // Guarded signer: pre-aborted signal, invalid request, throwing clock, review throw, review timeout, destroy during review/sign, recoverAddress throw.
    let clk = 10_000;
    const guarded = createGuardedSigner({
      signer: validInner,
      nowMs: () => clk,
      timeoutMs: 10_000,
      nextId: () => 'custom-1',
      review: () => ({ approved: true }),
    });
    if (!guarded.ok) throw new Error(guarded.error);
    const preAborted = new AbortController();
    preAborted.abort();
    expect((await guarded.value.sign(tx(), { signal: preAborted.signal })).ok).toBe(false);
    expect((await guarded.value.sign(tx({ chainId: 0 }))).ok).toBe(false);

    const throwingClock = createGuardedSigner({
      signer: validInner,
      nowMs: () => { throw new Error('clock broken'); },
      review: () => ({ approved: true }),
    });
    if (!throwingClock.ok) throw new Error(throwingClock.error);
    expect((await throwingClock.value.sign(tx())).ok).toBe(false);

    const reviewThrows = createGuardedSigner({
      signer: validInner,
      nowMs: () => clk,
      review: () => Promise.reject(new Error('device is locked')),
    });
    if (!reviewThrows.ok) throw new Error(reviewThrows.error);
    const rt = await reviewThrows.value.sign(tx());
    expect(rt.ok).toBe(false);
    if (!rt.ok) expect(rt.error.code).toBe('device-locked');

    const reviewExpires = createGuardedSigner({
      signer: validInner,
      nowMs: () => clk,
      timeoutMs: 10_000,
      review: () => {
        clk += 15_000;
        return { approved: true };
      },
    });
    if (!reviewExpires.ok) throw new Error(reviewExpires.error);
    const re = await reviewExpires.value.sign(tx());
    expect(re.ok).toBe(false);
    if (!re.ok) expect(re.error.code).toBe('timeout');

    // Abort and destroy during async review.
    let resolveRev!: (d: { approved: true }) => void;
    const asyncRevGuarded = createGuardedSigner({
      signer: validInner,
      nowMs: () => clk,
      review: () => new Promise((r) => { resolveRev = r; }),
    });
    if (!asyncRevGuarded.ok) throw new Error(asyncRevGuarded.error);
    const acRev = new AbortController();
    const pRevAbort = asyncRevGuarded.value.sign(tx(), { signal: acRev.signal });
    acRev.abort();
    expect((await pRevAbort).ok).toBe(false);
    resolveRev({ approved: true });

    const pRevDestroy = asyncRevGuarded.value.sign(tx());
    asyncRevGuarded.value.destroy();
    const rd = await pRevDestroy;
    expect(rd.ok).toBe(false);
    if (!rd.ok) expect(rd.error.code).toBe('device-disconnected');

    // Destroy during async sign.
    let resolveSign!: (s: string) => void;
    let enteredSign!: () => void;
    const onEntered = new Promise<void>((r) => { enteredSign = r; });
    const destroyMidSign = createGuardedSigner({
      signer: {
        address: ADDR_A,
        signTransaction: () => new Promise<string>((r) => { resolveSign = r; enteredSign(); }),
        signTypedData: () => Promise.resolve(SIG),
      },
      nowMs: () => clk,
      review: () => ({ approved: true }),
    });
    if (!destroyMidSign.ok) throw new Error(destroyMidSign.error);
    const pSignDestroy = destroyMidSign.value.sign(tx());
    await onEntered;
    destroyMidSign.value.destroy();
    const sd = await pSignDestroy;
    expect(sd.ok).toBe(false);
    if (!sd.ok) expect(sd.error.code).toBe('device-disconnected');
    resolveSign(SIG);

    // recoverAddress throwing fails closed with wrong-account.
    const recThrows = createGuardedSigner({
      signer: validInner,
      nowMs: () => clk,
      review: () => ({ approved: true }),
      recoverAddress: () => { throw new Error('ecrecover failed'); },
    });
    if (!recThrows.ok) throw new Error(recThrows.error);
    const recRes = await recThrows.value.sign(tx());
    expect(recRes.ok).toBe(false);
    if (!recRes.ok) expect(recRes.error.code).toBe('wrong-account');

    // End-to-end integration: createInMemorySigner -> createGuardedSigner.
    const mem = createInMemorySigner({
      address: ADDR_A,
      privateKey: new Uint8Array(32).fill(0xab),
      signTransactionWithKey: () => SIG,
      signTypedDataWithKey: () => SIG,
    });
    if (!mem.ok) throw new Error(mem.error);
    const e2e = createGuardedSigner({
      signer: mem.value,
      nowMs: () => clk,
      review: (d) => ({ approved: d.lines.some((l) => l.value === ADDR_B) }),
      recoverAddress: () => ADDR_A,
    });
    if (!e2e.ok) throw new Error(e2e.error);
    const okRes = await e2e.value.sign(tx(), { displayOpts: { nativeSymbol: 'ETH' } });
    expect(okRes.ok).toBe(true);
    mem.value.destroy();
    e2e.value.destroy();
  });
});
