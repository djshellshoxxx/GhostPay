import { decodeMetaAddress, encodeMetaAddress } from '@ghostpay/core-crypto';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { QrExchangeError } from './errors.js';
import { KEY_PAIRS, RUNS, SEED, mutateJsonObject, mutateText, oracle } from './fuzz-r2.testutil.js';
import { exportSellerPairing, parsePublicMetaQr, parseSellerPairing, PublicSellerError, type SellerPairingConfig } from './seller.js';

const ALLOWED = [1, 10, 97, 8453, 84532, 11155111];
const metaOf = (i: number): string => `st:eth:0x${KEY_PAIRS[i]![0]}${KEY_PAIRS[i]![1]}`;

/** A valid export: meta from key pair i, signer = spending key of a different pair j. */
const validPairing = fc
  .tuple(fc.nat({ max: KEY_PAIRS.length - 1 }), fc.nat({ max: KEY_PAIRS.length - 2 }), fc.subarray(ALLOWED), fc.boolean())
  .map(([i, j0, chains, reverse]) => {
    const j = j0 >= i ? j0 + 1 : j0;
    const source = { metaAddress: metaOf(i), signerPublicKey: KEY_PAIRS[j]![0] };
    return exportSellerPairing(source, reverse ? [...chains].reverse().concat(chains) : chains, ALLOWED);
  });

/** Recomputes the corruption check over the mutated fields so validation past the checksum is reached. */
function fixCheck(entries: (readonly [string, string])[]): (readonly [string, string])[] {
  const get = (k: string): unknown => {
    const raw = entries.find(([key]) => key === k)?.[1];
    try { return raw === undefined ? undefined : JSON.parse(raw); } catch { return raw; }
  };
  const body = JSON.stringify(['ghostpay-seller-public', 1, get('metaAddress'), get('signerPublicKey'), get('chainIds')]) as string | undefined;
  const check = JSON.stringify(bytesToHex(sha256(utf8ToBytes(body ?? ''))).slice(0, 8));
  return entries.map(([k, v]) => [k, k === 'check' ? check : v] as const);
}

/** Field-level confusions specific to the seller document (key separation, case, swapped keys, chain order). */
const sellerFieldMutation = validPairing.chain((text) => {
  const o = JSON.parse(text) as Record<string, unknown>;
  const meta = o['metaAddress'] as string;
  const spend = meta.slice(9, 75);
  const view = meta.slice(75);
  const signer = o['signerPublicKey'] as string;
  const metaVariants = [meta.toUpperCase(), `ST:ETH:0x${meta.slice(9)}`, `st:eth:0x${view}${spend}`, `st:eth:0x${spend}${spend}`, ` ${meta}`,
    `${meta}\u200b`, meta.replace('0x', '0X'), `st:eth:0x${spend}${'0'.repeat(66)}`, meta.slice(0, 140)];
  const signerVariants = [spend, view, signer.toUpperCase(), `04${signer.slice(2)}`, signer.slice(0, 65), `0x${signer}`, `02${'f'.repeat(64)}`];
  const chainVariants = [[...ALLOWED].reverse(), [1, 1], [-0], [0], [1.5], [2 ** 53], ['1'], [null], Array.from({ length: 17 }, (_, k) => k + 1)];
  return fc.oneof(
    fc.constantFrom(...metaVariants).map((m) => ({ ...o, metaAddress: m })),
    fc.constantFrom(...signerVariants).map((s) => ({ ...o, signerPublicKey: s })),
    fc.constantFrom(...chainVariants).map((c) => ({ ...o, chainIds: c })),
  ).map((value) => {
    const entries = Object.entries(value).map(([k, v]) => [k, JSON.stringify(v)] as const);
    return Object.fromEntries(fixCheck(entries).map(([k, v]) => [k, JSON.parse(v) as unknown]));
  }).map((value) => JSON.stringify(value));
});

function checkPairing(text: string): void {
  const r = oracle(() => parseSellerPairing(text, ALLOWED), PublicSellerError, 'PublicSellerError');
  if ('err' in r) {
    expect((r.err as PublicSellerError).code).toBe('INVALID_PUBLIC_SELLER');
    return;
  }
  const c: SellerPairingConfig = r.ok;
  const again = exportSellerPairing(c, c.chainIds, ALLOWED);
  expect(parseSellerPairing(again, ALLOWED)).toEqual(c);
  // Outer whitespace (String.prototype.trim) is tolerated by design; the document itself must match the export.
  expect(JSON.parse(text.trim())).toEqual(JSON.parse(again));
  // Key separation: the signer is never one of the meta-address payment keys.
  expect([c.metaAddress.slice(9, 75), c.metaAddress.slice(75)]).not.toContain(c.signerPublicKey);
}

function checkMeta(text: string): void {
  const r = oracle(() => parsePublicMetaQr(text), QrExchangeError, 'QrExchangeError');
  if ('err' in r) {
    expect((r.err as QrExchangeError).code).toBe('BAD_INPUT');
    return;
  }
  expect(parsePublicMetaQr(r.ok)).toBe(r.ok);
  expect(encodeMetaAddress(decodeMetaAddress(r.ok))).toBe(r.ok);
  expect(r.ok).toMatch(/^st:eth:0x[0-9a-f]{132}$/);
  expect(hexToBytes(r.ok.slice(9)).length).toBe(66);
}

describe('parseSellerPairing fuzz (round 2)', () => {
  it('round-trips every valid export', () => {
    fc.assert(fc.property(validPairing, (text) => {
      checkPairing(text);
      expect(() => parseSellerPairing(text, ALLOWED)).not.toThrow();
    }), { seed: SEED(20261220), numRuns: RUNS(200) });
  });

  it('rejects or canonically round-trips text and structural mutations', () => {
    const mutated = validPairing.chain((text) => fc.oneof(
      mutateText(text),
      mutateJsonObject(JSON.parse(text) as Record<string, unknown>, fixCheck),
    ));
    fc.assert(fc.property(mutated, checkPairing), { seed: SEED(20261221), numRuns: RUNS(2000) });
  });

  it('rejects seller-specific field confusions (key reuse, case, swapped or invalid keys, chain order)', () => {
    fc.assert(fc.property(sellerFieldMutation, checkPairing), { seed: SEED(20261222), numRuns: RUNS(500) });
  });

  it('rejects arbitrary strings and a narrower chain policy with the typed error', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 3000 }), checkPairing), { seed: SEED(20261223), numRuns: RUNS(300) });
    fc.assert(fc.property(validPairing, (text) => {
      const ids = (JSON.parse(text) as { chainIds: number[] }).chainIds;
      const r = oracle(() => parseSellerPairing(text, []), PublicSellerError, 'PublicSellerError');
      expect('ok' in r).toBe(ids.length === 0);
    }), { seed: SEED(20261224), numRuns: RUNS(100) });
  });
});

describe('parsePublicMetaQr fuzz (round 2)', () => {
  const validMeta = fc.nat({ max: KEY_PAIRS.length - 1 }).chain((i) => fc.constantFrom(
    metaOf(i),
    JSON.stringify({ format: 'ghostpay-public-meta', v: 1, metaAddress: metaOf(i) }),
  ));

  it('accepts valid raw and enveloped meta-addresses and returns the canonical form', () => {
    fc.assert(fc.property(validMeta, (text) => {
      checkMeta(text);
      expect(parsePublicMetaQr(text)).toMatch(/^st:eth:0x/);
    }), { seed: SEED(20261225), numRuns: RUNS(100) });
  });

  it('rejects or canonicalises text and structural mutations with BAD_INPUT only', () => {
    const mutated = validMeta.chain((text) => text.startsWith('{')
      ? fc.oneof(mutateText(text), mutateJsonObject(JSON.parse(text) as Record<string, unknown>))
      : mutateText(text));
    fc.assert(fc.property(mutated, checkMeta), { seed: SEED(20261226), numRuns: RUNS(2000) });
  });

  it('rejects arbitrary and oversized strings', () => {
    fc.assert(fc.property(fc.string({ unit: 'binary', maxLength: 1500 }), checkMeta), { seed: SEED(20261227), numRuns: RUNS(300) });
    for (const t of [' '.repeat(1025), '\u00e9'.repeat(513), `{${'"a":1,'.repeat(200)}"b":1}`, '['.repeat(5000), '{'.repeat(1024)]) checkMeta(t);
  });
});
