// @ts-check
// Deterministic ZIP output for hosting-kit archives.
import zlib from 'node:zlib';
import { ERROR_CODES, KitError } from '../errors.mjs';
import { collisionKey, compareUtf8, quote, validateRelativePath } from './paths.mjs';
import {
  CENTRAL_LEN, EOCD_LEN, FLAG_UTF8, LOCAL_LEN, MAX_U16, MAX_U32,
  SIG_CENTRAL, SIG_EOCD, SIG_LOCAL, VERSION, crc32,
} from './zip-format.mjs';

/** @typedef {import('./zip-format.mjs').ZipEntry} ZipEntry */

const MADE_BY_UNIX = (3 << 8) | VERSION;
const DOS_TIME = 0; // 00:00:00
const DOS_DATE = (0 << 9) | (1 << 5) | 1; // 1980-01-01
const MODE_FILE = 0o100644;
// Permissive structural bounds used when the writer checks its own entry names.
const WRITER_PATH_LIMITS = { maxPathBytes: MAX_U16, maxSegmentBytes: 255, maxDepth: 1024 };

/**
 * Build a ZIP archive deterministically: entries sorted by UTF-8 name, fixed DOS timestamp, mode 0644, Unix
 * version-made-by, deflate level 9 unless storing is not larger (or `compression: 'store'`).
 * @param {ZipEntry[]} entries
 * @param {{ compression: 'deflate' | 'store' }} opts
 * @returns {Uint8Array}
 */
export function createZip(entries, opts) {
  if (opts.compression !== 'deflate' && opts.compression !== 'store') throw new KitError(ERROR_CODES.USAGE, `unknown compression ${String(opts.compression)}`);
  const sorted = [...entries].sort((a, b) => compareUtf8(a.name, b.name));
  checkWriterNames(sorted);
  if (sorted.length === 0) throw new KitError(ERROR_CODES.ARCHIVE, 'archive: cannot create an empty archive');
  if (sorted.length >= MAX_U16) throw new KitError(ERROR_CODES.LIMIT, 'too many entries for a ZIP without ZIP64');
  /** @type {Buffer[]} */
  const locals = [];
  /** @type {Buffer[]} */
  const centrals = [];
  let offset = 0;
  for (const e of sorted) {
    const name = Buffer.from(e.name, 'utf8');
    const data = Buffer.from(e.data.buffer, e.data.byteOffset, e.data.byteLength);
    const { method, payload } = compress(data, opts.compression);
    const crc = crc32(data);
    if (data.length >= MAX_U32 || payload.length >= MAX_U32) throw new KitError(ERROR_CODES.LIMIT, `entry too large for a ZIP without ZIP64: ${quote(e.name)}`);
    const local = localHeader({ method, crc, csize: payload.length, usize: data.length, name });
    centrals.push(centralHeader(local, offset));
    locals.push(local, payload);
    offset += local.length + payload.length;
    if (offset >= MAX_U32) throw new KitError(ERROR_CODES.LIMIT, 'archive too large for a ZIP without ZIP64');
  }
  const cd = Buffer.concat(centrals);
  if (offset + cd.length >= MAX_U32) throw new KitError(ERROR_CODES.LIMIT, 'archive too large for a ZIP without ZIP64');
  const eocd = Buffer.alloc(EOCD_LEN);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

/**
 * @param {ZipEntry[]} sorted
 */
function checkWriterNames(sorted) {
  const keys = new Set();
  for (const e of sorted) {
    const c = validateRelativePath(e.name, WRITER_PATH_LIMITS);
    if (!c.ok) throw new KitError(ERROR_CODES.PATH, `invalid entry name ${quote(e.name)}: ${c.reason}`);
    const k = collisionKey(e.name);
    if (keys.has(k)) throw new KitError(ERROR_CODES.ARCHIVE, `duplicate or colliding entry name ${quote(e.name)}`);
    keys.add(k);
  }
}

/**
 * @param {Buffer} data
 * @param {'deflate' | 'store'} mode
 * @returns {{ method: 0 | 8, payload: Buffer }}
 */
function compress(data, mode) {
  if (mode === 'store') return { method: 0, payload: data };
  const deflated = zlib.deflateRawSync(data, { level: 9 });
  return deflated.length < data.length ? { method: 8, payload: deflated } : { method: 0, payload: data };
}

/**
 * @param {{ method: number, crc: number, csize: number, usize: number, name: Buffer }} f
 * @returns {Buffer}
 */
function localHeader(f) {
  const b = Buffer.alloc(LOCAL_LEN + f.name.length);
  b.writeUInt32LE(SIG_LOCAL, 0);
  b.writeUInt16LE(VERSION, 4);
  b.writeUInt16LE(FLAG_UTF8, 6);
  b.writeUInt16LE(f.method, 8);
  b.writeUInt16LE(DOS_TIME, 10);
  b.writeUInt16LE(DOS_DATE, 12);
  b.writeUInt32LE(f.crc, 14);
  b.writeUInt32LE(f.csize, 18);
  b.writeUInt32LE(f.usize, 22);
  b.writeUInt16LE(f.name.length, 26);
  b.writeUInt16LE(0, 28);
  f.name.copy(b, LOCAL_LEN);
  return b;
}

/**
 * @param {Buffer} local Local header followed by the UTF-8 name
 * @param {number} offset
 * @returns {Buffer}
 */
function centralHeader(local, offset) {
  const b = Buffer.alloc(CENTRAL_LEN + local.length - LOCAL_LEN);
  b.writeUInt32LE(SIG_CENTRAL, 0);
  b.writeUInt16LE(MADE_BY_UNIX, 4);
  // Version needed through extra-field length are identical in both records.
  local.copy(b, 6, 4, LOCAL_LEN);
  // Buffer.alloc leaves the comment length, disk number and internal attributes zero.
  b.writeUInt32LE((MODE_FILE << 16) >>> 0, 38);
  b.writeUInt32LE(offset, 42);
  local.copy(b, CENTRAL_LEN, LOCAL_LEN);
  return b;
}
