import { describe, expect, it } from 'vitest';
import { MockPoolAdapter, MockPoolLedger, decodeMockData } from './adapters/mock/index.js';
import { planRoute } from './planner.js';
import { AdapterRegistry } from './registry.js';
import { recoverNotes } from './recovery.js';
import { TESTNET_MANIFEST } from './manifest-data.js';
import { D1, S1, fakeChainReader, makeRequest, makeSeed, stubTransport } from './testkit.js';
import { MemoryVaultStorage, Vault } from './vault.js';
import type { NoteState, PoolNote } from './types.js';

// Explicit no-privacy mock ledger. Vault encryption and recovery/planning policy are real package code.
const SEEDS = [0x455001, 0x455002, 0x455003] as const;
const KDF = { N: 1 << 14, r: 8, p: 1 };
const PASS = 'synthetic recovery stress passphrase';

describe('external pool recovery composition stress', () => {
  it.each(SEEDS)('seed %i: twelve notes retain terminal state and accounting through outage, replay and encrypted reload', async (seed) => {
    const ledger = new MockPoolLedger();
    ledger.entryFeeBps = seed % 201;
    ledger.relayerFeeBps = seed % 101;
    const clock = { now: 1_700_000_000_000 };
    const adapter = new MockPoolAdapter(ledger, { clock: () => clock.now });
    const registry = new AdapterRegistry(TESTNET_MANIFEST);
    registry.register(adapter);
    const req = makeRequest({ rootSeed: makeSeed(seed & 255) });
    ledger.fund(S1, 'native', 100_000_000n);
    const store = new MemoryVaultStorage();
    let vault = await Vault.create(store, PASS, KDF);
    const model = new Map<string, { state: NoteState; amount: bigint }>();
    const notes: PoolNote[] = [];
    const { transport } = stubTransport(() => { throw new Error('unexpected network request'); }, clock);
    let expectedDestination = 0n;
    for (let i = 0; i < 12; i++) {
      const r = { ...req, amount: 100_000n + BigInt((seed + i * 7919) % 900_000) };
      const quote = await adapter.quoteEntry(r);
      const txs = await adapter.prepareEntry(r, quote);
      const receipt = ledger.execute(txs[0]!);
      ledger.mine(5);
      const note = await adapter.recordEntry(r, quote, ledger.receiptFor(receipt));
      expect(note.depositedAmount).toBe(r.amount - r.amount * BigInt(ledger.entryFeeBps) / 10_000n);
      notes.push(note);
      await vault.putNote(note);
      const mode = (seed + i) % 3;
      let state: NoteState = 'confirmed';
      if (mode === 0) {
        const exitQuote = await adapter.quoteExit(note, { destination: D1 });
        const result = await adapter.executeExit(note, exitQuote, transport);
        expectedDestination += result.exitedAmount;
        expect(result.exitedAmount + result.feeAmount).toBe(note.depositedAmount);
        state = 'exited';
      } else if (mode === 1) {
        // Recovery must remain possible when all optional operators and approval lists are unavailable.
        ledger.relayerOnline = false;
        ledger.indexerOnline = false;
        ledger.setApproved(decodeMockData(note.adapterData).commitment, false);
        const before = ledger.balanceOf(S1, 'native');
        const emergency = await adapter.prepareEmergencyExit(note);
        ledger.execute(emergency[0]!);
        expect(ledger.balanceOf(S1, 'native') - before).toBe(note.depositedAmount);
        expect(() => ledger.execute(emergency[0]!)).toThrow();
        ledger.relayerOnline = true;
        ledger.indexerOnline = true;
        state = 'ragequit';
      }
      await vault.setState(note.noteId, state);
      model.set(note.noteId, { state, amount: note.depositedAmount });
    }
    expect(new Set(notes.map((n) => decodeMockData(n.adapterData).index)).size).toBe(12);
    expect(ledger.balanceOf(D1, 'native')).toBe(expectedDestination);
    const scan = { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n };
    ledger.indexerOnline = false;
    expect((await recoverNotes([adapter], req.rootSeed, scan, vault)).errors).toHaveLength(1);
    await expect(planRoute(registry, req, 'mock-pool', { vault, acknowledged: true })).rejects.toMatchObject({ code: 'SCOPE_INCOMPLETE' });
    vault.lock();
    vault = await Vault.open(store, PASS);
    expect(() => vault.assertDepositAllowed('mock-pool:31337')).toThrow();
    ledger.indexerOnline = true;
    for (let replay = 0; replay < 3; replay++) {
      const report = await recoverNotes([adapter], req.rootSeed, scan, vault);
      expect(report.errors).toEqual([]);
      expect(new Set(report.recovered.map((n) => n.noteId)).size).toBe(12);
      for (const note of await vault.listNotes()) expect({ state: note.state, amount: note.depositedAmount }).toEqual(model.get(note.noteId));
    }
    expect(() => vault.assertDepositAllowed('mock-pool:31337')).not.toThrow();
    const exported = await vault.exportBundle();
    expect(exported).not.toContain(S1);
    expect(exported).not.toContain(decodeMockData(notes[0]!.adapterData).secret);
    const restored = await Vault.importBundle(new MemoryVaultStorage(), exported, PASS);
    expect((await restored.listNotes()).map((n) => [n.noteId, n.state, n.depositedAmount])).toEqual((await vault.listNotes()).map((n) => [n.noteId, n.state, n.depositedAmount]));
    vault.lock(); restored.lock();
  }, 30_000);
});
