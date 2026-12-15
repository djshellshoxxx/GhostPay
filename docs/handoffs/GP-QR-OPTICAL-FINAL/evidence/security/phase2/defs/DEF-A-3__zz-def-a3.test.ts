import { expect, it } from 'vitest';
import upstream from 'jsqr';
import { CONDITIONS, CORPUS_BASE_SEED, mixSeed, transferChunkImage } from './optical-corpus.testutil.js';
import { loadJsQrDecoder } from './readers.js';

// camera-composite, severe, (transfer, chunk, rescan) triples where jsQR 1.4.0 (upstream AND GhostPay's vendored copy)
// reports a "version 1" symbol with zero payload bytes inside a 435-byte version-14/16 image.
const PINNED = [[0, 1, 3], [3, 3, 3], [4, 0, 3]] as const;

it.each(PINNED)('transfer %i chunk %i rescan %i: the decoder must report no result (null), not an empty string', async (t, chunk, attempt) => {
  const ci = CONDITIONS.findIndex((c) => c.id === 'camera-composite');
  const { image } = transferChunkImage(ci, 3, mixSeed(CORPUS_BASE_SEED, 0x7a, ci, 3, t), chunk, attempt);
  const { frame } = image;
  const up = upstream(frame.data, frame.width, frame.height, { inversionAttempts: 'dontInvert' });
  expect(up?.data).toBe(''); // upstream has the same false positive: not introduced by GhostPay's two vendor repairs
  expect((await loadJsQrDecoder()).decode(frame)).toBeNull();
});
