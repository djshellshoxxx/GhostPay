import { bytesToNumberBE } from '@noble/curves/utils.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createBtcFamilyAdapter } from './adapter.js';
import { decodeAddress } from './address.js';
import { bech32mDecode, bech32mEncode, SP_MAX_LENGTH } from './bech32m.js';
import { bip32Derive, bip32Master } from './bip32.js';
import {
  compress,
  hasEvenY,
  liftX,
  parseHex,
  parseHexAny,
  pointFromCompressed,
  toHex,
  xOnly,
} from './ecc.js';
import { BtcFamilyError } from './errors.js';
import { p2wpkhInput } from './fixtures.testutil.js';
import { classifyInput, extractInputPublicKey, spendsFutureSegwit } from './inputs.js';
import { generateKeys } from './keys.js';
import {
  changeAddress,
  checkLabel,
  createLabelTable,
  labeledAddress,
  silentPaymentAddress,
} from './labels.js';
import {
  ALL_INPUT_TYPES,
  assertFundsAllowed,
  BITCOIN_MAINNET,
  BITCOIN_TESTNET,
  BUILTIN_CHAINS,
  defineChainParams,
  LITECOIN_MAINNET,
  LITECOIN_TESTNET,
  type ChainParams,
} from './params.js';
import { computeTransactionTweak, scanOutputsForTweak, spendPrivateKey } from './receiver.js';
import { seededRng } from './rng.testutil.js';
import {
  CURVE_ORDER,
  isScalarBytes,
  parseCompressedPoint,
  secretScalarFromBytes,
  unsafeRevealSecret,
  zeroize,
} from './secret.js';
import { createSilentPaymentOutputs } from './sender.js';
import {
  compareBytes,
  parseWitness,
  serializeOutpoint,
  smallestOutpoint,
  taprootOutputKey,
  taprootScriptPubKey,
  txInputFromHex,
} from './tx.js';

const SEED = 0x5f3759df;
const BASE_KEYS = generateKeys(seededRng('fuzz-base'));
const BTC_MAIN_ADDR = silentPaymentAddress(BITCOIN_MAINNET, BASE_KEYS);
const BTC_TEST_ADDR = silentPaymentAddress(BITCOIN_TESTNET, BASE_KEYS);
const MAX_AMOUNT = (1n << 63n) - 1n;

const HRP_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const hrpArb = fc
  .array(fc.constantFrom(...HRP_CHARS.split('')), { minLength: 1, maxLength: 20 })
  .map((c) => c.join(''));

const bytesArb = (minLength: number, maxLength: number) => fc.uint8Array({ minLength, maxLength });

function encodeCompactSize(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, (n >>> 8) & 0xff);
  return Uint8Array.of(0xfe, n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
}

function encodeWitness(items: readonly Uint8Array[]): string {
  if (items.length === 0) return '';
  const parts: Uint8Array[] = [encodeCompactSize(items.length)];
  for (const item of items) {
    parts.push(encodeCompactSize(item.length), item);
  }
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return toHex(out);
}

function catchBtcError(fn: () => unknown): BtcFamilyError | undefined {
  try {
    fn();
    return undefined;
  } catch (e) {
    expect(e).toBeInstanceOf(BtcFamilyError);
    return e as BtcFamilyError;
  }
}

describe('@ghostpay/btc-family deterministic fuzz suite (15,100 cases)', () => {
  it('bech32m round-trip, case folding, and single-char corruption (1,500 runs)', () => {
    fc.assert(
      fc.property(
        hrpArb,
        fc.array(fc.integer({ min: 0, max: 31 }), { maxLength: 120 }),
        fc.integer({ min: 0, max: 200 }),
        (hrp, words, posSeed) => {
          const limit = SP_MAX_LENGTH;
          const encoded = bech32mEncode(hrp, words, limit);
          expect(encoded).toBe(encoded.toLowerCase());
          const decoded = bech32mDecode(encoded, limit);
          expect(decoded.hrp).toBe(hrp);
          expect(decoded.words).toEqual(words);
          expect(bech32mDecode(encoded.toUpperCase(), limit)).toEqual(decoded);

          // Flip one character in the data/checksum portion (must fail checksum).
          const idx = hrp.length + 1 + (posSeed % (encoded.length - hrp.length - 1));
          const replacement = encoded[idx] === 'q' ? 'p' : 'q';
          const mutated = encoded.slice(0, idx) + replacement + encoded.slice(idx + 1);
          const err = catchBtcError(() => bech32mDecode(mutated, limit));
          expect(err?.code).toBe('INVALID_ADDRESS');
        },
      ),
      { seed: SEED, numRuns: 1500 },
    );
  });

  it('bech32mDecode adversarial strings and limits (2,500 runs)', () => {
    const limitArb = fc.oneof(
      fc.integer({ min: -10, max: 1100 }),
      fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 10.5),
    );
    fc.assert(
      fc.property(fc.string({ maxLength: 160 }), limitArb, (input, limit) => {
        const err = catchBtcError(() => bech32mDecode(input, limit));
        if (!Number.isSafeInteger(limit) || limit < 8 || input.length < 8 || input.length > limit) {
          expect(err?.code).toBe('INVALID_ADDRESS');
        }
        if (err !== undefined) expect(err.code).toBe('INVALID_ADDRESS');
      }),
      { seed: SEED + 1, numRuns: 2500 },
    );
  });

  it('decodeAddress strictly classifies errors and never leaks input (2,000 runs)', () => {
    const allowed = new Set(['INVALID_ADDRESS', 'NETWORK_MISMATCH', 'UNSUPPORTED_VERSION', 'INVALID_POINT']);
    fc.assert(
      fc.property(
        fc.constantFrom(...BUILTIN_CHAINS),
        fc.string({ maxLength: 180 }),
        (chain, raw) => {
          const err = catchBtcError(() => decodeAddress(chain, raw));
          expect(err).toBeDefined();
          expect(allowed.has(err?.code ?? '')).toBe(true);
          if (raw.length >= 16) expect(err?.message).not.toContain(raw);
        },
      ),
      { seed: SEED + 2, numRuns: 2000 },
    );
  });

  it('hex round-trip and strict rejection (2,000 runs)', () => {
    fc.assert(
      fc.property(bytesArb(0, 64), fc.string({ maxLength: 80 }), (bytes, garbage) => {
        const hex = toHex(bytes);
        expect(parseHexAny(hex)).toEqual(bytes);
        expect(parseHexAny(hex.toUpperCase())).toEqual(bytes);
        expect(parseHex(hex, bytes.length)).toEqual(bytes);
        expect(parseHex(hex.toUpperCase(), bytes.length)).toEqual(bytes);
        if (!/^(?:[0-9a-fA-F]{2})*$/.test(garbage)) {
          expect(catchBtcError(() => parseHexAny(garbage))?.code).toBe('INVALID_INPUT');
        }
      }),
      { seed: SEED + 3, numRuns: 2000 },
    );
  });

  it('secret scalar validation, round-trip, and zeroize invariants (1,500 runs)', () => {
    fc.assert(
      fc.property(bytesArb(0, 64), (raw) => {
        const expectedValid =
          raw.length === 32 && bytesToNumberBE(raw) >= 1n && bytesToNumberBE(raw) < CURVE_ORDER;
        expect(isScalarBytes(raw)).toBe(expectedValid);
        if (expectedValid) {
          const secret = secretScalarFromBytes(raw);
          const revealed = unsafeRevealSecret(secret);
          expect(revealed).toEqual(raw);
          zeroize(secret, revealed);
          expect(revealed.every((b) => b === 0)).toBe(true);
          expect(secret.every((b) => b === 0)).toBe(true);
        } else {
          expect(catchBtcError(() => secretScalarFromBytes(raw))?.code).toBe('INVALID_SCALAR');
        }
      }),
      { seed: SEED + 4, numRuns: 1500 },
    );
  });

  it('compressed point parsing and liftX parity invariants (1,000 runs)', () => {
    fc.assert(
      fc.property(bytesArb(0, 66), (raw) => {
        const err = catchBtcError(() => {
          const pt = parseCompressedPoint(raw);
          expect(pt).toHaveLength(33);
          expect(pt[0] === 0x02 || pt[0] === 0x03).toBe(true);
          const parsed = pointFromCompressed(pt);
          expect(compress(parsed)).toEqual(pt);
          const lifted = liftX(pt.subarray(1));
          expect(lifted).not.toBeNull();
          expect(hasEvenY(lifted!)).toBe(true);
          expect(xOnly(lifted!)).toEqual(pt.subarray(1));
        });
        if (err !== undefined) {
          expect(err.code).toBe('INVALID_POINT');
        }
        if (raw.length === 32) {
          const lifted = liftX(raw);
          if (lifted !== null) {
            expect(hasEvenY(lifted)).toBe(true);
            expect(xOnly(lifted)).toEqual(raw);
          }
        }
      }),
      { seed: SEED + 5, numRuns: 1000 },
    );
  });

  it('defineChainParams and assertFundsAllowed fail-closed invariants (1,000 runs)', () => {
    const reserved = new Set(['ltcsp', 'tltcsp', 'dogesp', 'bchsp', 'ltc-mainnet', 'ltc-testnet', 'doge-mainnet', 'bch-mainnet']);
    const typeSubset = fc.uniqueArray(fc.constantFrom(...ALL_INPUT_TYPES), { maxLength: 4 });
    fc.assert(
      fc.property(
        fc.oneof(fc.string({ maxLength: 16 }), fc.constantFrom('ltc-mainnet', 'btc-mainnet', 'custom-1')),
        fc.oneof(hrpArb, fc.constantFrom('sp', 'ltcsp', 'dogesp', 'bchsp', 'UPPER', '')),
        fc.integer({ min: -2, max: 0x80000005 }),
        typeSubset,
        fc.boolean(),
        fc.constantFrom('verified-feasible', 'research-only', 'invalid'),
        fc.constantFrom('mainnet', 'testnet', 'regtest'),
        fc.boolean(),
        fc.constantFrom('', 'custom', 'experimental custom chain'),
        (id, spHrp, coinType, eligibleInputTypes, segwit, status, network, experimental, notes) => {
          const candidate = {
            id,
            name: 'Fuzz Chain',
            spHrp,
            coinType,
            eligibleInputTypes,
            segwit,
            status,
            network,
            experimental,
            notes,
          } as ChainParams;
          const err = catchBtcError(() => {
            const frozen = defineChainParams(candidate);
            expect(Object.isFrozen(frozen)).toBe(true);
            expect(Object.isFrozen(frozen.eligibleInputTypes)).toBe(true);
            if (!frozen.experimental) {
              expect(reserved.has(frozen.id) || reserved.has(frozen.spHrp)).toBe(false);
            }
            const fundsErr = catchBtcError(() => assertFundsAllowed(frozen));
            if (frozen.experimental && frozen.network === 'mainnet') {
              expect(fundsErr?.code).toBe('EXPERIMENTAL_CHAIN');
            } else {
              expect(fundsErr).toBeUndefined();
            }
          });
          if (err !== undefined) {
            expect(err.code).toBe('INVALID_PARAMS');
            const fundsErr = catchBtcError(() => assertFundsAllowed(candidate));
            expect(fundsErr).toBeDefined();
            expect(fundsErr?.code === 'INVALID_PARAMS' || fundsErr?.code === 'EXPERIMENTAL_CHAIN').toBe(true);
          }
        },
      ),
      { seed: SEED + 6, numRuns: 1000 },
    );
  });

  it('outpoints, witness round-trip, txInputFromHex, and taproot helpers (1,500 runs)', () => {
    const txidArb = bytesArb(32, 32).map(toHex);
    const voutArb = fc.integer({ min: 0, max: 0xffffffff });
    fc.assert(
      fc.property(
        fc.array(fc.record({ txid: txidArb, vout: voutArb }), { minLength: 1, maxLength: 6 }),
        fc.array(bytesArb(0, 40), { maxLength: 5 }),
        bytesArb(0, 40),
        (outpoints, witnessItems, scriptBytes) => {
          const best = smallestOutpoint(outpoints);
          const reversed = [...outpoints].reverse();
          expect(smallestOutpoint(reversed)).toEqual(best);
          for (const o of outpoints) {
            expect(compareBytes(best, serializeOutpoint(o))).toBeLessThanOrEqual(0);
          }
          const witHex = encodeWitness(witnessItems);
          expect(parseWitness(witHex)).toEqual(witnessItems);
          const first = outpoints[0]!;
          const txIn = txInputFromHex({
            txid: first.txid,
            vout: first.vout,
            scriptSig: toHex(scriptBytes),
            txinwitness: witHex,
            prevoutScriptPubKey: toHex(scriptBytes),
          });
          expect(txIn.witness).toEqual(witnessItems);
          expect(txIn.vout).toBe(first.vout);
          if (scriptBytes.length === 32) {
            expect(taprootOutputKey(taprootScriptPubKey(scriptBytes))).toEqual(scriptBytes);
          } else {
            expect(catchBtcError(() => taprootScriptPubKey(scriptBytes))?.code).toBe('INVALID_INPUT');
          }
        },
      ),
      { seed: SEED + 7, numRuns: 1500 },
    );
  });

  it('bip32Master and bip32Derive bounds and validity (500 runs)', () => {
    fc.assert(
      fc.property(
        bytesArb(0, 80),
        fc.array(fc.integer({ min: -2, max: 0xffffffff + 2 }), { maxLength: 4 }),
        (seed, path) => {
          if (seed.length < 16 || seed.length > 64) {
            expect(catchBtcError(() => bip32Master(seed))?.code).toBe('INVALID_SEED');
            return;
          }
          const m = bip32Master(seed);
          expect(isScalarBytes(m.privateKey)).toBe(true);
          expect(m.chainCode).toHaveLength(32);
          zeroize(m.privateKey, m.chainCode);

          const badIndex = path.some((i) => i < 0 || i > 0xffffffff);
          const err = catchBtcError(() => {
            const d = bip32Derive(seed, path);
            expect(isScalarBytes(d.privateKey)).toBe(true);
            expect(d.chainCode).toHaveLength(32);
            zeroize(d.privateKey, d.chainCode);
          });
          if (badIndex) expect(err?.code).toBe('INVALID_INPUT');
          else if (err !== undefined) expect(err.code).toBe('DERIVATION_FAILED');
        },
      ),
      { seed: SEED + 8, numRuns: 500 },
    );
  });

  it('label validation and LabelTable immutability (500 runs)', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -5, max: 0xffffffff + 5 }),
          fc.constantFrom(-0, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY),
        ),
        fc.array(fc.integer({ min: 0, max: 0xffffffff }), { maxLength: 4 }),
        (candidate, list) => {
          const valid = Number.isInteger(candidate) && candidate >= 0 && candidate <= 0xffffffff;
          if (valid) {
            const norm = checkLabel(candidate);
            expect(Object.is(norm, -0)).toBe(false);
            expect(norm).toBe(candidate === 0 ? 0 : candidate);
          } else {
            expect(catchBtcError(() => checkLabel(candidate))?.code).toBe('INVALID_LABEL');
          }
          const table = createLabelTable(BASE_KEYS.scanSecret, list);
          expect(Object.isFrozen(table)).toBe(true);
          expect(Object.isFrozen(table.entries)).toBe(true);
          expect(table.get(0)?.m).toBe(0);
          expect(table.entries.length).toBe(new Set([0, ...list]).size);
          for (const e of table.entries) zeroize(e.tweak);
        },
      ),
      { seed: SEED + 9, numRuns: 500 },
    );
  });

  it('adapter.buildPaymentRequest amount and experimental-mainnet invariants (500 runs)', () => {
    const btcAd = createBtcFamilyAdapter(BITCOIN_MAINNET);
    const ltcAd = createBtcFamilyAdapter(LITECOIN_MAINNET);
    const ltcAddr = silentPaymentAddress(LITECOIN_MAINNET, BASE_KEYS);
    const amountArb = fc.oneof(
      fc.bigInt({ min: -10n, max: MAX_AMOUNT + 10n }),
      fc.constantFrom(0, 100, '100', Number.NaN, true, null, undefined),
    );
    fc.assert(
      fc.property(amountArb, fc.constantFrom('btc-mainnet', 'btc-testnet', 'ltc-mainnet'), (amount, cid) => {
        // Experimental mainnet always fails closed.
        expect(
          catchBtcError(() =>
            ltcAd.buildPaymentRequest({ chainId: 'ltc-mainnet', address: ltcAddr, amountSats: 10n }),
          )?.code,
        ).toBe('EXPERIMENTAL_CHAIN');

        const err = catchBtcError(() => {
          const req = btcAd.buildPaymentRequest({
            chainId: cid,
            address: BTC_MAIN_ADDR,
            amountSats: amount as bigint,
          });
          expect(req.feeAmount).toBe(0n);
          expect(req.grossAmount).toBe(req.netAmount);
          expect(req.grossAmount).toBe(amount);
          expect(req.experimental).toBe(false);
        });
        if (cid !== 'btc-mainnet') {
          expect(err?.code).toBe('CHAIN_MISMATCH');
        } else if (typeof amount !== 'bigint' || amount <= 0n || amount > MAX_AMOUNT) {
          expect(err?.code).toBe('INVALID_AMOUNT');
        } else {
          expect(err).toBeUndefined();
        }
      }),
      { seed: SEED + 10, numRuns: 500 },
    );
    expect(BTC_TEST_ADDR.startsWith('tsp1')).toBe(true);
  });

  it('inputs classifyInput / spendsFutureSegwit mutual exclusion (500 runs)', () => {
    fc.assert(
      fc.property(bytesArb(0, 60), bytesArb(0, 40), (spk, sig) => {
        const input = {
          txid: '00'.repeat(32),
          vout: 0,
          scriptSig: sig,
          witness: [],
          prevoutScriptPubKey: spk,
        };
        const cls = classifyInput(input);
        const fut = spendsFutureSegwit(input);
        expect(!(cls !== null && fut)).toBe(true);
        const ext = extractInputPublicKey(BITCOIN_MAINNET, input);
        if (cls === null) expect(ext).toBeNull();
      }),
      { seed: SEED + 11, numRuns: 500 },
    );
  });

  it('end-to-end send -> tweak -> scan -> spend round-trip (100 runs)', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 12 }),
        fc.uniqueArray(fc.integer({ min: 1, max: 0xffffffff }), { maxLength: 2 }),
        fc.constantFrom(BITCOIN_TESTNET, LITECOIN_TESTNET),
        (seed, labels, chain) => {
          const k = generateKeys(seededRng(`e2e:${seed}`));
          const inp = p2wpkhInput(`tx:${seed}`);
          const recipients = [
            silentPaymentAddress(chain, k),
            ...labels.map((m) => labeledAddress(chain, k, m)),
            changeAddress(chain, k),
          ];
          const outs = createSilentPaymentOutputs({
            chain,
            inputs: [inp.key],
            outpoints: [{ txid: inp.input.txid, vout: inp.input.vout }],
            recipients,
          });
          const tw = computeTransactionTweak(chain, [inp.input]);
          expect(tw).not.toBeNull();
          const table = createLabelTable(k.scanSecret, labels);
          const found = scanOutputsForTweak(
            { scanSecret: k.scanSecret, spendPublicKey: k.spendPublicKey, labels: table },
            tw!.tweak,
            outs.map((o) => o.xOnlyPublicKey),
          );
          expect(found).toHaveLength(recipients.length);
          for (const f of found) {
            const sk = spendPrivateKey(k.spendSecret, f.spendTweak);
            expect(sk.xOnlyPublicKey).toEqual(f.xOnlyPublicKey);
            zeroize(sk.privateKey, f.spendTweak);
          }
          for (const e of table.entries) zeroize(e.tweak);
          zeroize(k.scanSecret, k.spendSecret);
        },
      ),
      { seed: SEED + 12, numRuns: 100 },
    );
  });
});
