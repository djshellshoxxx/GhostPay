// Synthetic canary secrets and encoding-aware matching. The audit feeds canaries to the app as if they were real
// secrets (keys, passphrases, memo text, an RPC provider key) and then looks for them everywhere they must not be:
// console output, URLs, network requests, page errors, and storage in plaintext. Values are random per run and exist
// only in this test process; reports name a canary (`spendKey`), never print its value.
import { randomBytes } from 'node:crypto';

/** Fresh canaries. Keys are random 32-byte hex (valid secp256k1 scalars with overwhelming probability). */
export function makeCanaries(rand = randomBytes) {
  const hex32 = () => rand(32).toString('hex');
  const tag = () => rand(6).toString('hex');
  return {
    spendKey: hex32(),
    viewKey: hex32(),
    signKey: hex32(),
    keystorePass: `GPAUDIT-keystore-passphrase-${tag()}`,
    vaultPass: `GPAUDIT-vault-passphrase-${tag()}`,
    invoicePass: `GPAUDIT-invoice-passphrase-${tag()}`,
    memo: `GPAUDIT-memo-${tag()}`,
    itemDesc: `GPAUDIT-item-${tag()}`,
    rpcKey: `GPAUDITrpckey${tag()}`,
    relayerToken: `GPAUDITrelayer${tag()}`,
  };
}

/** Bytes of a string (UTF-8), Buffer or typed array. */
export function bytesOf(v) {
  if (typeof v === 'string') return Buffer.from(v, 'utf8');
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof ArrayBuffer) return Buffer.from(v);
  if (ArrayBuffer.isView(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  return Buffer.from(String(v), 'utf8');
}

const MIN_NEEDLE = 8;

// Base64 of an embedded value depends on its offset modulo 3: use the three alignments and drop the unstable edges.
function base64Needles(buf, urlSafe) {
  const out = [];
  const enc = (b) => b.toString(urlSafe ? 'base64url' : 'base64');
  out.push(enc(buf));
  for (let k = 0; k < 3; k += 1) {
    const s = enc(Buffer.concat([Buffer.alloc(k), buf]));
    const core = s.slice(k === 0 ? 0 : 4, Math.max(0, s.length - 4));
    if (core.length >= MIN_NEEDLE) out.push(core);
  }
  return out;
}

/** Byte needles that reveal `value` in any common encoding. `name` is only used to keep the API symmetrical. */
export function needlesFor(_name, value) {
  const needles = new Map();
  const add = (b) => { const buf = bytesOf(b); if (buf.length >= MIN_NEEDLE) needles.set(buf.toString('latin1'), buf); };
  if (typeof value !== 'string' || value.length < MIN_NEEDLE) return [];
  const utf8 = Buffer.from(value, 'utf8');
  add(utf8);
  add(value.toLowerCase());
  add(value.toUpperCase());
  add(encodeURIComponent(value));
  add(JSON.stringify(value).slice(1, -1));
  add(utf8.toString('hex'));
  for (const s of [...base64Needles(utf8, false), ...base64Needles(utf8, true)]) add(s);
  if (/^[0-9a-fA-F]+$/.test(value) && value.length % 2 === 0) {
    const raw = Buffer.from(value, 'hex');
    add(`0x${value.toLowerCase()}`);
    add(raw);
    for (const s of [...base64Needles(raw, false), ...base64Needles(raw, true)]) add(s);
  }
  return [...needles.values()];
}

const needleCache = new WeakMap();
/** Names of the canaries found in `haystack` (string, Buffer or typed array). */
export function findCanaries(haystack, canaries) {
  const hay = bytesOf(haystack);
  let table = needleCache.get(canaries);
  if (table === undefined) {
    table = Object.entries(canaries).map(([name, value]) => [name, needlesFor(name, value)]);
    needleCache.set(canaries, table);
  }
  return table.filter(([, needles]) => needles.some((n) => hay.includes(n))).map(([name]) => name).sort();
}

/** Shannon entropy in bits per byte (0..8). */
export function entropyBitsPerByte(buf) {
  if (buf.length === 0) return 0;
  const counts = new Array(256).fill(0);
  for (const b of buf) counts[b] += 1;
  let h = 0;
  for (const c of counts) if (c > 0) { const p = c / buf.length; h -= p * Math.log2(p); }
  return h;
}

const printable = (s) => s.length > 0 && !/[\u0000-\u0008\u000e-\u001f�]/.test(s);

/**
 * Describes a stored value without revealing it: kind, length and (for JSON objects) the top-level key names.
 * `ciphertext-like` means high-entropy bytes, directly or as base64/hex text; it is a heuristic, not proof.
 */
export function classifyBytes(buf) {
  const length = buf.length;
  if (length === 0) return { kind: 'empty', length };
  const text = buf.toString('utf8');
  if (printable(text)) {
    const t = text.trim();
    if (/^[\[{]/.test(t)) {
      try {
        const j = JSON.parse(t);
        return { kind: 'json', length, jsonKeys: Array.isArray(j) ? ['(array)'] : Object.keys(j ?? {}).sort() };
      } catch { /* fall through */ }
    }
    if (/^[a-z][a-z0-9+.-]*:\/\/\S+$/i.test(t)) return { kind: 'url', length };
    if (/^(?:[0-9a-fA-F]{2}){32,}$/.test(t) && entropyBitsPerByte(Buffer.from(t, 'hex')) > 6.5) return { kind: 'ciphertext-like', length, encoding: 'hex' };
    if (/^[A-Za-z0-9+/_-]{43,}={0,2}$/.test(t)) {
      const raw = Buffer.from(t, /[-_]/.test(t) ? 'base64url' : 'base64');
      if (raw.length >= 32 && entropyBitsPerByte(raw) > 6.5) return { kind: 'ciphertext-like', length, encoding: 'base64' };
    }
    return { kind: 'text', length };
  }
  return { kind: length >= 32 && entropyBitsPerByte(buf) > 6.5 ? 'ciphertext-like' : 'binary', length };
}

/** Flattens a serialised IndexedDB value (see dumpStoragePage) to bytes for canary matching. */
export function flattenValue(v) {
  const parts = [];
  const walk = (x) => {
    if (x === null || x === undefined) return;
    if (typeof x === 'string') parts.push(Buffer.from(x, 'utf8'), Buffer.from('\u0000'));
    else if (typeof x === 'number' || typeof x === 'boolean') parts.push(Buffer.from(String(x)), Buffer.from('\u0000'));
    else if (Array.isArray(x)) x.forEach(walk);
    else if (typeof x === 'object') {
      if (typeof x.__b64 === 'string') { parts.push(Buffer.from(x.__b64, 'base64'), Buffer.from('\u0000')); return; }
      for (const [k, y] of Object.entries(x)) { parts.push(Buffer.from(k, 'utf8'), Buffer.from('\u0000')); walk(y); }
    }
  };
  walk(v);
  return Buffer.concat(parts);
}

/** Replaces every printable encoding of every canary in `text` with `[canary:name]`. Used before anything is written to disk. */
export function scrubCanaries(text, canaries) {
  let t = String(text);
  for (const [name, value] of Object.entries(canaries)) {
    for (const n of needlesFor(name, value)) {
      const s = n.toString('latin1');
      if (/^[\x20-\x7e]+$/.test(s)) t = t.split(s).join(`[canary:${name}]`);
    }
  }
  return t;
}
