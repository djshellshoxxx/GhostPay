// @ts-check
// Fields shared by the bounded reader and the deterministic writer.
/** @typedef {{ name: string, data: Uint8Array }} ZipEntry */

export const SIG_LOCAL = 0x04034b50;
export const SIG_CENTRAL = 0x02014b50;
export const SIG_EOCD = 0x06054b50;
export const LOCAL_LEN = 30;
export const CENTRAL_LEN = 46;
export const EOCD_LEN = 22;
export const VERSION = 20; // 2.0: deflate, directories
export const FLAG_UTF8 = 0x0800;
export const MAX_U16 = 0xffff;
export const MAX_U32 = 0xffffffff;

let crcTable = /** @type {Uint32Array | null} */ (null);

/**
 * CRC-32 (IEEE 802.3), table driven. Kept local so the kit does not depend on zlib.crc32 (Node >= 22.2).
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function crc32(bytes) {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  const t = crcTable;
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = /** @type {number} */ (t[(c ^ /** @type {number} */ (bytes[i])) & 0xff]) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
