import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { SecretBox } from '@ghostpay/secret-box';
import fc from 'fast-check';
import { getAddress, keccak256, type Address, type Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertAccounting, feeFloor } from './accounting.js';
import { MockPoolAdapter, MockPoolLedger, decodeMockData, deriveMockCreds } from './adapters/mock/index.js';
import { assertArtifactHashes, verifyCodeHashes } from './codehash.js';
import { ExternalPoolError, type ExternalPoolErrorCode } from './errors.js';
import { ALLOWED_CHAIN_IDS, assertChainAllowed, isChainAllowed } from './guard.js';
import { asHex } from './hex.js';
import { lintExit } from './linter.js';
import { assertSameAddress, findEntry, parseManifest } from './manifest.js';
import { TESTNET_MANIFEST } from './manifest-data.js';
import { planRoute } from './planner.js';
import { recoverNotes } from './recovery.js';
import { AdapterRegistry } from './registry.js';
import { D1, D2, S1, fakeChainReader, makeRequest, makeSeed, makeSigner } from './testkit.js';
import { adviseExit } from './timing.js';
import type { ExitRouteId, ExternalPoolAdapter, NoteState, PoolNote } from './types.js';
import { MemoryVaultStorage, Vault, computeNoteId, roundToHour } from './vault.js';
import { createViemChainReader, type ViemLike } from './viem-reader.js';

const SEED_BASE = 20_261_209;
const MAX_UINT256 = (1n << 256n) - 1n;
const KDF = { N: 1 << 14, r: 8, p: 1 };
const PASS = 'fuzz-vault-passphrase-1234';
const CANARY = 'FUZZ-SECRET-CANARY-0xCAFEBABE';
const PROTO_BASELINE = Object.getOwnPropertyNames(Object.prototype).sort();

const HEX_CHAR = fc.constantFrom(...'0123456789abcdefABCDEF'.split(''));
const VALID_CHAIN = fc.constantFrom(...ALLOWED_CHAIN_IDS);
const VALID_ROUTE = fc.constantFrom<ExitRouteId>('privacy-pools', 'railgun', 'tornado-fixed', 'aztec', 'mock-pool');
const VALID_STATE = fc.constantFrom<NoteState>('pending', 'confirmed', 'exiting', 'exited', 'ragequit', 'lost-sync');

const validAddressArb: fc.Arbitrary<Address> = fc
  .string({ unit: HEX_CHAR, minLength: 40, maxLength: 40 })
  .map((h) => getAddress(`0x${h.toLowerCase()}`));

const validHex32Arb: fc.Arbitrary<Hex> = fc
  .string({ unit: fc.constantFrom(...'0123456789abcdef'.split('')), minLength: 64, maxLength: 64 })
  .map((h) => asHex(`0x${h}`));

function assertPrototypeClean(): void {
  expect(Object.getOwnPropertyNames(Object.prototype).sort()).toEqual(PROTO_BASELINE);
  expect((Object.prototype as Record<string, unknown>)['polluted']).toBeUndefined();
}

function captureExternalError(fn: () => unknown): { ok: true; value: unknown } | { ok: false; code: ExternalPoolErrorCode } {
  try {
    return { ok: true, value: fn() };
  } catch (e) {
    expect(e).toBeInstanceOf(ExternalPoolError);
    const typed = e as ExternalPoolError;
    expect(typed.message).not.toContain(CANARY);
    expect(typed.message).not.toContain(PASS);
    return { ok: false, code: typed.code };
  }
}

async function captureAsyncExternalError(
  fn: () => Promise<unknown>,
): Promise<{ ok: true; value: unknown } | { ok: false; code: ExternalPoolErrorCode }> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    expect(e).toBeInstanceOf(ExternalPoolError);
    const typed = e as ExternalPoolError;
    expect(typed.message).not.toContain(CANARY);
    expect(typed.message).not.toContain(PASS);
    return { ok: false, code: typed.code };
  }
}

describe('@ghostpay/external-pools 10,000-case deterministic fuzz suite (seed base 20261209)', () => {
  let sharedVaultStorage: MemoryVaultStorage;
  let sharedVault: Vault;
  let executedCases = 0;

  beforeAll(async () => {
    sharedVaultStorage = new MemoryVaultStorage();
    sharedVault = await Vault.create(sharedVaultStorage, PASS, KDF);
  });

  afterAll(() => {
    sharedVault.lock();
    assertPrototypeClean();
    expect(executedCases).toBe(10_000);
  });

  it('fuzzes hex.asHex (750 runs)', () => {
    const validHex = fc.string({ unit: HEX_CHAR, minLength: 0, maxLength: 96 }).map((h) => `0x${h}`);
    const hostileHex = fc.oneof(
      fc.constantFrom<unknown>('', '0X12', '1234', '0xzz', '0x 1', ' 0x12', '0x12\n', null, undefined, 42, {}, []),
      fc.string({ maxLength: 40 }).map((s) => ( /^0x[0-9a-fA-F]*$/.test(s) ? `bad-${s}` : s )),
    );
    fc.assert(
      fc.property(fc.boolean(), validHex, hostileHex, (useValid, good, bad) => {
        executedCases++;
        if (useValid) {
          expect(asHex(good)).toBe(good);
        } else {
          const res = captureExternalError(() => asHex(bad as string));
          expect(res).toEqual({ ok: false, code: 'INVALID_INPUT' });
        }
      }),
      { seed: SEED_BASE + 1, numRuns: 750 },
    );
  });

  it('fuzzes guard.assertChainAllowed and isChainAllowed (750 runs)', () => {
    const hostileChain = fc.oneof(
      VALID_CHAIN,
      fc.integer({ min: -1_000_000, max: 20_000_000 }),
      fc.double({ noDefaultInfinity: false, noNaN: false }),
      fc.constantFrom<unknown>(1, 8453, 100, 0, -0, NaN, Infinity, -Infinity, '31337', null, undefined, Object.create(null), {
        toString(): string {
          throw new Error('hostile toString');
        },
      }),
    );
    fc.assert(
      fc.property(hostileChain, (cand) => {
        executedCases++;
        const allowed = typeof cand === 'number' && Number.isInteger(cand) && ALLOWED_CHAIN_IDS.includes(cand);
        expect(isChainAllowed(cand as number)).toBe(allowed);
        const res = captureExternalError(() => assertChainAllowed(cand as number));
        expect(res.ok).toBe(allowed);
        if (!res.ok) expect(res.code).toBe('CHAIN_NOT_ALLOWED');
      }),
      { seed: SEED_BASE + 2, numRuns: 750 },
    );
  });

  it('fuzzes accounting.feeFloor conservation across uint256 (750 runs)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: MAX_UINT256 }), fc.integer({ min: 0, max: 10_000 }), (amount, bps) => {
        executedCases++;
        const fee = feeFloor(amount, bps);
        expect(fee).toBeGreaterThanOrEqual(0n);
        expect(fee).toBeLessThanOrEqual(amount);
        expect(() => assertAccounting(amount, amount - fee, fee)).not.toThrow();
      }),
      { seed: SEED_BASE + 3, numRuns: 750 },
    );
  });

  it('fuzzes accounting hostile overflows, negatives, -0, and non-bigint tolerances (750 runs)', () => {
    const hostileBig = fc.oneof(
      fc.bigInt({ min: -1_000_000n, max: -1n }),
      fc.bigInt({ min: MAX_UINT256 + 1n, max: MAX_UINT256 + 10_000n }),
      fc.constantFrom<unknown>(null, undefined, Infinity, -Infinity, NaN, '999999', 100, {}),
    );
    const hostileBps = fc.oneof(
      fc.integer({ min: -10_000, max: -1 }),
      fc.integer({ min: 10_001, max: 100_000 }),
      fc.constantFrom<unknown>(-0, 1.5, NaN, Infinity, -Infinity, '50', null),
    );
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: 10n ** 18n }), hostileBig, hostileBps, fc.nat(3), (base, badVal, badBps, mode) => {
        executedCases++;
        if (mode === 0) {
          const r = captureExternalError(() => assertAccounting(base, 0n, 0n, badVal as bigint));
          expect(r).toEqual({ ok: false, code: 'ACCOUNTING_MISMATCH' });
        } else if (mode === 1) {
          const r = captureExternalError(() => assertAccounting(badVal as bigint, base, 0n));
          expect(r).toEqual({ ok: false, code: 'ACCOUNTING_MISMATCH' });
        } else if (mode === 2) {
          const r = captureExternalError(() => feeFloor(badVal as bigint, 50));
          expect(r).toEqual({ ok: false, code: 'INVALID_INPUT' });
        } else {
          const r = captureExternalError(() => feeFloor(base, badBps as number));
          expect(r).toEqual({ ok: false, code: 'INVALID_INPUT' });
        }
      }),
      { seed: SEED_BASE + 4, numRuns: 750 },
    );
  });

  it('fuzzes manifest.parseManifest valid round-trips and hostile shapes (1,000 runs)', () => {
    const badDate = fc.constantFrom('2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-10-00', 'bad', 123, null);
    const protoKey = fc.constantFrom('__proto__', 'constructor', 'prototype');
    fc.assert(
      fc.property(
        fc.boolean(),
        VALID_ROUTE,
        VALID_CHAIN,
        validAddressArb,
        validHex32Arb,
        fc.boolean(),
        fc.nat(6),
        badDate,
        protoKey,
        (validCase, route, chainId, addr, codeHash, lowercaseAddr, hostileMode, badDt, pk) => {
          executedCases++;
          if (validCase) {
            const addrInput = lowercaseAddr ? addr.toLowerCase() : addr;
            const m = parseManifest({
              schema: 1,
              retrieved: '2026-10-21',
              entries: [
                {
                  route,
                  chainId,
                  status: 'verified',
                  contracts: { pool: addrInput },
                  codeHashes: { pool: codeHash },
                  sources: ['https://example.org/source'],
                  deploymentBlock: 42,
                },
              ],
            });
            expect(Object.isFrozen(m)).toBe(true);
            const found = findEntry(m, route, chainId);
            expect(found?.contracts['pool']).toBe(addr);
            assertSameAddress('pool', found!.contracts['pool']!, addr.toLowerCase());
            return;
          }
          let doc: unknown;
          if (hostileMode === 0) {
            doc = { schema: 1, retrieved: badDt, entries: [] };
          } else if (hostileMode === 1) {
            doc = { schema: 1, retrieved: '2026-10-21', entries: [], extra: 1 };
          } else if (hostileMode === 2) {
            doc = JSON.parse(`{"schema":1,"retrieved":"2026-10-21","entries":[],"${pk}":{"polluted":true}}`);
          } else if (hostileMode === 3) {
            doc = { schema: 1, retrieved: '2026-10-21', entries: new Array(1) };
          } else if (hostileMode === 4) {
            const contracts = Object.defineProperty({}, pk, { value: addr, enumerable: true });
            doc = {
              schema: 1,
              retrieved: '2026-10-21',
              entries: [{ route, chainId, status: 'verified', contracts, codeHashes: {}, sources: ['local'] }],
            };
          } else if (hostileMode === 5) {
            doc = {
              schema: 1,
              retrieved: '2026-10-21',
              entries: [{ route, chainId: 1, status: 'unverified', contracts: {}, codeHashes: {}, sources: ['local'] }],
            };
          } else {
            const getterTrap: Record<string, unknown> = { schema: 1, retrieved: '2026-10-21', entries: [] };
            Object.defineProperty(getterTrap, 'entries', {
              enumerable: true,
              get() {
                throw new Error('trap');
              },
            });
            doc = getterTrap;
          }
          const res = captureExternalError(() => parseManifest(doc));
          expect(res.ok).toBe(false);
          if (!res.ok) expect(res.code === 'MANIFEST_INVALID' || res.code === 'CHAIN_NOT_ALLOWED').toBe(true);
          assertPrototypeClean();
        },
      ),
      { seed: SEED_BASE + 5, numRuns: 1000 },
    );
  });

  it('fuzzes manifest.assertSameAddress and codehash.assertArtifactHashes (500 runs)', () => {
    const protoField = fc.constantFrom('toString', 'constructor', 'valueOf', '__proto__', 'a.zkey');
    fc.assert(
      fc.property(validAddressArb, validAddressArb, fc.string({ maxLength: 32 }), protoField, fc.boolean(), (a1, a2, garbage, key, emptyArtifacts) => {
        executedCases++;
        const same = a1.toLowerCase() === a2.toLowerCase();
        const r1 = captureExternalError(() => assertSameAddress('x', a1, a2));
        expect(r1.ok).toBe(same);
        const r2 = captureExternalError(() => assertSameAddress('x', a1, garbage));
        expect(r2).toEqual({ ok: false, code: 'MANIFEST_MISMATCH' });

        const entry = parseManifest({
          schema: 1,
          retrieved: '2026-10-21',
          entries: [{ route: 'privacy-pools', chainId: 11155111, status: 'unverified', contracts: {}, codeHashes: {}, sources: ['local'] }],
        }).entries[0]!;
        const forgedEntry = {
          ...entry,
          artifactSha256: emptyArtifacts ? {} : { [key]: 'a'.repeat(64) },
        };
        const r3 = captureExternalError(() => assertArtifactHashes(forgedEntry, {}));
        expect(r3).toEqual({ ok: false, code: 'ARTIFACT_HASH_MISMATCH' });
      }),
      { seed: SEED_BASE + 6, numRuns: 500 },
    );
  });

  it('fuzzes codehash.verifyCodeHashes fail-closed against unverified/empty/rogue RPC (500 runs)', async () => {
    await fc.assert(
      fc.asyncProperty(
        VALID_ROUTE,
        VALID_CHAIN,
        validAddressArb,
        fc.constantFrom<Hex>('0x', '0x00', '0xzz' as Hex, '0x123' as Hex, '0x6001600055'),
        fc.constantFrom<'verified' | 'unverified'>('verified', 'unverified'),
        fc.boolean(),
        async (route, chainId, addr, rpcCode, status, emptyContracts) => {
          executedCases++;
          const goodHash = keccak256('0x6001600055');
          const entry = {
            route,
            chainId,
            status,
            contracts: emptyContracts ? {} : { c: addr },
            codeHashes: emptyContracts ? {} : { c: goodHash },
            sources: ['local'],
          };
          const chain = fakeChainReader({ codes: { [addr.toLowerCase()]: rpcCode } });
          const res = await captureAsyncExternalError(() => verifyCodeHashes(chain, entry));
          const shouldPass = status === 'verified' && !emptyContracts && rpcCode === '0x6001600055';
          expect(res.ok).toBe(shouldPass);
          if (!res.ok) expect(res.code === 'MANIFEST_MISMATCH' || res.code === 'CODE_HASH_MISMATCH').toBe(true);
        },
      ),
      { seed: SEED_BASE + 7, numRuns: 500 },
    );
  });

  it('fuzzes timing.adviseExit finite & hostile inputs (750 runs)', () => {
    const numInput = fc.oneof(
      fc.double({ min: -1e6, max: 1e6, noNaN: true }),
      fc.constantFrom<unknown>(-0, 0, NaN, Infinity, -Infinity, '5', null, undefined),
    );
    const cfgInput = fc.oneof(
      fc.record({ minDeposits: fc.integer({ min: 0, max: 100 }), minElapsedSec: fc.integer({ min: 0, max: 100_000 }) }),
      fc.constantFrom({}, { minDeposits: -1 }, { minElapsedSec: -1 }, { minDeposits: NaN }, { minDeposits: 1.5 }, { minElapsedSec: Infinity }),
    );
    fc.assert(
      fc.property(numInput, numInput, cfgInput, (dep, el, cfg) => {
        executedCases++;
        const cfgObj = cfg as { minDeposits?: number; minElapsedSec?: number };
        const valid =
          typeof dep === 'number' &&
          Number.isFinite(dep) &&
          typeof el === 'number' &&
          Number.isFinite(el) &&
          (cfgObj.minDeposits === undefined || (Number.isInteger(cfgObj.minDeposits) && cfgObj.minDeposits >= 0)) &&
          (cfgObj.minElapsedSec === undefined || (Number.isFinite(cfgObj.minElapsedSec) && cfgObj.minElapsedSec >= 0));
        const res = captureExternalError(() => adviseExit(dep as number, el as number, cfgObj));
        expect(res.ok).toBe(valid);
        if (res.ok) {
          const adv = res.value as ReturnType<typeof adviseExit>;
          expect(Number.isFinite(adv.missingDeposits)).toBe(true);
          expect(Number.isFinite(adv.remainingSec)).toBe(true);
          expect(Object.is(adv.missingDeposits, -0)).toBe(false);
          expect(Object.is(adv.remainingSec, -0)).toBe(false);
          expect(adv.text.toLowerCase()).not.toContain('anonymous');
          expect(adv.text.toLowerCase()).not.toContain('anonymity');
        } else {
          expect(res.code).toBe('INVALID_INPUT');
        }
      }),
      { seed: SEED_BASE + 8, numRuns: 750 },
    );
  });

  it('fuzzes linter.lintExit integer-arithmetic bounds and hostile inputs (750 runs)', () => {
    const badTs = fc.constantFrom<unknown>(NaN, Infinity, -Infinity, '0', null);
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.bigInt({ min: 0n, max: 10n ** 18n }),
        fc.bigInt({ min: 0n, max: 10n ** 18n }),
        fc.integer({ min: 0, max: 100_000 }),
        fc.integer({ min: 0, max: 100_000 }),
        validAddressArb,
        badTs,
        fc.nat(3),
        (validCase, depAmt, exitAmt, depAt, now, dest, badT, mode) => {
          executedCases++;
          if (validCase) {
            const warnings = lintExit({
              depositedAmount: depAmt,
              exitAmount: exitAmt,
              depositedAt: depAt,
              now,
              destination: dest,
              linkedAddresses: [D1],
              ghostpayAddresses: [D2],
              usedDestinations: [S1],
            });
            const diff = exitAmt > depAmt ? exitAmt - depAmt : depAmt - exitAmt;
            const wantAmountWarn = depAmt > 0n && diff * 100n <= depAmt;
            expect(warnings.some((w) => w.code === 'AMOUNT_LINKAGE')).toBe(wantAmountWarn);
            expect(warnings.some((w) => w.code === 'TOO_SOON')).toBe(now - depAt < 3600);
            return;
          }
          const base = { depositedAmount: depAmt, exitAmount: exitAmt, depositedAt: depAt, now, destination: dest };
          const hostile =
            mode === 0
              ? { ...base, now: badT as number }
              : mode === 1
                ? { ...base, depositedAmount: -1n }
                : mode === 2
                  ? { ...base, destination: '0x1234' as Address }
                  : { ...base, linkedAddresses: [null as never] };
          const res = captureExternalError(() => lintExit(hostile));
          expect(res).toEqual({ ok: false, code: 'INVALID_INPUT' });
        },
      ),
      { seed: SEED_BASE + 9, numRuns: 750 },
    );
  });

  it('fuzzes vault note round-trip, hour rounding, and terminal state monotonicity (500 runs)', async () => {
    let seq = 0;
    await fc.assert(
      fc.asyncProperty(
        VALID_ROUTE,
        VALID_CHAIN,
        fc.bigInt({ min: 0n, max: MAX_UINT256 }),
        validAddressArb,
        fc.bigInt({ min: 0n, max: 100_000n }),
        VALID_STATE,
        fc.uint8Array({ minLength: 0, maxLength: 64 }),
        fc.integer({ min: 0, max: 2_000_000_000 }),
        async (routeId, chainId, depositedAmount, depositor, depositBlock, state, adapterData, createdAt) => {
          executedCases++;
          seq++;
          const txHex = asHex(`0x${seq.toString(16).padStart(64, '0')}`);
          const noteId = computeNoteId(routeId, chainId, txHex, seq % 7);
          const n: PoolNote = {
            noteId,
            routeId,
            chainId,
            asset: seq % 2 === 0 ? 'native' : D1,
            depositedAmount,
            depositor,
            depositTx: txHex,
            depositBlock,
            state,
            adapterData,
            createdAt,
          };
          await sharedVault.putNote(n);
          const got = await sharedVault.getNote(noteId);
          expect(got).toBeDefined();
          expect(got?.depositedAmount).toBe(depositedAmount);
          expect(got?.createdAt).toBe(roundToHour(createdAt));
          expect((got?.createdAt ?? 1) % 3600).toBe(0);
          expect(got?.adapterData).toEqual(adapterData);
          if (state === 'exited' || state === 'ragequit') {
            const alt: NoteState = state === 'exited' ? 'ragequit' : 'exited';
            expect(await captureAsyncExternalError(() => sharedVault.setState(noteId, alt))).toEqual({ ok: false, code: 'NOTE_STATE' });
            expect(await captureAsyncExternalError(() => sharedVault.putNote({ ...n, state: 'lost-sync' }))).toEqual({
              ok: false,
              code: 'NOTE_STATE',
            });
          }
        },
      ),
      { seed: SEED_BASE + 10, numRuns: 500 },
    );
  });

  it('fuzzes vault strict JSON, ciphertext tampering, AAD swap, and malformed stored shapes (750 runs)', async () => {
    const token = fc.constantFrom('{', '}', '[', ']', ':', ',', '"', '\\', 'null', 'true', '-0', '1.5', '1e2', '__proto__', 'constructor', '$b', '$u', CANARY);
    const jsonNoise = fc.oneof(
      fc.string({ unit: 'binary', maxLength: 180 }),
      fc.array(token, { maxLength: 24 }).map((p) => p.join('')),
      fc.integer({ min: 17, max: 30 }).map((d) => `${'{"a":'.repeat(d)}1${'}'.repeat(d)}`),
      fc.constantFrom(
        '{"v":1,"v":1}',
        '{"v":1,"\\u0076":1}',
        '{"__proto__":{"polluted":true}}',
        '{"constructor":{"prototype":{"polluted":true}}}',
        '{"$b":"not-a-number"}',
        '{"$u":"zz"}',
      ),
    );
    const fuzzSlotKey = `note:${bytesToHex(sha256(utf8ToBytes('fuzz'))).slice(0, 40)}`;
    const priv = sharedVault as unknown as {
      seal(key: string, plain: Uint8Array): Promise<{ iv: string; ct: string }>;
      getJson(slotKey: string, logicalKey: string): Promise<unknown>;
    };
    try {
      await fc.assert(
        fc.asyncProperty(jsonNoise, fc.nat(2), fc.nat(31), async (payload, mode, flipAt) => {
          executedCases++;
          const logicalKey = 'note:fuzz';
          if (mode === 0) {
            const env = await priv.seal(logicalKey, new TextEncoder().encode(payload));
            await sharedVaultStorage.set(fuzzSlotKey, JSON.stringify(env));
            const res = await captureAsyncExternalError(() => sharedVault.getNote('fuzz'));
            expect(res.ok).toBe(false);
            if (!res.ok) expect(res.code).toBe('VAULT_CORRUPT');
          } else if (mode === 1) {
            // Ciphertext tamper or AAD swap under real key
            const env = await priv.seal(flipAt % 2 === 0 ? logicalKey : 'note:other', utf8ToBytes('{"ok":1}'));
            const tamperedCt =
              flipAt % 2 === 0
                ? `${env.ct.slice(0, flipAt % env.ct.length)}${env.ct[flipAt % env.ct.length] === '0' ? '1' : '0'}${env.ct.slice((flipAt % env.ct.length) + 1)}`
                : env.ct;
            await sharedVaultStorage.set(fuzzSlotKey, JSON.stringify({ iv: env.iv, ct: tamperedCt }));
            const res = await captureAsyncExternalError(() => sharedVault.getNote('fuzz'));
            expect(res).toEqual({ ok: false, code: 'VAULT_CORRUPT' });
          } else {
            await sharedVaultStorage.set(fuzzSlotKey, payload);
            const res = await captureAsyncExternalError(() => priv.getJson(fuzzSlotKey, logicalKey));
            expect(res.ok).toBe(false);
            if (!res.ok) expect(res.code).toBe('VAULT_CORRUPT');
          }
          assertPrototypeClean();
        }),
        { seed: SEED_BASE + 11, numRuns: 750 },
      );
    } finally {
      await sharedVaultStorage.delete(fuzzSlotKey);
    }
  });

  it('fuzzes Vault.importBundle and Vault.open against hostile JSON and bad slot keys (750 runs)', async () => {
    const smallVault = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
    await smallVault.putNote({
      noteId: computeNoteId('mock-pool', 31337, '0x01', 0),
      routeId: 'mock-pool',
      chainId: 31337,
      asset: 'native',
      depositedAmount: 100n,
      depositor: S1,
      depositTx: '0x01',
      depositBlock: 1n,
      state: 'confirmed',
      adapterData: new Uint8Array([1, 2]),
      createdAt: 3600,
    });
    const validBundle = await smallVault.exportBundle();
    smallVault.lock();
    let scryptRuns = 0;
    const maxScryptRuns = 3;
    const badKey = fc.constantFrom('__proto__', 'constructor', 'prototype', '../hdr', 'note:short', 'hdr:extra', 'idx:other', 'evil');
    const badHdr = fc.constantFrom(
      'null',
      '[]',
      '{"v":2,"kdf":"scrypt","N":16384,"r":8,"p":1,"salt":"00000000000000000000000000000000","check":{}}',
      '{"v":1,"kdf":"scrypt","N":16385,"r":8,"p":1,"salt":"00000000000000000000000000000000","check":{}}',
      '{"v":1,"kdf":"scrypt","N":16384,"r":8,"p":1,"salt":"zz","check":{}}',
      '{"v":1,"kdf":"scrypt","N":16384,"r":8,"p":1,"salt":"00000000000000000000000000000000","check":{},"extra":1}',
    );
    await fc.assert(
      fc.asyncProperty(
        fc.nat(49),
        badKey,
        badHdr,
        fc.string({ unit: 'binary', maxLength: 120 }),
        fc.nat({ max: validBundle.length - 1 }),
        fc.constantFrom('"', '{', '}', 'z', '\\', ','),
        async (mode, key, hdrJson, rawStr, at, ch) => {
          executedCases++;
          const target = new MemoryVaultStorage();
          let bundleInput: string;
          let passAttempt = PASS;
          if (mode <= 9) {
            bundleInput = JSON.stringify({ v: 1, entries: { [key]: 'x' } });
          } else if (mode <= 19) {
            bundleInput = `{"v":1,"entries":{"${key}":"x"}}`;
          } else if (mode <= 25) {
            bundleInput = mode % 2 === 0 ? `{"v":1,"v":1,"entries":{}}` : `{"v":1,"entries":{"hdr":"a","hdr":"b"}}`;
          } else if (mode <= 35) {
            bundleInput = JSON.stringify({ v: 1, entries: { hdr: hdrJson } });
          } else if (mode <= 47) {
            bundleInput = mode === 40 ? JSON.stringify({ v: 1, entries: [], extra: 1 }) : rawStr;
          } else if (mode === 48 && scryptRuns < maxScryptRuns) {
            scryptRuns++;
            bundleInput = validBundle.slice(0, at) + ch + validBundle.slice(at + 1);
            if (at % 2 === 0) passAttempt = `${PASS}-wrong`;
          } else if (mode === 49) {
            await target.set('hdr', '{}');
            bundleInput = validBundle;
          } else {
            bundleInput = JSON.stringify({ v: 1, entries: { hdr: hdrJson } });
          }
          const res = await captureAsyncExternalError(() => Vault.importBundle(target, bundleInput, passAttempt));
          if (!res.ok) {
            expect(['VAULT_CORRUPT', 'VAULT_BAD_PASSPHRASE', 'INVALID_INPUT']).toContain(res.code);
            if (mode !== 49) expect(await target.keys()).toEqual([]);
          } else {
            (res.value as Vault).lock();
          }
          assertPrototypeClean();
        },
      ),
      { seed: SEED_BASE + 12, numRuns: 750 },
    );
  });

  it('fuzzes planner.planRoute & registry invariants with hostile adapters and requests (500 runs)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.nat(7),
        fc.bigInt({ min: 1n, max: 1_000_000n }),
        validAddressArb,
        fc.boolean(),
        async (mode, amount, dest, ack) => {
          executedCases++;
          const ledger = new MockPoolLedger();
          const inner = new MockPoolAdapter(ledger);
          const baseReq = makeRequest({ amount, destination: dest });
          const makeReg = (over: Partial<ExternalPoolAdapter> = {}): AdapterRegistry => {
            const r = new AdapterRegistry(TESTNET_MANIFEST);
            r.register(Object.assign(Object.create(inner) as ExternalPoolAdapter, over));
            return r;
          };

          if (mode === 0) {
            const p = await planRoute(makeReg(), baseReq, 'mock-pool', { acknowledged: ack });
            expect(p.entryEnabled).toBe(ack);
            expect(p.steps.every((s) => s.tx === undefined || s.tx.from.toLowerCase() === baseReq.stealth.address.toLowerCase())).toBe(true);
          } else if (mode === 1) {
            const r = await captureAsyncExternalError(() => planRoute(makeReg(), baseReq, undefined));
            expect(r).toEqual({ ok: false, code: 'ROUTE_REQUIRED' });
          } else if (mode === 2) {
            const p = await planRoute(makeReg(), baseReq, 'none');
            expect(p.routeId).toBe('none');
            expect(p.entryEnabled).toBe(true);
          } else if (mode === 3) {
            const reg = makeReg({
              quoteEntry: async (rq) => ({ ...(await inner.quoteEntry(rq)), creditedAmount: rq.amount + 1n }),
            });
            const r = await captureAsyncExternalError(() => planRoute(reg, baseReq, 'mock-pool'));
            expect(r).toEqual({ ok: false, code: 'ACCOUNTING_MISMATCH' });
          } else if (mode === 4) {
            const reg = makeReg({ prepareEntry: () => Promise.resolve([]) });
            const r = await captureAsyncExternalError(() => planRoute(reg, baseReq, 'mock-pool'));
            expect(r).toEqual({ ok: false, code: 'INVALID_INPUT' });
          } else if (mode === 5) {
            const reg = makeReg({
              prepareEntry: async (rq, q) => (await inner.prepareEntry(rq, q)).map((t) => ({ ...t, from: D2 })),
            });
            const r = await captureAsyncExternalError(() => planRoute(reg, baseReq, 'mock-pool'));
            expect(r).toEqual({ ok: false, code: 'DEPOSITOR_MISMATCH' });
          } else if (mode === 6) {
            const r = await captureAsyncExternalError(() =>
              planRoute(makeReg(), { ...baseReq, stealth: { address: S1, signer: makeSigner(D2) } }, 'mock-pool'),
            );
            expect(r).toEqual({ ok: false, code: 'DEPOSITOR_MISMATCH' });
          } else {
            const r = await captureAsyncExternalError(() => planRoute(makeReg(), { ...baseReq, amount: 0n }, 'mock-pool'));
            expect(r).toEqual({ ok: false, code: 'INVALID_INPUT' });
          }
        },
      ),
      { seed: SEED_BASE + 13, numRuns: 500 },
    );
  });

  it('fuzzes viem-reader and recovery preconditions against rogue RPC & inputs (500 runs)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.nat(5),
        VALID_CHAIN,
        fc.constantFrom<Hex>('0x', '0xzz' as Hex, '0x123' as Hex, '0x6001'),
        fc.constantFrom<Hex>('' as Hex, '0x100000000000000' as Hex, '0x01', 'bad' as Hex),
        async (mode, chainId, rpcCode, logIdx) => {
          executedCases++;
          const client: ViemLike = {
            getCode: () => Promise.resolve(rpcCode),
            call: () => Promise.resolve({ data: rpcCode }),
            getBlockNumber: () => Promise.resolve(mode === 0 ? -1n : 10n),
            request: () =>
              Promise.resolve(
                mode === 1
                  ? (new Array(1) as never)
                  : [{ address: S1, topics: [], data: '0x', logIndex: logIdx, blockNumber: '0x1', transactionHash: '0x01' }],
              ),
          };
          const reader = createViemChainReader(() => client);
          if (mode === 0) {
            const r = await captureAsyncExternalError(() => reader.getBlockNumber(chainId));
            expect(r).toEqual({ ok: false, code: 'STATE_UNAVAILABLE' });
          } else if (mode === 1 || mode === 2) {
            const r = await captureAsyncExternalError(() => reader.getLogs(chainId, { address: S1, fromBlock: 0n, toBlock: 1n }));
            const validLog = mode === 2 && logIdx === '0x01';
            expect(r.ok).toBe(validLog);
          } else if (mode === 3) {
            const r = await captureAsyncExternalError(() => reader.getCode(chainId, S1));
            const validHex = rpcCode === '0x' || rpcCode === '0x6001';
            expect(r.ok).toBe(validHex);
          } else if (mode === 4) {
            const disposed = SecretBox.random(32);
            disposed.dispose();
            const r = await captureAsyncExternalError(() =>
              recoverNotes([], disposed, { chainId, chain: reader, stealthAddresses: [S1], fromBlock: 0n }, sharedVault),
            );
            expect(r).toEqual({ ok: false, code: 'INVALID_INPUT' });
          } else {
            const r = await captureAsyncExternalError(() =>
              recoverNotes([], makeSeed(), { chainId, chain: reader, stealthAddresses: [S1], fromBlock: 10n, toBlock: 5n }, sharedVault),
            );
            expect(r).toEqual({ ok: false, code: 'INVALID_INPUT' });
          }
        },
      ),
      { seed: SEED_BASE + 14, numRuns: 500 },
    );
  });

  it('fuzzes MockPoolAdapter & MockPoolLedger hostile calldata, payloads, and bps (500 runs)', async () => {
    const dummyNote: PoolNote = {
      noteId: computeNoteId('mock-pool', 31337, '0x01', 0),
      routeId: 'mock-pool',
      chainId: 31337,
      asset: 'native',
      depositedAmount: 1000n,
      depositor: S1,
      depositTx: '0x01',
      depositBlock: 1n,
      state: 'confirmed',
      adapterData: new Uint8Array([1]),
      createdAt: 3600,
    };
    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ maxLength: 160 }),
        fc.constantFrom<Hex>('0x', '0x01', '0x02', '0x09', '0x01zz'),
        fc.constantFrom<number>(-10, -0, NaN, 1.5, 10_001),
        fc.constantFrom<number>(-10, -1, -0, NaN, 1.5, Infinity),
        fc.nat(4),
        async (bytes, badCalldata, badBps, badIndex, mode) => {
          executedCases++;
          const ledger = new MockPoolLedger();
          const adapter = new MockPoolAdapter(ledger);
          if (mode === 0) {
            const res = captureExternalError(() => decodeMockData(bytes));
            expect(res.ok).toBe(false);
            if (!res.ok) expect(res.code).toBe('INVALID_INPUT');
          } else if (mode === 1) {
            const res = captureExternalError(() => ledger.execute({ from: S1, to: '0x00000000000000000000000000000000000dEaD1', data: badCalldata, value: 0n, chainId: 31337, description: '' }));
            expect(res).toEqual({ ok: false, code: 'INVALID_INPUT' });
          } else if (mode === 2) {
            const res = captureExternalError(() => ledger.relayedExit(asHex(`0x${'11'.repeat(32)}`), D1, badBps));
            expect(res).toEqual({ ok: false, code: 'INVALID_INPUT' });
          } else if (mode === 3) {
            const res = await captureAsyncExternalError(() => adapter.quoteExit(dummyNote, { destination: D1, maxFeeBps: badBps }));
            expect(res).toEqual({ ok: false, code: 'INVALID_INPUT' });
          } else {
            const res = captureExternalError(() => deriveMockCreds(makeSeed(), 31337, badIndex));
            expect(res).toEqual({ ok: false, code: 'INVALID_INPUT' });
          }
        },
      ),
      { seed: SEED_BASE + 15, numRuns: 500 },
    );
  });
});
