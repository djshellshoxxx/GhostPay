import qrcode from 'qrcode-generator';
import { describe, expect, it, vi } from 'vitest';
import { qrMatrix, qrSvgPath, type QrMatrix } from './generate.js';
import { loadJsQrDecoder } from './readers.js';

/** Read the generated module bitmap using the independently implemented jsQR decoder. */
async function scannedText(matrix: QrMatrix): Promise<string | null> {
  const scale = 5;
  const side = matrix.size + 8;
  const width = side * scale;
  const data = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (!matrix.dark[y * matrix.size + x]) continue;
      for (let py = 0; py < scale; py++) {
        for (let px = 0; px < scale; px++) {
          const offset = (((y + 4) * scale + py) * width + (x + 4) * scale + px) * 4;
          data[offset] = 0;
          data[offset + 1] = 0;
          data[offset + 2] = 0;
        }
      }
    }
  }
  return (await loadJsQrDecoder()).decode({ data, width, height: width });
}

describe('shared QR generator interoperability', () => {
  it.each([
    'invoice-GP1:abc-123',
    'Résumé — 日本語 — مرحبا — Привет — 😀',
    'Emoji graphemes: 👩🏽‍💻 and 🇨🇦',
  ])('preserves exact UTF-8 payloads when scanned: %s', async (text) => {
    for (const ecc of ['L', 'M'] as const) {
      const matrix = qrMatrix(text, ecc);
      expect(matrix.size).toBe(17 + matrix.version * 4);
      expect(await scannedText(matrix)).toBe(text);
    }
  });

  it('does not silently change unpaired UTF-16 surrogates into replacement characters', () => {
    for (const value of ['\uD800', '\uDC00', 'A\uD800B']) {
      expect(() => qrMatrix(value)).toThrowError(expect.objectContaining({ code: 'BAD_INPUT' }));
    }
  });

  it('rejects byte-size overflows before asking the generator to build a matrix', () => {
    expect(() => qrMatrix('x'.repeat(2954), 'L')).toThrowError(expect.objectContaining({ code: 'QR_TOO_LONG' }));
    expect(() => qrMatrix('x'.repeat(2332), 'M')).toThrowError(expect.objectContaining({ code: 'QR_TOO_LONG' }));
    expect(() => qrMatrix('界'.repeat(985), 'L')).toThrowError(expect.objectContaining({ code: 'QR_TOO_LONG' }));
  });

  it('rejects untrusted inconsistent matrix dimensions instead of generating a misleading SVG path', () => {
    const bad = [
      { size: 21, version: 1, dark: [true] },
      { size: 21, version: 2, dark: Array<boolean>(441).fill(false) },
      { size: Infinity, version: 1, dark: [] },
      { size: 21, version: 1, dark: [1, ...Array<boolean>(440).fill(false)] as unknown as boolean[] },
    ];
    for (const matrix of bad) {
      expect(() => qrSvgPath(matrix)).toThrowError(expect.objectContaining({ code: 'BAD_INPUT' }));
    }
  });
});

/**
 * Documented byte-mode capacities of QR version 40 (ISO/IEC 18004 capacity table).
 * Written out here on purpose: boundary expectations come from the standard, not from reading `generate.ts`.
 */
const DOCUMENTED_CAP = { L: 2953, M: 2331 } as const;
const LEVELS = ['L', 'M'] as const;

/** The documented refusal: a typed capacity error, not BAD_INPUT or a generator failure leaking through. */
function expectTooLong(run: () => unknown): void {
  expect(run).toThrowError(expect.objectContaining({ code: 'QR_TOO_LONG' }));
}

type Composition = 'ascii' | 'cjk3' | 'latin2' | 'emoji4';
const MULTIBYTE: readonly Composition[] = ['cjk3', 'latin2', 'emoji4'];

/** Reproducible public test text (printable ASCII); not an invoice or key material. */
function asciiText(length: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~:/?#=&';
  let state = 2331;
  let text = '';
  for (let index = 0; index < length; index++) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    text += alphabet.charAt((state >>> 24) % alphabet.length);
  }
  return text;
}

/**
 * Text whose UTF-8 encoding is exactly `bytes` long. Multibyte kinds repeat one character
 * (3-byte U+65E5, 2-byte U+00E9, 4-byte U+1F600) and pad the remainder with ASCII `a`.
 */
function exactBytes(kind: Composition, bytes: number): string {
  switch (kind) {
    case 'ascii': return asciiText(bytes);
    case 'cjk3': return '日'.repeat(Math.floor(bytes / 3)) + 'a'.repeat(bytes % 3);
    case 'latin2': return 'é'.repeat(Math.floor(bytes / 2)) + 'a'.repeat(bytes % 2);
    case 'emoji4': return '😀'.repeat(Math.floor(bytes / 4)) + 'a'.repeat(bytes % 4);
  }
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

function span(from: number, to: number): number[] {
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

describe('shared QR generator byte-capacity boundary (documented caps L 2953, M 2331)', () => {
  it('builds the fixtures at their exact documented byte lengths', () => {
    for (const level of LEVELS) {
      for (const kind of ['ascii', ...MULTIBYTE] as const) {
        for (const n of [DOCUMENTED_CAP[level] - 1, DOCUMENTED_CAP[level], DOCUMENTED_CAP[level] + 1]) {
          expect(utf8Length(exactBytes(kind, n))).toBe(n);
        }
      }
    }
    expect(utf8Length('日'.repeat(984) + 'a')).toBe(DOCUMENTED_CAP.L);
  });

  it.each(LEVELS)('accepts exactly the documented maximum of ASCII bytes at level %s and scans back the identical text', async (level) => {
    const text = exactBytes('ascii', DOCUMENTED_CAP[level]);
    const matrix = qrMatrix(text, level);
    expect(matrix.version).toBe(40);
    expect(matrix.size).toBe(177);
    expect(matrix.dark).toHaveLength(177 * 177);
    expect(await scannedText(matrix)).toBe(text);
  });

  it.each(LEVELS)('accepts exactly the documented maximum of multibyte UTF-8 bytes at level %s and scans back', async (level) => {
    for (const kind of MULTIBYTE) {
      const text = exactBytes(kind, DOCUMENTED_CAP[level]);
      const matrix = qrMatrix(text, level);
      expect(matrix.version).toBe(40);
      expect(await scannedText(matrix)).toBe(text);
    }
  });

  it('accepts 984 x U+65E5 plus one ASCII byte (2953 bytes, 985 code units) at level L and scans back', async () => {
    const text = '日'.repeat(984) + 'a';
    expect(text.length).toBe(985);
    expect(await scannedText(qrMatrix(text, 'L'))).toBe(text);
  });

  it('still refuses 2954 bytes at level L and 2332 bytes at level M', () => {
    expectTooLong(() => qrMatrix(exactBytes('ascii', DOCUMENTED_CAP.L + 1), 'L'));
    expectTooLong(() => qrMatrix(exactBytes('ascii', DOCUMENTED_CAP.M + 1), 'M'));
  });

  it.each(LEVELS)('refuses the multibyte +1 case at level %s on the byte count, not the code-unit count', (level) => {
    for (const kind of MULTIBYTE) {
      const text = exactBytes(kind, DOCUMENTED_CAP[level] + 1);
      expect(text.length).toBeLessThanOrEqual(DOCUMENTED_CAP[level]);
      expectTooLong(() => qrMatrix(text, level));
    }
  });

  it('reaches the encoder at each cap but never at cap + 1 (positive control for the spy)', () => {
    const encode = vi.spyOn(qrcode, 'stringToBytes');
    try {
      for (const level of LEVELS) {
        encode.mockClear();
        qrMatrix(exactBytes('ascii', DOCUMENTED_CAP[level]), level);
        expect(encode).toHaveBeenCalled();
        encode.mockClear();
        for (const kind of ['ascii', ...MULTIBYTE] as const) {
          expectTooLong(() => qrMatrix(exactBytes(kind, DOCUMENTED_CAP[level] + 1), level));
        }
        expect(encode).not.toHaveBeenCalled();
      }
    } finally {
      encode.mockRestore();
    }
  });

  describe('deterministic sweep: accept iff bytes <= documented cap', () => {
    function sweep(kind: Composition, level: 'L' | 'M', lengths: readonly number[]): { accepted: number; refused: number } {
      let accepted = 0;
      let refused = 0;
      for (const n of lengths) {
        const text = exactBytes(kind, n);
        expect(utf8Length(text)).toBe(n);
        if (n <= DOCUMENTED_CAP[level]) {
          const matrix = qrMatrix(text, level);
          expect(matrix.size).toBe(17 + matrix.version * 4);
          expect(matrix.version).toBeGreaterThanOrEqual(1);
          expect(matrix.version).toBeLessThanOrEqual(40);
          expect(matrix.dark).toHaveLength(matrix.size * matrix.size);
          accepted++;
        } else {
          expectTooLong(() => qrMatrix(text, level));
          refused++;
        }
      }
      return { accepted, refused };
    }

    it.each(LEVELS)('ASCII, every n in [2900, 2960] at level %s (61 cases)', (level) => {
      const expected = level === 'L' ? { accepted: 54, refused: 7 } : { accepted: 0, refused: 61 };
      expect(sweep('ascii', level, span(2900, 2960))).toEqual(expected);
    });

    it('ASCII, every n in [2301, 2361] around the level M cap (61 cases)', () => {
      expect(sweep('ascii', 'M', span(DOCUMENTED_CAP.M - 30, DOCUMENTED_CAP.M + 30))).toEqual({ accepted: 31, refused: 30 });
    });

    it.each(MULTIBYTE)('%s text, every n within 12 bytes of each cap at both levels (50 cases)', (kind) => {
      expect(sweep(kind, 'L', span(DOCUMENTED_CAP.L - 12, DOCUMENTED_CAP.L + 12))).toEqual({ accepted: 13, refused: 12 });
      expect(sweep(kind, 'M', span(DOCUMENTED_CAP.M - 12, DOCUMENTED_CAP.M + 12))).toEqual({ accepted: 13, refused: 12 });
    });
  });
});
