import { webcrypto } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FEE_TOLERANCE_BPS,
  DEFAULT_STALE_AFTER_MS,
  DECRYPT_FAILED_MESSAGE,
  MAX_AMOUNT,
  MAX_LABEL_CODEPOINTS,
  MAX_MEMO_CODEPOINTS,
  createPresetStore,
  derivePayAgain,
  presetFromJson,
  presetToDraft,
  presetToJson,
  validateAmountRule,
  validatePreset,
  validateRecord,
  type AddressRisk,
  type AmountRule,
  type PayAgainOptions,
  type PayContext,
  type PaymentRecord,
  type Preset,
} from './index.js';
import {
  fromBase64Url,
  open,
  resolveKey,
  seal,
  toBase64Url,
  type CryptoLike,
} from './seal.js';
import { MemStorage } from './fixtures.testutil.js';

const CRYPTO = webcrypto as unknown as CryptoLike;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function intRange(r: () => number, min: number, max: number): number {
  return min + Math.floor(r() * (max - min + 1));
}

function pick<T>(r: () => number, items: readonly T[]): T {
  const v = items[intRange(r, 0, items.length - 1)];
  if (v === undefined) throw new Error('empty pick');
  return v;
}

const RISKS: readonly AddressRisk[] = ['none', 'low', 'medium', 'high', 'unknown'];
const CHAINS = ['eip155:1', 'eip155:8453', 'eip155:10', 'eip155:42161'] as const;
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-';

function randomSlug(r: () => number, maxLen: number): string {
  const n = intRange(r, 1, maxLen);
  let out = '';
  for (let i = 0; i < n; i += 1) out += ALNUM[intRange(r, 0, ALNUM.length - 1)];
  return out;
}

function randomLowerSlug(r: () => number): string {
  const letters = 'abcdefghijklmnopqrstuvwxyz';
  const body = 'abcdefghijklmnopqrstuvwxyz0123456789-';
  let out = letters[intRange(r, 0, letters.length - 1)] ?? 'a';
  const extra = intRange(r, 0, 15);
  for (let i = 0; i < extra; i += 1) out += body[intRange(r, 0, body.length - 1)];
  return out;
}

function randomAmount(r: () => number): bigint {
  const bits = intRange(r, 1, 80);
  let v = 1n;
  for (let i = 0; i < bits; i += 1) {
    v = (v << 1n) | (r() < 0.5 ? 1n : 0n);
  }
  return v < MAX_AMOUNT ? v : MAX_AMOUNT - 1n;
}

function randomRule(r: () => number): AmountRule {
  switch (intRange(r, 0, 2)) {
    case 0:
      return { kind: 'fixed', amount: randomAmount(r) };
    case 1:
      return { kind: 'ask' };
    default:
      return { kind: 'up-to', max: randomAmount(r) };
  }
}

function randomPreset(r: () => number, idx: number): Preset {
  const chain = pick(r, CHAINS);
  const asset = r() < 0.5 ? 'native' : `${chain}/erc20:0x${idx.toString(16).padStart(40, 'a')}`;
  const createdAt = intRange(r, 0, 2_000_000_000_000);
  const updatedAt = createdAt + intRange(r, 0, 1_000_000);
  return {
    id: `p_${idx}_${randomSlug(r, 10)}`,
    label: randomSlug(r, 24),
    payeeRef: `contact:${randomLowerSlug(r)}`,
    chain,
    asset,
    amountRule: randomRule(r),
    privacyProfile: randomLowerSlug(r),
    memo: r() < 0.2 ? '' : randomSlug(r, 40),
    createdAt,
    updatedAt,
  };
}

function randomRecord(r: () => number, idx: number): PaymentRecord {
  const chain = pick(r, CHAINS);
  const asset = r() < 0.5 ? 'native' : `${chain}/erc20:0x${idx.toString(16).padStart(40, 'b')}`;
  return {
    id: `r_${idx}_${randomSlug(r, 10)}`,
    payeeRef: `contact:${randomLowerSlug(r)}`,
    address: `0x${((idx + 1) >>> 0).toString(16).padStart(40, '0')}`,
    chain,
    asset,
    amount: randomAmount(r),
    fee: r() < 0.1 ? 0n : randomAmount(r) / 1000n,
    privacyProfile: randomLowerSlug(r),
    memo: r() < 0.2 ? '' : randomSlug(r, 40),
    addressRisk: pick(r, RISKS),
    paidAt: intRange(r, 0, 2_000_000_000_000),
  };
}

function randomMalformedInput(r: () => number): unknown {
  switch (intRange(r, 0, 9)) {
    case 0:
      return null;
    case 1:
      return [];
    case 2:
      return 'bad';
    case 3:
      return 12345;
    case 4:
      return { kind: 'fixed', amount: 0n };
    case 5:
      return { kind: 'fixed', amount: MAX_AMOUNT };
    case 6:
      return { id: '', label: 'x' };
    case 7:
      return { label: 'a\u202ebid', kind: 'ask' };
    case 8:
      return Object.create({ protoProp: 1 });
    default: {
      const obj: Record<string, unknown> = { id: 'p_1' };
      Object.defineProperty(obj, 'label', { get: () => 'evil', enumerable: true });
      return obj;
    }
  }
}

describe('ux-presets deterministic security fuzz suite (5,500+ cases)', () => {
  it('fuzzes validatePreset and presetToJson/presetFromJson canonical round-trip (1,500 cases)', () => {
    const r = mulberry32(0x13572468);
    for (let i = 0; i < 1500; i += 1) {
      if (i % 5 === 0) {
        const malformed = randomMalformedInput(r);
        expect(() => validatePreset(malformed)).not.toThrow();
        expect(() => presetFromJson(malformed)).not.toThrow();
        expect(() => validateAmountRule(malformed)).not.toThrow();
        expect(validatePreset(malformed).ok).toBe(false);
        expect(presetFromJson(malformed).ok).toBe(false);
        continue;
      }
      const p = randomPreset(r, i);
      const vp = validatePreset(p);
      expect(vp.ok).toBe(true);
      if (!vp.ok) continue;
      expect(vp.value).toEqual(p);
      expect(vp.value).not.toBe(p);
      const json = presetToJson(vp.value);
      const parsed = presetFromJson(json);
      expect(parsed).toEqual({ ok: true, value: p });
    }
    expect(MAX_LABEL_CODEPOINTS).toBeGreaterThan(0);
    expect(MAX_MEMO_CODEPOINTS).toBeGreaterThan(MAX_LABEL_CODEPOINTS);
  });

  it('fuzzes validateRecord across valid and adversarial shapes (1,500 cases)', () => {
    const r = mulberry32(0x24681357);
    for (let i = 0; i < 1500; i += 1) {
      if (i % 5 === 0) {
        const bad = randomMalformedInput(r);
        expect(() => validateRecord(bad)).not.toThrow();
        expect(validateRecord(bad).ok).toBe(false);
        continue;
      }
      const rec = randomRecord(r, i);
      const vr = validateRecord(rec);
      expect(vr.ok).toBe(true);
      if (vr.ok) {
        expect(vr.value).toEqual(rec);
        expect(vr.value).not.toBe(rec);
      }
    }
  });

  it('fuzzes derivePayAgain and presetToDraft review/blocking invariants (1,500 cases)', () => {
    const r = mulberry32(0x9abcdef1);
    for (let i = 0; i < 1500; i += 1) {
      const rec = randomRecord(r, i);
      const preset = randomPreset(r, i);
      const deltaMs = intRange(r, 0, DEFAULT_STALE_AFTER_MS * 2);
      const addrSame = r() < 0.5;
      const altAddr = `0x${((i + 999) >>> 0).toString(16).padStart(40, 'c')}`;
      const resolvedAddress = r() < 0.08 ? null : addrSame ? rec.address.toUpperCase() : altAddr;
      const risk = pick(r, RISKS);
      const feeNull = r() < 0.15;
      const quotedFee = feeNull ? null : rec.fee + BigInt(intRange(r, 0, 1000));
      const ctx: PayContext = {
        now: rec.paidAt + deltaMs,
        resolvedAddress,
        addressRisk: risk,
        quotedFee,
        validateAddress: (_chain, addr) => /^0x[0-9a-fA-F]{40}$/.test(addr),
        supported: () => r() >= 0.05,
      };
      const opts: PayAgainOptions = {
        feeToleranceBps: intRange(r, 0, 10_000),
        staleAfterMs: DEFAULT_STALE_AFTER_MS,
      };

      const d1 = derivePayAgain(rec, ctx, opts);
      expect(() => derivePayAgain(rec, ctx, opts)).not.toThrow();
      if (d1.ok) {
        expect(d1.value.autoSend).toBe(false);
        expect(d1.value.requiresReview).toBe(true);
        const expectBlock =
          risk === 'high' ||
          (resolvedAddress !== null && rec.address.toLowerCase() !== resolvedAddress.toLowerCase());
        if (expectBlock) expect(d1.value.blocked).toBe(true);
        if (deltaMs > DEFAULT_STALE_AFTER_MS) {
          expect(d1.value.flags.some((f) => f.code === 'record-stale')).toBe(true);
        }
        if (feeNull) {
          expect(d1.value.flags.some((f) => f.code === 'fee-unavailable')).toBe(true);
        }
      }

      const amountInput =
        preset.amountRule.kind === 'fixed'
          ? undefined
          : preset.amountRule.kind === 'ask'
            ? randomAmount(r)
            : preset.amountRule.max;
      const ctxP: PayContext = { ...ctx, now: Math.max(ctx.now, preset.updatedAt), supported: () => true };
      const d2 = presetToDraft(preset, ctxP, amountInput, { feeToleranceBps: DEFAULT_FEE_TOLERANCE_BPS });
      if (d2.ok) {
        expect(d2.value.autoSend).toBe(false);
        expect(d2.value.requiresReview).toBe(true);
        expect(d2.value.blocked).toBe(risk === 'high');
      }
    }
  });

  it('fuzzes base64url strict canonical round-trip and non-canonical rejection (1,000 cases)', () => {
    const r = mulberry32(0x42424242);
    for (let i = 0; i < 1000; i += 1) {
      const len = intRange(r, 0, 96);
      const bytes = new Uint8Array(len);
      for (let j = 0; j < len; j += 1) bytes[j] = intRange(r, 0, 255);
      const enc = toBase64Url(bytes);
      expect(fromBase64Url(enc)).toEqual(bytes);
      expect(fromBase64Url(`${enc}=`)).toBeNull();
      expect(fromBase64Url(` ${enc}`)).toBeNull();
      if (enc.length > 0 && enc.length % 4 === 1) {
        expect(fromBase64Url(enc)).toBeNull();
      }
    }
  });

  it('fuzzes seal/open uniform tamper resistance and store serialization sequences (200 cases)', async () => {
    const r = mulberry32(0x77777777);
    const keyRes = await resolveKey(new Uint8Array(32).fill(5), CRYPTO);
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;
    const wrongKeyRes = await resolveKey(new Uint8Array(32).fill(6), CRYPTO);
    expect(wrongKeyRes.ok).toBe(true);
    if (!wrongKeyRes.ok) return;

    for (let i = 0; i < 100; i += 1) {
      const pt = new Uint8Array(intRange(r, 0, 64));
      for (let j = 0; j < pt.length; j += 1) pt[j] = intRange(r, 0, 255);
      const slot = `slot_${i % 5}`;
      const blob = await seal(keyRes.value, CRYPTO, slot, pt);
      const opened = await open(keyRes.value, CRYPTO, slot, blob);
      expect(opened).toEqual({ ok: true, value: pt });

      const wrongSlot = await open(keyRes.value, CRYPTO, 'other_slot', blob);
      expect(wrongSlot).toEqual({
        ok: false,
        error: { code: 'decrypt-failed', message: DECRYPT_FAILED_MESSAGE },
      });

      const wrongKey = await open(wrongKeyRes.value, CRYPTO, slot, blob);
      expect(wrongKey).toEqual({
        ok: false,
        error: { code: 'decrypt-failed', message: DECRYPT_FAILED_MESSAGE },
      });

      const chars = [...blob];
      const flipIdx = intRange(r, 0, chars.length - 1);
      chars[flipIdx] = chars[flipIdx] === 'A' ? 'B' : 'A';
      const tampered = await open(keyRes.value, CRYPTO, slot, chars.join(''));
      expect(tampered).toEqual({
        ok: false,
        error: { code: 'decrypt-failed', message: DECRYPT_FAILED_MESSAGE },
      });
    }

    const storage = new MemStorage();
    const storeRes = await createPresetStore({ storage, key: new Uint8Array(32).fill(11), crypto: CRYPTO });
    expect(storeRes.ok).toBe(true);
    if (!storeRes.ok) return;

    const model = new Map<string, Preset>();
    for (let i = 0; i < 100; i += 1) {
      if (model.size === 0 || r() < 0.7) {
        const p = randomPreset(r, i);
        const saved = await storeRes.value.save(p);
        expect(saved).toEqual({ ok: true, value: p });
        model.set(p.id, p);
      } else {
        const targetId = pick(r, [...model.keys()]);
        const rm = await storeRes.value.remove(targetId);
        expect(rm).toEqual({ ok: true, value: true });
        model.delete(targetId);
      }
      if (i % 20 === 19) {
        const listed = await storeRes.value.list();
        expect(listed.ok).toBe(true);
        if (listed.ok) expect(listed.value.length).toBe(model.size);
      }
    }
  });
});
