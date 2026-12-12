/**
 * SA-01 regression (audit 2026-12-09; was the failing-first repro): `validatePayParams` bounds `bufferWei` only from below, so an out-of-range buffer (above
 * uint256, a fractional number, a string) passes validation, CT-1 encrypts the amount and asks the relayer for an input
 * proof, and only then viem's ABI encoder throws a raw, non-`CtError` error. DEVIATIONS item 18 says every raw viem
 * error is mapped. Synthetic fixtures; fake SDK port; no network.
 * Command: npx --no -- vitest run src/regression.audit-SA-01.test.ts --coverage=false
 */
import { describe, expect, it } from 'vitest';
import { ZamaBackend, type ZamaSdkPort } from './backends/zama.js';
import { evidence } from './backends/zama.testutil.js';
import { encodePayConfidential } from './calldata.js';
import { CtError } from './errors.js';
import { CT1_MANIFEST, type CtManifest } from './manifest.js';
import { ROUTER, TOKEN, payParams } from './fixtures.testutil.js';
import type { CtPayParams } from './types.js';

const { handle: H, inputProof: PROOF } = evidence(11155111);
const PINNED: CtManifest = {
  ...CT1_MANIFEST,
  chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([k, c]) => [k, { ...c, ghostpay: { router: ROUTER, tokens: [TOKEN] } }])),
};

function countingPort(): { port: ZamaSdkPort; encrypts: () => number } {
  let n = 0;
  const port: ZamaSdkPort = {
    open: () =>
      Promise.resolve({
        encrypt: () => {
          n += 1;
          return Promise.resolve({ handle: H, inputProof: PROOF });
        },
        decryptValue: () => Promise.reject(new Error('unused')),
        decryptPublic: () => Promise.reject(new Error('unused')),
        close: () => undefined,
      }),
  };
  return { port, encrypts: () => n };
}

const BAD_BUFFERS: readonly [string, unknown][] = [
  ['above uint256', 2n ** 256n],
  ['fractional number', 1.5],
];

describe('SA-01 regression: bufferWei is range-checked before encryption', () => {
  for (const [name, bufferWei] of BAD_BUFFERS) {
    it(`encodePayConfidential refuses a ${name} buffer with INVALID_INPUT`, () => {
      const p = { ...payParams({ chainId: 11155111 }), bufferWei } as unknown as CtPayParams;
      let caught: unknown;
      try {
        encodePayConfidential(p, { handle: H, inputProof: PROOF });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(CtError);
      expect((caught as CtError).code).toBe('INVALID_INPUT');
    });

    it(`ZamaBackend.buildPayCalldata refuses a ${name} buffer before any encryption`, async () => {
      const { port, encrypts } = countingPort();
      const b = new ZamaBackend(port, PINNED);
      const p = { ...payParams({ chainId: 11155111 }), bufferWei } as unknown as CtPayParams;
      let caught: unknown;
      try {
        await b.buildPayCalldata(p);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(CtError);
      expect((caught as CtError).code).toBe('INVALID_INPUT');
      // No relayer input-proof request should have been made for a call that cannot be encoded.
      expect(encrypts()).toBe(0);
    });
  }
});
