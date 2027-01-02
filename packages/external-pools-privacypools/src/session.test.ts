/** The facade the web app calls: gated deposits, journalled sends, chain-evidence state (D5, D8, D9, D10, D12). */
import { D1, D2, MemoryVaultStorage, S1, Vault, type PoolNote, type PreparedTx, type TxReceiptLike } from '@ghostpay/external-pools';
import { describe, expect, it, vi } from 'vitest';
import { restoreBackup } from './backup.js';
import { RelayOutcomeUnknownError } from './errors.js';
import { TOKEN_ASSET } from './harness.testutil.js';
import { depositIds, openAttempts, readAttempts } from './journal.js';
import { decodeNoteData } from './note-data.js';
import type { PrivacyPoolsSession } from './session.js';
import { KDF, PASS, dyingStorage, sessionOn, vaultRig, wallet, type VaultRig, type Wallet } from './session.testutil.js';
import { TxNotSentError, type TxSender } from './tx.js';

const ASK = { chainId: 31337, asset: 'native' as const, amount: 1_000_000n, depositor: S1 };
const SIGN = { signerRef: 'stealth:7', acknowledged: true };

interface World {
  r: VaultRig;
  s: PrivacyPoolsSession;
  w: Wallet;
}
async function world(over: Parameters<typeof vaultRig>[0] = {}): Promise<World> {
  const r = await vaultRig(over);
  return { r, s: await sessionOn(r), w: wallet(r) };
}
/** Deposits and lets the (fake) list provider approve it. */
async function deposited(x: World, ask: Parameters<PrivacyPoolsSession['prepareDeposit']>[0] = ASK): Promise<PoolNote> {
  const note = await x.s.deposit(await x.s.prepareDeposit(ask), x.w.send, SIGN);
  x.r.env.aspLeaves.push(decodeNoteData(note.adapterData).label);
  return note;
}
const posts = (r: VaultRig): number => r.calls.filter((c) => c.url.endsWith('/relayer/request')).length;
const quoteFor = (x: World, n: PoolNote): ReturnType<PrivacyPoolsSession['quoteExit']> => x.s.quoteExit(n.noteId, { destination: D1 });
const openKinds = async (x: World, id: string): Promise<string[]> => (await openAttempts(x.r.vault, id)).map((a) => a.kind);
const history = async (vault: Vault, id: string): Promise<string[][]> => (await readAttempts(vault, id)).attempts.map((a) => [a.kind, a.status]);
/** Runs `event` while the withdrawal proof is being made. */
function whileProving(x: World, event: () => void): void {
  const prove = x.r.env.crypto.proveWithdrawal.bind(x.r.env.crypto);
  x.r.env.crypto.proveWithdrawal = (i) => {
    event();
    return prove(i);
  };
}
/** Runs `event` as the relayer receives a call to `path`. */
function onRelayerCall(x: World, path: string, event: () => void): void {
  const transport = x.r.transport as { fetch: typeof fetch };
  const post = transport.fetch;
  transport.fetch = (input, init) => {
    // The relayer client passes a string.
    if ((input as string).endsWith(path)) event();
    return post(input, init);
  };
}
/** The same storage, unlocked again, with what reconcile says about it. */
async function unlockAndReconcile(x: World): Promise<{ vault: Vault; s: PrivacyPoolsSession; out: Awaited<ReturnType<PrivacyPoolsSession['reconcile']>> }> {
  const vault = await Vault.open(x.r.storage, PASS);
  const s = await sessionOn(x.r, vault, false);
  return { vault, s, out: await s.reconcile() };
}

describe('deposit', () => {
  it('is disabled until a backup has been exported and verified', async () => {
    const r = await vaultRig();
    const s = await sessionOn(r, r.vault, false);
    expect(await s.backupVerified()).toBe(false);
    await expect(s.prepareDeposit(ASK)).rejects.toMatchObject({ code: 'ACK_REQUIRED' });
    await s.exportBackup(PASS);
    await expect(s.prepareDeposit(ASK)).rejects.toMatchObject({ code: 'ACK_REQUIRED' });
    await s.verifyBackup(await s.exportBackup(PASS), PASS);
    expect(await s.backupVerified()).toBe(true);
    await expect(s.prepareDeposit(ASK)).resolves.toMatchObject({ depositor: S1, asset: 'native' });
  });

  it('shows the exact transactions and the disclosure before anything is signed', async () => {
    const x = await world();
    const plan = await x.s.prepareDeposit({ ...ASK, asset: TOKEN_ASSET });
    expect(plan.txs.map((t) => t.kind)).toEqual(['approve', 'deposit']);
    expect(plan.warnings.length).toBeGreaterThan(0);
    expect(plan.quote).toMatchObject({ amount: ASK.amount });
    expect(await depositIds(x.r.vault)).toEqual([]);
    expect(x.w.sent).toEqual([]);
    await x.s.deposit(plan, x.w.send, SIGN);
    expect(x.w.sent).toEqual(plan.txs);
  });

  it('records the signer and the attempt before the first send, and closes it with a confirmed note', async () => {
    const x = await world();
    const plan = await x.s.prepareDeposit(ASK);
    let atSend: unknown;
    x.w.fail = async (_tx, mine) => {
      const [id] = await depositIds(x.r.vault);
      atSend = { ref: await x.r.vault.getSignerRef(S1), open: await openKinds(x, id!) };
      return mine();
    };
    const note = await x.s.deposit(plan, x.w.send, SIGN);
    expect(atSend).toEqual({ ref: 'stealth:7', open: ['deposit'] });
    expect(note).toMatchObject({ state: 'confirmed', depositor: S1 });
    expect(await x.s.pendingDeposits()).toEqual([]);
    expect((await x.s.notes()).map((n) => [n.note.noteId, n.open])).toEqual([[note.noteId, []]]);
  });

  it('keeps the note pending while the tree does not show it', async () => {
    const x = await world();
    const plan = await x.s.prepareDeposit(ASK);
    x.r.env.staleLeaves = true;
    expect((await x.s.deposit(plan, x.w.send, SIGN)).state).toBe('pending');
  });

  it('needs the acknowledgement, and a plan of this session that was not used', async () => {
    const x = await world();
    const plan = await x.s.prepareDeposit(ASK);
    await expect(x.s.deposit(plan, x.w.send, { signerRef: 'a', acknowledged: false })).rejects.toMatchObject({ code: 'ACK_REQUIRED' });
    await expect(x.s.deposit({ ...plan }, x.w.send, SIGN)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await x.s.deposit(plan, x.w.send, SIGN);
    await expect(x.s.deposit(plan, x.w.send, SIGN)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(x.w.sent).toHaveLength(1);
  });

  it('keeps finding a free index after many deposits', async () => {
    const x = await world();
    const ids = new Set<string>();
    for (let i = 0; i < 6; i++) ids.add((await deposited(x)).noteId);
    expect(ids.size).toBe(6);
  });

  it('refuses another deposit of an asset while one is unresolved, until reconciled or abandoned', async () => {
    const x = await world();
    x.w.fail = () => Promise.reject(new Error('the page is gone'));
    await expect(x.s.deposit(await x.s.prepareDeposit(ASK), x.w.send, SIGN)).rejects.toThrow('gone');
    const [open] = await x.s.pendingDeposits();
    expect(open).toMatchObject({ chainId: 31337, asset: 'native', amount: ASK.amount, depositor: S1 });
    await expect(x.s.prepareDeposit(ASK)).rejects.toMatchObject({ code: 'NOTE_STATE' });
    await expect(x.s.prepareDeposit({ ...ASK, asset: TOKEN_ASSET })).resolves.toBeDefined();
    expect((await x.s.reconcile()).unresolved).toEqual([{ id: open!.id, kind: 'deposit' }]);
    await x.s.abandon(open!.id);
    expect(await x.s.pendingDeposits()).toEqual([]);
    await expect(x.s.prepareDeposit(ASK)).resolves.toBeDefined();
  });

  it('will not send a plan prepared before another attempt became unresolved', async () => {
    const x = await world();
    const first = await x.s.prepareDeposit(ASK);
    const second = await x.s.prepareDeposit(ASK);
    x.w.fail = () => Promise.reject(new Error('gone'));
    await expect(x.s.deposit(first, x.w.send, SIGN)).rejects.toThrow('gone');
    await expect(x.s.deposit(second, x.w.send, SIGN)).rejects.toMatchObject({ code: 'NOTE_STATE' });
    expect(x.w.sent).toEqual([]);
  });

  it('closes the attempt when the wallet refused or the transaction reverted', async () => {
    const x = await world();
    x.w.fail = () => Promise.reject(new TxNotSentError('rejected in the wallet'));
    await expect(x.s.deposit(await x.s.prepareDeposit(ASK), x.w.send, SIGN)).rejects.toThrow('rejected in the wallet');
    expect(await x.s.pendingDeposits()).toEqual([]);
    x.w.fail = (_tx, mine) => Promise.resolve({ ...mine(), status: 'reverted' as const });
    await expect(x.s.deposit(await x.s.prepareDeposit(ASK), x.w.send, SIGN)).rejects.toMatchObject({ code: 'RECEIPT_INVALID' });
    expect(await x.s.pendingDeposits()).toEqual([]);
    x.w.fail = (_tx, mine) => Promise.resolve({ ...mine(), status: 'pending' as unknown as 'success' });
    await expect(x.s.deposit(await x.s.prepareDeposit(ASK), x.w.send, SIGN)).rejects.toMatchObject({ code: 'RECEIPT_INVALID' });
    expect(await x.s.pendingDeposits()).toHaveLength(1);
  });

  it('leaves the attempt open when the receipt cannot be read, for reconcile to finish', async () => {
    const x = await world();
    x.w.fail = (_tx, mine) => Promise.resolve({ ...mine(), logs: [] });
    await expect(x.s.deposit(await x.s.prepareDeposit(ASK), x.w.send, SIGN)).rejects.toMatchObject({ code: 'RECEIPT_INVALID' });
    expect(await x.s.pendingDeposits()).toHaveLength(1);
    expect((await x.s.reconcile()).updated.map((u) => u.state)).toEqual(['confirmed']);
    expect(await x.s.pendingDeposits()).toEqual([]);
  });

  it('sends one deposit when called twice at once', async () => {
    const x = await world();
    const plan = await x.s.prepareDeposit(ASK);
    const other = await x.s.prepareDeposit(ASK);
    const results = await Promise.allSettled([x.s.deposit(plan, x.w.send, SIGN), x.s.deposit(other, x.w.send, SIGN)]);
    expect(results.map((p) => p.status)).toEqual(['fulfilled', 'rejected']);
    expect(x.w.sent).toHaveLength(1);
  });

  it('refuses while the last recovery was incomplete', async () => {
    const x = await world();
    await x.r.vault.setScope('privacy-pools:31337', 'incomplete', 'indexer down');
    await expect(x.s.prepareDeposit(ASK)).rejects.toMatchObject({ code: 'SCOPE_INCOMPLETE' });
  });
});

describe('relayed exit', () => {
  it('journals before the request, then records the exit from chain evidence', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    const result = await x.s.exit(note.noteId, quote);
    expect(result).toMatchObject({ newState: 'exited', destination: D1 });
    expect((await x.r.vault.getNote(note.noteId))!.state).toBe('exited');
    expect((await readAttempts(x.r.vault, note.noteId)).attempts).toEqual([
      { kind: 'exit', status: 'done', startedAt: expect.any(Number) as number, txHash: result.txHash },
    ]);
    await expect(x.s.exit(note.noteId, quote)).rejects.toMatchObject({ code: 'NOTE_STATE' });
    expect(posts(x.r)).toBe(1);
  });

  it('keeps an unknown outcome open, refuses to resend and lets the chain decide', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    x.r.setRelayer({ status: 502 });
    await expect(x.s.exit(note.noteId, quote)).rejects.toBeInstanceOf(RelayOutcomeUnknownError);
    expect((await x.s.notes())[0]!.open.map((a) => a.kind)).toEqual(['exit']);
    x.r.setRelayer({});
    await expect(x.s.exit(note.noteId, quote)).rejects.toMatchObject({ code: 'NOTE_STATE' });
    expect((await x.s.reconcile()).unresolved).toEqual([{ id: note.noteId, kind: 'exit' }]);
    expect(posts(x.r)).toBe(1);
  });

  it('allows a new attempt after a definite refusal', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    x.r.setRelayer({ badRequestResult: { success: false, error: 'WithdrawalValidationError::FEE_TOO_LOW(x)' } });
    await expect(x.s.exit(note.noteId, quote)).rejects.toMatchObject({ code: 'RELAYER_REJECTED' });
    expect(await openKinds(x, note.noteId)).toEqual([]);
    x.r.setRelayer({});
    await expect(x.s.exit(note.noteId, await quoteFor(x, note))).resolves.toMatchObject({ newState: 'exited' });
  });

  it('sends one request when called twice at once', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    const results = await Promise.allSettled([x.s.exit(note.noteId, quote), x.s.exit(note.noteId, quote)]);
    expect(results.map((p) => p.status)).toEqual(['fulfilled', 'rejected']);
    expect(posts(x.r)).toBe(1);
  });

  it('keeps the attempt open while the spend is not visible', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    x.r.env.spent.add = () => x.r.env.spent;
    expect((await x.s.exit(note.noteId, quote)).newState).toBe('exiting');
    expect((await x.r.vault.getNote(note.noteId))!.state).toBe('confirmed');
    expect(await openKinds(x, note.noteId)).toEqual(['exit']);
  });

  it('rejects an unknown note', async () => {
    const x = await world();
    await expect(x.s.quoteExit(`0x${'00'.repeat(32)}`, { destination: D1 })).rejects.toMatchObject({ code: 'NOTE_NOT_FOUND' });
  });
});

describe('a vault locked while something is on its way', () => {
  it.each(['exit', 'ragequit'] as const)('starts no %s proof after a lock during preflight', async (kind) => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    const crypto = x.r.env.crypto;
    const digests = crypto.artifactDigests.bind(crypto);
    crypto.artifactDigests = async (circuits) => {
      const pins = await digests(circuits);
      x.r.vault.lock();
      return pins;
    };
    const withdraw = vi.spyOn(crypto, 'proveWithdrawal');
    const emergency = vi.spyOn(crypto, 'proveRagequit');
    const pending = kind === 'exit' ? x.s.exit(note.noteId, quote) : x.s.prepareRagequit(note.noteId);
    await expect(pending).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(withdraw).not.toHaveBeenCalled();
    expect(emergency).not.toHaveBeenCalled();
    expect(posts(x.r)).toBe(0);
  });

  it('posts no withdrawal when locked while the proof is made, and reconcile later closes the attempt', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    whileProving(x, () => { x.r.vault.lock(); });
    await expect(x.s.exit(note.noteId, quote)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(posts(x.r)).toBe(0);

    const { vault, s, out } = await unlockAndReconcile(x);
    expect(out).toEqual({ updated: [], unresolved: [], errors: [] });
    expect(await history(vault, note.noteId)).toEqual([['exit', 'failed']]);
    expect((await vault.getNote(note.noteId))!.state).toBe('confirmed');
    expect(posts(x.r)).toBe(0);
    await expect(s.exit(note.noteId, await s.quoteExit(note.noteId, { destination: D1 }))).resolves.toMatchObject({ newState: 'exited' });
    expect(posts(x.r)).toBe(1);
  });

  it('posts no withdrawal when locked while an expired quote is replaced', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    let replaced = false;
    whileProving(x, () => { x.r.clock.now += 58_000; });
    onRelayerCall(x, '/relayer/quote', () => {
      replaced = true;
      x.r.vault.lock();
    });
    await expect(x.s.exit(note.noteId, quote)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(replaced).toBe(true);
    expect(posts(x.r)).toBe(0);
  });

  it('posts no withdrawal when locked just after the attempt is marked as leaving', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    let writes = 0;
    const put = x.r.vault.putCache.bind(x.r.vault);
    x.r.vault.putCache = async (id, data) => {
      await put(id, data);
      // The first write opens the attempt, the second removes its unsent mark.
      if (id === `ppv1-attempt:${note.noteId}` && ++writes === 2) x.r.vault.lock();
    };
    await expect(x.s.exit(note.noteId, quote)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(writes).toBe(2);
    expect(posts(x.r)).toBe(0);
  });

  it('posts no withdrawal once the caller may no longer send it', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    let changed = false;
    whileProving(x, () => { changed = true; });
    const assertCurrent = (): void => {
      if (changed) throw new Error('the keys changed');
    };
    await expect(x.s.exit(note.noteId, quote, assertCurrent)).rejects.toThrow('the keys changed');
    expect(posts(x.r)).toBe(0);
    expect(await history(x.r.vault, note.noteId)).toEqual([['exit', 'failed']]);
  });

  it('keeps a request that did leave open, though its answer could not be journalled', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    x.r.setRelayer({ status: 502 });
    onRelayerCall(x, '/relayer/request', () => { x.r.vault.lock(); });
    await expect(x.s.exit(note.noteId, quote)).rejects.toBeInstanceOf(RelayOutcomeUnknownError);
    expect(posts(x.r)).toBe(1);

    const { vault, out } = await unlockAndReconcile(x);
    expect(out.unresolved).toEqual([{ id: note.noteId, kind: 'exit' }]);
    expect(await history(vault, note.noteId)).toEqual([['exit', 'open']]);
    expect(posts(x.r)).toBe(1);
  });

  it('still surfaces RelayOutcomeUnknownError when a txHash cannot be journalled after lock', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    const pendingHash = `0x${'cd'.repeat(32)}`;
    x.r.setRelayer({ badRequestResult: { success: false, error: `BlockchainError::TRANSACTION_PENDING(pending, {"hash":"${pendingHash}"})` } });
    onRelayerCall(x, '/relayer/request', () => { x.r.vault.lock(); });
    const err = await x.s.exit(note.noteId, quote).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(RelayOutcomeUnknownError);
    expect((err as RelayOutcomeUnknownError).txHash).toBe(pendingHash);
    expect(posts(x.r)).toBe(1);
  });

  it('leaves alone the attempt of a withdrawal that is still being proved', async () => {
    const x = await world();
    const note = await deposited(x);
    const quote = await quoteFor(x, note);
    let started: () => void = () => undefined;
    let release: () => void = () => undefined;
    const proving = new Promise<void>((resolve) => { started = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const prove = x.r.env.crypto.proveWithdrawal.bind(x.r.env.crypto);
    x.r.env.crypto.proveWithdrawal = (i) => {
      started();
      return held.then(() => prove(i));
    };
    const running = x.s.exit(note.noteId, quote);
    await proving;
    expect((await x.s.reconcile()).unresolved).toEqual([{ id: note.noteId, kind: 'exit' }]);
    await expect(x.s.abandon(note.noteId)).rejects.toMatchObject({ code: 'NOTE_STATE' });
    release();
    await expect(running).resolves.toMatchObject({ newState: 'exited' });
    expect(posts(x.r)).toBe(1);
  });

  it('broadcasts no approval for a token deposit', async () => {
    const x = await world();
    const plan = await x.s.prepareDeposit({ ...ASK, asset: TOKEN_ASSET });
    const broadcast: PreparedTx[] = [];
    // Locked while the wallet prepares; like the app, it broadcasts only once the hash was taken.
    const send: TxSender = async (tx, onBroadcast) => {
      x.r.vault.lock();
      await onBroadcast(`0x${'aa'.repeat(32)}`);
      broadcast.push(tx);
      return x.r.env.execute(tx);
    };
    await expect(x.s.deposit(plan, send, SIGN)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(broadcast).toEqual([]);
    const { s, out } = await unlockAndReconcile(x);
    expect(out.updated).toEqual([]);
    expect(out.unresolved.map((u) => u.kind)).toEqual(['deposit']);
    expect(await s.notes()).toEqual([]);
  });

  it('asks for no signature once locked between the approval and the deposit', async () => {
    const x = await world();
    const plan = await x.s.prepareDeposit({ ...ASK, asset: TOKEN_ASSET });
    x.w.fail = (_tx, mine) => {
      const receipt = mine();
      x.r.vault.lock();
      return Promise.resolve(receipt);
    };
    await expect(x.s.deposit(plan, x.w.send, SIGN)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
    expect(x.w.sent.map((t) => t.kind)).toEqual(['approve']);
  });
});

describe('ragequit', () => {
  it('needs no list provider or relayer, and records the event of the receipt', async () => {
    const x = await world();
    const note = await deposited(x);
    x.r.env.aspLeaves.length = 0;
    x.r.setRelayer({ status: 500 });
    const tx = await x.s.prepareRagequit(note.noteId);
    expect(tx).toMatchObject({ kind: 'ragequit', from: S1, value: 0n });
    const after = await x.s.ragequit(note.noteId, tx, x.w.send);
    expect(after.state).toBe('ragequit');
    expect(x.w.sent.slice(1)).toEqual([tx]);
    expect((await readAttempts(x.r.vault, note.noteId)).attempts.map((a) => [a.kind, a.status])).toEqual([['ragequit', 'done']]);
    await expect(x.s.prepareRagequit(note.noteId)).rejects.toMatchObject({ code: 'NOTE_STATE' });
  });

  it('sends only the transaction it prepared for that note', async () => {
    const x = await world();
    const a = await deposited(x);
    const b = await deposited(x);
    const tx = await x.s.prepareRagequit(a.noteId);
    const forged: PreparedTx = { ...tx };
    await expect(x.s.ragequit(a.noteId, forged, x.w.send)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(x.s.ragequit(b.noteId, tx, x.w.send)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(Object.isFrozen(tx)).toBe(true);
    expect(x.w.sent).toHaveLength(2);
  });

  it('is available while a relayed exit is unanswered, and closes it', async () => {
    const x = await world();
    const note = await deposited(x);
    x.r.setRelayer({});
    const quote = await quoteFor(x, note);
    x.r.setRelayer({ status: 502 });
    await expect(x.s.exit(note.noteId, quote)).rejects.toBeInstanceOf(RelayOutcomeUnknownError);
    await x.s.ragequit(note.noteId, await x.s.prepareRagequit(note.noteId), x.w.send);
    expect((await readAttempts(x.r.vault, note.noteId)).attempts.map((a) => [a.kind, a.status])).toEqual([['exit', 'failed'], ['ragequit', 'done']]);
  });

  it('is not sent twice while unresolved', async () => {
    const x = await world();
    const note = await deposited(x);
    const tx = await x.s.prepareRagequit(note.noteId);
    x.w.fail = () => Promise.reject(new Error('gone'));
    await expect(x.s.ragequit(note.noteId, tx, x.w.send)).rejects.toThrow('gone');
    await expect(x.s.ragequit(note.noteId, tx, x.w.send)).rejects.toMatchObject({ code: 'NOTE_STATE' });
    await x.s.abandon(note.noteId);
    await expect(x.s.ragequit(note.noteId, tx, x.w.send)).resolves.toMatchObject({ state: 'ragequit' });
  });

  it('closes the attempt when refused or reverted, and leaves it open without the event', async () => {
    const x = await world();
    const note = await deposited(x);
    const tx = await x.s.prepareRagequit(note.noteId);
    x.w.fail = () => Promise.reject(new TxNotSentError('no'));
    await expect(x.s.ragequit(note.noteId, tx, x.w.send)).rejects.toThrow('no');
    x.w.fail = () => Promise.resolve({ transactionHash: `0x${'aa'.repeat(32)}`, blockNumber: 1n, from: S1, to: tx.to, status: 'reverted' as const, logs: [], confirmations: 5 });
    await expect(x.s.ragequit(note.noteId, tx, x.w.send)).rejects.toMatchObject({ code: 'RECEIPT_INVALID' });
    expect(await openKinds(x, note.noteId)).toEqual([]);
    x.w.fail = (_t, mine) => Promise.resolve({ ...mine(), logs: [] });
    expect((await x.s.ragequit(note.noteId, tx, x.w.send)).state).toBe('confirmed');
    expect(await openKinds(x, note.noteId)).toEqual(['ragequit']);
  });
});

describe('recovery and review', () => {
  it('reports the list provider review', async () => {
    const x = await world();
    const note = await deposited(x);
    await expect(x.s.depositReview(note.noteId)).resolves.toBe('approved');
  });

  it('rebuilds notes into a vault restored from a backup made before them', async () => {
    const x = await world();
    const early = await x.s.exportBackup(PASS);
    const note = await deposited(x);
    const s = await sessionOn(x.r, await restoreBackup(new MemoryVaultStorage(), early, PASS), false);
    expect(await s.notes()).toEqual([]);
    const out = await s.recover(31337);
    expect(out).toMatchObject({ complete: true, unverified: 0, failures: [] });
    expect(out.notes.map((n) => n.state)).toEqual(['confirmed']);
    expect((await s.notes()).map((n) => n.note.depositTx)).toEqual([note.depositTx]);
    expect((await s.recover(31337)).notes).toEqual([]);
  });

  it('marks the chain incomplete when it cannot search, and falls back to logs for known addresses', async () => {
    const x = await world({ deps: { history: { getDeposits: () => Promise.reject(new Error('asp down')) } } });
    await deposited(x);
    const blind = await x.s.recover(31337);
    expect(blind.complete).toBe(false);
    expect(blind.failures.map((f) => f.message)).toEqual(['asp down', 'asp down']);
    await expect(x.s.prepareDeposit(ASK)).rejects.toMatchObject({ code: 'SCOPE_INCOMPLETE' });
    const byLogs = await x.s.recover(31337, { stealthAddresses: [S1] });
    expect(byLogs).toMatchObject({ complete: true, failures: [] });
    await expect(x.s.prepareDeposit(ASK)).resolves.toBeDefined();
  });

  it('counts used deposits it could not rebuild, unless the logs find them', async () => {
    const x = await world();
    await deposited(x);
    x.r.env.editDeposits = () => [];
    expect(await x.s.recover(31337)).toMatchObject({ complete: false, unverified: 1 });
    expect(await x.s.recover(31337, { stealthAddresses: [D2] })).toMatchObject({ complete: false, unverified: 1 });
    expect(await x.s.recover(31337, { stealthAddresses: [S1] })).toMatchObject({ complete: true, unverified: 0 });
  });

  const down = (): Promise<never> => Promise.reject(new Error('asp down'));
  const OUTAGES: [string, NonNullable<NonNullable<Parameters<typeof vaultRig>[0]>['deps']>][] = [
    ['the list provider is down', { history: { getDeposits: down }, stateSource: { getStateLeaves: down } }],
    ['only its state leaves are down', { stateSource: { getStateLeaves: down } }],
  ];
  it.each(OUTAGES)('stays incomplete when %s and the scanned addresses do not explain a used deposit', async (_name, deps) => {
    const x = await world({ deps });
    const early = await x.s.exportBackup(PASS);
    await deposited(x);
    const s = await sessionOn(x.r, await restoreBackup(new MemoryVaultStorage(), early, PASS), false);
    expect(await s.recover(31337, { stealthAddresses: [D2] })).toMatchObject({ complete: false, unverified: 1, failures: [] });
    await expect(s.prepareDeposit(ASK)).rejects.toMatchObject({ code: 'SCOPE_INCOMPLETE' });
    expect(await s.recover(31337, { stealthAddresses: [S1] })).toMatchObject({ complete: true, unverified: 0 });
  });

  it.each(OUTAGES)('does not count a deposit the vault already holds when %s', async (_name, deps) => {
    const x = await world({ deps });
    await deposited(x);
    expect(await x.s.recover(31337, { stealthAddresses: [D2] })).toMatchObject({ complete: true, unverified: 0, failures: [] });
    await expect(x.s.prepareDeposit(ASK)).resolves.toBeDefined();
  });

  it('does not count a deposit that one path rebuilt while the other pool needed the logs', async () => {
    const holder: { env?: VaultRig['env'] } = {};
    const x = await world({ deps: { stateSource: { getStateLeaves: (c, scope) => (scope === 222n ? down() : holder.env!.getStateLeaves(c, scope)) } } });
    holder.env = x.r.env;
    await deposited(x);
    expect(await x.s.recover(31337)).toMatchObject({ complete: false });
    expect(await x.s.recover(31337, { stealthAddresses: [D2] })).toMatchObject({ complete: true, unverified: 0, failures: [] });
  });

  it('needs the seed of a backup', async () => {
    const x = await world();
    const bare = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
    const s = await sessionOn(x.r, bare, false);
    await expect(s.recover(31337)).rejects.toMatchObject({ code: 'KEY_REQUIRED_FOR_NOTE' });
    await expect(s.prepareDeposit(ASK)).rejects.toMatchObject({ code: 'ACK_REQUIRED' });
  });
});

// Each test repeats a whole flow once per vault write, with two scrypt unlocks each time. Under coverage on a CI runner
// that passes the default 60 s, so the block has its own limit.
describe('a page that dies at any vault write', { timeout: 240_000 }, () => {
  /** Runs `flow` against storage that stops after k writes, restarts, reconciles, and hands the result to `check`. */
  async function everyInterruption(
    set: (x: World) => Promise<(s: PrivacyPoolsSession) => Promise<unknown>>,
    check: (x: World, after: PrivacyPoolsSession, sends: number) => Promise<void>,
  ): Promise<number> {
    for (let k = 0; ; k++) {
      expect(k).toBeLessThan(30);
      const x = await world();
      const flow = await set(x);
      const dying = dyingStorage(x.r.storage, k);
      const doomed = await sessionOn(x.r, await Vault.open(dying.storage, PASS), false);
      const before = x.w.sent.length + posts(x.r);
      await flow(doomed).catch(() => undefined);
      const after = await sessionOn(x.r, await Vault.open(x.r.storage, PASS), false);
      const sends = x.w.sent.length + posts(x.r) - before;
      await after.reconcile();
      expect(x.w.sent.length + posts(x.r) - before).toBe(sends);
      expect(sends).toBeLessThanOrEqual(1);
      await check(x, after, sends);
      if (!dying.dead()) return k;
    }
  }

  it('deposit: what was sent is found, and nothing was sent without a journal entry', async () => {
    const writes = await everyInterruption(
      (x) => Promise.resolve(async (s) => s.deposit(await s.prepareDeposit(ASK), x.w.send, SIGN)),
      async (x, after, sends) => {
        const notes = await after.notes();
        expect(notes).toHaveLength(sends);
        if (sends === 1) expect(notes[0]!.note.state).toBe('confirmed');
        expect(notes.flatMap((n) => n.open)).toEqual([]);
        if (sends === 1) expect(await after.pendingDeposits()).toEqual([]);
        if (sends === 1) expect(await depositIds(x.r.vault)).toHaveLength(1);
      },
    );
    expect(writes).toBeGreaterThanOrEqual(7);
  });

  it('relayed exit', async () => {
    let id = '';
    await everyInterruption(
      async (x) => {
        const note = await deposited(x);
        id = note.noteId;
        const quote = await quoteFor(x, note);
        return (s) => s.exit(id, quote);
      },
      async (x, after, sends) => {
        const [only] = await after.notes();
        expect(only!.note.state).toBe(sends === 1 ? 'exited' : 'confirmed');
        if (sends !== 1) return;
        expect(only!.open).toEqual([]);
        // nothing leaves without a journal entry
        expect((await readAttempts(x.r.vault, only!.note.noteId)).attempts.map((a) => a.kind)).toContain('exit');
      },
    );
  });

  it('ragequit', async () => {
    await everyInterruption(
      async (x) => {
        const note = await deposited(x);
        return async (s) => s.ragequit(note.noteId, await s.prepareRagequit(note.noteId), x.w.send);
      },
      async (x, after, sends) => {
        const [only] = await after.notes();
        expect(only!.note.state).toBe(sends === 1 ? 'ragequit' : 'confirmed');
        if (sends !== 1) return;
        expect(only!.open).toEqual([]);
        expect((await readAttempts(x.r.vault, only!.note.noteId)).attempts.map((a) => a.kind)).toContain('ragequit');
      },
    );
  });
});

describe('deposit index after a broadcast that did not stick', () => {
  const HASH = `0x${'ab'.repeat(32)}` as const;
  const OTHERS = [D2, D1, `0x${'41'.repeat(20)}`, `0x${'42'.repeat(20)}`, `0x${'43'.repeat(20)}`] as const;
  const pre = (p: Awaited<ReturnType<PrivacyPoolsSession['prepareDeposit']>>): string => p.quote.adapterData['precommitment']!;
  const index = (p: Awaited<ReturnType<PrivacyPoolsSession['prepareDeposit']>>): string => p.quote.adapterData['index']!;

  /** Broadcast (the hash is reported unless the sender dies first), then no receipt. */
  const lost = (report = true): TxSender => async (_tx, onBroadcast) => {
    if (report) await onBroadcast(HASH);
    throw new Error('receipt timeout');
  };
  const reverted = (report = true): TxSender => async (tx, onBroadcast) => {
    if (report && tx.kind !== 'approve') await onBroadcast(HASH);
    return { transactionHash: HASH, blockNumber: 1n, from: tx.from, to: tx.to, status: 'reverted', logs: [], confirmations: 5 };
  };
  const refused: TxSender = () => Promise.reject(new TxNotSentError('rejected in the wallet'));

  async function fails(x: World, send: TxSender, ask: Parameters<PrivacyPoolsSession['prepareDeposit']>[0] = ASK) {
    const plan = await x.s.prepareDeposit(ask);
    await expect(x.s.deposit(plan, send, SIGN)).rejects.toThrow();
    for (const p of await x.s.pendingDeposits()) await x.s.abandon(p.id);
    return plan;
  }

  it.each([
    ['abandoned after its hash was recorded', lost()],
    ['abandoned after an unknown outcome without a hash', lost(false)],
    ['reverted', reverted()],
    ['reverted, with a sender that never reported the hash', reverted(false)],
  ])('is not handed to another address: %s', async (_name, send) => {
    const x = await world();
    const first = await fails(x, send);
    const second = await x.s.prepareDeposit({ ...ASK, depositor: D2 });
    expect(pre(second)).not.toBe(pre(first));
    expect(second.txs[0]!.data).not.toBe(first.txs[0]!.data);
    expect([index(first), index(second)]).toEqual(['0', '1']);
    // The pool of another asset has its own scope, so its indexes are not affected.
    expect(index(await x.s.prepareDeposit({ ...ASK, asset: TOKEN_ASSET, depositor: D2 }))).toBe('0');
  });

  it('stays with the same address, which gains nothing to link', async () => {
    const x = await world();
    const first = await fails(x, lost());
    expect(pre(await x.s.prepareDeposit(ASK))).toBe(pre(first));
  });

  it('is kept when nothing was broadcast, so that recovery does not meet a gap', async () => {
    const x = await world();
    const first = await fails(x, refused);
    expect(pre(await x.s.prepareDeposit({ ...ASK, depositor: D2 }))).toBe(pre(first));
  });

  it('is kept when only the token approval was broadcast', async () => {
    const x = await world();
    const ask = { ...ASK, asset: TOKEN_ASSET };
    const first = await fails(x, reverted(), ask);
    expect(pre(await x.s.prepareDeposit({ ...ask, depositor: D2 }))).toBe(pre(first));
  });

  it.each([
    ['with a hash reported', lost()],
    ['without a hash reported', lost(false)],
  ])('clears the pending deposit and keeps the index when token approval outcome is unknown (%s)', async (_name, send) => {
    const x = await world();
    const ask = { ...ASK, asset: TOKEN_ASSET };
    const first = await x.s.prepareDeposit(ask);
    await expect(x.s.deposit(first, send, SIGN)).rejects.toThrow('receipt timeout');
    expect(await x.s.pendingDeposits()).toEqual([]);
    const retry = await x.s.prepareDeposit(ask);
    expect(pre(retry)).toBe(pre(first));
    expect(index(retry)).toBe('0');
    const second = await x.s.prepareDeposit({ ...ask, depositor: D2 });
    expect(pre(second)).toBe(pre(first));
    expect(index(second)).toBe('0');
  });

  it('clears the pending deposit and keeps the index when token approval returns a malformed receipt', async () => {
    const x = await world();
    const ask = { ...ASK, asset: TOKEN_ASSET };
    const first = await x.s.prepareDeposit(ask);
    const malformed: TxSender = () => Promise.resolve(null as unknown as TxReceiptLike);
    await expect(x.s.deposit(first, malformed, SIGN)).rejects.toMatchObject({ code: 'RECEIPT_INVALID' });
    expect(await x.s.pendingDeposits()).toEqual([]);
    const retry = await x.s.prepareDeposit(ask);
    expect(pre(retry)).toBe(pre(first));
    expect(index(retry)).toBe('0');
    const second = await x.s.prepareDeposit({ ...ask, depositor: D2 });
    expect(pre(second)).toBe(pre(first));
    expect(index(second)).toBe('0');
  });

  it('does not mask an approval error with VAULT_LOCKED when the vault locks before rejection', async () => {
    const x = await world();
    const ask = { ...ASK, asset: TOKEN_ASSET };
    const first = await x.s.prepareDeposit(ask);
    const lockThenFail: TxSender = () => {
      x.r.vault.lock();
      return Promise.reject(new Error('receipt timeout'));
    };
    await expect(x.s.deposit(first, lockThenFail, SIGN)).rejects.toThrow('receipt timeout');
    const { out } = await unlockAndReconcile(x);
    expect(out.unresolved.map((u) => u.kind)).toEqual(['deposit']);
  });

  it('is not sent from a plan prepared before the other address broadcast it', async () => {
    const x = await world();
    const stale = await x.s.prepareDeposit({ ...ASK, depositor: D2 });
    await fails(x, lost());
    await expect(x.s.deposit(stale, x.w.send, SIGN)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(x.w.sent).toEqual([]);
    expect(await x.s.pendingDeposits()).toEqual([]);
  });

  it('leaves an abandoned deposit that is mined later for recovery to find', async () => {
    const x = await world();
    let late: PreparedTx | undefined;
    await fails(x, async (tx, onBroadcast) => {
      late = tx;
      await onBroadcast(HASH);
      throw new Error('receipt timeout');
    });
    const second = await deposited(x, { ...ASK, depositor: D2 });
    x.r.env.execute(late!);
    const found = await x.s.recover(31337);
    expect(found.complete).toBe(true);
    expect((await x.s.notes()).map((n) => n.note.depositor).sort()).toEqual([S1, second.depositor].sort());
  });

  it('refuses a deposit that recovery from the seed could no longer reach', async () => {
    const x = await world();
    for (const [i, depositor] of OTHERS.entries()) {
      expect(index(await fails(x, lost(), { ...ASK, depositor }))).toBe(String(i));
    }
    await expect(x.s.prepareDeposit(ASK)).rejects.toMatchObject({ code: 'PRECOMMITMENT_EXHAUSTED' });
    // An address that already used one of them can still deposit there.
    expect(index(await x.s.prepareDeposit({ ...ASK, depositor: OTHERS[0] }))).toBe('0');
  });
});
