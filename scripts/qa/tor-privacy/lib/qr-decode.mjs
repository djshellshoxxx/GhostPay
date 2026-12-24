// Minimal PNG decoder (8-bit, non-interlaced, colour types 0/2/3/4/6; zlib from node builtins) plus QR decoding with the
// repository's own jsqr dependency (resolved from node_modules). Used to decode an element screenshot of the invoice QR in Node.
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CH = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

/** Decodes a PNG buffer to {width, height, data: Uint8ClampedArray RGBA}. Throws on anything outside the supported subset. */
export function decodePng(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(SIG)) throw new Error('not a PNG');
  let off = 8; let ihdr = null; let plte = null; let trns = null; const idat = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off); const type = buf.toString('latin1', off + 4, off + 8); const body = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') ihdr = { w: body.readUInt32BE(0), h: body.readUInt32BE(4), depth: body[8], ct: body[9], interlace: body[12] };
    else if (type === 'PLTE') plte = body; else if (type === 'tRNS') trns = body; else if (type === 'IDAT') idat.push(body); else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (!ihdr) throw new Error('PNG without IHDR');
  if (ihdr.depth !== 8 || ihdr.interlace !== 0 || !(ihdr.ct in CH)) throw new Error(`unsupported PNG (depth ${ihdr.depth}, colour type ${ihdr.ct}, interlace ${ihdr.interlace})`);
  if (ihdr.w * ihdr.h > 64e6) throw new Error('PNG too large');
  const bpp = CH[ihdr.ct]; const stride = ihdr.w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  if (raw.length < (stride + 1) * ihdr.h) throw new Error('truncated PNG data');
  const px = Buffer.alloc(stride * ihdr.h);
  for (let y = 0; y < ihdr.h; y++) {
    const f = raw[y * (stride + 1)]; const src = y * (stride + 1) + 1; const dst = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[dst + x - bpp] : 0; const b = y > 0 ? px[dst - stride + x] : 0; const c = x >= bpp && y > 0 ? px[dst - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a); const pb = Math.abs(p - b); const pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; } else if (f !== 0) throw new Error(`bad PNG filter ${f}`);
      px[dst + x] = v & 255;
    }
  }
  const data = new Uint8ClampedArray(ihdr.w * ihdr.h * 4);
  for (let i = 0; i < ihdr.w * ihdr.h; i++) {
    let r; let g; let b; let a = 255;
    if (ihdr.ct === 6) { [r, g, b, a] = [px[i * 4], px[i * 4 + 1], px[i * 4 + 2], px[i * 4 + 3]]; }
    else if (ihdr.ct === 2) { [r, g, b] = [px[i * 3], px[i * 3 + 1], px[i * 3 + 2]]; }
    else if (ihdr.ct === 0) { r = g = b = px[i]; }
    else if (ihdr.ct === 4) { r = g = b = px[i * 2]; a = px[i * 2 + 1]; }
    else { const k = px[i]; if (!plte) throw new Error('indexed PNG without PLTE'); [r, g, b] = [plte[k * 3], plte[k * 3 + 1], plte[k * 3 + 2]]; if (trns && k < trns.length) a = trns[k]; }
    data.set([r, g, b, a], i * 4);
  }
  return { width: ihdr.w, height: ihdr.h, data };
}

let jsqr;
const loadJsQr = () => { jsqr ??= createRequire(import.meta.url)('jsqr'); return jsqr; };
/** White border around an RGBA image (an element screenshot can crop the QR quiet zone). */
export function padWhite(img, pad) {
  const w = img.width + 2 * pad; const h = img.height + 2 * pad; const data = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 0; y < img.height; y++) data.set(img.data.subarray(y * img.width * 4, (y + 1) * img.width * 4), ((y + pad) * w + pad) * 4);
  return { width: w, height: h, data };
}
/** Decodes the first QR in a PNG buffer: {text} or {text:null, reason}. Alpha is composited onto white; retries with a white quiet zone. */
export function decodeQrFromPng(buf) {
  const img = decodePng(buf);
  for (let i = 0; i < img.data.length; i += 4) { const a = img.data[i + 3] / 255; for (let k = 0; k < 3; k++) img.data[i + k] = Math.round(img.data[i + k] * a + 255 * (1 - a)); img.data[i + 3] = 255; }
  for (const [pad, im] of [[0, img], [48, padWhite(img, 48)]]) {
    const r = loadJsQr()(im.data, im.width, im.height, { inversionAttempts: 'attemptBoth' });
    if (r) return { text: r.data, width: img.width, height: img.height, paddedQuietZone: pad > 0 };
  }
  return { text: null, reason: 'jsqr found no QR', width: img.width, height: img.height };
}
