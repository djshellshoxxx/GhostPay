/**
 * Descriptor-bound secret loading shared by the GhostPay relay services (apps/relayer, packages/pool-relayer).
 * Node-only: import it from `@ghostpay/relayer-guard/secrets`, never from browser code.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

/** Environment view. */
export type Env = Readonly<Record<string, string | undefined>>;

/** Startup failure; messages name variables only, never values. */
export class ConfigError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Where a secret comes from. */
export interface SecretSource {
  /** Env var holding a FILE PATH (preferred). */
  readonly fileVar: string;
  /** Env var holding the VALUE directly. */
  readonly valueVar: string;
  /** Allowed byte length range of the decoded secret. */
  readonly minBytes: number;
  readonly maxBytes: number;
}

const MAX_SECRET_BYTES = 4096;
const MAX_VAR_NAME_LENGTH = 128;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const HEX_RE = /^(?:[0-9a-fA-F]{2})+$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !ArrayBuffer.isView(value);
}

function ownProp(obj: object, key: string): unknown {
  return Object.hasOwn(obj, key) ? (obj as Readonly<Record<string, unknown>>)[key] : undefined;
}

interface ValidatedSource {
  readonly fileVar: string;
  readonly valueVar: string;
  readonly minBytes: number;
  readonly maxBytes: number;
}

function readSecretConfig(src: SecretSource): ValidatedSource {
  let fileVar: unknown;
  let valueVar: unknown;
  let minBytes: unknown;
  let maxBytes: unknown;
  try {
    if (!isPlainRecord(src)) throw new ConfigError('invalid secret source');
    fileVar = ownProp(src, 'fileVar');
    valueVar = ownProp(src, 'valueVar');
    minBytes = ownProp(src, 'minBytes');
    maxBytes = ownProp(src, 'maxBytes');
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError('invalid secret source');
  }
  if (
    typeof fileVar !== 'string' ||
    fileVar.length === 0 ||
    fileVar.length > MAX_VAR_NAME_LENGTH ||
    fileVar.trim().length === 0 ||
    fileVar.includes('\0') ||
    FORBIDDEN_KEYS.has(fileVar) ||
    typeof valueVar !== 'string' ||
    valueVar.length === 0 ||
    valueVar.length > MAX_VAR_NAME_LENGTH ||
    valueVar.trim().length === 0 ||
    valueVar.includes('\0') ||
    FORBIDDEN_KEYS.has(valueVar) ||
    typeof minBytes !== 'number' ||
    !Number.isInteger(minBytes) ||
    minBytes < 0 ||
    minBytes > MAX_SECRET_BYTES ||
    typeof maxBytes !== 'number' ||
    !Number.isInteger(maxBytes) ||
    maxBytes < minBytes ||
    maxBytes > MAX_SECRET_BYTES
  ) {
    throw new ConfigError('invalid secret source');
  }
  return { fileVar, valueVar, minBytes, maxBytes };
}

function loadSecretInternal(env: Env, src: SecretSource, optional: boolean): Uint8Array | undefined {
  const cfg = readSecretConfig(src);
  let rawPath: unknown;
  let rawDirect: unknown;
  try {
    if (!isPlainRecord(env)) throw new ConfigError('invalid environment');
    rawPath = ownProp(env, cfg.fileVar);
    rawDirect = ownProp(env, cfg.valueVar);
  } catch (e) {
    if (e instanceof ConfigError) throw e;
    throw new ConfigError('invalid environment');
  }
  if (rawPath !== undefined && typeof rawPath !== 'string') {
    throw new ConfigError(`${cfg.fileVar}: invalid secret path`);
  }
  if (rawDirect !== undefined && typeof rawDirect !== 'string') {
    throw new ConfigError(`${cfg.valueVar}: invalid secret format`);
  }
  const hasPath = rawPath !== undefined && rawPath !== '';
  const hasDirect = rawDirect !== undefined && rawDirect !== '';
  if (hasPath && hasDirect) {
    throw new ConfigError(`set only one of ${cfg.fileVar} and ${cfg.valueVar}`);
  }
  if (!hasPath && !hasDirect) {
    if (optional) return undefined;
    throw new ConfigError(`${cfg.fileVar} or ${cfg.valueVar} is required`);
  }

  let text: string;
  if (hasPath) {
    const path = rawPath as string;
    if (path.includes('\0')) {
      throw new ConfigError(`${cfg.fileVar}: invalid secret path`);
    }
    let fd: number | undefined;
    const bytes = Buffer.alloc(MAX_SECRET_BYTES + 1);
    try {
      // NOFOLLOW refuses leaf symlinks atomically; NONBLOCK prevents a swapped FIFO from hanging startup.
      const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
      fd = openSync(path, flags);
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_SECRET_BYTES) {
        throw new ConfigError(`${cfg.fileVar}: not a regular small file`);
      }
      if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
        throw new ConfigError(`${cfg.fileVar}: file mode must not allow group/world access (chmod 600)`);
      }
      const uid = process.getuid?.();
      if (process.platform !== 'win32' && uid !== undefined && st.uid !== uid && st.uid !== 0) {
        throw new ConfigError(`${cfg.fileVar}: file must be owned by the service user or root`);
      }
      // Check actual bytes too: a regular file may grow after fstat. Never read an unbounded file.
      let size = 0;
      while (size < bytes.length) {
        const n = readSync(fd, bytes, size, bytes.length - size, null);
        if (n === 0) break;
        size += n;
      }
      if (size > MAX_SECRET_BYTES) throw new ConfigError(`${cfg.fileVar}: not a regular small file`);
      text = bytes.subarray(0, size).toString('utf8');
    } catch (e) {
      if (e instanceof ConfigError) throw e;
      throw new ConfigError(`${cfg.fileVar}: file not readable`);
    } finally {
      bytes.fill(0);
      if (fd !== undefined) closeSync(fd);
    }
  } else {
    let nodeEnv: unknown;
    let allowSecretEnv: unknown;
    try {
      nodeEnv = ownProp(env, 'NODE_ENV');
      allowSecretEnv = ownProp(env, 'ALLOW_SECRET_ENV');
    } catch {
      throw new ConfigError('invalid environment');
    }
    if (
      (nodeEnv !== undefined && typeof nodeEnv !== 'string') ||
      (allowSecretEnv !== undefined && typeof allowSecretEnv !== 'string')
    ) {
      throw new ConfigError(`${cfg.valueVar}: invalid environment`);
    }
    if (nodeEnv === 'production' && allowSecretEnv !== '1') {
      throw new ConfigError(`${cfg.valueVar}: secrets in environment variables are refused in production (use ${cfg.fileVar})`);
    }
    const direct = rawDirect as string;
    if (direct.length > cfg.maxBytes * 2 + 256) {
      throw new ConfigError(`${cfg.valueVar}: invalid secret format`);
    }
    text = direct;
  }

  const sourceVar = hasPath ? cfg.fileVar : cfg.valueVar;
  const trimmed = text.trim();
  const hex = trimmed.startsWith('0x') ? trimmed.slice(2) : trimmed;
  if (
    hex.length === 0 ||
    (hex.length & 1) !== 0 ||
    hex.length / 2 < cfg.minBytes ||
    hex.length / 2 > cfg.maxBytes ||
    !HEX_RE.test(hex)
  ) {
    throw new ConfigError(`${sourceVar}: invalid secret format`);
  }
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

/**
 * Loads a hex secret from a file (path in `fileVar`) or an env value.
 *
 * @remarks The file must be a regular file whose mode has no group/world bits (`chmod 600`); otherwise
 * startup is refused, as is a symlink or a file owned by neither the service user nor root. On Windows
 * (no POSIX modes) these checks are skipped. Metadata and bounded reads use the same descriptor;
 * replacing the pathname cannot substitute unchecked bytes. Production secrets in environment variables require
 * `ALLOW_SECRET_ENV=1`. Contents are never included in error messages or logs.
 *
 * @param env Environment.
 * @param src Source description.
 * @returns Decoded bytes.
 * @throws {ConfigError} when missing, both set, unreadable, malformed or too permissive.
 */
export function loadSecret(env: Env, src: SecretSource): Uint8Array {
  return loadSecretInternal(env, src, false) as Uint8Array;
}

/** Loads an optional secret (absent when neither variable is set). */
export function loadOptionalSecret(env: Env, src: SecretSource): Uint8Array | undefined {
  return loadSecretInternal(env, src, true);
}
