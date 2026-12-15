// Bounded, privacy-preserving diagnostic sanitization and receipt leak checks.
import { homedir } from 'node:os';

const DEFAULT_MAX_CHARS = 240;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/g;
const URL_CREDS_RE = /(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi;
const LOOPBACK_PORT_RE = /(https?:\/\/(?:[^@\s/]+@)?(?:127\.0\.0\.1|localhost|\[::1\])):(\d+)\b/gi;

// Constructed without literal secret signatures so static repo scanners do not flag pattern definitions.
const PEM_RE = new RegExp('-----BEGIN [A-Z0-9 ]*PRIVATE ' + 'KEY-----[\\s\\S]*', 'i');
const PEM_MARKER_RE = new RegExp('-----BEGIN [A-Z0-9 ]*' + 'KEY-----', 'i');
const PRIV_HEX_RE = /0x[0-9a-fA-F]{64}\b/g;
const TOKEN_PATTERNS = [
  new RegExp('ghp' + '_[A-Za-z0-9]{20,}', 'g'),
  new RegExp('github' + '_pat_[A-Za-z0-9_]{20,}', 'g'),
  new RegExp('\\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}', 'g'),
  new RegExp('AKIA' + '[0-9A-Z]{16}', 'g'),
  new RegExp('xox[abprs]-[A-Za-z0-9-]{10,}', 'g'),
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
];

const SENSITIVE_KEYS = new Set([
  'clientkey',
  'secretkey',
  'privatekey',
  'mnemonic',
  'seedphrase',
  'ciphertext',
  'rawproof',
  'bytes',
  'authorization',
  'password',
  'cookie',
  'token',
  'secret',
]);

const INTEGRITY_VALUE_RE = /^sha(?:256|384|512)-[A-Za-z0-9+/=]{43,128}$/;

export function sanitizeEgressOrigin(origin) {
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > 256) {
    return '<invalid-origin>';
  }
  const maskedLoopback = origin.replace(
    /^(https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])):(?:\d+|<ephemeral>)(?:\/.*)?$/i,
    '$1:<ephemeral>',
  );
  if (maskedLoopback.endsWith(':<ephemeral>')) {
    return maskedLoopback.toLowerCase();
  }
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '<disallowed-scheme>';
    return `${u.protocol}//${u.host}`.toLowerCase();
  } catch {
    return '<invalid-origin>';
  }
}

export function sanitizeDiagnostic(input, { repoRoot = '', homeDir = homedir(), maxChars = DEFAULT_MAX_CHARS } = {}) {
  const limit = Number.isSafeInteger(maxChars) && maxChars >= 16 && maxChars <= 2048 ? maxChars : DEFAULT_MAX_CHARS;
  let text;
  if (input instanceof Error) {
    text = input.message || input.name || 'Error';
  } else if (typeof input === 'string') {
    text = input;
  } else if (input === undefined || input === null) {
    return '';
  } else {
    text = String(input);
  }

  // Bound raw input early so pathological megabyte strings do not trigger heavy regex scans.
  if (text.length > 8192) {
    text = `${text.slice(0, 8192)}...`;
  }

  if (repoRoot) text = text.split(repoRoot).join('<repository>');
  if (homeDir) text = text.split(homeDir).join('<home>');
  text = text.replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+/g, '<home>');
  text = text.replace(/[A-Za-z]:\\Users\\[^\\\s"']+/gi, '<home>');
  text = text.replace(URL_CREDS_RE, '$1<redacted>@');
  text = text.replace(LOOPBACK_PORT_RE, '$1:<ephemeral>');
  text = text.replace(PEM_RE, '[REDACTED_KEY]');
  text = text.replace(PEM_MARKER_RE, '[REDACTED_KEY]');
  text = text.replace(PRIV_HEX_RE, '[REDACTED_HEX64]');
  for (const re of TOKEN_PATTERNS) {
    text = text.replace(re, '[REDACTED_TOKEN]');
  }
  text = text.replace(CONTROL_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();

  if (text.length > limit) {
    return `${text.slice(0, limit - 3)}...`;
  }
  return text;
}

function checkStringLeak(key, val, path) {
  if (val.length > 1024) {
    throw new Error(`receipt string at ${path} exceeds 1024 characters (oversized)`);
  }
  if (/\/(?:home|Users)\/[A-Za-z0-9._-]+/.test(val) || /[A-Za-z]:\\Users\\[^\\\s"']+/i.test(val)) {
    throw new Error(`receipt string at ${path} leaks user home directory path`);
  }
  if (PEM_MARKER_RE.test(val)) {
    throw new Error(`receipt string at ${path} contains PEM secret material`);
  }
  if (URL_CREDS_RE.test(val)) {
    URL_CREDS_RE.lastIndex = 0;
    throw new Error(`receipt string at ${path} contains embedded URL credentials`);
  }
  URL_CREDS_RE.lastIndex = 0;
  for (const re of TOKEN_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(val)) {
      re.lastIndex = 0;
      throw new Error(`receipt string at ${path} contains token secret material`);
    }
    re.lastIndex = 0;
  }
  LOOPBACK_PORT_RE.lastIndex = 0;
  if (LOOPBACK_PORT_RE.test(val)) {
    LOOPBACK_PORT_RE.lastIndex = 0;
    throw new Error(`receipt string at ${path} leaks raw ephemeral TCP port`);
  }
  LOOPBACK_PORT_RE.lastIndex = 0;
  // Allow 64-hex hashes only on explicit hash/commit/seed/digest fields, never generic diagnostics.
  const lowerKey = key.toLowerCase();
  const isHashField =
    lowerKey.includes('sha256') ||
    lowerKey.includes('commit') ||
    lowerKey === 'digest' ||
    lowerKey === 'seed' ||
    lowerKey === 'gitcommit';
  if (!isHashField && PRIV_HEX_RE.test(val)) {
    PRIV_HEX_RE.lastIndex = 0;
    throw new Error(`receipt string at ${path} contains 0x-64hex secret material`);
  }
  PRIV_HEX_RE.lastIndex = 0;

  const isIntegrityField = lowerKey === 'integrity' || lowerKey === 'lockintegrity';
  if (isIntegrityField && INTEGRITY_VALUE_RE.test(val)) {
    return;
  }
  for (const token of val.split(/\s+/)) {
    if (token.length > 128) {
      throw new Error(`receipt string at ${path} contains oversized opaque token`);
    }
  }
}

export function assertSanitizedReceipt(obj) {
  const seen = new Set();
  const walk = (val, key, path, depth) => {
    if (depth > 32) {
      throw new Error(`receipt nesting depth exceeded at ${path}`);
    }
    if (val === null || val === undefined) return;
    if (typeof val === 'string') {
      checkStringLeak(key, val, path);
      return;
    }
    if (typeof val === 'number' || typeof val === 'boolean') return;
    if (typeof val !== 'object') {
      throw new Error(`disallowed value type ${typeof val} at ${path}`);
    }
    if (seen.has(val)) {
      throw new Error(`cyclic object in receipt at ${path}`);
    }
    seen.add(val);
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) {
        walk(val[i], key, `${path}[${i}]`, depth + 1);
      }
      seen.delete(val);
      return;
    }
    const keys = Object.keys(val);
    for (const k of keys) {
      const desc = Object.getOwnPropertyDescriptor(val, k);
      if (!desc || !('value' in desc)) {
        throw new Error(`accessor property disallowed at ${path}.${k}`);
      }
      if (SENSITIVE_KEYS.has(k.toLowerCase())) {
        throw new Error(`sensitive key disallowed in receipt: ${path}.${k}`);
      }
      walk(desc.value, k, `${path}.${k}`, depth + 1);
    }
    seen.delete(val);
  };
  walk(obj, 'root', '$', 0);
}
