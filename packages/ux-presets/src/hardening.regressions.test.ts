import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createPresetStore,
  derivePayAgain,
  DECRYPT_FAILED_MESSAGE,
  presetFromJson,
  presetToDraft,
  validateAmountRule,
  validatePreset,
  validateRecord,
  type PayAgainOptions,
  type PayContext,
  type PaymentRecord,
  type Preset,
  type PresetErrorCode,
  type PresetStoreOptions,
  type Result,
  type StorageAdapter,
} from './index.js';
import { open, resolveKey, seal, type CryptoLike } from './seal.js';

const CRYPTO = webcrypto as unknown as CryptoLike;

const BASE_PRESET: Preset = {
  id: 'preset_1',
  label: 'Coffee',
  payeeRef: 'alice',
  chain: 'eip155:1',
  asset: 'native',
  amountRule: { kind: 'fixed', amount: 1000n },
  privacyProfile: 'standard',
  memo: 'morning coffee',
  createdAt: 1_000_000,
  updatedAt: 1_000_000,
};

const BASE_RECORD: PaymentRecord = {
  id: 'rec_1',
  payeeRef: 'alice',
  address: '0x1111111111111111111111111111111111111111',
  chain: 'eip155:1',
  asset: 'native',
  amount: 1000n,
  fee: 100n,
  privacyProfile: 'standard',
  memo: 'morning coffee',
  addressRisk: 'none',
  paidAt: 1_000_000,
};

function makeContext(overrides: Partial<PayContext> = {}): PayContext {
  return {
    now: 2_000_000,
    resolvedAddress: '0x1111111111111111111111111111111111111111',
    addressRisk: 'none',
    quotedFee: 100n,
    validateAddress: (_chain, addr) => /^0x[0-9a-fA-F]{40}$/.test(addr),
    supported: () => true,
    ...overrides,
  };
}

function makeMemoryStorage(initial: string | null = null): StorageAdapter {
  let blob = initial;
  return {
    get: () => Promise.resolve(blob),
    put: (_slot, value) => {
      blob = value;
      return Promise.resolve();
    },
  };
}

function expectErr<T>(r: Result<T>, code: PresetErrorCode, exactMsg?: string): void {
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.error.code).toBe(code);
    if (exactMsg !== undefined) expect(r.error.message).toBe(exactMsg);
    else expect(r.error.message.length).toBeGreaterThan(0);
  }
}

describe('ux-presets security hardening regressions', () => {
  it('sanity: base fixtures validate', () => {
    expect(validatePreset(BASE_PRESET).ok).toBe(true);
    expect(validateRecord(BASE_RECORD).ok).toBe(true);
  });

  describe('payAgain option, timestamp, and TOCTOU hardening', () => {
    it('rejects null or non-plain PayAgainOptions cleanly without throwing', () => {
      const ctx = makeContext();
      const nullOpts = null as unknown as PayAgainOptions;
      const arrOpts = [] as unknown as PayAgainOptions;

      expectErr(derivePayAgain(BASE_RECORD, ctx, nullOpts), 'invalid-context');
      expectErr(presetToDraft(BASE_PRESET, ctx, undefined, nullOpts), 'invalid-context');
      expectErr(derivePayAgain(BASE_RECORD, ctx, arrOpts), 'invalid-context');
      expectErr(
        derivePayAgain(BASE_RECORD, ctx, { feeToleranceBps: null as unknown as number }),
        'invalid-context',
      );
      expectErr(
        presetToDraft(BASE_PRESET, ctx, undefined, { staleAfterMs: null as unknown as number }),
        'invalid-context',
      );
    });

    it('rejects unsafe integer context.now and staleAfterMs', () => {
      const unsafeCtx = makeContext({ now: Number.MAX_SAFE_INTEGER + 1 });
      expect(derivePayAgain(BASE_RECORD, unsafeCtx).ok).toBe(false);
      expect(presetToDraft(BASE_PRESET, unsafeCtx).ok).toBe(false);

      const unsafeOpts: PayAgainOptions = { staleAfterMs: Number.MAX_SAFE_INTEGER + 1 };
      expect(presetToDraft(BASE_PRESET, makeContext(), undefined, unsafeOpts).ok).toBe(false);
    });

    it('snapshots PayContext fields in a single read to block getter TOCTOU', () => {
      let addrReads = 0;
      let riskReads = 0;
      let feeReads = 0;
      let nowReads = 0;

      const evilCtx: PayContext = {
        get now() {
          nowReads += 1;
          return nowReads === 1 ? 2_000_000 : -999;
        },
        get resolvedAddress() {
          addrReads += 1;
          return addrReads === 1
            ? '0x1111111111111111111111111111111111111111'
            : '0x2222222222222222222222222222222222222222';
        },
        get addressRisk() {
          riskReads += 1;
          return riskReads === 1 ? 'none' : 'high';
        },
        get quotedFee() {
          feeReads += 1;
          return feeReads === 1 ? 100n : 999_999n;
        },
        validateAddress: (_chain, addr) => addr === '0x1111111111111111111111111111111111111111',
        supported: () => true,
      };

      const r = derivePayAgain(BASE_RECORD, evilCtx);
      expect(nowReads).toBe(1);
      expect(addrReads).toBe(1);
      expect(riskReads).toBe(1);
      expect(feeReads).toBe(1);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.value.address).toBe('0x1111111111111111111111111111111111111111');
        expect(r.value.fee).toBe(100n);
        expect(r.value.blocked).toBe(false);
        expect(r.value.flags.some((f) => f.code === 'address-risk-high')).toBe(false);
      }
    });

    it('returns invalid-context instead of throwing when a context or option getter throws', () => {
      const throwingCtx = {
        ...makeContext(),
        get resolvedAddress(): string | null {
          throw new Error('getter explosion');
        },
      } as unknown as PayContext;
      expectErr(presetToDraft(BASE_PRESET, throwingCtx), 'invalid-context');

      const throwingOpts: PayAgainOptions = {
        get feeToleranceBps(): number {
          throw new Error('opts explosion');
        },
      };
      expectErr(derivePayAgain(BASE_RECORD, makeContext(), throwingOpts), 'invalid-context');
    });
  });

  describe('validate accessor, symbol, and Proxy hardening', () => {
    it('rejects accessor getters on Preset, PaymentRecord, AmountRule, and JSON presets', () => {
      let idReads = 0;
      const presetWithGetter = {
        ...BASE_PRESET,
        get id() {
          idReads += 1;
          return idReads === 1 ? 'preset_1' : '<bad>';
        },
      };
      const vp = validatePreset(presetWithGetter);
      expect(vp.ok).toBe(false);

      let addrReads = 0;
      const recordWithGetter = {
        ...BASE_RECORD,
        get address() {
          addrReads += 1;
          return addrReads === 1 ? '0x1111111111111111111111111111111111111111' : '0xbad';
        },
      };
      const vr = validateRecord(recordWithGetter);
      expect(vr.ok).toBe(false);

      const ruleWithGetter = {
        kind: 'fixed',
        get amount() {
          return 1000n;
        },
      };
      expect(validateAmountRule(ruleWithGetter).ok).toBe(false);

      const jsonPresetWithGetter = {
        id: 'preset_1',
        label: 'Coffee',
        payeeRef: 'alice',
        chain: 'eip155:1',
        asset: 'native',
        amountRule: { kind: 'fixed', amount: '1000' },
        privacyProfile: 'standard',
        memo: 'morning',
        createdAt: 1_000_000,
        get updatedAt() {
          return 1_000_000;
        },
      };
      expect(presetFromJson(jsonPresetWithGetter).ok).toBe(false);
    });

    it('rejects throwing Proxy traps and own symbol properties safely without crashing', () => {
      const proxyTrap = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('trap proto');
          },
          ownKeys() {
            throw new Error('trap keys');
          },
        },
      );
      expect(validatePreset(proxyTrap).ok).toBe(false);
      expect(validateRecord(proxyTrap).ok).toBe(false);
      expect(presetFromJson(proxyTrap).ok).toBe(false);

      const sym = Symbol('hidden');
      const withSymbol = { ...BASE_PRESET, [sym]: 'sneaky' };
      expect(validatePreset(withSymbol).ok).toBe(false);
    });
  });

  describe('seal CryptoKey getter spoofing and argument validation', () => {
    it('rejects CryptoKey with spoofed own algorithm or usages getters', async () => {
      const wrongUsagesKey = await webcrypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt'],
      );

      Object.defineProperty(wrongUsagesKey, 'usages', {
        get: () => ['encrypt', 'decrypt'],
        configurable: true,
      });

      expectErr(await resolveKey(wrongUsagesKey, CRYPTO), 'bad-key');

      const wrongAlgKey = await webcrypto.subtle.generateKey(
        { name: 'AES-GCM', length: 128 },
        false,
        ['encrypt', 'decrypt'],
      );

      Object.defineProperty(wrongAlgKey, 'algorithm', {
        get: () => ({ name: 'AES-GCM', length: 256 }),
        configurable: true,
      });

      expectErr(await resolveKey(wrongAlgKey, CRYPTO), 'bad-key');
    });

    it('rejects null/invalid CryptoLike in resolveKey cleanly', async () => {
      const bytes = new Uint8Array(32).fill(7);
      expectErr(await resolveKey(bytes, null as unknown as CryptoLike), 'bad-key');
    });

    it('validates slot and plaintext in seal()', async () => {
      const bytes = new Uint8Array(32).fill(9);
      const rk = await resolveKey(bytes, CRYPTO);
      expect(rk.ok).toBe(true);
      if (!rk.ok) return;

      await expect(seal(rk.value, CRYPTO, '', new Uint8Array([1]))).rejects.toThrow();
      await expect(seal(rk.value, CRYPTO, 'x'.repeat(65), new Uint8Array([1]))).rejects.toThrow();
      await expect(seal(rk.value, CRYPTO, '../bad', new Uint8Array([1]))).rejects.toThrow();
      await expect(seal(rk.value, CRYPTO, 'presets', 'not-bytes' as unknown as Uint8Array)).rejects.toThrow();
      await expect(seal({} as unknown as CryptoKey, CRYPTO, 'presets', new Uint8Array([1]))).rejects.toThrow(
        'invalid encryption key',
      );
    });

    it('open returns uniform decrypt-failed even on invalid key/crypto inputs', async () => {
      const keyRes = await resolveKey(new Uint8Array(32).fill(1), CRYPTO);
      expect(keyRes.ok).toBe(true);
      if (!keyRes.ok) return;
      expectErr(
        await open(keyRes.value, null as unknown as CryptoLike, 'presets', 'AAAA'),
        'decrypt-failed',
        DECRYPT_FAILED_MESSAGE,
      );
    });
  });

  describe('store options, decoded payload, and id validation', () => {
    it('rejects null or malformed createPresetStore options without throwing', async () => {
      expectErr(await createPresetStore(null as unknown as PresetStoreOptions), 'invalid-context');

      expectErr(
        await createPresetStore({
          storage: {} as unknown as StorageAdapter,
          key: new Uint8Array(32).fill(1),
          crypto: CRYPTO,
        }),
        'invalid-context',
      );

      expectErr(
        await createPresetStore({
          storage: makeMemoryStorage(),
          key: new Uint8Array(32).fill(1),
          crypto: null as unknown as CryptoLike,
        }),
        'invalid-context',
      );

      const throwingStorage = {
        get get() {
          throw new Error('storage getter trap');
        },
        put: () => Promise.resolve(),
      } as unknown as StorageAdapter;
      expectErr(
        await createPresetStore({
          storage: throwingStorage,
          key: new Uint8Array(32).fill(1),
          crypto: CRYPTO,
        }),
        'invalid-context',
      );

      const throwingCrypto = {
        get getRandomValues() {
          throw new Error('crypto getter trap');
        },
        subtle: webcrypto.subtle,
      } as unknown as CryptoLike;
      expectErr(
        await createPresetStore({
          storage: makeMemoryStorage(),
          key: new Uint8Array(32).fill(1),
          crypto: throwingCrypto,
        }),
        'invalid-context',
      );
    });

    it('rejects non-safe-integer revision inside decrypted blob with decrypt-failed', async () => {
      const keyRes = await resolveKey(new Uint8Array(32).fill(3), CRYPTO);
      expect(keyRes.ok).toBe(true);
      if (!keyRes.ok) return;

      const badPayload = JSON.stringify({
        v: 1,
        revision: 1e20,
        presets: [],
      });
      const sealed = await seal(keyRes.value, CRYPTO, 'presets', new TextEncoder().encode(badPayload));
      const storeRes = await createPresetStore({
        storage: makeMemoryStorage(sealed),
        key: new Uint8Array(32).fill(3),
        crypto: CRYPTO,
      });
      expect(storeRes.ok).toBe(true);
      if (!storeRes.ok) return;

      expectErr(await storeRes.value.list(), 'decrypt-failed', DECRYPT_FAILED_MESSAGE);
    });

    it('fails cleanly when get() or remove() receives a non-string id and preserves locked-store decrypt-failed', async () => {
      const storeRes = await createPresetStore({
        storage: makeMemoryStorage(),
        key: new Uint8Array(32).fill(4),
        crypto: CRYPTO,
      });
      expect(storeRes.ok).toBe(true);
      if (!storeRes.ok) return;

      const g = await storeRes.value.get(123 as unknown as string);
      expect(g.ok).toBe(false);

      const rm = await storeRes.value.remove(null as unknown as string);
      expect(rm.ok).toBe(false);

      const lockedRes = await createPresetStore({
        storage: makeMemoryStorage('corrupted-or-wrong-key-blob'),
        key: new Uint8Array(32).fill(4),
        crypto: CRYPTO,
      });
      expect(lockedRes.ok).toBe(true);
      if (!lockedRes.ok) return;
      expectErr(
        await lockedRes.value.get(123 as unknown as string),
        'decrypt-failed',
        DECRYPT_FAILED_MESSAGE,
      );
    });
  });
});
