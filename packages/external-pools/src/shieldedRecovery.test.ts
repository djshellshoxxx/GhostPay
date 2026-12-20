import { describe, expect, it, onTestFinished } from 'vitest';
import {
  AdapterRegistry, D1, MemoryVaultStorage, MockPoolAdapter, MockPoolLedger, S1, TESTNET_MANIFEST,
  Vault, fakeChainReader, makeRequest, planRoute, recoverNotes,
} from './index.js';

const PASS = 'synthetic recovery exercise';
const KDF = { N: 1 << 14, r: 8, p: 1 };
const SCOPE = 'mock-pool:31337';

describe('GP-CS D6 · encrypted external-pool recovery (mock chain)', () => {
  it('restores an interrupted scan and preserves an unresolved exit across a fresh seed scan', async () => {
    const ledger = new MockPoolLedger();
    const adapter = new MockPoolAdapter(ledger);
    const req = makeRequest();
    onTestFinished(() => req.rootSeed.dispose());
    ledger.fund(S1, req.asset, 2n * req.amount);
    const enter = async () => {
      const quote = await adapter.quoteEntry(req);
      const [tx] = await adapter.prepareEntry(req, quote);
      const receipt = ledger.execute(tx!);
      ledger.mine(5);
      return adapter.recordEntry(req, quote, ledger.receiptFor(receipt));
    };

    const source = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
    onTestFinished(() => source.lock());
    const first = await enter();
    await source.registerSigner(S1, 'synthetic-key-index-21');
    await source.putNote(first);
    const unresolved = await source.setState(first.noteId, 'exiting');
    const missing = await enter(); // closed before the second note was saved
    const scan = { chainId: req.chainId, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n };
    ledger.indexerOnline = false;
    expect((await recoverNotes([adapter], req.rootSeed, scan, source)).errors).toHaveLength(1);
    const backup = await source.exportBundle();
    source.lock();
    req.rootSeed.dispose();

    expect(backup).not.toContain('synthetic-key-index-21');
    const vault = await Vault.importBundle(new MemoryVaultStorage(), backup, PASS);
    onTestFinished(() => vault.lock());
    const restored = makeRequest(); // same synthetic seed bytes in a fresh SecretBox
    onTestFinished(() => restored.rootSeed.dispose());
    expect(await vault.listNotes()).toEqual([unresolved]);
    expect(await vault.getSignerRef(S1)).toBe('synthetic-key-index-21');
    await expect(vault.purgeSigner(S1)).rejects.toMatchObject({ code: 'KEY_REQUIRED_FOR_NOTE' });
    const registry = new AdapterRegistry(TESTNET_MANIFEST);
    const freshAdapter = new MockPoolAdapter(ledger);
    registry.register(freshAdapter);
    await expect(planRoute(registry, restored, 'mock-pool', { vault, acknowledged: true }))
      .rejects.toMatchObject({ code: 'SCOPE_INCOMPLETE' });

    ledger.indexerOnline = true;
    const report = await recoverNotes([freshAdapter], restored.rootSeed, scan, vault);
    expect(report.errors).toEqual([]);
    expect(await vault.listNotes()).toEqual([
      unresolved,
      expect.objectContaining({ noteId: missing.noteId, state: 'confirmed', depositedAmount: missing.depositedAmount }),
    ]);
    // Completing the deposit scan does not authorize retrying the unresolved exit.
    expect(() => vault.assertDepositAllowed(SCOPE)).not.toThrow();
    const replayed = report.recovered.find(n => n.noteId === first.noteId);
    expect(replayed).toEqual(unresolved);
    await expect(freshAdapter.quoteExit(replayed!, { destination: D1 }))
      .rejects.toMatchObject({ code: 'NOTE_STATE' });
  });

  it('retains the backup for a clean retry after a storage write fails midway through import', async () => {
    class FullStorage extends MemoryVaultStorage {
      override async set(key: string, value: string) {
        if ((await this.keys()).length === 1) throw new Error('storage full');
        await super.set(key, value);
      }
    }
    const source = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
    await source.setScope(SCOPE, 'incomplete');
    const backup = await source.exportBundle();
    source.lock();

    await expect(Vault.importBundle(new FullStorage(), backup, PASS)).rejects.toThrow('storage full');
    // Discard the interrupted target. A failed write does not guarantee rollback.
    const retried = await Vault.importBundle(new MemoryVaultStorage(), backup, PASS);
    try {
      expect(() => retried.assertDepositAllowed(SCOPE)).toThrow(expect.objectContaining({ code: 'SCOPE_INCOMPLETE' }));
    } finally {
      retried.lock();
    }
  });
});
