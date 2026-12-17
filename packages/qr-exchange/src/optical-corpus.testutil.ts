/**
 * Deterministic synthetic optical-degradation corpus for the QR image decoder (GP-QR-OPTICAL-FINAL, lane A).
 *
 * Everything here is plain TypeScript: a seeded PRNG, a float RGB raster, and one transform family per optical
 * failure mode (resolution, rotation, perspective, blur, exposure, noise, obstruction, JPEG-like compression,
 * uneven illumination, screen-capture artefacts and a camera-like composite). Every generated image carries the exact
 * transform parameters. The corpus is SYNTHETIC. It is not a physical-device or real-camera qualification.
 *
 * Helper file: the `.testutil.ts` suffix keeps it out of coverage and of the dist build.
 */
import { createHash } from 'node:crypto';
import { Assembler } from './assembler.js';
import { QrExchangeError } from './errors.js';
import { qrMatrix, type QrMatrix } from './generate.js';
import { encodeMultipart, parseChunk } from './multipart.js';
import type { Frame, QrFrameDecoder } from './readers.js';

// ---------------------------------------------------------------------------------------------------------------------
// Seeded randomness
// ---------------------------------------------------------------------------------------------------------------------

/** mulberry32: small, fast, fully deterministic 32-bit PRNG returning [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Order-sensitive 32-bit mix of several integers (murmur3-style finaliser). */
export function mixSeed(...parts: readonly number[]): number {
  let h = 0x9e3779b9;
  for (const p of parts) {
    h ^= Math.imul(p | 0, 0xcc9e2d51);
    h = Math.imul((h << 15) | (h >>> 17), 0x1b873593);
    h = Math.imul((h << 13) | (h >>> 19), 5) + 0xe6546b64;
  }
  h ^= parts.length;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export class Rng {
  readonly seed: number;
  readonly #next: () => number;
  #spare: number | null = null;
  constructor(seed: number) {
    this.seed = seed >>> 0;
    this.#next = mulberry32(this.seed);
  }
  float(): number {
    return this.#next();
  }
  range(lo: number, hi: number): number {
    return lo + (hi - lo) * this.#next();
  }
  /** Integer in [0, n). */
  int(n: number): number {
    return Math.min(n - 1, Math.floor(this.#next() * n));
  }
  sign(): 1 | -1 {
    return this.#next() < 0.5 ? -1 : 1;
  }
  chance(p: number): boolean {
    return this.#next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)] as T;
  }
  /** Standard normal (Box-Muller, spare cached). */
  gauss(): number {
    if (this.#spare !== null) {
      const s = this.#spare;
      this.#spare = null;
      return s;
    }
    const u = Math.max(this.#next(), 1e-12);
    const v = this.#next();
    const r = Math.sqrt(-2 * Math.log(u));
    this.#spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Float RGB raster
// ---------------------------------------------------------------------------------------------------------------------

/** Interleaved RGB, values nominally 0..255 (not clamped between stages). */
export interface Img {
  readonly w: number;
  readonly h: number;
  readonly d: Float32Array;
}

export function newImg(w: number, h: number, value = 255): Img {
  const d = new Float32Array(w * h * 3);
  d.fill(value);
  return { w, h, d };
}

export function toFrame(img: Img): Frame {
  const data = new Uint8ClampedArray(img.w * img.h * 4);
  const d = img.d;
  for (let i = 0, p = 0, q = 0; i < img.w * img.h; i++, p += 3, q += 4) {
    // Uint8ClampedArray rounds half to even and clamps; NaN would become 0, but no stage produces NaN.
    data[q] = d[p]!;
    data[q + 1] = d[p + 1]!;
    data[q + 2] = d[p + 2]!;
    data[q + 3] = 255;
  }
  return { data, width: img.w, height: img.h };
}

export function frameHash(frame: Frame): string {
  const h = createHash('sha256');
  h.update(`${String(frame.width)}x${String(frame.height)}:`);
  h.update(frame.data);
  return h.digest('hex');
}

const QUIET_MODULES = 4;

function rasterizeInt(m: QrMatrix, px: number): Img {
  const side = (m.size + 2 * QUIET_MODULES) * px;
  const img = newImg(side, side, 255);
  for (let r = 0; r < m.size; r++) {
    for (let c = 0; c < m.size; c++) {
      if (!m.dark[r * m.size + c]) continue;
      for (let y = 0; y < px; y++) {
        const start = (((r + QUIET_MODULES) * px + y) * side + (c + QUIET_MODULES) * px) * 3;
        img.d.fill(0, start, start + px * 3);
      }
    }
  }
  return img;
}

/** Sharp black/white raster with a 4-module quiet zone. Fractional pixel sizes are area-resampled from a 12x render. */
export function rasterizeAt(m: QrMatrix, pxPerModule: number): Img {
  if (Number.isInteger(pxPerModule)) return rasterizeInt(m, pxPerModule);
  const side = Math.round((m.size + 2 * QUIET_MODULES) * pxPerModule);
  return resizeArea(rasterizeInt(m, 12), side, side);
}

function sample(img: Img, x: number, y: number, out: Float32Array): void {
  const { w, h, d } = img;
  const xc = x < 0 ? 0 : x > w - 1 ? w - 1 : x;
  const yc = y < 0 ? 0 : y > h - 1 ? h - 1 : y;
  const x0 = Math.floor(xc);
  const y0 = Math.floor(yc);
  const x1 = x0 + 1 < w ? x0 + 1 : x0;
  const y1 = y0 + 1 < h ? y0 + 1 : y0;
  const fx = xc - x0;
  const fy = yc - y0;
  const i00 = (y0 * w + x0) * 3;
  const i10 = (y0 * w + x1) * 3;
  const i01 = (y1 * w + x0) * 3;
  const i11 = (y1 * w + x1) * 3;
  for (let c = 0; c < 3; c++) {
    const top = d[i00 + c]! * (1 - fx) + d[i10 + c]! * fx;
    const bottom = d[i01 + c]! * (1 - fx) + d[i11 + c]! * fx;
    out[c] = top * (1 - fy) + bottom * fy;
  }
}

export function resizeNearest(img: Img, nw: number, nh: number): Img {
  const out = newImg(nw, nh, 0);
  for (let y = 0; y < nh; y++) {
    const sy = Math.min(img.h - 1, Math.floor(((y + 0.5) * img.h) / nh));
    for (let x = 0; x < nw; x++) {
      const sx = Math.min(img.w - 1, Math.floor(((x + 0.5) * img.w) / nw));
      const s = (sy * img.w + sx) * 3;
      const o = (y * nw + x) * 3;
      out.d[o] = img.d[s]!;
      out.d[o + 1] = img.d[s + 1]!;
      out.d[o + 2] = img.d[s + 2]!;
    }
  }
  return out;
}

/** Bilinear sampling at pixel centres with NO pre-filter (like a plain bilinear drawImage). */
export function resizeBilinear(img: Img, nw: number, nh: number): Img {
  const out = newImg(nw, nh, 0);
  const tmp = new Float32Array(3);
  for (let y = 0; y < nh; y++) {
    const sy = ((y + 0.5) * img.h) / nh - 0.5;
    for (let x = 0; x < nw; x++) {
      sample(img, ((x + 0.5) * img.w) / nw - 0.5, sy, tmp);
      const o = (y * nw + x) * 3;
      out.d[o] = tmp[0]!;
      out.d[o + 1] = tmp[1]!;
      out.d[o + 2] = tmp[2]!;
    }
  }
  return out;
}

/** Box (area-average) downscale: exact coverage weights, like an anti-aliased rasteriser. */
export function resizeArea(img: Img, nw: number, nh: number): Img {
  const tmp = new Float32Array(nw * img.h * 3);
  const sx = img.w / nw;
  for (let x = 0; x < nw; x++) {
    const x0 = x * sx;
    const x1 = (x + 1) * sx;
    for (let y = 0; y < img.h; y++) {
      let r = 0, g = 0, b = 0, wsum = 0;
      for (let i = Math.floor(x0); i < Math.min(img.w, Math.ceil(x1)); i++) {
        const wt = Math.min(i + 1, x1) - Math.max(i, x0);
        if (wt <= 0) continue;
        const s = (y * img.w + i) * 3;
        r += img.d[s]! * wt;
        g += img.d[s + 1]! * wt;
        b += img.d[s + 2]! * wt;
        wsum += wt;
      }
      const o = (y * nw + x) * 3;
      tmp[o] = r / wsum;
      tmp[o + 1] = g / wsum;
      tmp[o + 2] = b / wsum;
    }
  }
  const out = newImg(nw, nh, 0);
  const sy = img.h / nh;
  for (let y = 0; y < nh; y++) {
    const y0 = y * sy;
    const y1 = (y + 1) * sy;
    for (let x = 0; x < nw; x++) {
      let r = 0, g = 0, b = 0, wsum = 0;
      for (let j = Math.floor(y0); j < Math.min(img.h, Math.ceil(y1)); j++) {
        const wt = Math.min(j + 1, y1) - Math.max(j, y0);
        if (wt <= 0) continue;
        const s = (j * nw + x) * 3;
        r += tmp[s]! * wt;
        g += tmp[s + 1]! * wt;
        b += tmp[s + 2]! * wt;
        wsum += wt;
      }
      const o = (y * nw + x) * 3;
      out.d[o] = r / wsum;
      out.d[o + 1] = g / wsum;
      out.d[o + 2] = b / wsum;
    }
  }
  return out;
}

/** Surrounds the image with a white margin of `m` pixels (extra scene around the printed quiet zone). */
export function padWhite(img: Img, m: number): Img {
  const out = newImg(img.w + 2 * m, img.h + 2 * m, 255);
  for (let y = 0; y < img.h; y++) {
    out.d.set(img.d.subarray(y * img.w * 3, (y + 1) * img.w * 3), ((y + m) * out.w + m) * 3);
  }
  return out;
}

function mapPixels(img: Img, f: (v: number, c: number) => number): Img {
  const out = newImg(img.w, img.h, 0);
  for (let i = 0; i < img.d.length; i++) out.d[i] = f(img.d[i]!, i % 3);
  return out;
}

const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);

// ---------------------------------------------------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------------------------------------------------

function warp(src: Img, ow: number, oh: number, map: (x: number, y: number, out: Float64Array) => void): Img {
  const out = newImg(ow, oh, 0);
  const o2 = new Float64Array(2);
  const px = new Float32Array(3);
  for (let y = 0; y < oh; y++) {
    for (let x = 0; x < ow; x++) {
      map(x, y, o2);
      sample(src, o2[0]!, o2[1]!, px);
      const o = (y * ow + x) * 3;
      out.d[o] = px[0]!;
      out.d[o + 1] = px[1]!;
      out.d[o + 2] = px[2]!;
    }
  }
  return out;
}

/** Rotates by `deg` about the centre on an enlarged canvas; the surround replicates the (white) border. */
export function rotateBilinear(img: Img, deg: number): Img {
  const t = (deg * Math.PI) / 180;
  const cos = Math.cos(t);
  const sin = Math.sin(t);
  const ow = Math.ceil(img.w * Math.abs(cos) + img.h * Math.abs(sin));
  const oh = Math.ceil(img.w * Math.abs(sin) + img.h * Math.abs(cos));
  const cx = (img.w - 1) / 2;
  const cy = (img.h - 1) / 2;
  const ocx = (ow - 1) / 2;
  const ocy = (oh - 1) / 2;
  return warp(img, ow, oh, (x, y, out) => {
    const dx = x - ocx;
    const dy = y - ocy;
    out[0] = cx + dx * cos + dy * sin;
    out[1] = cy - dx * sin + dy * cos;
  });
}

/** Solves the 8 homography unknowns mapping each `from[i]` to `to[i]` (h33 fixed to 1). */
export function homography(from: readonly (readonly [number, number])[], to: readonly (readonly [number, number])[]): number[] {
  const a: number[][] = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = from[i]!;
    const [u, v] = to[i]!;
    a.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    a.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  for (let col = 0; col < 8; col++) {
    let piv = col;
    for (let r = col + 1; r < 8; r++) if (Math.abs(a[r]![col]!) > Math.abs(a[piv]![col]!)) piv = r;
    [a[col], a[piv]] = [a[piv]!, a[col]!];
    const p = a[col]![col]!;
    for (let c = col; c < 9; c++) a[col]![c] = a[col]![c]! / p;
    for (let r = 0; r < 8; r++) {
      if (r === col) continue;
      const f = a[r]![col]!;
      for (let c = col; c < 9; c++) a[r]![c] = a[r]![c]! - f * a[col]![c]!;
    }
  }
  return a.map((row) => row[8]!);
}

type Pt = readonly [number, number];

function isConvex(q: readonly Pt[]): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i]!, b = q[(i + 1) % 4]!, c = q[(i + 2) % 4]!;
    const cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (cross === 0) return false;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

export interface PerspectiveResult {
  readonly img: Img;
  readonly corners: readonly number[];
}

/**
 * Projective warp: the (padded) source rectangle's four corners move by independent random offsets of up to
 * `mag` x side; output canvas keeps the padded size. `corners` records the 8 destination coordinates.
 */
export function perspectiveWarp(img: Img, mag: number, rng: Rng): PerspectiveResult {
  const side = Math.min(img.w, img.h);
  const src: Pt[] = [[0, 0], [img.w - 1, 0], [img.w - 1, img.h - 1], [0, img.h - 1]];
  const lim = mag * side;
  let dst: Pt[] = src;
  for (let attempt = 0; attempt < 100; attempt++) {
    const cand = src.map(([x, y]): Pt => [x + rng.range(-lim, lim), y + rng.range(-lim, lim)]);
    if (isConvex(cand)) {
      dst = cand;
      break;
    }
  }
  // Map OUTPUT coordinates back to source coordinates.
  const hh = homography(dst, src);
  const out = warp(img, img.w, img.h, (x, y, o) => {
    const den = hh[6]! * x + hh[7]! * y + 1;
    o[0] = (hh[0]! * x + hh[1]! * y + hh[2]!) / den;
    o[1] = (hh[3]! * x + hh[4]! * y + hh[5]!) / den;
  });
  return { img: out, corners: dst.flatMap(([x, y]) => [Math.round(x * 100) / 100, Math.round(y * 100) / 100]) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Blur
// ---------------------------------------------------------------------------------------------------------------------

function convolveH(img: Img, kernel: Float32Array): Img {
  const r = (kernel.length - 1) / 2;
  const out = newImg(img.w, img.h, 0);
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      let a = 0, b = 0, c = 0;
      for (let k = -r; k <= r; k++) {
        const xx = Math.min(img.w - 1, Math.max(0, x + k));
        const s = (y * img.w + xx) * 3;
        const wt = kernel[k + r]!;
        a += img.d[s]! * wt;
        b += img.d[s + 1]! * wt;
        c += img.d[s + 2]! * wt;
      }
      const o = (y * img.w + x) * 3;
      out.d[o] = a;
      out.d[o + 1] = b;
      out.d[o + 2] = c;
    }
  }
  return out;
}

function transpose(img: Img): Img {
  const out = newImg(img.h, img.w, 0);
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const s = (y * img.w + x) * 3;
      const o = (x * img.h + y) * 3;
      out.d[o] = img.d[s]!;
      out.d[o + 1] = img.d[s + 1]!;
      out.d[o + 2] = img.d[s + 2]!;
    }
  }
  return out;
}

/** Separable Gaussian blur (radius 3 sigma, edge replicate). */
export function gaussianBlur(img: Img, sigma: number): Img {
  if (!(sigma > 0)) return img;
  const r = Math.max(1, Math.ceil(3 * sigma));
  const kernel = new Float32Array(2 * r + 1);
  let sum = 0;
  for (let k = -r; k <= r; k++) {
    const v = Math.exp(-(k * k) / (2 * sigma * sigma));
    kernel[k + r] = v;
    sum += v;
  }
  for (let i = 0; i < kernel.length; i++) kernel[i] = kernel[i]! / sum;
  return transpose(convolveH(transpose(convolveH(img, kernel)), kernel));
}

/** Defocus: uniform disc of radius `radius` pixels (partial coverage weights on the rim). */
export function discBlur(img: Img, radius: number): Img {
  if (!(radius > 0)) return img;
  const r = Math.ceil(radius);
  const taps: { dx: number; dy: number; w: number }[] = [];
  let sum = 0;
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const dist = Math.hypot(dx, dy);
      const w = dist <= radius - 0.5 ? 1 : dist >= radius + 0.5 ? 0 : radius + 0.5 - dist;
      if (w > 0) {
        taps.push({ dx, dy, w });
        sum += w;
      }
    }
  }
  const out = newImg(img.w, img.h, 0);
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      let a = 0, b = 0, c = 0;
      for (const t of taps) {
        const xx = Math.min(img.w - 1, Math.max(0, x + t.dx));
        const yy = Math.min(img.h - 1, Math.max(0, y + t.dy));
        const s = (yy * img.w + xx) * 3;
        a += img.d[s]! * t.w;
        b += img.d[s + 1]! * t.w;
        c += img.d[s + 2]! * t.w;
      }
      const o = (y * img.w + x) * 3;
      out.d[o] = a / sum;
      out.d[o + 1] = b / sum;
      out.d[o + 2] = c / sum;
    }
  }
  return out;
}

/** Linear motion blur: mean of bilinear samples along a line of `length` px at `angleRad`. */
export function motionBlur(img: Img, length: number, angleRad: number): Img {
  const n = Math.max(2, Math.ceil(length) + 1);
  const dx = Math.cos(angleRad);
  const dy = Math.sin(angleRad);
  const out = newImg(img.w, img.h, 0);
  const px = new Float32Array(3);
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      let a = 0, b = 0, c = 0;
      for (let k = 0; k < n; k++) {
        const t = (k / (n - 1) - 0.5) * length;
        sample(img, x + t * dx, y + t * dy, px);
        a += px[0]!;
        b += px[1]!;
        c += px[2]!;
      }
      const o = (y * img.w + x) * 3;
      out.d[o] = a / n;
      out.d[o + 1] = b / n;
      out.d[o + 2] = c / n;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Photometric
// ---------------------------------------------------------------------------------------------------------------------

export function addGaussianNoise(img: Img, sigma: number, rng: Rng): Img {
  const out = newImg(img.w, img.h, 0);
  for (let i = 0; i < img.d.length; i++) out.d[i] = img.d[i]! + sigma * rng.gauss();
  return out;
}

export function addSaltPepper(img: Img, density: number, rng: Rng): Img {
  const out = newImg(img.w, img.h, 0);
  out.d.set(img.d);
  for (let p = 0; p < img.w * img.h; p++) {
    if (rng.float() < density) {
      const v = rng.float() < 0.5 ? 0 : 255;
      out.d[p * 3] = v;
      out.d[p * 3 + 1] = v;
      out.d[p * 3 + 2] = v;
    }
  }
  return out;
}

/** Quantises to 8-bit (what a real sensor/encoder delivers) and applies gamma `v = 255 (v/255)^gamma`. */
export function gammaCurve(img: Img, gamma: number): Img {
  return mapPixels(img, (v) => 255 * Math.pow(clamp255(v) / 255, gamma));
}

export function multiplyField(img: Img, field: (x: number, y: number) => number): Img {
  const out = newImg(img.w, img.h, 0);
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      const f = field(x, y);
      const i = (y * img.w + x) * 3;
      out.d[i] = img.d[i]! * f;
      out.d[i + 1] = img.d[i + 1]! * f;
      out.d[i + 2] = img.d[i + 2]! * f;
    }
  }
  return out;
}

export function vignette(img: Img, strength: number): Img {
  const cx = (img.w - 1) / 2;
  const cy = (img.h - 1) / 2;
  const rmax = Math.hypot(cx, cy);
  return multiplyField(img, (x, y) => 1 - strength * Math.pow(Math.hypot(x - cx, y - cy) / rmax, 2));
}

// ---------------------------------------------------------------------------------------------------------------------
// JPEG-like compression (8x8 DCT quantisation, 4:2:0 chroma), pure TypeScript
// ---------------------------------------------------------------------------------------------------------------------

const Q_LUMA = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const Q_CHROMA = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99, 24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
];
const DCT = (() => {
  const c = new Float64Array(64);
  for (let k = 0; k < 8; k++) {
    for (let n = 0; n < 8; n++) c[k * 8 + n] = (k === 0 ? Math.SQRT1_2 : 1) * 0.5 * Math.cos(((2 * n + 1) * k * Math.PI) / 16);
  }
  return c;
})();

function scaledTable(base: readonly number[], quality: number): Float64Array {
  const q = Math.min(100, Math.max(1, quality));
  const scale = q < 50 ? 5000 / q : 200 - 2 * q;
  return Float64Array.from(base, (t) => Math.min(255, Math.max(1, Math.floor((t * scale + 50) / 100))));
}

function quantisePlane(plane: Float32Array, w: number, h: number, table: Float64Array): Float32Array {
  const pw = Math.ceil(w / 8) * 8;
  const ph = Math.ceil(h / 8) * 8;
  const out = new Float32Array(w * h);
  const blk = new Float64Array(64);
  const tmp = new Float64Array(64);
  for (let by = 0; by < ph; by += 8) {
    for (let bx = 0; bx < pw; bx += 8) {
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          blk[y * 8 + x] = plane[Math.min(h - 1, by + y) * w + Math.min(w - 1, bx + x)]! - 128;
        }
      }
      // forward 2-D DCT: tmp = C * blk, coef = tmp * C^T
      for (let u = 0; u < 8; u++) for (let x = 0; x < 8; x++) {
        let s = 0;
        for (let y = 0; y < 8; y++) s += DCT[u * 8 + y]! * blk[y * 8 + x]!;
        tmp[u * 8 + x] = s;
      }
      for (let u = 0; u < 8; u++) for (let v = 0; v < 8; v++) {
        let s = 0;
        for (let x = 0; x < 8; x++) s += tmp[u * 8 + x]! * DCT[v * 8 + x]!;
        const q = table[u * 8 + v]!;
        blk[u * 8 + v] = Math.round(s / q) * q;
      }
      // inverse: tmp = C^T * coef, rec = tmp * C
      for (let y = 0; y < 8; y++) for (let v = 0; v < 8; v++) {
        let s = 0;
        for (let u = 0; u < 8; u++) s += DCT[u * 8 + y]! * blk[u * 8 + v]!;
        tmp[y * 8 + v] = s;
      }
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        let s = 0;
        for (let v = 0; v < 8; v++) s += tmp[y * 8 + v]! * DCT[v * 8 + x]!;
        const yy = by + y;
        const xx = bx + x;
        if (yy < h && xx < w) out[yy * w + xx] = s + 128;
      }
    }
  }
  return out;
}

/** JPEG-like round trip: YCbCr, 4:2:0 chroma, IJG quality-scaled quantisation tables. quality 1..100. */
export function jpegLike(img: Img, quality: number): Img {
  const { w, h } = img;
  const y = new Float32Array(w * h);
  const cb = new Float32Array(w * h);
  const cr = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const r = clamp255(img.d[i * 3]!), g = clamp255(img.d[i * 3 + 1]!), b = clamp255(img.d[i * 3 + 2]!);
    y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    cb[i] = -0.168736 * r - 0.331264 * g + 0.5 * b + 128;
    cr[i] = 0.5 * r - 0.418688 * g - 0.081312 * b + 128;
  }
  const cw = Math.ceil(w / 2);
  const ch = Math.ceil(h / 2);
  const sub = (plane: Float32Array): Float32Array => {
    const o = new Float32Array(cw * ch);
    for (let yy = 0; yy < ch; yy++) for (let xx = 0; xx < cw; xx++) {
      let s = 0, n = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
        const sx = xx * 2 + dx, sy = yy * 2 + dy;
        if (sx < w && sy < h) { s += plane[sy * w + sx]!; n++; }
      }
      o[yy * cw + xx] = s / n;
    }
    return o;
  };
  const qy = quantisePlane(y, w, h, scaledTable(Q_LUMA, quality));
  const qcb = quantisePlane(sub(cb), cw, ch, scaledTable(Q_CHROMA, quality));
  const qcr = quantisePlane(sub(cr), cw, ch, scaledTable(Q_CHROMA, quality));
  const out = newImg(w, h, 0);
  for (let yy = 0; yy < h; yy++) for (let xx = 0; xx < w; xx++) {
    const i = yy * w + xx;
    const ci = (yy >> 1) * cw + (xx >> 1);
    const lum = qy[i]!, u = qcb[ci]! - 128, v = qcr[ci]! - 128;
    out.d[i * 3] = clamp255(lum + 1.402 * v);
    out.d[i * 3 + 1] = clamp255(lum - 0.344136 * u - 0.714136 * v);
    out.d[i * 3 + 2] = clamp255(lum + 1.772 * u);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Source codes
// ---------------------------------------------------------------------------------------------------------------------

export type PayloadClass = 'short' | 'chunk' | 'maxchunk';
export type Ecc = 'L' | 'M';

export interface SourceCode {
  readonly id: string;
  readonly cls: PayloadClass;
  readonly ecc: Ecc;
  readonly text: string;
  readonly version: number;
  readonly matrix: QrMatrix;
  /** UTF-8 bytes of `text`. */
  readonly bytes: number;
}

const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function randomB64(rng: Rng, n: number): string {
  let s = '';
  for (let i = 0; i < n; i++) s += B64URL.charAt(rng.int(64));
  return s;
}

/** A multi-chunk transfer: the original payload and every `GPQ1/...` chunk text. */
export interface Transfer {
  readonly payload: Uint8Array;
  readonly chunks: readonly string[];
}

export function buildTransfer(seed: number, payloadBytes: number, chunkChars?: number): Transfer {
  const rng = new Rng(seed);
  const payload = new Uint8Array(payloadBytes);
  for (let i = 0; i < payload.length; i++) payload[i] = rng.int(256);
  const chunks = encodeMultipart(payload, chunkChars === undefined ? {} : { chunkChars });
  return { payload, chunks };
}

export const CORPUS_BASE_SEED = 0x6a09e667;

export function sourceFromText(cls: PayloadClass, ecc: Ecc, text: string): SourceCode {
  const matrix = qrMatrix(text, ecc);
  return { id: `${cls}-${ecc}`, cls, ecc, text, version: matrix.version, matrix, bytes: new TextEncoder().encode(text).length };
}

/**
 * The six source codes: {short invoice-link text, default-size multipart chunk, max-size multipart chunk} x ECC {L, M}.
 * Texts are generated locally from fixed seeds (public, reproducible test data; nothing here is key material).
 */
export function buildSourceCodes(): readonly SourceCode[] {
  const out: SourceCode[] = [];
  const shortText = `https://ghostpay.test/pay#gpi=v1.${randomB64(new Rng(mixSeed(CORPUS_BASE_SEED, 1)), 56)}`;
  const chunkText = buildTransfer(mixSeed(CORPUS_BASE_SEED, 2), 1000).chunks[0]!;
  const maxText = buildTransfer(mixSeed(CORPUS_BASE_SEED, 3), 3000, 700).chunks[0]!;
  const texts: readonly (readonly [PayloadClass, string])[] = [['short', shortText], ['chunk', chunkText], ['maxchunk', maxText]];
  for (const [cls, text] of texts) {
    for (const ecc of ['L', 'M'] as const) out.push(sourceFromText(cls, ecc, text));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Conditions (one transform family each, four severities)
// ---------------------------------------------------------------------------------------------------------------------

export const SEVERITIES = ['mild', 'moderate', 'strong', 'severe'] as const;
export type Severity = (typeof SEVERITIES)[number];
export type ParamValue = number | string | boolean | readonly number[];
export type Params = Record<string, ParamValue>;

export interface TransformContext {
  /** Pixels per QR module of the sharp source raster the transform receives. */
  readonly modulePx: number;
  /** Modules per side of the QR matrix (without quiet zone). */
  readonly qrModules: number;
  readonly quiet: number;
}

export interface ConditionDef {
  readonly id: string;
  readonly family: string;
  readonly description: string;
  /** Pixels per module of the sharp source raster for a severity level (fractional allowed). */
  readonly basePx: (level: number) => number;
  readonly apply: (img: Img, level: number, rng: Rng, ctx: TransformContext) => { readonly img: Img; readonly params: Params };
}

export const DEFAULT_MODULE_PX = 4;
const at = <T>(ladder: readonly T[], level: number): T => ladder[level] as T;
const fixedPx = (px: number) => (): number => px;
const round3 = (v: number): number => Math.round(v * 1000) / 1000;

/** Rectangle in pixel coordinates (x0,y0 inclusive; x1,y1 exclusive). */
function fillRect(img: Img, x0: number, y0: number, x1: number, y1: number, value: number): void {
  for (let y = Math.max(0, Math.floor(y0)); y < Math.min(img.h, Math.ceil(y1)); y++) {
    for (let x = Math.max(0, Math.floor(x0)); x < Math.min(img.w, Math.ceil(x1)); x++) {
      const i = (y * img.w + x) * 3;
      img.d[i] = value;
      img.d[i + 1] = value;
      img.d[i + 2] = value;
    }
  }
}

function copyImg(img: Img): Img {
  const out = newImg(img.w, img.h, 0);
  out.d.set(img.d);
  return out;
}

const scaleTo = (img: Img, targetPx: number, ctx: TransformContext, mode: 'nearest' | 'bilinear'): { img: Img; newW: number } => {
  const nw = Math.max(1, Math.round((img.w * targetPx) / ctx.modulePx));
  const nh = Math.max(1, Math.round((img.h * targetPx) / ctx.modulePx));
  return { img: mode === 'nearest' ? resizeNearest(img, nw, nh) : resizeBilinear(img, nw, nh), newW: nw };
};

function downscaleCondition(mode: 'nearest' | 'bilinear'): ConditionDef {
  const target = [3, 2.2, 1.6, 1.2] as const;
  return {
    id: `scale-down-${mode}`,
    family: 'resolution',
    description: `Sharp 8 px/module render downscaled to a lower px/module with ${mode} sampling (no pre-filter).`,
    basePx: fixedPx(8),
    apply: (img, level, _rng, ctx) => {
      const px = at(target, level);
      const r = scaleTo(img, px, ctx, mode);
      return { img: r.img, params: { fromPxPerModule: ctx.modulePx, toPxPerModule: px, outWidth: r.newW, mode } };
    },
  };
}

function upscaleCondition(mode: 'nearest' | 'bilinear'): ConditionDef {
  const source = [3, 2, 1.5, 1.2] as const;
  return {
    id: `scale-up-${mode}`,
    family: 'resolution',
    description: `Low-resolution anti-aliased render (as little as 1.2 px/module) enlarged to 6 px/module with ${mode} sampling.`,
    basePx: (level) => at(source, level),
    apply: (img, _level, _rng, ctx) => {
      const r = scaleTo(img, 6, ctx, mode);
      return { img: r.img, params: { fromPxPerModule: ctx.modulePx, toPxPerModule: 6, outWidth: r.newW, mode } };
    },
  };
}

function discKernelRadius(ctx: TransformContext, fractionOfModule: number): number {
  return round3(fractionOfModule * ctx.modulePx);
}

const FINDER = 7;

function finderRect(ctx: TransformContext, which: number): { x0: number; y0: number; x1: number; y1: number } {
  const q = ctx.quiet * ctx.modulePx;
  const n = ctx.qrModules * ctx.modulePx;
  const f = FINDER * ctx.modulePx;
  const x0 = which === 1 ? q + n - f : q;
  const y0 = which === 2 ? q + n - f : q;
  return { x0, y0, x1: x0 + f, y1: y0 + f };
}

export const CONDITIONS: readonly ConditionDef[] = [
  {
    id: 'baseline',
    family: 'baseline',
    description: 'Clean raster, no degradation; severity ladder is the source pixels per module (8, 6, 4, 3).',
    basePx: (level) => at([8, 6, 4, 3] as const, level),
    apply: (img, _l, _r, ctx) => ({ img, params: { pxPerModule: ctx.modulePx } }),
  },
  downscaleCondition('nearest'),
  downscaleCondition('bilinear'),
  upscaleCondition('nearest'),
  upscaleCondition('bilinear'),
  {
    id: 'rotate',
    family: 'geometry',
    description: 'Arbitrary-angle rotation with bilinear resampling on an enlarged white canvas (|angle| 1..10, 10..30, 30..60, 60..180 degrees).',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng) => {
      const bands = [[1, 10], [10, 30], [30, 60], [60, 180]] as const;
      const [lo, hi] = at(bands, level);
      const deg = round3(rng.sign() * rng.range(lo, hi));
      return { img: rotateBilinear(img, deg), params: { angleDeg: deg, bandLo: lo, bandHi: hi } };
    },
  },
  {
    id: 'perspective',
    family: 'geometry',
    description: 'Homography: four corners of a padded canvas displaced by up to mag x side (0.03, 0.06, 0.10, 0.16).',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng, ctx) => {
      const mag = at([0.03, 0.06, 0.1, 0.16] as const, level);
      const pad = Math.round(mag * img.w) + 2 * ctx.modulePx;
      const r = perspectiveWarp(padWhite(img, pad), mag, rng);
      return { img: r.img, params: { mag, pad, destCorners: r.corners } };
    },
  },
  {
    id: 'blur-defocus-disc',
    family: 'blur',
    description: 'Defocus: uniform disc kernel, radius 0.3, 0.45, 0.65, 0.9 of a module.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, _rng, ctx) => {
      const radius = discKernelRadius(ctx, at([0.3, 0.45, 0.65, 0.9] as const, level));
      return { img: discBlur(img, radius), params: { radiusPx: radius, modulePx: ctx.modulePx } };
    },
  },
  {
    id: 'blur-gaussian',
    family: 'blur',
    description: 'Gaussian blur, sigma 0.15, 0.25, 0.4, 0.6 of a module.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, _rng, ctx) => {
      const sigma = round3(at([0.15, 0.25, 0.4, 0.6] as const, level) * ctx.modulePx);
      return { img: gaussianBlur(img, sigma), params: { sigmaPx: sigma, modulePx: ctx.modulePx } };
    },
  },
  {
    id: 'blur-motion',
    family: 'blur',
    description: 'Linear motion blur at a random angle, length 0.4, 0.8, 1.2, 1.8 modules.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng, ctx) => {
      const length = round3(at([0.4, 0.8, 1.2, 1.8] as const, level) * ctx.modulePx);
      const angle = round3(rng.range(0, Math.PI));
      return { img: motionBlur(img, length, angle), params: { lengthPx: length, angleRad: angle } };
    },
  },
  {
    id: 'brightness',
    family: 'photometric',
    description: 'Additive brightness offset with clipping: +/-40, 80, 120, 170 (sign random).',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng) => {
      const offset = rng.sign() * at([40, 80, 120, 170] as const, level);
      return { img: mapPixels(img, (v) => clamp255(v + offset)), params: { offset } };
    },
  },
  {
    id: 'contrast',
    family: 'photometric',
    description: 'Contrast compression about mid-grey: factor 0.5, 0.3, 0.18, 0.1.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level) => {
      const k = at([0.5, 0.3, 0.18, 0.1] as const, level);
      return { img: mapPixels(img, (v) => clamp255(128 + (v - 128) * k)), params: { factor: k } };
    },
  },
  {
    id: 'noise-gaussian',
    family: 'noise',
    description: 'Additive per-channel Gaussian noise, sigma 8, 20, 40, 65 (8-bit units).',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng) => {
      const sigma = at([8, 20, 40, 65] as const, level);
      return { img: addGaussianNoise(img, sigma, rng), params: { sigma } };
    },
  },
  {
    id: 'noise-saltpepper',
    family: 'noise',
    description: 'Salt-and-pepper pixels, density 0.5%, 2%, 6%, 15%.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng) => {
      const density = at([0.005, 0.02, 0.06, 0.15] as const, level);
      return { img: addSaltPepper(img, density, rng), params: { density } };
    },
  },
  {
    id: 'obstruct-data',
    family: 'obstruction',
    description: 'One rectangle (white, black or grey) over the data area covering 1%, 3%, 7%, 14% of the symbol area.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng, ctx) => {
      const frac = at([0.01, 0.03, 0.07, 0.14] as const, level);
      const n = ctx.qrModules;
      const area = frac * n * n;
      const aspect = rng.range(0.5, 2);
      const wMod = Math.min(n - FINDER - 1, Math.max(1, Math.sqrt(area * aspect)));
      const hMod = Math.min(n - FINDER - 1, Math.max(1, area / wMod));
      let x0 = 0, y0 = 0;
      // keep the rectangle off the three finder patterns (+1 module separator) so only the data area is hit
      for (let attempt = 0; attempt < 200; attempt++) {
        x0 = rng.range(0, n - wMod);
        y0 = rng.range(0, n - hMod);
        const hitsFinder = [[0, 0], [n - FINDER - 1, 0], [0, n - FINDER - 1]].some(([fx, fy]) =>
          x0 < fx! + FINDER + 1 && x0 + wMod > fx! && y0 < fy! + FINDER + 1 && y0 + hMod > fy!);
        if (!hitsFinder) break;
      }
      const value = rng.pick([255, 0, 128] as const);
      const out = copyImg(img);
      const o = ctx.quiet * ctx.modulePx;
      fillRect(out, o + x0 * ctx.modulePx, o + y0 * ctx.modulePx, o + (x0 + wMod) * ctx.modulePx, o + (y0 + hMod) * ctx.modulePx, value);
      return { img: out, params: { areaFraction: frac, xModules: round3(x0), yModules: round3(y0), wModules: round3(wMod), hModules: round3(hMod), value } };
    },
  },
  {
    id: 'obstruct-finder',
    family: 'obstruction',
    description: 'Rectangle over one finder pattern: quarter, half, all of it, all of it plus two data modules.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng, ctx) => {
      const which = rng.int(3);
      const f = finderRect(ctx, which);
      const m = ctx.modulePx;
      const span = FINDER * m;
      const rects = [
        // a 3.5 x 3.5 module corner = quarter of the finder (from a random corner of it)
        (): [number, number, number, number] => {
          const right = rng.chance(0.5), bottom = rng.chance(0.5);
          const w = span / 2, h = span / 2;
          return [right ? f.x1 - w : f.x0, bottom ? f.y1 - h : f.y0, right ? f.x1 : f.x0 + w, bottom ? f.y1 : f.y0 + h];
        },
        (): [number, number, number, number] => [f.x0, f.y0, f.x1, f.y0 + span / 2],
        (): [number, number, number, number] => [f.x0, f.y0, f.x1, f.y1],
        (): [number, number, number, number] => [f.x0 - 2 * m, f.y0 - 2 * m, f.x1 + 2 * m, f.y1 + 2 * m],
      ];
      const [x0, y0, x1, y1] = at(rects, level)();
      const value = rng.pick([255, 0, 128] as const);
      const out = copyImg(img);
      fillRect(out, x0, y0, x1, y1, value);
      return { img: out, params: { finder: which, rect: [Math.round(x0), Math.round(y0), Math.round(x1), Math.round(y1)], value } };
    },
  },
  {
    id: 'jpeg-like',
    family: 'compression',
    description: 'Pure-TS 8x8 DCT quantisation (IJG tables, 4:2:0): quality 60, 30, 12, 4.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level) => {
      const quality = at([60, 30, 12, 4] as const, level);
      return { img: jpegLike(img, quality), params: { quality } };
    },
  },
  {
    id: 'illum-gradient',
    family: 'illumination',
    description: 'Linear illumination gradient at a random direction; dark side at 1 - s of the bright side, s = 0.5, 0.75, 0.9, 0.97.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng) => {
      const s = at([0.5, 0.75, 0.9, 0.97] as const, level);
      const theta = round3(rng.range(0, 2 * Math.PI));
      const ux = Math.cos(theta), uy = Math.sin(theta);
      const extent = Math.abs(ux) * img.w + Math.abs(uy) * img.h;
      const out = multiplyField(img, (x, y) => 1 - s * (((x - img.w / 2) * ux + (y - img.h / 2) * uy) / extent + 0.5));
      return { img: out, params: { strength: s, directionRad: theta } };
    },
  },
  {
    id: 'illum-vignette',
    family: 'illumination',
    description: 'Radial vignette, 1 - s (r / rmax)^2 with s = 0.6, 0.85, 1.0, 1.3 (clamped at black).',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level) => {
      const s = at([0.6, 0.85, 1, 1.3] as const, level);
      return { img: vignette(img, s), params: { strength: s } };
    },
  },
  {
    id: 'illum-shadow',
    family: 'illumination',
    description: 'Cast shadow with a soft edge (penumbra 1.5 modules) across the symbol: attenuation 0.3, 0.5, 0.7, 0.85.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng, ctx) => {
      const s = at([0.3, 0.5, 0.7, 0.85] as const, level);
      const theta = round3(rng.range(0, 2 * Math.PI));
      const offset = round3(rng.range(-0.25, 0.25) * img.w);
      const ux = Math.cos(theta), uy = Math.sin(theta);
      const pen = 1.5 * ctx.modulePx;
      const out = multiplyField(img, (x, y) => {
        const t = ((x - img.w / 2) * ux + (y - img.h / 2) * uy - offset) / pen;
        const k = t <= -1 ? 0 : t >= 1 ? 1 : 0.5 + 0.5 * Math.sin((t * Math.PI) / 2);
        return 1 - s * (1 - k);
      });
      return { img: out, params: { attenuation: s, directionRad: theta, offsetPx: offset, penumbraPx: pen } };
    },
  },
  {
    id: 'illum-glare',
    family: 'illumination',
    description: 'Additive Gaussian glare spot (sigma 0.12 x side) over the symbol, peak +0.6, +1.2, +2.5, +5 of full scale.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng) => {
      const a = at([0.6, 1.2, 2.5, 5] as const, level);
      const cx = round3(rng.range(0.25, 0.75) * img.w);
      const cy = round3(rng.range(0.25, 0.75) * img.h);
      const sigma = 0.12 * img.w;
      const out = newImg(img.w, img.h, 0);
      for (let y = 0; y < img.h; y++) {
        for (let x = 0; x < img.w; x++) {
          const g = 255 * a * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * sigma * sigma));
          const i = (y * img.w + x) * 3;
          out.d[i] = clamp255(img.d[i]! + g);
          out.d[i + 1] = clamp255(img.d[i + 1]! + g);
          out.d[i + 2] = clamp255(img.d[i + 2]! + g);
        }
      }
      return { img: out, params: { peak: a, cxPx: cx, cyPx: cy, sigmaPx: round3(sigma) } };
    },
  },
  {
    id: 'screen-capture',
    family: 'screen',
    description: 'Photo-of-a-screen artefacts: moire grating + scanlines + gamma + RGB subpixel banding, scaled by level.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng) => {
      const moire = at([0.04, 0.1, 0.18, 0.28] as const, level);
      const scan = at([0.04, 0.1, 0.18, 0.28] as const, level);
      const gamma = at([1.2, 1.5, 1.9, 2.4] as const, level);
      const band = at([0.04, 0.1, 0.2, 0.32] as const, level);
      const freq = round3(rng.range(0.12, 0.4));
      const angle = round3(rng.range(0, Math.PI));
      const phase = round3(rng.range(0, 2 * Math.PI));
      const period = at([4, 3, 3, 2] as const, level);
      const out = newImg(img.w, img.h, 0);
      const px = new Float32Array(3);
      const fx = Math.cos(angle) * freq, fy = Math.sin(angle) * freq;
      for (let y = 0; y < img.h; y++) {
        const row = y % period === 0 ? 1 - scan : 1;
        for (let x = 0; x < img.w; x++) {
          // subpixel shift: R samples 1/3 px left, B 1/3 px right (LCD stripe offsets)
          sample(img, x - 1 / 3, y, px);
          const r = px[0]!;
          sample(img, x, y, px);
          const g = px[1]!;
          sample(img, x + 1 / 3, y, px);
          const b = px[2]!;
          const m = 1 - moire * (0.5 + 0.5 * Math.sin(2 * Math.PI * (fx * x + fy * y) + phase));
          const i = (y * img.w + x) * 3;
          const chan = [r, g, b] as const;
          for (let c = 0; c < 3; c++) {
            const stripe = 1 - band * (0.5 + 0.5 * Math.cos((2 * Math.PI * (x - c)) / 3));
            out.d[i + c] = 255 * Math.pow(clamp255(chan[c]! * m * row * stripe) / 255, gamma);
          }
        }
      }
      return { img: out, params: { moire, scanline: scan, gamma, subpixelBand: band, moireFreq: freq, moireAngle: angle, moirePhase: phase, scanPeriod: period } };
    },
  },
  {
    id: 'camera-composite',
    family: 'composite',
    description: 'Camera-like chain: mild perspective, blur, vignette, gamma, sensor noise, JPEG, one severity knob scaling all stages.',
    basePx: fixedPx(DEFAULT_MODULE_PX),
    apply: (img, level, rng, ctx) => {
      const mag = at([0.02, 0.04, 0.07, 0.1] as const, level);
      const sigma = round3(at([0.12, 0.2, 0.3, 0.42] as const, level) * ctx.modulePx);
      const vig = at([0.2, 0.35, 0.5, 0.65] as const, level);
      const gamma = at([1.1, 1.3, 1.6, 1.9] as const, level);
      const noise = at([3, 7, 12, 20] as const, level);
      const quality = at([85, 65, 45, 30] as const, level);
      const pad = Math.round(mag * img.w) + 2 * ctx.modulePx;
      const persp = perspectiveWarp(padWhite(img, pad), mag, rng);
      let cur = vignette(persp.img, vig);
      cur = gaussianBlur(cur, sigma);
      cur = gammaCurve(cur, gamma);
      cur = addGaussianNoise(cur, noise, rng);
      cur = jpegLike(mapPixels(cur, clamp255), quality);
      return { img: cur, params: { perspMag: mag, perspCorners: persp.corners, blurSigmaPx: sigma, vignette: vig, gamma, noiseSigma: noise, jpegQuality: quality } };
    },
  },
];

// ---------------------------------------------------------------------------------------------------------------------
// Image generation
// ---------------------------------------------------------------------------------------------------------------------

export interface ImageParams {
  readonly condition: string;
  readonly severity: Severity;
  readonly level: number;
  readonly sourceId: string;
  readonly seed: number;
  readonly sourcePxPerModule: number;
  readonly width: number;
  readonly height: number;
  readonly transform: Params;
}

export interface CorpusImage {
  readonly frame: Frame;
  readonly params: ImageParams;
}

export function generateImage(source: SourceCode, condition: ConditionDef, level: number, seed: number): CorpusImage {
  const rng = new Rng(seed);
  const modulePx = condition.basePx(level);
  const sharp = rasterizeAt(source.matrix, modulePx);
  const result = condition.apply(sharp, level, rng, { modulePx, qrModules: source.matrix.size, quiet: QUIET_MODULES });
  const frame = toFrame(result.img);
  return {
    frame,
    params: {
      condition: condition.id,
      severity: SEVERITIES[level] as Severity,
      level,
      sourceId: source.id,
      seed: seed >>> 0,
      sourcePxPerModule: modulePx,
      width: frame.width,
      height: frame.height,
      transform: result.params,
    },
  };
}

/** Deterministic seed for replicate `replicate` of one (condition, severity) cell. */
export function cellSeed(baseSeed: number, conditionIndex: number, level: number, replicate: number): number {
  return mixSeed(baseSeed, conditionIndex, level, replicate);
}

/**
 * Source for a replicate: classes rotate short, chunk, maxchunk; ECC alternates every full rotation (offset by cell)
 * so any prefix of three replicates covers all three payload classes and the full tier covers all six sources evenly.
 */
export function pickSource(sources: readonly SourceCode[], conditionIndex: number, level: number, replicate: number): SourceCode {
  const cls: PayloadClass = (['short', 'chunk', 'maxchunk'] as const)[replicate % 3] as PayloadClass;
  const ecc: Ecc = (Math.floor(replicate / 3) + conditionIndex + level) % 2 === 0 ? 'L' : 'M';
  return sources.find((s) => s.cls === cls && s.ecc === ecc) as SourceCode;
}

// ---------------------------------------------------------------------------------------------------------------------
// Decode harness
// ---------------------------------------------------------------------------------------------------------------------

/**
 * success = exact source text; null = no decode; empty = the raw decoder returned '' (a false-positive locator hit that
 * every in-repo consumer filters, see DEF-A-3); wrong = a non-empty string different from the source (must never
 * happen); threw = decoder threw.
 */
export type Outcome = 'success' | 'null' | 'empty' | 'wrong' | 'threw';

export interface Attempt {
  readonly outcome: Outcome;
  readonly decoded: string | null;
  readonly error: string | null;
  readonly ms: number;
}

export function attemptDecode(decoder: QrFrameDecoder, frame: Frame, expected: string): Attempt {
  const t0 = performance.now();
  try {
    const decoded = decoder.decode(frame);
    const outcome: Outcome = decoded === null ? 'null' : decoded === expected ? 'success' : decoded === '' ? 'empty' : 'wrong';
    return { outcome, decoded, error: null, ms: performance.now() - t0 };
  } catch (e) {
    return { outcome: 'threw', decoded: null, error: e instanceof Error ? e.name : typeof e, ms: performance.now() - t0 };
  }
}

export interface MultipartCounts {
  /** Attempts on chunk-carrying sources (chunk, maxchunk). */
  attempts: number;
  /** Decoder returned text. */
  decoded: number;
  /** parseChunk accepted AND the parsed chunk equals the source chunk. */
  accepted: number;
  /** Decoder returned null: counted as a failed scan, no chunk accepted. */
  decodeFailed: number;
  /** Decoder returned '': filtered like null by the pipeline (boundedText / camera length guard), never parsed. */
  emptyFiltered: number;
  /** parseChunk threw BAD_CHUNK on decoded text (corruption caught by the strict parser). */
  parseRejected: number;
  /** parseChunk accepted a chunk that differs from the source (must stay 0). */
  corruptAccepted: number;
}

export interface CellResult {
  condition: string;
  family: string;
  severity: Severity;
  level: number;
  attempts: number;
  successes: number;
  /** Decoder returned null. */
  failures: number;
  /** Raw decoder returned '' (false-positive hit; filtered downstream). Reported separately, never a payload. */
  emptyString: number;
  /** Decoder returned text different from the source. Must be 0. */
  wrong: number;
  /** Decoder threw. Must be 0. */
  threw: number;
  bySource: Record<string, { attempts: number; successes: number }>;
  seeds: number[];
  paramsSample: ImageParams[];
  wrongSamples: { params: ImageParams; decodedLength: number }[];
  multipart: MultipartCounts;
  frameWidthRange: [number, number];
  durationMs: number;
  decodeMs: number;
}

export function runCell(
  decoder: QrFrameDecoder,
  sources: readonly SourceCode[],
  conditionIndex: number,
  level: number,
  replicates: number,
  baseSeed: number = CORPUS_BASE_SEED,
): CellResult {
  const condition = CONDITIONS[conditionIndex] as ConditionDef;
  const t0 = performance.now();
  const res: CellResult = {
    condition: condition.id, family: condition.family, severity: SEVERITIES[level] as Severity, level,
    attempts: 0, successes: 0, failures: 0, emptyString: 0, wrong: 0, threw: 0,
    bySource: {}, seeds: [], paramsSample: [], wrongSamples: [],
    multipart: { attempts: 0, decoded: 0, accepted: 0, decodeFailed: 0, emptyFiltered: 0, parseRejected: 0, corruptAccepted: 0 },
    frameWidthRange: [Infinity, 0], durationMs: 0, decodeMs: 0,
  };
  for (let r = 0; r < replicates; r++) {
    const source = pickSource(sources, conditionIndex, level, r);
    const seed = cellSeed(baseSeed, conditionIndex, level, r);
    const img = generateImage(source, condition, level, seed);
    const a = attemptDecode(decoder, img.frame, source.text);
    res.attempts++;
    res.decodeMs += a.ms;
    res.seeds.push(seed);
    if (r < 2) res.paramsSample.push(img.params);
    res.frameWidthRange = [Math.min(res.frameWidthRange[0], img.frame.width), Math.max(res.frameWidthRange[1], img.frame.width)];
    const bucket = (res.bySource[source.id] ??= { attempts: 0, successes: 0 });
    bucket.attempts++;
    if (a.outcome === 'success') { res.successes++; bucket.successes++; }
    else if (a.outcome === 'null') res.failures++;
    else if (a.outcome === 'empty') res.emptyString++;
    else if (a.outcome === 'wrong') {
      res.wrong++;
      if (res.wrongSamples.length < 3) res.wrongSamples.push({ params: img.params, decodedLength: a.decoded?.length ?? 0 });
    } else res.threw++;
    if (source.cls !== 'short') {
      const m = res.multipart;
      m.attempts++;
      if (a.decoded === null) m.decodeFailed++;
      else if (a.decoded === '') m.emptyFiltered++;
      else {
        m.decoded++;
        try {
          const parsed = parseChunk(a.decoded);
          const want = parseChunk(source.text);
          if (parsed.session === want.session && parsed.index === want.index && parsed.total === want.total && parsed.data === want.data) m.accepted++;
          else m.corruptAccepted++;
        } catch (e) {
          if (e instanceof QrExchangeError && e.code === 'BAD_CHUNK') m.parseRejected++;
          else throw e;
        }
      }
    }
  }
  res.durationMs = performance.now() - t0;
  return res;
}

export interface TransferResult {
  condition: string;
  severity: Severity;
  chunks: number;
  /** Frames scanned (initial + retries). */
  frames: number;
  /** Decoder returned null for a frame. */
  decodeFailed: number;
  /** Decoder returned '' for a frame (filtered like null, the frame is rescanned). */
  emptyResults: number;
  /** Assembler threw a QrExchangeError for a decoded chunk (never accepted into the payload). */
  assemblerRejected: number;
  /** All chunks received. */
  complete: boolean;
  /** Complete AND payload equals the original bytes. Complete with different bytes must never happen. */
  payloadMatches: boolean;
  wrongDecodes: number;
}

/**
 * Multipart end-to-end under one degradation: every chunk of a seeded transfer is imaged (up to `retries` fresh frames
 * with new seeds, like re-scanning), decoded text goes to the Assembler. Never allowed: a complete payload that differs
 * from the original, or a decode that differs from its source chunk.
 */
/** The exact frame runTransfer scans for `chunkIndex` of the seeded transfer on its `attempt`-th rescan. */
export function transferChunkImage(
  conditionIndex: number, level: number, transferSeed: number, chunkIndex: number, attempt: number, payloadBytes = 1400,
): { readonly image: CorpusImage; readonly source: SourceCode } {
  const condition = CONDITIONS[conditionIndex] as ConditionDef;
  const text = buildTransfer(transferSeed, payloadBytes).chunks[chunkIndex] as string;
  const source = sourceFromText('chunk', chunkIndex % 2 === 0 ? 'L' : 'M', text);
  return { image: generateImage(source, condition, level, mixSeed(transferSeed, conditionIndex, level, chunkIndex, attempt)), source };
}

export function runTransfer(
  decoder: QrFrameDecoder,
  conditionIndex: number,
  level: number,
  retries: number,
  transferSeed: number,
  payloadBytes = 1400,
): TransferResult {
  const condition = CONDITIONS[conditionIndex] as ConditionDef;
  const transfer = buildTransfer(transferSeed, payloadBytes);
  const assembler = new Assembler();
  const res: TransferResult = {
    condition: condition.id, severity: SEVERITIES[level] as Severity, chunks: transfer.chunks.length,
    frames: 0, decodeFailed: 0, emptyResults: 0, assemblerRejected: 0, complete: false, payloadMatches: false, wrongDecodes: 0,
  };
  let finalPayload: Uint8Array | undefined;
  for (let i = 0; i < transfer.chunks.length; i++) {
    const text = transfer.chunks[i] as string;
    const source = sourceFromText('chunk', i % 2 === 0 ? 'L' : 'M', text);
    for (let attempt = 0; attempt <= retries; attempt++) {
      const seed = mixSeed(transferSeed, conditionIndex, level, i, attempt);
      const img = generateImage(source, condition, level, seed);
      res.frames++;
      const a = attemptDecode(decoder, img.frame, text);
      if (a.outcome === 'wrong' || a.outcome === 'threw') res.wrongDecodes++;
      if (a.outcome === 'empty') res.emptyResults++;
      if (a.decoded === null || a.decoded === '') { res.decodeFailed++; continue; }
      try {
        const added = assembler.add(a.decoded);
        if (added.complete && added.payload !== undefined) finalPayload = added.payload;
      } catch (e) {
        if (e instanceof QrExchangeError) res.assemblerRejected++;
        else throw e;
      }
      break;
    }
  }
  res.complete = finalPayload !== undefined;
  res.payloadMatches = finalPayload !== undefined && finalPayload.length === transfer.payload.length && finalPayload.every((b, k) => b === transfer.payload[k]);
  return res;
}
