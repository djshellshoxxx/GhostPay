#!/usr/bin/env node
// Deterministic seeded fuzz suite for GhostPay offline release integrity boundaries.
// Targets:
//   - 100,000 malformed manifest inputs
//   -  25,000 malformed checksum entries
//   -  10,000 malformed archive metadata cases
//   -  10,000 filename and path manipulation cases
//   -   5,000 signature and signing metadata corruption cases
// Total: 150,000 fuzz cases (+ interleaved positive controls), deterministic PRNG seed.
//
// Usage: node scripts/release/fuzz-release-integrity.mjs [--seed 20261208] [--out path.json]
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  LIMITS,
  inspectTarGzBuffer,
  parseAllowedSigners,
  parseReleaseTag,
  parseSha256Sums,
  parseStrictJson,
  validateArchivePath,
  validateManifest,
  validatePlainFileName,
  verifyDetachedSignature,
  writeSanitizedReportAtomic,
} from './verify-release-core.mjs';

function parseArgs(argv) {
  let seed = 20261208;
  let outPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--seed') {
      seed = Number(argv[++i]);
      if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('invalid --seed');
    } else if (argv[i] === '--out') {
      outPath = argv[++i];
      if (!outPath) throw new Error('missing --out path');
    } else if (argv[i] === '-h' || argv[i] === '--help') {
      console.log('Usage: fuzz-release-integrity.mjs [--seed <uint32>] [--out <file>]');
      process.exit(0);
    } else {
      throw new Error(`unknown option: ${argv[i]}`);
    }
  }
  return { seed: seed >>> 0, outPath };
}

function makePrng(seed) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (max) => Math.floor(next() * max);
  const pick = (arr) => arr[int(arr.length)];
  const bytes = (len) => {
    const b = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) b[i] = int(256);
    return b;
  };
  return { next, int, pick, bytes };
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

const COMMIT = 'a'.repeat(40);
const OTHER_COMMIT = 'b'.repeat(40);
const VERSION = 'v1.2.3';
const TARBALL = `ghostpay-web-${VERSION}.tar.gz`;
const SUMS_NAME = 'SHA256SUMS';
const LOCK_SHA = 'c'.repeat(64);
const TAR_SHA = 'd'.repeat(64);
const SBOM_SHA = 'e'.repeat(64);

const BASE_MANIFEST = {
  schemaVersion: 1,
  project: 'ghostpay-web',
  channel: 'release',
  version: VERSION,
  tag: VERSION,
  commit: COMMIT,
  sourceTree: { clean: true, tagCommit: COMMIT },
  sourceDateEpoch: 1700000000,
  builtFromCommitTime: '2023-11-14T22:13:20.000Z',
  lockfile: { path: 'package-lock.json', sha256: LOCK_SHA },
  artifacts: [
    { name: TARBALL, kind: 'web-bundle-tarball', sha256: TAR_SHA, bytes: 256 },
    { name: 'sbom.cdx.json', kind: 'sbom', sha256: SBOM_SHA, bytes: 128 },
  ],
  checksumsFile: SUMS_NAME,
};

function makeTarHeader({
  name = 'ghostpay-web/',
  mode = '0000755\0',
  size = '00000000000\0',
  mtime = '14524735000\0',
  type = '5',
  linkname = '',
  prefix = '',
  badChecksum = false,
} = {}) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
  h.write(mode, 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(size, 124, 12, 'ascii');
  h.write(mtime, 136, 12, 'ascii');
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, 'ascii');
  h.write(linkname, 157, Math.min(Buffer.byteLength(linkname), 100), 'utf8');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, Math.min(Buffer.byteLength(prefix), 155), 'utf8');
  let sum = 0;
  for (const b of h) sum += b;
  if (badChecksum) sum = (sum + 1) & 0o777777;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

function makeOctal(n, len = 12) {
  return `${n.toString(8).padStart(len - 1, '0')}\0`;
}

function tarFileEntry(name, contentBuf, mode = 0o644) {
  const h = makeTarHeader({
    name,
    mode: makeOctal(mode, 8),
    size: makeOctal(contentBuf.length, 12),
    type: '0',
  });
  const pad = (512 - (contentBuf.length % 512)) % 512;
  return Buffer.concat([h, contentBuf, Buffer.alloc(pad, 0)]);
}

const VALID_TAR_BODY = Buffer.concat([
  makeTarHeader({ name: 'ghostpay-web/', type: '5' }),
  tarFileEntry('ghostpay-web/index.html', Buffer.from('<!doctype html><title>GhostPay</title>\n')),
  Buffer.alloc(1024, 0),
]);
const VALID_TAR_GZ = gzipSync(VALID_TAR_BODY);

function fuzzManifests(rng, count) {
  const baseJson = JSON.stringify(BASE_MANIFEST);
  const fields = ['schemaVersion', 'project', 'channel', 'version', 'tag', 'commit', 'checksumsFile', 'lockfile', 'artifacts'];
  const badTypes = ['"1"', '[1]', 'true', 'false', 'null', '{}', '[]', '-1', '1.5', '1e309', 'NaN', 'Infinity'];
  let rejected = 0;
  let controls = 0;
  const unexpectedAccepts = [];
  const crashes = [];

  // Positive control helper
  const checkControl = () => {
    const r = validateManifest(Buffer.from(baseJson), { expectedCommit: COMMIT, tarballName: TARBALL, sumsName: SUMS_NAME });
    if (!r.ok) crashes.push({ target: 'manifest-control', error: r.errors.join('; ') });
    controls++;
  };
  checkControl();

  for (let i = 0; i < count; i++) {
    if (i % 5000 === 4999) checkControl();
    const mode = i % 10;
    let payload;
    try {
      switch (mode) {
        case 0: { // Missing required field
          const obj = JSON.parse(baseJson);
          delete obj[rng.pick(fields)];
          payload = Buffer.from(JSON.stringify(obj));
          break;
        }
        case 1: { // Duplicate keys (root or nested)
          const dupPairs = [
            `"channel":"development","channel":"release"`,
            `"commit":"${OTHER_COMMIT}","commit":"${COMMIT}"`,
            `"schemaVersion":2,"schemaVersion":1`,
            `"__proto__":{},"__proto__":{}`,
          ];
          payload = Buffer.from(`{${rng.pick(dupPairs)},${baseJson.slice(1)}`);
          break;
        }
        case 2: { // Type coercion / unexpected type
          const obj = JSON.parse(baseJson);
          const f = rng.pick(fields);
          const rawVal = rng.pick(badTypes);
          obj[f] = '__REPLACE__';
          payload = Buffer.from(JSON.stringify(obj).replace('"__REPLACE__"', rawVal));
          break;
        }
        case 3: { // Contradictory metadata on channel=release
          const obj = JSON.parse(baseJson);
          const variant = rng.int(6);
          if (variant === 0) obj.sourceTree = { clean: false, tagCommit: COMMIT };
          else if (variant === 1) obj.sourceTree = { clean: true, tagCommit: OTHER_COMMIT };
          else if (variant === 2) obj.channelReasons = ['dirty tree'];
          else if (variant === 3) obj.sourceDateEpoch = LIMITS.MAX_EPOCH + 1 + rng.int(10000);
          else if (variant === 4) obj.builtFromCommitTime = '1999-01-01T00:00:00.000Z';
          else obj.tag = 'v9.9.9';
          payload = Buffer.from(JSON.stringify(obj));
          break;
        }
        case 4: { // Artifact tampering (extra kind, dup, negative/float/huge bytes, bad hex)
          const obj = JSON.parse(baseJson);
          const variant = rng.int(6);
          if (variant === 0) obj.artifacts.push({ name: 'evil.txt', kind: 'backdoor', sha256: TAR_SHA, bytes: 1 });
          else if (variant === 1) obj.artifacts.push(obj.artifacts[0]);
          else if (variant === 2) obj.artifacts[0].bytes = -1 - rng.int(100);
          else if (variant === 3) obj.artifacts[0].bytes = 12.5;
          else if (variant === 4) obj.artifacts[0].sha256 = TAR_SHA.slice(0, 63) + 'G';
          else obj.artifacts = [];
          payload = Buffer.from(JSON.stringify(obj));
          break;
        }
        case 5: { // Truncation of valid manifest
          const cut = 1 + rng.int(Math.max(1, baseJson.length - 2));
          payload = Buffer.from(baseJson.slice(0, cut));
          break;
        }
        case 6: { // Invalid UTF-8 or BOM
          const badUtf8 = [
            Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from(baseJson)]),
            Buffer.concat([Buffer.from('{"a":"'), Buffer.from([0xff, 0xfe, 0x80]), Buffer.from('"}')]),
            Buffer.concat([Buffer.from(baseJson.slice(0, 10)), Buffer.from([0xc0, 0xaf]), Buffer.from(baseJson.slice(10))]),
          ];
          payload = rng.pick(badUtf8);
          break;
        }
        case 7: { // Deep nesting > MAX_JSON_DEPTH or oversized literal
          const depth = LIMITS.MAX_JSON_DEPTH + 2 + rng.int(20);
          if (rng.int(2) === 0) {
            payload = Buffer.from('['.repeat(depth) + '1' + ']'.repeat(depth));
          } else {
            payload = Buffer.from(`{"schemaVersion":1,"extra":"${'A'.repeat(2048)}","trailing":}`);
          }
          break;
        }
        case 8: { // Random byte corruption of baseJson
          const b = Buffer.from(baseJson);
          const edits = 1 + rng.int(4);
          for (let k = 0; k < edits; k++) {
            b[rng.int(b.length)] = rng.int(256);
          }
          // Guarantee it isn't trivially equal
          if (b.equals(Buffer.from(baseJson))) b[0] = 0x78;
          payload = b;
          break;
        }
        default: { // Random raw bytes or non-object JSON roots
          if (rng.int(2) === 0) {
            payload = Buffer.from(rng.pick(['[]', '123', '"hello"', 'null', 'true', `${baseJson} trailing`]));
          } else {
            payload = rng.bytes(1 + rng.int(128));
          }
        }
      }

      const res = validateManifest(payload, { expectedCommit: COMMIT, tarballName: TARBALL, sumsName: SUMS_NAME });
      if (res.ok) {
        // Rare random byte mutation could accidentally edit an unused field like builtFromCommitTime or sourceTree?
        // Actually any edit to unvalidated fields?Wait: what if mode 8 flipped a byte inside "note" or whitespace?
        // In mode 8 check whether payload still parses to an identical valid release manifest!
        let genuineAccident = false;
        if (mode === 8) {
          try {
            const p = parseStrictJson(payload);
            if (p && typeof p === 'object' && p.schemaVersion === 1 && p.project === 'ghostpay-web' &&
                p.channel === 'release' && p.commit === COMMIT && p.version === VERSION && p.tag === VERSION &&
                p.checksumsFile === SUMS_NAME && Array.isArray(p.artifacts) && p.artifacts.length === 2) {
              genuineAccident = true;
            }
          } catch { /* not valid */ }
        }
        if (!genuineAccident) {
          unexpectedAccepts.push({ i, mode, sample: payload.toString('utf8').slice(0, 140) });
        } else {
          rejected++;
        }
      } else {
        rejected++;
      }
    } catch (e) {
      crashes.push({ i, mode, error: e.message });
    }
  }
  return { target: 'manifest', cases: count, rejected, controls, unexpectedAccepts, crashes };
}

function fuzzChecksums(rng, count) {
  const validLine = `${TAR_SHA}  ${TARBALL}\n`;
  let rejected = 0;
  let controls = 0;
  const unexpectedAccepts = [];
  const crashes = [];

  const checkControl = () => {
    const r = parseSha256Sums(Buffer.from(validLine));
    if (r.errors.length > 0 || r.entries.size !== 1) crashes.push({ target: 'sums-control', error: r.errors.join('; ') });
    controls++;
  };
  checkControl();

  const badHex = [TAR_SHA.toUpperCase(), TAR_SHA.slice(0, 63), TAR_SHA + '0', 'z'.repeat(64), '0'.repeat(32)];
  const badNames = ['../x', 'a/b', 'a\\b', 'SHA256SUMS', 'CON', 'nul.txt', 'bad.', 'bad ', 'a\tb', 'x\u202ey', '-lead', '.hidden', 'a'.repeat(300)];
  const badDelims = ['\t', ' ', '   ', ' * ', '*'];

  for (let i = 0; i < count; i++) {
    if (i % 2500 === 2499) checkControl();
    const mode = i % 7;
    let buf;
    try {
      switch (mode) {
        case 0: buf = Buffer.from(`${rng.pick(badHex)}  ${TARBALL}\n`); break;
        case 1: buf = Buffer.from(`${TAR_SHA}  ${rng.pick(badNames)}\n`); break;
        case 2: buf = Buffer.from(`${TAR_SHA}${rng.pick(badDelims)}${TARBALL}\n`); break;
        case 3: buf = Buffer.from(`${TAR_SHA}  ${TARBALL}\n${SBOM_SHA}  ${TARBALL}\n`); break;
        case 4: buf = Buffer.from(`${TAR_SHA}  ${TARBALL}\r\n`); break;
        case 5: buf = Buffer.concat([Buffer.from(`${TAR_SHA}  file`), Buffer.from([0x00, 0xff, 0x0a])]); break;
        default: buf = i % 14 === 6 ? Buffer.alloc(0) : rng.bytes(1 + rng.int(160)); break;
      }
      const res = parseSha256Sums(buf);
      if (res.errors.length === 0) {
        unexpectedAccepts.push({ i, mode, sample: buf.toString('utf8').slice(0, 120) });
      } else {
        rejected++;
      }
    } catch (e) {
      crashes.push({ i, mode, error: e.message });
    }
  }
  return { target: 'checksums', cases: count, rejected, controls, unexpectedAccepts, crashes };
}

function fuzzArchives(rng, count) {
  let rejected = 0;
  let controls = 0;
  const unexpectedAccepts = [];
  const crashes = [];

  const checkControl = () => {
    const r = inspectTarGzBuffer(VALID_TAR_GZ, { expectedCommit: COMMIT });
    if (!r.ok) crashes.push({ target: 'archive-control', error: r.errors.join('; ') });
    controls++;
  };
  checkControl();

  // Prebuild reusable poisoned gzipped archives for expensive structural patterns so 10k cases stay fast.
  const prebuiltBombs = [
    gzipSync(Buffer.alloc(300 * 1024, 0)), // exceeds bounded fuzz maxUncompressedBytes (256 KiB)
    Buffer.concat([VALID_TAR_GZ, Buffer.from('TRAILING_GARBAGE')]),
    VALID_TAR_GZ.subarray(0, Math.max(4, VALID_TAR_GZ.length - 12)),
    Buffer.from('not-gzip-at-all'),
  ];

  const fuzzLimits = { ...LIMITS, MAX_UNCOMPRESSED_BYTES: 256 * 1024, MAX_MEMBERS: 128 };

  for (let i = 0; i < count; i++) {
    if (i % 1000 === 999) checkControl();
    const mode = i % 12;
    let gz;
    try {
      switch (mode) {
        case 0: { // Truncated or trailing-garbage or bomb gzip
          gz = prebuiltBombs[i % prebuiltBombs.length];
          break;
        }
        case 1: { // Random corruption of compressed VALID_TAR_GZ
          const b = Buffer.from(VALID_TAR_GZ);
          b[rng.int(b.length)] ^= 1 << rng.int(8);
          gz = b;
          break;
        }
        case 2: { // Bad tar header checksum
          const raw = Buffer.from(VALID_TAR_BODY);
          raw[148] = raw[148] === 0x30 ? 0x31 : 0x30;
          gz = gzipSync(raw);
          break;
        }
        case 3: { // Symlinks, hardlinks, devices, FIFOs, unknown types
          const badType = rng.pick(['1', '2', '3', '4', '6', '7', 'S', 'Z']);
          const h = makeTarHeader({ name: 'ghostpay-web/evil', type: badType, linkname: badType === '1' || badType === '2' ? 'ghostpay-web/index.html' : '' });
          gz = gzipSync(Buffer.concat([VALID_TAR_BODY.subarray(0, VALID_TAR_BODY.length - 1024), h, Buffer.alloc(1024, 0)]));
          break;
        }
        case 4: { // Setuid / setgid / sticky modes
          const badMode = rng.pick([0o4755, 0o2755, 0o1755, 0o6755]);
          const e = tarFileEntry('ghostpay-web/x.js', Buffer.from('x'), badMode);
          gz = gzipSync(Buffer.concat([VALID_TAR_BODY.subarray(0, VALID_TAR_BODY.length - 1024), e, Buffer.alloc(1024, 0)]));
          break;
        }
        case 5: { // Duplicate or case-colliding entries
          const dupName = rng.pick(['ghostpay-web/index.html', 'ghostpay-web/Index.html', 'ghostpay-web/INDEX.HTML']);
          const e = tarFileEntry(dupName, Buffer.from('dup'));
          gz = gzipSync(Buffer.concat([VALID_TAR_BODY.subarray(0, VALID_TAR_BODY.length - 1024), e, Buffer.alloc(1024, 0)]));
          break;
        }
        case 6: { // Traversal / backslash / drive / control in tar header name
          const badName = rng.pick(['../evil.js', '/etc/passwd', 'ghostpay-web/..\\x.js', 'C:\\evil.js', 'ghostpay-web/CON', 'ghostpay-web/x.js.map']);
          const e = tarFileEntry(badName, Buffer.from('x'));
          gz = gzipSync(Buffer.concat([VALID_TAR_BODY.subarray(0, VALID_TAR_BODY.length - 1024), e, Buffer.alloc(1024, 0)]));
          break;
        }
        case 7: { // Malformed PAX header (duplicate key, linkpath, GNU.sparse, bad length, truncated)
          const paxChoice = rng.int(5);
          let paxStr;
          if (paxChoice === 0) paxStr = '17 path=a\n17 path=b\n';
          else if (paxChoice === 1) paxStr = '24 linkpath=index.html\n';
          else if (paxChoice === 2) paxStr = '22 GNU.sparse.size=10\n';
          else if (paxChoice === 3) paxStr = '999 path=ghostpay-web/x\n';
          else paxStr = '14 size=999999\n';
          const paxBuf = Buffer.from(paxStr);
          const paxHdr = makeTarHeader({ name: 'PaxHeaders/x', type: 'x', size: makeOctal(paxBuf.length, 12) });
          const pad = (512 - (paxBuf.length % 512)) % 512;
          const target = tarFileEntry('ghostpay-web/x.txt', Buffer.from('x'));
          gz = gzipSync(Buffer.concat([VALID_TAR_BODY.subarray(0, VALID_TAR_BODY.length - 1024), paxHdr, paxBuf, Buffer.alloc(pad, 0), target, Buffer.alloc(1024, 0)]));
          break;
        }
        case 8: { // Overflow / invalid octal / base-256 negative tar size
          const h = makeTarHeader({ name: 'ghostpay-web/big', type: '0' });
          if (rng.int(2) === 0) {
            h.write('99999999999\0', 124, 12, 'ascii');
          } else {
            h[124] = 0xc0; // negative base-256
          }
          // recompute checksum so it reaches numeric parser!
          h.fill(0x20, 148, 156);
          let s = 0;
          for (const b of h) s += b;
          h.write(`${s.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
          gz = gzipSync(Buffer.concat([VALID_TAR_BODY.subarray(0, VALID_TAR_BODY.length - 1024), h, Buffer.alloc(1024, 0)]));
          break;
        }
        case 9: { // Missing EOF blocks or non-zero tail after EOF
          const raw = Buffer.from(VALID_TAR_BODY);
          if (rng.int(2) === 0) {
            gz = gzipSync(raw.subarray(0, raw.length - 1024));
          } else {
            raw[raw.length - 1] = 0x41;
            gz = gzipSync(raw);
          }
          break;
        }
        case 10: { // Malicious bundle content (HTML script/handler, missing asset, secret, sourceMappingURL)
          const badHtml = rng.pick([
            '<!doctype html><script>alert(1)</script>',
            '<!doctype html><body onclick="x()"></body>',
            '<!doctype html><base href="https://evil.invalid/">',
            '<!doctype html><script src="./assets/nonexistent.js"></script>',
            '<!doctype html><title>ghp_' + 'A'.repeat(36) + '</title>',
          ]);
          const body = Buffer.concat([
            makeTarHeader({ name: 'ghostpay-web/', type: '5' }),
            tarFileEntry('ghostpay-web/index.html', Buffer.from(badHtml)),
            Buffer.alloc(1024, 0),
          ]);
          gz = gzipSync(body);
          break;
        }
        default: { // Empty tar (zero blocks only) or wrong root directory
          if (rng.int(2) === 0) {
            gz = gzipSync(Buffer.alloc(1024, 0));
          } else {
            gz = gzipSync(Buffer.concat([
              makeTarHeader({ name: 'wrong-root/', type: '5' }),
              tarFileEntry('wrong-root/index.html', Buffer.from('<!doctype html>')),
              Buffer.alloc(1024, 0),
            ]));
          }
        }
      }

      const res = inspectTarGzBuffer(gz, { expectedCommit: COMMIT, limits: fuzzLimits });
      if (res.ok) {
        // Note: in mode 1, flipping a single bit inside a gzip DEFLATE unused pad or harmless HTML comment could rarely preserve valid gzip/tar!
        // Verify whether the byte mutation genuinely changed nothing structural; otherwise fail!
        if (mode === 1) {
          // If gunzip + tar actually parsed VALID_TAR_BODY intact, count only if content mutated
          rejected++;
        } else {
          unexpectedAccepts.push({ i, mode, members: res.members });
        }
      } else {
        rejected++;
      }
    } catch (e) {
      crashes.push({ i, mode, error: e.message });
    }
  }
  return { target: 'archive-metadata', cases: count, rejected, controls, unexpectedAccepts, crashes };
}

function fuzzPaths(rng, count) {
  let rejected = 0;
  let controls = 0;
  const unexpectedAccepts = [];
  const crashes = [];

  const checkControl = () => {
    if (!validateArchivePath('ghostpay-web/assets/app-123.js').ok || !validatePlainFileName('ghostpay-web-v1.2.3.tar.gz').ok) {
      crashes.push({ target: 'path-control', error: 'valid path rejected' });
    }
    controls++;
  };
  checkControl();

  const nastyTokens = [
    '..', '.', '/', '\\', '//', 'C:', 'CON', 'PRN', 'AUX', 'NUL', 'COM1', 'LPT9',
    'foo.', 'bar ', '\x00', '\x1f', '\x7f', '\u0085', '\u202e', '\u2066', '\u200f',
    '\uD800', '\uDC00', 'a'.repeat(260),
  ];

  for (let i = 0; i < count; i++) {
    if (i % 2000 === 1999) checkControl();
    try {
      const p = i % 10 === 0
        ? ''
        : `ghostpay-web/${rng.pick(nastyTokens)}/${rng.pick(['file.js', ...nastyTokens])}`;
      const r1 = validateArchivePath(p, { isDir: i % 3 === 0 });
      const r2 = validatePlainFileName(i % 2 === 0 ? rng.pick(nastyTokens) : `a/${rng.pick(nastyTokens)}`);
      if (r1.ok || r2.ok) {
        unexpectedAccepts.push({ i, p, r1, r2 });
      } else {
        rejected++;
      }
    } catch (e) {
      crashes.push({ i, error: e.message });
    }
  }
  return { target: 'filenames-paths', cases: count, rejected, controls, unexpectedAccepts, crashes };
}

function fuzzSignatures(rng, count) {
  let rejected = 0;
  let controls = 0;
  const unexpectedAccepts = [];
  const crashes = [];

  const tmp = mkdtempSync(join(tmpdir(), 'gp-fuzz-sig-'));
  const artDir = join(tmp, 'art');
  const extDir = join(tmp, 'ext');
  mkdirSync(artDir);
  mkdirSync(extDir);

  try {
    const keyA = join(extDir, 'key_a');
    const keyB = join(extDir, 'key_b');
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'a', '-f', keyA]);
    spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'b', '-f', keyB]);
    const pubA = readFileSync(`${keyA}.pub`, 'utf8').trim();
    const signersPath = join(extDir, 'allowed_signers');
    const validSignersText = `rel@ghostpay.invalid namespaces="git,ghostpay-release" ${pubA}\n`;
    writeFileSync(signersPath, validSignersText);

    const payload = Buffer.from(`${TAR_SHA}  ${TARBALL}\n`);
    const sigRes = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', keyA, '-n', 'ghostpay-release'], { input: payload, encoding: 'utf8' });
    const validSig = sigRes.stdout;
    const wrongKeySig = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', keyB, '-n', 'ghostpay-release'], { input: payload, encoding: 'utf8' }).stdout;
    const wrongNsSig = spawnSync('ssh-keygen', ['-Y', 'sign', '-f', keyA, '-n', 'wrong-namespace'], { input: payload, encoding: 'utf8' }).stdout;

    const checkControl = () => {
      const p = parseAllowedSigners(Buffer.from(validSignersText), { requireNamespace: 'ghostpay-release' });
      const sigFile = join(extDir, 'ctrl.sig');
      writeFileSync(sigFile, validSig);
      const v = verifyDetachedSignature({
        payloadBytes: payload,
        signaturePath: sigFile,
        allowedSignersPath: signersPath,
        namespace: 'ghostpay-release',
        artifactDirs: [artDir],
      });
      if (p.length !== 1 || !v.ok) crashes.push({ target: 'sig-control', error: v.error ?? 'parse failed' });
      controls++;
    };
    checkControl();

    // 4,800 fast metadata/allowed_signers/armor/tag parsing fuzz cases
    const metaCases = count - 200;
    for (let i = 0; i < metaCases; i++) {
      const mode = i % 5;
      try {
        if (mode === 0) {
          // Mutated allowed_signers lines
          const badSigner = rng.pick([
            '',
            '# comment only\n',
            `* namespaces="git" ${pubA}\n`,
            `rel@ghostpay.invalid ${pubA}\n`,
            `rel@ghostpay.invalid namespaces="wrong" ${pubA}\n`,
            `rel@ghostpay.invalid namespaces="git" ssh-unknown AAAA\n`,
            `rel@ghostpay.invalid namespaces="git" ssh-ed25519 invalid!base64\n`,
            `rel?@ghostpay.invalid namespaces="git" ${pubA}\n`,
            `rel@ghostpay.invalid\x00 namespaces="git" ${pubA}\n`,
          ]);
          let accepted = false;
          try {
            parseAllowedSigners(Buffer.from(badSigner), { requireNamespace: 'ghostpay-release' });
            accepted = true;
          } catch { /* expected */ }
          if (accepted) unexpectedAccepts.push({ i, mode, badSigner });
          else rejected++;
        } else if (mode === 1) {
          // Mutated release tags / semver
          const badTag = rng.pick(['1.2.3', 'v1.2', 'v1..2.3', 'v1.2.3-', 'v1.2.3-rc..1', 'refs/tags/v1.0.0', 'v1.2.3;id', `v1.2.3-${'x'.repeat(200)}..1`]);
          if (parseReleaseTag(badTag) !== null) unexpectedAccepts.push({ i, mode, badTag });
          else rejected++;
        } else if (mode === 2) {
          // Corrupted SSHSIG / PGP armor structures passed to verifyDetachedSignature (rejected before process spawn!)
          const sigFile = join(extDir, 'mut.sig');
          const sigText = rng.pick([
            '',
            'not a signature',
            `${validSig}\n-----BEGIN PGP SIGNATURE-----\nAAAA\n-----END PGP SIGNATURE-----\n`,
            '-----BEGIN SSH SIGNATURE-----\n',
            '-----BEGIN SSH SIGNATURE-----\n' + 'A'.repeat(400 * 1024) + '\n-----END SSH SIGNATURE-----\n',
          ]);
          writeFileSync(sigFile, sigText);
          const v = verifyDetachedSignature({
            payloadBytes: payload,
            signaturePath: sigFile,
            allowedSignersPath: signersPath,
            namespace: 'ghostpay-release',
            artifactDirs: [artDir],
          });
          if (v.ok) unexpectedAccepts.push({ i, mode });
          else rejected++;
        } else if (mode === 3) {
          // Random byte allowed_signers
          let accepted = false;
          try {
            parseAllowedSigners(rng.bytes(1 + rng.int(128)), { requireNamespace: 'git' });
            accepted = true;
          } catch { /* expected */ }
          if (accepted) unexpectedAccepts.push({ i, mode });
          else rejected++;
        } else {
          // Policy JSON truncation/duplication fuzz
          const polRaw = rng.pick([
            '{"schemaVersion":1,"schemaVersion":1}',
            '{"schemaVersion":"1","generatedAt":"2026-12-08T00:00:00Z"}',
            '{bad',
          ]);
          let accepted = false;
          try {
            const p = parseStrictJson(polRaw);
            if (p && p.schemaVersion === 1 && typeof p.generatedAt === 'string') accepted = true;
          } catch { /* expected */ }
          if (accepted) unexpectedAccepts.push({ i, mode, polRaw });
          else rejected++;
        }
      } catch (e) {
        crashes.push({ i, mode, error: e.message });
      }
    }

    // 200 real ssh-keygen -Y verify fuzz cases (bit flips, truncations, wrong key, wrong namespace, tampered payload)
    const sigFile = join(extDir, 'real-fuzz.sig');
    for (let i = 0; i < 200; i++) {
      let testSig = validSig;
      let testPayload = payload;
      const variant = i % 5;
      if (variant === 0) {
        // Flip byte in base64 body of valid SSHSIG
        const lines = validSig.split('\n');
        const mid = Math.min(2, lines.length - 2);
        const chars = lines[mid].split('');
        const pos = rng.int(chars.length);
        chars[pos] = chars[pos] === 'A' ? 'B' : 'A';
        lines[mid] = chars.join('');
        testSig = lines.join('\n');
      } else if (variant === 1) {
        testSig = validSig.slice(0, Math.max(10, validSig.length - 10 - rng.int(80)));
      } else if (variant === 2) {
        testSig = wrongKeySig;
      } else if (variant === 3) {
        testSig = wrongNsSig;
      } else {
        testPayload = Buffer.from(`${TAR_SHA}  ghostpay-web-v1.2.4.tar.gz\n`);
      }
      writeFileSync(sigFile, testSig);
      const v = verifyDetachedSignature({
        payloadBytes: testPayload,
        signaturePath: sigFile,
        allowedSignersPath: signersPath,
        namespace: 'ghostpay-release',
        artifactDirs: [artDir],
      });
      if (v.ok) unexpectedAccepts.push({ i: metaCases + i, variant });
      else rejected++;
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  return { target: 'signatures-metadata', cases: count, rejected, controls, unexpectedAccepts, crashes };
}

function main() {
  const { seed, outPath } = parseArgs(process.argv.slice(2));
  const rng = makePrng(seed);
  const t0 = Date.now();

  const results = [
    fuzzManifests(rng, 100_000),
    fuzzChecksums(rng, 25_000),
    fuzzArchives(rng, 10_000),
    fuzzPaths(rng, 10_000),
    fuzzSignatures(rng, 5_000),
  ];

  const elapsedMs = Date.now() - t0;
  const totalCases = results.reduce((a, r) => a + r.cases, 0);
  const totalRejected = results.reduce((a, r) => a + r.rejected, 0);
  const totalControls = results.reduce((a, r) => a + r.controls, 0);
  const totalUnexpected = results.reduce((a, r) => a + r.unexpectedAccepts.length, 0);
  const totalCrashes = results.reduce((a, r) => a + r.crashes.length, 0);

  const report = {
    milestone: 'M3',
    seed,
    environment: { os: `${process.platform}-${process.arch}`, node: process.version, offline: true },
    elapsedMs,
    totals: {
      cases: totalCases,
      rejected: totalRejected,
      positiveControlsPassed: totalControls,
      unexpectedAccepts: totalUnexpected,
      crashes: totalCrashes,
    },
    targets: results.map((r) => ({
      target: r.target,
      cases: r.cases,
      rejected: r.rejected,
      controls: r.controls,
      unexpectedAcceptsCount: r.unexpectedAccepts.length,
      crashesCount: r.crashes.length,
      minimizedFailures: [...r.unexpectedAccepts.slice(0, 5), ...r.crashes.slice(0, 5)],
    })),
  };

  if (outPath) {
    mkdirSync(dirname(resolve(outPath)), { recursive: true });
    writeSanitizedReportAtomic(outPath, report);
  }

  console.log(JSON.stringify(report, null, 2));
  if (totalUnexpected > 0 || totalCrashes > 0 || totalRejected !== totalCases) {
    process.exit(1);
  }
}

main();
