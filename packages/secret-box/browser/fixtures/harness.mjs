// Shared harness for the SecretBox native-browser qualification. Runs unchanged in pages and Workers.
// Synthetic bytes only: the "secret" below is derived from a fixed PRNG seed and protects nothing.

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function synth(seed, n = 32) {
  const r = mulberry32(seed);
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const v = Math.floor(r() * 256);
    b[i] = v === 0 ? 1 : v; // no zero bytes, so "all zero" is unambiguous evidence of wiping
  }
  return b;
}

export const SECRET = synth(0x5ec12e7);
/** Different synthetic bytes: must never be reported as the secret (negative control for the detector). */
export const OTHER = synth(0x0bad5eed);
export const WINDOW = 8;

export const fresh = (src = SECRET) => Uint8Array.from(src);
export const bytesEqual = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
export const isZero = (a) => a.length > 0 && a.every((v) => v === 0);
export const hex = (u8) => Array.from(u8, (v) => v.toString(16).padStart(2, '0')).join('');

const b64 = (u8) => btoa(String.fromCharCode(...u8));
const b64url = (s) => s.replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');

function textNeedles(secret) {
  const needles = new Set([b64(secret), b64url(b64(secret)), hex(secret), hex(secret).toUpperCase()]);
  for (let i = 0; i + WINDOW <= secret.length; i++) {
    const w = secret.subarray(i, i + WINDOW);
    needles.add(hex(w));
    needles.add(hex(w).toUpperCase());
    needles.add(Array.from(w).join(','));
    needles.add(Array.from(w).join(', '));
    needles.add(Array.from(w).join(' '));
    needles.add(String.fromCharCode(...w));
    needles.add(Array.from(w, (v, k) => `"${i + k}":${v}`).join(',')); // JSON.stringify(Uint8Array)
    needles.add(Array.from(w, (v) => v.toString(16).padStart(2, '0')).join(':'));
  }
  for (let i = 0; i + 9 <= secret.length; i += 3) needles.add(b64(secret.subarray(i, i + 9)));
  return [...needles];
}

function byteWindows(secret) {
  const byFirst = new Map();
  for (let i = 0; i + WINDOW <= secret.length; i++) {
    const w = secret.slice(i, i + WINDOW);
    const list = byFirst.get(w[0]) ?? [];
    list.push(w);
    byFirst.set(w[0], list);
  }
  return byFirst;
}

/**
 * Deep leak detector. Looks for the secret in any byte buffer, numeric array/array-like, string (hex, base64, decimal
 * list, latin1), Map, Set, Error and own property key reachable from `value`. Never invokes getters.
 * @returns {{ leaked: boolean, paths: string[] }}
 */
export function scan(value, secret = SECRET) {
  const needles = textNeedles(secret);
  const windows = byteWindows(secret);
  const paths = [];
  const seen = new Set();
  const hit = (p) => paths.push(p);

  const checkBytes = (u8, path) => {
    for (let i = 0; i + WINDOW <= u8.length; i++) {
      const cands = windows.get(u8[i]);
      if (cands === undefined) continue;
      for (const w of cands) {
        let ok = true;
        for (let j = 1; j < WINDOW; j++) {
          if (u8[i + j] !== w[j]) {
            ok = false;
            break;
          }
        }
        if (ok) return hit(path + '[bytes]');
      }
    }
  };
  const checkText = (s, path) => {
    for (const n of needles) if (s.includes(n)) return hit(path + '[text]');
  };
  const isByte = (x) => Number.isInteger(x) && x >= 0 && x <= 255;
  // Sliding scan: every maximal run of byte-valued numbers is checked, so [...secret, 300, 'tag'] is still caught.
  const byteRuns = (list, path) => {
    let run = [];
    const flush = () => {
      if (run.length >= WINDOW) checkBytes(Uint8Array.from(run), path);
      run = [];
    };
    for (const x of list) (isByte(x) ? run.push(x) : flush());
    flush();
  };

  // Realm-independent type tags: `instanceof` is false for objects that come from another realm (iframe, vm context).
  const tagOf = (v) => Object.prototype.toString.call(v).slice(8, -1);
  const walk = (v, path, depth) => {
    if (typeof v === 'string') return checkText(v, path);
    if (typeof v !== 'object' || v === null) return;
    if (depth > 24) return hit(`${path}[too-deep: scan gave up]`); // fail loudly, never silently
    if (seen.has(v)) return;
    seen.add(v);
    const tag = tagOf(v);
    if (tag === 'ArrayBuffer' || tag === 'SharedArrayBuffer') {
      return checkBytes(new Uint8Array(v), path);
    }
    if (ArrayBuffer.isView(v)) {
      checkBytes(new Uint8Array(v.buffer, v.byteOffset, v.byteLength), path);
      // typed-array elements are covered by the byte check; fall through for extra own properties only
    } else if (Array.isArray(v)) {
      byteRuns(v, path);
      v.forEach((x, i) => walk(x, `${path}[${i}]`, depth + 1));
    } else if (tag === 'Map') {
      Map.prototype.forEach.call(v, (x, k) => {
        walk(k, `${path}<key>`, depth + 1);
        walk(x, `${path}<value>`, depth + 1);
      });
    } else if (tag === 'Set') {
      Set.prototype.forEach.call(v, (x) => walk(x, `${path}<member>`, depth + 1));
    } else if (tag === 'Error') {
      checkText(`${v.name}\n${v.message}\n${v.stack ?? ''}`, `${path}<error>`);
      if ('cause' in v) walk(v.cause, `${path}.cause`, depth + 1);
    }
    const numeric = [];
    const numericKeys = [];
    for (const key of Reflect.ownKeys(v)) {
      if (ArrayBuffer.isView(v) && typeof key === 'string' && /^\d+$/.test(key)) continue;
      if (Array.isArray(v) && typeof key === 'string' && /^\d+$/.test(key)) continue;
      if (typeof key === 'string') checkText(key, `${path}.<key>`);
      const d = Reflect.getOwnPropertyDescriptor(v, key);
      if (d === undefined || !('value' in d)) continue;
      if (typeof key === 'string' && /^\d+$/.test(key)) numericKeys.push([Number(key), d.value]);
      walk(d.value, `${path}.${String(key)}`, depth + 1);
    }
    numericKeys.sort((a, b) => a[0] - b[0]);
    for (const [, val] of numericKeys) numeric.push(val);
    byteRuns(numeric, `${path}<array-like>`);
  };
  walk(value, '$', 0);
  return { leaked: paths.length > 0, paths };
}

/** Run `fn`; return the SecretBox error code, error name, or undefined if it did not throw. */
export function codeOf(fn) {
  try {
    fn();
    return undefined;
  } catch (e) {
    return e && typeof e === 'object' ? (e.code ?? e.name ?? 'error') : `thrown:${typeof e}`;
  }
}
export async function codeOfAsync(fn) {
  try {
    await fn();
    return undefined;
  } catch (e) {
    return e && typeof e === 'object' ? (e.code ?? e.name ?? 'error') : `thrown:${typeof e}`;
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function sha256Hex(bytes) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}

/** Check recorder. Failure details must never include secret bytes. */
export function recorder() {
  const checks = [];
  const api = {
    checks,
    ok(name, cond, detail) {
      checks.push({ name, ok: cond === true, detail: cond === true ? undefined : String(detail ?? '') });
    },
    eq(name, actual, expected) {
      const ok = Object.is(actual, expected);
      checks.push({ name, ok, detail: ok ? undefined : `expected ${String(expected)}, got ${String(actual)}` });
    },
    clean(name, value) {
      const r = scan(value);
      checks.push({ name, ok: !r.leaked, detail: r.leaked ? `secret found at ${r.paths.join(',')}` : undefined });
    },
    /** Positive control: the detector MUST find the secret here. */
    detects(name, value) {
      const r = scan(value);
      checks.push({ name: `control: ${name}`, ok: r.leaked, detail: r.leaked ? undefined : 'detector missed an exposed synthetic secret' });
    },
  };
  return api;
}
