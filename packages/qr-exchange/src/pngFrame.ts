import { crc32Bytes } from './multipart.js';
import type { Frame } from './readers.js';

// Screenshots use non-interlaced, 8-bit RGB or RGBA. The browser decoder handles other PNG encodings.
const IHDR = 0x49484452;
const IDAT = 0x49444154;
const IEND = 0x49454e44;
const TRNS = 0x74524e53;
const MAX_CHUNKS = 8192;
const MAX_DIM = 65_536;
const MAX_RAW_SCANLINE_BYTES = 64 * 1024 * 1024;

function isValidDim(value: number): boolean {
  return Number.isInteger(value) && value > 0 && value <= MAX_DIM;
}

function paeth(left: number, up: number, diagonal: number): number {
  const p = left + up - diagonal;
  const a = Math.abs(p - left), b = Math.abs(p - up), c = Math.abs(p - diagonal);
  return a <= b && a <= c ? left : b <= c ? up : diagonal;
}

/**
 * The caller bounds the selected file's byte length and declared pixel count before entry.
 * Read the selected file itself so no canvas permission or fingerprinting exception is needed.
 * Retain two filter rows, a bounded output frame, and at most the input file's compressed data.
 */
export async function screenshotPngFrame(bytes: Uint8Array<ArrayBuffer>, width: number, height: number,
  outWidth: number, outHeight: number, signal?: AbortSignal): Promise<Frame | undefined> {
  if (!isValidDim(width) || !isValidDim(height) || !isValidDim(outWidth) || !isValidDim(outHeight)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || view.getUint32(12) !== IHDR ||
      view.getUint32(16) !== width || view.getUint32(20) !== height || bytes[24] !== 8 ||
      bytes[26] !== 0 || bytes[27] !== 0 || bytes[28] !== 0) return undefined;
  const channels = bytes[25] === 2 ? 3 : bytes[25] === 6 ? 4 : 0;
  if (!channels || typeof DecompressionStream === 'undefined') return undefined;
  const stride = width * channels;
  if (height * (stride + 1) > MAX_RAW_SCANLINE_BYTES) return undefined;
  if (crc32Bytes(bytes.subarray(12, 29)) !== view.getUint32(29)) return undefined;
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let pos = 33, chunks = 0, ended = false, sawIdat = false, idatEnded = false;
  while (pos <= bytes.length - 12 && ++chunks <= MAX_CHUNKS) {
    const len = view.getUint32(pos), type = view.getUint32(pos + 4);
    if (len > bytes.length - pos - 12 || type === IHDR || type === TRNS) return undefined;
    if (crc32Bytes(bytes.subarray(pos + 4, pos + 8 + len)) !== view.getUint32(pos + 8 + len)) return undefined;
    // Animation, EXIF orientation and unknown critical chunks are left to the native decoder.
    if (type === 0x6163544c || type === 0x65584966 || ((type & 0x20000000) === 0 && ![IDAT, IEND, 0x504c5445].includes(type))) return undefined;
    if (type === IEND) { ended = len === 0 && pos + 12 === bytes.length; break; }
    if (type === IDAT) {
      if (idatEnded) return undefined;
      sawIdat = true;
      if (len) parts.push(bytes.subarray(pos + 8, pos + 8 + len));
    } else if (sawIdat) {
      idatEnded = true;
    }
    pos += len + 12;
  }
  if (!ended || !parts.length) return undefined;
  let row = new Uint8Array(stride + 1), previous = new Uint8Array(stride + 1);
  const data = new Uint8ClampedArray(outWidth * outHeight * 4);
  try {
    const reader = new Blob(parts).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    let y = 0, offset = 0, targetY = 0;
    try {
      while (!signal?.aborted) {
        const { done, value } = await reader.read();
        if (done) return y === height && offset === 0 && targetY === outHeight ? { data, width: outWidth, height: outHeight } : undefined;
        let start = 0;
        while (start < value.length) {
          if (signal?.aborted || y >= height) return undefined;
          const count = Math.min(row.length - offset, value.length - start);
          row.set(value.subarray(start, start + count), offset);
          start += count; offset += count;
          if (offset !== row.length) continue;
          const filter = row[0]!;
          if (filter > 4) return undefined;
          for (let i = 1; filter && i <= stride; i++) {
            const a = i > channels ? row[i - channels]! : 0, b = previous[i]!;
            const c = i > channels ? previous[i - channels]! : 0;
            const prediction = filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >>> 1 : paeth(a, b, c);
            row[i] = row[i]! + prediction;
          }
          if (targetY < outHeight && y === Math.floor((targetY + 0.5) * height / outHeight)) {
            for (let x = 0; x < outWidth; x++) {
              const s = 1 + Math.floor((x + 0.5) * width / outWidth) * channels;
              const d = (targetY * outWidth + x) * 4;
              const alpha = channels === 4 ? row[s + 3]! / 255 : 1;
              for (let k = 0; k < 3; k++) data[d + k] = row[s + k]! * alpha + 255 * (1 - alpha);
              data[d + 3] = 255;
            }
            targetY++;
          }
          [row, previous] = [previous, row];
          offset = 0; y++;
        }
      }
      return undefined;
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  } catch {
    return undefined;
  }
}
