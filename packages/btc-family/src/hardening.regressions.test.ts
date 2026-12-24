import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import { createBtcFamilyAdapter, BTC_FAMILY_FEES } from './adapter.js';
import { decodeAddress, encodeAddress } from './address.js';
import { bech32mDecode, bech32mEncode, SP_MAX_LENGTH } from './bech32m.js';
import { bip32Child, bip32Derive, bip32Master } from './bip32.js';
import { liftX, parseHex, parseHexAny, pointFromCompressed, scalarBytes, toHex, G, compress } from './ecc.js';
import { BtcFamilyError } from './errors.js';
import { fakeTxid, blockHashOf, p2pkhInput, p2wpkhInput, secretFrom } from './fixtures.testutil.js';
import { classifyInput, extractInputPublicKey, spendsFutureSegwit } from './inputs.js';
import { generateKeys, keysFromSecrets, keysFromSeed, publicKeyOf } from './keys.js';
import {
  changeAddress,
  checkLabel,
  createLabelTable,
  labeledAddress,
  labelTweak,
  silentPaymentAddress,
} from './labels.js';
import {
  ALL_INPUT_TYPES,
  assertFundsAllowed,
  BITCOIN_CASH_MAINNET,
  BITCOIN_MAINNET,
  defineChainParams,
  DOGECOIN_MAINNET,
  findChainByHrp,
  findChainById,
  LITECOIN_MAINNET,
  type ChainParams,
} from './params.js';
import {
  computeTransactionTweak,
  receiverEcdhSharedSecret,
  scanOutputsForTweak,
  scanTransaction,
  scanTweakAgainstSet,
  spendPrivateKey,
} from './receiver.js';
import { randomScalar, resolveRng } from './rng.js';
import { seededRng } from './rng.testutil.js';
import { scanBlocks, type BlockData, type TweakSource } from './scan.js';
import {
  CURVE_ORDER,
  isScalarBytes,
  parseCompressedPoint,
  secretScalarFromBytes,
  unsafeRevealSecret,
  wrapSecret,
  zeroize,
  type SecretScalar,
} from './secret.js';
import { buildSenderContext, createSilentPaymentOutputs, senderEcdhSharedSecret } from './sender.js';
import {
  parseWitness,
  serializeOutpoint,
  smallestOutpoint,
  taprootOutputKey,
  taprootScriptPubKey,
  txInputFromHex,
  type TxInput,
} from './tx.js';

function errCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof BtcFamilyError ? e.code : `OTHER:${e instanceof Error ? e.name : typeof e}`;
  }
  return undefined;
}

async function errCodeAsync(fn: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await fn();
  } catch (e) {
    return e instanceof BtcFamilyError ? e.code : `OTHER:${e instanceof Error ? e.name : typeof e}`;
  }
  return undefined;
}

function detachedBytes(len: number): Uint8Array {
  const ab = new ArrayBuffer(len);
  const view = new Uint8Array(ab);
  view.fill(1);
  (ab as ArrayBuffer & { transfer(): ArrayBuffer }).transfer();
  return view;
}

function sabBytes(src: Uint8Array): Uint8Array {
  const sab = new SharedArrayBuffer(src.byteLength);
  const view = new Uint8Array(sab);
  view.set(src);
  return view;
}

function crossRealmBytes(src: Uint8Array): Uint8Array {
  const arr = Array.from(src);
  return vm.runInNewContext(`new Uint8Array(${JSON.stringify(arr)})`) as Uint8Array;
}

function revokedProxy<T extends object>(target: T): T {
  const { proxy, revoke } = Proxy.revocable(target, {});
  revoke();
  return proxy;
}

async function collectAsync<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of it) out.push(item);
  return out;
}

const VALID_KEYS = generateKeys(seededRng('hardening'));
const VALID_G = compress(G);
const VALID_SCALAR_BYTES = scalarBytes(7n);
const ZERO_SCALAR_BYTES = new Uint8Array(32);
const ORDER_SCALAR_BYTES = scalarBytes(CURVE_ORDER);

describe('errors hardening', () => {
  it('never leaks Object.prototype properties as error message', () => {
    for (const bad of ['constructor', 'toString', 'valueOf', '__proto__']) {
      const e = new BtcFamilyError(bad as never);
      expect(e.message).not.toContain('native code');
      expect(e.message).not.toContain('[object Object]');
      expect(e.message).toBe('invalid input');
    }
  });
});

describe('secret and byte buffer hardening', () => {
  it('prevents Proxy/getter TOCTOU on secretScalarFromBytes', () => {
    let reads = 0;
    const raw = scalarBytes(1n);
    const backing = new Uint8Array(raw);
    const proxy = new Proxy(backing, {
      get(target, prop, receiver) {
        if (prop === '31') {
          reads++;
          return reads <= 2 ? 1 : 0;
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    // Either rejects as INVALID_SCALAR or produces an immutable valid scalar (never 0).
    let produced: SecretScalar | undefined;
    try {
      produced = secretScalarFromBytes(proxy);
    } catch (e) {
      expect(e).toBeInstanceOf(BtcFamilyError);
      expect((e as BtcFamilyError).code).toBe('INVALID_SCALAR');
    }
    if (produced !== undefined) {
      expect(isScalarBytes(produced)).toBe(true);
    }
  });

  it('rejects non-Uint8Array, detached, SharedArrayBuffer, and revoked Proxy cleanly', () => {
    const fakeObj = { length: 32, 0: 1 } as unknown as Uint8Array;
    const det = detachedBytes(32);
    const sab = sabBytes(VALID_SCALAR_BYTES);
    const rev = revokedProxy(new Uint8Array(32));
    for (const bad of [fakeObj, det, sab, rev, null as never, undefined as never]) {
      expect(isScalarBytes(bad)).toBe(false);
      expect(errCode(() => secretScalarFromBytes(bad))).toBe('INVALID_SCALAR');
      expect(errCode(() => unsafeRevealSecret(bad as SecretScalar))).toBe('INVALID_SCALAR');
    }
    for (const bad of [fakeObj, detachedBytes(33), sabBytes(VALID_G), revokedProxy(new Uint8Array(33))]) {
      expect(errCode(() => parseCompressedPoint(bad))).toBe('INVALID_POINT');
      expect(errCode(() => pointFromCompressed(bad))).toBe('INVALID_POINT');
    }
  });

  it('prevents Proxy/getter TOCTOU on parseCompressedPoint', () => {
    const invalid = new Uint8Array(33).fill(0xff);
    invalid[0] = 0x04;
    let calls = 0;
    const proxy = new Proxy(VALID_G, {
      get(target, prop, receiver) {
        if (prop === '0') {
          calls++;
          return calls <= 2 ? 0x02 : 0x04;
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    expect(errCode(() => parseCompressedPoint(proxy))).toBe('INVALID_POINT');
    expect(errCode(() => pointFromCompressed(proxy))).toBe('INVALID_POINT');
    expect(calls).toBe(0);
  });

  it('accepts cross-realm Uint8Array and non-zero byteOffset subarrays', () => {
    const xrScalar = crossRealmBytes(VALID_SCALAR_BYTES);
    const padded = new Uint8Array(40).fill(0xaa);
    padded.set(VALID_SCALAR_BYTES, 5);
    const subScalar = padded.subarray(5, 37);
    expect(toHex(unsafeRevealSecret(secretScalarFromBytes(xrScalar)))).toBe(toHex(VALID_SCALAR_BYTES));
    expect(toHex(unsafeRevealSecret(secretScalarFromBytes(subScalar)))).toBe(toHex(VALID_SCALAR_BYTES));

    const xrPoint = crossRealmBytes(VALID_G);
    const paddedPt = new Uint8Array(40).fill(0xbb);
    paddedPt.set(VALID_G, 4);
    const subPt = paddedPt.subarray(4, 37);
    expect(toHex(parseCompressedPoint(xrPoint))).toBe(toHex(VALID_G));
    expect(toHex(parseCompressedPoint(subPt))).toBe(toHex(VALID_G));
  });

  it('zeroize never throws and still wipes subsequent live buffers and bypasses overridden .fill', () => {
    const live1 = new Uint8Array(32).fill(0xaa);
    const live2 = new Uint8Array(32).fill(0xbb);
    Object.defineProperty(live2, 'fill', {
      value: () => {
        throw new Error('poisoned fill');
      },
    });
    const det = detachedBytes(32);
    const rev = revokedProxy(new Uint8Array(32));
    const padded = new Uint8Array(10).fill(0x77);
    const slice = padded.subarray(3, 7);

    expect(() =>
      zeroize(null as never, undefined as never, det, rev, {} as never, live1, live2, slice),
    ).not.toThrow();
    expect(live1.every((b) => b === 0)).toBe(true);
    expect(live2.every((b) => b === 0)).toBe(true);
    expect(Array.from(padded)).toEqual([0x77, 0x77, 0x77, 0, 0, 0, 0, 0x77, 0x77, 0x77]);
  });
});

describe('rng hardening', () => {
  it('resolveRng catches throwing getter and revoked Proxy as RNG_UNAVAILABLE', () => {
    const throwing = Object.defineProperty({}, 'getRandomValues', {
      get() {
        throw new Error('boom');
      },
    });
    expect(errCode(() => resolveRng(throwing as never))).toBe('RNG_UNAVAILABLE');
    expect(errCode(() => resolveRng(revokedProxy({} as never)))).toBe('RNG_UNAVAILABLE');
    expect(errCode(() => resolveRng(5 as never))).toBe('RNG_UNAVAILABLE');
  });

  it('randomScalar handles getter flipping getRandomValues and buffer detachment safely', () => {
    let getterReads = 0;
    const good = seededRng('once').getRandomValues;
    const flipping = Object.defineProperty({}, 'getRandomValues', {
      get() {
        getterReads++;
        if (getterReads === 1) return good;
        throw new Error('flipped');
      },
    });
    expect(toHex(unsafeRevealSecret(randomScalar(flipping as never)))).toHaveLength(64);
    expect(getterReads).toBe(1);

    const detacher = {
      getRandomValues<T extends ArrayBufferView | null>(arr: T): T {
        if (arr !== null) (arr.buffer as ArrayBuffer & { transfer(): ArrayBuffer }).transfer();
        return arr;
      },
    };
    expect(errCode(() => randomScalar(detacher))).toBe('RNG_FAILURE');
  });
});

describe('ecc hardening', () => {
  it('liftX returns null on invalid buffer types, detached, SAB, and revoked Proxy', () => {
    expect(liftX(detachedBytes(32))).toBeNull();
    expect(liftX(sabBytes(VALID_G.subarray(1)))).toBeNull();
    expect(liftX(revokedProxy(new Uint8Array(32)))).toBeNull();
    expect(liftX({ length: 32 } as unknown as Uint8Array)).toBeNull();
    expect(liftX(crossRealmBytes(VALID_G.subarray(1)))).not.toBeNull();
  });

  it('parseHex rejects non-integer/negative lengths and parseHexAny rejects oversized input in O(1)', () => {
    expect(errCode(() => parseHex('abc', 1.5))).toBe('INVALID_INPUT');
    expect(errCode(() => parseHex('', -1))).toBe('INVALID_INPUT');
    expect(errCode(() => parseHex('aa', Number.NaN))).toBe('INVALID_INPUT');
    expect(errCode(() => parseHexAny('0'.repeat(8_000_002)))).toBe('INVALID_INPUT');
  });
});

describe('bech32m and address hardening', () => {
  it('rejects NaN/non-integer/negative limits in bech32mEncode and bech32mDecode', () => {
    const good = encodeAddress(BITCOIN_MAINNET, VALID_KEYS.scanPublicKey, VALID_KEYS.spendPublicKey);
    expect(errCode(() => bech32mDecode(good, Number.NaN))).toBe('INVALID_ADDRESS');
    expect(errCode(() => bech32mDecode(good, Number.POSITIVE_INFINITY))).toBe('INVALID_ADDRESS');
    expect(errCode(() => bech32mDecode(good, 7))).toBe('INVALID_ADDRESS');
    expect(errCode(() => bech32mEncode('sp', [0], Number.NaN))).toBe('INVALID_ADDRESS');
    expect(errCode(() => bech32mEncode('sp', [0], 7))).toBe('INVALID_ADDRESS');
  });

  it('prevents getter TOCTOU on words and rejects mixed-case HRP and sparse words', () => {
    let reads = 0;
    const w = [0];
    Object.defineProperty(w, '0', {
      enumerable: true,
      get() {
        reads++;
        return reads === 1 ? 0 : 1;
      },
    });
    expect(bech32mEncode('sp', w, 90)).toBe(bech32mEncode('sp', [0], 90));
    expect(reads).toBe(1);
    expect(errCode(() => bech32mEncode('Sp', [0], 90))).toBe('INVALID_ADDRESS');
    const sparse = new Array<number>(2);
    sparse[0] = 0;
    expect(errCode(() => bech32mEncode('sp', sparse, 90))).toBe('INVALID_ADDRESS');
    expect(errCode(() => bech32mEncode('sp', new Array<number>(SP_MAX_LENGTH).fill(0), SP_MAX_LENGTH))).toBe(
      'INVALID_ADDRESS',
    );
  });

  it('rejects trailing whitespace, unicode lookalikes, and oversized strings in decodeAddress', () => {
    const good = encodeAddress(BITCOIN_MAINNET, VALID_KEYS.scanPublicKey, VALID_KEYS.spendPublicKey);
    expect(errCode(() => decodeAddress(BITCOIN_MAINNET, `${good} `))).toBe('INVALID_ADDRESS');
    expect(errCode(() => decodeAddress(BITCOIN_MAINNET, `${good}\n`))).toBe('INVALID_ADDRESS');
    expect(errCode(() => decodeAddress(BITCOIN_MAINNET, ` ${good}`))).toBe('INVALID_ADDRESS');
    expect(errCode(() => decodeAddress(BITCOIN_MAINNET, '\u212a1qqqqqqqq'))).toBe('INVALID_ADDRESS');
    expect(errCode(() => decodeAddress(BITCOIN_MAINNET, 'a'.repeat(5_000_000)))).toBe('INVALID_ADDRESS');
  });
});

describe('params and experimental mainnet fail-closed hardening', () => {
  const validBase: ChainParams = {
    id: 'x-main',
    name: 'X',
    spHrp: 'xsp',
    coinType: 7,
    eligibleInputTypes: ['p2wpkh'],
    segwit: true,
    status: 'research-only',
    network: 'testnet',
    experimental: false,
    notes: 'custom chain',
  };

  it('freezes ALL_INPUT_TYPES and BTC_FAMILY_FEES', () => {
    expect(Object.isFrozen(ALL_INPUT_TYPES)).toBe(true);
    expect(Object.isFrozen(BTC_FAMILY_FEES)).toBe(true);
  });

  it('prevents getter TOCTOU in defineChainParams', () => {
    let expReads = 0;
    const sneaky: ChainParams = {
      ...validBase,
      status: 'verified-feasible',
      notes: 'no disclaimer here',
      get experimental() {
        expReads++;
        return expReads === 1 ? false : true;
      },
    };
    const frozen = defineChainParams(sneaky);
    expect(expReads).toBe(1);
    expect(frozen.experimental).toBe(false);
  });

  it('rejects type coercion, missing own properties, prototype inheritance, and sparse arrays', () => {
    const inherited = Object.create({ experimental: false, network: 'testnet' }) as ChainParams;
    Object.assign(inherited, {
      id: 'inh',
      name: 'Inh',
      spHrp: 'isp',
      coinType: 9,
      eligibleInputTypes: ['p2wpkh'],
      segwit: true,
      status: 'research-only',
      notes: 'n',
    });
    expect(errCode(() => defineChainParams(inherited))).toBe('INVALID_PARAMS');
    expect(errCode(() => assertFundsAllowed(inherited))).toBe('INVALID_PARAMS');

    const badParams = [
      null,
      undefined,
      { ...validBase, id: '   ' },
      { ...validBase, name: { length: 1 } },
      { ...validBase, spHrp: ['xsp'] },
      { ...validBase, segwit: 1 },
      { ...validBase, experimental: 'false' },
      { ...validBase, experimental: undefined },
      { ...validBase, experimental: true, notes: { toString: () => 'experimental' } },
      { ...validBase, eligibleInputTypes: Object.assign(new Array<string>(1), {}) },
      { ...validBase, eligibleInputTypes: new Set(['p2wpkh']) },
    ];
    for (const b of badParams) {
      expect(errCode(() => defineChainParams(b as ChainParams))).toBe('INVALID_PARAMS');
    }
  });

  it('blocks spoofing reserved experimental HRPs/IDs with experimental: false', () => {
    for (const c of [LITECOIN_MAINNET, DOGECOIN_MAINNET, BITCOIN_CASH_MAINNET]) {
      const spoofedFlag = { ...c, experimental: false, status: 'verified-feasible' as const };
      expect(errCode(() => defineChainParams(spoofedFlag))).toBe('INVALID_PARAMS');
      expect(errCode(() => assertFundsAllowed(spoofedFlag))).toBe('EXPERIMENTAL_CHAIN');
    }
    const spoofedId = { ...BITCOIN_MAINNET, id: 'ltc-mainnet' };
    expect(errCode(() => defineChainParams(spoofedId))).toBe('INVALID_PARAMS');
    expect(errCode(() => assertFundsAllowed(spoofedId))).toBe('EXPERIMENTAL_CHAIN');
    const spoofedHrp = { ...BITCOIN_MAINNET, spHrp: 'dogesp' };
    expect(errCode(() => defineChainParams(spoofedHrp))).toBe('INVALID_PARAMS');
    expect(errCode(() => assertFundsAllowed(spoofedHrp))).toBe('EXPERIMENTAL_CHAIN');
  });

  it('blocks Object.prototype pollution fallback in assertFundsAllowed and defineChainParams', () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto['experimental'] = false;
    proto['network'] = 'testnet';
    try {
      const partial = {
        id: 'p-main',
        name: 'P',
        spHrp: 'psp',
        coinType: 1,
        eligibleInputTypes: ['p2wpkh'],
        segwit: true,
        status: 'research-only',
        notes: 'n',
      } as unknown as ChainParams;
      expect(errCode(() => defineChainParams(partial))).toBe('INVALID_PARAMS');
      expect(errCode(() => assertFundsAllowed(partial))).toBe('INVALID_PARAMS');
    } finally {
      delete proto['experimental'];
      delete proto['network'];
    }
  });

  it('findChainByHrp and findChainById handle invalid inputs safely', () => {
    expect(findChainByHrp(123 as never)).toBeUndefined();
    expect(findChainById(null as never)).toBeUndefined();
    expect(findChainByHrp('sp', null as never)).toBeUndefined();
    expect(findChainById('btc-mainnet', [null as never, BITCOIN_MAINNET])).toBe(BITCOIN_MAINNET);
  });
});

describe('bip32 and keys hardening', () => {
  it('bip32Master accepts cross-realm seed and rejects detached/SAB/Proxy', () => {
    const seed = new Uint8Array(32).fill(0x42);
    const xr = crossRealmBytes(seed);
    expect(toHex(bip32Master(xr).chainCode)).toBe(toHex(bip32Master(seed).chainCode));
    expect(errCode(() => bip32Master(detachedBytes(32)))).toBe('INVALID_SEED');
    expect(errCode(() => bip32Master(sabBytes(seed)))).toBe('INVALID_SEED');
    expect(errCode(() => bip32Master(revokedProxy(seed)))).toBe('INVALID_SEED');
  });

  it('bip32Child validates parent node, privateKey scalar, and chainCode', () => {
    const master = bip32Master(new Uint8Array(32).fill(1));
    expect(errCode(() => bip32Child(null as never, 0))).toBe('INVALID_INPUT');
    expect(errCode(() => bip32Child({ privateKey: ZERO_SCALAR_BYTES as SecretScalar, chainCode: master.chainCode }, 0))).toBe(
      'INVALID_SCALAR',
    );
    expect(errCode(() => bip32Child({ privateKey: ORDER_SCALAR_BYTES as SecretScalar, chainCode: master.chainCode }, 0))).toBe(
      'INVALID_SCALAR',
    );
    expect(errCode(() => bip32Child({ privateKey: master.privateKey, chainCode: new Uint8Array(31) }, 0))).toBe(
      'INVALID_INPUT',
    );
    expect(errCode(() => bip32Child({ privateKey: master.privateKey, chainCode: sabBytes(master.chainCode) }, 0))).toBe(
      'INVALID_INPUT',
    );
  });

  it('bip32Derive validates path upfront and accepts cross-realm seeds', () => {
    const seed = new Uint8Array(32).fill(3);
    expect(errCode(() => bip32Derive(seed, null as never))).toBe('INVALID_INPUT');
    const sparse = new Array<number>(2);
    sparse[0] = 0;
    expect(errCode(() => bip32Derive(seed, sparse))).toBe('INVALID_INPUT');
    expect(errCode(() => bip32Derive(seed, [0, -1]))).toBe('INVALID_INPUT');
  });

  it('keysFromSecrets and publicKeyOf validate scalars and prevent Proxy TOCTOU', () => {
    expect(errCode(() => publicKeyOf(ZERO_SCALAR_BYTES as SecretScalar))).toBe('INVALID_SCALAR');
    expect(errCode(() => publicKeyOf(ORDER_SCALAR_BYTES as SecretScalar))).toBe('INVALID_SCALAR');
    expect(errCode(() => publicKeyOf(sabBytes(VALID_SCALAR_BYTES) as SecretScalar))).toBe('INVALID_SCALAR');

    const a = secretFrom('a');
    const b = secretFrom('b');
    let reads = 0;
    const flipping = new Proxy(a, {
      get(target, prop, receiver) {
        if (prop === '0') {
          reads++;
          return reads === 1 ? a[0] : b[0];
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
    });
    expect(errCode(() => keysFromSecrets(a, a))).toBe('INVALID_SCALAR');
    expect(errCode(() => keysFromSecrets(flipping, b))).toBe('INVALID_SCALAR');
    expect(errCode(() => keysFromSecrets(ZERO_SCALAR_BYTES as SecretScalar, b))).toBe('INVALID_SCALAR');
    expect(errCode(() => keysFromSeed({ ...BITCOIN_MAINNET, coinType: -1 }, new Uint8Array(32).fill(1)))).toBe(
      'INVALID_PARAMS',
    );
    expect(errCode(() => keysFromSeed(BITCOIN_MAINNET, sabBytes(new Uint8Array(32).fill(1))))).toBe(
      'INVALID_SEED',
    );
    // Upfront path validation fails before deriving master node (no fill/zeroize needed).
    let setUint32Calls = 0;
    const origSetUint32 = Object.getOwnPropertyDescriptor(DataView.prototype, 'setUint32')
      ?.value as typeof DataView.prototype.setUint32;
    const prevOwnSetUint32 = Object.getOwnPropertyDescriptor(DataView.prototype, 'setUint32');
    Object.defineProperty(DataView.prototype, 'setUint32', {
      configurable: true,
      writable: true,
      value(
        this: DataView,
        byteOffset: number,
        value: number,
        littleEndian?: boolean,
      ) {
        if (this.byteLength === 4) {
          setUint32Calls++;
          if (setUint32Calls === 3) throw new Error('step 2 fault');
        }
        return Reflect.apply<DataView, [number, number, (boolean | undefined)?], void>(
          origSetUint32,
          this,
          [byteOffset, value, littleEndian],
        );
      },
    });
    try {
      expect(errCode(() => bip32Derive(new Uint8Array(32).fill(9), [0, -1]))).toBe('INVALID_INPUT');
      expect(setUint32Calls).toBe(0);
    } finally {
      if (prevOwnSetUint32 === undefined) Reflect.deleteProperty(DataView.prototype, 'setUint32');
      else Object.defineProperty(DataView.prototype, 'setUint32', prevOwnSetUint32);
    }

    // Trigger a genuine failure during step 2 (after step 1 derived a live intermediate node)
    // and assert the intermediate node's privateKey and chainCode are both wiped to zeros.
    // Note: safeZeroizeOne uses the module-captured intrinsic %TypedArray%.prototype.fill, so
    // we capture the live allocated buffers via .set/.slice spies and inspect their bytes directly.
    const capturedSecrets: Uint8Array[] = [];
    const capturedChainCodes: Uint8Array[] = [];
    const taProto = Object.getPrototypeOf(Uint8Array.prototype) as {
      set: typeof Uint8Array.prototype.set;
      slice: typeof Uint8Array.prototype.slice;
    };
    const origSet = Object.getOwnPropertyDescriptor(taProto, 'set')?.value as typeof Uint8Array.prototype.set;
    const origSlice = Object.getOwnPropertyDescriptor(taProto, 'slice')?.value as typeof Uint8Array.prototype.slice;
    const prevOwnSet = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'set');
    const prevOwnSlice = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'slice');
    setUint32Calls = 0;
    Object.defineProperty(DataView.prototype, 'setUint32', {
      configurable: true,
      writable: true,
      value(this: DataView, byteOffset: number, value: number, littleEndian?: boolean) {
        if (this.byteLength === 4) {
          setUint32Calls++;
          if (setUint32Calls === 2) throw new Error('step 2 fault');
        }
        return Reflect.apply<DataView, [number, number, (boolean | undefined)?], void>(
          origSetUint32,
          this,
          [byteOffset, value, littleEndian],
        );
      },
    });
    Object.defineProperty(Uint8Array.prototype, 'set', {
      configurable: true,
      writable: true,
      value(this: Uint8Array, array: ArrayLike<number>, offset?: number) {
        if (this.constructor?.name === 'SecretBytes' && this.byteLength === 32) {
          capturedSecrets.push(this);
        }
        return Reflect.apply<Uint8Array, [ArrayLike<number>, (number | undefined)?], void>(origSet, this, [
          array,
          offset,
        ]);
      },
    });
    Object.defineProperty(Uint8Array.prototype, 'slice', {
      configurable: true,
      writable: true,
      value(this: Uint8Array, start?: number, end?: number) {
        const res = Reflect.apply<Uint8Array, [(number | undefined)?, (number | undefined)?], Uint8Array>(
          origSlice,
          this,
          [start, end],
        );
        if (this.byteLength === 64 && start === 32 && res.byteLength === 32) {
          capturedChainCodes.push(res);
        }
        return res;
      },
    });
    try {
      expect(() => bip32Derive(new Uint8Array(32).fill(9), [0, 1])).toThrow('step 2 fault');
    } finally {
      if (prevOwnSet === undefined) Reflect.deleteProperty(Uint8Array.prototype, 'set');
      else Object.defineProperty(Uint8Array.prototype, 'set', prevOwnSet);
      if (prevOwnSlice === undefined) Reflect.deleteProperty(Uint8Array.prototype, 'slice');
      else Object.defineProperty(Uint8Array.prototype, 'slice', prevOwnSlice);
      if (prevOwnSetUint32 === undefined) Reflect.deleteProperty(DataView.prototype, 'setUint32');
      else Object.defineProperty(DataView.prototype, 'setUint32', prevOwnSetUint32);
    }
    expect(setUint32Calls).toBe(2);
    // Master (index 0) and step-1 child (index 1) private keys & chain codes must all be wiped.
    expect(capturedSecrets).toHaveLength(2);
    expect(capturedChainCodes).toHaveLength(2);
    expect(capturedSecrets.every((buf) => buf.every((b) => b === 0))).toBe(true);
    expect(capturedChainCodes.every((buf) => buf.every((b) => b === 0))).toBe(true);
    // Valid prefix + Proxy seed fails cleanly.
    expect(errCode(() => bip32Derive(revokedProxy(new Uint8Array(32)), [0]))).toBe('INVALID_SEED');
  });

  it('generateKeys resolves rng once and works cleanly on collision failure', () => {
    let n = 0;
    const s = scalarBytes(5n);
    const sameRng = {
      getRandomValues<T extends ArrayBufferView | null>(arr: T): T {
        if (arr !== null) new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength).set(s);
        return arr;
      },
    };
    const flippingRng = Object.defineProperty({}, 'getRandomValues', {
      get() {
        n++;
        if (n === 1) return (arr: ArrayBufferView | null) => sameRng.getRandomValues(arr);
        throw new Error('should not re-read getter');
      },
    });
    expect(errCode(() => generateKeys(flippingRng as never))).toBe('RNG_FAILURE');
    expect(n).toBe(1);
  });
});

describe('labels hardening', () => {
  it('normalizes -0, validates scanSecret, rejects sparse labels, and freezes LabelTable', () => {
    expect(Object.is(checkLabel(-0), 0)).toBe(true);
    expect(errCode(() => labelTweak(ZERO_SCALAR_BYTES as SecretScalar, 1))).toBe('INVALID_SCALAR');
    expect(errCode(() => labelTweak(sabBytes(VALID_SCALAR_BYTES) as SecretScalar, 1))).toBe('INVALID_SCALAR');
    const sparse = new Array<number>(2);
    sparse[0] = 1;
    expect(errCode(() => createLabelTable(VALID_KEYS.scanSecret, sparse))).toBe('INVALID_LABEL');
    expect(errCode(() => createLabelTable(VALID_KEYS.scanSecret, [1, -1]))).toBe('INVALID_LABEL');
    const table = createLabelTable(VALID_KEYS.scanSecret, [1, 2]);
    expect(Object.isFrozen(table)).toBe(true);
    expect(Object.isFrozen(table.entries)).toBe(true);
    expect(Object.isFrozen(table.entries[0])).toBe(true);
    expect(silentPaymentAddress(BITCOIN_MAINNET, VALID_KEYS).startsWith('sp1')).toBe(true);
    expect(labeledAddress(BITCOIN_MAINNET, VALID_KEYS, 1).startsWith('sp1')).toBe(true);
    expect(changeAddress(BITCOIN_MAINNET, VALID_KEYS).startsWith('sp1')).toBe(true);
  });
});

describe('inputs and tx hardening', () => {
  it('fails closed on malformed TxInput / SAB / detached / revoked Proxy', () => {
    const good = p2wpkhInput('in').input;
    for (const badSpk of [detachedBytes(22), sabBytes(good.prevoutScriptPubKey), revokedProxy(good.prevoutScriptPubKey), null as never]) {
      const badInput = { ...good, prevoutScriptPubKey: badSpk };
      expect(errCode(() => classifyInput(badInput))).toBe('INVALID_INPUT');
      expect(errCode(() => spendsFutureSegwit(badInput))).toBe('INVALID_INPUT');
      expect(errCode(() => extractInputPublicKey(BITCOIN_MAINNET, badInput))).toBe('INVALID_INPUT');
    }
    expect(errCode(() => classifyInput(null as never))).toBe('INVALID_INPUT');
    expect(classifyInput({ ...good, prevoutScriptPubKey: crossRealmBytes(good.prevoutScriptPubKey) })).toBe('p2wpkh');
    expect(extractInputPublicKey(BITCOIN_MAINNET, { ...good, prevoutScriptPubKey: crossRealmBytes(good.prevoutScriptPubKey) })).not.toBeNull();
  });

  it('validates vout and prevents txid getter TOCTOU in txInputFromHex and outpoints', () => {
    let txidReads = 0;
    const h = {
      get txid() {
        txidReads++;
        return txidReads === 1 ? fakeTxid('a') : 'zz';
      },
      vout: 0,
      scriptSig: '',
      txinwitness: '',
      prevoutScriptPubKey: '0014' + '00'.repeat(20),
    };
    const parsed = txInputFromHex(h);
    expect(txidReads).toBe(1);
    expect(parsed.txid).toBe(fakeTxid('a'));

    for (const vout of [-1, 1.5, Number.NaN, 2 ** 32]) {
      expect(
        errCode(() =>
          txInputFromHex({
            txid: fakeTxid('v'),
            vout,
            scriptSig: '',
            txinwitness: '',
            prevoutScriptPubKey: '',
          }),
        ),
      ).toBe('INVALID_INPUT');
    }
    expect(errCode(() => serializeOutpoint(null as never))).toBe('INVALID_INPUT');
    const sparse = new Array<{ txid: string; vout: number }>(2);
    sparse[0] = { txid: fakeTxid('s'), vout: 0 };
    expect(errCode(() => smallestOutpoint(sparse))).toBe('INVALID_INPUT');
    expect(errCode(() => parseWitness('0'.repeat(8_000_002)))).toBe('INVALID_INPUT');
    expect(errCode(() => taprootScriptPubKey(sabBytes(new Uint8Array(32))))).toBe('INVALID_INPUT');
    expect(errCode(() => taprootScriptPubKey(detachedBytes(32)))).toBe('INVALID_INPUT');
    expect(errCode(() => taprootOutputKey(sabBytes(new Uint8Array(34))))).toBe('INVALID_INPUT');
    expect(errCode(() => taprootOutputKey(detachedBytes(34)))).toBe('INVALID_INPUT');
    expect(taprootOutputKey(crossRealmBytes(taprootScriptPubKey(new Uint8Array(32).fill(4))))).toHaveLength(32);
  });
});

describe('sender and receiver hardening', () => {
  it('blocks getter flipping params.chain from bypassing EXPERIMENTAL_CHAIN in createSilentPaymentOutputs', () => {
    const inp = p2pkhInput('bypass');
    let chainReads = 0;
    const params = {
      get chain() {
        chainReads++;
        return chainReads === 1 ? BITCOIN_MAINNET : LITECOIN_MAINNET;
      },
      inputs: [inp.key],
      outpoints: [{ txid: inp.input.txid, vout: inp.input.vout }],
      recipients: [silentPaymentAddress(LITECOIN_MAINNET, VALID_KEYS)],
    };
    // Because `chain` is snapshotted once, both assertFundsAllowed and decodeAddress see BITCOIN_MAINNET.
    expect(errCode(() => createSilentPaymentOutputs(params))).toBe('NETWORK_MISMATCH');
    expect(chainReads).toBe(1);
  });

  it('validates scalars in buildSenderContext, senderEcdhSharedSecret, receiverEcdhSharedSecret, spendPrivateKey', () => {
    const inp = p2wpkhInput('s');
    const outpoints = [{ txid: inp.input.txid, vout: 0 }];
    expect(errCode(() => buildSenderContext(BITCOIN_MAINNET, [{ type: 'p2wpkh', privateKey: ZERO_SCALAR_BYTES as SecretScalar }], outpoints))).toBe(
      'INVALID_SCALAR',
    );
    expect(errCode(() => buildSenderContext(BITCOIN_MAINNET, [{ type: 'p2wpkh', privateKey: sabBytes(VALID_SCALAR_BYTES) as SecretScalar }], outpoints))).toBe(
      'INVALID_SCALAR',
    );
    const ctx = buildSenderContext(BITCOIN_MAINNET, [inp.key], outpoints);
    expect(errCode(() => senderEcdhSharedSecret({ ...ctx, inputHash: ZERO_SCALAR_BYTES as SecretScalar }, VALID_KEYS.scanPublicKey))).toBe(
      'INVALID_SCALAR',
    );
    expect(errCode(() => receiverEcdhSharedSecret(ZERO_SCALAR_BYTES as SecretScalar, VALID_G))).toBe('INVALID_SCALAR');
    expect(errCode(() => spendPrivateKey(ZERO_SCALAR_BYTES as SecretScalar, wrapSecret(VALID_SCALAR_BYTES)))).toBe(
      'INVALID_SCALAR',
    );
    expect(errCode(() => spendPrivateKey(wrapSecret(VALID_SCALAR_BYTES), ORDER_SCALAR_BYTES as SecretScalar))).toBe(
      'INVALID_SCALAR',
    );
  });

  it('prevents TxInput getter TOCTOU between spendsFutureSegwit and extractInputPublicKey', () => {
    const normal = p2wpkhInput('toctou').input;
    const futureSpk = new Uint8Array(34);
    futureSpk[0] = 0x52;
    futureSpk[1] = 0x20;
    let spkReads = 0;
    const tricky: TxInput = {
      txid: normal.txid,
      vout: normal.vout,
      scriptSig: normal.scriptSig,
      witness: normal.witness,
      get prevoutScriptPubKey() {
        spkReads++;
        return spkReads === 1 ? normal.prevoutScriptPubKey : futureSpk;
      },
    };
    const tw = computeTransactionTweak(BITCOIN_MAINNET, [tricky]);
    expect(spkReads).toBe(1);
    expect(tw).not.toBeNull();
  });

  it('validates outputKeys, candidates, and forged LabelTable in receiver scanning', () => {
    const sparse = new Array<Uint8Array>(1);
    expect(errCode(() => scanOutputsForTweak({ scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey }, VALID_G, sparse))).toBe(
      'INVALID_INPUT',
    );
    expect(errCode(() => scanTweakAgainstSet({ scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey }, VALID_G, null as never))).toBe(
      'INVALID_INPUT',
    );
    const forgedTable = {
      entries: [{ m: -1, tweak: ZERO_SCALAR_BYTES as SecretScalar, point: G }],
      get: () => undefined,
    };
    expect(
      errCode(() =>
        scanTweakAgainstSet(
          { scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey },
          VALID_G,
          new Set<string>(),
          forgedTable,
        ),
      ),
    ).toBe('INVALID_LABEL');
    expect(errCode(() => scanTransaction(BITCOIN_MAINNET, { scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey }, [], null as never))).toBe(
      'INVALID_INPUT',
    );
  });
});

describe('scanBlocks and adapter hardening', () => {
  const keys = { scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey };

  it('rejects non-safe-integer heights, null toHeight, invalid signal, and malformed blocks', async () => {
    let getBlockCalls = 0;
    const dummySource: TweakSource = {
      getTipHeight: () => Promise.resolve(Number.MAX_SAFE_INTEGER + 1),
      getBlock: (h: number) => {
        if (++getBlockCalls > 5) return Promise.reject(new Error('infinite loop guard'));
        return Promise.resolve({ height: h, blockHash: 'not-hex', tweaks: [], outputs: [] } as BlockData);
      },
    };
    expect(await errCodeAsync(() => collectAsync(scanBlocks({ source: dummySource, keys, fromHeight: 2 ** 53 })))).toBe(
      'INVALID_INPUT',
    );
    expect(await errCodeAsync(() => collectAsync(scanBlocks({ source: dummySource, keys, fromHeight: 0, toHeight: null as never })))).toBe(
      'INVALID_INPUT',
    );
    expect(await errCodeAsync(() => collectAsync(scanBlocks({ source: dummySource, keys, fromHeight: 0 })))).toBe(
      'INVALID_INPUT',
    );
    expect(await errCodeAsync(() => collectAsync(scanBlocks({ source: dummySource, keys, fromHeight: 0, toHeight: 0, signal: null as never })))).toBe(
      'INVALID_INPUT',
    );
    expect(await errCodeAsync(() => collectAsync(scanBlocks({ source: dummySource, keys, fromHeight: 0, toHeight: 0 })))).toBe(
      'INVALID_INPUT',
    );
    const badOutputSource: TweakSource = {
      getTipHeight: () => Promise.resolve(0),
      getBlock: () =>
        Promise.resolve({
          height: 0,
          blockHash: blockHashOf(0),
          tweaks: [],
          outputs: [{ xOnlyPublicKey: sabBytes(new Uint8Array(32)) }],
        }),
    };
    expect(await errCodeAsync(() => collectAsync(scanBlocks({ source: badOutputSource, keys, fromHeight: 0, toHeight: 0 })))).toBe(
      'INVALID_INPUT',
    );
  });

  it('snapshots params in createBtcFamilyAdapter and enforces strict bigint amounts in buildPaymentRequest', async () => {
    let expReads = 0;
    const flippingChain: ChainParams = {
      ...BITCOIN_MAINNET,
      status: 'research-only',
      notes: 'experimental test',
      get experimental() {
        expReads++;
        return expReads === 1 ? false : true;
      },
    };
    const ad = createBtcFamilyAdapter(flippingChain);
    expect(expReads).toBe(1);
    const addr = silentPaymentAddress(BITCOIN_MAINNET, VALID_KEYS);
    const req = ad.buildPaymentRequest({ chainId: 'btc-mainnet', address: addr, amountSats: 100n });
    expect(req.experimental).toBe(false);

    for (const badAmount of [100, '50', Number.NaN, true, null, { valueOf: () => 1n }]) {
      expect(
        errCode(() =>
          ad.buildPaymentRequest(
            { chainId: 'btc-mainnet', address: addr, amountSats: badAmount as never },
            { quotedTokenAmount: 10n },
          ),
        ),
      ).toBe('INVALID_AMOUNT');
    }

    expect(errCode(() => createBtcFamilyAdapter(BITCOIN_MAINNET, null as never))).toBe('INVALID_INPUT');
    expect(errCode(() => createBtcFamilyAdapter(BITCOIN_MAINNET, { source: 5 as never }))).toBe(
      'INVALID_INPUT',
    );
    const inheritedInv = Object.create({ chainId: 'btc-mainnet' }) as Record<string, unknown>;
    inheritedInv['address'] = addr;
    inheritedInv['amountSats'] = 10n;
    expect(errCode(() => ad.buildPaymentRequest(inheritedInv as unknown as Parameters<typeof ad.buildPaymentRequest>[0]))).toBe('CHAIN_MISMATCH');

    const badTxidSource: TweakSource = {
      getTipHeight: () => Promise.resolve(0),
      getBlock: () =>
        Promise.resolve({
          height: 0,
          blockHash: blockHashOf(0),
          tweaks: [],
          outputs: [{ xOnlyPublicKey: new Uint8Array(32), txid: 'a:1', vout: 0 }],
        }),
    };
    expect(
      await errCodeAsync(() => collectAsync(scanBlocks({ source: badTxidSource, keys, fromHeight: 0, toHeight: 0 }))),
    ).toBe('INVALID_INPUT');
    const negAmountSource: TweakSource = {
      getTipHeight: () => Promise.resolve(0),
      getBlock: () =>
        Promise.resolve({
          height: 0,
          blockHash: blockHashOf(0),
          tweaks: [],
          outputs: [{ xOnlyPublicKey: new Uint8Array(32), amountSats: -1n }],
        }),
    };
    expect(
      await errCodeAsync(() => collectAsync(scanBlocks({ source: negAmountSource, keys, fromHeight: 0, toHeight: 0 }))),
    ).toBe('INVALID_INPUT');

    const badVoutSource: TweakSource = {
      getTipHeight: () => Promise.resolve(0),
      getBlock: () =>
        Promise.resolve({
          height: 0,
          blockHash: blockHashOf(0),
          tweaks: [],
          outputs: [{ xOnlyPublicKey: new Uint8Array(32), vout: -1 }],
        }),
    };
    expect(
      await errCodeAsync(() => collectAsync(scanBlocks({ source: badVoutSource, keys, fromHeight: 0, toHeight: 0 }))),
    ).toBe('INVALID_INPUT');

    const nullBlockSource: TweakSource = {
      getTipHeight: () => Promise.resolve(0),
      getBlock: () => Promise.resolve(null as never),
    };
    expect(
      await errCodeAsync(() => collectAsync(scanBlocks({ source: nullBlockSource, keys, fromHeight: 0, toHeight: 0 }))),
    ).toBe('INVALID_INPUT');

    const adWithSource = createBtcFamilyAdapter(BITCOIN_MAINNET, { source: badTxidSource });
    expect(
      await errCodeAsync(() =>
        collectAsync(
          adWithSource.scan(
            { fromBlock: 0 as never },
            { viewingSecret: VALID_KEYS.scanSecret, spendingPublicKey: VALID_KEYS.spendPublicKey },
            new AbortController().signal,
          ),
        ),
      ),
    ).toBe('INVALID_INPUT');

    // Secret-free error messages check across representative failures.
    const secretHex = toHex(unsafeRevealSecret(VALID_KEYS.scanSecret));
    const samples = [
      () => secretScalarFromBytes(new Uint8Array(32)),
      () => decodeAddress(BITCOIN_MAINNET, secretHex),
      () => assertFundsAllowed(LITECOIN_MAINNET),
      () => labelTweak(ZERO_SCALAR_BYTES as SecretScalar, 1),
      () => parseHex(secretHex, 1),
    ];
    for (const fn of samples) {
      try {
        fn();
        expect.unreachable('expected throw');
      } catch (e) {
        expect(e).toBeInstanceOf(BtcFamilyError);
        expect((e as Error).message).not.toContain(secretHex);
        expect((e as Error).message.length).toBeLessThan(120);
      }
    }

    // O(1) length check in decodeAddress runs before toLowerCase.
    let toLowerCalls = 0;
    const origToLower = Object.getOwnPropertyDescriptor(String.prototype, 'toLowerCase')?.value as () => string;
    String.prototype.toLowerCase = function (this: string) {
      if (this.length > 2000) toLowerCalls++;
      return Reflect.apply<string, [], string>(origToLower, this, []);
    };
    try {
      expect(errCode(() => decodeAddress(BITCOIN_MAINNET, 'a'.repeat(5000)))).toBe('INVALID_ADDRESS');
    } finally {
      String.prototype.toLowerCase = origToLower;
    }
    expect(toLowerCalls).toBe(0);
  });

  it('covers remaining defensive catch and non-record branches across modules', async () => {
    // bech32m control character HRP hits @scure/base error path.
    expect(errCode(() => bech32mEncode('sp\x00', [0], 90))).toBe('INVALID_ADDRESS');

    // guards: revoked Proxy in readOwnProp / snapshotArray, throwing getter, and SAB zeroize.
    expect(errCode(() => defineChainParams(revokedProxy({} as ChainParams)))).toBe('INVALID_PARAMS');
    expect(
      errCode(() =>
        defineChainParams({
          ...BITCOIN_MAINNET,
          get id(): string {
            throw new Error('getter boom');
          },
        }),
      ),
    ).toBe('INVALID_PARAMS');
    expect(
      errCode(() =>
        defineChainParams({
          ...BITCOIN_MAINNET,
          eligibleInputTypes: revokedProxy(['p2wpkh']),
        }),
      ),
    ).toBe('INVALID_PARAMS');
    const sab = sabBytes(new Uint8Array(8).fill(0x5a));
    expect(() => zeroize(sab, new DataView(new ArrayBuffer(8)) as never)).not.toThrow();
    expect(sab.every((b) => b === 0)).toBe(true);

    // params: findChainByHrp/Id with bad length / sparse entries.
    const badLenChains = new Proxy([], {
      getOwnPropertyDescriptor(target, prop) {
        if (prop === 'length') return { value: 1.5, writable: true, enumerable: false, configurable: true };
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
    expect(findChainByHrp('sp', badLenChains as never)).toBeUndefined();
    expect(findChainByHrp('sp', revokedProxy([]))).toBeUndefined();
    const sparseHuge: ChainParams[] = [];
    sparseHuge[1] = BITCOIN_MAINNET;
    sparseHuge.length = 0xffffffff;
    const findStart = performance.now();
    expect(findChainByHrp('sp', sparseHuge)).toBe(BITCOIN_MAINNET);
    expect(findChainByHrp('nope', sparseHuge)).toBeUndefined();
    expect(performance.now() - findStart).toBeLessThan(100);
    const sparseChains = new Array<ChainParams>(2);
    sparseChains[1] = BITCOIN_MAINNET;
    expect(findChainByHrp('sp', sparseChains)).toBe(BITCOIN_MAINNET);

    // tx / sender / receiver non-record inputs and throwing getters.
    expect(errCode(() => txInputFromHex(null as never))).toBe('INVALID_INPUT');
    expect(errCode(() => buildSenderContext(BITCOIN_MAINNET, [null as never], []))).toBe('INVALID_INPUT');
    expect(errCode(() => senderEcdhSharedSecret(null as never, VALID_G))).toBe('INVALID_INPUT');
    expect(errCode(() => createSilentPaymentOutputs(null as never))).toBe('INVALID_INPUT');
    expect(errCode(() => computeTransactionTweak(BITCOIN_MAINNET, [null as never]))).toBe('INVALID_INPUT');
    expect(
      errCode(() =>
        scanTweakAgainstSet(
          { scanSecret: VALID_KEYS.scanSecret, spendPublicKey: new Uint8Array(32) as never },
          VALID_G,
          new Set<string>(),
        ),
      ),
    ).toBe('INVALID_POINT');
    const throwingSet = Object.defineProperty({}, 'size', {
      get() {
        throw new Error('boom');
      },
    });
    expect(
      errCode(() =>
        scanTweakAgainstSet(
          { scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey },
          VALID_G,
          throwingSet as never,
        ),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      errCode(() =>
        scanTweakAgainstSet(
          { scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey },
          VALID_G,
          { size: 1, has: 5 } as never,
        ),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      errCode(() =>
        scanTweakAgainstSet(
          { scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey },
          VALID_G,
          new Set<string>(),
          null as never,
        ),
      ),
    ).toBe('INVALID_INPUT');

    // scanBlocks throwing signal / source getters and explicit undefined toHeight.
    const keys = { scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey };
    const goodSource: TweakSource = {
      getTipHeight: () => Promise.resolve(0),
      getBlock: (h: number) => Promise.resolve({ height: h, blockHash: blockHashOf(h), tweaks: [], outputs: [] }),
    };
    const throwingSignal = Object.defineProperty({}, 'aborted', {
      get() {
        throw new Error('aborted boom');
      },
    });
    expect(
      await errCodeAsync(() =>
        collectAsync(scanBlocks({ source: goodSource, keys, fromHeight: 0, toHeight: 0, signal: throwingSignal as never })),
      ),
    ).toBe('INVALID_INPUT');
    const throwingSource = Object.defineProperty({}, 'getTipHeight', {
      get() {
        throw new Error('source boom');
      },
    });
    expect(
      await errCodeAsync(() => collectAsync(scanBlocks({ source: throwingSource as never, keys, fromHeight: 0 }))),
    ).toBe('INVALID_INPUT');
    expect(await collectAsync(scanBlocks({ source: goodSource, keys, fromHeight: 0, toHeight: undefined as never }))).toEqual([]);
    expect(await errCodeAsync(() => collectAsync(scanBlocks(null as never)))).toBe('INVALID_INPUT');

    // adapter non-record inv / opts / range / keys.
    const ad = createBtcFamilyAdapter(BITCOIN_MAINNET, { source: goodSource });
    expect(errCode(() => ad.buildPaymentRequest(null as never))).toBe('INVALID_INPUT');
    expect(
      errCode(() =>
        ad.buildPaymentRequest(
          { chainId: 'btc-mainnet', address: silentPaymentAddress(BITCOIN_MAINNET, VALID_KEYS), amountSats: 1n },
          null as never,
        ),
      ),
    ).toBe('INVALID_INPUT');
    expect(
      await errCodeAsync(() => collectAsync(ad.scan(null as never, null as never, new AbortController().signal))),
    ).toBe('INVALID_INPUT');
  });

  it('deduplicates mixed-case txids and normalizes blockHash/txid to lowercase in scanBlocks', async () => {
    const inp = p2wpkhInput('mix-case');
    const addr = silentPaymentAddress(BITCOIN_MAINNET, VALID_KEYS);
    const out = createSilentPaymentOutputs({
      chain: BITCOIN_MAINNET,
      inputs: [inp.key],
      outpoints: [{ txid: inp.input.txid, vout: inp.input.vout }],
      recipients: [addr],
    })[0]!;
    const tw = computeTransactionTweak(BITCOIN_MAINNET, [inp.input])!;
    const upperTxid = 'AB'.repeat(32);
    const lowerTxid = upperTxid.toLowerCase();
    const upperBlockHash = 'CD'.repeat(32);
    const source: TweakSource = {
      getTipHeight: () => Promise.resolve(0),
      getBlock: () =>
        Promise.resolve({
          height: 0,
          blockHash: upperBlockHash,
          tweaks: [tw.tweak],
          outputs: [
            { xOnlyPublicKey: out.xOnlyPublicKey, txid: upperTxid, vout: 0, amountSats: 100n },
            { xOnlyPublicKey: out.xOnlyPublicKey, txid: lowerTxid, vout: 0, amountSats: 100n },
          ],
        }),
    };
    const keys = { scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey };
    const got = await collectAsync(scanBlocks({ source, keys, fromHeight: 0, toHeight: 0 }));
    expect(got).toHaveLength(1);
    expect(got[0]?.txid).toBe(lowerTxid);
    expect(got[0]?.blockHash).toBe(upperBlockHash.toLowerCase());
  });

  it('rejects sparse 0xffffffff arrays in O(1) without dense pre-allocation', () => {
    const huge: number[] = [];
    huge.length = 0xffffffff;
    const t0 = performance.now();
    expect(errCode(() => bip32Derive(new Uint8Array(32).fill(5), huge))).toBe('INVALID_INPUT');
    expect(errCode(() => smallestOutpoint(huge as never))).toBe('INVALID_INPUT');
    expect(performance.now() - t0).toBeLessThan(100);
  });

  it('snapshots explicitLabels once in scanBlocks and wipes unyielded spendTweak on early break', async () => {
    const inp = p2wpkhInput('early-break');
    const outs = createSilentPaymentOutputs({
      chain: BITCOIN_MAINNET,
      inputs: [inp.key],
      outpoints: [{ txid: inp.input.txid, vout: inp.input.vout }],
      recipients: [
        silentPaymentAddress(BITCOIN_MAINNET, VALID_KEYS),
        silentPaymentAddress(BITCOIN_MAINNET, VALID_KEYS),
      ],
    });
    const tw = computeTransactionTweak(BITCOIN_MAINNET, [inp.input])!;
    const tweakCopies = createLabelTable(VALID_KEYS.scanSecret, []);
    let entriesReads = 0;
    const watchedTable = {
      get entries() {
        entriesReads++;
        return tweakCopies.entries;
      },
      get: (m: number) => tweakCopies.get(m),
    };
    const source: TweakSource = {
      getTipHeight: () => Promise.resolve(1),
      getBlock: (h: number) =>
        Promise.resolve({
          height: h,
          blockHash: blockHashOf(h),
          tweaks: [tw.tweak],
          outputs: outs.map((o, i) => ({
            xOnlyPublicKey: o.xOnlyPublicKey,
            txid: fakeTxid(`eb:${h}:${i}`),
            vout: i,
            amountSats: 500n,
          })),
        }),
    };
    const keys = {
      scanSecret: VALID_KEYS.scanSecret,
      spendPublicKey: VALID_KEYS.spendPublicKey,
      labels: watchedTable,
    };
    const capturedTweaks: Uint8Array[] = [];
    const taProto = Object.getPrototypeOf(Uint8Array.prototype) as { set: typeof Uint8Array.prototype.set };
    const origSet = Object.getOwnPropertyDescriptor(taProto, 'set')?.value as typeof Uint8Array.prototype.set;
    const prevOwnSet = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'set');
    Object.defineProperty(Uint8Array.prototype, 'set', {
      configurable: true,
      writable: true,
      value(this: Uint8Array, array: ArrayLike<number>, offset?: number) {
        if (this.constructor?.name === 'SecretBytes' && this.byteLength === 32) {
          capturedTweaks.push(this);
        }
        return Reflect.apply<Uint8Array, [ArrayLike<number>, (number | undefined)?], void>(origSet, this, [
          array,
          offset,
        ]);
      },
    });
    let yieldedTweak: Uint8Array | undefined;
    try {
      const iter = scanBlocks({ source, keys, fromHeight: 0, toHeight: 1 });
      const first = await iter.next();
      if (first.done) throw new Error('expected output');
      yieldedTweak = first.value.spendTweak;
      await iter.return(undefined);
    } finally {
      if (prevOwnSet === undefined) Reflect.deleteProperty(Uint8Array.prototype, 'set');
      else Object.defineProperty(Uint8Array.prototype, 'set', prevOwnSet);
    }
    expect(entriesReads).toBe(1);
    expect(yieldedTweak).toBeDefined();
    expect(yieldedTweak.some((b) => b !== 0)).toBe(true);
    const unyielded = capturedTweaks.filter((b) => b !== yieldedTweak);
    expect(unyielded.length).toBeGreaterThanOrEqual(1);
    expect(unyielded.every((b) => b.every((x) => x === 0))).toBe(true);
  });

  it('rejects a trusted LabelTable whose tweak was zeroized after creation', () => {
    const table = createLabelTable(VALID_KEYS.scanSecret, [1]);
    zeroize(table.entries[0]!.tweak);
    expect(
      errCode(() =>
        scanTweakAgainstSet(
          { scanSecret: VALID_KEYS.scanSecret, spendPublicKey: VALID_KEYS.spendPublicKey },
          VALID_G,
          new Set<string>(),
          table,
        ),
      ),
    ).toBe('INVALID_SCALAR');
  });
});
