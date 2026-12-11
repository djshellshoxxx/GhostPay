import { asHex, ExternalPoolError, makeRequest, makeSeed, MemoryVaultStorage, recoverNotes, Vault, type PoolNote } from '@ghostpay/external-pools';
import { getAddress, zeroAddress, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { decodeRgData, RailgunAdapter } from './adapter.js';
import { SNARK_SCALAR_FIELD } from './abi.js';
import { D1, manifestFor, PROXY, rig, S1, shieldReceipt, TOKEN } from './fakes.testutil.js';

function make(over: Parameters<typeof rig>[0] = {}, deps: Partial<ConstructorParameters<typeof RailgunAdapter>[0]> = {}) {
  const r = rig(over);
  const adapter = new RailgunAdapter({ ...r.adapterDeps, ...deps });
  const enter = async (confirmations = 5): Promise<PoolNote> => {
    const q = await adapter.quoteEntry(r.req);
    await adapter.prepareEntry(r.req, q);
    return adapter.recordEntry(r.req, q, shieldReceipt({ from: S1, token: TOKEN, amount: r.req.amount, shieldFeeBps: r.fees.shield, confirmations }));
  };
  return { ...r, adapter, enter };
}

function syncCode(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (err) {
    if (err instanceof ExternalPoolError) return err.code;
    return `RAW:${err instanceof Error ? err.name : typeof err}`;
  }
}

async function asyncCode(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'NO_THROW';
  } catch (err) {
    if (err instanceof ExternalPoolError) return err.code;
    return `RAW:${err instanceof Error ? err.name : typeof err}`;
  }
}

describe('railgun adapter hardening and 5k adversarial fuzz', () => {
  it('validates RailgunDeps fee caps and minConfirmations at construction', () => {
    const r = rig();
    for (const badDeps of [
      { maxFeeBps: -1 },
      { maxFeeBps: 10_001 },
      { maxFeeBps: Number.NaN },
      { maxFeeBps: 1.5 },
      { maxBroadcasterFeeBps: -1 },
      { maxBroadcasterFeeBps: 10_001 },
      { maxBroadcasterFeeBps: Number.NaN },
      { minConfirmations: -1 },
      { minConfirmations: 0.5 },
      { minConfirmations: Number.POSITIVE_INFINITY },
    ]) {
      expect(syncCode(() => new RailgunAdapter({ ...r.adapterDeps, ...badDeps }))).toBe('INVALID_INPUT');
    }
  });

  it('rejects prototype pollution, extra keys, leading zeros, and zero addresses in decodeRgData', () => {
    for (const raw of [
      `{"v":1,"proxy":"${PROXY}","token":"${TOKEN}","treeNumber":"0","position":"1","shieldFee":"0","__proto__":{"x":1}}`,
      `{"v":1,"proxy":"${PROXY}","token":"${TOKEN}","treeNumber":"0","position":"1","shieldFee":"0","extra":1}`,
      `{"v":1,"proxy":"${zeroAddress}","token":"${TOKEN}","treeNumber":"0","position":"1","shieldFee":"0"}`,
      `{"v":1,"proxy":"${PROXY}","token":"${zeroAddress}","treeNumber":"0","position":"1","shieldFee":"0"}`,
      `{"v":1,"proxy":"${PROXY}","token":"${TOKEN}","treeNumber":"01","position":"1","shieldFee":"0"}`,
      `{"v":1,"proxy":"${PROXY}","token":"${TOKEN}","treeNumber":"0","position":"1","shieldFee":"${(1n << 256n).toString()}"}`,
    ]) {
      expect(syncCode(() => decodeRgData(new TextEncoder().encode(raw)))).toBe('INVALID_INPUT');
    }
  });

  it('normalizes malformed RPC fee replies and corrupt Shield receipts cleanly', async () => {
    const badFee = rig();
    badFee.chain.call = () => Promise.resolve('0x' as Hex);
    const badFeeAdapter = new RailgunAdapter(badFee.adapterDeps);
    expect(await asyncCode(() => badFeeAdapter.quoteEntry(badFee.req))).toBe('STATE_UNAVAILABLE');

    const t = make();
    const q = await t.adapter.quoteEntry(t.req);
    const validRx = shieldReceipt({ from: S1, token: TOKEN, amount: t.req.amount, shieldFeeBps: t.fees.shield });

    // Undecodable log data must throw RECEIPT_INVALID rather than raw viem error.
    const badLogRx = { ...validRx, logs: [{ ...validRx.logs[0]!, data: '0x1234' as Hex }] };
    expect(await asyncCode(() => t.adapter.recordEntry(t.req, q, badLogRx))).toBe('RECEIPT_INVALID');

    // Non-32-byte txHash, negative logIndex, and NaN confirmations must fail closed.
    const badTxRx = { ...validRx, transactionHash: '0x01' as Hex };
    expect(await asyncCode(() => t.adapter.recordEntry(t.req, q, badTxRx))).toBe('RECEIPT_INVALID');

    const badIdxRx = { ...validRx, logs: [{ ...validRx.logs[0]!, logIndex: -1 }] };
    expect(await asyncCode(() => t.adapter.recordEntry(t.req, q, badIdxRx))).toBe('RECEIPT_INVALID');

    const nanConfRx = { ...validRx, confirmations: Number.NaN };
    expect(await asyncCode(() => t.adapter.recordEntry(t.req, q, nanConfRx))).toBe('RECEIPT_INVALID');
  });

  it('rejects non-finite/invalid maxFeeBps, NaN t.now(), wrong note.routeId, and hostile scanShields rows', async () => {
    const t = make();
    const note = await t.enter();
    for (const badBps of [Number.NaN, -1, 1.5, 10_001, Number.POSITIVE_INFINITY]) {
      expect(await asyncCode(() => t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed, maxFeeBps: badBps }))).toBe('INVALID_INPUT');
    }
    expect(await asyncCode(() => t.adapter.quoteExit({ ...note, routeId: 'privacy-pools' }, { destination: D1, rootSeed: t.req.rootSeed }))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.quoteExit({ ...note, depositedAmount: 0n }, { destination: D1, rootSeed: t.req.rootSeed }))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.quoteExit(note, { destination: zeroAddress, rootSeed: t.req.rootSeed }))).toBe('INVALID_INPUT');

    const eq = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    expect(await asyncCode(() => t.adapter.executeExit(note, eq, { ...t.transport, now: () => Number.NaN }))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => t.adapter.executeExit(note, { ...eq, expiresAt: Number.NaN }, t.transport))).toBe('RELAYER_REJECTED');
    expect(await asyncCode(() => t.adapter.executeExit(note, { ...eq, via: 'other' as never }, t.transport))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.executeExit({ ...note, routeId: 'privacy-pools' }, eq, t.transport))).toBe('NOTE_STATE');

    const vault = await Vault.create(new MemoryVaultStorage(), 'test pass 1234', { N: 1 << 14, r: 8, p: 1 });
    for (const badScan of [
      { token: zeroAddress },
      { txHash: '0x01' as Hex },
      { logIndex: -1 },
      { blockNumber: -1n },
      { position: -1n },
      { amount: 0n },
      { amount: SNARK_SCALAR_FIELD },
      { treeNumber: (1n << 256n) },
      { fee: -1n },
      { spent: 'yes' as unknown as boolean },
    ]) {
      const r2 = make();
      r2.wallet.scanned = [{
        txHash: asHex(`0x${'22'.repeat(32)}`),
        logIndex: 0,
        blockNumber: 1n,
        token: TOKEN,
        amount: 100n,
        spent: false,
        treeNumber: 0n,
        position: 0n,
        fee: 0n,
        depositor: S1,
        ...badScan,
      }];
      const rep = await recoverNotes([r2.adapter], makeSeed(8), { chainId: 31337, chain: r2.chain, stealthAddresses: [S1], fromBlock: 0n }, vault);
      expect(rep.errors.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('rejects malformed constructor deps, early bad rootSeed before signMessage, NaN clock, and invalid exit/recovery quotes', async () => {
    expect(syncCode(() => new RailgunAdapter(null as never))).toBe('INVALID_INPUT');
    expect(syncCode(() => new RailgunAdapter([] as never))).toBe('INVALID_INPUT');
    const base = rig();
    expect(syncCode(() => new RailgunAdapter({ ...base.adapterDeps, clock: 'bad' as never }))).toBe('INVALID_INPUT');

    const badDecodedFee = rig();
    const oversizedFeeHex: Hex = `0x${(BigInt(Number.MAX_SAFE_INTEGER) + 1n).toString(16).padStart(64, '0')}`;
    badDecodedFee.chain.call = () => Promise.resolve(oversizedFeeHex);
    expect(await asyncCode(() => new RailgunAdapter(badDecodedFee.adapterDeps).quoteEntry(badDecodedFee.req))).toBe('STATE_UNAVAILABLE');

    const rev = Proxy.revocable(new Uint8Array(8), {});
    rev.revoke();
    expect(syncCode(() => decodeRgData(rev.proxy))).toBe('INVALID_INPUT');
    expect(syncCode(() => decodeRgData(new Uint8Array(0)))).toBe('INVALID_INPUT');
    expect(syncCode(() => decodeRgData(new TextEncoder().encode(`{"v":2,"proxy":"${PROXY}","token":"${TOKEN}","treeNumber":"0","position":"0","shieldFee":"0"}`)))).toBe('INVALID_INPUT');

    let signedCalls = 0;
    const t = make();
    const q = await t.adapter.quoteEntry(t.req);
    expect(await asyncCode(() => t.adapter.quoteEntry({ ...t.req, asset: zeroAddress }))).toBe('INVALID_INPUT');
    const disposed = makeSeed(4);
    disposed.dispose();
    const spyReq = { ...t.req, stealth: { address: S1, signer: { address: S1, signMessage: () => { signedCalls += 1; return Promise.resolve('0x' as Hex); } } } };
    expect(await asyncCode(() => t.adapter.prepareEntry({ ...spyReq, rootSeed: disposed }, q))).toBe('INVALID_INPUT');
    expect(signedCalls).toBe(0);
    expect(await asyncCode(() => t.adapter.prepareEntry(t.req, null as never))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => t.adapter.prepareEntry({ ...t.req, stealth: null as never }, q))).toBe('DEPOSITOR_MISMATCH');

    const badClock = make({}, { clock: () => Number.NaN });
    const validRx = shieldReceipt({ from: S1, token: TOKEN, amount: badClock.req.amount, shieldFeeBps: badClock.fees.shield });
    expect(await asyncCode(() => badClock.adapter.recordEntry(badClock.req, q, validRx))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => t.adapter.recordEntry({ ...t.req, stealth: null as never }, q, validRx))).toBe('DEPOSITOR_MISMATCH');
    expect(await asyncCode(() => t.adapter.recordEntry(t.req, null as never, validRx))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => t.adapter.recordEntry(t.req, q, null as never))).toBe('RECEIPT_INVALID');
    expect(await asyncCode(() => t.adapter.recordEntry(t.req, q, { ...validRx, blockNumber: -1n }))).toBe('RECEIPT_INVALID');
    expect(await asyncCode(() => t.adapter.recordEntry(t.req, q, { ...validRx, logs: null as never }))).toBe('RECEIPT_INVALID');

    const okNote = await t.enter();
    expect(await asyncCode(() => badClock.adapter.quoteExit(okNote, { destination: D1, rootSeed: badClock.req.rootSeed }))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => t.adapter.quoteExit(null as never, { destination: D1, rootSeed: t.req.rootSeed }))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.quoteExit(okNote, null as never))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => t.adapter.quoteExit({ ...okNote, asset: '0x3333333333333333333333333333333333333333' }, { destination: D1, rootSeed: t.req.rootSeed }))).toBe('NOTE_STATE');

    const eqBroadcaster = await t.adapter.quoteExit(okNote, { destination: D1, rootSeed: t.req.rootSeed });
    expect(await asyncCode(() => t.adapter.executeExit(null as never, eqBroadcaster, t.transport))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.executeExit({ ...okNote, depositedAmount: 0n }, eqBroadcaster, t.transport))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.executeExit(okNote, null as never, t.transport))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.executeExit({ ...okNote, asset: '0x3333333333333333333333333333333333333333' }, eqBroadcaster, t.transport))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.executeExit(okNote, { ...eqBroadcaster, adapterData: {} }, t.transport))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => t.adapter.executeExit(okNote, eqBroadcaster, null as never))).toBe('INVALID_INPUT');

    const eqSelf = await t.adapter.quoteExit(okNote, { destination: D1, rootSeed: t.req.rootSeed, selfBroadcast: true, ackN3: true });
    expect(await asyncCode(() => t.adapter.prepareSelfUnshield(null as never, eqSelf, S1))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.prepareSelfUnshield({ ...okNote, depositedAmount: 0n }, eqSelf, S1))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.prepareSelfUnshield(okNote, { ...eqSelf, adapterData: {} }, S1))).toBe('INVALID_INPUT');
    expect(await asyncCode(() => t.adapter.prepareSelfUnshield({ ...okNote, asset: '0x3333333333333333333333333333333333333333' }, eqSelf, S1))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.prepareSelfUnshield(okNote, null as never, S1))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.prepareEmergencyExit(null as never, t.req.rootSeed))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.prepareEmergencyExit({ ...okNote, routeId: 'privacy-pools' }, t.req.rootSeed))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.prepareEmergencyExit({ ...okNote, depositedAmount: 0n }, t.req.rootSeed))).toBe('NOTE_STATE');
    expect(await asyncCode(() => t.adapter.prepareEmergencyExit({ ...okNote, depositor: zeroAddress }, t.req.rootSeed))).toBe('INVALID_INPUT');

    await expect((async () => {
      for await (const note of t.adapter.recover(t.req.rootSeed, null as never)) { expect(note).toBeDefined(); }
    })()).rejects.toThrow();
    const rNullScan = make();
    rNullScan.wallet.scanned = [null as never];
    await expect((async () => {
      for await (const note of rNullScan.adapter.recover(t.req.rootSeed, { chainId: 31337, chain: rNullScan.chain, stealthAddresses: [S1], fromBlock: 0n })) { expect(note).toBeDefined(); }
    })()).rejects.toThrow();
  });

  it('5,000-case deterministic adversarial fuzz always fails closed with ExternalPoolError', async () => {
    const t = make();
    const validNote = await t.enter();
    const validQuote = await t.adapter.quoteExit(validNote, { destination: D1, rootSeed: t.req.rootSeed });
    const req = makeRequest({ chainId: 31337, asset: TOKEN, amount: 1_000_000n, rootSeed: t.req.rootSeed, destination: D1 });
    const qEntry = await t.adapter.quoteEntry(req);
    const mAdapter = new RailgunAdapter({ ...t.adapterDeps, manifest: manifestFor() });

    let seed = 0x517cc1b7;
    const rng = (): number => {
      seed = (Math.imul(seed ^ (seed >>> 13), 0x85ebca6b) >>> 0);
      return seed;
    };

    for (let i = 0; i < 5_000; i++) {
      const k = i % 5;
      const r = rng();
      if (k === 0) {
        const s = r % 4 === 0
          ? `{"v":1,"proxy":"${PROXY}","token":"${TOKEN}","treeNumber":"${r}","position":"${rng()}","shieldFee":"${rng()}"}`
          : r % 4 === 1
            ? `{"v":1,"proxy":"${zeroAddress}","token":"${TOKEN}","treeNumber":"${r % 5}","position":"0","shieldFee":"0"}`
            : r % 4 === 2
              ? `{"v":1,"proxy":"${PROXY}","token":"${TOKEN}","treeNumber":"0${r % 100}","position":"1","shieldFee":"0"}`
              : `{"v":${r % 5},"proxy":"${PROXY}","token":"bad","treeNumber":"${r}","__proto__":{}}`;
        const c = syncCode(() => decodeRgData(new TextEncoder().encode(s)));
        expect(c === 'NO_THROW' || c === 'INVALID_INPUT').toBe(true);
        if (r % 4 !== 0) expect(c).toBe('INVALID_INPUT');
      } else if (k === 1) {
        const bps = r % 3 === 0 ? (rng() % 10_001) : (r % 3 === 1 ? -1 - (r % 500) : Number.NaN);
        const dest = r % 5 === 1 ? zeroAddress : D1;
        const c = await asyncCode(() => t.adapter.quoteExit(validNote, {
          destination: dest,
          rootSeed: t.req.rootSeed,
          maxFeeBps: bps,
        }));
        if (!Number.isInteger(bps) || bps < 0 || bps > 10_000 || dest === zeroAddress) {
          expect(c).toBe('INVALID_INPUT');
        } else {
          expect(c).toBe('NO_THROW');
        }
      } else if (k === 2) {
        const mutQuote = r % 3 === 0 ? { ...validQuote, expiresAt: Number.NaN } : validQuote;
        const badNow = r % 3 === 1 ? Number.NaN : (validQuote.expiresAt + 1 + (r % 1_000));
        const c = await asyncCode(() => t.adapter.executeExit(validNote, mutQuote, { ...t.transport, now: () => badNow }));
        expect(['INVALID_INPUT', 'RELAYER_REJECTED']).toContain(c);
      } else if (k === 3) {
        const baseRx = shieldReceipt({ from: S1, token: TOKEN, amount: req.amount, shieldFeeBps: t.fees.shield });
        const corrupt = r % 3 === 0
          ? { ...baseRx, transactionHash: asHex(`0x${r.toString(16)}`) }
          : r % 3 === 1
            ? { ...baseRx, blockNumber: -1n - BigInt(r % 100) }
            : { ...baseRx, confirmations: -1 - (r % 10), logs: [{ ...baseRx.logs[0]!, logIndex: -1 }] };
        expect(await asyncCode(() => t.adapter.recordEntry(req, qEntry, corrupt))).toBe('RECEIPT_INVALID');
      } else {
        const chains = [1, 84532, 31337, 11155111];
        const mutReq = { ...req, chainId: chains[r % chains.length]!, amount: r % 2 === 0 ? 0n : BigInt(1 + (r % 10_000)) };
        const c = await asyncCode(() => mAdapter.quoteEntry(mutReq));
        expect(['CHAIN_NOT_ALLOWED', 'INVALID_INPUT', 'ROUTE_NOT_AVAILABLE', 'POOL_NOT_ACTIVE', 'NO_THROW']).toContain(c);
        expect(c.startsWith('RAW:')).toBe(false);
      }
    }
    expect(getAddress(D1)).toBe(D1);
  });
});
