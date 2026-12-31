/**
 * Typed failure classes. Messages are fixed strings: they never include any part
 * of the (possibly secret, attacker-controlled) input. `path` is only ever a
 * schema-defined field path such as `fiat.minorUnits` or `lineItems[3].description`.
 */
export type InvoiceErrorCode =
  | 'FRAGMENT_FORMAT'
  | 'FRAGMENT_TOO_LARGE'
  | 'BASE64URL'
  | 'UTF8'
  | 'JSON'
  | 'SCHEMA'
  | 'FORBIDDEN_CHARACTER'
  | 'NON_CANONICAL'
  | 'DECRYPT'
  | 'SIGNING'
  | 'RANDOMNESS'
  | 'UNSUPPORTED'
  | 'UNTRUSTED_SIGNER'
  | 'INVALID_SIGNATURE'
  | 'PASSPHRASE_REQUIRED'
  | 'PASSPHRASE_UNEXPECTED'
  | 'PASSPHRASE_POLICY'
  | 'PASSPHRASE'
  | 'MISSING_SIGNATURE'
  | 'NEWER_VERSION'
  | 'VERIFICATION_UNAVAILABLE';

/** Base class of every error thrown by this package. */
export class InvoiceError extends Error {
  public readonly code: InvoiceErrorCode;
  public readonly path: string | undefined;

  public constructor(code: InvoiceErrorCode, message: string, path?: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.path = path;
  }
}

/** Fragment does not start with `#gpi=v1.` or has trailing junk. */
export class FragmentFormatError extends InvoiceError {
  public constructor() {
    super('FRAGMENT_FORMAT', 'invalid invoice fragment format');
  }
}
/** Encoded or decoded size exceeds the 16 KiB limit. */
export class FragmentTooLargeError extends InvoiceError {
  public constructor() {
    super('FRAGMENT_TOO_LARGE', 'invoice fragment exceeds the size limit');
  }
}
/** Not strict, canonical, unpadded base64url. */
export class Base64UrlError extends InvoiceError {
  public constructor() {
    super('BASE64URL', 'invalid base64url encoding');
  }
}
/** Bytes are not well-formed UTF-8. */
export class Utf8Error extends InvoiceError {
  public constructor() {
    super('UTF8', 'invalid UTF-8');
  }
}
/** Syntax error, duplicate key, forbidden key, float/huge number, or nesting too deep. */
export class JsonParseError extends InvoiceError {
  public constructor() {
    super('JSON', 'invalid or unsupported JSON');
  }
}
/** Structure, type, range, length or text-hygiene violation. */
export class SchemaError extends InvoiceError {
  public constructor(path: string, code: InvoiceErrorCode = 'SCHEMA', message = 'invoice schema violation') {
    super(code, message, path);
  }
}
/** Free text contains hidden or control characters; never echoes the input. */
export class ForbiddenCharacterError extends SchemaError {
  public constructor(path: string) {
    super(path, 'FORBIDDEN_CHARACTER', 'invoice text contains a forbidden character');
  }
}
/** Valid content that is not byte-for-byte the canonical serialization. */
export class NonCanonicalError extends InvoiceError {
  public constructor() {
    super('NON_CANONICAL', 'input is not canonically serialized');
  }
}
/** AES-GCM authentication failed (wrong key, tampering, or AAD mismatch). */
export class DecryptionError extends InvoiceError {
  public constructor() {
    super('DECRYPT', 'invoice decryption failed');
  }
}
/** Signing key problem, or refusal to encode an invalidly signed invoice. */
export class SigningError extends InvoiceError {
  public constructor() {
    super('SIGNING', 'invoice signing error');
  }
}
/** No secure random source, or it failed. */
export class RandomnessError extends InvoiceError {
  public constructor() {
    super('RANDOMNESS', 'no secure random source available');
  }
}
/** Unknown version or algorithm. */
export class UnsupportedError extends InvoiceError {
  public constructor() {
    super('UNSUPPORTED', 'unsupported invoice version or algorithm');
  }
}
/** The fragment is passphrase-protected (`A256GCM-PW`) and no passphrase was supplied. Prompt the user. */
export class PassphraseRequiredError extends InvoiceError {
  public constructor() {
    super('PASSPHRASE_REQUIRED', 'invoice passphrase required');
  }
}
/** A passphrase was supplied for a fragment that is not passphrase-protected (possible link substitution). */
export class PassphraseUnexpectedError extends InvoiceError {
  public constructor() {
    super('PASSPHRASE_UNEXPECTED', 'invoice link is not passphrase protected');
  }
}
/** Passphrase is not a well-formed string, is shorter than the minimum, or exceeds the byte cap. */
export class PassphrasePolicyError extends InvoiceError {
  public constructor() {
    super('PASSPHRASE_POLICY', 'invoice passphrase does not meet the policy');
  }
}
/**
 * Wrong passphrase OR tampered passphrase-protected envelope. Deliberately one error with one fixed
 * message: callers cannot tell which part failed (no oracle).
 */
export class WrongPassphraseError extends InvoiceError {
  public constructor() {
    super('PASSPHRASE', 'wrong passphrase or damaged invoice link');
  }
}

/** A valid invoice signature is not from a key pinned by a caller requiring seller authentication. */
export class UntrustedSignerError extends InvoiceError {
  public constructor() {
    super('UNTRUSTED_SIGNER', 'invoice signer is not pinned');
  }
}

/** The signature does not verify when the caller requires a valid signature from a pinned signer. */
export class InvalidSignatureError extends InvoiceError {
  public constructor() {
    super('INVALID_SIGNATURE', 'invoice signature is invalid');
  }
}

/** A signed envelope or body has no `sig` field. Still a schema violation, never an accepted unsigned invoice. */
export class MissingSignatureError extends SchemaError {
  public constructor() {
    super('sig', 'MISSING_SIGNATURE', 'invoice signature is missing');
  }
}
/** A link prefix or invoice `v` later than this package reads. */
export class NewerVersionError extends InvoiceError {
  public constructor() {
    super('NEWER_VERSION', 'invoice uses a newer version');
  }
}
/**
 * Local Web Crypto or key derivation is unavailable, failed to start or was aborted. Nothing was decrypted or
 * judged, so this says nothing about the link or the passphrase.
 */
export class VerificationUnavailableError extends InvoiceError {
  public constructor() {
    super('VERIFICATION_UNAVAILABLE', 'local invoice encryption or decryption is unavailable or was interrupted');
  }
}
