/** The success path: entry, relayed exit, ragequit, then recovery from a restored backup; no ambient network access. */
import { D1, MemoryVaultStorage, S1 } from '@ghostpay/external-pools';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TOKEN_ASSET } from './harness.testutil.js';
// Through the package entry point: this is the surface the web app imports.
import { PrivacyPoolsSession, restoreBackup } from './index.js';
import { decodeNoteData } from './note-data.js';
import { PASS, sessionOn, vaultRig, wallet } from './session.testutil.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('success path', () => {
  it('deposits, exits through a relayer, ragequits and recovers using only the injected transports', async () => {
    let ambient = 0;
    vi.stubGlobal('fetch', () => {
      ambient += 1;
      throw new Error('globalThis.fetch is forbidden');
    });
    const r = await vaultRig();
    const s = await sessionOn(r);
    expect(s).toBeInstanceOf(PrivacyPoolsSession);
    const w = wallet(r);
    const backup = await s.exportBackup(PASS);

    const enter = async (asset: 'native' | typeof TOKEN_ASSET): ReturnType<typeof s.deposit> => {
      const note = await s.deposit(await s.prepareDeposit({ chainId: 31337, asset, amount: 1_000_000n, depositor: S1 }), w.send, { signerRef: 'stealth:7', acknowledged: true });
      r.env.aspLeaves.push(decodeNoteData(note.adapterData).label);
      return note;
    };
    const exited = await enter('native');
    const quitted = await enter(TOKEN_ASSET);
    expect([exited.state, quitted.state]).toEqual(['confirmed', 'confirmed']);

    const quote = await s.quoteExit(exited.noteId, { destination: D1 });
    expect(await s.exit(exited.noteId, quote)).toMatchObject({ newState: 'exited', exitedAmount: quote.netAmount });
    expect((await s.ragequit(quitted.noteId, await s.prepareRagequit(quitted.noteId), w.send)).state).toBe('ragequit');
    expect(await s.reconcile()).toEqual({ updated: [], unresolved: [], errors: [] });

    const restored = await sessionOn(r, await restoreBackup(new MemoryVaultStorage(), backup, PASS), false);
    const out = await restored.recover(31337);
    expect(out).toMatchObject({ complete: true, unverified: 0, failures: [] });
    const states = async (x: typeof s): Promise<unknown> =>
      Object.fromEntries((await x.notes()).map((n) => [n.note.depositTx, [n.note.state, n.note.asset, n.note.depositedAmount]]));
    expect(await states(restored)).toEqual(await states(s));
    expect(ambient).toBe(0);
    expect(r.env.logCalls).toBe(0);
  });
});
