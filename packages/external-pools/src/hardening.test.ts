import { SecretBox } from '@ghostpay/secret-box';
import { keccak256, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { assertAccounting, feeFloor } from './accounting.js';
import { MockPoolAdapter, MockPoolLedger, decodeMockData, deriveMockCreds } from './adapters/mock/index.js';
import { assertArtifactHashes, verifyCodeHashes } from './codehash.js';
import { ExternalPoolError } from './errors.js';
import { assertChainAllowed } from './guard.js';
import { asHex } from './hex.js';
import { lintExit } from './linter.js';
import { assertSameAddress, parseManifest } from './manifest.js';
import { TESTNET_MANIFEST } from './manifest-data.js';
import { planRoute } from './planner.js';
import { recoverNotes } from './recovery.js';
import { AdapterRegistry } from './registry.js';
import { D1, D2, S1, fakeChainReader, makeRequest, makeSeed, makeSigner } from './testkit.js';
import { adviseExit } from './timing.js';
import type { EntryQuote, ExternalPoolAdapter, NoteState, PoolNote, PreparedTx } from './types.js';
import { MemoryVaultStorage, Vault, computeNoteId, roundToHour } from './vault.js';
import { createViemChainReader, type ViemLike } from './viem-reader.js';

const KDF = { N: 1 << 14, r: 8, p: 1 };
const PASS = 'correct horse battery';
const MAX_UINT256 = (1n << 256n) - 1n;
const CODE = '0x6001600055' as Hex;
const GOOD_ENTRY = {
  route: 'railgun' as const,
  chainId: 11155111,
  status: 'verified' as const,
  contracts: { proxy: '0xeCFCf3b4eC647c4Ca6D49108b311b7a7C9543fea' as Address },
  codeHashes: { proxy: keccak256(CODE) },
  artifactSha256: { 'a.zkey': 'a'.repeat(64) },
  relayers: ['https://relay.example.org'],
  deploymentBlock: 5,
  sources: ['https://example.org/x'],
};

const codeOfSync = (fn: () => unknown): string => {
  try {
    fn();
    return 'none';
  } catch (e) {
    return e instanceof ExternalPoolError ? e.code : `raw:${e instanceof Error ? e.name : typeof e}`;
  }
};

const codeOfAsync = async (fn: () => Promise<unknown>): Promise<string> => {
  try {
    await fn();
    return 'none';
  } catch (e) {
    return e instanceof ExternalPoolError ? e.code : `raw:${e instanceof Error ? e.name : typeof e}`;
  }
};

describe('hardening regressions (TDD)', () => {
  describe('accounting.ts: tolerance types, negative feeFloor, MAX_UINT256 overflow', () => {
    it('rejects non-bigint roundingTolerance instead of bypassing or throwing TypeError', () => {
      expect(codeOfSync(() => assertAccounting(100n, 1n, 0n, Infinity as never))).toBe('ACCOUNTING_MISMATCH');
      expect(codeOfSync(() => assertAccounting(100n, 1n, 0n, '99999' as never))).toBe('ACCOUNTING_MISMATCH');
      expect(codeOfSync(() => assertAccounting(100n, 100n, 0n, null as never))).toBe('ACCOUNTING_MISMATCH');
    });

    it('rejects amounts or tolerance exceeding MAX_UINT256', () => {
      expect(codeOfSync(() => assertAccounting(MAX_UINT256 + 1n, MAX_UINT256 + 1n, 0n))).toBe('ACCOUNTING_MISMATCH');
      expect(codeOfSync(() => assertAccounting(100n, 100n, 0n, MAX_UINT256 + 1n))).toBe('ACCOUNTING_MISMATCH');
      expect(codeOfSync(() => feeFloor(MAX_UINT256 + 1n, 50))).toBe('INVALID_INPUT');
    });

    it('rejects negative, non-bigint, and invalid feeFloor inputs with INVALID_INPUT', () => {
      expect(codeOfSync(() => feeFloor(-1000n, 100))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => feeFloor(1000 as never, 100))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => feeFloor(1000n, -0))).toBe('INVALID_INPUT');
    });
  });

  describe('hex.ts & guard.ts: fail-closed validation and safe diagnostics', () => {
    it('asHex rejects non-hex, missing 0x, uppercase 0X, whitespace, and non-strings', () => {
      expect(asHex('0x')).toBe('0x');
      expect(asHex('0x01aF')).toBe('0x01aF');
      for (const bad of ['', '1234', '0X12', '0xzz', '0x12 ', ' 0x12', null, undefined, 123]) {
        expect(codeOfSync(() => asHex(bad as string))).toBe('INVALID_INPUT');
      }
    });

    it('assertChainAllowed throws ExternalPoolError even for null-prototype or throwing objects', () => {
      const nullProto = Object.create(null) as number;
      const throwingToString = {
        toString(): string {
          throw new Error('boom');
        },
      } as unknown as number;
      expect(codeOfSync(() => assertChainAllowed(nullProto))).toBe('CHAIN_NOT_ALLOWED');
      expect(codeOfSync(() => assertChainAllowed(throwingToString))).toBe('CHAIN_NOT_ALLOWED');
    });
  });

  describe('codehash.ts & manifest.ts: prototype-key, empty-map, sparse-array, and address checks', () => {
    it('verifyCodeHashes rejects verified entries with zero contracts, prototype keys, or malformed RPC code', async () => {
      expect(await codeOfAsync(() => verifyCodeHashes(fakeChainReader(), null as never))).toBe('MANIFEST_MISMATCH');
      const emptyVerified = { ...GOOD_ENTRY, contracts: {}, codeHashes: {} };
      expect(await codeOfAsync(() => verifyCodeHashes(fakeChainReader(), emptyVerified))).toBe('MANIFEST_MISMATCH');
      expect(await codeOfAsync(() => verifyCodeHashes(fakeChainReader(), { ...GOOD_ENTRY, contracts: null as never }))).toBe('MANIFEST_MISMATCH');
      expect(await codeOfAsync(() => verifyCodeHashes(fakeChainReader(), { ...GOOD_ENTRY, codeHashes: null as never }))).toBe('MANIFEST_MISMATCH');
      expect(await codeOfAsync(() => verifyCodeHashes(fakeChainReader(), { ...GOOD_ENTRY, contracts: { proxy: 'bad' as Address } }))).toBe('MANIFEST_MISMATCH');
      expect(await codeOfAsync(() => verifyCodeHashes(fakeChainReader(), { ...GOOD_ENTRY, codeHashes: { proxy: '0x123' } }))).toBe('MANIFEST_MISMATCH');

      const protoName = { ...GOOD_ENTRY, contracts: { toString: D1 }, codeHashes: {} as Record<string, Hex> };
      expect(await codeOfAsync(() => verifyCodeHashes(fakeChainReader(), protoName))).toBe('MANIFEST_MISMATCH');

      const entry = parseManifest({ schema: 1, retrieved: '2026-10-21', entries: [GOOD_ENTRY] }).entries[0]!;
      const addr = GOOD_ENTRY.contracts.proxy.toLowerCase();
      expect(await codeOfAsync(() => verifyCodeHashes(fakeChainReader({ codes: { [addr]: '0xzz' } }), entry))).toBe('CODE_HASH_MISMATCH');
      expect(await codeOfAsync(() => verifyCodeHashes(fakeChainReader({ codes: { [addr]: '0x123' } }), entry))).toBe('CODE_HASH_MISMATCH');
    });

    it('assertArtifactHashes rejects empty artifactSha256 and prototype-inherited actual keys', () => {
      expect(codeOfSync(() => assertArtifactHashes(null as never, {}))).toBe('ARTIFACT_HASH_MISMATCH');
      const emptyArt = { ...GOOD_ENTRY, artifactSha256: {} };
      expect(codeOfSync(() => assertArtifactHashes(emptyArt, {}))).toBe('ARTIFACT_HASH_MISMATCH');

      const badDigest = { ...GOOD_ENTRY, artifactSha256: { 'a.zkey': 'not-sha256' } };
      expect(codeOfSync(() => assertArtifactHashes(badDigest, { 'a.zkey': 'a'.repeat(64) }))).toBe('ARTIFACT_HASH_MISMATCH');

      const protoArt = { ...GOOD_ENTRY, artifactSha256: { toString: 'a'.repeat(64) } };
      expect(codeOfSync(() => assertArtifactHashes(protoArt, {}))).toBe('ARTIFACT_HASH_MISMATCH');
      expect(codeOfSync(() => assertArtifactHashes(GOOD_ENTRY, null as never))).toBe('ARTIFACT_HASH_MISMATCH');
    });

    it('parseManifest rejects unknown top-level keys, prototype keys, sparse arrays, empty sources, and impossible dates', () => {
      expect(codeOfSync(() => parseManifest({ schema: 1, retrieved: '2026-10-21', entries: [], extra: 1 }))).toBe('MANIFEST_INVALID');
      expect(
        codeOfSync(() =>
          parseManifest(JSON.parse('{"schema":1,"retrieved":"2026-10-21","entries":[],"__proto__":{"polluted":true}}')),
        ),
      ).toBe('MANIFEST_INVALID');
      const protoContracts: unknown = JSON.parse(`{"__proto__":"${D1}"}`);
      expect(
        codeOfSync(() =>
          parseManifest({
            schema: 1,
            retrieved: '2026-10-21',
            entries: [{ ...GOOD_ENTRY, contracts: protoContracts, codeHashes: {} }],
          }),
        ),
      ).toBe('MANIFEST_INVALID');
      expect(
        codeOfSync(() =>
          parseManifest({
            schema: 1,
            retrieved: '2026-10-21',
            entries: [{ ...GOOD_ENTRY, contracts: { constructor: D1 }, codeHashes: { constructor: keccak256(CODE) } }],
          }),
        ),
      ).toBe('MANIFEST_INVALID');
      expect(codeOfSync(() => parseManifest({ schema: 1, retrieved: '2026-02-30', entries: [] }))).toBe('MANIFEST_INVALID');
      const sparseEntries = new Array(1);
      expect(codeOfSync(() => parseManifest({ schema: 1, retrieved: '2026-10-21', entries: sparseEntries }))).toBe('MANIFEST_INVALID');
      const sparseSources = new Array(1);
      expect(
        codeOfSync(() =>
          parseManifest({ schema: 1, retrieved: '2026-10-21', entries: [{ ...GOOD_ENTRY, sources: sparseSources }] }),
        ),
      ).toBe('MANIFEST_INVALID');
      expect(
        codeOfSync(() =>
          parseManifest({ schema: 1, retrieved: '2026-10-21', entries: [{ ...GOOD_ENTRY, sources: ['   '] }] }),
        ),
      ).toBe('MANIFEST_INVALID');
    });

    it('parseManifest rejects throwing/accessor properties without uncaught Error', () => {
      const hostile: Record<string, unknown> = { schema: 1, retrieved: '2026-10-21', entries: [] };
      Object.defineProperty(hostile, 'entries', {
        enumerable: true,
        get() {
          throw new Error('getter trap');
        },
      });
      expect(codeOfSync(() => parseManifest(hostile))).toBe('MANIFEST_INVALID');
      const ownKeysTrap = new Proxy(
        {},
        {
          ownKeys() {
            throw new Error('ownKeys trap');
          },
        },
      );
      expect(codeOfSync(() => parseManifest(ownKeysTrap))).toBe('MANIFEST_INVALID');
      const { proxy: revokedObj, revoke: revokeObj } = Proxy.revocable({}, {});
      revokeObj();
      expect(codeOfSync(() => parseManifest(revokedObj))).toBe('MANIFEST_INVALID');
      const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable([], {});
      revokeArr();
      expect(codeOfSync(() => parseManifest({ schema: 1, retrieved: '2026-10-21', entries: revokedArr }))).toBe('MANIFEST_INVALID');
    });

    it('assertSameAddress rejects non-strings and malformed non-address pairs with MANIFEST_MISMATCH', () => {
      expect(codeOfSync(() => assertSameAddress('x', S1, undefined as never))).toBe('MANIFEST_MISMATCH');
      expect(codeOfSync(() => assertSameAddress('x', 'not-addr' as Address, 'not-addr'))).toBe('MANIFEST_MISMATCH');
    });
  });

  describe('timing.ts & linter.ts: NaN/Infinity/-0/non-address safety', () => {
    it('adviseExit rejects non-finite numbers and negative thresholds, and never emits -0', () => {
      expect(codeOfSync(() => adviseExit(NaN, 100))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => adviseExit(Infinity, Infinity))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => adviseExit(10, NaN))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => adviseExit(0, 0, null as never))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => adviseExit(0, 0, { minDeposits: NaN }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => adviseExit(0, 0, { minDeposits: -1 }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => adviseExit(0, 0, { minElapsedSec: -1 }))).toBe('INVALID_INPUT');
      const res = adviseExit(-0, -0, { minDeposits: 0, minElapsedSec: 0 });
      expect(Object.is(res.missingDeposits, -0)).toBe(false);
      expect(Object.is(res.remainingSec, -0)).toBe(false);
    });

    it('lintExit rejects NaN/non-finite timestamps, negative amounts, and malformed addresses', () => {
      const base = { depositedAmount: 1000n, exitAmount: 500n, depositedAt: 0, now: 100_000, destination: D1 };
      expect(codeOfSync(() => lintExit(null as never))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => lintExit({ ...base, now: NaN }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => lintExit({ ...base, depositedAt: Infinity }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => lintExit({ ...base, minDelaySec: -1 }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => lintExit({ ...base, depositedAmount: -1n }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => lintExit({ ...base, destination: 'bad' as Address }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => lintExit({ ...base, linkedAddresses: {} as never }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => lintExit({ ...base, linkedAddresses: new Array(1) as Address[] }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => lintExit({ ...base, linkedAddresses: [null as never] }))).toBe('INVALID_INPUT');
    });
  });

  describe('planner.ts & registry.ts: EP-PP-1, amount bounds, quote conservation, non-empty txs', () => {
    it('planRoute rejects 0/negative/overflow amounts, invalid asset/destination, and signer/stealth mismatch', async () => {
      const ledger = new MockPoolLedger();
      const adapter = new MockPoolAdapter(ledger);
      const reg = new AdapterRegistry(TESTNET_MANIFEST);
      reg.register(adapter);
      const req = makeRequest();

      expect(await codeOfAsync(() => planRoute(reg, null as never, 'mock-pool'))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => planRoute(reg, { ...req, amount: 0n }, 'mock-pool'))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => planRoute(reg, { ...req, amount: MAX_UINT256 + 1n }, 'mock-pool'))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => planRoute(reg, { ...req, asset: 'bad-asset' as Address }, 'mock-pool'))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => planRoute(reg, { ...req, destination: 'bad-dest' as Address }, 'mock-pool'))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => planRoute(reg, { ...req, stealth: null as never }, 'mock-pool'))).toBe('DEPOSITOR_MISMATCH');
      expect(
        await codeOfAsync(() =>
          planRoute(reg, { ...req, stealth: { address: S1, signer: makeSigner(D2) } }, 'mock-pool'),
        ),
      ).toBe('DEPOSITOR_MISMATCH');
    });

    it('planRoute rejects non-conserving entry quotes, empty prepared txs, and exit-kind txs', async () => {
      const ledger = new MockPoolLedger();
      const inner = new MockPoolAdapter(ledger);
      const wrap = (over: Partial<ExternalPoolAdapter>): AdapterRegistry => {
        const reg = new AdapterRegistry(TESTNET_MANIFEST);
        reg.register(Object.assign(Object.create(inner) as ExternalPoolAdapter, over));
        return reg;
      };
      const req = makeRequest();

      const badMetaQuoteReg = wrap({
        quoteEntry: async (r): Promise<EntryQuote> => ({
          ...(await inner.quoteEntry(r)),
          routeId: 'railgun',
        }),
      });
      expect(await codeOfAsync(() => planRoute(badMetaQuoteReg, req, 'mock-pool'))).toBe('INVALID_INPUT');

      const badQuoteReg = wrap({
        quoteEntry: async (r): Promise<EntryQuote> => ({
          ...(await inner.quoteEntry(r)),
          creditedAmount: r.amount + 1n,
        }),
      });
      expect(await codeOfAsync(() => planRoute(badQuoteReg, req, 'mock-pool'))).toBe('ACCOUNTING_MISMATCH');

      const emptyTxReg = wrap({ prepareEntry: () => Promise.resolve([]) });
      expect(await codeOfAsync(() => planRoute(emptyTxReg, req, 'mock-pool'))).toBe('INVALID_INPUT');

      const badInfoReg = wrap({ info: () => ({ ...inner.info(), id: 'railgun' }) });
      expect(await codeOfAsync(() => planRoute(badInfoReg, req, 'mock-pool'))).toBe('ROUTE_UNKNOWN');

      const sparseTxReg = wrap({ prepareEntry: () => Promise.resolve(new Array(1) as PreparedTx[]) });
      expect(await codeOfAsync(() => planRoute(sparseTxReg, req, 'mock-pool'))).toBe('INVALID_INPUT');

      const badToReg = wrap({
        prepareEntry: async (r, q): Promise<PreparedTx[]> =>
          (await inner.prepareEntry(r, q)).map((t) => ({ ...t, to: 'bad' as Address })),
      });
      expect(await codeOfAsync(() => planRoute(badToReg, req, 'mock-pool'))).toBe('INVALID_INPUT');

      const badDataReg = wrap({
        prepareEntry: async (r, q): Promise<PreparedTx[]> =>
          (await inner.prepareEntry(r, q)).map((t) => ({ ...t, data: '0xzz' })),
      });
      expect(await codeOfAsync(() => planRoute(badDataReg, req, 'mock-pool'))).toBe('INVALID_INPUT');

      const negValReg = wrap({
        prepareEntry: async (r, q): Promise<PreparedTx[]> =>
          (await inner.prepareEntry(r, q)).map((t) => ({ ...t, value: -1n })),
      });
      expect(await codeOfAsync(() => planRoute(negValReg, req, 'mock-pool'))).toBe('ACCOUNTING_MISMATCH');

      const exitKindReg = wrap({
        prepareEntry: async (r, q): Promise<PreparedTx[]> =>
          (await inner.prepareEntry(r, q)).map((t) => ({ ...t, kind: 'exit' })),
      });
      expect(await codeOfAsync(() => planRoute(exitKindReg, req, 'mock-pool'))).toBe('SDK_OUTPUT_REJECTED');

      const excessValReg = wrap({
        prepareEntry: async (r, q): Promise<PreparedTx[]> =>
          (await inner.prepareEntry(r, q)).map((t) => ({ ...t, value: r.amount + 1n })),
      });
      expect(await codeOfAsync(() => planRoute(excessValReg, req, 'mock-pool'))).toBe('ACCOUNTING_MISMATCH');

      const approveValReg = wrap({
        prepareEntry: async (r, q): Promise<PreparedTx[]> =>
          (await inner.prepareEntry(r, q)).map((t) => ({ ...t, kind: 'approve', value: 1n })),
      });
      expect(await codeOfAsync(() => planRoute(approveValReg, req, 'mock-pool'))).toBe('ACCOUNTING_MISMATCH');

      const erc20ValReg = wrap({
        prepareEntry: async (r, q): Promise<PreparedTx[]> =>
          (await inner.prepareEntry(r, q)).map((t) => ({ ...t, value: 1n })),
      });
      expect(await codeOfAsync(() => planRoute(erc20ValReg, { ...req, asset: '0x0000000000000000000000000000000000000001' }, 'mock-pool'))).toBe('ACCOUNTING_MISMATCH');
    });

    it('registry rejects unknown adapter ids and non-allowlisted chains in get()', () => {
      expect(codeOfSync(() => new AdapterRegistry({} as never))).toBe('MANIFEST_INVALID');
      const reg = new AdapterRegistry(TESTNET_MANIFEST);
      reg.register(new MockPoolAdapter(new MockPoolLedger()));
      expect(codeOfSync(() => reg.get('mock-pool', 1))).toBe('CHAIN_NOT_ALLOWED');
      expect(codeOfSync(() => reg.register({ id: 'none' } as never))).toBe('INVALID_INPUT');
    });
  });

  describe('vault.ts & recovery.ts: strict JSON, terminal invariants, lock hygiene, bounds', () => {
    it('roundToHour and computeNoteId reject invalid inputs and normalize -0', () => {
      expect(codeOfSync(() => roundToHour(NaN))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => roundToHour(-1))).toBe('INVALID_INPUT');
      expect(Object.is(roundToHour(-0), -0)).toBe(false);
      expect(codeOfSync(() => computeNoteId('bad' as never, 31337, '0x01', 0))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => computeNoteId('mock-pool', -1, '0x01', 0))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => computeNoteId('mock-pool', 31337, 'not-hex', 0))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => computeNoteId('mock-pool', 31337, '0x01', -1))).toBe('INVALID_INPUT');
    });

    it('Vault rejects null/array/duplicate-key/prototype-pollution JSON in header, bundle, and records', async () => {
      const s = new MemoryVaultStorage();
      await s.set('hdr', 'null');
      expect(await codeOfAsync(() => Vault.open(s, 123 as never))).toBe('VAULT_BAD_PASSPHRASE');
      expect(await codeOfAsync(() => Vault.open(s, PASS))).toBe('VAULT_CORRUPT');
      const nonStrStorage = { ...s, get: () => Promise.resolve(123 as never), set: () => Promise.resolve(), delete: () => Promise.resolve(), keys: () => Promise.resolve(['hdr']) };
      expect(await codeOfAsync(() => Vault.open(nonStrStorage, PASS))).toBe('VAULT_CORRUPT');

      const v = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
      const bundle = await v.exportBundle();
      const dupBundle = bundle.replace('{"v":1,', '{"v":1,"v":1,');
      expect(await codeOfAsync(() => Vault.importBundle(new MemoryVaultStorage(), 123 as never, PASS))).toBe('VAULT_CORRUPT');
      expect(await codeOfAsync(() => Vault.importBundle(new MemoryVaultStorage(), dupBundle, PASS))).toBe('VAULT_CORRUPT');
      expect(await codeOfAsync(() => Vault.importBundle(new MemoryVaultStorage(), '{"v":1,"entries":{},"extra":1}', PASS))).toBe('VAULT_CORRUPT');
      for (const badJson of ['{"v":false}', '{"v":9999999999999999}', '{"v":"\\u0001"}', '{"v":"\\uZZZZ"}', '{"v":[1,2]}']) {
        expect(await codeOfAsync(() => Vault.importBundle(new MemoryVaultStorage(), badJson, PASS))).toBe('VAULT_CORRUPT');
      }
      expect(await codeOfAsync(() => Vault.importBundle(new MemoryVaultStorage(), `{"v":1,"entries":{"hdr":${JSON.stringify('{"v":1}')}}}`, PASS))).toBe('VAULT_CORRUPT');

      const protoBundle = '{"v":1,"entries":{"__proto__":"x"}}';
      expect(await codeOfAsync(() => Vault.importBundle(new MemoryVaultStorage(), protoBundle, PASS))).toBe('VAULT_CORRUPT');
      const ctorBundle = '{"v":1,"entries":{"constructor":"x"}}';
      expect(await codeOfAsync(() => Vault.importBundle(new MemoryVaultStorage(), ctorBundle, PASS))).toBe('VAULT_CORRUPT');
    });

    it('Vault enforces terminal state on putNote, rejects malformed notes before storing, and checks lock on export/scope', async () => {
      const s = new MemoryVaultStorage();
      const v = await Vault.create(s, PASS, KDF);
      const priv = v as unknown as { putJson(slot: string, key: string, value: unknown): Promise<void>; getJson(slot: string, key: string): Promise<unknown> };
      expect(await codeOfAsync(() => v.getNote(''))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => v.registerSigner('bad' as Address, '0'))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => v.getSignerRef('bad' as Address))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => v.purgeSigner('bad' as Address))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => v.setScope('', 'complete'))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => v.assertDepositAllowed(''))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => v.getCache(''))).toBe('INVALID_INPUT');

      await priv.putJson('scopes', 'scopes', { ok: false, list: [1, 2] });
      expect(await priv.getJson('scopes', 'scopes')).toEqual({ ok: false, list: [1, 2] });
      const circ: Record<string, unknown> = {};
      circ['self'] = circ;
      expect(await codeOfAsync(() => priv.putJson('scopes', 'scopes', circ))).toBe('INVALID_INPUT');
      const withGetter: Record<string, unknown> = {};
      Object.defineProperty(withGetter, 'x', { enumerable: true, get: () => 1 });
      expect(await codeOfAsync(() => priv.putJson('scopes', 'scopes', withGetter))).toBe('INVALID_INPUT');

      const n: PoolNote = {
        noteId: computeNoteId('mock-pool', 31337, '0x01', 0),
        routeId: 'mock-pool',
        chainId: 31337,
        asset: 'native',
        depositedAmount: 100n,
        depositor: S1,
        depositTx: '0x01',
        depositBlock: 1n,
        state: 'exited',
        adapterData: new Uint8Array([1]),
        createdAt: 3600,
      };
      await v.putNote(n);
      expect(await codeOfAsync(() => v.putNote({ ...n, state: 'ragequit' }))).toBe('NOTE_STATE');
      expect(await codeOfAsync(() => v.putNote({ ...n, state: 'lost-sync' }))).toBe('NOTE_STATE');
      expect(await codeOfAsync(() => v.putNote({ ...n, noteId: 'neg', depositedAmount: -5n }))).toBe('INVALID_INPUT');

      await v.setScope('mock-pool:31337', 'incomplete', 'offline');
      v.lock();
      expect(codeOfSync(() => v.assertDepositAllowed('mock-pool:31337'))).toBe('VAULT_LOCKED');
      expect(await codeOfAsync(() => v.exportBundle())).toBe('VAULT_LOCKED');

      const v2 = await Vault.open(s, PASS);
      v2.lock();
      expect(await codeOfAsync(() => v2.setScope('mock-pool:31337', 'complete'))).toBe('VAULT_LOCKED');
      const v3 = await Vault.open(s, PASS);
      expect(codeOfSync(() => v3.assertDepositAllowed('mock-pool:31337'))).toBe('SCOPE_INCOMPLETE');
    });

    it('Vault rejects locked calls to purgeSigner, getNote, listNotes, setState, getSignerRef, getCache, and writes with zero storage touches', async () => {
      const backing = new MemoryVaultStorage();
      let ops = 0;
      const spiedStorage = {
        get: (k: string): Promise<string | undefined> => {
          ops++;
          return backing.get(k);
        },
        set: (k: string, val: string): Promise<void> => {
          ops++;
          return backing.set(k, val);
        },
        delete: (k: string): Promise<void> => {
          ops++;
          return backing.delete(k);
        },
        keys: (): Promise<string[]> => {
          ops++;
          return backing.keys();
        },
      };
      const v = await Vault.create(spiedStorage, PASS, KDF);
      const priv = v as unknown as { getJson(slotKey: string, logicalKey: string): Promise<unknown> };
      await v.registerSigner(S1, 'idx-0');
      const noteId = computeNoteId('mock-pool', 31337, '0x01', 0);
      await v.putCache(noteId, new Uint8Array([1, 2, 3]));
      const sampleNote: PoolNote = {
        noteId,
        routeId: 'mock-pool',
        chainId: 31337,
        asset: 'native',
        depositedAmount: 100n,
        depositor: S1,
        depositTx: '0x01',
        depositBlock: 1n,
        state: 'pending',
        adapterData: new Uint8Array([1]),
        createdAt: 3600,
      };
      v.lock();
      ops = 0;

      expect(await codeOfAsync(() => v.purgeSigner(S1))).toBe('VAULT_LOCKED');
      expect(await codeOfAsync(() => v.getNote(noteId))).toBe('VAULT_LOCKED');
      expect(await codeOfAsync(() => v.listNotes())).toBe('VAULT_LOCKED');
      expect(await codeOfAsync(() => v.setState(noteId, 'confirmed'))).toBe('VAULT_LOCKED');
      expect(await codeOfAsync(() => v.getSignerRef(S1))).toBe('VAULT_LOCKED');
      expect(await codeOfAsync(() => v.getCache(noteId))).toBe('VAULT_LOCKED');
      expect(await codeOfAsync(() => v.putNote(sampleNote))).toBe('VAULT_LOCKED');
      expect(await codeOfAsync(() => v.registerSigner(S1, 'idx-1'))).toBe('VAULT_LOCKED');
      expect(await codeOfAsync(() => v.putCache(noteId, new Uint8Array([9])))).toBe('VAULT_LOCKED');
      expect(await codeOfAsync(() => priv.getJson('scopes', 'scopes'))).toBe('VAULT_LOCKED');
      expect(ops).toBe(0);

      const reopened = await Vault.open(backing, PASS);
      expect(await reopened.getSignerRef(S1)).toBe('idx-0');
      expect(await reopened.getCache(noteId)).toEqual(new Uint8Array([1, 2, 3]));
      reopened.lock();
    });

    it('parseNote uses single-read descriptor snapshot and rejects stateful/throwing getters and revoked proxies', async () => {
      const v = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
      const priv = v as unknown as { putJson(slotKey: string, logicalKey: string, value: unknown): Promise<void> };
      const base: PoolNote = {
        noteId: computeNoteId('mock-pool', 31337, '0x02', 0),
        routeId: 'mock-pool',
        chainId: 31337,
        asset: 'native',
        depositedAmount: 100n,
        depositor: S1,
        depositTx: '0x02',
        depositBlock: 1n,
        state: 'pending',
        adapterData: new Uint8Array([1]),
        createdAt: 3600,
      };

      let reads = 0;
      const statefulGetterNote = { ...base };
      Object.defineProperty(statefulGetterNote, 'state', {
        enumerable: true,
        get(): NoteState {
          reads++;
          return reads === 1 ? 'pending' : 'exited';
        },
      });
      expect(await codeOfAsync(() => v.putNote(statefulGetterNote))).toBe('INVALID_INPUT');
      expect(reads).toBe(0);

      const throwingGetterNote = { ...base };
      Object.defineProperty(throwingGetterNote, 'depositor', {
        enumerable: true,
        get(): Address {
          throw new Error('getter trap');
        },
      });
      expect(await codeOfAsync(() => v.putNote(throwingGetterNote))).toBe('INVALID_INPUT');

      const descTrapProxy = new Proxy(base, {
        getOwnPropertyDescriptor(): PropertyDescriptor | undefined {
          throw new Error('descriptor trap');
        },
      });
      expect(await codeOfAsync(() => v.putNote(descTrapProxy))).toBe('INVALID_INPUT');

      const { proxy: revokedObj, revoke: revokeObj } = Proxy.revocable({}, {});
      revokeObj();
      const { proxy: revokedArr, revoke: revokeArr } = Proxy.revocable([], {});
      revokeArr();
      expect(await codeOfAsync(() => priv.putJson('scopes', 'scopes', revokedObj))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => priv.putJson('scopes', 'scopes', revokedArr))).toBe('INVALID_INPUT');
      v.lock();
    });

    it('Vault.init fails closed with VAULT_CORRUPT on malformed scopes entries and strict JSON exercises escapes/surrogates', async () => {
      const s = new MemoryVaultStorage();
      const v = await Vault.create(s, PASS, KDF);
      const priv = v as unknown as {
        putJson(slot: string, key: string, value: unknown): Promise<void>;
        getJson(slot: string, key: string): Promise<unknown>;
        seal(key: string, plain: Uint8Array): Promise<{ iv: string; ct: string }>;
      };
      // Exercise JSON escape sequences (\, /, \b, \f, \n, \r, \t, \uXXXX)
      const escapedJson = '{"a":"\\\\\\/\\b\\f\\n\\r\\t\\u0041"}';
      await s.set('scopes', JSON.stringify(await priv.seal('scopes', new TextEncoder().encode(escapedJson))));
      expect(await priv.getJson('scopes', 'scopes')).toEqual({ a: '\\/\b\f\n\r\tA' });
      // Lone high/low surrogates & invalid UTF-8
      for (const badJson of ['"\\ud800"', '"\\udc00"']) {
        await s.set('scopes', JSON.stringify(await priv.seal('scopes', new TextEncoder().encode(badJson))));
        expect(await codeOfAsync(() => priv.getJson('scopes', 'scopes'))).toBe('VAULT_CORRUPT');
      }
      await s.set('scopes', JSON.stringify(await priv.seal('scopes', new Uint8Array([0xff, 0xfe]))));
      expect(await codeOfAsync(() => priv.getJson('scopes', 'scopes'))).toBe('VAULT_CORRUPT');
      // Unsupported payload type & bad cache key
      expect(await codeOfAsync(() => priv.putJson('scopes', 'scopes', { fn: () => 1 }))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => v.putCache('', new Uint8Array()))).toBe('INVALID_INPUT');

      await priv.putJson('scopes', 'scopes', { 'mock-pool:31337': null });
      v.lock();
      expect(await codeOfAsync(() => Vault.open(s, PASS))).toBe('VAULT_CORRUPT');

      const v2 = await Vault.open(await (async () => {
        const s2 = new MemoryVaultStorage();
        const tmp = await Vault.create(s2, PASS, KDF);
        const p2 = tmp as unknown as { putJson(slot: string, key: string, value: unknown): Promise<void> };
        await p2.putJson('scopes', 'scopes', { 'mock-pool:31337': { status: 'bad', reason: '' } });
        tmp.lock();
        return s2;
      })(), PASS).catch((e: unknown) => e);
      expect(v2).toBeInstanceOf(ExternalPoolError);
      expect((v2 as ExternalPoolError).code).toBe('VAULT_CORRUPT');

      const failSetStorage = {
        get: () => Promise.resolve(undefined),
        set: () => Promise.reject(new ExternalPoolError('VAULT_CORRUPT', 'write failed')),
        delete: () => Promise.resolve(),
        keys: () => Promise.resolve([]),
      };
      expect(await codeOfAsync(() => Vault.create(failSetStorage, PASS, KDF))).toBe('VAULT_CORRUPT');
    });

    it('recoverNotes rejects locked vault, disposed seed, invalid scan bounds, and malformed yielded notes', async () => {
      const ledger = new MockPoolLedger();
      const adapter = new MockPoolAdapter(ledger);
      const v = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
      v.lock();
      expect(
        await codeOfAsync(() =>
          recoverNotes([adapter], makeSeed(), { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, v),
        ),
      ).toBe('VAULT_LOCKED');

      const v2 = await Vault.create(new MemoryVaultStorage(), PASS, KDF);
      const disposed = SecretBox.random(32);
      disposed.dispose();
      expect(
        await codeOfAsync(() =>
          recoverNotes([adapter], disposed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, v2),
        ),
      ).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => recoverNotes([adapter], makeSeed(), null as never, v2))).toBe('INVALID_INPUT');
      expect(
        await codeOfAsync(() =>
          recoverNotes([adapter], makeSeed(), { chainId: 31337, chain: fakeChainReader(), stealthAddresses: null as never, fromBlock: 0n }, v2),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await codeOfAsync(() =>
          recoverNotes(null as never, makeSeed(), { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, v2),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await codeOfAsync(() =>
          recoverNotes(new Array(1) as ExternalPoolAdapter[], makeSeed(), { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, v2),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await codeOfAsync(() =>
          recoverNotes([null as never], makeSeed(), { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, v2),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await codeOfAsync(() =>
          recoverNotes([adapter], makeSeed(), { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: -1n }, v2),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await codeOfAsync(() =>
          recoverNotes([adapter], makeSeed(), { chainId: 31337, chain: fakeChainReader(), stealthAddresses: ['bad' as Address], fromBlock: 0n }, v2),
        ),
      ).toBe('INVALID_INPUT');

      const badNote: PoolNote = {
        noteId: computeNoteId('mock-pool', 31337, '0x02', 0),
        routeId: 'mock-pool',
        chainId: 31337,
        asset: 'native',
        depositedAmount: 100n,
        depositor: D2,
        depositTx: '0x02',
        depositBlock: 1n,
        state: 'confirmed',
        adapterData: new Uint8Array([1]),
        createdAt: 3600,
      };
      const mismatchAdapter: ExternalPoolAdapter = Object.assign(Object.create(adapter) as ExternalPoolAdapter, {
        // eslint-disable-next-line @typescript-eslint/require-await
        async *recover(): AsyncIterable<PoolNote> {
          yield badNote;
        },
      });
      const rep = await recoverNotes([mismatchAdapter], makeSeed(), { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, v2);
      expect(rep.errors).toHaveLength(1);

      const nonErrAdapter: ExternalPoolAdapter = Object.assign(Object.create(adapter) as ExternalPoolAdapter, {
        // eslint-disable-next-line @typescript-eslint/require-await, require-yield
        async *recover(): AsyncIterable<PoolNote> {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw 'boom';
        },
      });
      const rep2 = await recoverNotes([nonErrAdapter], makeSeed(), { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, v2);
      expect(rep2.errors[0]?.message).toBe('scan failed');

      const lockedErrAdapter: ExternalPoolAdapter = Object.assign(Object.create(adapter) as ExternalPoolAdapter, {
        // eslint-disable-next-line @typescript-eslint/require-await, require-yield
        async *recover(): AsyncIterable<PoolNote> {
          throw new ExternalPoolError('VAULT_LOCKED', 'locked mid-scan');
        },
      });
      expect(
        await codeOfAsync(() =>
          recoverNotes([lockedErrAdapter], makeSeed(), { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, v2),
        ),
      ).toBe('VAULT_LOCKED');
    });
  });

  describe('viem-reader.ts & mock adapter/ledger hardening', () => {
    it('createViemChainReader rejects negative block bounds, malformed addresses, and rogue RPC outputs', async () => {
      let mode = 0;
      const badClient: ViemLike = {
        getCode: () => Promise.resolve('0xzz' as Hex),
        call: () => (mode === 5 ? Promise.resolve({ data: '0xzz' }) : Promise.resolve(undefined as never)),
        getBlockNumber: () => Promise.resolve(-1n),
        request: () => {
          if (mode === 0) {
            return Promise.resolve([
              { address: S1, topics: [], data: '0x', logIndex: '' as Hex, blockNumber: '0x1', transactionHash: '0x01' },
            ]);
          }
          if (mode === 1) {
            return Promise.resolve([
              { address: 'bad' as Address, topics: [], data: '0x', logIndex: '0x0', blockNumber: '0x1', transactionHash: '0x01' },
            ]);
          }
          if (mode === 2) {
            return Promise.resolve([
              { address: S1, topics: ['bad' as Hex], data: '0x', logIndex: '0x0', blockNumber: '0x1', transactionHash: '0x01' },
            ]);
          }
          if (mode === 3) return Promise.resolve(null as never);
          if (mode === 6) return Promise.resolve([]);
          return Promise.resolve([null as never]);
        },
      };
      const r = createViemChainReader(() => badClient);
      expect(await codeOfAsync(() => r.getCode(31337, 'bad' as Address))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => r.getCode(31337, S1))).toBe('STATE_UNAVAILABLE');
      expect(await codeOfAsync(() => r.call(31337, 'bad' as Address, '0x'))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => r.call(31337, S1, 'bad' as Hex))).toBe('INVALID_INPUT');
      expect(await r.call(31337, S1, '0x')).toBe('0x');
      mode = 5;
      expect(await codeOfAsync(() => r.call(31337, S1, '0x'))).toBe('STATE_UNAVAILABLE');
      expect(await codeOfAsync(() => r.getBlockNumber(31337))).toBe('STATE_UNAVAILABLE');
      expect(await codeOfAsync(() => r.getLogs(31337, { address: 'bad' as Address, fromBlock: 0n, toBlock: 1n }))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => r.getLogs(31337, { address: S1, fromBlock: -1n, toBlock: 1n }))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => r.getLogs(31337, { address: S1, topics: 'bad' as never, fromBlock: 0n, toBlock: 1n }))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => r.getLogs(31337, { address: S1, topics: new Array(1) as never, fromBlock: 0n, toBlock: 1n }))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => r.getLogs(31337, { address: S1, topics: ['bad' as Hex], fromBlock: 0n, toBlock: 1n }))).toBe('INVALID_INPUT');
      const { proxy: revokedTopics, revoke: revokeTopics } = Proxy.revocable([] as Hex[], {});
      revokeTopics();
      expect(await codeOfAsync(() => r.getLogs(31337, { address: S1, topics: revokedTopics, fromBlock: 0n, toBlock: 1n }))).toBe('INVALID_INPUT');
      mode = 6;
      expect(await r.getLogs(31337, { address: S1, topics: [null, '0x01'], fromBlock: 0n, toBlock: 1n })).toEqual([]);
      mode = 0;
      expect(await codeOfAsync(() => r.getLogs(31337, { address: S1, fromBlock: 0n, toBlock: 1n }))).toBe('STATE_UNAVAILABLE');
      mode = 1;
      expect(await codeOfAsync(() => r.getLogs(31337, { address: S1, fromBlock: 0n, toBlock: 1n }))).toBe('STATE_UNAVAILABLE');
      mode = 2;
      expect(await codeOfAsync(() => r.getLogs(31337, { address: S1, fromBlock: 0n, toBlock: 1n }))).toBe('STATE_UNAVAILABLE');
      mode = 3;
      expect(await codeOfAsync(() => r.getLogs(31337, { address: S1, fromBlock: 0n, toBlock: 1n }))).toBe('STATE_UNAVAILABLE');
      mode = 4;
      expect(await codeOfAsync(() => r.getLogs(31337, { address: S1, fromBlock: 0n, toBlock: 1n }))).toBe('STATE_UNAVAILABLE');
    });

    it('mock adapter and ledger reject NaN maxFeeBps, negative relayedExit feeBps, null decodeMockData, and truncated tx data', async () => {
      const ledger = new MockPoolLedger();
      const adapter = new MockPoolAdapter(ledger);
      const req = makeRequest({ amount: 1000n });
      expect(ledger.balanceOf(S1, 'native')).toBe(0n);
      expect(codeOfSync(() => ledger.fund(S1, 'native', -1n))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => ledger.mine(-1))).toBe('INVALID_INPUT');

      expect(await codeOfAsync(() => adapter.quoteEntry({ ...req, amount: 0n }))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => adapter.quoteEntry({ ...req, asset: 'bad' as Address }))).toBe('INVALID_INPUT');
      ledger.fund(S1, 'native', 1000n);
      expect(ledger.balanceOf(S1, 'native')).toBe(1000n);
      const q = await adapter.quoteEntry(req);
      expect(await codeOfAsync(() => adapter.prepareEntry({ ...req, amount: 0n }, q))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => adapter.prepareEntry({ ...req, asset: 'bad' as Address }, q))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => adapter.prepareEntry(req, { ...q, routeId: 'railgun' }))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => adapter.prepareEntry(req, { ...q, adapterData: { index: 'bad' } }))).toBe('INVALID_INPUT');
      const [tx] = await adapter.prepareEntry(req, q);
      expect(codeOfSync(() => ledger.execute({ ...tx!, from: 'bad' as Address }))).toBe('INVALID_INPUT');

      // Prepare direct 1-wei deposit calldata vs minDeposit
      ledger.minDeposit = 100n;
      const [tinyTx] = await adapter.prepareEntry({ ...req, amount: 1n }, { ...q, amount: 1n });
      expect(codeOfSync(() => ledger.execute(tinyTx!))).toBe('INVALID_INPUT');
      const [unfundedTx] = await adapter.prepareEntry({ ...req, amount: 5000n }, { ...q, amount: 5000n });
      expect(codeOfSync(() => ledger.execute(unfundedTx!))).toBe('INVALID_INPUT');

      const rec = ledger.execute(tx!);
      ledger.mine(5);
      const recLiked = ledger.receiptFor(rec);
      expect(
        await codeOfAsync(() =>
          adapter.recordEntry(req, q, { ...recLiked, logs: [{ ...recLiked.logs[0]!, data: 'bad' as Hex }] }),
        ),
      ).toBe('RECEIPT_INVALID');
      const note = await adapter.recordEntry(req, q, recLiked);

      expect(await codeOfAsync(() => adapter.quoteExit({ ...note, depositedAmount: 0n }, { destination: D1 }))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => adapter.quoteExit(note, { destination: 'bad' as Address }))).toBe('INVALID_INPUT');
      expect(await codeOfAsync(() => adapter.quoteExit(note, { destination: D1, maxFeeBps: NaN }))).toBe('INVALID_INPUT');
      const exitQ = await adapter.quoteExit(note, { destination: D1 });
      expect(await codeOfAsync(() => adapter.executeExit({ ...note, state: 'pending' }, exitQ, { fetch: () => Promise.reject(new Error('offline')), now: () => 0 }))).toBe('NOTE_STATE');
      expect(await codeOfAsync(() => adapter.prepareEmergencyExit({ ...note, depositor: 'bad' as Address }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => decodeMockData('not-u8' as never))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => decodeMockData(new TextEncoder().encode('null')))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => deriveMockCreds(makeSeed(), 1, 0))).toBe('CHAIN_NOT_ALLOWED');
      expect(codeOfSync(() => deriveMockCreds(makeSeed(), 31337, -1))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => ledger.execute({ ...tx!, data: '0x01' }))).toBe('INVALID_INPUT');
      expect(codeOfSync(() => ledger.relayedExit(`0x${'99'.repeat(32)}`, D1, 0))).toBe('NOTE_STATE');
      expect(codeOfSync(() => ledger.relayedExit(decodeMockData(note.adapterData).commitment, D1, -100))).toBe('INVALID_INPUT');
    });
  });
});
