/**
 * MH-BTC-6 acceptance (spec section 5): "round trip through a PSBT parser with no unknown keys"; R1 the
 * records a signer, finalizer or extractor needs survive; R2 snapshot of the keys present.
 *
 * Independent parser: @scure/btc-signer 2.4.1 (dev dependency only; its own BIP-174/370/371 field tables).
 * Fixtures: (1) every valid PSBT test vector of BIP-174 (10), BIP-370 (23, incl. the lock-time
 * determination cases) and BIP-371 (6), copied as base64 from bitcoin/bips master on 2026-12-01
 * (BSD-2-Clause; sha256 of the .mediawiki files 1c73b0d4..., b2b6e909..., c2e8143a...); (2) a PSBTv0 and a
 * PSBTv2 built with scure that carry every fingerprint the stripper drops next to every field it keeps.
 * The records travel through a test-only BIP-174 framing helper (`<magic> <global-map> <input-map>*
 * <output-map>*`, compact-size keytypes) because `stripPsbtFingerprints` takes plain records.
 */
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { SigHash, Transaction, p2ms, p2sh, p2tr, p2tr_pk, p2wpkh, p2wsh } from '@scure/btc-signer';
import { RawPSBTV0, RawPSBTV2 } from '@scure/btc-signer/psbt.js';
import { pubECDSA, pubSchnorr } from '@scure/btc-signer/utils.js';
import { describe, expect, it } from 'vitest';
import { SEQUENCE_RBF, chooseLocktime, chooseSequence, stripPsbtFingerprints, type PlainPsbt, type PsbtRecord } from './btc.js';

const NET = 'regtest';

// ---- test-only BIP-174 framing (no validation beyond what the round trip needs) ----

const MAGIC = hexToBytes('70736274ff');

function readCompact(b: Uint8Array, pos: number): [number, number] {
  const first = b[pos];
  if (first === undefined) throw new Error('truncated');
  if (first < 0xfd) return [first, pos + 1];
  const width = first === 0xfd ? 2 : first === 0xfe ? 4 : 8;
  if (pos + 1 + width > b.length) throw new Error('truncated');
  let v = 0;
  for (let i = width - 1; i >= 0; i--) v = v * 256 + (b[pos + 1 + i] as number);
  return [v, pos + 1 + width];
}

function compact(n: number): Uint8Array {
  if (n < 0xfd) return Uint8Array.of(n);
  if (n <= 0xffff) return Uint8Array.of(0xfd, n & 0xff, n >>> 8);
  return Uint8Array.of(0xfe, n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, n >>> 24);
}

function splitMaps(bytes: Uint8Array): PsbtRecord[][] {
  expect(bytesToHex(bytes.subarray(0, 5))).toBe(bytesToHex(MAGIC));
  const maps: PsbtRecord[][] = [];
  let pos = 5;
  while (pos < bytes.length) {
    const map: PsbtRecord[] = [];
    for (;;) {
      const [keyLen, keyStart] = readCompact(bytes, pos);
      pos = keyStart;
      if (keyLen === 0) break; // 0x00 ends the map
      const [keyType, keyData] = readCompact(bytes, keyStart);
      const [valueLen, valueStart] = readCompact(bytes, keyStart + keyLen);
      map.push({ keyType, key: bytesToHex(bytes.subarray(keyData, keyStart + keyLen)), value: bytesToHex(bytes.subarray(valueStart, valueStart + valueLen)) });
      pos = valueStart + valueLen;
    }
    maps.push(map);
  }
  return maps;
}

function psbtVersion(global: readonly PsbtRecord[]): number {
  const v = global.find((r) => r.keyType === 0xfb)?.value; // PSBT_GLOBAL_VERSION, u32le
  return v === undefined ? 0 : new DataView(hexToBytes(v).buffer).getUint32(0, true);
}

/** Number of input maps: PSBT_GLOBAL_INPUT_COUNT (v2) or the unsigned transaction's input count (v0). */
function inputCount(global: readonly PsbtRecord[]): number {
  const v2 = global.find((r) => r.keyType === 0x04)?.value;
  if (v2 !== undefined) return readCompact(hexToBytes(v2), 0)[0];
  const tx = global.find((r) => r.keyType === 0x00)?.value;
  if (tx === undefined) throw new Error('no unsigned tx');
  return readCompact(hexToBytes(tx), 4)[0]; // non-witness serialization: version (4 bytes), then the input count
}

function toPlain(bytes: Uint8Array): PlainPsbt {
  const [global, ...rest] = splitMaps(bytes);
  if (global === undefined) throw new Error('no global map');
  const n = inputCount(global);
  return { global, inputs: rest.slice(0, n), outputs: rest.slice(n) };
}

function encodeMap(map: readonly PsbtRecord[]): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const r of map) {
    const key = concatBytes(compact(r.keyType), hexToBytes(r.key));
    const value = hexToBytes(r.value);
    parts.push(compact(key.length), key, compact(value.length), value);
  }
  parts.push(Uint8Array.of(0));
  return concatBytes(...parts);
}

function fromPlain(p: PlainPsbt): Uint8Array {
  return concatBytes(MAGIC, ...[p.global, ...p.inputs, ...p.outputs].map(encodeMap));
}

const types = (p: PlainPsbt): { global: number[]; inputs: number[][]; outputs: number[][] } => ({
  global: p.global.map((r) => r.keyType),
  inputs: p.inputs.map((m) => m.map((r) => r.keyType)),
  outputs: p.outputs.map((m) => m.map((r) => r.keyType)),
});

// ---- what must survive, named by scure's field table (BIP-174 / BIP-370 / BIP-371 record numbers) ----

const KEPT = {
  // 0x00 unsigned tx, 0x02 tx version, 0x03 fallback locktime, 0x04/0x05 counts, 0x06 tx modifiable, 0xfb version
  global: ['unsignedTx', 'txVersion', 'fallbackLocktime', 'inputCount', 'outputCount', 'txModifiable', 'version'],
  // 0x00-0x05, 0x07, 0x08, 0x0e-0x12 (v2), 0x13-0x15, 0x17, 0x18 (taproot)
  input: [
    'nonWitnessUtxo', 'witnessUtxo', 'partialSig', 'sighashType', 'redeemScript', 'witnessScript', 'finalScriptSig', 'finalScriptWitness',
    'txid', 'index', 'sequence', 'requiredTimeLocktime', 'requiredHeightLocktime',
    'tapKeySig', 'tapScriptSig', 'tapLeafScript', 'tapInternalKey', 'tapMerkleRoot',
  ],
  // 0x00, 0x01, 0x03/0x04 (v2), 0x05, 0x06
  output: ['redeemScript', 'witnessScript', 'amount', 'script', 'tapInternalKey', 'tapTree'],
} as const;
/** Wallet fingerprints that must be gone: xpubs, BIP-32 and taproot BIP-32 paths, proprietary and unknown records. */
const FINGERPRINTS = {
  global: ['xpub', 'proprietary', 'unknown'],
  input: ['bip32Derivation', 'tapBip32Derivation', 'proprietary', 'unknown'],
  output: ['bip32Derivation', 'tapBip32Derivation', 'proprietary', 'unknown'],
} as const;

type Fields = Record<string, unknown>;
interface Decoded {
  global: Fields;
  inputs: Fields[];
  outputs: Fields[];
}

/** scure's validated raw decoder for the PSBT's own version (keeps unknown and proprietary rows). */
function decodeRaw(bytes: Uint8Array): Decoded {
  const raw = psbtVersion(toPlain(bytes).global) === 2 ? RawPSBTV2.decode(bytes) : RawPSBTV0.decode(bytes);
  return raw;
}

const pick = (m: Fields, keep: readonly string[]): Fields => Object.fromEntries(Object.entries(m).filter(([k]) => keep.includes(k)));
const essentials = (d: Decoded): Decoded => ({
  global: pick(d.global, KEPT.global),
  inputs: d.inputs.map((m) => pick(m, KEPT.input)),
  outputs: d.outputs.map((m) => pick(m, KEPT.output)),
});
/** Entries scure decoded outside the kept fields (each keyed or unknown row counts once). */
function droppedEntries(d: Decoded): number {
  const count = (m: Fields, keep: readonly string[]): number =>
    Object.entries(m)
      .filter(([k]) => !keep.includes(k))
      .reduce((n, [, v]) => n + (Array.isArray(v) ? v.length : 1), 0);
  return count(d.global, KEPT.global) + d.inputs.reduce((n, m) => n + count(m, KEPT.input), 0) + d.outputs.reduce((n, m) => n + count(m, KEPT.output), 0);
}
function fingerprintFields(d: Decoded): string[] {
  const found: string[] = [];
  for (const k of FINGERPRINTS.global) if (k in d.global) found.push(`global.${k}`);
  d.inputs.forEach((m, i) => FINGERPRINTS.input.forEach((k) => k in m && found.push(`inputs[${i}].${k}`)));
  d.outputs.forEach((m, i) => FINGERPRINTS.output.forEach((k) => k in m && found.push(`outputs[${i}].${k}`)));
  return found;
}

function strictError(bytes: Uint8Array): string | undefined {
  try {
    Transaction.fromPSBT(bytes, { unknown: 'strict' });
    return undefined;
  } catch (e) {
    return e instanceof Error ? e.message : 'non-error';
  }
}

/** Strips through the plain-record shape and reassembles the bytes. */
function stripBytes(bytes: Uint8Array): { out: Uint8Array; removed: number; plain: PlainPsbt } {
  const plain = toPlain(bytes);
  expect(bytesToHex(fromPlain(plain))).toBe(bytesToHex(bytes)); // the framing helper itself is lossless
  const { psbt, removed } = stripPsbtFingerprints(NET, plain);
  return { out: fromPlain(psbt), removed, plain: psbt };
}

// ---- (1) official BIP test vectors ----

const fromBase64 = (s: string): Uint8Array => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
/** [BIP, case title, BIP-370 expected lock time ('none': BIP says it cannot be computed), base64 as printed in the BIP]. */
const VECTORS: readonly (readonly [string, string, number | 'none' | undefined, string])[] = [
  ['BIP-174', 'PSBT with one P2PKH input. Outputs are empty', undefined, 'cHNidP8BAHUCAAAAASaBcTce3/KF6Tet7qSze3gADAVmy7OtZGQXE8pCFxv2AAAAAAD+////AtPf9QUAAAAAGXapFNDFmQPFusKGh2DpD9UhpGZap2UgiKwA4fUFAAAAABepFDVF5uM7gyxHBQ8k0+65PJwDlIvHh7MuEwAAAQD9pQEBAAAAAAECiaPHHqtNIOA3G7ukzGmPopXJRjr6Ljl/hTPMti+VZ+UBAAAAFxYAFL4Y0VKpsBIDna89p95PUzSe7LmF/////4b4qkOnHf8USIk6UwpyN+9rRgi7st0tAXHmOuxqSJC0AQAAABcWABT+Pp7xp0XpdNkCxDVZQ6vLNL1TU/////8CAMLrCwAAAAAZdqkUhc/xCX/Z4Ai7NK9wnGIZeziXikiIrHL++E4sAAAAF6kUM5cluiHv1irHU6m80GfWx6ajnQWHAkcwRAIgJxK+IuAnDzlPVoMR3HyppolwuAJf3TskAinwf4pfOiQCIAGLONfc0xTnNMkna9b7QPZzMlvEuqFEyADS8vAtsnZcASED0uFWdJQbrUqZY3LLh+GFbTZSYG2YVi/jnF6efkE/IQUCSDBFAiEA0SuFLYXc2WHS9fSrZgZU327tzHlMDDPOXMMJ/7X85Y0CIGczio4OFyXBl/saiK9Z9R5E5CVbIBZ8hoQDHAXR8lkqASECI7cr7vCWXRC+B3jv7NYfysb3mk6haTkzgHNEZPhPKrMAAAAAAAAA'],
  ['BIP-174', 'PSBT with one P2PKH input and one P2SH-P2WPKH input. First input is signed and finalized. Outputs are empty', undefined, 'cHNidP8BAKACAAAAAqsJSaCMWvfEm4IS9Bfi8Vqz9cM9zxU4IagTn4d6W3vkAAAAAAD+////qwlJoIxa98SbghL0F+LxWrP1wz3PFTghqBOfh3pbe+QBAAAAAP7///8CYDvqCwAAAAAZdqkUdopAu9dAy+gdmI5x3ipNXHE5ax2IrI4kAAAAAAAAGXapFG9GILVT+glechue4O/p+gOcykWXiKwAAAAAAAEHakcwRAIgR1lmF5fAGwNrJZKJSGhiGDR9iYZLcZ4ff89X0eURZYcCIFMJ6r9Wqk2Ikf/REf3xM286KdqGbX+EhtdVRs7tr5MZASEDXNxh/HupccC1AaZGoqg7ECy0OIEhfKaC3Ibi1z+ogpIAAQEgAOH1BQAAAAAXqRQ1RebjO4MsRwUPJNPuuTycA5SLx4cBBBYAFIXRNTfy4mVAWjTbr6nj3aAfuCMIAAAA'],
  ['BIP-174', 'PSBT with one P2PKH input which has a non-final scriptSig and has a sighash type specified. Outputs are empty', undefined, 'cHNidP8BAHUCAAAAASaBcTce3/KF6Tet7qSze3gADAVmy7OtZGQXE8pCFxv2AAAAAAD+////AtPf9QUAAAAAGXapFNDFmQPFusKGh2DpD9UhpGZap2UgiKwA4fUFAAAAABepFDVF5uM7gyxHBQ8k0+65PJwDlIvHh7MuEwAAAQD9pQEBAAAAAAECiaPHHqtNIOA3G7ukzGmPopXJRjr6Ljl/hTPMti+VZ+UBAAAAFxYAFL4Y0VKpsBIDna89p95PUzSe7LmF/////4b4qkOnHf8USIk6UwpyN+9rRgi7st0tAXHmOuxqSJC0AQAAABcWABT+Pp7xp0XpdNkCxDVZQ6vLNL1TU/////8CAMLrCwAAAAAZdqkUhc/xCX/Z4Ai7NK9wnGIZeziXikiIrHL++E4sAAAAF6kUM5cluiHv1irHU6m80GfWx6ajnQWHAkcwRAIgJxK+IuAnDzlPVoMR3HyppolwuAJf3TskAinwf4pfOiQCIAGLONfc0xTnNMkna9b7QPZzMlvEuqFEyADS8vAtsnZcASED0uFWdJQbrUqZY3LLh+GFbTZSYG2YVi/jnF6efkE/IQUCSDBFAiEA0SuFLYXc2WHS9fSrZgZU327tzHlMDDPOXMMJ/7X85Y0CIGczio4OFyXBl/saiK9Z9R5E5CVbIBZ8hoQDHAXR8lkqASECI7cr7vCWXRC+B3jv7NYfysb3mk6haTkzgHNEZPhPKrMAAAAAAQMEAQAAAAAAAA=='],
  ['BIP-174', 'PSBT with one P2PKH input and one P2SH-P2WPKH input both with non-final scriptSigs. P2SH-P2WPKH input\'s redeemScript is available. Outputs filled.', undefined, 'cHNidP8BAKACAAAAAqsJSaCMWvfEm4IS9Bfi8Vqz9cM9zxU4IagTn4d6W3vkAAAAAAD+////qwlJoIxa98SbghL0F+LxWrP1wz3PFTghqBOfh3pbe+QBAAAAAP7///8CYDvqCwAAAAAZdqkUdopAu9dAy+gdmI5x3ipNXHE5ax2IrI4kAAAAAAAAGXapFG9GILVT+glechue4O/p+gOcykWXiKwAAAAAAAEA3wIAAAABJoFxNx7f8oXpN63upLN7eAAMBWbLs61kZBcTykIXG/YAAAAAakcwRAIgcLIkUSPmv0dNYMW1DAQ9TGkaXSQ18Jo0p2YqncJReQoCIAEynKnazygL3zB0DsA5BCJCLIHLRYOUV663b8Eu3ZWzASECZX0RjTNXuOD0ws1G23s59tnDjZpwq8ubLeXcjb/kzjH+////AtPf9QUAAAAAGXapFNDFmQPFusKGh2DpD9UhpGZap2UgiKwA4fUFAAAAABepFDVF5uM7gyxHBQ8k0+65PJwDlIvHh7MuEwAAAQEgAOH1BQAAAAAXqRQ1RebjO4MsRwUPJNPuuTycA5SLx4cBBBYAFIXRNTfy4mVAWjTbr6nj3aAfuCMIACICAurVlmh8qAYEPtw94RbN8p1eklfBls0FXPaYyNAr8k6ZELSmumcAAACAAAAAgAIAAIAAIgIDlPYr6d8ZlSxVh3aK63aYBhrSxKJciU9H2MFitNchPQUQtKa6ZwAAAIABAACAAgAAgAA='],
  ['BIP-174', 'PSBT with one P2SH-P2WSH input of a 2-of-2 multisig, redeemScript, witnessScript, and keypaths are available. Contains one signature.', undefined, 'cHNidP8BAFUCAAAAASeaIyOl37UfxF8iD6WLD8E+HjNCeSqF1+Ns1jM7XLw5AAAAAAD/////AaBa6gsAAAAAGXapFP/pwAYQl8w7Y28ssEYPpPxCfStFiKwAAAAAAAEBIJVe6gsAAAAAF6kUY0UgD2jRieGtwN8cTRbqjxTA2+uHIgIDsTQcy6doO2r08SOM1ul+cWfVafrEfx5I1HVBhENVvUZGMEMCIAQktY7/qqaU4VWepck7v9SokGQiQFXN8HC2dxRpRC0HAh9cjrD+plFtYLisszrWTt5g6Hhb+zqpS5m9+GFR25qaAQEEIgAgdx/RitRZZm3Unz1WTj28QvTIR3TjYK2haBao7UiNVoEBBUdSIQOxNBzLp2g7avTxI4zW6X5xZ9Vp+sR/HkjUdUGEQ1W9RiED3lXR4drIBeP4pYwfv5uUwC89uq/hJ/78pJlfJvggg71SriIGA7E0HMunaDtq9PEjjNbpfnFn1Wn6xH8eSNR1QYRDVb1GELSmumcAAACAAAAAgAQAAIAiBgPeVdHh2sgF4/iljB+/m5TALz26r+En/vykmV8m+CCDvRC0prpnAAAAgAAAAIAFAACAAAA='],
  ['BIP-174', 'PSBT with one P2WSH input of a 2-of-2 multisig. witnessScript, keypaths, and global xpubs are available. Contains no signatures. Outputs filled.', undefined, 'cHNidP8BAFICAAAAAZ38ZijCbFiZ/hvT3DOGZb/VXXraEPYiCXPfLTht7BJ2AQAAAAD/////AfA9zR0AAAAAFgAUezoAv9wU0neVwrdJAdCdpu8TNXkAAAAATwEENYfPAto/0AiAAAAAlwSLGtBEWx7IJ1UXcnyHtOTrwYogP/oPlMAVZr046QADUbdDiH7h1A3DKmBDck8tZFmztaTXPa7I+64EcvO8Q+IM2QxqT64AAIAAAACATwEENYfPAto/0AiAAAABuQRSQnE5zXjCz/JES+NTzVhgXj5RMoXlKLQH+uP2FzUD0wpel8itvFV9rCrZp+OcFyLrrGnmaLbyZnzB1nHIPKsM2QxqT64AAIABAACAAAEBKwBlzR0AAAAAIgAgLFSGEmxJeAeagU4TcV1l82RZ5NbMre0mbQUIZFuvpjIBBUdSIQKdoSzbWyNWkrkVNq/v5ckcOrlHPY5DtTODarRWKZyIcSEDNys0I07Xz5wf6l0F1EFVeSe+lUKxYusC4ass6AIkwAtSriIGAp2hLNtbI1aSuRU2r+/lyRw6uUc9jkO1M4NqtFYpnIhxENkMak+uAACAAAAAgAAAAAAiBgM3KzQjTtfPnB/qXQXUQVV5J76VQrFi6wLhqyzoAiTACxDZDGpPrgAAgAEAAIAAAAAAACICA57/H1R6HV+S36K6evaslxpL0DukpzSwMVaiVritOh75EO3kXMUAAACAAAAAgAEAAIAA'],
  ['BIP-174', 'PSBT with unknown types in the inputs.', undefined, 'cHNidP8BAD8CAAAAAf//////////////////////////////////////////AAAAAAD/////AQAAAAAAAAAAA2oBAAAAAAAACvABAgMEBQYHCAkPAQIDBAUGBwgJCgsMDQ4PAAA='],
  ['BIP-174', 'PSBT with PSBT_GLOBAL_XPUB.', undefined, 'cHNidP8BAJ0BAAAAAnEOp2q0XFy2Q45gflnMA3YmmBgFrp4N/ZCJASq7C+U1AQAAAAD/////GQmU1qizyMgsy8+y+6QQaqBmObhyqNRHRlwNQliNbWcAAAAAAP////8CAOH1BQAAAAAZdqkUtrwsDuVlWoQ9ea/t0MzD991kNAmIrGBa9AUAAAAAFgAUEYjvjkzgRJ6qyPsUHL9aEXbmoIgAAAAATwEEiLIeA55TDKyAAAAAPbyKXJdp8DGxfnf+oVGGAyIaGP0Y8rmlTGyMGsdcvDUC8jBYSxVdHH8c1FEgplPEjWULQxtnxbLBPyfXFCA3wWkQJ1acUDEAAIAAAACAAAAAgAABAR8A4fUFAAAAABYAFDO5gvkbKPFgySC0q5XljOUN2jpKIgIDMJaA8zx9446mpHzU7NZvH1pJdHxv+4gI7QkDkkPjrVxHMEQCIC1wTO2DDFapCTRL10K2hS3M0QPpY7rpLTjnUlTSu0JFAiAthsQ3GV30bAztoITyopHD2i1kBw92v5uQsZXn7yj3cgEiBgMwloDzPH3jjqakfNTs1m8fWkl0fG/7iAjtCQOSQ+OtXBgnVpxQMQAAgAAAAIAAAACAAAAAAAEAAAAAAQEfAOH1BQAAAAAWABQ4j7lEMH63fvRRl9CwskXgefAR3iICAsd3Fh9z0LfHK57nveZQKT0T8JW8dlatH1Jdpf0uELEQRzBEAiBMsftfhpyULg4mEAV2ElQ5F5rojcqKncO6CPeVOYj6pgIgUh9JynkcJ9cOJzybFGFphZCTYeJb4nTqIA1+CIJ+UU0BIgYCx3cWH3PQt8crnue95lApPRPwlbx2Vq0fUl2l/S4QsRAYJ1acUDEAAIAAAACAAAAAgAAAAAAAAAAAAAAiAgLSDKUC7iiWhtIYFb1DqAY3sGmOH7zb5MrtRF9sGgqQ7xgnVpxQMQAAgAAAAIAAAACAAAAAAAQAAAAA'],
  ['BIP-174', 'PSBT with global unsigned tx that has 0 inputs and 0 outputs', undefined, 'cHNidP8BAAoAAAAAAAAAAAAAAA=='],
  ['BIP-174', 'PSBT with 0 inputs', undefined, 'cHNidP8BAEwCAAAAAALT3/UFAAAAABl2qRTQxZkDxbrChodg6Q/VIaRmWqdlIIisAOH1BQAAAAAXqRQ1RebjO4MsRwUPJNPuuTycA5SLx4ezLhMAAAAA'],
  ['BIP-370', '1 input, 2 output PSBTv2, required fields only.', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIB+wQCAAAAAAEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2.', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIB+wQCAAAAAAEAUgIAAAABwaolbiFLlqGCL5PeQr/ztfP/jQUZMG41FddRWl6AWxIAAAAAAP////8BGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgAAAAABAR8Yxpo7AAAAABYAFLCjrxRCCEEmk8p9FmhStS2wrvBuAQ4gCwrZIUGcHIcZc11y3HOfnqngY40f5MHu8PmUQISBX8gBDwQAAAAAACICAtYB+EhGpnVfd2vgDj2d6PsQrMk1+4PEX7AWLUytWreSGPadhz5UAACAAQAAgAAAAIAAAAAAKgAAAAEDCAAIry8AAAAAAQQWABTEMPZMR1baMQ29GghVcu8pmSYnLAAiAgLjb7/1PdU0Bwz4/TlmFGgPNXqbhdtzQL8c+nRdKtezQBj2nYc+VAAAgAEAAIAAAACAAQAAAGQAAAABAwiLvesLAAAAAAEEFgAUTdGTrJZKVqwbnhzKhFT+L0dPhRMA'],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with PSBT_IN_SEQUENCE.', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIB+wQCAAAAAAEAUgIAAAABwaolbiFLlqGCL5PeQr/ztfP/jQUZMG41FddRWl6AWxIAAAAAAP////8BGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgAAAAABAR8Yxpo7AAAAABYAFLCjrxRCCEEmk8p9FmhStS2wrvBuAQ4gCwrZIUGcHIcZc11y3HOfnqngY40f5MHu8PmUQISBX8gBDwQAAAAAARAE/v///wAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with PSBT_IN_SEQUENCE, and all locktime fields', undefined, 'cHNidP8BAgQCAAAAAQMEAAAAAAEEAQEBBQECAfsEAgAAAAABAFICAAAAAcGqJW4hS5ahgi+T3kK/87Xz/40FGTBuNRXXUVpegFsSAAAAAAD/////ARjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4AAAAAAQEfGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAEQBP7///8BEQSMjcRiARIEECcAAAAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with Inputs Modifiable Flag (bit 0) of PSBT_GLOBAL_TX_MODIFIABLE set', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIBBgEBAfsEAgAAAAABAFICAAAAAcGqJW4hS5ahgi+T3kK/87Xz/40FGTBuNRXXUVpegFsSAAAAAAD/////ARjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4AAAAAAQEfGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with Outputs Modifiable Flag (bit 1) of PSBT_GLOBAL_TX_MODIFIABLE set', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIBBgECAfsEAgAAAAABAFICAAAAAcGqJW4hS5ahgi+T3kK/87Xz/40FGTBuNRXXUVpegFsSAAAAAAD/////ARjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4AAAAAAQEfGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with Has SIGHASH_SINGLE Flag (bit 2) of PSBT_GLOBAL_TX_MODIFIABLE set', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIBBgEEAfsEAgAAAAABAFICAAAAAcGqJW4hS5ahgi+T3kK/87Xz/40FGTBuNRXXUVpegFsSAAAAAAD/////ARjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4AAAAAAQEfGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with an undefined flag (bit 3) of PSBT_GLOBAL_TX_MODIFIABLE set', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIBBgEIAfsEAgAAAAABAFICAAAAAcGqJW4hS5ahgi+T3kK/87Xz/40FGTBuNRXXUVpegFsSAAAAAAD/////ARjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4AAAAAAQEfGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with both Inputs Modifiable Flag (bit 0) and Outputs Modifiable Flag (bit 1) of PSBT_GLOBAL_TX_MODIFIABLE set', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIBBgEDAfsEAgAAAAABAFICAAAAAcGqJW4hS5ahgi+T3kK/87Xz/40FGTBuNRXXUVpegFsSAAAAAAD/////ARjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4AAAAAAQEfGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with both Inputs Modifiable Flag (bit 0) and Has SIGHASH_SINGLE Flag (bit 2) of PSBT_GLOBAL_TX_MODIFIABLE set', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIBBgEFAfsEAgAAAAABAFICAAAAAcGqJW4hS5ahgi+T3kK/87Xz/40FGTBuNRXXUVpegFsSAAAAAAD/////ARjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4AAAAAAQEfGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with both Outputs Modifiable Flag (bit 1) and Has SIGHASH_SINGLE FLag (bit 2) of PSBT_GLOBAL_TX_MODIFIABLE set', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIBBgEGAfsEAgAAAAABAFICAAAAAcGqJW4hS5ahgi+T3kK/87Xz/40FGTBuNRXXUVpegFsSAAAAAAD/////ARjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4AAAAAAQEfGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with all defined PSBT_GLOBAL_TX_MODIFIABLE flags set', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIBBgEHAfsEAgAAAAABAFICAAAAAcGqJW4hS5ahgi+T3kK/87Xz/40FGTBuNRXXUVpegFsSAAAAAAD/////ARjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4AAAAAAQEfGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with all possible PSBT_GLOBAL_TX_MODIFIABLE flags set', undefined, 'cHNidP8BAgQCAAAAAQQBAQEFAQIBBgH/AfsEAgAAAAABAFICAAAAAcGqJW4hS5ahgi+T3kK/87Xz/40FGTBuNRXXUVpegFsSAAAAAAD/////ARjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4AAAAAAQEfGMaaOwAAAAAWABSwo68UQghBJpPKfRZoUrUtsK7wbgEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAAiAgLWAfhIRqZ1X3dr4A49nej7EKzJNfuDxF+wFi1MrVq3khj2nYc+VAAAgAEAAIAAAACAAAAAACoAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAIgIC42+/9T3VNAcM+P05ZhRoDzV6m4Xbc0C/HPp0XSrXs0AY9p2HPlQAAIABAACAAAAAgAEAAABkAAAAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', '1 input, 2 output updated PSBTv2, with all PSBTv2 fields', undefined, 'cHNidP8BAgQCAAAAAQMEAAAAAAEEAQEBBQECAQYBBwH7BAIAAAAAAQBSAgAAAAHBqiVuIUuWoYIvk95Cv/O18/+NBRkwbjUV11FaXoBbEgAAAAAA/////wEYxpo7AAAAABYAFLCjrxRCCEEmk8p9FmhStS2wrvBuAAAAAAEBHxjGmjsAAAAAFgAUsKOvFEIIQSaTyn0WaFK1LbCu8G4BDiALCtkhQZwchxlzXXLcc5+eqeBjjR/kwe7w+ZRAhIFfyAEPBAAAAAABEAT+////AREEjI3EYgESBBAnAAAAIgIC1gH4SEamdV93a+AOPZ3o+xCsyTX7g8RfsBYtTK1at5IY9p2HPlQAAIABAACAAAAAgAAAAAAqAAAAAQMIAAivLwAAAAABBBYAFMQw9kxHVtoxDb0aCFVy7ymZJicsACICAuNvv/U91TQHDPj9OWYUaA81epuF23NAvxz6dF0q17NAGPadhz5UAACAAQAAgAAAAIABAAAAZAAAAAEDCIu96wsAAAAAAQQWABRN0ZOslkpWrBueHMqEVP4vR0+FEwA='],
  ['BIP-370', 'No locktimes specified', 0, 'cHNidP8BAgQCAAAAAQQBAQEFAQIB+wQCAAAAAAEOIAsK2SFBnByHGXNdctxzn56p4GONH+TB7vD5lECEgV/IAQ8EAAAAAAABAwgACK8vAAAAAAEEFgAUxDD2TEdW2jENvRoIVXLvKZkmJywAAQMIi73rCwAAAAABBBYAFE3Rk6yWSlasG54cyoRU/i9HT4UTAA=='],
  ['BIP-370', 'Fallback locktime of 0', 0, 'cHNidP8BAgQCAAAAAQMEAAAAAAEEAQIBBQEBAfsEAgAAAAABDiAPdY2/vU2nwWyKMwnDyB4RAPVh6mRttbAXUsSF4b3enwEPBAEAAAAAAQ4gOhs7PIN9ZInqejHY5sfdUDwAG+8+BpWOdXSAjWjKeKUBDwQAAAAAAAEDCE+TNXcAAAAAAQQWABQLE1LKzQPPaqG388jWOIZxs0peEQA='],
  ['BIP-370', 'Input 1 has PSBT_IN_REQUIRED_HEIGHT_LOCKTIME of 10000, Input 2 has no locktime fields', 10_000, 'cHNidP8BAgQCAAAAAQMEAAAAAAEEAQIBBQEBAfsEAgAAAAABDiAPdY2/vU2nwWyKMwnDyB4RAPVh6mRttbAXUsSF4b3enwEPBAEAAAABEgQQJwAAAAEOIDobOzyDfWSJ6nox2ObH3VA8ABvvPgaVjnV0gI1oynilAQ8EAAAAAAABAwhPkzV3AAAAAAEEFgAUCxNSys0Dz2qht/PI1jiGcbNKXhEA'],
  ['BIP-370', 'Input 1 has PSBT_IN_REQUIRED_HEIGHT_LOCKTIME of 10000, Input 2 has PSBT_IN_REQUIRED_HEIGHT_LOCKTIME of 9000', 10_000, 'cHNidP8BAgQCAAAAAQMEAAAAAAEEAQIBBQEBAfsEAgAAAAABDiAPdY2/vU2nwWyKMwnDyB4RAPVh6mRttbAXUsSF4b3enwEPBAEAAAABEgQQJwAAAAEOIDobOzyDfWSJ6nox2ObH3VA8ABvvPgaVjnV0gI1oynilAQ8EAAAAAAESBCgjAAAAAQMIT5M1dwAAAAABBBYAFAsTUsrNA89qobfzyNY4hnGzSl4RAA=='],
  ['BIP-370', 'Input 1 has PSBT_IN_REQUIRED_HEIGHT_LOCKTIME of 10000, Input 2 has PSBT_IN_REQUIRED_HEIGHT_LOCKTIME of 9000 and PSBT_IN_REQUIRED_TIME_LOCKTIME of 1657048460', 10_000, 'cHNidP8BAgQCAAAAAQMEAAAAAAEEAQIBBQEBAfsEAgAAAAABDiAPdY2/vU2nwWyKMwnDyB4RAPVh6mRttbAXUsSF4b3enwEPBAEAAAABEgQQJwAAAAEOIDobOzyDfWSJ6nox2ObH3VA8ABvvPgaVjnV0gI1oynilAQ8EAAAAAAERBIyNxGIBEgQoIwAAAAEDCE+TNXcAAAAAAQQWABQLE1LKzQPPaqG388jWOIZxs0peEQA='],
  ['BIP-370', 'Input 1 has PSBT_IN_REQUIRED_HEIGHT_LOCKTIME of 10000 and PSBT_IN_REQUIRED_TIME_LOCKTIME of 1657048459, Input 2 has PSBT_IN_REQUIRED_HEIGHT_LOCKTIME of 9000 and PSBT_IN_REQUIRED_TIME_LOCKTIME of 1657048460', 10_000, 'cHNidP8BAgQCAAAAAQMEAAAAAAEEAQIBBQEBAfsEAgAAAAABDiAPdY2/vU2nwWyKMwnDyB4RAPVh6mRttbAXUsSF4b3enwEPBAEAAAABEQSLjcRiARIEECcAAAABDiA6Gzs8g31kiep6Mdjmx91QPAAb7z4GlY51dICNaMp4pQEPBAAAAAABEQSMjcRiARIEKCMAAAABAwhPkzV3AAAAAAEEFgAUCxNSys0Dz2qht/PI1jiGcbNKXhEA'],
  ['BIP-370', 'Input 1 has PSBT_IN_REQUIRED_TIME_LOCKTIME of 1657048459, Input 2 has PSBT_IN_REQUIRED_HEIGHT_LOCKTIME of 9000 and PSBT_IN_REQUIRED_TIME_LOCKTIME of 1657048460', 1_657_048_460, 'cHNidP8BAgQCAAAAAQMEAAAAAAEEAQIBBQEBAfsEAgAAAAABDiAPdY2/vU2nwWyKMwnDyB4RAPVh6mRttbAXUsSF4b3enwEPBAEAAAABEQSLjcRiAAEOIDobOzyDfWSJ6nox2ObH3VA8ABvvPgaVjnV0gI1oynilAQ8EAAAAAAERBIyNxGIBEgQoIwAAAAEDCE+TNXcAAAAAAQQWABQLE1LKzQPPaqG388jWOIZxs0peEQA='],
  ['BIP-370', 'Input 1 has PSBT_IN_REQUIRED_HEIGHT_LOCKTIME of 10000 and PSBT_IN_REQUIRED_TIME_LOCKTIME of 1657048459, Input 2 has PSBT_IN_REQUIRED_TIME_LOCKTIME of 1657048460', 1_657_048_460, 'cHNidP8BAgQCAAAAAQMEAAAAAAEEAQIBBQEBAfsEAgAAAAABDiAPdY2/vU2nwWyKMwnDyB4RAPVh6mRttbAXUsSF4b3enwEPBAEAAAABEQSLjcRiARIEECcAAAABDiA6Gzs8g31kiep6Mdjmx91QPAAb7z4GlY51dICNaMp4pQEPBAAAAAABEQSMjcRiAAEDCE+TNXcAAAAAAQQWABQLE1LKzQPPaqG388jWOIZxs0peEQA='],
  ['BIP-370', 'Input 1 has PSBT_IN_REQUIRED_HEIGHT_LOCKTIME of 10000, Input 2 has PSBT_IN_REQUIRED_TIME_LOCKTIME of 1657048460', 'none', 'cHNidP8BAgQCAAAAAQMEAAAAAAEEAQIBBQEBAfsEAgAAAAABDiAPdY2/vU2nwWyKMwnDyB4RAPVh6mRttbAXUsSF4b3enwEPBAEAAAABEgQQJwAAAAEOIDobOzyDfWSJ6nox2ObH3VA8ABvvPgaVjnV0gI1oynilAQ8EAAAAAAERBIyNxGIAAQMIT5M1dwAAAAABBBYAFAsTUsrNA89qobfzyNY4hnGzSl4RAA=='],
  ['BIP-371', 'PSBT with one P2TR key only input with internal key and its derivation path', undefined, 'cHNidP8BAFICAAAAASd0Srq/MCf+DWzyOpbu4u+xiO9SMBlUWFiD5ptmJLJCAAAAAAD/////AUjmBSoBAAAAFgAUdo4e60z0IIZgM/gKzv8PlyB0SWkAAAAAAAEBKwDyBSoBAAAAIlEgWiws9bUs8x+DrS6Npj/wMYPs2PYJx1EK6KSOA5EKB1chFv40kGTJjW4qhT+jybEr2LMEoZwZXGDvp+4jkwRtP6IyGQB3Ky2nVgAAgAEAAIAAAACAAQAAAAAAAAABFyD+NJBkyY1uKoU/o8mxK9izBKGcGVxg76fuI5MEbT+iMgAiAgNrdyptt02HU8mKgnlY3mx4qzMSEJ830+AwRIQkLs5z2Bh3Ky2nVAAAgAEAAIAAAACAAAAAAAAAAAAA'],
  ['BIP-371', 'PSBT with one P2TR key only input with internal key, its derivation path, and signature', undefined, 'cHNidP8BAFICAAAAASd0Srq/MCf+DWzyOpbu4u+xiO9SMBlUWFiD5ptmJLJCAAAAAAD/////AUjmBSoBAAAAFgAUdo4e60z0IIZgM/gKzv8PlyB0SWkAAAAAAAEBKwDyBSoBAAAAIlEgWiws9bUs8x+DrS6Npj/wMYPs2PYJx1EK6KSOA5EKB1cBE0C7U+yRe62dkGrxuocYHEi4as5aritTYFpyXKdGJWMUdvxvW67a9PLuD0d/NvWPOXDVuCc7fkl7l68uPxJcl680IRb+NJBkyY1uKoU/o8mxK9izBKGcGVxg76fuI5MEbT+iMhkAdystp1YAAIABAACAAAAAgAEAAAAAAAAAARcg/jSQZMmNbiqFP6PJsSvYswShnBlcYO+n7iOTBG0/ojIAIgIDa3cqbbdNh1PJioJ5WN5seKszEhCfN9PgMESEJC7Oc9gYdystp1QAAIABAACAAAAAgAAAAAAAAAAAAA=='],
  ['BIP-371', 'PSBT with one P2TR key only output with internal key and its derivation path', undefined, 'cHNidP8BAF4CAAAAASd0Srq/MCf+DWzyOpbu4u+xiO9SMBlUWFiD5ptmJLJCAAAAAAD/////AUjmBSoBAAAAIlEgg2mORYxmZOFZXXXaJZfeHiLul9eY5wbEwKS1qYI810MAAAAAAAEBKwDyBSoBAAAAIlEgWiws9bUs8x+DrS6Npj/wMYPs2PYJx1EK6KSOA5EKB1chFv40kGTJjW4qhT+jybEr2LMEoZwZXGDvp+4jkwRtP6IyGQB3Ky2nVgAAgAEAAIAAAACAAQAAAAAAAAABFyD+NJBkyY1uKoU/o8mxK9izBKGcGVxg76fuI5MEbT+iMgABBSARJNp67JLM0GyVRWJkf0N7E4uVchqEvivyJ2u92rPmcSEHESTaeuySzNBslUViZH9DexOLlXIahL4r8idrvdqz5nEZAHcrLadWAACAAQAAgAAAAIAAAAAABQAAAAA='],
  ['BIP-371', 'PSBT with one P2TR script path only input with dummy internal key, scripts, derivation paths for keys in the scripts, and merkle root', undefined, 'cHNidP8BAF4CAAAAAZvUh2UjC/mnLmYgAflyVW5U8Mb5f+tWvLVgDYF/aZUmAQAAAAD/////AUjmBSoBAAAAIlEgg2mORYxmZOFZXXXaJZfeHiLul9eY5wbEwKS1qYI810MAAAAAAAEBKwDyBSoBAAAAIlEgwiR++/2SrEf29AuNQtFpF1oZ+p+hDkol1/NetN2FtpJiFcFQkpt0waBJVLeLS2A16XpeB4paDyjsltVHv+6azoA6wG99YgWelJehpKJnVp2YdtpgEBr/OONSm5uTnOf5GulwEV8uSQr3zEXE94UR82BXzlxaXFYyWin7RN/CA/NW4fgjICyxOsaCSN6AaqajZZzzwD62gh0JyBFKToaP696GW7bSrMBCFcFQkpt0waBJVLeLS2A16XpeB4paDyjsltVHv+6azoA6wJfG5v6l/3FP9XJEmZkIEOQG6YqhD1v35fZ4S8HQqabOIyBDILC/FvARtT6nvmFZJKp/J+XSmtIOoRVdhIZ2w7rRsqzAYhXBUJKbdMGgSVS3i0tgNel6XgeKWg8o7JbVR7/ums6AOsDNlw4V9T/AyC+VD9Vg/6kZt2FyvgFzaKiZE68HT0ALCRFfLkkK98xFxPeFEfNgV85cWlxWMlop+0TfwgPzVuH4IyD6D3o87zsdDAps59JuF62gsuXJLRnvrUi0GFnLikUcqazAIRYssTrGgkjegGqmo2Wc88A+toIdCcgRSk6Gj+vehlu20jkBzZcOFfU/wMgvlQ/VYP+pGbdhcr4Bc2iomROvB09ACwl3Ky2nVgAAgAEAAIACAACAAAAAAAAAAAAhFkMgsL8W8BG1Pqe+YVkkqn8n5dKa0g6hFV2EhnbDutGyOQERXy5JCvfMRcT3hRHzYFfOXFpcVjJaKftE38ID81bh+HcrLadWAACAAQAAgAEAAIAAAAAAAAAAACEWUJKbdMGgSVS3i0tgNel6XgeKWg8o7JbVR7/ums6AOsAFAHxGHl0hFvoPejzvOx0MCmzn0m4XraCy5cktGe+tSLQYWcuKRRypOQFvfWIFnpSXoaSiZ1admHbaYBAa/zjjUpubk5zn+RrpcHcrLadWAACAAQAAgAMAAIAAAAAAAAAAAAEXIFCSm3TBoElUt4tLYDXpel4HiloPKOyW1Ue/7prOgDrAARgg8DYuL3Wm9CClvePrIh2WrmcgzyX4GJDJWx13WstRXmUAAQUgESTaeuySzNBslUViZH9DexOLlXIahL4r8idrvdqz5nEhBxEk2nrskszQbJVFYmR/Q3sTi5VyGoS+K/Ina73as+ZxGQB3Ky2nVgAAgAEAAIAAAACAAAAAAAUAAAAA'],
  ['BIP-371', 'PSBT with one P2TR script path only output with dummy internal key, taproot tree, and script key derivation paths', undefined, 'cHNidP8BAF4CAAAAASd0Srq/MCf+DWzyOpbu4u+xiO9SMBlUWFiD5ptmJLJCAAAAAAD/////AUjmBSoBAAAAIlEgCoy9yG3hzhwPnK6yLW33ztNoP+Qj4F0eQCqHk0HW9vUAAAAAAAEBKwDyBSoBAAAAIlEgWiws9bUs8x+DrS6Npj/wMYPs2PYJx1EK6KSOA5EKB1chFv40kGTJjW4qhT+jybEr2LMEoZwZXGDvp+4jkwRtP6IyGQB3Ky2nVgAAgAEAAIAAAACAAQAAAAAAAAABFyD+NJBkyY1uKoU/o8mxK9izBKGcGVxg76fuI5MEbT+iMgABBSBQkpt0waBJVLeLS2A16XpeB4paDyjsltVHv+6azoA6wAEGbwLAIiBzblcpAP4SUliaIUPI88efcaBBLSNTr3VelwHHgmlKAqwCwCIgYxxfO1gyuPvev7GXBM7rMjwh9A96JPQ9aO8MwmsSWWmsAcAiIET6pJoDON5IjI3//s37bzKfOAvVZu8gyN9tgT6rHEJzrCEHRPqkmgM43kiMjf/+zftvMp84C9Vm7yDI322BPqscQnM5AfBreYuSoQ7ZqdC7/Trxc6U7FhfaOkFZygCCFs2Fay4Odystp1YAAIABAACAAQAAgAAAAAADAAAAIQdQkpt0waBJVLeLS2A16XpeB4paDyjsltVHv+6azoA6wAUAfEYeXSEHYxxfO1gyuPvev7GXBM7rMjwh9A96JPQ9aO8MwmsSWWk5ARis5AmIl4Xg6nDO67jhyokqenjq7eDy4pbPQ1lhqPTKdystp1YAAIABAACAAgAAgAAAAAADAAAAIQdzblcpAP4SUliaIUPI88efcaBBLSNTr3VelwHHgmlKAjkBKaW0kVCQFi11mv0/4Pk/ozJgVtC0CIy5M8rngmy42Cx3Ky2nVgAAgAEAAIADAACAAAAAAAMAAAAA'],
  ['BIP-371', 'PSBT with one P2TR script path only input with dummy internal key, scripts, script key derivation paths, merkle root, and script path signatures', undefined, 'cHNidP8BAF4CAAAAAZvUh2UjC/mnLmYgAflyVW5U8Mb5f+tWvLVgDYF/aZUmAQAAAAD/////AUjmBSoBAAAAIlEgg2mORYxmZOFZXXXaJZfeHiLul9eY5wbEwKS1qYI810MAAAAAAAEBKwDyBSoBAAAAIlEgwiR++/2SrEf29AuNQtFpF1oZ+p+hDkol1/NetN2FtpJBFCyxOsaCSN6AaqajZZzzwD62gh0JyBFKToaP696GW7bSzZcOFfU/wMgvlQ/VYP+pGbdhcr4Bc2iomROvB09ACwlAv4GNl1fW/+tTi6BX+0wfxOD17xhudlvrVkeR4Cr1/T1eJVHU404z2G8na4LJnHmu0/A5Wgge/NLMLGXdfmk9eUEUQyCwvxbwEbU+p75hWSSqfyfl0prSDqEVXYSGdsO60bIRXy5JCvfMRcT3hRHzYFfOXFpcVjJaKftE38ID81bh+EDh8atvq/omsjbyGDNxncHUKKt2jYD5H5mI2KvvR7+4Y7sfKlKfdowV8AzjTsKDzcB+iPhCi+KPbvZAQ8MpEYEaQRT6D3o87zsdDAps59JuF62gsuXJLRnvrUi0GFnLikUcqW99YgWelJehpKJnVp2YdtpgEBr/OONSm5uTnOf5GulwQOwfA3kgZGHIM0IoVCMyZwirAx8NpKJT7kWq+luMkgNNi2BUkPjNE+APmJmJuX4hX6o28S3uNpPS2szzeBwXV/ZiFcFQkpt0waBJVLeLS2A16XpeB4paDyjsltVHv+6azoA6wG99YgWelJehpKJnVp2YdtpgEBr/OONSm5uTnOf5GulwEV8uSQr3zEXE94UR82BXzlxaXFYyWin7RN/CA/NW4fgjICyxOsaCSN6AaqajZZzzwD62gh0JyBFKToaP696GW7bSrMBCFcFQkpt0waBJVLeLS2A16XpeB4paDyjsltVHv+6azoA6wJfG5v6l/3FP9XJEmZkIEOQG6YqhD1v35fZ4S8HQqabOIyBDILC/FvARtT6nvmFZJKp/J+XSmtIOoRVdhIZ2w7rRsqzAYhXBUJKbdMGgSVS3i0tgNel6XgeKWg8o7JbVR7/ums6AOsDNlw4V9T/AyC+VD9Vg/6kZt2FyvgFzaKiZE68HT0ALCRFfLkkK98xFxPeFEfNgV85cWlxWMlop+0TfwgPzVuH4IyD6D3o87zsdDAps59JuF62gsuXJLRnvrUi0GFnLikUcqazAIRYssTrGgkjegGqmo2Wc88A+toIdCcgRSk6Gj+vehlu20jkBzZcOFfU/wMgvlQ/VYP+pGbdhcr4Bc2iomROvB09ACwl3Ky2nVgAAgAEAAIACAACAAAAAAAAAAAAhFkMgsL8W8BG1Pqe+YVkkqn8n5dKa0g6hFV2EhnbDutGyOQERXy5JCvfMRcT3hRHzYFfOXFpcVjJaKftE38ID81bh+HcrLadWAACAAQAAgAEAAIAAAAAAAAAAACEWUJKbdMGgSVS3i0tgNel6XgeKWg8o7JbVR7/ums6AOsAFAHxGHl0hFvoPejzvOx0MCmzn0m4XraCy5cktGe+tSLQYWcuKRRypOQFvfWIFnpSXoaSiZ1admHbaYBAa/zjjUpubk5zn+RrpcHcrLadWAACAAQAAgAMAAIAAAAAAAAAAAAEXIFCSm3TBoElUt4tLYDXpel4HiloPKOyW1Ue/7prOgDrAARgg8DYuL3Wm9CClvePrIh2WrmcgzyX4GJDJWx13WstRXmUAAQUgESTaeuySzNBslUViZH9DexOLlXIahL4r8idrvdqz5nEhBxEk2nrskszQbJVFYmR/Q3sTi5VyGoS+K/Ina73as+ZxGQB3Ky2nVgAAgAEAAIAAAACAAAAAAAUAAAAA'],
];

describe('MH-BTC-6 stripPsbtFingerprints round trip: every valid BIP-174/370/371 test vector through @scure/btc-signer', () => {
  it('uses all 39 valid vectors', () => {
    expect(VECTORS.map((v) => v[0])).toEqual([...Array<string>(10).fill('BIP-174'), ...Array<string>(23).fill('BIP-370'), ...Array<string>(6).fill('BIP-371')]);
  });

  VECTORS.forEach(([bip, title, lockTime, b64], i) => {
    it(`${bip} #${i}: ${title}`, () => {
      const original = fromBase64(b64);
      const { out, removed } = stripBytes(original);
      const before = decodeRaw(original);
      const after = decodeRaw(out); // validated scure decoder for the same PSBT version
      // R1: every needed record survives unchanged, nothing else is left, no unknown or proprietary key remains
      expect(after).toEqual(essentials(before));
      expect(fingerprintFields(after)).toEqual([]);
      expect(removed).toBe(droppedEntries(before));
      // the high-level parser in strict mode now accepts every vector except two value-level cases the stripper
      // does not touch: undefined PSBT_GLOBAL_TX_MODIFIABLE bits, and BIP-370's non-computable lock time
      const err = strictError(out);
      if (lockTime === 'none') expect(err).toMatch(/incompatible height-based and time-based locktime/);
      else if (/undefined flag|all possible/.test(title)) expect(err).toMatch(/txModifiable bits/);
      else expect(err).toBeUndefined();
      // identical unsigned transaction and lock-time determination (BIP-370 "Determining Lock Time")
      if (lockTime !== 'none') {
        const a = Transaction.fromPSBT(original, { unknown: 'ignore' });
        const b = Transaction.fromPSBT(out, { unknown: 'ignore' });
        expect(b.id).toBe(a.id);
        expect(b.lockTime).toBe(a.lockTime);
        if (lockTime !== undefined) expect(b.lockTime).toBe(lockTime);
      }
    });
  });

  it('the fingerprint-carrying vectors really lose their xpubs, key paths and unknown records (not vacuous)', () => {
    const byTitle = (t: string): Uint8Array => fromBase64(VECTORS.find((v) => v[1] === t)?.[3] ?? '');
    const cases: [string, string[]][] = [
      ['PSBT with one P2WSH input of a 2-of-2 multisig. witnessScript, keypaths, and global xpubs are available. Contains no signatures. Outputs filled.', ['global.xpub', 'inputs[0].bip32Derivation']],
      ['PSBT with unknown types in the inputs.', ['inputs[0].unknown']],
      ['PSBT with PSBT_GLOBAL_XPUB.', ['global.xpub']],
      ['PSBT with one P2TR key only input with internal key and its derivation path', ['inputs[0].tapBip32Derivation']],
      ['PSBT with one P2TR key only output with internal key and its derivation path', ['outputs[0].tapBip32Derivation']],
    ];
    for (const [title, expected] of cases) {
      const original = byTitle(title);
      expect(fingerprintFields(decodeRaw(original))).toEqual(expect.arrayContaining(expected));
      const { out, removed } = stripBytes(original);
      expect(removed).toBeGreaterThan(0);
      expect(fingerprintFields(decodeRaw(out))).toEqual([]);
    }
    expect(strictError(byTitle('PSBT with unknown types in the inputs.'))).toMatch(/unknown PSBT field/);
    expect(strictError(stripBytes(byTitle('PSBT with unknown types in the inputs.')).out)).toBeUndefined();
  });
});

// ---- (2) PSBTs built with scure that carry every dropped fingerprint next to every kept field ----

const H = 0x8000_0000;
const FP = 0x1234_5678; // synthetic master-key fingerprint: exactly what must not reach a coordinator
const secret = (b: number): Uint8Array => new Uint8Array(32).fill(b);
const [KA, KB, KC, KD, KE] = [secret(1), secret(2), secret(3), secret(4), secret(5)];
const der = (i: number): { fingerprint: number; path: number[] } => ({ fingerprint: FP, path: [84 + H, 1 + H, H, 1, i] });
const PROPRIETARY_KEY = concatBytes(compact(4), new TextEncoder().encode('GPAY'), compact(1), Uint8Array.of(0xaa)); // <len><id><subtype><data>
const AUX = new Uint8Array(32).fill(9); // fixed BIP-340 aux randomness so both signings are byte-identical

const wpkhA = p2wpkh(pubECDSA(KA));
const trB = p2tr(pubSchnorr(KB));
const shC = p2sh(p2wpkh(pubECDSA(KC)));
const wsAC = p2wsh(p2ms(1, [pubECDSA(KA), pubECDSA(KC)]));
const prevScripts = [wpkhA.script, trB.script, shC.script, wsAC.script];
const prevAmounts = [60_000n, 70_000n, 80_000n, 90_000n];

function fundingTx(): Transaction {
  const t = new Transaction({ version: 2 });
  t.addInput({ txid: '11'.repeat(32), index: 0 });
  prevScripts.forEach((script, i) => t.addOutput({ script, amount: prevAmounts[i] as bigint }));
  return t;
}

function builtPsbt(version: 0 | 2): Uint8Array {
  const funding = fundingTx();
  const lockTime = chooseLocktime(NET, 'height', 840_000);
  const sequence = chooseSequence(NET).sequence;
  const tx = new Transaction({ version: 2, lockTime, PSBTVersion: version, unknown: 'ignore' });
  const prev = (i: number): { txid: string; index: number; sequence: number; witnessUtxo: { script: Uint8Array; amount: bigint } } => ({
    txid: funding.id,
    index: i,
    sequence,
    witnessUtxo: { script: prevScripts[i] as Uint8Array, amount: prevAmounts[i] as bigint },
  });
  tx.addInput({
    ...prev(0),
    nonWitnessUtxo: funding.toBytes(true, false),
    sighashType: SigHash.ALL,
    bip32Derivation: [[pubECDSA(KA), der(0)]],
    unknown: [[{ type: 0x77, key: Uint8Array.of(1, 2, 3) }, Uint8Array.of(4)]],
    proprietary: [[PROPRIETARY_KEY, Uint8Array.of(5)]],
    ...(version === 2 ? { requiredHeightLocktime: lockTime } : {}),
  });
  tx.addInput({ ...prev(1), tapInternalKey: trB.tapInternalKey, tapBip32Derivation: [[pubSchnorr(KB), { hashes: [], der: der(1) }]] });
  tx.addInput({ ...prev(2), redeemScript: shC.redeemScript, bip32Derivation: [[pubECDSA(KC), der(2)]] });
  tx.addInput({ ...prev(3), witnessScript: wsAC.witnessScript, bip32Derivation: [[pubECDSA(KA), der(3)], [pubECDSA(KC), der(4)]] });
  const trE = p2tr(pubSchnorr(KE));
  const shD = p2sh(p2wpkh(pubECDSA(KD)));
  const leaf = p2tr_pk(pubSchnorr(KD));
  const trTree = p2tr(pubSchnorr(KE), { script: leaf.script });
  tx.addOutput({ script: p2wpkh(pubECDSA(KD)).script, amount: 100_000n }); // the payment: no metadata
  tx.addOutput({ script: trE.script, amount: 50_000n, tapInternalKey: trE.tapInternalKey, tapBip32Derivation: [[pubSchnorr(KE), { hashes: [], der: der(5) }]] });
  tx.addOutput({ script: shD.script, amount: 70_000n, redeemScript: shD.redeemScript, bip32Derivation: [[pubECDSA(KD), der(6)]] });
  tx.addOutput({
    script: trTree.script,
    amount: 60_000n,
    tapInternalKey: trTree.tapInternalKey,
    tapTree: [{ depth: 0, version: 0xc0, script: leaf.script }],
    unknown: [[{ type: 0x99, key: Uint8Array.of(7) }, Uint8Array.of(8)]],
    proprietary: [[PROPRIETARY_KEY, Uint8Array.of(6)]],
  });
  // global xpub, proprietary and unknown records, added through scure's raw coder
  const bytes = tx.toPSBT(version);
  const xpub = { version: 0x0435_87cf, depth: 3, parentFingerprint: 0xaabb_ccdd, childNumber: H, chainCode: new Uint8Array(32).fill(7), publicKey: pubECDSA(KA) };
  const extra = { xpub: [[xpub, { fingerprint: FP, path: [84 + H, 1 + H, H] }]], proprietary: [[PROPRIETARY_KEY, Uint8Array.of(1)]], unknown: [[{ type: 0x42, key: Uint8Array.of() }, Uint8Array.of(2)]] };
  if (version === 2) {
    const raw = RawPSBTV2.decode(bytes);
    return RawPSBTV2.encode({ ...raw, global: { ...raw.global, ...extra } } as typeof raw);
  }
  const raw = RawPSBTV0.decode(bytes);
  return RawPSBTV0.encode({ ...raw, global: { ...raw.global, ...extra } } as typeof raw);
}

/** Signs every input with the keys a cosigner holds (no derivation paths needed), finalizes, extracts. */
function signAll(bytes: Uint8Array): Transaction {
  const tx = Transaction.fromPSBT(bytes, { unknown: 'ignore' });
  tx.signIdx(KA, 0);
  tx.signIdx(KB, 1, undefined, AUX);
  tx.signIdx(KC, 2);
  tx.signIdx(KA, 3);
  tx.finalize();
  return tx;
}

describe('MH-BTC-6 stripPsbtFingerprints round trip: scure-built PSBTv0 and PSBTv2 with every fingerprint type', () => {
  for (const version of [0, 2] as const) {
    it(`PSBTv${version}: fingerprints gone, strict parse OK, essentials and txid unchanged, R2 key snapshot`, () => {
      const original = builtPsbt(version);
      const before = decodeRaw(original);
      expect(fingerprintFields(before).sort()).toEqual([
        'global.proprietary', 'global.unknown', 'global.xpub',
        'inputs[0].bip32Derivation', 'inputs[0].proprietary', 'inputs[0].unknown', 'inputs[1].tapBip32Derivation', 'inputs[2].bip32Derivation', 'inputs[3].bip32Derivation',
        'outputs[1].tapBip32Derivation', 'outputs[2].bip32Derivation', 'outputs[3].proprietary', 'outputs[3].unknown',
      ]);
      expect(strictError(original)).toMatch(/PSBT field is not allowed in strict mode/);

      const { out, removed, plain } = stripBytes(original);
      expect(removed).toBe(14); // 3 global rows + 3 + 1 + 1 + 2 input rows + 1 + 1 + 2 output rows
      const after = decodeRaw(out);
      expect(fingerprintFields(after)).toEqual([]);
      expect(after).toEqual(essentials(before));
      expect(strictError(out)).toBeUndefined();
      const parsed = Transaction.fromPSBT(out, { unknown: 'strict' });
      expect(parsed.id).toBe(Transaction.fromPSBT(original, { unknown: 'ignore' }).id);
      expect(parsed.lockTime).toBe(840_000);
      for (let i = 0; i < parsed.inputsLength; i++) expect(parsed.getInput(i).sequence).toBe(SEQUENCE_RBF);

      // R2: the keys present after stripping, per map (BIP-174/370/371 record numbers)
      expect(types(plain)).toEqual(
        version === 0
          ? {
              global: [0x00],
              inputs: [[0x00, 0x01, 0x03], [0x01, 0x17], [0x01, 0x04], [0x01, 0x05]],
              outputs: [[], [0x05], [0x00], [0x05, 0x06]],
            }
          : {
              global: [0x02, 0x03, 0x04, 0x05, 0x06, 0xfb],
              inputs: [[0x00, 0x01, 0x03, 0x0e, 0x0f, 0x10, 0x12], [0x01, 0x0e, 0x0f, 0x10, 0x17], [0x01, 0x04, 0x0e, 0x0f, 0x10], [0x01, 0x05, 0x0e, 0x0f, 0x10]],
              outputs: [[0x03, 0x04], [0x03, 0x04, 0x05], [0x00, 0x03, 0x04], [0x03, 0x04, 0x05, 0x06]],
            },
      );
    });

    it(`PSBTv${version}: a stripped PSBT still signs, finalizes and extracts to the same transaction`, () => {
      const original = builtPsbt(version);
      const fromOriginal = signAll(original);
      const fromStripped = signAll(stripBytes(original).out);
      expect(fromStripped.hex).toBe(fromOriginal.hex);
      expect(bytesToHex(fromStripped.extract())).toBe(bytesToHex(fromOriginal.extract()));
    });

    it(`PSBTv${version}: BIP-78 original (finalized, then stripped) carries no xpub or key path and extracts unchanged`, () => {
      // BIP-78: the original PSBT must "Be finalized" and "Not include fields unneeded for the receiver such as global xpubs or keypath information".
      const finalized = signAll(builtPsbt(version)).toPSBT(version);
      expect(fingerprintFields(decodeRaw(finalized))).not.toEqual([]); // finalizing alone leaves xpubs, output paths, unknown rows
      const { out } = stripBytes(finalized);
      expect(fingerprintFields(decodeRaw(out))).toEqual([]);
      const tx = Transaction.fromPSBT(out, { unknown: 'strict' });
      expect(tx.isFinal).toBe(true);
      expect(bytesToHex(tx.extract())).toBe(bytesToHex(Transaction.fromPSBT(finalized, { unknown: 'ignore' }).extract()));
    });
  }
});
