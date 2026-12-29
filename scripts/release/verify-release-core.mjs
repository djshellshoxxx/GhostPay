// Offline release integrity, authenticity, SBOM, archive, and signed-policy verification core.
// Pure Node.js standard library only (zero external runtime dependencies, zero network calls).
//
// Security boundaries enforced:
//   - Strict RFC 8259 JSON parser (no duplicate keys, no prototype pollution, bounded depth/size).
//   - Bounded TOCTOU-resistant regular-file reads via lstat/open/fstat/post-read snapshot checks.
//   - Strict separation of integrity, authenticity, reproducibility, and security qualification.
//   - Signing keys and trust roots bundled inside the artifact directory are NEVER trusted.
//   - Streaming/bounded tar.gz inspection without extracting untrusted files to disk.
//   - Signed policy support (SSH/PGP) for downgrade/rollback, revocation, and stale-release warnings.
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

export const LIMITS = Object.freeze({
  MAX_MANIFEST_BYTES: 16 * 1024 * 1024,
  MAX_SBOM_BYTES: 32 * 1024 * 1024,
  MAX_LOCKFILE_BYTES: 32 * 1024 * 1024,
  MAX_SUMS_BYTES: 4 * 1024 * 1024,
  MAX_POLICY_BYTES: 1 * 1024 * 1024,
  MAX_SIG_BYTES: 256 * 1024,
  MAX_TRUST_BYTES: 1 * 1024 * 1024,
  MAX_TARBALL_BYTES: 256 * 1024 * 1024,
  MAX_UNCOMPRESSED_BYTES: 256 * 1024 * 1024,
  MAX_FILE_BYTES: 64 * 1024 * 1024,
  MAX_MEMBERS: 20_000,
  MAX_PATH_BYTES: 512,
  MAX_SEGMENT_BYTES: 255,
  MAX_JSON_DEPTH: 32,
  MAX_COMPRESSION_RATIO: 500,
  RATIO_CHECK_MIN_BYTES: 16 * 1024 * 1024,
  MAX_EPOCH: 253402300799, // 9999-12-31T23:59:59Z
  MAX_PAX_BYTES: 64 * 1024,
  MAX_LONGNAME_BYTES: 4096,
});

export const RELEASE_TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
export const PLAIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const HEX40_RE = /^[0-9a-f]{40}$/;
export const HEX64_RE = /^[0-9a-f]{64}$/;

const WIN_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const BIDI_OR_CTL_RE = /[\x00-\x1f\x7f-\x9f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/;
const SNAPSHOT_FIELDS = ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];

const ALLOWED_SSH_KEY_TYPES = new Set([
  'ssh-ed25519',
  'ssh-rsa',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'sk-ssh-ed25519@openssh.com',
  'sk-ecdsa-sha2-nistp256@openssh.com',
]);

const ANVIL_DEV_KEYS = [
  'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
];

const SECRET_PATTERNS = [
  { name: 'PEM private key', re: /-----BEGIN [A-Z ]*PRIVATE[ ]KEY-----/ },
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/ },
  { name: 'AWS access key id', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { name: 'API key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b/ },
  { name: 'RPC URL with embedded key', re: /(?:infura\.io\/v3\/|alchemy\.com\/v2\/|quiknode\.pro\/|ankr\.com\/[a-z_]+\/)[0-9A-Za-z_-]{16,}/ },
  { name: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
];

const FORBIDDEN_BUNDLE_NAMES = new Set(['.ds_store', 'thumbs.db', 'ghostpay-lean-build.json', '.env', '.env.local']);

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha512Base64(buf) {
  return createHash('sha512').update(buf).digest('base64');
}

export function sameSnapshot(a, b) {
  return SNAPSHOT_FIELDS.every((k) => a[k] === b[k]);
}

/**
 * Validate a flat file name (no directory separators, no traversal, no Windows reserved names).
 */
export function validatePlainFileName(name) {
  if (typeof name !== 'string' || name.length === 0) return { ok: false, reason: 'empty filename' };
  if (name.length > 255) return { ok: false, reason: 'filename exceeds 255 characters' };
  if (BIDI_OR_CTL_RE.test(name)) return { ok: false, reason: 'control or bidi character in filename' };
  if (name.includes('/') || name.includes('\\') || name.includes('..')) {
    return { ok: false, reason: 'path separator or traversal in filename' };
  }
  if (!PLAIN_NAME_RE.test(name)) return { ok: false, reason: 'filename contains disallowed characters' };
  if (name.endsWith('.') || name.endsWith(' ')) return { ok: false, reason: 'trailing dot or space in filename' };
  if (WIN_RESERVED_RE.test(name)) return { ok: false, reason: 'Windows reserved device name' };
  return { ok: true };
}

/**
 * Validate an archive member path cleanly across POSIX, macOS, and Windows rules.
 */
export function validateArchivePath(rawPath, {
  isDir = false,
  maxPathBytes = LIMITS.MAX_PATH_BYTES,
  maxSegmentBytes = LIMITS.MAX_SEGMENT_BYTES,
} = {}) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) {
    return { ok: false, reason: 'empty archive path' };
  }
  if (Buffer.byteLength(rawPath, 'utf8') > maxPathBytes) {
    return { ok: false, reason: `archive path exceeds ${maxPathBytes} bytes` };
  }
  // Check unpaired UTF-16 surrogates
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = rawPath.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return { ok: false, reason: 'unpaired UTF-16 surrogate in path' };
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return { ok: false, reason: 'unpaired UTF-16 surrogate in path' };
    }
  }
  if (BIDI_OR_CTL_RE.test(rawPath)) {
    return { ok: false, reason: 'control or bidi character in archive path' };
  }
  if (rawPath.includes('\\') || rawPath.includes(':')) {
    return { ok: false, reason: 'backslash or colon in archive path' };
  }
  if (rawPath.startsWith('/')) {
    return { ok: false, reason: 'absolute archive path' };
  }
  let clean = rawPath;
  if (clean.endsWith('/')) {
    if (!isDir) return { ok: false, reason: 'non-directory archive entry ends with slash' };
    clean = clean.slice(0, -1);
    if (clean.endsWith('/')) return { ok: false, reason: 'empty segment in directory path' };
  }
  if (clean.length === 0) return { ok: false, reason: 'empty normalized archive path' };
  const parts = clean.split('/');
  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..') {
      return { ok: false, reason: 'non-normalized or parent-traversal segment in archive path' };
    }
    if (Buffer.byteLength(seg, 'utf8') > maxSegmentBytes) {
      return { ok: false, reason: `archive path segment exceeds ${maxSegmentBytes} bytes` };
    }
    if (seg.endsWith('.') || seg.endsWith(' ')) {
      return { ok: false, reason: 'trailing dot or space in archive path segment' };
    }
    if (WIN_RESERVED_RE.test(seg)) {
      return { ok: false, reason: 'Windows reserved device name in archive path' };
    }
  }
  return {
    ok: true,
    normalized: clean,
    canonicalLower: clean.normalize('NFC').toLowerCase(),
    parts,
  };
}

/**
 * Strict RFC 8259 JSON parser: rejects invalid UTF-8, BOM, duplicate keys, NaN/Infinity,
 * unsafe depth, trailing tokens, and guards against prototype pollution.
 */
export function parseStrictJson(input, { maxBytes = LIMITS.MAX_MANIFEST_BYTES, maxDepth = LIMITS.MAX_JSON_DEPTH } = {}) {
  let str;
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    if (input.byteLength > maxBytes) {
      throw new Error(`JSON exceeds ${maxBytes} byte limit`);
    }
    // Reject UTF-8 BOM
    if (input.byteLength >= 3 && input[0] === 0xef && input[1] === 0xbb && input[2] === 0xbf) {
      throw new Error('UTF-8 BOM is not permitted in JSON');
    }
    try {
      str = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input);
    } catch {
      throw new Error('JSON is not valid UTF-8');
    }
  } else if (typeof input === 'string') {
    if (Buffer.byteLength(input, 'utf8') > maxBytes) {
      throw new Error(`JSON exceeds ${maxBytes} byte limit`);
    }
    if (input.charCodeAt(0) === 0xfeff) {
      throw new Error('UTF-8 BOM is not permitted in JSON');
    }
    str = input;
  } else {
    throw new Error('JSON input must be a string or byte buffer');
  }

  const len = str.length;
  let pos = 0;

  function skipWs() {
    while (pos < len) {
      const c = str.charCodeAt(pos);
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) pos++;
      else break;
    }
  }

  function parseString() {
    pos++; // consume opening '"'
    let out = '';
    let chunkStart = pos;
    while (pos < len) {
      const c = str.charCodeAt(pos);
      if (c === 0x22) { // '"'
        out += str.slice(chunkStart, pos);
        pos++;
        return out;
      }
      if (c === 0x5c) { // '\'
        out += str.slice(chunkStart, pos);
        pos++;
        if (pos >= len) throw new Error('unterminated string escape');
        const esc = str.charCodeAt(pos++);
        switch (esc) {
          case 0x22: out += '"'; break;
          case 0x5c: out += '\\'; break;
          case 0x2f: out += '/'; break;
          case 0x62: out += '\b'; break;
          case 0x66: out += '\f'; break;
          case 0x6e: out += '\n'; break;
          case 0x72: out += '\r'; break;
          case 0x74: out += '\t'; break;
          case 0x75: {
            if (pos + 4 > len) throw new Error('truncated unicode escape');
            let code = 0;
            for (let j = 0; j < 4; j++) {
              const h = str.charCodeAt(pos++);
              code <<= 4;
              if (h >= 0x30 && h <= 0x39) code |= h - 0x30;
              else if (h >= 0x41 && h <= 0x46) code |= h - 0x37;
              else if (h >= 0x61 && h <= 0x66) code |= h - 0x57;
              else throw new Error('invalid hex digit in unicode escape');
            }
            out += String.fromCharCode(code);
            break;
          }
          default:
            throw new Error('invalid JSON escape sequence');
        }
        chunkStart = pos;
      } else if (c < 0x20) {
        throw new Error('unescaped control character in JSON string');
      } else {
        pos++;
      }
    }
    throw new Error('unterminated JSON string');
  }

  function parseNumber() {
    const start = pos;
    if (str.charCodeAt(pos) === 0x2d) pos++;
    if (pos >= len) throw new Error('invalid JSON number');
    const first = str.charCodeAt(pos);
    if (first === 0x30) {
      pos++;
      if (pos < len) {
        const next = str.charCodeAt(pos);
        if (next >= 0x30 && next <= 0x39) throw new Error('leading zero in JSON number');
      }
    } else if (first >= 0x31 && first <= 0x39) {
      pos++;
      while (pos < len) {
        const d = str.charCodeAt(pos);
        if (d >= 0x30 && d <= 0x39) pos++;
        else break;
      }
    } else {
      throw new Error('invalid JSON number');
    }
    if (pos < len && str.charCodeAt(pos) === 0x2e) {
      pos++;
      if (pos >= len) throw new Error('invalid fraction in JSON number');
      const d = str.charCodeAt(pos);
      if (d < 0x30 || d > 0x39) throw new Error('invalid fraction in JSON number');
      while (pos < len) {
        const c = str.charCodeAt(pos);
        if (c >= 0x30 && c <= 0x39) pos++;
        else break;
      }
    }
    if (pos < len) {
      const e = str.charCodeAt(pos);
      if (e === 0x65 || e === 0x45) {
        pos++;
        if (pos < len && (str.charCodeAt(pos) === 0x2b || str.charCodeAt(pos) === 0x2d)) pos++;
        if (pos >= len) throw new Error('invalid exponent in JSON number');
        const d = str.charCodeAt(pos);
        if (d < 0x30 || d > 0x39) throw new Error('invalid exponent in JSON number');
        while (pos < len) {
          const c = str.charCodeAt(pos);
          if (c >= 0x30 && c <= 0x39) pos++;
          else break;
        }
      }
    }
    const raw = str.slice(start, pos);
    const num = Number(raw);
    if (!Number.isFinite(num)) throw new Error('JSON number overflow');
    return Object.is(num, -0) ? 0 : num;
  }

  function parseValue(depth) {
    if (depth > maxDepth) throw new Error(`JSON nesting exceeds maxDepth ${maxDepth}`);
    skipWs();
    if (pos >= len) throw new Error('unexpected end of JSON');
    const c = str.charCodeAt(pos);
    if (c === 0x7b) { // '{'
      pos++;
      skipWs();
      const obj = {};
      if (pos < len && str.charCodeAt(pos) === 0x7d) {
        pos++;
        return obj;
      }
      const seen = new Set();
      while (true) {
        skipWs();
        if (pos >= len || str.charCodeAt(pos) !== 0x22) throw new Error('expected JSON object key string');
        const key = parseString();
        if (seen.has(key)) throw new Error(`duplicate JSON key: ${key.slice(0, 64)}`);
        seen.add(key);
        skipWs();
        if (pos >= len || str.charCodeAt(pos) !== 0x3a) throw new Error('expected colon after JSON object key');
        pos++;
        const val = parseValue(depth + 1);
        Object.defineProperty(obj, key, { value: val, enumerable: true, writable: true, configurable: true });
        skipWs();
        if (pos >= len) throw new Error('unterminated JSON object');
        const sepChar = str.charCodeAt(pos++);
        if (sepChar === 0x7d) return obj;
        if (sepChar !== 0x2c) throw new Error('expected comma or closing brace in JSON object');
      }
    }
    if (c === 0x5b) { // '['
      pos++;
      skipWs();
      const arr = [];
      if (pos < len && str.charCodeAt(pos) === 0x5d) {
        pos++;
        return arr;
      }
      while (true) {
        arr.push(parseValue(depth + 1));
        skipWs();
        if (pos >= len) throw new Error('unterminated JSON array');
        const sepChar = str.charCodeAt(pos++);
        if (sepChar === 0x5d) return arr;
        if (sepChar !== 0x2c) throw new Error('expected comma or closing bracket in JSON array');
      }
    }
    if (c === 0x22) return parseString();
    if (c === 0x74 && str.startsWith('true', pos)) { pos += 4; return true; }
    if (c === 0x66 && str.startsWith('false', pos)) { pos += 5; return false; }
    if (c === 0x6e && str.startsWith('null', pos)) { pos += 4; return null; }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) return parseNumber();
    throw new Error('unexpected token in JSON');
  }

  const value = parseValue(0);
  skipWs();
  if (pos !== len) throw new Error('trailing content after JSON root value');
  return value;
}

/**
 * Read a regular, non-symlink file safely in one bounded snapshot pass.
 */
export function readRegularFileSnapshot(filePath, {
  maxBytes = LIMITS.MAX_MANIFEST_BYTES,
  allowSnapshotFallback = process.platform === 'win32',
  fsConstants = constants,
} = {}) {
  const before = lstatSync(filePath, { bigint: true });
  if (before.isSymbolicLink() || !before.isFile()) {
    throw new Error('path is not a regular non-symlink file');
  }
  if (before.size > BigInt(maxBytes)) {
    throw new Error(`file exceeds ${maxBytes} byte limit`);
  }

  const hasPosixGuards =
    Number.isInteger(fsConstants.O_NOFOLLOW) && fsConstants.O_NOFOLLOW > 0 &&
    Number.isInteger(fsConstants.O_NONBLOCK) && fsConstants.O_NONBLOCK > 0;
  if (!hasPosixGuards && !allowSnapshotFallback) {
    throw new Error('platform lacks required O_NOFOLLOW/O_NONBLOCK file-open flags');
  }

  const flags = fsConstants.O_RDONLY |
    (hasPosixGuards ? (fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK) : 0);

  const fd = openSync(filePath, flags);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameSnapshot(before, opened)) {
      throw new Error('file changed before open');
    }
    if (opened.size > BigInt(maxBytes)) {
      throw new Error(`file exceeds ${maxBytes} byte limit`);
    }
    const expectedLen = Number(opened.size);
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(65536);
    while (true) {
      const n = readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes || total > expectedLen) {
        throw new Error('file grew or exceeded limit while reading');
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    if (total !== expectedLen) {
      throw new Error('file shrank or changed size while reading');
    }
    const afterFd = fstatSync(fd, { bigint: true });
    const afterPath = lstatSync(filePath, { bigint: true });
    if (!sameSnapshot(before, afterFd) || !sameSnapshot(before, afterPath)) {
      throw new Error('file modified concurrently during read');
    }
    const bytes = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return {
      bytes,
      size: total,
      sha256: sha256Hex(bytes),
      realPath: realpathSync(filePath),
      toctouMode: hasPosixGuards ? 'o-nofollow-nonblock-snapshot' : 'snapshot-only',
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Parse and compare SemVer-like release tags (`vMAJOR.MINOR.PATCH[-prerelease]`).
 */
export function parseReleaseTag(tag) {
  if (typeof tag !== 'string' || !RELEASE_TAG_RE.test(tag) || tag.includes('..')) return null;
  const dash = tag.indexOf('-');
  const coreStr = dash === -1 ? tag.slice(1) : tag.slice(1, dash);
  const preStr = dash === -1 ? '' : tag.slice(dash + 1);
  const coreParts = coreStr.split('.');
  if (coreParts.length !== 3) return null;
  const core = coreParts.map((p) => Number(p));
  if (core.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  const pre = preStr === '' ? [] : preStr.split('.');
  if (pre.some((s) => s.length === 0)) return null;
  return { raw: tag, major: core[0], minor: core[1], patch: core[2], pre };
}

export function compareReleaseTags(aStr, bStr) {
  const a = parseReleaseTag(aStr);
  const b = parseReleaseTag(bStr);
  if (!a || !b) throw new Error('cannot compare invalid release tag');
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const n = Math.min(a.pre.length, b.pre.length);
  for (let i = 0; i < n; i++) {
    const ai = a.pre[i];
    const bi = b.pre[i];
    if (ai === bi) continue;
    const aNum = /^[0-9]+$/.test(ai);
    const bNum = /^[0-9]+$/.test(bi);
    if (aNum && bNum) {
      const av = BigInt(ai);
      const bv = BigInt(bi);
      if (av !== bv) return av < bv ? -1 : 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  return a.pre.length === b.pre.length ? 0 : (a.pre.length < b.pre.length ? -1 : 1);
}

/**
 * Parse SHA256SUMS lines strictly (`<64 lowercase hex>  <plain name>` or ` *<plain name>`).
 */
export function parseSha256Sums(bytes) {
  const errors = [];
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { entries: new Map(), order: [], errors: ['SHA256SUMS is not valid UTF-8'] };
  }
  if (text.includes('\r')) {
    errors.push('SHA256SUMS contains CR/CRLF line endings');
  }
  if (text.includes('\x00')) {
    errors.push('SHA256SUMS contains NUL bytes');
  }
  const entries = new Map();
  const order = [];
  const rawLines = text.split('\n');
  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx];
    if (line === '') continue;
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (!m) {
      errors.push(`malformed SHA256SUMS line ${idx + 1}`);
      continue;
    }
    const digest = m[1];
    const name = m[2];
    const check = validatePlainFileName(name);
    if (!check.ok) {
      errors.push(`malformed SHA256SUMS line ${idx + 1}: unsafe file name (${check.reason})`);
      continue;
    }
    if (name === 'SHA256SUMS') {
      errors.push('SHA256SUMS must not list itself');
      continue;
    }
    if (entries.has(name)) {
      errors.push(`${name} is listed twice in SHA256SUMS`);
      continue;
    }
    entries.set(name, digest);
    order.push(name);
  }
  if (order.length === 0 && errors.length === 0) {
    errors.push('SHA256SUMS lists no files');
  }
  return { entries, order, errors };
}

/**
 * Strictly validate release-manifest.json bytes without JS type coercion.
 */
export function validateManifest(bytes, {
  expectedCommit,
  tarballName,
  sumsName,
  strictBundle = false,
} = {}) {
  const errors = [];
  const passes = [];
  let m;
  try {
    m = parseStrictJson(bytes, { maxBytes: LIMITS.MAX_MANIFEST_BYTES });
  } catch (e) {
    return { ok: false, manifest: null, artifacts: new Map(), tarNames: [], sbomNames: [], passes, errors: [`manifest JSON invalid: ${e.message}`] };
  }
  if (m === null || typeof m !== 'object' || Array.isArray(m)) {
    return { ok: false, manifest: null, artifacts: new Map(), tarNames: [], sbomNames: [], passes, errors: ['manifest root must be a JSON object'] };
  }

  if (m.schemaVersion === 1) passes.push('manifest schemaVersion 1');
  else errors.push(`unsupported manifest schemaVersion '${typeof m.schemaVersion === 'number' ? m.schemaVersion : typeof m.schemaVersion}'`);

  if (m.project === 'ghostpay-web') passes.push('manifest project ghostpay-web');
  else errors.push(`manifest project '${typeof m.project === 'string' ? m.project : typeof m.project}' != ghostpay-web`);

  if (m.channel === 'release') {
    passes.push('manifest channel is release');
  } else if (m.channel === 'development') {
    errors.push('manifest is a DEVELOPMENT build (local, untagged or dirty tree); it is not a release');
  } else if (m.channel === undefined || m.channel === null || m.channel === '') {
    errors.push('manifest has no channel field (built before channels existed, or altered); not accepted as a release');
  } else {
    errors.push(`unknown manifest channel '${typeof m.channel === 'string' ? m.channel : typeof m.channel}'`);
  }

  if (typeof m.commit === 'string' && HEX40_RE.test(m.commit) && m.commit === expectedCommit) {
    passes.push('manifest commit equals expected commit');
  } else {
    const shown = typeof m.commit === 'string' ? m.commit : `[${typeof m.commit}]`;
    errors.push(`manifest commit '${shown}' != expected ${expectedCommit}`);
  }

  const ver = m.version;
  if (typeof ver === 'string' && RELEASE_TAG_RE.test(ver) && !ver.includes('..')) {
    passes.push(`manifest version ${ver} is a release tag name`);
  } else {
    errors.push(`manifest version '${typeof ver === 'string' ? ver : typeof ver}' is not a release tag name`);
  }

  if (typeof m.tag !== 'string' || typeof ver !== 'string' || m.tag !== ver || ver.length === 0) {
    errors.push(`manifest tag '${typeof m.tag === 'string' ? m.tag : typeof m.tag}' != version '${typeof ver === 'string' ? ver : typeof ver}'`);
  }

  if (typeof ver === 'string' && tarballName === `ghostpay-web-${ver}.tar.gz`) {
    passes.push('tarball name matches manifest version');
  } else if (typeof ver === 'string') {
    errors.push(`tarball name ${tarballName} != ghostpay-web-${ver}.tar.gz (manifest version)`);
  }

  if (typeof m.checksumsFile !== 'string' || m.checksumsFile !== sumsName || !validatePlainFileName(m.checksumsFile).ok) {
    errors.push(`manifest checksumsFile '${typeof m.checksumsFile === 'string' ? m.checksumsFile : typeof m.checksumsFile}' != ${sumsName}`);
  }

  if (!m.lockfile || typeof m.lockfile !== 'object' || Array.isArray(m.lockfile) ||
      typeof m.lockfile.sha256 !== 'string' || !HEX64_RE.test(m.lockfile.sha256)) {
    errors.push('manifest has no valid lockfile sha256');
  } else if (m.lockfile.path !== undefined && m.lockfile.path !== 'package-lock.json') {
    errors.push('manifest lockfile.path must be package-lock.json');
  }

  // Contradiction guards between channel=release and build metadata.
  if (m.channel === 'release') {
    if (m.channelReasons !== undefined && (!Array.isArray(m.channelReasons) || m.channelReasons.length > 0)) {
      errors.push('manifest channel is release but channelReasons is non-empty');
    }
    if (m.sourceTree !== undefined) {
      if (!m.sourceTree || typeof m.sourceTree !== 'object' || Array.isArray(m.sourceTree)) {
        errors.push('manifest sourceTree must be an object');
      } else {
        if (m.sourceTree.clean !== true) {
          errors.push('manifest channel is release but sourceTree.clean is not true');
        }
        if (typeof m.commit === 'string' && m.sourceTree.tagCommit !== m.commit) {
          errors.push('manifest channel is release but sourceTree.tagCommit != commit');
        }
      }
    } else if (strictBundle) {
      errors.push('manifest lacks sourceTree metadata under strict bundle mode');
    }
  }

  if (m.sourceDateEpoch !== undefined) {
    if (!Number.isSafeInteger(m.sourceDateEpoch) || m.sourceDateEpoch < 0 || m.sourceDateEpoch > LIMITS.MAX_EPOCH) {
      errors.push('manifest sourceDateEpoch is out of bounds or non-integer');
    } else if (m.builtFromCommitTime !== undefined) {
      const expectedIso = new Date(m.sourceDateEpoch * 1000).toISOString();
      if (m.builtFromCommitTime !== expectedIso) {
        errors.push('manifest builtFromCommitTime contradicts sourceDateEpoch');
      }
    }
  } else if (strictBundle) {
    errors.push('manifest lacks sourceDateEpoch under strict bundle mode');
  }

  // Validate artifacts strictly.
  const artifacts = new Map();
  const tarNames = [];
  const sbomNames = [];
  if (!Array.isArray(m.artifacts) || m.artifacts.length === 0) {
    errors.push('manifest must include a non-empty artifacts array');
  } else {
    for (const a of m.artifacts) {
      if (!a || typeof a !== 'object' || Array.isArray(a)) {
        errors.push('malformed artifact entry in manifest (must be object)');
        continue;
      }
      const name = a.name;
      const kind = a.kind;
      const digest = a.sha256;
      const size = a.bytes;
      const nameCheck = validatePlainFileName(name);
      if (!nameCheck.ok || typeof digest !== 'string' || !HEX64_RE.test(digest) ||
          !Number.isSafeInteger(size) || size < 0) {
        errors.push(`malformed artifact record in manifest: ${typeof name === 'string' ? name.slice(0, 64) : typeof name}`);
        continue;
      }
      if (kind !== 'web-bundle-tarball' && kind !== 'sbom') {
        errors.push(`unexpected artifact kind '${typeof kind === 'string' ? kind : typeof kind}' in manifest for ${name}`);
        continue;
      }
      if (artifacts.has(name)) {
        errors.push(`artifact ${name} appears twice in the manifest`);
        continue;
      }
      artifacts.set(name, { name, kind, sha256: digest, bytes: size });
      if (kind === 'web-bundle-tarball') tarNames.push(name);
      if (kind === 'sbom') sbomNames.push(name);
    }
  }

  if (tarNames.length !== 1) {
    errors.push(`manifest must list exactly one web-bundle-tarball (has ${tarNames.length})`);
  } else if (tarNames[0] !== tarballName) {
    errors.push(`manifest tarball is ${tarNames[0]}, not ${tarballName}`);
  }
  if (sbomNames.length !== 1) {
    errors.push(`manifest must list exactly one sbom (has ${sbomNames.length})`);
  }

  return { ok: errors.length === 0, manifest: m, artifacts, tarNames, sbomNames, passes, errors };
}

/**
 * Validate CycloneDX SBOM structure, deterministic serialNumber/timestamp, no host path leakage,
 * and optional lockfile provenance binding.
 */
export function validateSbom(bytes, {
  lockfileSha256,
  sourceDateEpoch,
  lockfileBytes,
  strictBundle = false,
} = {}) {
  const errors = [];
  const passes = [];
  let sbom;
  try {
    sbom = parseStrictJson(bytes, { maxBytes: LIMITS.MAX_SBOM_BYTES });
  } catch (e) {
    return { ok: false, sbom: null, componentCount: 0, passes, errors: [`SBOM JSON invalid: ${e.message}`] };
  }
  if (!sbom || typeof sbom !== 'object' || Array.isArray(sbom)) {
    return { ok: false, sbom: null, componentCount: 0, passes, errors: ['SBOM root must be a JSON object'] };
  }
  if (sbom.bomFormat !== 'CycloneDX') {
    errors.push(`SBOM bomFormat '${typeof sbom.bomFormat === 'string' ? sbom.bomFormat : typeof sbom.bomFormat}' != CycloneDX`);
  }
  if (typeof sbom.specVersion !== 'string' || sbom.specVersion.length === 0) {
    errors.push('SBOM specVersion must be a non-empty string');
  }
  if (!Array.isArray(sbom.components)) {
    errors.push('SBOM components must be an array');
  }

  if (typeof lockfileSha256 === 'string' && HEX64_RE.test(lockfileSha256)) {
    const h = sha256Hex(Buffer.from(`ghostpay-sbom:${lockfileSha256}`));
    const expectedUuid = `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
    if (sbom.serialNumber !== undefined) {
      if (sbom.serialNumber !== expectedUuid) {
        errors.push('SBOM serialNumber does not match lockfile-derived UUID');
      } else {
        passes.push('SBOM serialNumber matches lockfile digest');
      }
    } else if (strictBundle) {
      errors.push('SBOM serialNumber missing under strict bundle mode');
    }
  }

  if (Number.isSafeInteger(sourceDateEpoch) && sourceDateEpoch >= 0 && sourceDateEpoch <= LIMITS.MAX_EPOCH) {
    const expectedTs = new Date(sourceDateEpoch * 1000).toISOString();
    const ts = sbom.metadata && typeof sbom.metadata === 'object' ? sbom.metadata.timestamp : undefined;
    if (ts !== undefined) {
      if (ts !== expectedTs) {
        errors.push('SBOM metadata.timestamp does not match manifest sourceDateEpoch');
      } else {
        passes.push('SBOM metadata.timestamp matches sourceDateEpoch');
      }
    } else if (strictBundle) {
      errors.push('SBOM metadata.timestamp missing under strict bundle mode');
    }
  }

  const allComponents = [];
  const depComponents = [];
  const collect = (list, includeInDeps = true) => {
    for (const c of Array.isArray(list) ? list : []) {
      if (!c || typeof c !== 'object' || Array.isArray(c)) {
        errors.push('SBOM contains non-object component entry');
        continue;
      }
      allComponents.push(c);
      if (includeInDeps) depComponents.push(c);
      if (c.components !== undefined) {
        if (!Array.isArray(c.components)) errors.push('SBOM nested components must be an array');
        else collect(c.components, true);
      }
    }
  };
  if (Array.isArray(sbom.components)) collect(sbom.components, true);
  if (sbom.metadata && typeof sbom.metadata === 'object' && sbom.metadata.component !== undefined) {
    if (!sbom.metadata.component || typeof sbom.metadata.component !== 'object' || Array.isArray(sbom.metadata.component)) {
      errors.push('SBOM metadata.component must be an object');
    } else {
      collect([sbom.metadata.component], false);
    }
  }

  const bomRefs = new Set();
  for (const c of allComponents) {
    if (typeof c['bom-ref'] === 'string') {
      if (bomRefs.has(c['bom-ref'])) errors.push(`SBOM duplicate bom-ref: ${c['bom-ref'].slice(0, 64)}`);
      bomRefs.add(c['bom-ref']);
    }
    if (Array.isArray(c.externalReferences)) {
      for (const ref of c.externalReferences) {
        if (!ref || typeof ref !== 'object') {
          errors.push('SBOM malformed externalReference');
          continue;
        }
        if (typeof ref.url === 'string' && /^file:/i.test(ref.url)) {
          // Local host paths must never appear in distributed SBOMs.
          if (ref.url.startsWith('file://') || isAbsolute(ref.url.slice(5)) || ref.url.includes('..') || !/^file:vendor\//.test(ref.url)) {
            errors.push('SBOM contains non-canonical local file: distribution URL');
          }
        }
      }
    }
  }

  // Optional lockfile cross-check (proves every production dependency matches committed package-lock.json).
  if (lockfileBytes !== undefined) {
    const actualLockSha = sha256Hex(lockfileBytes);
    if (typeof lockfileSha256 === 'string' && actualLockSha !== lockfileSha256) {
      errors.push('lockfile sha256 does not match manifest.lockfile.sha256');
    } else {
      let lock;
      try {
        lock = parseStrictJson(lockfileBytes, { maxBytes: LIMITS.MAX_LOCKFILE_BYTES });
      } catch (e) {
        errors.push(`lockfile JSON invalid: ${e.message}`);
        lock = null;
      }
      if (lock && typeof lock === 'object' && lock.packages && typeof lock.packages === 'object') {
        passes.push('lockfile sha256 matches manifest');
        const byNameVersion = new Map();
        for (const [pkgPath, entry] of Object.entries(lock.packages)) {
          if (!entry || typeof entry !== 'object') continue;
          const pkgName = pkgPath === ''
            ? (typeof entry.name === 'string' ? entry.name : lock.name)
            : pkgPath.includes('node_modules/')
              ? (typeof entry.name === 'string' ? entry.name : pkgPath.split('node_modules/').pop())
              : (typeof entry.name === 'string' ? entry.name : null);
          const ver = entry.version;
          if (typeof pkgName === 'string' && typeof ver === 'string') {
            const key = `${pkgName}@${ver}`;
            if (!byNameVersion.has(key)) byNameVersion.set(key, []);
            byNameVersion.get(key).push({ pkgPath, entry });
          }
        }
        const errsBeforeComponents = errors.length;
        for (const c of depComponents) {
          if (typeof c.name !== 'string' || typeof c.version !== 'string') {
            errors.push('SBOM component lacks name or version');
            continue;
          }
          const matches = byNameVersion.get(`${c.name}@${c.version}`) ?? [];
          if (matches.length === 0) {
            errors.push(`SBOM component ${c.name}@${c.version} is absent from lockfile`);
            continue;
          }
          const hasLockIntegrity = matches.some(({ entry }) => typeof entry.integrity === 'string');
          const sbomHashes = Array.isArray(c.hashes) ? c.hashes : [];
          const sha512s = sbomHashes.filter((x) => x && /^sha-?512$/i.test(String(x.alg)) && typeof x.content === 'string');
          if (hasLockIntegrity && sha512s.length === 0) {
            errors.push(`SBOM component ${c.name}@${c.version} lacks required SHA-512 hash`);
            continue;
          }
          if (sha512s.length > 0) {
            if (sha512s.some((h) => !/^[0-9a-fA-F]{128}$/.test(h.content))) {
              errors.push(`SBOM component ${c.name}@${c.version} has malformed SHA-512 hex digest`);
              continue;
            }
            const okIntegrity = sha512s.every((h) => {
              const sbomB64 = Buffer.from(h.content, 'hex').toString('base64');
              return matches.some(({ entry }) => entry.integrity === `sha512-${sbomB64}`);
            });
            if (!okIntegrity && hasLockIntegrity) {
              errors.push(`SBOM component ${c.name}@${c.version} hash does not match lockfile integrity`);
            }
          }
        }
        if (errors.length === errsBeforeComponents) {
          passes.push('SBOM components verified against lockfile');
        }
      } else if (lock !== null) {
        errors.push('lockfile missing packages object');
      }
    }
  }

  return { ok: errors.length === 0, sbom, componentCount: allComponents.length, passes, errors };
}

/**
 * Parse tar numeric field (ASCII octal or POSIX base-256). Rejects overflow and negative values.
 */
function parseTarNumber(buf, off, len) {
  const slice = buf.subarray(off, off + len);
  if ((slice[0] & 0x80) !== 0) {
    // Base-256 big-endian. Sign bit is 0x40 on byte 0.
    if ((slice[0] & 0x40) !== 0) {
      throw new Error('negative tar base-256 integer');
    }
    let val = BigInt(slice[0] & 0x3f);
    for (let i = 1; i < slice.length; i++) {
      val = (val << 8n) | BigInt(slice[i]);
    }
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('tar base-256 integer overflow');
    }
    return Number(val);
  }
  const raw = slice.toString('ascii');
  const trimmed = raw.replace(/\x00.*$/, '').trim();
  if (trimmed === '') return 0;
  if (!/^[0-7]+$/.test(trimmed)) {
    throw new Error('invalid octal number in tar header');
  }
  const num = Number.parseInt(trimmed, 8);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error('tar octal integer overflow');
  }
  return num;
}

function readCString(buf, off, len) {
  const slice = buf.subarray(off, off + len);
  const nul = slice.indexOf(0);
  const used = nul === -1 ? slice : slice.subarray(0, nul);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(used);
  } catch {
    throw new Error('tar header string is not valid UTF-8');
  }
}

function parsePaxRecords(data) {
  let str;
  try {
    str = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    throw new Error('PAX extended header is not valid UTF-8');
  }
  const out = new Map();
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  let pos = 0;
  while (pos < bytes.length) {
    const sp = bytes.indexOf(0x20, pos);
    if (sp === -1) throw new Error('malformed PAX record (missing space)');
    const lenStr = bytes.subarray(pos, sp).toString('ascii');
    if (!/^[1-9][0-9]{0,8}$/.test(lenStr)) throw new Error('malformed PAX record length');
    const recLen = Number(lenStr);
    if (recLen < 5 || pos + recLen > bytes.length) throw new Error('PAX record length out of bounds');
    if (bytes[pos + recLen - 1] !== 0x0a) throw new Error('PAX record missing trailing newline');
    const recText = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(sp + 1, pos + recLen - 1));
    const eq = recText.indexOf('=');
    if (eq <= 0) throw new Error('PAX record missing key=value');
    const k = recText.slice(0, eq);
    const v = recText.slice(eq + 1);
    if (k.startsWith('GNU.sparse.')) throw new Error('sparse tar entries are forbidden');
    if (out.has(k)) throw new Error(`duplicate PAX key: ${k}`);
    out.set(k, v);
    pos += recLen;
  }
  void str;
  return out;
}

/**
 * Deterministic HTML comment & script tokenizer (mirrors scripts/pages/verify-pages-site.mjs).
 */
export function scanHtmlDocument(html) {
  const problems = [];
  const scripts = [];
  let live = '';
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) { live += html.slice(i); break; }
    live += html.slice(i, lt);
    if (html.startsWith('<!--', lt)) {
      const j = lt + 4;
      let end = -1;
      if (html[j] === '>') end = j + 1;
      else if (html.startsWith('->', j)) end = j + 2;
      else {
        const a = html.indexOf('-->', j);
        const b = html.indexOf('--!>', j);
        if (a !== -1 && (b === -1 || a < b)) end = a + 3;
        else if (b !== -1) end = b + 4;
      }
      if (end === -1) { problems.push('unterminated HTML comment'); live += html.slice(lt); break; }
      i = end;
      continue;
    }
    if (/^<script[\s/>]/i.test(html.slice(lt, lt + 8))) {
      let k = lt + 7;
      let quote = '';
      let prev = '';
      for (; k < html.length; k++) {
        const ch = html[k];
        if (quote !== '') { if (ch === quote) { quote = ''; prev = ''; } continue; }
        if ((ch === '"' || ch === "'") && prev === '=') { quote = ch; continue; }
        if (ch === '>') break;
        if (!/\s/.test(ch)) prev = ch;
      }
      if (k >= html.length) { problems.push('unterminated <script> tag'); live += html.slice(lt); break; }
      const attrs = html.slice(lt + 7, k);
      const bodyStart = k + 1;
      const endRe = /<\/script(?=[\s/>])/gi;
      endRe.lastIndex = bodyStart;
      const em = endRe.exec(html);
      if (em === null) {
        problems.push('unterminated <script> element');
        scripts.push({ attrs, body: html.slice(bodyStart) });
        live += html.slice(lt);
        break;
      }
      const gt = html.indexOf('>', em.index);
      const stop = gt === -1 ? html.length : gt + 1;
      scripts.push({ attrs, body: html.slice(bodyStart, em.index) });
      live += html.slice(lt, stop);
      i = stop;
      continue;
    }
    live += '<';
    i = lt + 1;
  }
  return { live, scripts, problems };
}

function resolveBundleRef(fromHtmlRel, ref) {
  const cleanRef = ref.split('#')[0].split('?')[0];
  if (cleanRef === '' || cleanRef === '.') return null;
  const fromDir = fromHtmlRel.includes('/') ? fromHtmlRel.slice(0, fromHtmlRel.lastIndexOf('/')) : '';
  const combined = fromDir === '' ? cleanRef : `${fromDir}/${cleanRef}`;
  const out = [];
  for (const seg of combined.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null; // Escaped top-level dir!
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return out.join('/');
}

function checkTextContentSafety(rel, text) {
  const problems = [];
  const lower = text.toLowerCase();
  for (const key of ANVIL_DEV_KEYS) {
    if (lower.includes(key)) problems.push(`${rel}: contains public anvil development private key`);
  }
  for (const p of SECRET_PATTERNS) {
    if (p.re.test(text)) problems.push(`${rel}: secret-shaped string (${p.name})`);
  }
  return problems;
}

function parseHtmlAttrs(raw) {
  const attrs = [];
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && /[\s/]/.test(raw[i])) i++;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && !/[\s=/>]/.test(raw[i])) i++;
    const name = raw.slice(nameStart, i).toLowerCase();
    if (!name) { i++; continue; }
    while (i < n && /\s/.test(raw[i])) i++;
    let value = '';
    if (i < n && raw[i] === '=') {
      i++;
      while (i < n && /\s/.test(raw[i])) i++;
      if (i < n && (raw[i] === '"' || raw[i] === "'")) {
        const q = raw[i++];
        const vStart = i;
        while (i < n && raw[i] !== q) i++;
        value = raw.slice(vStart, i);
        if (i < n && raw[i] === q) i++;
      } else {
        const vStart = i;
        while (i < n && !/[\s>]/.test(raw[i])) i++;
        value = raw.slice(vStart, i);
      }
    }
    attrs.push({ name, value });
  }
  return attrs;
}

function extractHtmlTags(live) {
  const tags = [];
  let i = 0;
  const n = live.length;
  while (i < n) {
    const lt = live.indexOf('<', i);
    if (lt === -1) break;
    const after = live.slice(lt + 1);
    const tm = /^([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>]|$)/.exec(after);
    if (!tm) {
      i = lt + 1;
      continue;
    }
    const tag = tm[1].toLowerCase();
    let k = lt + 1 + tm[1].length;
    let quote = '';
    let prev = '';
    for (; k < n; k++) {
      const ch = live[k];
      if (quote !== '') {
        if (ch === quote) { quote = ''; prev = ''; }
        continue;
      }
      if ((ch === '"' || ch === "'") && prev === '=') {
        quote = ch;
        continue;
      }
      if (ch === '>') break;
      if (!/\s/.test(ch)) prev = ch;
    }
    const rawAttrs = live.slice(lt + 1 + tm[1].length, k);
    tags.push({ tag, attrs: parseHtmlAttrs(rawAttrs) });
    i = k < n ? k + 1 : n;
  }
  return tags;
}

function getAttr(attrs, name) {
  const target = name.toLowerCase();
  const found = attrs.find((a) => a.name === target);
  return found ? found.value : null;
}

function decodeHtmlRefs(raw) {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    })
    .replace(/&#([0-9]+);?/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&amp;/gi, '&');
}

function parseCspDirectives(policy) {
  const dirs = new Map();
  for (const part of policy.split(';')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const [rawName, ...values] = trimmed.split(/\s+/);
    const name = (rawName ?? '').toLowerCase();
    if (name !== '' && !dirs.has(name)) dirs.set(name, values.join(' '));
  }
  return dirs;
}

function checkBundleRef(rel, tag, attrName, rawRef, archiveFiles, problems) {
  const ref = decodeHtmlRefs(rawRef).replace(/[\t\r\n]/g, '').trim();
  if (ref === '' || ref.startsWith('#')) return;
  if (ref.includes('\\')) {
    problems.push(`${rel}: non-relative ${attrName} reference`);
    return;
  }
  if (/^(?:https?:)?\/\//i.test(ref) || ref.startsWith('/')) {
    if (!(tag === 'a' && attrName === 'href' && /^https:\/\//i.test(ref))) {
      problems.push(`${rel}: non-relative ${attrName} reference`);
    }
    return;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref)) {
    if (!(tag === 'a' && attrName === 'href' && /^mailto:/i.test(ref))) {
      problems.push(`${rel}: disallowed scheme in ${attrName} reference`);
    }
    return;
  }
  if (tag === 'script' || tag === 'link' || (tag === 'img' && attrName === 'src')) {
    const target = resolveBundleRef(rel, ref);
    if (target === null || !target.startsWith('ghostpay-web/') || !archiveFiles.has(target)) {
      problems.push(`${rel}: referenced local asset missing from archive (${ref.slice(0, 64)})`);
    }
  }
}

function checkHtmlContent(rel, html, { strictBundle, archiveFiles }) {
  const problems = [];
  const scan = scanHtmlDocument(html);
  const live = scan.live;
  for (const p of scan.problems) problems.push(`${rel}: ${p}`);
  const tags = extractHtmlTags(live);

  const cspPolicies = [];
  for (const t of tags) {
    if (t.tag !== 'meta') continue;
    const equiv = (getAttr(t.attrs, 'http-equiv') ?? '').trim().toLowerCase();
    if (equiv === 'content-security-policy') {
      const content = getAttr(t.attrs, 'content');
      if (content !== null) cspPolicies.push(decodeHtmlRefs(content));
    } else if (equiv === 'refresh') {
      const content = decodeHtmlRefs(getAttr(t.attrs, 'content') ?? '');
      const urlMatch = /;\s*url\s*=\s*(?:"([^"]*)"|'([^']*)'|(.*))/i.exec(content);
      if (urlMatch !== null) checkBundleRef(rel, t.tag, 'refresh', urlMatch[1] ?? urlMatch[2] ?? urlMatch[3] ?? '', archiveFiles, problems);
      else problems.push(`${rel}: meta http-equiv=refresh is not allowed`);
    }
  }
  if (cspPolicies.length === 0) {
    if (strictBundle) problems.push(`${rel}: missing meta Content-Security-Policy`);
  } else {
    for (const policy of cspPolicies) {
      const dirs = parseCspDirectives(policy);
      for (const [name, expected] of [['default-src', "'self'"], ['object-src', "'none'"], ['base-uri', "'none'"]]) {
        if (dirs.get(name) !== expected) problems.push(`${rel}: CSP lacks exact ${name} ${expected}`);
      }
      const scriptSrc = dirs.get('script-src');
      if (scriptSrc !== "'self'" && scriptSrc !== "'none'") {
        problems.push(`${rel}: CSP script-src must be 'self' or 'none'`);
      }
      const scriptSrcElem = dirs.get('script-src-elem');
      if (scriptSrcElem !== undefined && scriptSrcElem !== "'self'" && scriptSrcElem !== "'none'") {
        problems.push(`${rel}: CSP script-src-elem must be 'self' or 'none'`);
      }
    }
  }

  for (const sc of scan.scripts) {
    const sAttrs = parseHtmlAttrs(sc.attrs);
    const srcVal = getAttr(sAttrs, 'src');
    if (srcVal === null) problems.push(`${rel}: inline <script> without src`);
    else if (sc.body.trim() !== '') problems.push(`${rel}: <script src> with an inline body`);
  }

  let sawOnHandler = false;
  let sawBase = false;
  const URL_ATTRS = new Set(['src', 'href', 'xlink:href', 'poster', 'formaction', 'action', 'data']);
  for (const t of tags) {
    if (t.tag === 'base' && !sawBase) {
      sawBase = true;
      problems.push(`${rel}: <base> element disallowed`);
    }
    for (const a of t.attrs) {
      if (/^on[a-z]+$/i.test(a.name)) {
        if (!sawOnHandler) {
          sawOnHandler = true;
          problems.push(`${rel}: inline event handler attribute`);
        }
      }
      if (t.tag === 'iframe' && a.name === 'srcdoc') {
        problems.push(`${rel}: iframe srcdoc attribute is not allowed`);
      }
      if (URL_ATTRS.has(a.name)) {
        checkBundleRef(rel, t.tag, a.name, a.value, archiveFiles, problems);
      } else if (a.name === 'srcset') {
        for (const candidate of a.value.split(',')) {
          const url = candidate.trim().split(/\s+/)[0] ?? '';
          if (url !== '') checkBundleRef(rel, t.tag, 'srcset', url, archiveFiles, problems);
        }
      }
    }
    if (t.tag === 'a' && (getAttr(t.attrs, 'target') ?? '').toLowerCase() === '_blank') {
      const relTokens = (getAttr(t.attrs, 'rel') ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      if (!relTokens.includes('noopener')) {
        problems.push(`${rel}: target=_blank link without rel=noopener`);
      }
    }
  }

  return problems;
}

/**
 * Inspect a .tar.gz buffer completely in memory without writing/extracting to disk.
 * Enforces gzip bomb limits, tar structural integrity, path safety, duplicate/case-collision rejection,
 * symlink/hardlink/device rejection, setuid rejection, source map rejection, and static bundle checks.
 */
export function inspectTarGzBuffer(gzBytes, {
  expectedCommit,
  strictBundle = false,
  limits = LIMITS,
} = {}) {
  const maxUncompressed = limits.MAX_UNCOMPRESSED_BYTES ?? LIMITS.MAX_UNCOMPRESSED_BYTES;
  const maxFileBytes = limits.MAX_FILE_BYTES ?? LIMITS.MAX_FILE_BYTES;
  const maxMembers = limits.MAX_MEMBERS ?? LIMITS.MAX_MEMBERS;
  const maxRatio = limits.MAX_COMPRESSION_RATIO ?? LIMITS.MAX_COMPRESSION_RATIO;
  const ratioMin = limits.RATIO_CHECK_MIN_BYTES ?? LIMITS.RATIO_CHECK_MIN_BYTES;

  if (!Buffer.isBuffer(gzBytes) && !(gzBytes instanceof Uint8Array)) {
    return { ok: false, members: 0, files: new Map(), passes: [], errors: ['tarball is not a readable .tar.gz'] };
  }
  if (gzBytes.byteLength === 0) {
    return { ok: false, members: 0, files: new Map(), passes: [], errors: ['tarball is empty (0 bytes)'] };
  }
  // Check gzip magic bytes 1f 8b 08
  if (gzBytes.byteLength < 10 || gzBytes[0] !== 0x1f || gzBytes[1] !== 0x8b) {
    return { ok: false, members: 0, files: new Map(), passes: [], errors: ['tarball is not a readable .tar.gz'] };
  }

  let tarBuf;
  try {
    tarBuf = gunzipSync(gzBytes, { maxOutputLength: maxUncompressed });
  } catch (e) {
    if (e && e.code === 'ERR_BUFFER_TOO_LARGE') {
      return { ok: false, members: 0, files: new Map(), passes: [], errors: [`tarball exceeds ${maxUncompressed} byte uncompressed limit (decompression bomb)`] };
    }
    return { ok: false, members: 0, files: new Map(), passes: [], errors: ['tarball is not a readable .tar.gz'] };
  }

  if (tarBuf.length > ratioMin && (tarBuf.length / Math.max(gzBytes.byteLength, 1)) > maxRatio) {
    return {
      ok: false,
      members: 0,
      files: new Map(),
      passes: [],
      errors: [`tarball compression ratio exceeds ${maxRatio}:1 safety limit (decompression bomb)`],
    };
  }

  if (tarBuf.length === 0 || tarBuf.length % 512 !== 0) {
    return { ok: false, members: 0, files: new Map(), passes: [], errors: ['tar stream length is zero or not 512-byte aligned'] };
  }

  const errors = [];
  const passes = [];
  const seenExact = new Set();
  const seenLower = new Set();
  const topRoots = new Set();
  const entryTypes = new Set();
  const files = new Map(); // normalizedPath -> Buffer
  let memberCount = 0;
  let totalFileBytes = 0;
  let sawEofBlocks = false;
  let globalPax = new Map();
  let pendingPax = null;
  let pendingLongName = null;
  let offset = 0;

  try {
    while (offset < tarBuf.length) {
      const hdr = tarBuf.subarray(offset, offset + 512);
      let allZero = true;
      for (let i = 0; i < 512; i++) {
        if (hdr[i] !== 0) { allZero = false; break; }
      }
      if (allZero) {
        if (pendingPax !== null || pendingLongName !== null) {
          throw new Error('dangling PAX/GNU long-name metadata before EOF');
        }
        if (offset + 1024 > tarBuf.length) {
          throw new Error('truncated tar EOF (missing second zero block)');
        }
        const nextZero = tarBuf.subarray(offset + 512, offset + 1024);
        for (let i = 0; i < 512; i++) {
          if (nextZero[i] !== 0) throw new Error('non-zero data in second tar EOF block');
        }
        // Any remaining padding after EOF must also be zero bytes.
        for (let tail = offset + 1024; tail < tarBuf.length; tail++) {
          if (tarBuf[tail] !== 0) throw new Error('trailing garbage after tar EOF blocks');
        }
        sawEofBlocks = true;
        break;
      }

      const storedSum = parseTarNumber(hdr, 148, 8);
      let unsignedSum = 0;
      for (let i = 0; i < 512; i++) {
        unsignedSum += (i >= 148 && i < 156) ? 0x20 : hdr[i];
      }
      if (storedSum !== unsignedSum) {
        throw new Error('tar header checksum mismatch');
      }

      const typeFlag = String.fromCharCode(hdr[156]);
      const mode = parseTarNumber(hdr, 100, 8);
      let size = parseTarNumber(hdr, 124, 12);
      const rawName = readCString(hdr, 0, 100);
      const rawPrefix = readCString(hdr, 345, 155);
      const linkName = readCString(hdr, 157, 100);

      if (typeFlag === 'g' || typeFlag === 'x' || typeFlag === 'L') {
        const limitMeta = typeFlag === 'L' ? limits.MAX_LONGNAME_BYTES : limits.MAX_PAX_BYTES;
        if (size === 0 || size > limitMeta) throw new Error('invalid or oversized tar extended metadata size');
        const padded = Math.ceil(size / 512) * 512;
        if (offset + 512 + padded > tarBuf.length) throw new Error('truncated tar extended metadata block');
        const payload = tarBuf.subarray(offset + 512, offset + 512 + size);
        offset += 512 + padded;
        if (typeFlag === 'g') {
          const rec = parsePaxRecords(payload);
          if (rec.has('linkpath')) throw new Error('global PAX header specifies forbidden linkpath');
          globalPax = new Map([...globalPax, ...rec]);
        } else if (typeFlag === 'x') {
          if (pendingPax !== null) throw new Error('consecutive PAX extended headers');
          pendingPax = parsePaxRecords(payload);
          if (pendingPax.has('linkpath')) throw new Error('PAX header specifies forbidden linkpath');
        } else {
          if (pendingLongName !== null) throw new Error('consecutive GNU LongName headers');
          let longName = new TextDecoder('utf-8', { fatal: true }).decode(payload);
          if (longName.endsWith('\0')) longName = longName.slice(0, -1);
          if (longName.includes('\0')) throw new Error('NUL byte inside GNU LongName');
          pendingLongName = longName;
        }
        continue;
      }

      memberCount++;
      if (memberCount > maxMembers) {
        throw new Error(`archive exceeds ${maxMembers} member limit`);
      }

      const pax = new Map([...globalPax, ...(pendingPax ?? [])]);
      pendingPax = null;
      const longNameOverride = pendingLongName;
      pendingLongName = null;

      if (pax.has('size')) {
        const sStr = pax.get('size');
        if (!/^(?:0|[1-9][0-9]{0,15})$/.test(sStr)) throw new Error('invalid PAX size value');
        const paxSize = Number(sStr);
        if (!Number.isSafeInteger(paxSize)) throw new Error('PAX size overflow');
        size = paxSize;
      }
      if (size > maxFileBytes) {
        throw new Error(`archive entry exceeds ${maxFileBytes} byte file limit`);
      }

      const paddedData = Math.ceil(size / 512) * 512;
      if (offset + 512 + paddedData > tarBuf.length) {
        throw new Error('truncated tar entry payload');
      }
      const data = size > 0 ? Buffer.from(tarBuf.subarray(offset + 512, offset + 512 + size)) : Buffer.alloc(0);
      offset += 512 + paddedData;

      if (typeFlag !== '0' && typeFlag !== '\0' && typeFlag !== '5') {
        entryTypes.add(typeFlag === '2' ? 'l' : (typeFlag === '1' ? 'h' : typeFlag));
        errors.push(`archive contains links or special files (typeflag ${JSON.stringify(typeFlag)})`);
        continue;
      }

      if (linkName !== '') {
        errors.push('archive contains links or special files (linkname metadata refused)');
        entryTypes.add('l');
        continue;
      }

      const isDir = typeFlag === '5';
      entryTypes.add(isDir ? 'd' : '-');
      if (isDir && size !== 0) {
        errors.push('directory tar entry has non-zero size');
        continue;
      }
      if ((mode & 0o7000) !== 0) {
        errors.push('archive entry has setuid, setgid, or sticky permission bits');
      }

      const basePath = pax.has('path')
        ? pax.get('path')
        : (longNameOverride !== null ? longNameOverride : (rawPrefix ? `${rawPrefix}/${rawName}` : rawName));

      const pCheck = validateArchivePath(basePath, { isDir, maxPathBytes: limits.MAX_PATH_BYTES, maxSegmentBytes: limits.MAX_SEGMENT_BYTES });
      if (!pCheck.ok) {
        if (/absolute|parent|drive/.test(pCheck.reason)) {
          errors.push(`archive has absolute or parent paths (${pCheck.reason})`);
        } else {
          errors.push(`archive contains unsafe path (${pCheck.reason})`);
        }
        continue;
      }

      topRoots.add(pCheck.parts[0]);
      if (seenExact.has(pCheck.normalized)) {
        errors.push(`archive contains duplicate entry: ${pCheck.normalized}`);
        continue;
      }
      if (seenLower.has(pCheck.canonicalLower)) {
        errors.push(`archive contains case-insensitive path collision: ${pCheck.normalized}`);
        continue;
      }
      seenExact.add(pCheck.normalized);
      seenLower.add(pCheck.canonicalLower);

      if (!isDir) {
        totalFileBytes += size;
        if (totalFileBytes > maxUncompressed) {
          throw new Error(`archive extracted total exceeds ${maxUncompressed} byte limit`);
        }
        if (pCheck.normalized.toLowerCase().endsWith('.map')) {
          errors.push(`source maps present (${pCheck.normalized})`);
        }
        const leaf = pCheck.parts[pCheck.parts.length - 1].toLowerCase();
        if (FORBIDDEN_BUNDLE_NAMES.has(leaf)) {
          errors.push(`forbidden metadata file inside archive: ${pCheck.normalized}`);
        }
        files.set(pCheck.normalized, data);
      }
    }
    if (!sawEofBlocks && memberCount > 0) {
      throw new Error('truncated tar archive (missing EOF blocks)');
    }
  } catch (e) {
    errors.push(`tarball archive structure invalid: ${e.message}`);
    return { ok: false, members: memberCount, files, passes, errors };
  }

  if (memberCount === 0) {
    errors.push('tarball is empty');
    return { ok: false, members: 0, files, passes, errors };
  }

  if (errors.every((x) => !x.includes('links or special files'))) {
    passes.push('only regular files and directories');
  }
  if (errors.every((x) => !x.includes('absolute or parent paths'))) {
    passes.push('no absolute/parent paths');
  }
  if (topRoots.size === 1 && topRoots.has('ghostpay-web')) {
    passes.push('single top-level directory ghostpay-web/');
  } else {
    errors.push('archive top-level entries are not exactly ghostpay-web/');
  }
  if (errors.every((x) => !x.includes('source maps present'))) {
    passes.push('no source maps');
  }
  if (files.has('ghostpay-web/index.html')) {
    passes.push('index.html present');
  } else {
    errors.push('ghostpay-web/index.html missing');
  }

  // Static bundle inspection over extracted in-memory files.
  let hasJsAsset = false;
  for (const [rel, buf] of files) {
    const lower = rel.toLowerCase();
    if (lower.endsWith('.js') || lower.endsWith('.mjs')) {
      hasJsAsset = true;
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      } catch {
        errors.push(`${rel}: JavaScript asset is not valid UTF-8`);
        continue;
      }
      if (/\/\/#\s*sourceMappingURL=/.test(text) || /\/\*#\s*sourceMappingURL=/.test(text)) {
        errors.push(`${rel}: sourceMappingURL comment present`);
      }
      errors.push(...checkTextContentSafety(rel, text));
    } else if (lower.endsWith('.css')) {
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      } catch {
        errors.push(`${rel}: CSS asset is not valid UTF-8`);
        continue;
      }
      if (/\/\*#\s*sourceMappingURL=/.test(text)) errors.push(`${rel}: sourceMappingURL comment present`);
      errors.push(...checkTextContentSafety(rel, text));
    } else if (lower.endsWith('.html') || lower.endsWith('.htm')) {
      let html;
      try {
        html = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      } catch {
        errors.push(`${rel}: HTML file is not valid UTF-8`);
        continue;
      }
      errors.push(...checkTextContentSafety(rel, html));
      errors.push(...checkHtmlContent(rel, html, { strictBundle, archiveFiles: files }));
    } else if (lower.endsWith('.json') || lower.endsWith('.svg') || lower.endsWith('.txt')) {
      let text;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
      } catch {
        errors.push(`${rel}: text asset is not valid UTF-8`);
        continue;
      }
      errors.push(...checkTextContentSafety(rel, text));
    }
  }

  if (files.has('ghostpay-web/build-info.json')) {
    try {
      const bi = parseStrictJson(files.get('ghostpay-web/build-info.json'), { maxBytes: 1024 * 1024 });
      if (!bi || typeof bi !== 'object' || Array.isArray(bi)) {
        errors.push('ghostpay-web/build-info.json is not a JSON object');
      } else {
        if (bi.app !== 'ghostpay-web') errors.push('ghostpay-web/build-info.json has unexpected app field');
        if (typeof expectedCommit === 'string' && HEX40_RE.test(expectedCommit)) {
          if (bi.commit !== expectedCommit) {
            errors.push(`ghostpay-web/build-info.json commit '${String(bi.commit)}' != expected ${expectedCommit}`);
          } else {
            passes.push('build-info.json commit matches expected commit');
          }
        }
      }
    } catch (e) {
      errors.push(`ghostpay-web/build-info.json invalid JSON: ${e.message}`);
    }
  } else if (strictBundle) {
    errors.push('ghostpay-web/build-info.json missing under strict bundle mode');
  }

  if (strictBundle && !hasJsAsset) {
    errors.push('strict bundle mode requires at least one JavaScript asset in ghostpay-web/');
  }

  return { ok: errors.length === 0, members: memberCount, files, passes, errors };
}

/**
 * Enforce that an external trust root or revocation file NEVER lives inside an untrusted artifact directory.
 */
export function assertTrustRootOutsideArtifactDirs(trustPath, artifactDirs, label = 'trust root') {
  const realTrust = realpathSync(trustPath);
  for (const dir of artifactDirs) {
    const realDir = realpathSync(dir);
    const rel = relative(realDir, realTrust);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) {
      throw new Error(`${label} must reside outside the artifact directory (refusing bundled key self-attestation)`);
    }
  }
  return realTrust;
}

/**
 * Strictly parse an SSH allowed_signers trust root file.
 */
export function parseAllowedSigners(bytes, { requireNamespace = 'git' } = {}) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('allowed_signers is not valid UTF-8');
  }
  const entries = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (BIDI_OR_CTL_RE.test(line)) throw new Error('allowed_signers contains control or bidi characters');
    const tokens = line.split(/\s+/);
    if (tokens.length < 3) throw new Error('malformed line in allowed_signers');
    const principal = tokens[0];
    if (principal.includes('*') || principal.includes('?')) {
      throw new Error('allowed_signers wildcard principals are forbidden');
    }
    let idx = 1;
    let namespaces = null;
    if (!ALLOWED_SSH_KEY_TYPES.has(tokens[idx])) {
      const opts = tokens[idx++];
      const m = /(?:^|,)namespaces="([^"]+)"(?:,|$)/.exec(opts);
      if (m) namespaces = m[1].split(',');
    }
    if (requireNamespace) {
      if (!namespaces || !namespaces.includes(requireNamespace)) {
        throw new Error(`allowed_signers entry for ${principal} lacks required namespaces="${requireNamespace}" restriction`);
      }
    }
    const keyType = tokens[idx++];
    const keyBlob = tokens[idx++];
    if (!ALLOWED_SSH_KEY_TYPES.has(keyType)) {
      throw new Error(`unsupported SSH key type in allowed_signers: ${keyType}`);
    }
    if (!keyBlob || !/^[A-Za-z0-9+/=]{32,}$/.test(keyBlob)) {
      throw new Error('invalid SSH public key payload in allowed_signers');
    }
    entries.push({ principal, namespaces, keyType, keyBlob });
  }
  if (entries.length === 0) {
    throw new Error('no release-signing keys are pinned in allowed_signers');
  }
  return entries;
}

const activeTempDirs = new Map(); // tmpDir -> gpgHome|null

export function cleanupActiveTempDirs() {
  for (const [dir, gpgHome] of activeTempDirs) {
    if (gpgHome) {
      try { execFileSync('gpgconf', ['--homedir', gpgHome, '--kill', 'gpg-agent'], { stdio: 'ignore' }); } catch { /* ignore */ }
    }
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    activeTempDirs.delete(dir);
  }
}

function makeScopedTempDir(prefix, withGpgSubdir = false) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  const gpgHome = withGpgSubdir ? join(dir, 'gnupg') : null;
  activeTempDirs.set(dir, gpgHome);
  if (gpgHome) mkdirSync(gpgHome, { mode: 0o700 });
  return { dir, gpgHome };
}

function removeScopedTempDir(dir) {
  const gpgHome = activeTempDirs.get(dir);
  if (gpgHome) {
    try { execFileSync('gpgconf', ['--homedir', gpgHome, '--kill', 'gpg-agent'], { stdio: 'ignore' }); } catch { /* ignore */ }
  }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  activeTempDirs.delete(dir);
}

// GnuPG 2.4 can finish merging a public certificate, then fail while
// checking whether its secret key is available. Replay the *same snapshot*
// through the ordinary importer so revocation and expiry updates still merge.
// Verification requires a successful import even on this recovery path.
function importPinnedPgpKeys(pubFile, env) {
  const args = ['--batch', '--quiet', '--no-autostart', '--import', pubFile];
  const options = { env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'] };
  try {
    execFileSync('gpg', args, options);
  } catch (error) {
    const diagnostics = (error.stderr ?? '').trim().split(/\r?\n/);
    const denied = /^gpg: can't connect to the gpg-agent: (?:Operation not permitted|Permission denied)$/;
    if (error.status !== 2 || !diagnostics.some(line => denied.test(line)) ||
        !diagnostics.every(line => denied.test(line) || line === 'gpg: no gpg-agent running in this session')) {
      throw error;
    }
    execFileSync('gpg', args, options);
  }
}

/**
 * Verify a detached SSH or PGP signature over payloadBytes against an external trust root.
 */
export function verifyDetachedSignature({
  payloadBytes,
  signaturePath,
  allowedSignersPath,
  pgpKeysPath,
  revocationFilePath,
  namespace = 'ghostpay-release',
  artifactDirs = [],
  requireNamespaceInSigners = namespace,
} = {}) {
  let sigSnap;
  try {
    sigSnap = readRegularFileSnapshot(signaturePath, { maxBytes: LIMITS.MAX_SIG_BYTES });
  } catch (e) {
    return { ok: false, format: null, principal: null, fingerprint: null, error: `signature unreadable: ${e.message}` };
  }

  let sigText;
  try {
    sigText = new TextDecoder('utf-8', { fatal: true }).decode(sigSnap.bytes);
  } catch {
    return { ok: false, format: null, principal: null, fingerprint: null, error: 'signature file is not valid UTF-8' };
  }

  const isSsh = sigText.includes('-----BEGIN SSH SIGNATURE-----');
  const isPgp = sigText.includes('-----BEGIN PGP SIGNATURE-----');
  if (isSsh === isPgp) {
    return { ok: false, format: null, principal: null, fingerprint: null, error: 'signature must contain either an SSH or PGP signature block' };
  }

  if (isSsh) {
    if (!allowedSignersPath) {
      return { ok: false, format: 'ssh', principal: null, fingerprint: null, error: '--allowed-signers is required for SSH signature verification' };
    }
    let signersSnap;
    try {
      signersSnap = readRegularFileSnapshot(allowedSignersPath, { maxBytes: LIMITS.MAX_TRUST_BYTES });
      assertTrustRootOutsideArtifactDirs(allowedSignersPath, artifactDirs, '--allowed-signers');
      parseAllowedSigners(signersSnap.bytes, { requireNamespace: requireNamespaceInSigners });
    } catch (e) {
      return { ok: false, format: 'ssh', principal: null, fingerprint: null, error: e.message };
    }

    let revSnap = null;
    if (revocationFilePath) {
      try {
        revSnap = readRegularFileSnapshot(revocationFilePath, { maxBytes: LIMITS.MAX_TRUST_BYTES });
        assertTrustRootOutsideArtifactDirs(revocationFilePath, artifactDirs, '--revocation-file');
      } catch (e) {
        return { ok: false, format: 'ssh', principal: null, fingerprint: null, error: e.message };
      }
    }

    const { dir: tmpDir } = makeScopedTempDir('gp-sshsig-', false);
    const runSshKeygenWithPayload = (localPayloadPath, args) => {
      const fd = openSync(localPayloadPath, 'r');
      try {
        return execFileSync('ssh-keygen', args, {
          encoding: 'utf8',
          stdio: [fd, 'pipe', 'pipe'],
        });
      } finally {
        closeSync(fd);
      }
    };
    try {
      const localSigners = join(tmpDir, 'allowed_signers');
      const localSig = join(tmpDir, 'payload.sig');
      const localPayload = join(tmpDir, 'payload.bin');
      writeFileSync(localSigners, signersSnap.bytes, { mode: 0o600 });
      writeFileSync(localSig, sigSnap.bytes, { mode: 0o600 });
      writeFileSync(localPayload, payloadBytes, { mode: 0o600 });
      let localRev = null;
      if (revSnap) {
        localRev = join(tmpDir, 'revocation_list');
        writeFileSync(localRev, revSnap.bytes, { mode: 0o600 });
      }

      let principalsOut;
      try {
        principalsOut = runSshKeygenWithPayload(localPayload, ['-Y', 'find-principals', '-f', localSigners, '-s', localSig]);
      } catch (e) {
        return {
          ok: false,
          format: 'ssh',
          principal: null,
          fingerprint: null,
          error: `SSH signature did not match any pinned principal (${(e.stderr || e.message).toString().trim().split('\n')[0]})`,
        };
      }

      const principals = principalsOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (principals.length === 0) {
        return { ok: false, format: 'ssh', principal: null, fingerprint: null, error: 'no pinned principal matched SSH signature' };
      }

      for (const principal of principals) {
        const baseVerifyArgs = ['-Y', 'verify', '-f', localSigners, '-I', principal, '-n', namespace, '-s', localSig];
        const verifyArgs = localRev ? [...baseVerifyArgs, '-r', localRev] : baseVerifyArgs;
        try {
          const verifyOut = runSshKeygenWithPayload(localPayload, verifyArgs);
          const fprMatch = /\bkey\s+(SHA256:[A-Za-z0-9+/=]+)/.exec(verifyOut) ?? /(SHA256:[A-Za-z0-9+/=]+)/.exec(verifyOut);
          return { ok: true, format: 'ssh', principal, fingerprint: fprMatch ? fprMatch[1] : null, error: null };
        } catch (e) {
          const errText = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
          if (/revoked/i.test(errText)) {
            return { ok: false, format: 'ssh', principal, fingerprint: null, revoked: true, error: `SSH signing key is revoked for ${principal}` };
          }
          if (localRev) {
            try {
              const probeOut = runSshKeygenWithPayload(localPayload, baseVerifyArgs);
              const fprMatch = /\bkey\s+(SHA256:[A-Za-z0-9+/=]+)/.exec(probeOut) ?? /(SHA256:[A-Za-z0-9+/=]+)/.exec(probeOut);
              return {
                ok: false,
                format: 'ssh',
                principal,
                fingerprint: fprMatch ? fprMatch[1] : null,
                revoked: true,
                error: `SSH signing key is revoked for ${principal}`,
              };
            } catch {
              // Signature itself failed independently of the revocation file.
            }
          }
        }
      }
      return { ok: false, format: 'ssh', principal: null, fingerprint: null, error: `SSH signature failed verification for namespace "${namespace}"` };
    } finally {
      removeScopedTempDir(tmpDir);
    }
  }

  // PGP detached signature verification in isolated offline GNUPGHOME.
  if (!pgpKeysPath) {
    return { ok: false, format: 'pgp', principal: null, fingerprint: null, error: '--pgp-keys is required for PGP signature verification' };
  }
  let pgpSnap;
  try {
    pgpSnap = readRegularFileSnapshot(pgpKeysPath, { maxBytes: LIMITS.MAX_TRUST_BYTES });
    assertTrustRootOutsideArtifactDirs(pgpKeysPath, artifactDirs, '--pgp-keys');
  } catch (e) {
    return { ok: false, format: 'pgp', principal: null, fingerprint: null, error: e.message };
  }

  const { dir: tmpDir, gpgHome } = makeScopedTempDir('gp-pgpsig-', true);
  try {
    writeFileSync(join(gpgHome, 'gpg.conf'), 'no-auto-key-locate\nauto-key-locate clear,local\nkeyserver-options no-auto-key-retrieve\n', { mode: 0o600 });
    const gEnv = { ...process.env, GNUPGHOME: gpgHome };
    const pubFile = join(tmpDir, 'pub.asc');
    const sigFile = join(tmpDir, 'payload.asc');
    const dataFile = join(tmpDir, 'payload.bin');
    writeFileSync(pubFile, pgpSnap.bytes, { mode: 0o600 });
    writeFileSync(sigFile, sigSnap.bytes, { mode: 0o600 });
    writeFileSync(dataFile, payloadBytes, { mode: 0o600 });

    importPinnedPgpKeys(pubFile, gEnv);
    const colons = execFileSync('gpg', ['--batch', '--no-autostart', '--with-colons', '--fingerprint'], { env: gEnv, encoding: 'utf8' });
    const pinned = [];
    let expectFpr = false;
    for (const line of colons.split(/\r?\n/)) {
      const parts = line.split(':');
      if (parts[0] === 'pub') { expectFpr = true; continue; }
      if (parts[0] === 'fpr' && expectFpr && parts[9]) { pinned.push(parts[9]); expectFpr = false; }
    }
    if (pinned.length === 0) {
      return { ok: false, format: 'pgp', principal: null, fingerprint: null, error: 'no public keys found in --pgp-keys' };
    }
    execFileSync('gpg', ['--batch', '--quiet', '--no-autostart', '--import-ownertrust'], {
      env: gEnv,
      input: pinned.map((f) => `${f}:6:\n`).join(''),
      stdio: ['pipe', 'ignore', 'pipe'],
    });
    let statusOut;
    let verifyFailed = false;
    try {
      statusOut = execFileSync('gpg', ['--batch', '--no-autostart', '--status-fd', '1', '--verify', sigFile, dataFile], {
        env: gEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      statusOut = e.stdout ?? '';
      verifyFailed = true;
    }
    // GnuPG can report REVKEYSIG or EXPKEYSIG alongside VALIDSIG and exit 0.
    const revoked = /^\[GNUPG:\] REVKEYSIG\b/m.test(statusOut);
    if (revoked || /^\[GNUPG:\] (?:EXPSIG|EXPKEYSIG)\b/m.test(statusOut)) {
      return { ok: false, format: 'pgp', principal: null, fingerprint: null, revoked,
        error: revoked ? 'PGP signing key is revoked' : 'PGP signature or signing key has expired' };
    }
    if (verifyFailed || /^\[GNUPG:\] (?:BADSIG|ERRSIG)\b/m.test(statusOut)) {
      return { ok: false, format: 'pgp', principal: null, fingerprint: null, error: 'PGP detached signature verification failed' };
    }
    if (!/^\[GNUPG:\]\s*GOODSIG\b/m.test(statusOut)) {
      return { ok: false, format: 'pgp', principal: null, fingerprint: null, error: 'no GOODSIG status from gpg' };
    }
    const validMatch = /^\[GNUPG:\]\s*VALIDSIG\s+([0-9A-F]+)\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+([0-9A-F]+)/m.exec(statusOut);
    const signingFingerprint = validMatch ? validMatch[1] : null;
    const primary = validMatch ? validMatch[2] : null;
    if (!primary || !pinned.includes(primary)) {
      return { ok: false, format: 'pgp', principal: null, fingerprint: null, signingFingerprint: null, error: 'PGP signature primary key is not in pinned keyring' };
    }
    return { ok: true, format: 'pgp', principal: `PGP ${primary}`, fingerprint: primary, signingFingerprint, error: null };
  } catch (e) {
    return { ok: false, format: 'pgp', principal: null, fingerprint: null, error: `PGP verification error: ${e.message}` };
  } finally {
    removeScopedTempDir(tmpDir);
  }
}

/**
 * Verify an authenticated (signed) release policy document for rollback/downgrade,
 * key/release revocation, and stale-release warnings. Never trusts an unsigned policy.
 */
export function verifySignedPolicy({
  policyPath,
  policySigPath,
  allowedSignersPath,
  pgpKeysPath,
  revocationFilePath,
  artifactDirs = [],
  version,
  commit,
  signers = [],
  signerPrincipal = null,
  signerFingerprint = null,
  nowMs = Date.now(),
  minGeneratedAtMs = null,
  requireExpiry = false,
} = {}) {
  const errors = [];
  const warnings = [];
  const passes = [];

  if (!policySigPath) {
    return {
      ok: false,
      status: 'failed',
      policy: null,
      passes,
      warnings,
      errors: ['unsigned release policy refused: --policy-sig is required'],
    };
  }

  let policySnap;
  try {
    policySnap = readRegularFileSnapshot(policyPath, { maxBytes: LIMITS.MAX_POLICY_BYTES });
  } catch (e) {
    return { ok: false, status: 'failed', policy: null, passes, warnings, errors: [`policy unreadable: ${e.message}`] };
  }

  const sigRes = verifyDetachedSignature({
    payloadBytes: policySnap.bytes,
    signaturePath: policySigPath,
    allowedSignersPath,
    pgpKeysPath,
    revocationFilePath,
    namespace: 'ghostpay-release-policy',
    artifactDirs,
    requireNamespaceInSigners: 'ghostpay-release-policy',
  });
  if (!sigRes.ok) {
    return {
      ok: false,
      status: sigRes.revoked ? 'revoked' : 'failed',
      policy: null,
      passes,
      warnings,
      errors: [`policy signature invalid: ${sigRes.error}`],
    };
  }
  passes.push(`policy signed by pinned signer ${sigRes.principal}`);

  let policy;
  try {
    policy = parseStrictJson(policySnap.bytes, { maxBytes: LIMITS.MAX_POLICY_BYTES });
  } catch (e) {
    return { ok: false, status: 'failed', policy: null, passes, warnings, errors: [`policy JSON invalid: ${e.message}`] };
  }
  if (!policy || typeof policy !== 'object' || Array.isArray(policy) || policy.schemaVersion !== 1) {
    return { ok: false, status: 'failed', policy: null, passes, warnings, errors: ['policy must be an object with schemaVersion 1'] };
  }

  const genMs = typeof policy.generatedAt === 'string' ? Date.parse(policy.generatedAt) : Number.NaN;
  if (typeof policy.generatedAt !== 'string' || Number.isNaN(genMs)) {
    errors.push('policy generatedAt must be a valid timestamp');
  } else if (minGeneratedAtMs !== null && genMs < minGeneratedAtMs) {
    errors.push(`policy generatedAt ${policy.generatedAt} is older than required monotonic floor`);
  }
  if (policy.expiresAt !== undefined) {
    const expMs = Date.parse(policy.expiresAt);
    if (typeof policy.expiresAt !== 'string' || Number.isNaN(expMs)) {
      errors.push('policy expiresAt must be a valid timestamp');
    } else if (expMs < nowMs) {
      warnings.push(`authenticated release policy expired at ${policy.expiresAt} (stale revocation state)`);
    }
  } else if (requireExpiry) {
    errors.push('policy expiresAt is required (--require-policy-expiry)');
  }

  let status = 'ok';
  if (policy.minimumVersion !== undefined) {
    if (typeof policy.minimumVersion !== 'string' || !parseReleaseTag(policy.minimumVersion)) {
      errors.push('policy minimumVersion is not a valid release tag');
    } else if (parseReleaseTag(version) && compareReleaseTags(version, policy.minimumVersion) < 0) {
      errors.push(`release ${version} violates minimumVersion ${policy.minimumVersion} (rollback/downgrade rejected)`);
      status = 'downgrade-rejected';
    } else {
      passes.push(`release ${version} satisfies minimumVersion ${policy.minimumVersion}`);
    }
  }

  if (Array.isArray(policy.revokedReleases)) {
    for (const r of policy.revokedReleases) {
      if (typeof r === 'string' && (r === version || r === commit)) {
        errors.push(`release ${version} (${commit}) is REVOKED in authenticated release policy`);
        status = 'revoked';
      } else if (r && typeof r === 'object') {
        if ((r.version && r.version === version) || (r.tag && r.tag === version) || (r.commit && r.commit === commit)) {
          errors.push(`release ${version} (${commit}) is REVOKED in authenticated release policy`);
          status = 'revoked';
        }
      }
    }
  }

  if (Array.isArray(policy.revokedSigners)) {
    const candidateSigners = [...signers];
    if (signerPrincipal || signerFingerprint) {
      candidateSigners.push({ principal: signerPrincipal, fingerprint: signerFingerprint });
    }
    candidateSigners.push({
      principal: sigRes.principal,
      fingerprint: sigRes.fingerprint,
      ...(sigRes.signingFingerprint ? { signingFingerprint: sigRes.signingFingerprint } : {}),
    });
    const matchesFingerprint = (revEntry, candidate) => {
      if (!candidate) return false;
      if (revEntry === candidate) return true;
      return /^[0-9a-f]{16,}$/i.test(revEntry) && revEntry.toUpperCase() === candidate.toUpperCase();
    };
    const signerMatches = (revEntry, signer) => {
      if (!signer || typeof revEntry !== 'string' || revEntry === '') return false;
      if (signer.principal && revEntry === signer.principal) return true;
      return matchesFingerprint(revEntry, signer.fingerprint) || matchesFingerprint(revEntry, signer.signingFingerprint);
    };
    for (const s of policy.revokedSigners) {
      if (candidateSigners.some((signer) => signerMatches(s, signer))) {
        errors.push('release signing key is REVOKED in authenticated release policy');
        status = 'revoked';
      }
    }
  }

  if (policy.latestVersion !== undefined) {
    if (typeof policy.latestVersion !== 'string' || !parseReleaseTag(policy.latestVersion)) {
      errors.push('policy latestVersion is not a valid release tag');
    } else if (parseReleaseTag(version) && compareReleaseTags(version, policy.latestVersion) < 0) {
      warnings.push(`release ${version} is stale; latest authenticated release is ${policy.latestVersion}`);
    }
  }

  if (errors.length > 0 && status === 'ok') status = 'failed';
  if (warnings.length > 0 && status === 'ok') status = 'stale-warning';

  return { ok: errors.length === 0, status, policy, passes, warnings, errors };
}

/**
 * Strip host absolute paths, usernames, home directories, and sensitive patterns from diagnostic strings.
 */
export function sanitizeDiagnosticText(text, extraPaths = []) {
  let out = String(text ?? '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
  const roots = new Set();
  try { roots.add(homedir()); } catch { /* ignore */ }
  try {
    const u = userInfo().username;
    if (u && u.length >= 3) {
      out = out.replaceAll(`/home/${u}`, '<redacted-home>');
      out = out.replaceAll(`/Users/${u}`, '<redacted-home>');
      out = out.replaceAll(`\\Users\\${u}`, '<redacted-home>');
    }
  } catch { /* ignore */ }
  for (const r of roots) {
    if (r && r.length > 1) out = out.replaceAll(r, '<redacted-home>');
  }
  for (const p of [...extraPaths].sort((a, b) => b.length - a.length)) {
    if (typeof p === 'string' && p.length > 1) {
      const b = basename(p);
      out = out.replaceAll(p, b || '<redacted-path>');
    }
  }
  // Redact remaining POSIX or Windows absolute path prefixes while keeping filenames.
  out = out.replace(/(?:\/[A-Za-z0-9._-]+){2,}\/([A-Za-z0-9._-]+)/g, '<redacted-dir>/$1');
  out = out.replace(/[A-Za-z]:\\(?:[^\\\s]+\\)+([A-Za-z0-9._-]+)/g, '<redacted-dir>\\$1');
  return out;
}

/**
 * End-to-end offline verification orchestrator.
 */
export function verifyRelease(options) {
  const {
    tarballPath,
    sumsPath,
    expectedCommit,
    manifestPath,
    allowedSignersPath = null,
    pgpKeysPath = null,
    revocationFilePath = null,
    signaturePath = null,
    manifestSignaturePath = null,
    signatureNamespace = 'ghostpay-release',
    verifyTag = false,
    repoDir = null,
    tagName = null,
    ancestorOf = null,
    lockfilePath = null,
    policyPath = null,
    policySigPath = null,
    minPolicyGeneratedAtMs = null,
    requirePolicyExpiry = false,
    minVersion = null,
    failOnStale = false,
    nowMs = Date.now(),
    compareReproPath = null,
    strictBundle = false,
    strictDir = false,
    requireAuthenticity = false,
    limits = LIMITS,
    verifyTagRunner = null,
  } = options;

  const passes = [];
  const errors = [];
  const warnings = [];
  let integrityFailed = false;
  let authFailed = false;
  const ok = (msg) => passes.push(msg);
  const bad = (msg) => { errors.push(msg); integrityFailed = true; };
  const badAuth = (msg) => { errors.push(msg); authFailed = true; };
  const badOther = (msg) => { errors.push(msg); };
  const warn = (msg) => warnings.push(msg);

  const tarName = basename(tarballPath);
  const sumsName = basename(sumsPath);
  const manifestName = basename(manifestPath);
  const sumDir = dirname(resolve(sumsPath));
  const tarDir = dirname(resolve(tarballPath));
  const manDir = dirname(resolve(manifestPath));
  const artifactDirs = [sumDir, tarDir, manDir];
  const rawSensitivePaths = [
    tarballPath, sumsPath, manifestPath, sumDir, tarDir, manDir,
    repoDir, lockfilePath, policyPath, policySigPath, signaturePath,
    manifestSignaturePath, allowedSignersPath, pgpKeysPath, revocationFilePath, compareReproPath,
  ].filter(Boolean);
  const sensitivePaths = [...new Set(rawSensitivePaths.flatMap((p) => [p, resolve(p)]))];

  if (!HEX40_RE.test(expectedCommit ?? '')) {
    throw new UsageError('expected commit must be a full 40-hex SHA');
  }
  if (!validatePlainFileName(tarName).ok || !validatePlainFileName(sumsName).ok || !validatePlainFileName(manifestName).ok) {
    bad('tarball, SHA256SUMS, or manifest filename is unsafe');
  }

  // Validate trust roots are NEVER placed inside the untrusted artifact directory.
  for (const [label, p] of [['--allowed-signers', allowedSignersPath], ['--pgp-keys', pgpKeysPath], ['--revocation-file', revocationFilePath]]) {
    if (!p) continue;
    try {
      readRegularFileSnapshot(p, { maxBytes: LIMITS.MAX_TRUST_BYTES });
      assertTrustRootOutsideArtifactDirs(p, artifactDirs, label);
    } catch (e) {
      badAuth(`${label} rejected: ${e.message}`);
    }
  }

  let tarSnap = null;
  let sumsSnap = null;
  let manSnap = null;
  try { tarSnap = readRegularFileSnapshot(tarballPath, { maxBytes: limits.MAX_TARBALL_BYTES ?? LIMITS.MAX_TARBALL_BYTES }); } catch (e) { bad(`tarball unreadable or unsafe: ${e.message}`); }
  try { sumsSnap = readRegularFileSnapshot(sumsPath, { maxBytes: limits.MAX_SUMS_BYTES ?? LIMITS.MAX_SUMS_BYTES }); } catch (e) { bad(`SHA256SUMS unreadable or unsafe: ${e.message}`); }
  try { manSnap = readRegularFileSnapshot(manifestPath, { maxBytes: limits.MAX_MANIFEST_BYTES ?? LIMITS.MAX_MANIFEST_BYTES }); } catch (e) { bad(`release manifest unreadable or unsafe: ${e.message}`); }

  if (!tarSnap || !sumsSnap || !manSnap) {
    return finalizeResult({
      passes, errors, warnings, tarName, ver: null, expectedCommit, tarSha256: tarSnap?.sha256 ?? null,
      integrityFailed: true, authenticity: 'failed', tagAuthenticity: 'unchecked', reproducibility: 'unchecked', policyStatus: 'not-checked',
      strictBundle, signer: null, sensitivePaths,
    });
  }

  // 1. Parse SHA256SUMS strictly.
  const sumsParsed = parseSha256Sums(sumsSnap.bytes);
  for (const e of sumsParsed.errors) bad(e);
  const listed = sumsParsed.entries;
  const order = sumsParsed.order;

  if (!listed.has(tarName)) bad(`${tarName} is not listed in ${sumsName}`);
  else if (listed.get(tarName) === tarSnap.sha256) ok(`tarball sha256 matches ${sumsName} (${tarSnap.sha256})`);
  else bad(`tarball sha256 ${tarSnap.sha256} != ${sumsName} ${listed.get(tarName)}`);

  if (!listed.has(manifestName)) bad(`${sumsName} does not cover ${manifestName}`);
  else if (listed.get(manifestName) === manSnap.sha256) ok(`${manifestName} matches ${sumsName}`);
  else bad(`${manifestName} hash does not match ${sumsName} (manifest altered?)`);

  // 2. Validate manifest strictly.
  const manRes = validateManifest(manSnap.bytes, {
    expectedCommit,
    tarballName: tarName,
    sumsName,
    strictBundle,
  });
  passes.push(...manRes.passes);
  for (const e of manRes.errors) bad(e);
  const manifest = manRes.manifest;
  const ver = manifest && typeof manifest.version === 'string' ? manifest.version : null;

  // Enforce --min-version if requested.
  let policyStatus = 'not-checked';
  if (minVersion !== null) {
    if (!parseReleaseTag(minVersion)) {
      badOther(`invalid --min-version '${minVersion}'`);
      policyStatus = 'failed';
    } else if (!ver || !parseReleaseTag(ver) || compareReleaseTags(ver, minVersion) < 0) {
      badOther(`release ${ver ?? '(unknown)'} is older than --min-version ${minVersion} (downgrade rejected)`);
      policyStatus = 'downgrade-rejected';
    } else {
      ok(`release ${ver} satisfies --min-version ${minVersion}`);
    }
  }

  // 3. Artifacts consistency + SBOM integrity + unexpected file detection.
  let sbomBytes = null;
  if (manRes.tarNames.length === 1 && manRes.tarNames[0] === tarName) {
    const tarArt = manRes.artifacts.get(tarName);
    if (tarArt.sha256 !== tarSnap.sha256) bad(`manifest tarball sha256 ${tarArt.sha256} != ${tarSnap.sha256}`);
    else if (tarArt.bytes !== tarSnap.size) bad(`manifest tarball size ${tarArt.bytes} != ${tarSnap.size}`);
    else ok('manifest tarball hash and size match');
  }
  if (manRes.sbomNames.length === 1) {
    const sbomName = manRes.sbomNames[0];
    if (!listed.has(sbomName)) bad(`${sumsName} does not cover the SBOM ${sbomName}`);
  }

  for (const [f, art] of manRes.artifacts) {
    if (f === tarName) continue;
    if (!listed.has(f)) {
      bad(`manifest artifact ${f} is not listed in ${sumsName}`);
      continue;
    }
    const p = join(sumDir, f);
    let snap;
    try {
      snap = readRegularFileSnapshot(p, { maxBytes: art.kind === 'sbom' ? LIMITS.MAX_SBOM_BYTES : LIMITS.MAX_TARBALL_BYTES });
    } catch {
      bad(`${f} (${art.kind}) is missing next to ${sumsName} or is a symlink`);
      continue;
    }
    if (snap.sha256 !== listed.get(f)) bad(`${f} hash does not match ${sumsName}`);
    else if (snap.sha256 !== art.sha256) bad(`${f} hash does not match the manifest`);
    else if (snap.size !== art.bytes) bad(`${f} size does not match the manifest`);
    else {
      ok(`${f} (${art.kind}) matches ${sumsName} and manifest`);
      if (art.kind === 'sbom') sbomBytes = snap.bytes;
    }
  }

  for (const f of order) {
    if (f === manifestName) continue;
    if (!manRes.artifacts.has(f)) bad(`${f} is listed in ${sumsName} but not in the manifest`);
  }

  if (strictDir) {
    const allowedTop = new Set([tarName, sumsName, manifestName, ...manRes.artifacts.keys()]);
    if (signaturePath && dirname(resolve(signaturePath)) === sumDir) allowedTop.add(basename(signaturePath));
    if (manifestSignaturePath && dirname(resolve(manifestSignaturePath)) === sumDir) allowedTop.add(basename(manifestSignaturePath));
    for (const entryName of readdirSync(sumDir)) {
      if (!allowedTop.has(entryName)) {
        bad(`unexpected file in artifact directory under --strict-dir: ${entryName}`);
      }
    }
  }

  // 4. SBOM structural & lockfile verification.
  let lockfileBytes;
  if (lockfilePath) {
    try {
      lockfileBytes = readRegularFileSnapshot(lockfilePath, { maxBytes: LIMITS.MAX_LOCKFILE_BYTES }).bytes;
    } catch (e) {
      bad(`lockfile unreadable: ${e.message}`);
    }
  } else if (repoDir && manifest?.lockfile?.sha256) {
    try {
      lockfileBytes = execFileSync('git', ['--no-replace-objects', '-C', repoDir, 'show', `${expectedCommit}:package-lock.json`], {
        maxBuffer: LIMITS.MAX_LOCKFILE_BYTES,
      });
    } catch (e) {
      bad(`cannot load package-lock.json at commit ${expectedCommit} from repo: ${e.message}`);
    }
  }

  if (sbomBytes !== null) {
    const sbomRes = validateSbom(sbomBytes, {
      lockfileSha256: manifest?.lockfile?.sha256,
      sourceDateEpoch: manifest?.sourceDateEpoch,
      lockfileBytes,
      strictBundle,
    });
    passes.push(...sbomRes.passes);
    for (const e of sbomRes.errors) bad(e);
  }

  // 5. In-memory archive & static bundle inspection.
  const archRes = inspectTarGzBuffer(tarSnap.bytes, { expectedCommit, strictBundle, limits });
  passes.push(...archRes.passes);
  for (const e of archRes.errors) bad(e);

  // 6. Authenticity checks (detached artifact signatures + optional signed git tag).
  let artifactAuthChecksSucceeded = 0;
  let tagVerified = false;
  let tagFailed = false;
  let tagRevoked = false;
  let authRevoked = false;
  let signerInfo = null;
  const verifiedSigners = [];

  if (signaturePath) {
    const sigRes = verifyDetachedSignature({
      payloadBytes: sumsSnap.bytes,
      signaturePath,
      allowedSignersPath,
      pgpKeysPath,
      revocationFilePath,
      namespace: signatureNamespace,
      artifactDirs,
      requireNamespaceInSigners: signatureNamespace,
    });
    if (sigRes.ok) {
      artifactAuthChecksSucceeded++;
      const s = {
        format: sigRes.format,
        principal: sigRes.principal,
        fingerprint: sigRes.fingerprint,
        ...(sigRes.signingFingerprint ? { signingFingerprint: sigRes.signingFingerprint } : {}),
      };
      if (!signerInfo) signerInfo = s;
      verifiedSigners.push(s);
      ok(`detached signature on ${sumsName} verified for ${sigRes.principal}`);
    } else {
      if (sigRes.revoked) authRevoked = true;
      badAuth(`detached signature on ${sumsName} failed: ${sigRes.error}`);
    }
  }

  if (manifestSignaturePath) {
    const mSigRes = verifyDetachedSignature({
      payloadBytes: manSnap.bytes,
      signaturePath: manifestSignaturePath,
      allowedSignersPath,
      pgpKeysPath,
      revocationFilePath,
      namespace: signatureNamespace,
      artifactDirs,
      requireNamespaceInSigners: signatureNamespace,
    });
    if (mSigRes.ok) {
      artifactAuthChecksSucceeded++;
      const s = {
        format: mSigRes.format,
        principal: mSigRes.principal,
        fingerprint: mSigRes.fingerprint,
        ...(mSigRes.signingFingerprint ? { signingFingerprint: mSigRes.signingFingerprint } : {}),
      };
      if (!signerInfo) signerInfo = s;
      verifiedSigners.push(s);
      ok(`detached signature on ${manifestName} verified for ${mSigRes.principal}`);
    } else {
      if (mSigRes.revoked) authRevoked = true;
      badAuth(`detached signature on ${manifestName} failed: ${mSigRes.error}`);
    }
  }

  if (verifyTag) {
    const effectiveTag = tagName ?? ver;
    if (!repoDir) {
      tagFailed = true;
      badAuth('--verify-tag requires --repo <git-dir>');
    } else if (!effectiveTag) {
      tagFailed = true;
      badAuth('--verify-tag requires a valid release tag');
    } else if (typeof verifyTagRunner === 'function') {
      const r = verifyTagRunner({ repoDir, tagName: effectiveTag, expectedCommit, allowedSignersPath, pgpKeysPath, revocationFilePath, ancestorOf });
      if (r.ok) {
        tagVerified = true;
        if (r.principal || r.fingerprint || r.signingFingerprint) {
          const s = {
            format: r.format ?? 'git-tag',
            principal: r.principal ?? null,
            fingerprint: r.fingerprint ?? null,
            ...(r.signingFingerprint ? { signingFingerprint: r.signingFingerprint } : {}),
          };
          if (!signerInfo) signerInfo = s;
          verifiedSigners.push(s);
        }
        ok(`signed tag ${effectiveTag} verified against trust root`);
      } else {
        tagFailed = true;
        if (r.revoked) {
          tagRevoked = true;
          authRevoked = true;
        }
        badAuth(`signed tag verification failed: ${r.error}`);
      }
    } else {
      const selfFile = import.meta.url.startsWith('file://') ? fileURLToPath(import.meta.url) : import.meta.url;
      const vtScript = join(dirname(dirname(selfFile)), 'verify-tag.sh');
      const vtArgs = [vtScript];
      if (allowedSignersPath) vtArgs.push('--allowed-signers', resolve(allowedSignersPath));
      if (pgpKeysPath) vtArgs.push('--pgp-keys', resolve(pgpKeysPath));
      if (revocationFilePath) vtArgs.push('--revocation-file', resolve(revocationFilePath));
      if (ancestorOf) vtArgs.push('--ancestor-of', ancestorOf);
      vtArgs.push(effectiveTag, expectedCommit);
      try {
        const out = execFileSync('bash', vtArgs, { cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        tagVerified = true;
        let parsedSigner = { format: 'git-tag', principal: out, fingerprint: null };
        const sshM = /is signed by pinned signer (.+?) \((SHA256:[A-Za-z0-9+/=]+)\) and points at commit\b/.exec(out);
        const pgpM = /is signed by pinned signer PGP ([0-9A-Fa-f]{16,}) and points at commit\b/.exec(out);
        if (sshM) {
          parsedSigner = { format: 'ssh', principal: sshM[1], fingerprint: sshM[2] };
        } else if (pgpM) {
          parsedSigner = { format: 'pgp', principal: pgpM[1], fingerprint: pgpM[1] };
        }
        if (!signerInfo) signerInfo = parsedSigner;
        verifiedSigners.push(parsedSigner);
        ok(`signed tag ${effectiveTag} verified against trust root`);
      } catch (e) {
        tagFailed = true;
        badAuth(`signed tag verification failed: ${(e.stderr || e.message).toString().trim().split('\n').pop()}`);
      }
    }
  }

  // 7. Signed policy check (downgrade/rollback, revocation, stale warnings).
  if (policyPath) {
    const polRes = verifySignedPolicy({
      policyPath,
      policySigPath,
      allowedSignersPath,
      pgpKeysPath,
      revocationFilePath,
      artifactDirs,
      version: ver,
      commit: expectedCommit,
      signers: verifiedSigners,
      signerPrincipal: signerInfo?.principal ?? null,
      signerFingerprint: signerInfo?.fingerprint ?? null,
      nowMs,
      minGeneratedAtMs: minPolicyGeneratedAtMs,
      requireExpiry: requirePolicyExpiry,
    });
    passes.push(...polRes.passes);
    warnings.push(...polRes.warnings);
    for (const e of polRes.errors) badOther(e);
    if (polRes.status === 'revoked') {
      authRevoked = true;
      if (verifyTag) tagRevoked = true;
    }
    const POLICY_SEVERITY = { 'not-checked': 0, ok: 1, 'stale-warning': 2, failed: 3, 'downgrade-rejected': 4, revoked: 5 };
    if ((POLICY_SEVERITY[polRes.status] ?? 3) > (POLICY_SEVERITY[policyStatus] ?? 0)) {
      policyStatus = polRes.status;
    }
    if (failOnStale && polRes.warnings.length > 0) {
      badOther('failing closed on stale release/policy warning (--fail-on-stale)');
    }
  }

  let tagAuthenticity = 'unchecked';
  if (verifyTag) {
    if (tagRevoked) tagAuthenticity = 'revoked';
    else if (tagFailed || !tagVerified) tagAuthenticity = 'failed';
    else tagAuthenticity = 'verified';
  }

  let authenticity;
  if (authRevoked) {
    authenticity = 'revoked';
  } else if (authFailed) {
    authenticity = 'failed';
  } else if (artifactAuthChecksSucceeded > 0) {
    authenticity = 'verified';
  } else {
    authenticity = 'unverified';
    if (requireAuthenticity) {
      badAuth('artifact authenticity not established (--require-authenticity set, but no trusted detached artifact signature was verified)');
      authenticity = 'failed';
    }
  }

  // 8. Reproducibility byte-for-byte comparison against an independent second build.
  let reproducibility = 'unchecked';
  if (compareReproPath) {
    try {
      const st = lstatSync(compareReproPath);
      let reproTarPath = compareReproPath;
      let reproSbomPath = null;
      if (st.isDirectory()) {
        reproTarPath = join(compareReproPath, tarName);
        if (manRes.sbomNames.length === 1) reproSbomPath = join(compareReproPath, manRes.sbomNames[0]);
      }
      const rTarSnap = readRegularFileSnapshot(reproTarPath, { maxBytes: limits.MAX_TARBALL_BYTES ?? LIMITS.MAX_TARBALL_BYTES });
      if (rTarSnap.sha256 !== tarSnap.sha256 || !rTarSnap.bytes.equals(tarSnap.bytes)) {
        reproducibility = 'different';
        badOther(`reproducibility mismatch: independent build tarball sha256 ${rTarSnap.sha256} != ${tarSnap.sha256}`);
      } else if (reproSbomPath && sbomBytes !== null) {
        const rSbomSnap = readRegularFileSnapshot(reproSbomPath, { maxBytes: LIMITS.MAX_SBOM_BYTES });
        if (!rSbomSnap.bytes.equals(sbomBytes)) {
          reproducibility = 'different';
          badOther('reproducibility mismatch: independent build SBOM bytes differ');
        } else {
          reproducibility = 'matching';
          ok('reproducible build comparison: tarball and SBOM bytes are identical');
        }
      } else {
        reproducibility = 'matching';
        ok('reproducible build comparison: tarball bytes are identical');
      }
    } catch (e) {
      reproducibility = 'failed';
      badOther(`reproducibility comparison failed: ${e.message}`);
    }
  }

  void warn;
  return finalizeResult({
    passes, errors, warnings, tarName, ver, expectedCommit, tarSha256: tarSnap.sha256,
    integrityFailed, authenticity, tagAuthenticity, reproducibility, policyStatus, strictBundle, signer: signerInfo, sensitivePaths,
  });
}

function finalizeResult({
  passes, errors, warnings, tarName, ver, expectedCommit, tarSha256,
  integrityFailed, authenticity, tagAuthenticity = 'unchecked', reproducibility, policyStatus, strictBundle, signer, sensitivePaths,
}) {
  const okAll = errors.length === 0;
  const integrity = integrityFailed ? 'failed' : 'verified';

  const sanitizedPasses = passes.map((p) => sanitizeDiagnosticText(p, sensitivePaths));
  const sanitizedErrors = errors.map((e) => sanitizeDiagnosticText(e, sensitivePaths));
  const sanitizedWarnings = warnings.map((w) => sanitizeDiagnosticText(w, sensitivePaths));

  return {
    ok: okAll,
    verdicts: {
      integrity,
      authenticity,
      tagAuthenticity,
      reproducibility,
      securityQualification: 'not-established-offline',
      policyStatus,
    },
    release: {
      version: ver,
      commit: expectedCommit,
      tarball: tarName,
      tarballSha256: tarSha256,
      strictBundle,
      signerPrincipal: signer?.principal ? sanitizeDiagnosticText(signer.principal, sensitivePaths) : null,
      signerFormat: signer?.format ?? null,
    },
    passes: sanitizedPasses,
    warnings: sanitizedWarnings,
    errors: sanitizedErrors,
  };
}

/**
 * Write a sanitized JSON report atomically (write temp in same dir, rename) without leaving partials on disk error.
 */
export function writeSanitizedReportAtomic(reportPath, reportObj) {
  const target = resolve(reportPath);
  const dir = dirname(target);
  const tmp = join(dir, `.gp-report-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  const payload = `${JSON.stringify(reportObj, null, 2)}\n`;
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, target);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
}

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}
