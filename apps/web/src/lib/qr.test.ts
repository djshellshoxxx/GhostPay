import { loadJsQrDecoder } from '@ghostpay/qr-exchange';
import qrcode from 'qrcode-generator';
import { describe, expect, it, vi } from 'vitest';
import { makeQr, qrPath, qrSvgText, qrViewSize, type QrMatrix } from './qr';

/** Decode actual rasterized modules, including a quiet zone, with the camera's independent reader. */
async function readQr(matrix: QrMatrix): Promise<string | null> {
  const scale = 4;
  const side = (matrix.size + 8) * scale;
  const data = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const row = Math.floor(y / scale) - 4;
      const column = Math.floor(x / scale) - 4;
      if (row >= 0 && column >= 0 && row < matrix.size && column < matrix.size && matrix.dark[row * matrix.size + column]) {
        const offset = (y * side + x) * 4;
        data[offset] = data[offset + 1] = data[offset + 2] = 0;
      }
    }
  }
  return (await loadJsQrDecoder()).decode({ data, width: side, height: side });
}

describe('qr', () => {
  it('builds a square matrix and a path from it', () => {
    const m = makeQr('https://app.test/#gpi=v1.abc');
    expect(m.dark).toHaveLength(m.size * m.size);
    expect(m.size).toBeGreaterThanOrEqual(21);
    // Finder pattern corner module is always dark.
    expect(m.dark[0]).toBe(true);
    const path = qrPath(m);
    expect(path.startsWith('M4 4h1v1h-1z')).toBe(true);
    expect(qrViewSize(m)).toBe(m.size + 8);
  });
  it('is deterministic', () => {
    expect(makeQr('same').dark).toEqual(makeQr('same').dark);
    expect(makeQr('same').dark).not.toEqual(makeQr('different text').dark);
  });
  it.each(['Café', '日本語の領収書', 'إيصال الدفع', 'Receipt 🧾'])('round-trips exact UTF-8 text: %s', async (text) => {
    expect(await readQr(makeQr(text))).toBe(text);
  });
  it('rejects over-capacity text before invoking the QR encoder', () => {
    const encode = vi.spyOn(qrcode, 'stringToBytes');
    try {
      expect(() => makeQr('x'.repeat(100_000))).toThrow(/too long for a QR/);
      expect(() => makeQr('日'.repeat(1000))).toThrow(/too long for a QR/);
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });
  it.each(['broken\uD800', '\uDFFFtail'])('rejects malformed Unicode rather than changing its bytes', (text) => {
    expect(() => makeQr(text)).toThrow(/invalid Unicode/);
  });
  it('produces standalone SVG text with only numbers and a fixed path', () => {
    const svg = qrSvgText(makeQr('hello'));
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(svg).not.toMatch(/script|onload|href/i);
  });
  it('rejects malformed matrices instead of producing misleading SVG output', () => {
    expect(() => qrSvgText({ size: 2, dark: [true] })).toThrow(/Invalid QR matrix/);
    expect(() => qrPath({ size: -1, dark: [] })).toThrow(/Invalid QR matrix/);
    expect(() => qrSvgText({ size: 178, dark: [] })).toThrow(/Invalid QR matrix/);
    expect(() => qrPath({ size: 1, dark: [1 as unknown as boolean] })).toThrow(/Invalid QR matrix/);
  });
  it('fails clearly when the text is too long for a QR code', () => {
    expect(() => makeQr('x'.repeat(5000))).toThrow(/too long for a QR/);
  });
});

/**
 * Documented byte-mode capacity of QR version 40 at error correction L (ISO/IEC 18004 capacity table).
 * Written out here on purpose: boundary expectations come from the standard, not from reading `qr.ts`.
 */
const DOCUMENTED_CAP_L = 2953;
const TOO_LONG = /too long for a QR/;

type Composition = 'ascii' | 'cjk3' | 'latin2' | 'emoji4';
const MULTIBYTE: readonly Composition[] = ['cjk3', 'latin2', 'emoji4'];

/** Reproducible public test text (printable ASCII); not an invoice or key material. */
function asciiText(length: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~:/?#=&';
  let state = 2953;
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

describe('qr byte-capacity boundary (documented cap 2953 bytes at level L)', () => {
  it('builds the fixtures at their exact documented byte lengths', () => {
    expect(utf8Length('日'.repeat(984) + 'a')).toBe(DOCUMENTED_CAP_L);
    for (const kind of ['ascii', ...MULTIBYTE] as const) {
      for (const n of [DOCUMENTED_CAP_L - 1, DOCUMENTED_CAP_L, DOCUMENTED_CAP_L + 1]) {
        expect(utf8Length(exactBytes(kind, n))).toBe(n);
      }
    }
  });

  it('accepts exactly 2953 ASCII bytes and scans back the identical text', async () => {
    const text = exactBytes('ascii', DOCUMENTED_CAP_L);
    const matrix = makeQr(text);
    expect(matrix.size).toBe(177);
    expect(matrix.dark).toHaveLength(177 * 177);
    expect(await readQr(matrix)).toBe(text);
  });

  it('accepts exactly 2953 UTF-8 bytes of multibyte text (984 x U+65E5 plus one ASCII byte) and scans back', async () => {
    const text = '日'.repeat(984) + 'a';
    expect(text.length).toBe(985);
    const matrix = makeQr(text);
    expect(matrix.size).toBe(177);
    expect(await readQr(matrix)).toBe(text);
  });

  it.each(['latin2', 'emoji4'] as const)('accepts exactly 2953 bytes of %s text and scans back', async (kind) => {
    const text = exactBytes(kind, DOCUMENTED_CAP_L);
    const matrix = makeQr(text);
    expect(matrix.size).toBe(177);
    expect(await readQr(matrix)).toBe(text);
  });

  it('refuses 2954 ASCII bytes with the too-long error', () => {
    expect(() => makeQr(exactBytes('ascii', DOCUMENTED_CAP_L + 1))).toThrow(TOO_LONG);
  });

  it('refuses the multibyte +1 case (984 x U+65E5 plus two ASCII bytes = 2954 bytes) on the byte count, not the code-unit count', () => {
    const text = '日'.repeat(984) + 'ab';
    expect(text.length).toBeLessThanOrEqual(DOCUMENTED_CAP_L);
    expect(utf8Length(text)).toBe(DOCUMENTED_CAP_L + 1);
    expect(() => makeQr(text)).toThrow(TOO_LONG);
  });

  it.each(MULTIBYTE)('refuses 2954 bytes of %s text on the byte count', (kind) => {
    const text = exactBytes(kind, DOCUMENTED_CAP_L + 1);
    expect(text.length).toBeLessThanOrEqual(DOCUMENTED_CAP_L);
    expect(() => makeQr(text)).toThrow(TOO_LONG);
  });

  it('reaches the encoder at the cap but never at cap + 1 (positive control for the spy)', () => {
    const encode = vi.spyOn(qrcode, 'stringToBytes');
    try {
      makeQr(exactBytes('ascii', DOCUMENTED_CAP_L));
      expect(encode).toHaveBeenCalled();
      encode.mockClear();
      for (const kind of ['ascii', ...MULTIBYTE] as const) {
        expect(() => makeQr(exactBytes(kind, DOCUMENTED_CAP_L + 1))).toThrow(TOO_LONG);
      }
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  describe('deterministic sweep: accept iff bytes <= 2953', () => {
    function sweep(kind: Composition, lengths: readonly number[]): { accepted: number; refused: number } {
      let accepted = 0;
      let refused = 0;
      for (const n of lengths) {
        const text = exactBytes(kind, n);
        expect(utf8Length(text)).toBe(n);
        if (n <= DOCUMENTED_CAP_L) {
          const matrix = makeQr(text);
          expect((matrix.size - 17) % 4).toBe(0);
          expect(matrix.size).toBeGreaterThanOrEqual(21);
          expect(matrix.size).toBeLessThanOrEqual(177);
          expect(matrix.dark).toHaveLength(matrix.size * matrix.size);
          accepted++;
        } else {
          expect(() => makeQr(text)).toThrow(TOO_LONG);
          refused++;
        }
      }
      return { accepted, refused };
    }

    it('ASCII, every n in [2900, 2960] (61 cases)', () => {
      expect(sweep('ascii', span(2900, 2960))).toEqual({ accepted: 54, refused: 7 });
    });

    it.each(MULTIBYTE)('%s text, every n in [2941, 2965] (25 cases)', (kind) => {
      expect(sweep(kind, span(DOCUMENTED_CAP_L - 12, DOCUMENTED_CAP_L + 12))).toEqual({ accepted: 13, refused: 12 });
    });
  });
});
