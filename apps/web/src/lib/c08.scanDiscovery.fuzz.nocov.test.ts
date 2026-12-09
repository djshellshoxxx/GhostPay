import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  canonicalManifestJson,
  checkAnnouncementDeep,
  validateManifest,
  verifyObjectManifestSignature,
  type Address,
  type ChainConfig,
  type DeploymentManifest,
  type ScannedAnnouncement,
} from '@ghostpay/chain-adapters';
import { parseCompressedPoint, secretScalarFromBytes, type PublicAnnouncement } from '@ghostpay/core-crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { getAddress, keccak256 } from 'viem/utils';
import { createMatchCover, type CoverItem } from './matchCover';
import type { ScanMatch } from './scanClient';
import { CHECKPOINT_SLOT_PREFIX, checkpointSlot, isLegacyCheckpointSlot } from './scanCursorSlot';
import { placeScanMatch, sharedRouterAddresses } from './scanMatches';
import { anonymitySet, DEFAULT_SCAN_LANES, loadScanLanes, splitLanes } from './scanSpam';

const KEY_A = new Uint8Array(32).fill(7);
const KEY_B = new Uint8Array(32).fill(9);
const VALID_SPEND_PUB = parseCompressedPoint(secp256k1.getPublicKey(new Uint8Array(32).fill(5), true));
const VALID_VIEW_SEC = secretScalarFromBytes(new Uint8Array(32).fill(6));

const BASE_SEPOLIA: ChainConfig = {
  chainId: 84532,
  name: 'Base Sepolia',
  nativeSymbol: 'ETH',
  blockTimeMs: 2000,
  getLogsMaxRange: 500,
  finalityDepth: 10,
} as unknown as ChainConfig;

const hex64 = fc.string({ minLength: 64, maxLength: 64 }).map((s) =>
  Array.from(s, (c) => (c.charCodeAt(0) % 16).toString(16)).join(''),
);

const ROUTER_CODE = '0x600160005260206000f3aa' as const;
const RELAYER_CODE = '0x600260005260206000f3bb' as const;
const SAMPLE_MANIFEST: DeploymentManifest = validateManifest(
  {
    chainId: 11155111,
    announcer: '0x55649E01B5Df198D18D95b5cc5051630cfD45564',
    router: getAddress('0x0000000000000000000000000000000000000b22'),
    sweepRelayer: getAddress('0x0000000000000000000000000000000000000c33'),
    feeRecipient: getAddress('0x00000000000000000000000000000000000d0d44'),
    feeBps: 25,
    deployTx: { router: `0x${'1'.repeat(64)}`, sweepRelayer: `0x${'2'.repeat(64)}` },
    solcVersion: '0.8.28+commit.7893614a',
    commit: 'a'.repeat(40),
    bytecodeHashes: { router: keccak256(ROUTER_CODE), sweepRelayer: keccak256(RELAYER_CODE) },
    date: '2026-01-01T00:00:00Z',
  },
  11155111,
);

describe('C08 deterministic nocov fuzz campaign (110,000 cases, seeds 2026120910-2026120915)', () => {
  it('fuzzes scanCursorSlot domain separation and hostile inputs (20,000 cases, seed 2026120910)', () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 32, maxLength: 32 }),
        fc.integer({ min: -5, max: 1_000_000 }),
        fc.string({ minLength: 0, maxLength: 68 }),
        (vk, chainId, keyId) => {
          const valid = Number.isSafeInteger(chainId) && chainId > 0 && keyId.length > 0 && !keyId.includes('|');
          if (!valid) {
            expect(() => checkpointSlot(vk, chainId, keyId)).toThrow();
            expect(isLegacyCheckpointSlot(keyId)).toBe(
              keyId.startsWith('ghostpay.scan.checkpoint.v1.') ||
                keyId.startsWith('ghostpay.scan.checkpoint.v2.') ||
                keyId.startsWith('ghostpay.scan.checkpoint.v3.'),
            );
            return;
          }
          const slot = checkpointSlot(vk, chainId, keyId);
          expect(slot).toMatch(/^ghostpay\.scan\.checkpoint\.v4\.[0-9a-f]{64}$/);
          expect(slot.startsWith(CHECKPOINT_SLOT_PREFIX)).toBe(true);
          if (keyId.length >= 16) expect(slot).not.toContain(keyId);
          expect(slot).not.toContain(`.${String(chainId)}.`);
          expect(checkpointSlot(vk, chainId + 1, keyId)).not.toBe(slot);
        },
      ),
      { seed: 2026120910, numRuns: 20_000 },
    );
  });

  it('fuzzes scanMatches case-insensitive dedupe & F1 sharedRouterAddresses (20,000 cases, seed 2026120911)', () => {
    const arbMatch = fc.record({
      idSeed: fc.integer({ min: 0, max: 7 }),
      upper: fc.boolean(),
      viaRouter: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(arbMatch, { minLength: 0, maxLength: 16 }), (items) => {
        const list: ScanMatch[] = [];
        const routerIdsByAddr = new Map<string, Set<string>>();
        for (const item of items) {
          const rawId = `0xab${item.idSeed.toString(16)}`;
          const id = item.upper ? rawId.toUpperCase() : rawId;
          const addrSeed = item.idSeed % 3;
          const ephSeed = item.idSeed % 2;
          const stealthAddress = `0x${'0'.repeat(39)}${addrSeed.toString(16)}` as Address;
          const ephemeralPublicKey = `0x02${ephSeed.toString(16).repeat(64)}`;
          const m: ScanMatch = {
            chainId: 84532,
            announcement: { id, ephemeralPublicKey, blockNumber: 1n, logIndex: 0 } as unknown as ScannedAnnouncement,
            stealthAddress,
            metadata: undefined,
            viaRouter: item.viaRouter,
            tagMatches: true,
            receipt: item.viaRouter ? 'verified' : 'claimed',
          };
          const decision = placeScanMatch(list, m);
          if (decision === 'append') list.push(m);
          else if (typeof decision === 'number') list[decision] = m;
        }
        for (const m of list) {
          if (!m.viaRouter) continue;
          const a = m.stealthAddress.toLowerCase();
          let set = routerIdsByAddr.get(a);
          if (set === undefined) {
            set = new Set();
            routerIdsByAddr.set(a, set);
          }
          set.add(m.announcement.id.toLowerCase());
        }
        const shared = sharedRouterAddresses(list);
        for (const [addr, ids] of routerIdsByAddr) {
          expect(shared.has(addr)).toBe(ids.size > 1);
        }
        const uniqueLowerIds = new Set(list.map((m) => m.announcement.id.toLowerCase()));
        expect(uniqueLowerIds.size).toBe(list.length);
      }),
      { seed: 2026120911, numRuns: 20_000 },
    );
  });

  it('fuzzes scanSpam loadScanLanes duplicate-key/tamper detection & splitLanes conservation (20,000 cases, seed 2026120912)', () => {
    const arbItem = fc.record({
      isRouter: fc.boolean(),
      block: fc.bigInt({ min: 0n, max: 100n }),
      callerIdx: fc.integer({ min: 0, max: 4 }),
      ephIdx: fc.integer({ min: 0, max: 4 }),
      badMeta: fc.boolean(),
    });
    fc.assert(
      fc.property(
        fc.string({ maxLength: 160 }),
        fc.boolean(),
        fc.array(arbItem, { maxLength: 20 }),
        fc.integer({ min: -5, max: 50 }),
        (rawJson, injectDup, annsInput, floodPerBlock) => {
          const router = '0x0000000000000000000000000000000000000b22';
          const text = injectDup
            ? '{"floodPerBlock":32,"spamScoring":true,"privacySetTransfers":false,"matchCover":true,"matchCover":false}'
            : rawJson;
          const st = { getItem: () => text, setItem: () => undefined };
          const loaded = loadScanLanes(st);
          if (injectDup) {
            expect(loaded).toEqual({ ...DEFAULT_SCAN_LANES, unreadable: true });
          } else {
            expect(typeof loaded.matchCover).toBe('boolean');
            expect(Number.isInteger(loaded.floodPerBlock)).toBe(true);
          }

          const anns = annsInput.map((x, idx) => ({
            id: `0x1:${idx}`,
            schemeId: 1n,
            stealthAddress: '0x1111111111111111111111111111111111111111',
            caller: x.isRouter ? router : `0x${'1'.repeat(39)}${x.callerIdx}`,
            ephemeralPublicKey: `0x02${String(x.ephIdx).repeat(64)}`,
            metadata: x.badMeta ? '0x' : '0x00'.padEnd(28, '1'),
            blockNumber: x.block,
            blockHash: `0x${'aa'.repeat(32)}`,
            logIndex: idx,
          })) as unknown as ScannedAnnouncement[];

          const split = splitLanes(anns, router, { floodPerBlock });
          expect(split.trusted.length + split.open.length).toBe(anns.length);
          expect(split.suspected).toBeGreaterThanOrEqual(0);
          expect(split.suspected).toBeLessThanOrEqual(split.open.length);

          const anon = anonymitySet({
            chain: { ...BASE_SEPOLIA, blockTimeMs: floodPerBlock },
            routerBlocks: split.trusted.map((a) => a.blockNumber),
            head: 100n,
            scannedFrom: 0n,
          });
          expect(['low', 'medium', 'high']).toContain(anon.level);
        },
      ),
      { seed: 2026120912, numRuns: 20_000 },
    );
  });

  it('fuzzes matchCover ordering, uniqueness, mixed-case deduplication & reorg invariance (20,000 cases, seed 2026120913)', () => {
    const arbCover = fc.record({
      block: fc.integer({ min: 0, max: 500 }),
      logIndex: fc.integer({ min: 0, max: 50 }),
      tag: fc.string({ minLength: 1, maxLength: 12 }),
      upper: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(arbCover, { maxLength: 16 }), fc.array(arbCover, { maxLength: 16 }), (realSpec, candSpec) => {
        const toItem = (s: { block: number; logIndex: number; tag: string; upper: boolean }, idx: number): CoverItem => {
          const base = `0x${(s.block * 64 + idx).toString(16)}`;
          return {
            announcement: {
              id: s.upper ? base.toUpperCase() : base,
              blockNumber: BigInt(s.block),
              logIndex: s.logIndex,
              transactionHash: `0x${s.tag}`,
              ephemeralPublicKey: `eph-${s.tag}`,
              stealthAddress: '0x00000000000000000000000000000000000000aa',
              metadata: `meta-${s.tag}`,
            },
          };
        };
        const real = realSpec.map(toItem);
        const candidates = candSpec.map(toItem);
        const cover = createMatchCover(true, KEY_A)!;
        const plan = cover.plan(real, candidates);
        const other = createMatchCover(true, KEY_B)!;

        // Output is sorted in monotonic chain order and every ID appears at most once (case-insensitive)
        const seen = new Set<string>();
        for (let i = 0; i < plan.length; i++) {
          const cur = plan[i]!.item.announcement;
          const lowerId = cur.id.toLowerCase();
          expect(seen.has(lowerId)).toBe(false);
          seen.add(lowerId);
          if (i > 0) {
            const prev = plan[i - 1]!.item.announcement;
            expect(prev.blockNumber <= cur.blockNumber).toBe(true);
            if (prev.blockNumber === cur.blockNumber) expect(prev.logIndex <= cur.logIndex).toBe(true);
          }
          // Reorg invariance check on selected cover items
          const reorged: CoverItem = {
            announcement: { ...cur, id: `${cur.id}-reorg`, blockNumber: cur.blockNumber + 5n, logIndex: cur.logIndex + 3 },
          };
          expect(cover.selects(reorged)).toBe(cover.selects(plan[i]!.item));
        }
        other.dispose();
        cover.dispose();
        expect(() => cover.plan([], [])).toThrow();
      }),
      { seed: 2026120913, numRuns: 20_000 },
    );
  });

  it('fuzzes checkAnnouncementDeep across 15,000 malformed announcements with zero throws (seed 2026120914)', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.string({ maxLength: 60 }),
          fc.integer(),
          fc.record({
            schemeId: fc.anything(),
            ephemeralPublicKey: fc.oneof(fc.string({ maxLength: 80 }), fc.constant(null)),
            stealthAddress: fc.oneof(fc.string({ maxLength: 60 }), fc.constant(null)),
            metadata: fc.oneof(fc.string({ maxLength: 100 }), fc.constant(null)),
          }),
        ),
        (raw) => {
          expect(checkAnnouncementDeep(raw as PublicAnnouncement, VALID_VIEW_SEC, VALID_SPEND_PUB)).toEqual({ matches: false });
        },
      ),
      { seed: 2026120914, numRuns: 15_000 },
    );
  });

  it('fuzzes verifyManifestSignature & canonicalManifestJson against malformed inputs and 66-hex invalid points (15,000 cases, seed 2026120915)', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          hex64.map((h) => `02${h}`),
          hex64.map((h) => `04${h}`),
          fc.string({ maxLength: 70 }),
        ),
        (candidateKey) => {
          let isValidCompressedPoint = false;
          if (/^(?:02|03)[0-9a-fA-F]{64}$/.test(candidateKey)) {
            try {
              const bytes = Uint8Array.from(candidateKey.match(/../g) ?? [], (x) => parseInt(x, 16));
              secp256k1.Point.fromBytes(bytes);
              isValidCompressedPoint = true;
            } catch {
              isValidCompressedPoint = false;
            }
          }
          if (!isValidCompressedPoint) {
            expect(() => verifyObjectManifestSignature(SAMPLE_MANIFEST, [candidateKey])).toThrow(/INVALID_INPUT/);
          } else {
            expect(verifyObjectManifestSignature(SAMPLE_MANIFEST, [candidateKey])).toEqual({ status: 'unsigned' });
          }
          expect(canonicalManifestJson(SAMPLE_MANIFEST).length).toBeGreaterThan(100);
        },
      ),
      { seed: 2026120915, numRuns: 15_000 },
    );
  });
});
