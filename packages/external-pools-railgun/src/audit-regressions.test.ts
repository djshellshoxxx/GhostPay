import { describe, expect, it } from 'vitest';
import { asHex, makeSeed } from '@ghostpay/external-pools';
import { toHex } from 'viem';
import { RailgunAdapter } from './adapter.js';
import { withEntropy, withEntropyAsync } from './derive.js';
import { D1, manifestFor, rig, S1, shieldReceipt, TOKEN } from './fakes.testutil.js';

const SEED = 0x52474131;

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s;
  };
}

describe('external-pools-railgun audit regressions', () => {
  it('AUD-P1-01: preserves non-zero HKDF entropy across async openWallet and wipes afterwards', async () => {
    const t = rig();
    let seenBuf: Uint8Array | undefined;
    let seenHexBeforeAwait = '';
    let seenHexAfterAwait = '';

    t.wallet.openWallet = async (entropy: Uint8Array) => {
      seenBuf = entropy;
      seenHexBeforeAwait = toHex(entropy);
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 2));
      seenHexAfterAwait = toHex(entropy);
      return { walletId: 'async-wallet', railgunAddress: '0zk-async' };
    };

    const adapter = new RailgunAdapter(t.adapterDeps);
    const q = await adapter.quoteEntry(t.req);
    await adapter.prepareEntry(t.req, q);

    expect(seenHexBeforeAwait).not.toMatch(/^0x0+$/);
    expect(seenHexAfterAwait).toBe(seenHexBeforeAwait);
    expect(seenBuf).toBeDefined();
    expect(toHex(seenBuf!)).toMatch(/^0x0+$/);
  });

  it('AUD-P1-01: sync withEntropy rejects promise-returning callbacks and still wipes entropy', async () => {
    const seed = makeSeed(7);
    let captured: Uint8Array | undefined;
    expect(() =>
      withEntropy(seed, (e) => {
        captured = e;
        return Promise.resolve('bad') as unknown as string;
      }),
    ).toThrow();
    expect(captured).toBeDefined();
    expect(toHex(captured!)).toMatch(/^0x0+$/);

    // Rejecting or throwing thenables also fail closed without unhandled rejection
    const badThenable = {
      then: () => {
        throw new Error('hostile then');
      },
    };
    expect(() => withEntropy(seed, () => badThenable as unknown as string)).toThrow();
    expect(() => withEntropy(seed, () => Promise.reject(new Error('late reject')) as unknown as string)).toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });

  it('AUD-P1-01: withEntropyAsync wipes entropy on rejection and fuzzes 50 seeded derivations', async () => {
    const seed = makeSeed(9);
    let leaked: Uint8Array | undefined;
    await expect(
      withEntropyAsync(seed, async (e) => {
        leaked = e;
        await Promise.resolve();
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(leaked).toBeDefined();
    expect(toHex(leaked!)).toMatch(/^0x0+$/);

    const rand = lcg(SEED + 1);
    for (let i = 0; i < 50; i++) {
      const s = makeSeed((rand() % 250) + 1);
      const info = `ghostpay/ext-pools/railgun/fuzz-${String(i)}`;
      const syncHex = withEntropy(s, (e) => toHex(e), info);
      let ref: Uint8Array | undefined;
      const asyncHex = await withEntropyAsync(
        s,
        async (e) => {
          ref = e;
          await Promise.resolve();
          return toHex(e);
        },
        info,
      );
      expect(asyncHex).toBe(syncHex);
      expect(asyncHex).not.toMatch(/^0x0+$/);
      expect(toHex(ref!)).toMatch(/^0x0+$/);
    }
  });

  it('AUD-P1-02: enforces non-empty assertArtifactHashes before signing/openWallet/populate on every entry and exit tx path', async () => {
    const digests = { 'railgun-prover.zkey': 'a'.repeat(64) };
    const t = rig({ manifest: manifestFor({ artifactSha256: digests }) });
    t.wallet.digests = { ...digests };
    const adapter = new RailgunAdapter(t.adapterDeps);

    const eq = await adapter.quoteEntry(t.req);
    t.wallet.digests = { 'railgun-prover.zkey': 'b'.repeat(64) };
    await expect(adapter.prepareEntry(t.req, eq)).rejects.toMatchObject({ code: 'ARTIFACT_HASH_MISMATCH' });
    expect(t.wallet.signatures).toHaveLength(0);
    expect(t.wallet.opened).toHaveLength(0);
    expect(t.wallet.shieldCalls).toHaveLength(0);

    t.wallet.digests = { ...digests };
    await adapter.prepareEntry(t.req, eq);
    const note = await adapter.recordEntry(
      t.req,
      eq,
      shieldReceipt({ from: S1, token: TOKEN, amount: t.req.amount, shieldFeeBps: t.fees.shield }),
    );
    const openedAfterEntry = t.wallet.opened.length;

    const exitQ = await adapter.quoteExit(note, { destination: D1, rootSeed: t.req.rootSeed });
    const openedBeforeExit = t.wallet.opened.length;
    expect(openedBeforeExit).toBeGreaterThan(openedAfterEntry);
    t.wallet.digests = {};
    await expect(adapter.executeExit(note, exitQ, t.transport)).rejects.toMatchObject({ code: 'ARTIFACT_HASH_MISMATCH' });
    expect(t.wallet.unshieldCalls).toHaveLength(0);
    expect(t.wallet.broadcasts).toHaveLength(0);

    const selfQ = await adapter.quoteExit(note, {
      destination: D1,
      rootSeed: t.req.rootSeed,
      selfBroadcast: true,
      ackN3: true,
    });
    const openedBeforeSelf = t.wallet.opened.length;
    await expect(adapter.prepareSelfUnshield(note, selfQ, D1)).rejects.toMatchObject({ code: 'ARTIFACT_HASH_MISMATCH' });
    expect(t.wallet.unshieldCalls).toHaveLength(0);
    await expect(adapter.prepareEmergencyExit(note, t.req.rootSeed)).rejects.toMatchObject({
      code: 'ARTIFACT_HASH_MISMATCH',
    });
    expect(t.wallet.opened).toHaveLength(openedBeforeSelf);
    expect(t.wallet.unshieldCalls).toHaveLength(0);

    // Both undefined and empty ({}) artifactSha256 must fail closed before signing/wallet calls
    for (const badArtifacts of [undefined, {} as Record<string, string>]) {
      const badRig = rig({ manifest: manifestFor({ artifactSha256: badArtifacts }) });
      const badAdapter = new RailgunAdapter(badRig.adapterDeps);
      const uq = await badAdapter.quoteEntry(badRig.req);
      await expect(badAdapter.prepareEntry(badRig.req, uq)).rejects.toMatchObject({
        code: 'ARTIFACT_HASH_MISMATCH',
      });
      expect(badRig.wallet.signatures).toHaveLength(0);
      expect(badRig.wallet.opened).toHaveLength(0);
      expect(badRig.wallet.shieldCalls).toHaveLength(0);
    }
  });

  it('AUD-P1-01/02 stress: 32 seeded concurrent async openWallet calls preserve distinct non-zero entropies', async () => {
    const rand = lcg(SEED);
    const seenBySeed = new Map<number, string>();
    const results = await Promise.all(
      Array.from({ length: 32 }, async (_, idx) => {
        const tag = (rand() % 250) + 1;
        const t = rig();
        t.wallet.digests = { 'railgun-prover.zkey': 'a'.repeat(64) };
        const req = { ...t.req, rootSeed: makeSeed(tag) };
        const captured: { hex: string; buf?: Uint8Array } = { hex: '' };
        t.wallet.openWallet = async (entropy: Uint8Array) => {
          await new Promise((r) => setTimeout(r, (idx % 4) + 1));
          captured.hex = toHex(entropy);
          captured.buf = entropy;
          return { walletId: `w-${String(idx)}`, railgunAddress: '0zk-stress' };
        };
        const adapter = new RailgunAdapter({ ...t.adapterDeps, manifest: manifestFor({ artifactSha256: t.wallet.digests }) });
        const q = await adapter.quoteEntry(req);
        await adapter.prepareEntry(req, q);
        return { tag, hex: captured.hex, after: toHex(captured.buf!), noteSeed: asHex(`0x${tag.toString(16).padStart(2, '0')}`) };
      }),
    );
    for (const r of results) {
      expect(r.hex).not.toMatch(/^0x0+$/);
      expect(r.after).toMatch(/^0x0+$/);
      const prev = seenBySeed.get(r.tag);
      if (prev !== undefined) expect(r.hex).toBe(prev);
      else seenBySeed.set(r.tag, r.hex);
    }
    expect(seenBySeed.size).toBeGreaterThan(8);
  });
});
