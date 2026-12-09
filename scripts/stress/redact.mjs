import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SECRET_FIELD = '(?:password|passphrase|private[_ -]?key|secret|keystore|mnemonic|seed(?:[_ -]?phrase)?|token|api[_ -]?key|authorization)s?';
const SECRET_PATTERNS = [
  /0x[a-f\d]{40,}/gi,
  /\b[a-f\d]{64,}\b/gi,
  /\b[A-Za-z0-9_-]{64,}\b/g,
  // `name=value`, `name: value` and JSON/JS object members whose key is quoted: "password": "x".
  new RegExp(`(["']?${SECRET_FIELD}["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^,;]+)`, 'gi'),
  /(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
];
const SECRET_ENV_NAME = /(?:PASSWORD|PASSPHRASE|SECRET|TOKEN|API[_-]?KEY|PRIVATE[_-]?KEY|CREDENTIAL|AUTHORIZATION|MNEMONIC)/i;
const MIN_SECRET_ENV_LENGTH = 8;
const MAX_SECRET_ENV_LENGTH = 4_096;

/**
 * Where paths and environment secrets come from when scrubbing evidence. The default of `redactDiagnostics` scrubs
 * neither, so a recorded browser executable path stays comparable; evidence writers pass this context explicitly.
 */
export function diagnosticContext({ env = process.env, home = homedir(), root = REPO_ROOT } = {}) {
  return { env, home, root };
}

function scrubEnvironment(text, env) {
  if (!env || typeof env !== 'object') return text;
  const values = new Set();
  for (const [name, value] of Object.entries(env)) {
    if (SECRET_ENV_NAME.test(name) && typeof value === 'string'
      && value.length >= MIN_SECRET_ENV_LENGTH && value.length <= MAX_SECRET_ENV_LENGTH) values.add(value);
  }
  let output = text;
  for (const value of [...values].sort((left, right) => right.length - left.length)) {
    if (output.includes(value)) output = output.split(value).join('[redacted]');
  }
  return output;
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function scrubPaths(text, { home, root } = {}) {
  let output = text;
  for (const [base, label] of [[root, '<repo>'], [home, '~']]) {
    if (typeof base !== 'string' || !isAbsolute(base)) continue;
    const trimmed = base.replace(/[\\/]+$/, '');
    if (trimmed.length < 2) continue;
    output = output.replace(new RegExp(`(?<![\\w.-])${escapeRegExp(trimmed)}(?![\\w-])`, 'g'), label);
  }
  return output;
}

export function redactDiagnostics(value, limit = 1_000, context = {}) {
  let text;
  try { text = String(value ?? ''); } catch { text = '[unprintable]'; }
  text = scrubPaths(scrubEnvironment(text, context?.env), context ?? {});
  text = text.replace(/[\r\n\t]+/g, ' ');
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (_match, prefix) => typeof prefix === 'string' ? `${prefix}[redacted]` : '[redacted]');
  }
  return text.slice(0, Number.isSafeInteger(limit) && limit >= 0 ? limit : 1_000);
}
