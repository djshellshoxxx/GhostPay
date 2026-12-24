import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { zeroize } from '@ghostpay/core-crypto';
import { deriveInvoiceKeyRange, deriveInvoiceKeys, publicKeyHex, type InvoiceKeys, type SignerMode } from './derive.js';
import { alignedScanRange, dedupeLogs, roleForRequest, type LogFilterLike } from './scan.js';
import { seededRng } from './testutil.testutil.js';

const SEED = 0x4d485354;
const dispose = (k: InvoiceKeys): void => {
  zeroize(k.keys.spendingSecret); zeroize(k.keys.viewingSecret); zeroize(k.signer.secret);
};

describe('metadata composition stress (seed 0x4d485354)', () => {
  it('restoration in chunks preserves identities and signer domains at index boundaries: 4 seeds × 3 modes × 2 chains × 6 indices', () => {
    for (let run = 0; run < 4; run++) {
      const seed = seededRng(SEED + run).getRandomValues(new Uint8Array(32));
      const from = run % 2 === 0 ? run * 17 : 0xffff_ffff - 5;
      for (const signerMode of ['per-invoice', 'per-chain', 'long-lived'] as const satisfies readonly SignerMode[]) {
        const chains = [31337, 11155111].map((chainId) => {
          const whole = deriveInvoiceKeyRange(seed, from, 6, { chainId, signerMode });
          const chunked = [
            ...deriveInvoiceKeyRange(seed, from, 2, { chainId, signerMode }),
            ...deriveInvoiceKeyRange(seed, from + 2, 4, { chainId, signerMode }),
          ];
          expect(chunked.map((k) => [k.metaAddress, publicKeyHex(k.signer.publicKey)])).toEqual(whole.map((k) => [k.metaAddress, publicKeyHex(k.signer.publicKey)]));
          expect(new Set(whole.map((k) => k.metaAddress)).size).toBe(6);
          expect(new Set(whole.map((k) => publicKeyHex(k.signer.publicKey))).size).toBe(signerMode === 'per-invoice' ? 6 : 1);
          for (const key of whole) {
            expect(new Set([publicKeyHex(key.keys.spendingPublicKey), publicKeyHex(key.keys.viewingPublicKey), publicKeyHex(key.signer.publicKey)]).size).toBe(3);
            const restored = deriveInvoiceKeys(seed, key.index, { chainId, signerMode: 'per-invoice' });
            expect(restored.metaAddress).toBe(key.metaAddress);
            dispose(restored);
          }
          chunked.forEach(dispose);
          return whole;
        });
        expect(chains[0]!.every((k, i) => k.metaAddress !== chains[1]![i]!.metaAddress)).toBe(true);
        expect(publicKeyHex(chains[0]![0]!.signer.publicKey) === publicKeyHex(chains[1]![0]!.signer.publicKey)).toBe(signerMode === 'long-lived');
        chains.flat().forEach(dispose);
      }
      seed.fill(0);
    }
  }, 30_000);

  it('aligned requests plus repeated overlapping responses neither lose nor duplicate requested logs: 128 bounded cases', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 2000 }), fc.integer({ min: 1, max: 90 }), fc.integer({ min: 1, max: 25 }), (wantedFrom, span, windowSize) => {
      const head = wantedFrom + span;
      const range = alignedScanRange({ chainId: 31337, wantedFrom, head, grid: 17, maxExtraGrids: 2, windowSize, maxRequests: 200 }, seededRng(SEED + wantedFrom));
      const seen = new Set<string>();
      const collected: { blockNumber: number; id: string }[] = [];
      for (const window of range.windows) {
        const logs = Array.from({ length: window.to - window.from + 1 }, (_, i) => ({ blockNumber: window.from + i, id: `log-${window.from + i}` }));
        collected.push(...dedupeLogs([...logs, ...logs].reverse(), range.discardBefore, seen, (l) => l.id));
        expect(dedupeLogs(logs, range.discardBefore, seen, (l) => l.id)).toEqual([]);
      }
      expect(range.truncated).toBe(false);
      expect(collected.map((l) => l.blockNumber).sort((a, b) => a - b)).toEqual(Array.from({ length: span + 1 }, (_, i) => wantedFrom + i));
      expect(seen.size).toBe(span + 1);
    }), { seed: SEED, numRuns: 128 });
  });

  it('any personal address position forces the query role across topic OR arrays and address lists: 96 cases', () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 20, maxLength: 20 }), fc.integer({ min: 0, max: 3 }), (bytes, position) => {
      const user = `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
      const padded = `0x${'0'.repeat(24)}${user.slice(2)}`;
      const other = `0x${'ee'.repeat(32)}`;
      const topics: (string | readonly string[] | null)[] = [other, null, null, null];
      topics[position] = [other, padded.toUpperCase(), other];
      const filters: LogFilterLike[] = [{ topics }, { address: ['0x0000000000000000000000000000000000000001', user.toUpperCase()] }];
      for (const filter of filters) expect(roleForRequest('eth_getLogs', filter, [user])).toBe('query');
      for (const method of ['eth_getBalance', 'eth_call', 'eth_sendRawTransaction', 'wallet_unknown']) expect(roleForRequest(method, undefined, [user])).toBe('query');
      expect(roleForRequest('eth_getLogs', { topics: [other] }, [])).toBe('scan');
    }), { seed: SEED, numRuns: 96 });
  });
});
