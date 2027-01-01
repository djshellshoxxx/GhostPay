// Seeded property tests and fuzzing for the inventory codec: 1,200 + 1,500 + 800 + 1,000 + 600 + 400 = 5,500 generated
// cases. Every case must either round-trip exactly or fail with a SettlementError; nothing is parsed best-effort.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SETTLEMENT_STATES, SettlementError, type SettlementState } from '@ghostpay/settlement-provider';
import { RailgunRecoveryError } from './errors.js';
import { INVENTORY_FORMAT_TAG, buildInventory, decodeInventory, encodeInventory, isVerifiedInventory, type InventoryInput } from './inventory.js';
import { nodeSha256 } from './recovery.testutil.js';

const hex = (len: number) => fc.stringMatching(new RegExp(`^[0-9a-f]{${len}}$`));
const ON_CHAIN: readonly SettlementState[] = ['submitted', 'included', 'confirmed'];
const blockOrNull = fc.option(fc.integer({ min: 0, max: 50_000_000 }), { nil: null });

const intentArb = (chainIds: number[]) =>
  fc.record({
    intentDigest: hex(64).map((h) => `sha256:${h}`),
    chainId: fc.constantFrom(...chainIds),
    state: fc.constantFrom(...SETTLEMENT_STATES),
    txHash: fc.option(hex(64).map((h) => `0x${h}`), { nil: null }),
    nullifiers: fc.uniqueArray(fc.record({ treeNumber: fc.integer({ min: 0, max: 65_535 }), nullifier: hex(64).map((h) => `0x${h}`) }), {
      maxLength: 4, selector: (n) => `${String(n.treeNumber)}:${n.nullifier}`,
    }),
    includedBlock: blockOrNull,
    sent: fc.boolean(),
  }).map(({ sent, includedBlock, ...i }) => {
    const everSubmitted = ON_CHAIN.includes(i.state) || (i.state === 'failed' && sent);
    return { ...i, everSubmitted, includedBlock: everSubmitted ? includedBlock : null };
  });

const inventoryArb: fc.Arbitrary<InventoryInput> = fc
  .uniqueArray(fc.constantFrom(31337, 11155111, 84532), { minLength: 1, maxLength: 3 })
  .chain((chainIds) =>
    fc.record({
      walletFingerprint: hex(64).map((h) => `sha256:${h}`),
      derivationIndex: fc.integer({ min: 0, max: 2 ** 31 - 1 }),
      usesMnemonicPassword: fc.boolean(),
      sequence: fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      journalCoverage: fc.constantFrom('complete' as const, 'lost' as const),
      chains: fc.tuple(...chainIds.map((chainId) =>
        fc.record({ creationBlock: blockOrNull, scan: fc.option(fc.tuple(fc.integer({ min: 0, max: 50_000_000 }), fc.integer({ min: 1, max: 2_000_000_000 })), { nil: null }), lastActivityBlock: blockOrNull })
          .map(({ creationBlock, scan, lastActivityBlock }) => ({ chainId, creationBlock, lastFullScanBlock: scan?.[0] ?? null, lastFullScanAt: scan?.[1] ?? null, lastActivityBlock })))),
      intents: fc.uniqueArray(intentArb(chainIds), { maxLength: 6, selector: (i) => i.intentDigest }),
    }),
  );

const text = (b: Uint8Array): string => new TextDecoder().decode(b);
const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
/** decode must either return a verified inventory that re-encodes to the same bytes, or throw a SettlementError. */
async function decodeIsStrict(input: Uint8Array): Promise<string> {
  try {
    const inv = await decodeInventory(input);
    expect(isVerifiedInventory(inv)).toBe(true);
    expect(await encodeInventory(inv)).toEqual(input);
    return 'ok';
  } catch (e) {
    if (!(e instanceof SettlementError)) throw e;
    return e instanceof RailgunRecoveryError ? e.reason : e.code;
  }
}

describe('inventory codec properties (seeded)', () => {
  it('valid inventories round-trip byte-exactly and decode to equal records', async () => {
    await fc.assert(
      fc.asyncProperty(inventoryArb, async (input) => {
        const inv = buildInventory(input);
        const enc = await encodeInventory(inv);
        const dec = await decodeInventory(enc);
        expect(dec).toEqual(inv);
        expect(await encodeInventory(dec)).toEqual(enc);
      }),
      { seed: 0x1a7e57, numRuns: 1200 },
    );
  });

  it('any single-byte corruption is refused (never parsed best-effort)', async () => {
    await fc.assert(
      fc.asyncProperty(inventoryArb, fc.nat(), fc.integer({ min: 1, max: 255 }), async (input, pos, mask) => {
        const enc = await encodeInventory(buildInventory(input));
        const bad = new Uint8Array(enc);
        const i = pos % bad.length;
        bad[i] = (bad[i]! ^ mask) & 0xff;
        const r = await decodeIsStrict(bad);
        expect(r).not.toBe('ok');
        expect(['INVENTORY_MALFORMED', 'INVENTORY_INTEGRITY', 'INVENTORY_VERSION_UNSUPPORTED']).toContain(r);
      }),
      { seed: 0xc0ffee, numRuns: 1500 },
    );
  });

  it('truncation or extension at any point is refused', async () => {
    await fc.assert(
      fc.asyncProperty(inventoryArb, fc.nat(), fc.uint8Array({ minLength: 1, maxLength: 4 }), async (input, cut, extra) => {
        const enc = await encodeInventory(buildInventory(input));
        expect(await decodeIsStrict(enc.slice(0, cut % enc.length))).not.toBe('ok');
        const longer = new Uint8Array(enc.length + extra.length);
        longer.set(enc);
        longer.set(extra, enc.length);
        expect(await decodeIsStrict(longer)).not.toBe('ok');
      }),
      { seed: 0x7a11, numRuns: 800 },
    );
  });

  it('unknown future versions are always refused, whatever follows the header', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 999_999 }), fc.uint8Array({ maxLength: 64 }), async (v, tail) => {
        const head = bytes(`${INVENTORY_FORMAT_TAG}/v${String(v)}\n`);
        const all = new Uint8Array(head.length + tail.length);
        all.set(head);
        all.set(tail, head.length);
        expect(await decodeIsStrict(all)).toBe('INVENTORY_VERSION_UNSUPPORTED');
      }),
      { seed: 0xfeed, numRuns: 1000 },
    );
  });
});

describe('inventory parser fuzzing with valid digests (exercises the body validator)', () => {
  const wrap = (body: string): Uint8Array => {
    const head = `${INVENTORY_FORMAT_TAG}/v1`;
    return bytes(`${head}\n${nodeSha256(`${head}\n${body}`)}\n${body}`);
  };

  it('arbitrary JSON bodies with a correct digest either decode canonically or fail with a SettlementError', async () => {
    let accepted = 0;
    await fc.assert(
      fc.asyncProperty(fc.json({ maxDepth: 4 }), async (body) => {
        if ((await decodeIsStrict(wrap(body))) === 'ok') accepted++;
      }),
      { seed: 0xbad5eed, numRuns: 600 },
    );
    expect(accepted).toBe(0);
  });

  it('field-level mutations of a canonical body with a recomputed digest are refused or stay canonical', async () => {
    const mutations: ((o: Record<string, unknown>, r: number) => void)[] = [
      (o) => { delete o['sequence']; },
      (o, r) => { o['derivationIndex'] = [-1, 2 ** 31, 0.5, '0', null][r % 5]; },
      (o, r) => { (o['chains'] as Record<string, unknown>[])[0]!['chainId'] = [1, 5, 0, -31337, '31337'][r % 5]; },
      (o, r) => { (o['chains'] as Record<string, unknown>[])[0]!['creationBlock'] = [-1, 1.5, '7', true, 2 ** 53][r % 5]; },
      (o) => { o['extra'] = 1; },
      (o) => { (o['chains'] as unknown[]).push((o['chains'] as unknown[])[0]); },
      (o, r) => { o['journalCoverage'] = ['partial', '', null, 1, 'COMPLETE'][r % 5]; },
      (o) => { o['walletFingerprint'] = 'sha256:' + 'g'.repeat(64); },
      (o) => { Object.defineProperty(o, '__proto__', { value: { polluted: true }, enumerable: true, configurable: true, writable: true }); },
    ];
    await fc.assert(
      fc.asyncProperty(inventoryArb, fc.nat({ max: mutations.length - 1 }), fc.nat(), async (input, m, r) => {
        const body = text(await encodeInventory(buildInventory(input))).split('\n')[2]!;
        const o = JSON.parse(body) as Record<string, unknown>;
        mutations[m]!(o, r);
        const res = await decodeIsStrict(wrap(JSON.stringify(o)));
        expect(res).not.toBe('ok');
        expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
      }),
      { seed: 0x5eed5, numRuns: 400 },
    );
  });
});
