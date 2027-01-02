/** D8: after any interruption the chain decides, state only moves forward, and nothing is sent again. */
import { D2, MemoryVaultStorage, S1, Vault, computeNoteId, makeSeed, type PoolNote } from '@ghostpay/external-pools';
import { describe, expect, it } from 'vitest';
import { decodeNoteData } from './adapter.js';
import { POOL } from './fakes.testutil.js';
import { TOKEN_ASSET } from './harness.testutil.js';
import { beginAttempt, openAttempts, recordTxHash } from './journal.js';
import { reconcile } from './reconcile.js';
import { ROOT_SEED_ID } from './seed.js';
import { KDF, PASS, journalledDeposit, sendExit, storedNote, vaultRig, type VaultRig } from './session.testutil.js';

const run = (r: VaultRig): ReturnType<typeof reconcile> => reconcile(r.vault, r.deps);
const stateOf = async (r: VaultRig, note: PoolNote): Promise<string> => (await r.vault.getNote(note.noteId))!.state;
const posts = (r: VaultRig): number => r.calls.filter((c) => c.method === 'POST').length;

describe('reconcile: deposits without a note', () => {
  it('leaves a deposit that never reached the chain open, and stores nothing', async () => {
    const r = await vaultRig();
    const d = await journalledDeposit(r);
    expect(await run(r)).toEqual({ updated: [], unresolved: [{ id: d.id, kind: 'deposit' }], errors: [] });
    expect(await r.vault.listNotes()).toEqual([]);
    expect(await openAttempts(r.vault, d.id)).toHaveLength(1);
  });

  it('builds the note from the receipt of a journalled hash, with the id entry would have given it', async () => {
    const r = await vaultRig();
    const d = await journalledDeposit(r);
    const receipt = d.mine();
    await recordTxHash(r.vault, d.id, receipt.transactionHash);
    const out = await run(r);
    const id = computeNoteId('privacy-pools', 31337, receipt.transactionHash, 1);
    expect(out).toEqual({ updated: [{ noteId: id, state: 'confirmed' }], unresolved: [], errors: [] });
    expect((await r.vault.getNote(id))!).toMatchObject({ depositor: S1, depositBlock: receipt.blockNumber, state: 'confirmed' });
    expect(await openAttempts(r.vault, d.id)).toEqual([]);
    expect(await run(r)).toEqual({ updated: [], unresolved: [], errors: [] });
  });

  it.each([
    ['no hash was journalled', (): Promise<void> => Promise.resolve()],
    ['the journalled hash is the approval', async (r: VaultRig, id: string, hashes: string[]) => recordTxHash(r.vault, id, hashes[0] as `0x${string}`)],
  ] as const)('finds it from contract state when %s', async (_n, journal) => {
    const r = await vaultRig();
    const d = await journalledDeposit(r, TOKEN_ASSET);
    const hashes = d.txs.map((tx) => r.env.execute(tx).transactionHash);
    await journal(r, d.id, hashes);
    const out = await run(r);
    expect(out.updated).toEqual([{ noteId: d.id, state: 'confirmed' }]);
    expect((await r.vault.getNote(d.id))!.asset).toBe(TOKEN_ASSET);
    expect(await openAttempts(r.vault, d.id)).toEqual([]);
  });

  it('falls back to contract state when the RPC has pruned the receipt', async () => {
    const r = await vaultRig();
    const d = await journalledDeposit(r);
    await recordTxHash(r.vault, d.id, d.mine().transactionHash);
    r.deps = { ...r.deps, chain: { ...r.deps.chain, getTransactionLogs: () => Promise.reject(new Error('pruned')) } };
    expect((await run(r)).updated).toEqual([{ noteId: d.id, state: 'confirmed' }]);
  });

  it('skips malformed Deposited logs in the receipt and still confirms from valid logs or state', async () => {
    const r = await vaultRig();
    const d = await journalledDeposit(r);
    const receipt = d.mine();
    await recordTxHash(r.vault, d.id, receipt.transactionHash);
    const orig = r.deps.chain.getTransactionLogs.bind(r.deps.chain);
    r.deps = {
      ...r.deps,
      chain: {
        ...r.deps.chain,
        getTransactionLogs: async (c, h) => {
          const logs = await orig(c, h);
          return logs.map((l, i) => (i === 1 ? { ...l, data: '0x1234' as const } : l));
        },
      },
    };
    expect((await run(r)).updated).toEqual([{ noteId: d.id, state: 'confirmed' }]);
  });

  it('keeps a mined deposit open while neither a receipt nor the list shows it', async () => {
    const r = await vaultRig();
    const d = await journalledDeposit(r);
    d.mine();
    r.env.editDeposits = () => [];
    expect(await run(r)).toEqual({ updated: [], unresolved: [{ id: d.id, kind: 'deposit' }], errors: [] });
  });

  it('calls the note pending while the tree cannot confirm it, then confirms it', async () => {
    const r = await vaultRig();
    const d = await journalledDeposit(r);
    const receipt = d.mine();
    await recordTxHash(r.vault, d.id, receipt.transactionHash);
    r.env.staleLeaves = true;
    const first = await run(r);
    expect(first.updated.map((u) => u.state)).toEqual(['pending']);
    r.env.staleLeaves = false;
    expect((await run(r)).updated).toEqual([{ noteId: first.updated[0]!.noteId, state: 'confirmed' }]);
  });

  it('reports a journal that does not belong to the stored seed', async () => {
    const r = await vaultRig();
    const d = await journalledDeposit(r);
    d.mine();
    const other = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
    await other.putCache(ROOT_SEED_ID, makeSeed(5).use((s) => new Uint8Array(s)));
    const copy = await journalledDeposit(r, 'native', other);
    copy.mine();
    const out = await reconcile(other, r.deps);
    expect(out.errors).toEqual([{ id: copy.id, message: 'the journalled deposit was not derived from the stored seed' }]);
    expect(await other.listNotes()).toEqual([]);
  });

  it('does not take a deposit another address made with our precommitment', async () => {
    const r = await vaultRig();
    const d = await journalledDeposit(r);
    r.env.fund(D2, 10n ** 12n);
    r.env.execute({ ...d.txs[0]!, from: D2 });
    const out = await run(r);
    expect(out.errors).toEqual([{ id: d.id, message: 'another address deposited with this precommitment' }]);
    expect(out.unresolved).toEqual([{ id: d.id, kind: 'deposit' }]);
    expect(await r.vault.listNotes()).toEqual([]);
  });

  it('does not store a second note for one recorded before the attempt was closed', async () => {
    const r = await vaultRig();
    const d = await journalledDeposit(r);
    const note = await r.adapter.recordEntry(d.req, d.quote, d.mine());
    await r.vault.putNote(note);
    expect(await run(r)).toEqual({ updated: [], unresolved: [], errors: [] });
    expect((await r.vault.listNotes()).map((n) => n.noteId)).toEqual([note.noteId]);
    expect(await openAttempts(r.vault, d.id)).toEqual([]);
  });

  it('needs the root seed to resolve a deposit', async () => {
    const r = await vaultRig();
    const d = await journalledDeposit(r);
    const bare = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
    await journalledDeposit(r, 'native', bare);
    d.mine();
    expect((await reconcile(bare, r.deps)).errors).toEqual([{ id: d.id, message: 'the vault holds no root seed' }]);
  });
});

describe('reconcile: notes', () => {
  it('confirms a pending note once its commitment is in the tree, and never moves one back', async () => {
    const r = await vaultRig();
    const note = await r.enter({}, 0);
    await r.vault.putNote(note);
    expect(note.state).toBe('pending');
    expect((await run(r)).updated).toEqual([{ noteId: note.noteId, state: 'confirmed' }]);
    const commitment = decodeNoteData(note.adapterData).commitment;
    r.env.leaves[POOL.toLowerCase()] = [commitment + 1n];
    r.env.logs = [];
    expect((await run(r)).updated).toEqual([]);
    expect(await stateOf(r, note)).toBe('confirmed');
  });

  it('settles an exit of unknown outcome only when the nullifier is spent, and never resends', async () => {
    const r = await vaultRig();
    const note = await storedNote(r);
    await beginAttempt(r.vault, note.noteId, 'exit', 0);
    const hash = `0x${'ab'.repeat(32)}` as const;
    await recordTxHash(r.vault, note.noteId, hash);
    expect(await run(r)).toEqual({ updated: [], unresolved: [{ id: note.noteId, kind: 'exit', txHash: hash }], errors: [] });
    expect(await stateOf(r, note)).toBe('confirmed');
    expect(posts(r)).toBe(0);

    await sendExit(r, note); // the request the relayer had held back reaches the chain
    const sent = posts(r);
    expect(await run(r)).toEqual({ updated: [{ noteId: note.noteId, state: 'exited' }], unresolved: [], errors: [] });
    expect(await openAttempts(r.vault, note.noteId)).toEqual([]);
    expect(posts(r)).toBe(sent);
  });

  it('records a ragequit it was never told about', async () => {
    const r = await vaultRig();
    const note = await storedNote(r);
    await beginAttempt(r.vault, note.noteId, 'ragequit', 0);
    const [tx] = await r.adapter.prepareEmergencyExit(note);
    r.env.execute(tx!);
    expect((await run(r)).updated).toEqual([{ noteId: note.noteId, state: 'ragequit' }]);
    expect(await openAttempts(r.vault, note.noteId)).toEqual([]);
  });

  it('closes an attempt left open on a finished note, without reading the chain about it', async () => {
    const r = await vaultRig();
    const note = await storedNote(r);
    await sendExit(r, note);
    await r.vault.setState(note.noteId, 'exited');
    await beginAttempt(r.vault, note.noteId, 'exit', 0);
    const reads = r.env.calls.length;
    expect(await run(r)).toEqual({ updated: [], unresolved: [], errors: [] });
    expect(r.env.calls.length).toBe(reads);
    expect(await openAttempts(r.vault, note.noteId)).toEqual([]);
  });

  it('reports a note it cannot check and still handles the others', async () => {
    const r = await vaultRig();
    const a = await storedNote(r);
    const b = await storedNote(r);
    const [tx] = await r.adapter.prepareEmergencyExit(b);
    r.env.execute(tx!);
    await beginAttempt(r.vault, a.noteId, 'exit', 0);
    const bad = decodeNoteData(a.adapterData).nullifierHash;
    const has = r.env.spent.has.bind(r.env.spent);
    r.env.spent.has = (v) => {
      if (v === bad) throw new Error('rpc\u0007 down');
      return has(v);
    };
    const out = await run(r);
    expect(out.errors).toEqual([{ id: a.noteId, message: 'rpc? down' }]);
    expect(out.unresolved).toEqual([{ id: a.noteId, kind: 'exit' }]);
    expect(await stateOf(r, a)).toBe('confirmed');
    expect(await stateOf(r, b)).toBe('ragequit');
  });

  it('stops at a locked vault', async () => {
    const r = await vaultRig();
    r.vault.lock();
    await expect(run(r)).rejects.toMatchObject({ code: 'VAULT_LOCKED' });
  });
});
