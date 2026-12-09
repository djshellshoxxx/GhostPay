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
 * Only secret-named environment entries are kept, as a snapshot taken here.
 */
export function diagnosticContext({ env = process.env, home = homedir(), root = REPO_ROOT } = {}) {
  const secrets = {};
  for (const [name, value] of Object.entries(env ?? {})) if (SECRET_ENV_NAME.test(name)) secrets[name] = value;
  return { env: secrets, home, root };
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Compiled once per context object: constructing regular expressions per line made scrubbing 250x slower. */
const COMPILED = new WeakMap();
function compile(context) {
  const cached = COMPILED.get(context);
  if (cached) return cached;
  const values = new Set();
  const env = context.env;
  if (env && typeof env === 'object') {
    for (const [name, value] of Object.entries(env)) {
      if (SECRET_ENV_NAME.test(name) && typeof value === 'string'
        && value.length >= MIN_SECRET_ENV_LENGTH && value.length <= MAX_SECRET_ENV_LENGTH) values.add(value);
    }
  }
  const paths = [];
  for (const [base, label] of [[context.root, '<repo>'], [context.home, '~']]) {
    if (typeof base !== 'string' || !isAbsolute(base)) continue;
    const trimmed = base.replace(/[\\/]+$/, '');
    if (trimmed.length < 2) continue;
    paths.push([new RegExp(`(?<![\\w.-])${escapeRegExp(trimmed)}(?![\\w-])`, 'g'), label]);
  }
  const compiled = { secrets: [...values].sort((left, right) => right.length - left.length), paths };
  COMPILED.set(context, compiled);
  return compiled;
}

function scrubContext(text, context) {
  if (context === null || typeof context !== 'object') return text;
  const { secrets, paths } = compile(context);
  let output = text;
  for (const value of secrets) if (output.includes(value)) output = output.split(value).join('[redacted]');
  for (const [pattern, label] of paths) output = output.replace(pattern, label);
  return output;
}

export function redactDiagnostics(value, limit = 1_000, context) {
  let text;
  try { text = String(value ?? ''); } catch { text = '[unprintable]'; }
  text = scrubContext(text, context);
  text = text.replace(/[\r\n\t]+/g, ' ');
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, (_match, prefix) => typeof prefix === 'string' ? `${prefix}[redacted]` : '[redacted]');
  }
  return text.slice(0, Number.isSafeInteger(limit) && limit >= 0 ? limit : 1_000);
}
