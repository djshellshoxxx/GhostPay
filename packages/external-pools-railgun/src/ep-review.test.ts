import { decodeFunctionData, getAddress, type Address, type Hex } from 'viem';
import { describe, expect, it, vi } from 'vitest';
import { ExternalPoolError, MemoryVaultStorage, Vault, asHex, makeSeed, recoverNotes, type PoolNote } from '@ghostpay/external-pools';
import { railgunAbi } from './abi.js';
import { RailgunAdapter } from './adapter.js';
import { D1, D2, OTHER_TOKEN, PROXY, S1, TOKEN, rig, shieldCalldata, shieldReceipt, transactCalldata } from './fakes.testutil.js';
import type { PopulatedTx, ScannedShield } from './types.js';

/** Regressions of the GP-1230-S8 lane EP review. Each test name carries its finding id. */
const CANARY = 'abandon ability able about above absent absorb abstract absurd abuse access accident';

const errOf = async (p: Promise<unknown>): Promise<{ code: string; message: string }> => {
  try {
    await p;
  } catch (e) {
    return e instanceof ExternalPoolError ? { code: e.code, message: e.message } : { code: `RAW:${(e as Error).name}`, message: String(e) };
  }
  return { code: 'none', message: '' };
};
const code = async (p: Promise<unknown>): Promise<string> => (await errOf(p)).code;

function make(o: Parameters<typeof rig>[0] = {}, deps: Partial<ConstructorParameters<typeof RailgunAdapter>[0]> = {}) {
  const r = rig(o);
  const adapter = new RailgunAdapter({ ...r.adapterDeps, ...deps });
  const enter = async (): Promise<PoolNote> => {
    const q = await adapter.quoteEntry(r.req);
    return adapter.recordEntry(r.req, q, shieldReceipt({ from: S1, token: TOKEN, amount: r.req.amount, shieldFeeBps: r.fees.shield }));
  };
  return { ...r, adapter, enter };
}

/** An SDK transaction whose calldata changes after `after` reads. */
const shifting = (first: PopulatedTx, laterData: Hex, after: number): PopulatedTx => {
  let reads = 0;
  return { to: first.to, value: first.value, get data(): Hex { return ++reads > after ? laterData : first.data; } };
};

const scanRow = (over: Partial<ScannedShield> = {}): ScannedShield => ({
  txHash: asHex(`0x${'22'.repeat(32)}`), logIndex: 1, blockNumber: 9n, token: TOKEN, amount: 500n, spent: false, treeNumber: 0n, position: 3n, fee: 1n, depositor: S1, ...over,
});
const scanCtx = (t: ReturnType<typeof make>, stealthAddresses: readonly Address[] = [S1]) => ({ chainId: 31337, chain: t.chain, stealthAddresses, fromBlock: 0n });
const collect = async (t: ReturnType<typeof make>, limit = 50_000): Promise<PoolNote[]> => {
  const out: PoolNote[] = [];
  for await (const n of t.adapter.recover(t.req.rootSeed, scanCtx(t))) {
    out.push(n);
    if (out.length > limit) throw new Error('recover did not stop');
  }
  return out;
};

describe('SDK output is untrusted (EP-RG-2, EP-RG-5)', () => {
  it('EP-RG-R01: the checked shield bytes are the bytes handed out, even if the SDK object changes between reads', async () => {
    const good = shieldCalldata(TOKEN, 1_000_000n);
    for (const after of [2, 1, 3, 4]) {
      const t = make();
      t.wallet.populateShield = () => Promise.resolve(shifting({ to: PROXY, value: 0n, data: good }, shieldCalldata(OTHER_TOKEN, 1n), after));
      const txs = await t.adapter.prepareEntry(t.req, await t.adapter.quoteEntry(t.req));
      expect(txs[1]?.data === good, `swapped after ${String(after)} reads`).toBe(true);
    }
  });

  it('EP-RG-R01: broadcast and self-unshield use the checked snapshot', async () => {
    for (const after of [2, 1, 3, 4]) {
      const t = make();
      const note = await t.enter();
      const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
      const good = transactCalldata({ token: TOKEN, dest: D1, value: note.depositedAmount - 100n });
      const evil = transactCalldata({ token: TOKEN, dest: D2, value: note.depositedAmount - 100n });
      t.wallet.unshieldTx = () => shifting({ to: PROXY, value: 0n, data: good }, evil, after);
      await t.adapter.executeExit(note, q, t.transport);
      expect(t.wallet.broadcasts[0]?.data === good, `broadcast swapped after ${String(after)} reads`).toBe(true);

      const goodSelf = transactCalldata({ token: TOKEN, dest: S1, value: note.depositedAmount });
      t.wallet.unshieldTx = () => shifting({ to: PROXY, value: 0n, data: goodSelf }, evil, after);
      expect((await t.adapter.prepareEmergencyExit(note, t.req.rootSeed))[0]?.data === goodSelf, `self swapped after ${String(after)} reads`).toBe(true);
    }
  });

  it('EP-RG-R01: scanned rows are read once', async () => {
    const t = make();
    const row = scanRow();
    let reads = 0;
    t.wallet.scanned = [new Proxy(row, { get: (o, k, s): unknown => (k === 'amount' && ++reads > 1 ? -1n : (Reflect.get(o, k, s) as unknown)) })];
    expect((await collect(t)).map((n) => n.depositedAmount)).toEqual([500n]);
  });

  const exits = async (o: Partial<Parameters<typeof transactCalldata>[0]>, tail = ''): Promise<{ broadcaster: string; emergency: string; sent: number }> => {
    const t = make();
    const note = await t.enter();
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    t.wallet.unshieldTx = (a) => ({ to: PROXY, value: 0n, data: `${transactCalldata({ token: a.token, dest: a.recipient, value: a.amount - (a.broadcasterFee?.feeAmount ?? 0n), ...o })}${tail}` });
    const broadcaster = await code(t.adapter.executeExit(note, q, t.transport));
    const emergency = await code(t.adapter.prepareEmergencyExit(note, t.req.rootSeed));
    return { broadcaster, emergency, sent: t.wallet.broadcasts.length };
  };
  const refused = { broadcaster: 'SDK_OUTPUT_REJECTED', emergency: 'SDK_OUTPUT_REJECTED', sent: 0 };

  it('EP-RG-R02: a REDIRECT unshield is refused, because the proof then binds msg.sender and not the destination', async () => {
    expect(await exits({ unshield: 2 })).toEqual(refused);
  });

  it('EP-RG-R03: an extra private transaction next to the unshield is refused', async () => {
    expect(await exits({ extraPrivate: true })).toEqual(refused);
  });

  it('EP-RG-R04: token sub id, relay adapt target and non-canonical calldata are refused', async () => {
    expect(await exits({ subId: 1n })).toEqual(refused);
    expect(await exits({ adaptContract: D2 })).toEqual(refused);
    expect(await exits({}, '00'.repeat(32))).toEqual(refused);
    expect(await exits({})).toEqual({ broadcaster: 'none', emergency: 'none', sent: 1 });

    const t = make();
    t.wallet.shieldData = (token, amount) => `${shieldCalldata(token, amount)}deadbeef`;
    expect(await code(t.adapter.prepareEntry(t.req, await t.adapter.quoteEntry(t.req)))).toBe('SDK_OUTPUT_REJECTED');
  });

  it('EP-RG-R04: an out-of-range integer that viem decodes silently is refused', async () => {
    const t = make();
    const note = await t.enter();
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    const word = (123_456_789n).toString(16).padStart(64, '0');
    t.wallet.unshieldTx = (a) => {
      const data = transactCalldata({ token: a.token, dest: a.recipient, value: a.amount - 100n, minGasPrice: 123_456_789n });
      expect(data.split(word)).toHaveLength(2);
      return { to: PROXY, value: 0n, data: data.replace(word, `f${word.slice(1)}`) as Hex }; // minGasPrice is a uint72
    };
    expect(await code(t.adapter.executeExit(note, q, t.transport))).toBe('SDK_OUTPUT_REJECTED');
    expect(t.wallet.broadcasts).toHaveLength(0);
  });

  it('EP-RG-R04: a self-sent unshield must not carry a minimum gas price', async () => {
    const r = await exits({ minGasPrice: 7n });
    expect(r).toEqual({ broadcaster: 'none', emergency: 'SDK_OUTPUT_REJECTED', sent: 1 });
  });

  it('EP-RG-R14: malformed signatures, shield keys and wallet records are refused before a transaction is built', async () => {
    const run = async (setup: (t: ReturnType<typeof make>) => void, signature?: Hex): Promise<{ code: string; built: number }> => {
      const t = make();
      setup(t);
      const req = signature === undefined ? t.req : { ...t.req, stealth: { address: S1, signer: { address: S1, signMessage: () => Promise.resolve(signature) } } };
      return { code: await code(t.adapter.prepareEntry(req, await t.adapter.quoteEntry(t.req))), built: t.wallet.shieldCalls.length };
    };
    expect(await run(() => undefined, '0x')).toEqual({ code: 'INVALID_INPUT', built: 0 });
    for (const key of ['0x', `0x${'00'.repeat(32)}`, '0x1234', 7 as never] as Hex[]) {
      expect(await run((t) => { t.wallet.shieldKeyFromSignature = () => key; })).toEqual({ code: 'SDK_OUTPUT_REJECTED', built: 0 });
    }
    for (const w of [null, {}, { walletId: '', railgunAddress: '0zk1' }, { walletId: 'w', railgunAddress: S1 }]) {
      expect(await run((t) => { t.wallet.openWallet = () => Promise.resolve(w as never); })).toEqual({ code: 'SDK_OUTPUT_REJECTED', built: 0 });
    }
  });
});

describe('proof-of-innocence status (EP-RG-7)', () => {
  it('EP-RG-R05: only a valid or not applicable status is submitted', async () => {
    const t = make();
    const note = await t.enter();
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    const without = Object.fromEntries(Object.entries(q.adapterData).filter(([k]) => k !== 'ppoiStatus'));
    for (const adapterData of [without, { ...without, ppoiStatus: 'pending' }, { ...without, ppoiStatus: 'Valid' }]) {
      expect(await code(t.adapter.executeExit(note, { ...q, adapterData }, t.transport))).toBe('NOTE_STATE');
    }
    expect(t.wallet.broadcasts).toHaveLength(0);
    expect(await code(t.adapter.executeExit(note, { ...q, adapterData: { ...without, ppoiStatus: 'unsupported' } }, t.transport))).toBe('none');
  });

  it('EP-RG-R05: an unknown status from the SDK is refused', async () => {
    const t = make();
    const note = await t.enter();
    t.wallet.poi = 'ok' as never;
    expect(await code(t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed }))).toBe('SDK_OUTPUT_REJECTED');
  });

  it('EP-RG-R05: a self-broadcast quote shows the real status, and `unknown` when it cannot be read', async () => {
    const t = make();
    const note = await t.enter();
    const o = { destination: D1, rootSeed: t.req.rootSeed, selfBroadcast: true, ackN3: true };
    t.wallet.poi = 'blocked';
    expect((await t.adapter.quoteExit(note, o)).adapterData['ppoiStatus']).toBe('blocked');
    t.wallet.poiStatus = () => Promise.reject(new Error('node offline'));
    expect((await t.adapter.quoteExit(note, o)).adapterData['ppoiStatus']).toBe('unknown');
  });

  it('EP-RG-R05: a list provider that never answers does not stop a self-broadcast quote, and no timer stays behind', async () => {
    vi.useFakeTimers();
    try {
      const t = make();
      const note = await t.enter();
      const o = { destination: D1, rootSeed: t.req.rootSeed, selfBroadcast: true, ackN3: true };
      expect((await t.adapter.quoteExit(note, o)).adapterData['ppoiStatus']).toBe('valid');
      expect(vi.getTimerCount()).toBe(0);
      t.wallet.poiStatus = () => new Promise(() => undefined);
      const q = t.adapter.quoteExit(note, o);
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await q).adapterData['ppoiStatus']).toBe('unknown');
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('entry re-checks (EP-GEN-4, EP-RG-4)', () => {
  it('EP-RG-R06: prepareEntry re-reads the code hash and the fee instead of trusting the quote', async () => {
    const t = make();
    const q = await t.adapter.quoteEntry(t.req);
    t.fees.shield = 26n;
    expect(await code(t.adapter.prepareEntry(t.req, q))).toBe('ACCOUNTING_MISMATCH');
    t.fees.shield = 5_000n;
    expect(await code(t.adapter.prepareEntry(t.req, q))).toBe('FEE_TOO_HIGH');
    t.fees.shield = 25n;
    expect(await code(t.adapter.prepareEntry(t.req, { ...q, feeAmount: 0n, creditedAmount: q.amount }))).toBe('ACCOUNTING_MISMATCH');
    t.chain.getCode = () => Promise.resolve('0x6001');
    expect(await code(t.adapter.prepareEntry(t.req, q))).toBe('CODE_HASH_MISMATCH');
    expect(t.wallet.signatures).toHaveLength(0);
    expect(t.wallet.opened).toHaveLength(0);
  });
});

describe('funds stay reachable (EP-GEN-6)', () => {
  it('EP-RG-R07: the emergency exit works for a depositor address stored without its checksum', async () => {
    const odd: Address = '0xABCDEFABCDEFABCDEFABCDEFABCDEFABCDEFABCD';
    const t = make();
    const req = { ...t.req, stealth: { address: odd, signer: { ...t.req.stealth.signer, address: odd } } };
    const q = await t.adapter.quoteEntry(req);
    await t.adapter.prepareEntry(req, q);
    const note = await t.adapter.recordEntry(req, q, shieldReceipt({ from: odd, token: TOKEN, amount: req.amount, shieldFeeBps: 25n }));
    expect(note.depositor).toBe(getAddress(odd.toLowerCase()));
    for (const depositor of [note.depositor, odd]) {
      const [tx] = await t.adapter.prepareEmergencyExit({ ...note, depositor }, t.req.rootSeed);
      expect(tx?.from).toBe(getAddress(odd.toLowerCase()));
    }
    t.wallet.scanned = [scanRow({ depositor: getAddress(odd.toLowerCase()) })];
    const got: PoolNote[] = [];
    for await (const n of t.adapter.recover(t.req.rootSeed, scanCtx(t, [odd]))) got.push(n);
    expect(got).toHaveLength(1);
  });

  it('EP-RG-R08: handing the unshield to a broadcaster is not an exit: the note is `exiting` until a receipt is seen', async () => {
    const t = make();
    const note = await t.enter();
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    const res = await t.adapter.executeExit(note, q, t.transport);
    expect(res).toMatchObject({ newState: 'exiting', txHash: `0x${'ab'.repeat(32)}` });
    // The vault must still protect the key of the one-time address while the outcome is open.
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
    await vault.putNote(note);
    await vault.setState(note.noteId, res.newState);
    expect(await code(vault.purgeSigner(S1))).toBe('KEY_REQUIRED_FOR_NOTE');

    t.wallet.broadcast = () => Promise.resolve('0x12' as Hex);
    expect(await t.adapter.executeExit(note, q, t.transport)).toMatchObject({ newState: 'exiting', txHash: null });
    t.wallet.broadcast = () => Promise.reject(new Error(CANARY));
    const e = await errOf(t.adapter.executeExit(note, q, t.transport));
    expect(e.code).toBe('RELAYER_REJECTED');
    expect(e.message).toMatch(/check the chain/);
    expect(e.message).not.toContain('abandon');
  });

  it('EP-RG-R09: a mined shield is recorded as pending when the wallet cannot be asked', async () => {
    for (const setup of [
      (t: ReturnType<typeof make>) => { t.wallet.ownsShield = () => Promise.reject(new Error(CANARY)); },
      (t: ReturnType<typeof make>) => { t.wallet.openWallet = () => Promise.reject(new Error(CANARY)); },
    ]) {
      const t = make();
      setup(t);
      expect(await t.enter()).toMatchObject({ state: 'pending', depositedAmount: 997_500n });
    }
    const t = make();
    const q = await t.adapter.quoteEntry(t.req);
    const dead = makeSeed(3);
    dead.dispose();
    const rx = shieldReceipt({ from: S1, token: TOKEN, amount: t.req.amount, shieldFeeBps: 25n });
    expect(await code(t.adapter.recordEntry({ ...t.req, rootSeed: dead }, q, rx))).toBe('INVALID_INPUT');
  });
});

describe('error text and inputs', () => {
  it('EP-RG-R10: SDK and RPC error text never crosses the adapter', async () => {
    const boom = (): Promise<never> => Promise.reject(new Error(`https://rpc.invalid/key-1 ${CANARY}`));
    const cases: [string, (t: ReturnType<typeof make>) => void, (t: ReturnType<typeof make>, n: PoolNote) => Promise<unknown>][] = [
      ['openWallet entry', (t) => { t.wallet.openWallet = boom; }, async (t) => t.adapter.prepareEntry(t.req, await t.adapter.quoteEntry(t.req))],
      ['populateShield', (t) => { t.wallet.populateShield = boom; }, async (t) => t.adapter.prepareEntry(t.req, await t.adapter.quoteEntry(t.req))],
      ['artifactDigests', (t) => { t.wallet.artifactDigests = boom; }, async (t) => t.adapter.prepareEntry(t.req, await t.adapter.quoteEntry(t.req))],
      ['shieldMessage', (t) => { t.wallet.shieldMessage = () => { throw new Error(CANARY); }; }, async (t) => t.adapter.prepareEntry(t.req, await t.adapter.quoteEntry(t.req))],
      ['shieldKey', (t) => { t.wallet.shieldKeyFromSignature = () => { throw new Error(CANARY); }; }, async (t) => t.adapter.prepareEntry(t.req, await t.adapter.quoteEntry(t.req))],
      ['quoteBroadcasterFee', (t) => { t.wallet.quoteBroadcasterFee = boom; }, (t, n) => t.adapter.quoteExit(n, { destination: D1, rootSeed: t.req.rootSeed })],
      ['poiStatus', (t) => { t.wallet.poiStatus = boom; }, (t, n) => t.adapter.quoteExit(n, { destination: D1, rootSeed: t.req.rootSeed })],
      ['populateUnshield', (t) => { t.wallet.populateUnshield = boom; }, (t, n) => t.adapter.prepareEmergencyExit(n, t.req.rootSeed)],
      ['fee read', (t) => { t.chain.call = boom; }, (t) => t.adapter.quoteEntry(t.req)],
      ['code read', (t) => { t.chain.getCode = boom; }, (t) => t.adapter.quoteEntry(t.req)],
    ];
    for (const [name, setup, run] of cases) {
      const t = make();
      const note = await t.enter();
      setup(t);
      const e = await errOf(run(t, note));
      expect(e.code, name).toBe('STATE_UNAVAILABLE');
      expect(e.message, name).not.toMatch(/abandon|rpc\.invalid/);
    }
  });

  it('EP-RG-R11: a receipt that does not add up to the requested amount is refused', async () => {
    const t = make();
    const q = await t.adapter.quoteEntry(t.req);
    const other = shieldReceipt({ from: S1, token: TOKEN, amount: t.req.amount - 1n, shieldFeeBps: 25n });
    expect(await code(t.adapter.recordEntry(t.req, q, other))).toBe('RECEIPT_INVALID');
  });

  it('EP-RG-R12: an endless scan stops instead of exhausting memory, and the SDK iterator is closed', async () => {
    const t = make();
    let closed = 0;
    t.wallet.scanShields = async function* () {
      await Promise.resolve();
      try {
        for (let i = 0; ; i++) yield scanRow({ logIndex: i, depositor: i % 2 === 0 ? S1 : D2 });
      } finally {
        closed += 1;
      }
    };
    expect(await code(collect(t))).toBe('SDK_OUTPUT_REJECTED');
    for await (const n of t.adapter.recover(t.req.rootSeed, scanCtx(t))) {
      expect(n.routeId).toBe('railgun');
      break;
    }
    expect(closed).toBe(2);
    t.wallet.scanShields = async function* () {
      yield await Promise.resolve(scanRow());
      throw new Error(CANARY);
    };
    const e = await errOf(collect(t));
    expect(e).toEqual({ code: 'STATE_UNAVAILABLE', message: 'the Railgun scanShields call failed' });
  });

  it('EP-RG-R13: fee caps cannot be changed through the options object after construction', async () => {
    const r = rig({ fees: { shield: 101n, unshield: 25n } });
    const deps: { -readonly [K in keyof ConstructorParameters<typeof RailgunAdapter>[0]]: ConstructorParameters<typeof RailgunAdapter>[0][K] } = { ...r.adapterDeps, maxFeeBps: 100 };
    const adapter = new RailgunAdapter(deps);
    deps.maxFeeBps = 10_000;
    expect(await code(adapter.quoteEntry(r.req))).toBe('FEE_TOO_HIGH');
  });

  it('EP-RG-R15: a rescan marks a shield below the confirmation depth as pending, and keeps it when the head is unknown', async () => {
    const t = make();
    t.wallet.scanned = [scanRow({ blockNumber: 99n }), scanRow({ blockNumber: 98n, logIndex: 2 }), scanRow({ blockNumber: 99n, logIndex: 3, spent: true })];
    expect((await collect(t)).map((n) => n.state)).toEqual(['pending', 'confirmed', 'exited']); // fake head is block 100
    t.chain.getBlockNumber = () => Promise.reject(new Error('offline'));
    expect((await collect(t)).map((n) => n.state)).toEqual(['pending', 'pending', 'exited']);
  });

  it('EP-RG-R15: a pending note is promoted by a later rescan, end to end', async () => {
    const t = make();
    t.wallet.owns = false;
    const note = await t.enter();
    expect(note.state).toBe('pending');
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
    await vault.putNote(note);
    t.wallet.scanned = [scanRow({ txHash: note.depositTx, logIndex: 3, blockNumber: note.depositBlock, amount: note.depositedAmount, position: 5n, fee: 2_500n })];
    const rep = await recoverNotes([t.adapter], t.req.rootSeed, scanCtx(t), vault);
    expect(rep.errors).toEqual([]);
    expect((await vault.getNote(note.noteId))?.state).toBe('confirmed');
  });

  it('keeps the checked shield decodable by the shared ABI', () => {
    expect(decodeFunctionData({ abi: railgunAbi, data: shieldCalldata(TOKEN, 1n) }).functionName).toBe('shield');
  });
});
