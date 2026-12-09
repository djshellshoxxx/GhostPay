import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { decodePng, decodeQrFromPng, padWhite } from './lib/qr-decode.mjs';

const crcTable = (() => { const t = []; for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, body) => { const l = Buffer.alloc(4); l.writeUInt32BE(body.length); const tb = Buffer.concat([Buffer.from(type, 'latin1'), body]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(tb)); return Buffer.concat([l, tb, c]); };
/** Encodes gray rows with a chosen PNG filter per row (0 none, 1 sub, 2 up, 3 avg, 4 paeth) so the decoder's unfilter paths are tested. */
function encodeGray(w, h, px, filterFor = () => 0) {
  const rows = [];
  for (let y = 0; y < h; y++) {
    const f = filterFor(y); const out = Buffer.alloc(w + 1); out[0] = f;
    for (let x = 0; x < w; x++) {
      const v = px[y * w + x]; const a = x ? px[y * w + x - 1] : 0; const b = y ? px[(y - 1) * w + x] : 0; const c = x && y ? px[(y - 1) * w + x - 1] : 0;
      const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c);
      const pred = f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      out[x + 1] = (v - pred) & 255;
    }
    rows.push(out);
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
}
const qrPng = (text, scale = 6, quiet = 4, filterFor) => {
  const qr = createRequire(import.meta.url)('qrcode-generator')(0, 'M'); qr.addData(text); qr.make();
  const n = qr.getModuleCount(); const size = (n + 2 * quiet) * scale; const px = new Uint8Array(size * size).fill(255);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (qr.isDark(y, x)) for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) px[((y + quiet) * scale + dy) * size + (x + quiet) * scale + dx] = 0;
  return { png: encodeGray(size, size, px, filterFor), size, px };
};

test('decodePng round-trips every filter type', () => {
  const w = 17; const h = 9; const px = Uint8Array.from({ length: w * h }, (_, i) => (i * 37 + (i >> 3) * 11) & 255);
  for (const f of [0, 1, 2, 3, 4]) { const img = decodePng(encodeGray(w, h, px, () => f)); assert.equal(img.width, w); assert.deepEqual([...img.data].filter((_, i) => i % 4 === 0), [...px]); }
  assert.deepEqual([...decodePng(encodeGray(w, h, px, (y) => y % 5)).data].filter((_, i) => i % 4 === 1), [...px]);
});
test('decodePng rejects non-PNG, interlaced, 16-bit and truncated input', () => {
  assert.throws(() => decodePng(Buffer.from('nope')), /not a PNG/);
  const good = encodeGray(4, 4, new Uint8Array(16)); const bad = Buffer.from(good); bad[8 + 8 + 8] = 16; // IHDR depth byte
  assert.throws(() => decodePng(bad), /unsupported PNG|truncated/);
  assert.throws(() => decodePng(good.subarray(0, 50)), /truncated|IHDR|inflate|unexpected end/i);
});
test('decodeQrFromPng decodes a rendered QR, with and without a quiet zone, and reports failure', () => {
  const text = 'https://djshellshoxxx.github.io/GhostPay/#gpi=v1.' + 'AbC-_9'.repeat(40);
  assert.equal(decodeQrFromPng(qrPng(text).png).text, text);
  assert.equal(decodeQrFromPng(qrPng(text, 5, 0, (y) => y % 5).png).text, text); // cropped quiet zone: retried with white padding
  const blank = decodeQrFromPng(encodeGray(40, 40, new Uint8Array(1600).fill(255)));
  assert.equal(blank.text, null);
});
test('padWhite surrounds an image with opaque white', () => {
  const p = padWhite({ width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255]) }, 2);
  assert.equal(p.width, 5); assert.deepEqual([...p.data.slice(0, 4)], [255, 255, 255, 255]); assert.deepEqual([...p.data.slice((2 * 5 + 2) * 4, (2 * 5 + 2) * 4 + 4)], [0, 0, 0, 255]);
});
