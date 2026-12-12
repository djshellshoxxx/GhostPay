/**
 * Synthetic optical-degradation corpus run through the vendored jsQR decoder, the decodeQrImage boundary and the
 * multipart parse/assemble path (GP-QR-OPTICAL-FINAL, lane A).
 *
 * HARD invariant (every attempt, every severity, every condition): the decoder returns null or EXACTLY the encoded
 * source text, and never throws. A degraded image may fail to decode; it may never decode to different text.
 * Success-rate floors are asserted only for cells measured at 100% in the full tier (see RELIABLE_LEVELS).
 * A raw decoder result of '' (false-positive locator hit, DEF-A-3) is reported separately: every in-repo consumer filters
 * it (boundedText, camera length guard), and it is never a payload. A NON-EMPTY wrong string must never occur.
 *
 * Fast tier (default): QR_OPTICAL_N defaults to 3 replicates per condition x severity (a prefix of the full tier).
 * Full tier: QR_OPTICAL_FULL=1 (QR_OPTICAL_N, default 120) writes evidence/optical/optical-results.json.
 * SYNTHETIC ONLY: this is not physical-device or real-camera qualification.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { QrExchangeError } from './errors.js';
import { MAX_CHUNK_TEXT_LEN, parseChunk } from './multipart.js';
import {
  buildSourceCodes, cellSeed, CONDITIONS, CORPUS_BASE_SEED, frameHash, generateImage, mixSeed, mulberry32, pickSource,
  rasterizeAt, runCell, runTransfer, SEVERITIES, toFrame, transferChunkImage,
  type CellResult, type TransferResult,
} from './optical-corpus.testutil.js';
import { decodeQrImage, loadJsQrDecoder, type Canvas2dLike, type Frame } from './readers.js';

const FULL = process.env['QR_OPTICAL_FULL'] === '1';
const REPLICATES = FULL ? Number(process.env['QR_OPTICAL_N'] ?? '120') : Number(process.env['QR_OPTICAL_N'] ?? '3');
const TRANSFER_SEEDS = FULL ? 6 : 1;
const TRANSFER_RETRIES = 3;
const PRNG_REFERENCE: readonly number[] = [979_728, 306_752, 484_205];
const TEST_TIMEOUT = FULL ? 3_600_000 : 120_000;

/**
 * Conditions x severity levels measured at 100% decode success over the full tier (see
 * evidence/optical/optical-results.json). Only these cells carry a success floor; every other cell is
 * measurement-only and is held to the hard no-wrong-payload invariant.
 */
const RELIABLE_LEVELS: Readonly<Record<string, readonly number[]>> = {
  'baseline': [0, 1, 2, 3],
  'scale-down-nearest': [0],
  'scale-down-bilinear': [0],
  'scale-up-nearest': [0, 1],
  'scale-up-bilinear': [0, 1, 2],
  'rotate': [0],
  'blur-defocus-disc': [0, 1],
  'blur-gaussian': [0, 1],
  'blur-motion': [0, 1],
  'brightness': [0, 1, 2],
  'contrast': [0],
  'noise-gaussian': [0, 1],
  'jpeg-like': [0, 1, 2, 3],
  'illum-gradient': [0, 1],
  'illum-vignette': [0, 1, 2],
  'illum-shadow': [0, 1],
  'illum-glare': [0],
  'screen-capture': [0, 1],
};

const sources = buildSourceCodes();
const decoder = await loadJsQrDecoder();
const cells: CellResult[] = [];
const transfers: TransferResult[] = [];
const imagePath: { condition: string; severity: string; attempts: number; mismatches: number; nulls: number }[] = [];
const timings = { startedAt: Date.now() };
const knownGaps: Record<string, unknown> = {};

describe('optical corpus: generator contract', () => {
  it('builds the six documented source codes and decodes each crisp raster exactly', () => {
    expect(sources.map((s) => s.id)).toEqual(['short-L', 'short-M', 'chunk-L', 'chunk-M', 'maxchunk-L', 'maxchunk-M']);
    for (const s of sources) {
      const frame = toFrame(rasterizeAt(s.matrix, 4));
      expect(decoder.decode(frame), s.id).toBe(s.text);
    }
    const short = sources.filter((s) => s.cls === 'short');
    const chunk = sources.filter((s) => s.cls === 'chunk');
    const max = sources.filter((s) => s.cls === 'maxchunk');
    for (const s of chunk) {
      expect(s.text.startsWith('GPQ1/')).toBe(true);
      expect(s.bytes).toBeGreaterThan(400);
      expect(s.bytes).toBeLessThan(500);
      expect(parseChunk(s.text).data.length).toBe(400);
    }
    for (const s of max) {
      expect(s.text.length).toBeGreaterThanOrEqual(700);
      expect(s.text.length).toBeLessThanOrEqual(MAX_CHUNK_TEXT_LEN);
      expect(parseChunk(s.text).data.length).toBe(700);
    }
    for (const s of short) expect(s.bytes).toBeLessThan(120);
    expect(sources.every((s) => s.matrix.version >= 1 && s.matrix.version <= 40)).toBe(true);
  });

  it('is fully deterministic: same seed, same pixels; different seed, different noise; params are recorded', () => {
    const src = sources[3]!;
    for (let ci = 0; ci < CONDITIONS.length; ci++) {
      const cond = CONDITIONS[ci]!;
      const seed = cellSeed(CORPUS_BASE_SEED, ci, 2, 0);
      const a = generateImage(src, cond, 2, seed);
      const b = generateImage(src, cond, 2, seed);
      expect(frameHash(a.frame), cond.id).toBe(frameHash(b.frame));
      expect(a.params, cond.id).toEqual(b.params);
      expect(a.params.condition).toBe(cond.id);
      expect(a.params.severity).toBe('strong');
      expect(a.params.seed).toBe(seed);
      expect(Object.keys(a.params.transform).length, cond.id).toBeGreaterThan(0);
      expect(a.frame.data.length).toBe(a.frame.width * a.frame.height * 4);
    }
    const noisy = CONDITIONS.findIndex((c) => c.id === 'noise-gaussian');
    const n1 = generateImage(src, CONDITIONS[noisy]!, 1, 1);
    const n2 = generateImage(src, CONDITIONS[noisy]!, 1, 2);
    expect(frameHash(n1.frame)).not.toBe(frameHash(n2.frame));
  });

  it('seeded PRNG and seed mixing are stable', () => {
    const r = mulberry32(12345);
    expect([r(), r(), r()].map((v) => Math.round(v * 1e6))).toEqual(PRNG_REFERENCE);
    expect(mixSeed(1, 2, 3)).toBe(mixSeed(1, 2, 3));
    expect(mixSeed(1, 2, 3)).not.toBe(mixSeed(3, 2, 1));
  });

  it('the fast tier is a prefix of the full tier: replicate seeds and sources do not depend on N', () => {
    expect(cellSeed(CORPUS_BASE_SEED, 4, 2, 1)).toBe(cellSeed(CORPUS_BASE_SEED, 4, 2, 1));
    const picked = [0, 1, 2, 3, 4, 5].map((r) => pickSource(sources, 4, 1, r).id);
    expect(new Set(picked).size).toBe(6);
  });
});

describe(`optical corpus: ${FULL ? 'FULL' : 'fast'} tier (${String(REPLICATES)} replicates per condition x severity)`, () => {
  for (let ci = 0; ci < CONDITIONS.length; ci++) {
    const cond = CONDITIONS[ci]!;
    it(`${cond.id}: never a wrong payload, never throws; floors only where measured reliable`, () => {
      for (let level = 0; level < SEVERITIES.length; level++) {
        const r = runCell(decoder, sources, ci, level, REPLICATES);
        cells.push(r);
        const where = `${cond.id}/${SEVERITIES[level] as string}`;
        // hard invariants
        expect(r.wrong, `${where}: decoded text differs from the encoded source`).toBe(0);
        expect(r.threw, `${where}: decoder threw`).toBe(0);
        expect(r.successes + r.failures + r.emptyString, where).toBe(r.attempts);
        // multipart path: a decode is accepted only if parseChunk agrees with the source chunk; failures are counted
        expect(r.multipart.corruptAccepted, `${where}: corrupt chunk accepted`).toBe(0);
        expect(r.multipart.parseRejected, `${where}: decoder returned text that parseChunk rejected`).toBe(0);
        expect(r.multipart.accepted + r.multipart.decodeFailed + r.multipart.emptyFiltered, where).toBe(r.multipart.attempts);
        // measured-reliable floor
        if ((RELIABLE_LEVELS[cond.id] ?? []).includes(level)) {
          expect(r.successes, `${where}: measured 100% reliable, now ${String(r.successes)}/${String(r.attempts)}`).toBe(r.attempts);
        }
      }
    }, TEST_TIMEOUT);
  }
});

describe('optical corpus: multipart transfers under degradation (Assembler)', () => {
  const picks: readonly (readonly [string, number])[] = FULL
    ? CONDITIONS.flatMap((c) => SEVERITIES.map((_, level) => [c.id, level] as const))
    : [['baseline', 2], ['jpeg-like', 0], ['blur-gaussian', 0], ['noise-gaussian', 1], ['perspective', 1], ['illum-gradient', 2], ['obstruct-finder', 3]];
  it.each(picks)('%s level %i: complete payload is byte-identical to the original, or the transfer is incomplete', (id, level) => {
    const ci = CONDITIONS.findIndex((c) => c.id === id);
    for (let t = 0; t < TRANSFER_SEEDS; t++) {
      const res = runTransfer(decoder, ci, level, TRANSFER_RETRIES, mixSeed(CORPUS_BASE_SEED, 0x7a, ci, level, t));
      transfers.push(res);
      expect(res.wrongDecodes, `${id}/${String(level)}`).toBe(0);
      if (res.complete) expect(res.payloadMatches, `${id}/${String(level)}: complete payload differs`).toBe(true);
      if (id === 'baseline') expect(res.complete).toBe(true);
    }
  }, TEST_TIMEOUT);
});

describe('optical corpus: through decodeQrImage (platform bitmap -> canvas -> jsQR)', () => {
  const fakeEnv = (frame: Frame) => {
    const canvas: Canvas2dLike = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: () => undefined, getImageData: () => frame }),
    };
    return { createImageBitmap: () => Promise.resolve({ width: frame.width, height: frame.height, close: () => undefined }), document: { createElement: () => canvas } };
  };

  it('returns exactly what the raw decoder returns for sampled corpus frames, never different text', async () => {
    let attempts = 0, mismatches = 0, nulls = 0;
    for (let ci = 0; ci < CONDITIONS.length; ci++) {
      const cond = CONDITIONS[ci]!;
      for (const level of [0, 3]) {
        const source = pickSource(sources, ci, level, 1);
        const img = generateImage(source, cond, level, cellSeed(CORPUS_BASE_SEED, ci, level, 1));
        let text: string | null = null;
        try {
          text = await decodeQrImage({ type: 'image/png', size: 1000 }, { env: fakeEnv(img.frame) });
        } catch (e) {
          expect(e).toBeInstanceOf(QrExchangeError);
        }
        attempts++;
        if (text === null) nulls++;
        else if (text !== source.text) mismatches++;
        expect(text === null || text === source.text, `${cond.id}/${String(level)}`).toBe(true);
      }
    }
    imagePath.push({ condition: 'all', severity: 'mild+severe', attempts, mismatches, nulls });
    expect(mismatches).toBe(0);
    expect(attempts).toBe(CONDITIONS.length * 2);
  }, TEST_TIMEOUT);
});

describe('optical corpus: DEF-A-3 false-positive locator hits (pinned frames)', () => {
  /** camera-composite / severe rescans (transfer index, chunk index, attempt) where the raw decoder returned ''. */
  const PINNED = [[0, 1, 3], [3, 3, 3], [4, 0, 3]] as const;
  it('a raw empty result is never surfaced as text by decodeQrImage, and is never a different non-empty string', async () => {
    const ci = CONDITIONS.findIndex((c) => c.id === 'camera-composite');
    const rawResults: string[] = [];
    for (const [t, chunk, attempt] of PINNED) {
      const { image, source } = transferChunkImage(ci, 3, mixSeed(CORPUS_BASE_SEED, 0x7a, ci, 3, t), chunk, attempt);
      const raw = decoder.decode(image.frame);
      expect(raw === null || raw === '' || raw === source.text, `t${String(t)} chunk${String(chunk)}`).toBe(true);
      rawResults.push(raw === null ? 'null' : raw === '' ? "''" : 'source');
      const text = await decodeQrImage({ type: 'image/png', size: 1000 }, {
        env: {
          createImageBitmap: () => Promise.resolve({ width: image.frame.width, height: image.frame.height, close: () => undefined }),
          document: { createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage: () => undefined, getImageData: () => image.frame }) }) },
        },
      });
      expect(text === null || text === source.text).toBe(true);
    }
    knownGaps['DEF-A-3'] = { frames: PINNED.length, rawDecoderResults: rawResults, note: "raw loadJsQrDecoder().decode returns '' for these false-positive hits; decodeQrImage returns null" };
  });
});

afterAll(() => {
  if (!FULL) return;
  const outDir = process.env['QR_OPTICAL_EVIDENCE_DIR'] ?? fileURLToPath(new URL('../../../docs/handoffs/GP-QR-OPTICAL-FINAL/evidence/optical/', import.meta.url));
  mkdirSync(outDir, { recursive: true });
  const jsqrPath = new URL('./vendor/jsqr-1.4.0.mjs', import.meta.url);
  const jsqrSha = createHash('sha256').update(readFileSync(jsqrPath)).digest('hex');
  const round = (v: number): number => Math.round(v * 10) / 10;
  const byCondition = CONDITIONS.map((cond) => ({
    id: cond.id,
    family: cond.family,
    description: cond.description,
    severities: cells
      .filter((c) => c.condition === cond.id)
      .map((c) => ({
        severity: c.severity,
        attempts: c.attempts,
        successes: c.successes,
        failures: c.failures,
        emptyString: c.emptyString,
        wrongPayload: c.wrong,
        decoderThrew: c.threw,
        successRate: c.attempts === 0 ? 0 : Math.round((c.successes / c.attempts) * 10_000) / 10_000,
        bySource: c.bySource,
        multipart: c.multipart,
        frameWidthRange: c.frameWidthRange,
        durationMs: round(c.durationMs),
        decodeMs: round(c.decodeMs),
        seeds: c.seeds,
        paramsSample: c.paramsSample,
      })),
  }));
  const sum = (f: (c: CellResult) => number): number => cells.reduce((a, c) => a + f(c), 0);
  const json = {
    schema: 'gp-qr-optical-results/1',
    note: 'SYNTHETIC degradation corpus decoded by the vendored jsQR 1.4.0 wrapper. Not physical-device or real-camera qualification.',
    generatedAt: new Date().toISOString(),
    tier: 'full',
    nodeVersion: process.version,
    platform: `${process.platform}-${process.arch}`,
    jsqrVendoredFile: 'packages/qr-exchange/src/vendor/jsqr-1.4.0.mjs',
    jsqrVendoredSha256: jsqrSha,
    baseSeed: `0x${CORPUS_BASE_SEED.toString(16)}`,
    seedDerivation: 'cellSeed(baseSeed, conditionIndex, level, replicate) = mixSeed(...) (see optical-corpus.testutil.ts)',
    replicatesPerCell: REPLICATES,
    sources: sources.map((s) => ({ id: s.id, class: s.cls, ecc: s.ecc, version: s.version, utf8Bytes: s.bytes, textLength: s.text.length })),
    totals: {
      attempts: sum((c) => c.attempts),
      successes: sum((c) => c.successes),
      failuresNull: sum((c) => c.failures),
      emptyString: sum((c) => c.emptyString),
      wrongPayload: sum((c) => c.wrong),
      decoderThrew: sum((c) => c.threw),
      multipartAttempts: sum((c) => c.multipart.attempts),
      multipartAccepted: sum((c) => c.multipart.accepted),
      multipartDecodeFailed: sum((c) => c.multipart.decodeFailed),
      multipartEmptyFiltered: sum((c) => c.multipart.emptyFiltered),
      multipartParseRejected: sum((c) => c.multipart.parseRejected),
      multipartCorruptAccepted: sum((c) => c.multipart.corruptAccepted),
      durationMs: round(Date.now() - timings.startedAt),
    },
    conditions: byCondition,
    transfers: {
      retriesPerChunk: TRANSFER_RETRIES,
      runs: transfers.length,
      complete: transfers.filter((t) => t.complete).length,
      completeWithWrongPayload: transfers.filter((t) => t.complete && !t.payloadMatches).length,
      wrongDecodes: transfers.reduce((a, t) => a + t.wrongDecodes, 0),
      emptyResults: transfers.reduce((a, t) => a + t.emptyResults, 0),
      assemblerRejected: transfers.reduce((a, t) => a + t.assemblerRejected, 0),
      detail: transfers,
    },
    decodeQrImagePath: imagePath,
    knownGaps,
  };
  writeFileSync(join(outDir, 'optical-results.json'), `${JSON.stringify(json, null, 2)}\n`);
});
