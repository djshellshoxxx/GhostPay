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

  it('EP-X04: an exit that spends other coins than one of the note amount is refused, and the emergency exit says so', async () => {
    const run = async (coins: number, outputs: number): Promise<{ self: string; broadcaster: string; sent: number; warned: boolean | undefined }> => {
      const t = make();
      const note = await t.enter();
      const self = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed, selfBroadcast: true, ackN3: true });
      const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
      t.wallet.unshieldTx = (a) => ({ to: PROXY, value: 0n, data: transactCalldata({ token: a.token, dest: a.recipient, value: a.amount - (a.broadcasterFee?.feeAmount ?? 0n), coins, outputs }) });
      const refusal = await errOf(t.adapter.prepareSelfUnshield(note, self, D2));
      if (refusal.code !== 'none') expect(refusal.message).toMatch(/other private coins .* newer notes first/);
      const [tx] = await t.adapter.prepareEmergencyExit(note, t.req.rootSeed);
      expect(tx).toMatchObject({ kind: 'unshield', from: S1, to: PROXY });
      return { self: refusal.code, broadcaster: await code(t.adapter.executeExit(note, q, t.transport)), sent: t.wallet.broadcasts.length, warned: tx?.description.includes('other private coins') };
    };
    const no = 'NOTE_STATE';
    // Coins and outputs as engine 9.9.1 gives them for an exit of 1000.
    expect(await run(1, 1)).toEqual({ self: 'none', broadcaster: 'none', sent: 1, warned: false }); // the exact coin
    expect(await run(2, 1)).toEqual({ self: no, broadcaster: no, sent: 0, warned: true }); // 400 + 600
    expect(await run(1, 2)).toEqual({ self: no, broadcaster: 'none', sent: 1, warned: true }); // 5000 with change; for a broadcaster the second output is its payment
    expect(await run(1, 3)).toEqual({ self: no, broadcaster: no, sent: 0, warned: true }); // payment and change
    expect(await run(2, 2)).toEqual({ self: no, broadcaster: no, sent: 0, warned: true }); // 700 + 700
    // No circuit has these shapes, so the contract would refuse them, also for the emergency exit.
    for (const [coins, outputs] of [[0, 1], [1, 0]] as const) {
      const t = make();
      const note = await t.enter();
      t.wallet.unshieldTx = (a) => ({ to: PROXY, value: 0n, data: transactCalldata({ token: a.token, dest: a.recipient, value: a.amount, coins, outputs }) });
      expect(await code(t.adapter.prepareEmergencyExit(note, t.req.rootSeed)), `${String(coins)}x${String(outputs)}`).toBe('SDK_OUTPUT_REJECTED');
    }
  });

  it('EP-X04: a broadcaster exit that is refused for its coins leaves the note usable', async () => {
    const t = make();
    const note = await t.enter();
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    t.wallet.unshieldTx = (a) => ({ to: PROXY, value: 0n, data: transactCalldata({ token: a.token, dest: a.recipient, value: a.amount - 100n, coins: 2, outputs: 2 }) });
    expect(await code(t.adapter.executeExit(note, q, t.transport))).toBe('NOTE_STATE');
    t.wallet.unshieldTx = undefined; // the newer coins have left, the exact one is picked now
    expect(await code(t.adapter.executeExit(note, q, t.transport))).toBe('none');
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

describe('shield key message (EP-RG-2)', () => {
  /** `ShieldNote.getShieldPrivateKeySignatureMessage()` of `@railgun-community/engine` 9.9.1 (wallet 11.3.5). */
  const SDK_MESSAGE = 'RAILGUN_SHIELD';
  const run = async (message: unknown): Promise<{ code: string; signed: unknown[]; keys: number; built: number }> => {
    const t = make();
    const signed: unknown[] = [];
    const signMessage = (m: string): Promise<Hex> => {
      signed.push(m);
      return Promise.resolve(asHex(`0x${'12'.repeat(65)}`));
    };
    t.wallet.shieldMessage = () => message as string;
    const req = { ...t.req, stealth: { address: S1, signer: { address: S1, signMessage } } };
    return { code: await code(t.adapter.prepareEntry(req, await t.adapter.quoteEntry(t.req))), signed, keys: t.wallet.keys.length, built: t.wallet.shieldCalls.length };
  };

  it('EP-W05: only the exact message of the pinned SDK reaches the signer of the one-time address', async () => {
    expect(await run(SDK_MESSAGE)).toEqual({ code: 'none', signed: [SDK_MESSAGE], keys: 1, built: 1 });
    for (const other of [
      'example.com wants you to sign in with your Ethereum account', 'Railgun shield test message', 'RAILGUN_SHIELD ', 'railgun_shield', 'RAILGUN_SHIELD\u200b', '', undefined, null, {}, [SDK_MESSAGE],
      new String(SDK_MESSAGE), { toString: () => SDK_MESSAGE }, Promise.resolve(SDK_MESSAGE + ' '), 7,
    ]) {
      expect(await run(other), JSON.stringify(other)).toEqual({ code: 'SDK_OUTPUT_REJECTED', signed: [], keys: 0, built: 0 });
    }
  });
});

describe('proof-of-innocence status (EP-RG-7)', () => {
  it('EP-RG-R05: only a valid status is submitted', async () => {
    const t = make();
    const note = await t.enter();
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    const without = Object.fromEntries(Object.entries(q.adapterData).filter(([k]) => k !== 'ppoiStatus'));
    for (const adapterData of [without, { ...without, ppoiStatus: 'pending' }, { ...without, ppoiStatus: 'Valid' }]) {
      expect(await code(t.adapter.executeExit(note, { ...q, adapterData }, t.transport))).toBe('NOTE_STATE');
    }
    expect(t.wallet.broadcasts).toHaveLength(0);
    // EP-V03: `unsupported` means that the wallet cannot check the status, so it is refused as well.
    expect(await code(t.adapter.executeExit(note, { ...q, adapterData: { ...without, ppoiStatus: 'unsupported' } }, t.transport))).toBe('NOTE_STATE');
    expect(t.wallet.broadcasts).toHaveLength(0);
    expect(await code(t.adapter.executeExit(note, q, t.transport))).toBe('none');
  });

  it('EP-V03: the status is read again before the proof and before the hand-over', async () => {
    for (const late of ['blocked', 'pending', 'unsupported', 'other' as never] as const) {
      const t = make();
      const note = await t.enter();
      const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
      t.wallet.poi = late;
      expect(await code(t.adapter.executeExit(note, q, t.transport)), late).toBe(late === ('other' as never) ? 'SDK_OUTPUT_REJECTED' : 'NOTE_STATE');
      expect(t.wallet.unshieldCalls).toHaveLength(0);

      t.wallet.poi = 'valid';
      t.wallet.unshieldTx = (a) => {
        t.wallet.poi = late; // the lists change while the proof is made
        return { to: PROXY, value: 0n, data: transactCalldata({ token: a.token, dest: a.recipient, value: a.amount - 100n }) };
      };
      expect(await code(t.adapter.executeExit(note, q, t.transport)), late).not.toBe('none');
      expect(t.wallet.broadcasts).toHaveLength(0);
    }
    const t = make();
    const note = await t.enter();
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    t.wallet.poiStatus = () => Promise.reject(new Error(CANARY));
    expect(await errOf(t.adapter.executeExit(note, q, t.transport))).toEqual({ code: 'STATE_UNAVAILABLE', message: 'the Railgun poiStatus call failed' });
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

describe('values are read once', () => {
  it('EP-V11: a request that changes while the signer prompt or an RPC call is open has no effect', async () => {
    const t = make();
    const q = await t.adapter.quoteEntry(t.req);
    const req = { ...t.req, asset: TOKEN, stealth: { address: S1, signer: { address: S1, signMessage: (): Promise<Hex> => Promise.resolve('0x') } } };
    const change = (): void => {
      Object.assign(req, { amount: 9_000_000n, asset: OTHER_TOKEN });
      req.stealth = { ...req.stealth, address: D2 };
    };
    req.stealth.signer.signMessage = () => {
      change();
      return Promise.resolve(asHex(`0x${'12'.repeat(65)}`));
    };
    const [approve, shield] = await t.adapter.prepareEntry(req, q);
    expect(approve).toMatchObject({ from: S1, to: TOKEN });
    expect(BigInt(`0x${approve!.data.slice(-64)}`)).toBe(1_000_000n);
    expect(shield).toMatchObject({ from: S1, data: shieldCalldata(TOKEN, 1_000_000n) });

    const getCode = t.chain.getCode.bind(t.chain);
    const own = { ...t.req };
    t.chain.getCode = (...a) => {
      own.amount = 9_000_000n;
      return getCode(...a);
    };
    expect(await t.adapter.quoteEntry(own)).toMatchObject({ amount: 1_000_000n, creditedAmount: 997_500n });
  });

  it('EP-V11: a note, a quote and exit options that change during a call have no effect', async () => {
    const t = make();
    const note = await t.enter();
    const o = { destination: D1, rootSeed: t.req.rootSeed };
    const call = t.chain.call.bind(t.chain);
    const n = { ...note };
    t.chain.call = (...a) => {
      Object.assign(n, { depositedAmount: 5n, noteId: 'other' });
      return call(...a);
    };
    const q = await t.adapter.quoteExit(n, o);
    expect(q).toMatchObject({ noteId: note.noteId, grossAmount: 997_500n });
    const [n2, q2] = [{ ...note }, { ...q, adapterData: { ...q.adapterData } }];
    t.wallet.unshieldTx = (a) => {
      Object.assign(n2, { depositedAmount: 5n });
      Object.assign(q2, { netAmount: 5n, noteId: 'other', expiresAt: 0 });
      return { to: PROXY, value: 0n, data: transactCalldata({ token: a.token, dest: a.recipient, value: a.amount - 100n }) };
    };
    expect(await t.adapter.executeExit(n2, q2, t.transport)).toMatchObject({ noteId: note.noteId, exitedAmount: q.netAmount });
  });

  it('EP-V11: a quote that expires while the proof is made is not handed over', async () => {
    const t = make();
    const note = await t.enter();
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    t.wallet.unshieldTx = (a) => {
      t.clock.now += 600_000;
      return { to: PROXY, value: 0n, data: transactCalldata({ token: a.token, dest: a.recipient, value: a.amount - 100n }) };
    };
    expect(await code(t.adapter.executeExit(note, q, t.transport))).toBe('RELAYER_REJECTED');
    expect(t.wallet.broadcasts).toHaveLength(0);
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

    const other = make();
    other.wallet.broadcast = () => Promise.resolve('0x12' as Hex);
    expect(await other.adapter.executeExit(note, q, other.transport)).toMatchObject({ newState: 'exiting', txHash: null });
  });

  it('EP-V04: one note is handed over once, also when the caller calls twice or keeps the old state', async () => {
    const t = make();
    const note = await t.enter();
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    const both = await Promise.all([code(t.adapter.executeExit(note, q, t.transport)), code(t.adapter.executeExit(note, { ...q }, t.transport))]);
    expect(both.sort()).toEqual(['NOTE_STATE', 'none']);
    expect(await code(t.adapter.executeExit(note, q, t.transport))).toBe('NOTE_STATE');
    expect(t.wallet.broadcasts).toHaveLength(1);
    expect(await code(t.adapter.prepareEmergencyExit(note, t.req.rootSeed))).toBe('none');
  });

  it('EP-V04: an unknown broadcast outcome gives a state that blocks a second attempt', async () => {
    vi.useFakeTimers();
    try {
      for (const broadcast of [
        () => Promise.reject(new Error('timeout waiting for the broadcaster')),
        () => Promise.reject(new ExternalPoolError('RELAYER_REJECTED', 'refused')),
        () => { throw new Error(CANARY); },
        () => new Promise<Hex>(() => undefined), // no reply at all
      ]) {
        const t = make();
        const note = await t.enter();
        const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
        t.wallet.broadcast = broadcast;
        const run = t.adapter.executeExit(note, q, t.transport);
        await vi.advanceTimersByTimeAsync(120_000);
        const res = await run;
        expect(res).toMatchObject({ newState: 'exiting', txHash: null, destination: D1 });
        expect(vi.getTimerCount()).toBe(0);
        const again = { ...note, state: res.newState };
        expect(await code(t.adapter.executeExit(again, q, t.transport))).toBe('NOTE_STATE');
        expect(await code(t.adapter.quoteExit(again, { destination: D1, rootSeed: t.req.rootSeed }))).toBe('NOTE_STATE');
        expect(await code(t.adapter.prepareEmergencyExit(again, t.req.rootSeed))).toBe('none');
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('EP-V04: only the port can say that nothing was handed over, and then the note stays confirmed', async () => {
    const t = make();
    const note = await t.enter();
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    const real = t.wallet.broadcast.bind(t.wallet);
    const none = new ExternalPoolError('RELAYER_NOT_ALLOWED', 'no broadcaster is connected');
    for (const broadcast of [() => Promise.reject(none), () => { throw none; }]) {
      t.wallet.broadcast = broadcast;
      expect(await errOf(t.adapter.executeExit(note, q, t.transport))).toEqual({ code: 'RELAYER_NOT_ALLOWED', message: 'no broadcaster is connected' });
    }
    t.wallet.broadcast = real;
    expect(await code(t.adapter.executeExit(note, q, t.transport))).toBe('none');
  });

  const selfQuote = (t: ReturnType<typeof make>, n: PoolNote) => t.adapter.quoteExit(n, { destination: D1, rootSeed: t.req.rootSeed, selfBroadcast: true, ackN3: true });

  it('EP-W03: a self-sent exit is refused for a note that is not confirmed, and the emergency exit stays open', async () => {
    const t = make();
    const note = await t.enter();
    const q = await selfQuote(t, note);
    expect(await code(t.adapter.prepareSelfUnshield(note, q, D2))).toBe('none');
    t.wallet.unshieldCalls = [];
    for (const state of ['pending', 'exiting', 'exited', 'ragequit', 'lost-sync'] as const) {
      expect(await code(t.adapter.prepareSelfUnshield({ ...note, state }, q, D2)), state).toBe('NOTE_STATE');
    }
    expect(t.wallet.unshieldCalls).toHaveLength(0);
    for (const state of ['exiting', 'exited'] as const) expect(await code(t.adapter.prepareEmergencyExit({ ...note, state }, t.req.rootSeed)), state).toBe('none');
  });

  it('EP-W03: an old self-sent quote cannot pay a second time after a broadcaster got the note', async () => {
    const t = make();
    const note = await t.enter();
    const old = await selfQuote(t, note);
    const q = await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    t.wallet.broadcast = () => Promise.reject(new Error('timeout'));
    expect(await t.adapter.executeExit(note, q, t.transport)).toMatchObject({ newState: 'exiting', txHash: null });
    expect(await errOf(t.adapter.prepareSelfUnshield(note, old, D2))).toMatchObject({ code: 'NOTE_STATE', message: expect.stringContaining('already given to a broadcaster') as string });
    expect(t.wallet.unshieldCalls).toHaveLength(1); // only the proof for the broadcaster
    expect(await code(t.adapter.prepareEmergencyExit(note, t.req.rootSeed))).toBe('none');
  });

  it('EP-W03: a note that a broadcaster gets while the self-sent proof is made is not handed out', async () => {
    const t = make();
    const note = await t.enter();
    const [self, q] = [await selfQuote(t, note), await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed })];
    const prove = t.wallet.populateUnshield.bind(t.wallet);
    t.wallet.populateUnshield = async (a) => {
      if (a.sendWithPublicWallet) expect(await code(t.adapter.executeExit(note, q, t.transport))).toBe('none');
      return prove(a);
    };
    expect(await code(t.adapter.prepareSelfUnshield(note, self, D2))).toBe('NOTE_STATE');
    expect(t.wallet.broadcasts).toHaveLength(1);
  });

  it('EP-W03: a self-sent quote expires, also while the proof is made', async () => {
    const t = make();
    const note = await t.enter();
    const q = await selfQuote(t, note);
    const issued = t.clock.now;
    expect(q.expiresAt).toBe(issued + 600_000);
    t.clock.now = q.expiresAt;
    expect(await code(t.adapter.prepareSelfUnshield(note, q, D2))).toBe('none');
    t.wallet.unshieldCalls = [];
    t.clock.now = q.expiresAt + 1;
    expect(await errOf(t.adapter.prepareSelfUnshield(note, q, D2))).toEqual({ code: 'RELAYER_REJECTED', message: 'quote expired' });
    // EP-X05: quotes of an earlier version had no real expiry, and no quote may claim a longer life than a new one gets.
    for (const expiresAt of [Number.NaN, Number.POSITIVE_INFINITY, undefined as never, Number.MAX_SAFE_INTEGER, t.clock.now + 600_001]) {
      expect(await code(t.adapter.prepareSelfUnshield(note, { ...q, expiresAt }, D2)), String(expiresAt)).toBe('RELAYER_REJECTED');
    }
    expect(t.wallet.unshieldCalls).toHaveLength(0);
    for (const bad of [Number.NaN, -1]) {
      t.clock.now = bad;
      expect(await code(t.adapter.prepareSelfUnshield(note, q, D2)), String(bad)).toBe('INVALID_INPUT');
      expect(await code(selfQuote(t, note)), String(bad)).toBe('INVALID_INPUT');
      expect(await code(t.adapter.prepareEmergencyExit(note, t.req.rootSeed)), String(bad)).toBe('none');
    }
    t.clock.now = issued;
    const prove = t.wallet.populateUnshield.bind(t.wallet);
    t.wallet.populateUnshield = (a) => {
      t.clock.now += 600_001;
      return prove(a);
    };
    expect(await code(t.adapter.prepareSelfUnshield(note, q, D2))).toBe('RELAYER_REJECTED');
  });

  it('EP-X03: a self-sent exit that the user declined can be made again, and any other outcome stays open', async () => {
    const t = make();
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
    const note = await t.enter();
    await vault.putNote(note);
    t.wallet.scanned = [scanRow({ txHash: note.depositTx, logIndex: 3, blockNumber: note.depositBlock, amount: note.depositedAmount })];
    const [q, viaBroadcaster] = [await selfQuote(t, note), await t.adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed })];
    const [tx] = await t.adapter.prepareSelfUnshield(note, q, D2);
    const exiting = await vault.startSelfExit(note.noteId); // README: store it before the wallet is asked
    expect((await recoverNotes([t.adapter], t.req.rootSeed, scanCtx(t), vault)).errors).toEqual([]);
    expect(await code(t.adapter.prepareSelfUnshield(exiting, q, D2))).toBe('NOTE_STATE');
    // A revert, a timeout or a lost connection is no proof that nothing was sent. The same transaction can be sent again.
    for (const e of [new Error('execution reverted'), new Error('timeout'), { code: 4900 }]) expect(await code(vault.cancelSelfExit(note.noteId, e))).toBe('NOTE_STATE');
    expect((await vault.getNote(note.noteId))?.state).toBe('exiting');

    const back = await vault.cancelSelfExit(note.noteId, Object.assign(new Error('User rejected the request.'), { code: 4001 }));
    expect(back).toEqual(note);
    expect(await t.adapter.prepareSelfUnshield(back, q, D2)).toEqual([tx]);
    expect(await code(selfQuote(t, back))).toBe('none');
    // After a broadcaster has the note there is no way back.
    await vault.setState(note.noteId, (await t.adapter.executeExit(back, viaBroadcaster, t.transport)).newState);
    expect(await code(vault.cancelSelfExit(note.noteId, { code: 4001 }))).toBe('NOTE_STATE');
    expect(await code(t.adapter.prepareSelfUnshield(back, q, D2))).toBe('NOTE_STATE');
  });

  it('EP-W03 (EP-V11): a self-sent quote is read once', async () => {
    const t = make();
    const note = await t.enter();
    const q = await selfQuote(t, note);
    const live = { ...q, adapterData: { ...q.adapterData } };
    const digests = t.wallet.artifactDigests.bind(t.wallet);
    t.wallet.artifactDigests = () => {
      Object.assign(live, { destination: D2, expiresAt: 0 });
      live.adapterData['walletId'] = 'other';
      return digests();
    };
    expect(await code(t.adapter.prepareSelfUnshield(note, live, D2))).toBe('none');
    expect(t.wallet.unshieldCalls.at(-1)).toMatchObject({ recipient: D1, walletId: 'wallet-1' });
  });

  it('EP-V02 (EP-RG-R09): a wallet that never answers does not hold back the record of a mined shield', async () => {
    vi.useFakeTimers();
    try {
      for (const silent of ['ownsShield', 'openWallet'] as const) {
        const t = make();
        t.wallet[silent] = () => new Promise<never>(() => undefined);
        const run = t.enter();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await run, silent).toMatchObject({ state: 'pending', depositedAmount: 997_500n });
        expect(vi.getTimerCount()).toBe(0);
      }
      const t = make();
      expect(await t.enter()).toMatchObject({ state: 'confirmed' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('EP-V06: after the wallet spent the coin of an equal note, the money that is left can still leave', async () => {
    const t = make();
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
    const enter = async (hash: string, blockNumber: bigint): Promise<PoolNote> => {
      const rx = shieldReceipt({ from: S1, token: TOKEN, amount: t.req.amount, shieldFeeBps: 25n });
      const n = await t.adapter.recordEntry(t.req, await t.adapter.quoteEntry(t.req), { ...rx, transactionHash: asHex(`0x${hash.repeat(32)}`), blockNumber });
      await vault.putNote(n);
      return n;
    };
    const [a, b] = [await enter('44', 50n), await enter('55', 51n)];
    const row = (n: PoolNote, spentBlock?: bigint): ScannedShield =>
      scanRow({ txHash: n.depositTx, logIndex: 3, blockNumber: n.depositBlock, amount: n.depositedAmount, spent: spentBlock !== undefined, ...(spentBlock === undefined ? {} : { spentBlock }) });
    const exit = async (n: PoolNote): Promise<void> => {
      const q = await t.adapter.quoteExit(n, { destination: D1, rootSeed: t.req.rootSeed });
      await vault.setState(n.noteId, (await t.adapter.executeExit(n, q, t.transport)).newState);
    };
    const rescan = async (...rows: ScannedShield[]): Promise<(string | undefined)[]> => {
      t.wallet.scanned = rows;
      expect((await recoverNotes([t.adapter], t.req.rootSeed, scanCtx(t), vault)).errors).toEqual([]);
      return Promise.all([a, b].map(async (n) => (await vault.getNote(n.noteId))?.state));
    };
    await exit(b);
    expect(await rescan(row(a, 60n), row(b))).toEqual(['confirmed', 'exited']); // the engine took the coin of `a`
    await exit((await vault.getNote(a.noteId))!);
    expect(await rescan(row(a, 60n), row(b))).toEqual(['exiting', 'exited']);
    expect(await rescan(row(a, 60n), row(b, 70n))).toEqual(['exited', 'exited']);
    expect(t.wallet.broadcasts).toHaveLength(2);
  });

  it('EP-W01 EP-W02: a swap survives an interrupted scan, a scan of one address and a note that was never recorded', async () => {
    const S2 = getAddress('0x4444444444444444444444444444444444444444');
    for (const recorded of [true, false]) {
      const t = make();
      const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
      const [rowA, rowB] = [scanRow({ spent: true, spentBlock: 60n }), scanRow({ txHash: asHex(`0x${'33'.repeat(32)}`), depositor: S2 })];
      t.wallet.scanned = [{ ...rowA, spent: false }, rowB];
      const notes: PoolNote[] = [];
      for await (const n of t.adapter.recover(t.req.rootSeed, scanCtx(t, [S1, S2]))) notes.push(n);
      const [a, b] = [notes[0]!, notes[1]!];
      if (recorded) await vault.putNote(a);
      await vault.putNote({ ...b, state: 'exiting' }); // the engine took the coin of `a` for it

      let drop = false;
      t.wallet.scanShields = async function* () {
        yield await Promise.resolve(rowA);
        if (drop) throw new Error('connection lost');
        yield rowB;
      };
      const rescan = async (addresses: readonly Address[] = [S1, S2]): Promise<{ states: (string | undefined)[]; errors: number }> => {
        const rep = await recoverNotes([t.adapter], t.req.rootSeed, scanCtx(t, addresses), vault);
        return { states: [(await vault.getNote(a.noteId))?.state, (await vault.getNote(b.noteId))?.state], errors: rep.errors.length };
      };
      drop = true;
      expect(await rescan()).toEqual({ states: [recorded ? 'confirmed' : 'pending', 'exiting'], errors: 1 });
      drop = false;
      const right = { states: ['confirmed', 'exited'], errors: 0 };
      expect(await rescan()).toEqual(right);
      drop = true;
      expect(await rescan()).toEqual({ ...right, errors: 1 });
      drop = false;
      expect(await rescan([S1])).toEqual(right);
      expect(await rescan([S2])).toEqual(right);
      expect(await rescan()).toEqual(right);
      const left = (await vault.getNote(a.noteId))!;
      expect(await code(t.adapter.quoteExit(left, { destination: D1, rootSeed: t.req.rootSeed, selfBroadcast: true, ackN3: true }))).toBe('none');
      expect(await code(vault.purgeSigner(S1))).toBe('KEY_REQUIRED_FOR_NOTE');
    }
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

  it('EP-V05 (EP-RG-R10): SDK objects with throwing getters or missing fields give a fixed text', async () => {
    const boom = <T extends object>(base: T, key: keyof T): T => Object.defineProperty({ ...base }, key, { enumerable: true, get: () => { throw new Error(CANARY); } });
    const exitQuote = (t: ReturnType<typeof make>, n: PoolNote): Promise<unknown> => t.adapter.quoteExit(n, { destination: D1, rootSeed: t.req.rootSeed });
    const iterator = (it: object | undefined) => () => ({ [Symbol.asyncIterator]: () => it }) as never;
    const cases: [string, (t: ReturnType<typeof make>) => void, (t: ReturnType<typeof make>, n: PoolNote) => Promise<unknown>][] = [
      ['wallet record', (t) => { t.wallet.openWallet = () => Promise.resolve(boom({ walletId: 'w', railgunAddress: '0zk1' }, 'walletId')); }, exitQuote],
      ['fee offer', (t) => { t.wallet.broadcasterFee = boom({ feeToken: TOKEN, feeAmount: 1n }, 'feeAmount'); }, exitQuote],
      ['fee offer null', (t) => { t.wallet.broadcasterFee = null as never; }, exitQuote],
      ['scan row', (t) => { t.wallet.scanned = [boom(scanRow(), 'amount')]; }, (t) => collect(t)],
      ['scan row null', (t) => { t.wallet.scanned = [null as never]; }, (t) => collect(t)],
      ['next() without a result', (t) => { t.wallet.scanShields = iterator({ next: () => Promise.resolve(undefined) }); }, (t) => collect(t)],
      ['result with a getter', (t) => { t.wallet.scanShields = iterator({ next: () => Promise.resolve(boom({ done: false, value: 1 }, 'value')) }); }, (t) => collect(t)],
      ['no iterator', (t) => { t.wallet.scanShields = iterator(undefined); }, (t) => collect(t)],
      ['no next()', (t) => { t.wallet.scanShields = iterator({}); }, (t) => collect(t)],
    ];
    for (const [name, setup, run] of cases) {
      const t = make();
      const note = await t.enter();
      setup(t);
      const e = await errOf(run(t, note));
      expect(e.code, name).toBe('SDK_OUTPUT_REJECTED');
      expect(e.message, name).not.toMatch(/abandon|undefined/);
    }
    const t = make();
    const q = await t.adapter.quoteEntry(t.req);
    t.wallet.digests = boom({ 'railgun-prover.zkey': 'a'.repeat(64) }, 'railgun-prover.zkey');
    expect(await errOf(t.adapter.prepareEntry(t.req, q))).toEqual({ code: 'STATE_UNAVAILABLE', message: 'the Railgun artifactDigests call failed' });
  });

  it('EP-V05 (EP-RG-R12): closing the SDK iterator can neither leak text, hide the error nor hang', async () => {
    vi.useFakeTimers();
    try {
      const closing = (value: unknown, close: () => unknown): ReturnType<typeof make> => {
        const t = make();
        t.wallet.scanShields = () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ done: false, value }), return: close }) }) as never;
        return t;
      };
      const first = async (t: ReturnType<typeof make>): Promise<void> => {
        for await (const n of t.adapter.recover(t.req.rootSeed, scanCtx(t))) {
          expect(n.routeId).toBe('railgun');
          break;
        }
      };
      for (const close of [() => { throw new Error(CANARY); }, () => Promise.reject(new Error(CANARY)), () => new Promise(() => undefined)]) {
        const bad = errOf(collect(closing(null, close)));
        const stop = errOf(first(closing(scanRow(), close)));
        await vi.advanceTimersByTimeAsync(5_000);
        expect((await bad).code).toBe('SDK_OUTPUT_REJECTED');
        expect((await stop).code).toBe('none');
        expect(vi.getTimerCount()).toBe(0);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('EP-V08: shields of other senders do not use up the limit, and notes found before it are kept', async () => {
    const t = make();
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
    t.wallet.scanShields = async function* () {
      yield await Promise.resolve(scanRow({ logIndex: 0, amount: 777n }));
      for (let i = 1; i <= 10_000; i++) yield scanRow({ logIndex: i, depositor: D2 });
      yield scanRow({ logIndex: 20_000 });
    };
    expect((await collect(t)).map((n) => n.depositedAmount)).toEqual([777n, 500n]);
    let rows = 0;
    t.wallet.scanShields = async function* () {
      yield await Promise.resolve(scanRow({ logIndex: 0 }));
      for (;; rows++) yield scanRow({ depositor: D2 });
    };
    const rep = await recoverNotes([t.adapter], t.req.rootSeed, scanCtx(t), vault);
    expect(rows).toBeLessThanOrEqual(250_000);
    expect(rep.errors).toHaveLength(1);
    expect(rep.errors[0]?.message).toMatch(/too many/);
    expect(await vault.listNotes()).toHaveLength(1);
    expect(() => { vault.assertDepositAllowed('railgun:31337'); }).toThrow(/incomplete/);
  }, 120_000);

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
    t.wallet.scanned = [scanRow({ blockNumber: 99n }), scanRow({ blockNumber: 98n, logIndex: 2 })];
    expect((await collect(t)).map((n) => n.state)).toEqual(['pending', 'confirmed']); // fake head is block 100
    t.chain.getBlockNumber = () => Promise.reject(new Error('offline'));
    expect((await collect(t)).map((n) => n.state)).toEqual(['pending', 'pending']);
  });

  it('EP-V01 (EP-RG-R15): a spent shield is final only with a known spend block that is deep enough', async () => {
    const t = make();
    t.wallet.scanned = [
      scanRow({ spent: true }), scanRow({ spent: true, spentBlock: 99n, logIndex: 2 }), scanRow({ spent: true, spentBlock: 98n, logIndex: 3 }),
    ];
    expect((await collect(t)).map((n) => n.state)).toEqual(['pending', 'pending', 'exited']);
    const to = async (toBlock: bigint): Promise<string[]> => {
      const out: string[] = [];
      for await (const n of t.adapter.recover(t.req.rootSeed, { ...scanCtx(t), toBlock })) out.push(n.state);
      return out;
    };
    expect(await to(98n)).toEqual(['pending', 'confirmed', 'exited']); // toBlock hides later spends
    expect(await to(97n)).toEqual(['pending', 'confirmed', 'confirmed']);
    expect(await to(8n)).toEqual([]); // and later shields
    t.chain.getBlockNumber = () => Promise.reject(new Error('offline'));
    expect((await collect(t)).map((n) => n.state)).toEqual(['pending', 'pending', 'pending']);
    for (const spentBlock of [8n, -1n, 98 as never]) {
      t.wallet.scanned = [scanRow({ spent: true, spentBlock })];
      expect(await code(collect(t)), String(spentBlock)).toBe('SDK_OUTPUT_REJECTED');
    }
  });

  it('EP-V01: a spend at the tip that is reorganised away does not finish the note', async () => {
    const t = make();
    const note = await t.enter();
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', { N: 1 << 14, r: 8, p: 1 });
    await vault.putNote({ ...note, state: 'exiting' });
    const own = { txHash: note.depositTx, logIndex: 3, blockNumber: note.depositBlock, amount: note.depositedAmount };
    const rescan = async (row: Partial<ScannedShield>): Promise<string | undefined> => {
      t.wallet.scanned = [scanRow({ ...own, ...row })];
      expect((await recoverNotes([t.adapter], t.req.rootSeed, scanCtx(t), vault)).errors).toEqual([]);
      return (await vault.getNote(note.noteId))?.state;
    };
    expect(await rescan({ spent: true, spentBlock: 100n })).toBe('exiting');
    expect(await rescan({ spent: true })).toBe('exiting');
    expect(await code(vault.purgeSigner(S1))).toBe('KEY_REQUIRED_FOR_NOTE');
    expect(await rescan({ spent: false })).toBe('exiting');
    expect(await rescan({ spent: true, spentBlock: 90n })).toBe('exited');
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
