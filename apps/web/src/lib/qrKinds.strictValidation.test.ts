import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  QR_KIND_ORDER,
  QR_KINDS,
  kindForPayload,
  qrKindClass,
  type QrKind,
  type QrPayloadType,
} from './qrKinds';

/**
 * Focused GP-QR-290-FINAL qualification. Donor provenance: #290 (primitive
 * guards) and #295 (flag combinations). Neither donor branch is modified.
 */
const SEED = 2902026;
const FUZZ_CASES = 10_000;
const REPEATED_OPERATIONS = 5_000;

const expectedPayloadKinds: Readonly<Record<QrPayloadType, QrKind>> = {
  'keystore-backup': 'secret',
  'recovery-data': 'secret',
  'spend-key': 'secret',
  'invoice-link': 'shareable',
  'invoice-link-passphrase': 'shareable',
  'stealth-meta-address': 'shareable',
  'payment-request': 'shareable',
  'registry-entry': 'shareable',
  'invoice-link-with-key': 'bearer',
  settings: 'device',
  'rpc-list': 'device',
  'pinned-signers': 'device',
  receipt: 'proof',
  'payment-proof': 'proof',
  'signed-manifest': 'proof',
  fingerprint: 'proof',
};
const payloadKeys = Object.keys(expectedPayloadKinds) as QrPayloadType[];
const frameKinds = new Set<string>(QR_KIND_ORDER);

function strictError(run: () => unknown, message: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  if (!(caught instanceof TypeError) || caught.message !== message) {
    throw new Error(`Expected TypeError("${message}"), received ${String(caught)}`);
  }
}

function checkInput(raw: unknown): void {
  const payloadKind = typeof raw === 'string' && Object.prototype.hasOwnProperty.call(expectedPayloadKinds, raw)
    ? expectedPayloadKinds[raw as QrPayloadType] : undefined;
  if (payloadKind === undefined) {
    strictError(() => kindForPayload(raw as QrPayloadType), 'unknown QR payload type');
    strictError(() => kindForPayload(raw as QrPayloadType, { unverified: true }), 'unknown QR payload type');
  } else {
    if (kindForPayload(raw as QrPayloadType) !== payloadKind) throw new Error('Valid payload mapping changed');
    const flagged = payloadKind === 'secret' || payloadKind === 'bearer' ? payloadKind : 'caution';
    if (kindForPayload(raw as QrPayloadType, { unverified: true }) !== flagged) {
      throw new Error('Valid payload warning precedence changed');
    }
  }

  if (typeof raw === 'string' && frameKinds.has(raw)) {
    if (qrKindClass(raw as QrKind) !== `qr-kind-${raw}`) throw new Error('Valid frame class changed');
  } else {
    strictError(() => qrKindClass(raw as QrKind), 'unknown QR kind');
  }
}

interface FuzzInput {
  readonly raw: unknown;
  readonly hookCalls: () => number;
}

const plainInput = (raw: unknown): FuzzInput => ({ raw, hookCalls: () => 0 });
const objectInput = fc.tuple(fc.string(), fc.integer({ min: 0, max: 5 })).map(([key, variant]): FuzzInput => {
  let calls = 0;
  let raw: unknown;
  switch (variant) {
    case 0:
      raw = new String(key);
      break;
    case 1:
      raw = { toString: () => { calls++; return 'invoice-link'; } };
      break;
    case 2:
      raw = { [Symbol.toPrimitive]: () => { calls++; return 'secret'; } };
      break;
    case 3:
      raw = Object.defineProperty({}, Symbol.toPrimitive, {
        get: () => { calls++; throw new Error('coercion getter was accessed'); },
      });
      break;
    case 4:
      raw = new Proxy({}, {
        get: () => { calls++; throw new Error('proxy conversion trap was accessed'); },
      });
      break;
    default:
      raw = Object.create(null) as unknown;
  }
  return { raw, hookCalls: () => calls };
});

const samples = fc.oneof(
  fc.constantFrom(...payloadKeys, ...QR_KIND_ORDER, '__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty', 'prototype', '').map(plainInput),
  fc.string().map(plainInput),
  fc.integer().map(plainInput),
  fc.bigInt().map(plainInput),
  fc.boolean().map(plainInput),
  fc.constantFrom(null, undefined, NaN, Infinity).map(plainInput),
  fc.string().map(value => plainInput(Symbol(value))),
  fc.array(fc.string(), { maxLength: 2 }).map(plainInput),
  objectInput,
);

describe('strict QR classification donor qualification (#290 / #295)', () => {
  it('preserves all sixteen payloads under all eight flag combinations and every frame warning/print rule', () => {
    for (const [key, baseKind] of Object.entries(expectedPayloadKinds)) {
      const type = key as QrPayloadType;
      expect(kindForPayload(type)).toBe(baseKind);
      for (let mask = 0; mask < 8; mask++) {
        const flags = {
          testnet: (mask & 1) !== 0,
          unsigned: (mask & 2) !== 0,
          unverified: (mask & 4) !== 0,
        };
        expect(kindForPayload(type, flags)).toBe(
          mask === 0 || baseKind === 'secret' || baseKind === 'bearer' ? baseKind : 'caution',
        );
      }
    }
    const printByDefault: Readonly<Record<QrKind, boolean>> = {
      secret: false, shareable: true, bearer: false, device: false, proof: true, caution: false,
    };
    for (const kind of QR_KIND_ORDER) {
      expect(qrKindClass(kind)).toBe(`qr-kind-${kind}`);
      expect(QR_KINDS[kind].rules.printByDefault).toBe(printByDefault[kind]);
      expect(QR_KINDS[kind].rules.warning === null).toBe(!['secret', 'bearer', 'caution'].includes(kind));
    }
  });

  it('rejects throwing getters and stateful coercion without touching conversion hooks', () => {
    for (const type of ['invoice-link', 'secret'] as const) {
      let hooks = 0;
      const changing = {
        [Symbol.toPrimitive]: () => { hooks++; return hooks % 2 ? type : 'unknown'; },
      };
      const throwing = Object.defineProperty({}, Symbol.toPrimitive, {
        get: () => { hooks++; throw new Error('unexpected getter'); },
      });
      checkInput(changing);
      checkInput(throwing);
      expect(hooks).toBe(0);
    }
  });

  it('runs exactly 10000 reproducible, shrinkable fuzz cases without accidental coercion', () => {
    const details = fc.check(fc.property(samples, sample => {
      checkInput(sample.raw);
      if (sample.hookCalls() !== 0) throw new Error('Invalid input invoked a conversion hook');
    }), { seed: SEED, numRuns: FUZZ_CASES, verbose: 2 });
    console.info(`GP-QR-290 fuzz seed=${SEED} runs=${details.numRuns} shrinks=${details.numShrinks} failed=${details.failed}`);
    if (details.failed) {
      throw new Error(`GP-QR-290 seed=${SEED} path=${details.counterexamplePath} minimal=${fc.stringify(details.counterexample)}`);
    }
    expect(details.numRuns).toBe(FUZZ_CASES);
  });

  it('survives 5000 bounded repeated stateful attempts without reclassification', () => {
    let count = 0;
    for (let i = 0; i < REPEATED_OPERATIONS; i++) {
      let hooks = 0;
      const raw = { [Symbol.toPrimitive]: () => { hooks++; return i % 2 ? 'secret' : 'invoice-link'; } };
      if (i % 2 === 0) {
        strictError(() => kindForPayload(raw as unknown as QrPayloadType, { unverified: true }), 'unknown QR payload type');
      } else {
        strictError(() => qrKindClass(raw as unknown as QrKind), 'unknown QR kind');
      }
      if (hooks !== 0) throw new Error(`Iteration ${i} invoked a conversion hook`);
      count++;
    }
    console.info(`GP-QR-290 stress operations=${count}`);
    expect(count).toBe(REPEATED_OPERATIONS);
  });
});
