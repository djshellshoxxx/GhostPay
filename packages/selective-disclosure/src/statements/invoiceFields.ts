/**
 * S2 `ghostpay.sd.invoice-fields` v1: salted SHA-256 field commitments, issuer attestation and holder presentation
 * (DESIGN.md section 3). Not zero knowledge: disclosed values are revealed. Experimental and dormant.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { withScope, type SecretBox } from '@ghostpay/secret-box';
import { assertNoSecrets, useSecret } from '../secrets.js';
import { canonicalize, invoiceDigest, validateInvoice, type Invoice, type RandomSource } from '@ghostpay/invoice-schema';
import {
  canonicalBytes,
  hasExactKeys,
  isPlainObject,
  isSafeUint,
  MAX_VALIDITY_SEC,
  parseContext,
  parseHex,
  parsePoint,
  signCompact,
  taggedKeccak,
  taggedSha256,
  toHex,
  verifyCompact,
} from '../encoding.js';
import {
  ENVELOPE_SCHEMA,
  SelectiveDisclosureError,
  type FieldValue,
  type HexString,
  type InvoiceFieldsExpectations,
  type ReasonCode,
  type StatementCheck,
  type StatementContext,
  type StatementModule,
} from '../types.js';

const STATEMENT = 'ghostpay.sd.invoice-fields' as const;
const VERSION = 1;
const METHOD = 'salted-commitment+signature' as const;
const FIELD_TAG = 'GhostPay/sd/invoice-fields/field/v1\0';
const ATTESTATION_TAG = 'GhostPay/sd/invoice-fields/attestation/v1\0';
const PRESENTATION_TAG = 'GhostPay/sd/invoice-fields/presentation/v1\0';
const INVOICE_TAG = 'GhostPay/sd/invoice-fields/invoice/v1\0';

const PATH_RE = /^[a-z][a-zA-Z0-9]{0,31}(?:\.[a-zA-Z][a-zA-Z0-9]{0,31}|\[(?:0|[1-9][0-9]{0,2})\]){0,7}$/;
const MAX_PATH_CHARS = 128;
const MAX_STRING_CHARS = 1024;
const MAX_LEAVES = 120;
const MAX_DIGESTS = 128;
const MAX_DISCLOSURES = 64;
const MAX_REQUIRED_PATHS = 64;

export interface FieldLeaf {
  readonly path: string;
  readonly value: FieldValue;
}

export interface FieldOpening extends FieldLeaf {
  readonly salt: HexString;
}

export interface InvoiceFieldAttestationPayload {
  readonly statement: typeof STATEMENT;
  readonly version: 1;
  readonly issuerPublicKey: HexString;
  readonly holderPublicKey: HexString;
  /** Salted commitment to the invoice signing digest; see {@link invoiceCommitment}. */
  readonly invoiceCommitment: HexString;
  readonly fieldDigests: readonly HexString[];
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface InvoiceFieldAttestation {
  readonly payload: InvoiceFieldAttestationPayload;
  readonly signature: HexString;
}

export function isValidFieldPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= MAX_PATH_CHARS && PATH_RE.test(path);
}

/**
 * C0/C1 controls, soft hyphen, zero-width/invisible, line/para separators, bidi controls, BOM and Unicode tags: the set
 * invoice-schema refuses when it reads an invoice (a line feed is refused here in every field, the memo included). The
 * stricter rule invoice-schema applies only when it issues is deliberately not copied, so an invoice signed earlier can
 * still be attested.
 */
// eslint-disable-next-line no-control-regex
const FORBIDDEN_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/u;

function hasForbiddenChar(s: string): boolean {
  return FORBIDDEN_CHAR_RE.test(s);
}

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
      else return true;
    } else if (c >= 0xdc00 && c <= 0xdfff) return true;
  }
  return false;
}

function isFieldValue(v: unknown): v is FieldValue {
  if (typeof v === 'string') {
    return (
      v.length <= MAX_STRING_CHARS &&
      !hasLoneSurrogate(v) &&
      v.normalize('NFC') === v &&
      !hasForbiddenChar(v)
    );
  }
  return isSafeUint(v) || typeof v === 'boolean' || v === null;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function bad(code: 'BAD_INPUT' | 'BAD_SECRET' | 'RNG_FAILURE' | 'SIGNATURE_INVALID' = 'BAD_INPUT'): never {
  throw new SelectiveDisclosureError(code);
}

/** Flattens a validated invoice into scalar leaves (dot paths, `[i]` indices), sorted by path. */
export function invoiceFieldLeaves(invoice: Invoice): { path: string; value: FieldValue }[] {
  let valid: Invoice;
  try {
    valid = validateInvoice(invoice);
  } catch {
    return bad();
  }
  const out: { path: string; value: FieldValue }[] = [];
  const walk = (v: unknown, path: string): void => {
    if (Array.isArray(v)) {
      (v as unknown[]).forEach((item, i) => walk(item, `${path}[${i}]`));
    } else if (isPlainObject(v)) {
      for (const k of Object.keys(v)) {
        const child = v[k];
        if (child === undefined) continue;
        walk(child, path === '' ? k : `${path}.${k}`);
      }
    } else if (isFieldValue(v)) {
      out.push({ path, value: v });
    } else {
      bad();
    }
  };
  walk(valid, '');
  for (const l of out) if (!isValidFieldPath(l.path)) bad();
  out.sort((a, b) => cmp(a.path, b.path));
  return out;
}

/**
 * sha256(tag || salt32 || invoiceDigest32). The raw invoice digest is never signed into the payload: it is an
 * unsalted hash of the whole invoice, so a verifier who knows every other field could enumerate a hidden
 * low-entropy field against it, and anyone holding the invoice could link every presentation to it.
 */
export function invoiceCommitment(salt: Uint8Array, digest: Uint8Array): Uint8Array {
  return taggedSha256(INVOICE_TAG, salt, digest);
}

/**
 * Holder-side check of an invoice opening (kept by the holder, disclosed only out of band and only by choice)
 * against an attestation's `invoiceCommitment`. Returns false for any malformed input, including an object whose
 * property reads throw (getter or Proxy); it never throws.
 */
export function checkInvoiceCommitment(commitment: unknown, opening: unknown): boolean {
  try {
    const c = parseHex(commitment, 32);
    if (c === undefined || !hasExactKeys(opening, ['salt', 'invoiceDigest'])) return false;
    const salt = parseHex(opening['salt'], 32);
    const digest = parseHex(opening['invoiceDigest'], 32);
    if (salt === undefined || digest === undefined) return false;
    return toHex(invoiceCommitment(salt, digest)) === commitment;
  } catch {
    return false;
  }
}

/** sha256(tag || salt32 || canonical([path, value])). */
export function fieldDigest(salt: Uint8Array, path: string, value: FieldValue): Uint8Array {
  return taggedSha256(FIELD_TAG, salt, canonicalBytes([path, value]));
}

export function attestationDigest(payload: InvoiceFieldAttestationPayload): Uint8Array {
  return taggedKeccak(ATTESTATION_TAG, canonicalBytes(payload));
}

export function presentationDigest(
  attestationDigestBytes: Uint8Array,
  disclosureDigests: readonly HexString[],
  context: StatementContext,
): Uint8Array {
  return taggedKeccak(
    PRESENTATION_TAG,
    canonicalBytes({
      attestationDigest: toHex(attestationDigestBytes),
      disclosureDigests,
      context,
    }),
  );
}

function randomBytes(rng: RandomSource, n: number): Uint8Array {
  const b = new Uint8Array(n);
  try {
    rng.getRandomValues(b);
  } catch {
    return bad('RNG_FAILURE');
  }
  return b;
}

export type CreateAttestationParams = {
  /** Issuer key (32 bytes) in a `SecretBox`; read only inside `use()`, not consumed. */
  readonly issuerSecret: SecretBox;
  readonly holderPublicKey: HexString;
  readonly issuedAt: number;
  readonly expiresAt: number;
} & (
  | { readonly invoice: Invoice; readonly invoiceDigest?: undefined; readonly leaves?: undefined }
  | {
      readonly invoice?: undefined;
      readonly invoiceDigest: HexString;
      readonly leaves: readonly FieldLeaf[];
    }
);

/** Opening of `invoiceCommitment`: blinding secret, kept by the holder like the field openings. */
export interface InvoiceOpening {
  readonly salt: HexString;
  readonly invoiceDigest: HexString;
}

export interface CreatedAttestation {
  readonly attestation: InvoiceFieldAttestation;
  readonly openings: FieldOpening[];
  readonly invoiceOpening: InvoiceOpening;
}

/**
 * INTERNAL test seam, not exported from index.ts: like {@link createInvoiceFieldAttestation} but with a caller
 * supplied `rng` (salts and decoys). Caller-chosen randomness would let a caller predict or replay salts.
 */
export function createInvoiceFieldAttestationWithRng(
  params: CreateAttestationParams & { readonly rng?: RandomSource },
): CreatedAttestation {
  const { rng, ...rest } = params;
  return issueAttestation(rest, rng ?? globalThis.crypto);
}

/** Issues an attestation. Randomness is always the platform CSPRNG; an `rng` or `aux` key is `BAD_INPUT`. */
export function createInvoiceFieldAttestation(params: CreateAttestationParams): CreatedAttestation {
  const raw: unknown = params;
  if (typeof raw !== 'object' || raw === null || 'rng' in raw || 'aux' in raw) return bad();
  return issueAttestation(params, globalThis.crypto);
}

function issueAttestation(params: CreateAttestationParams, rng: RandomSource): CreatedAttestation {
  const {
    invoice,
    invoiceDigest: rawDigest,
    leaves: rawLeaves,
    issuedAt,
    expiresAt,
    holderPublicKey,
    issuerSecret,
  } = params;
  let leaves: FieldLeaf[];
  let digestBytes: Uint8Array;
  if (invoice !== undefined) {
    if (rawDigest !== undefined || rawLeaves !== undefined) return bad();
    try {
      digestBytes = invoiceDigest(invoice);
    } catch {
      return bad();
    }
    leaves = invoiceFieldLeaves(invoice);
  } else {
    const d = parseHex(rawDigest, 32);
    const given: unknown = rawLeaves;
    if (d === undefined || !Array.isArray(given)) return bad();
    digestBytes = d;
    const givenLen = given.length;
    leaves = [];
    for (let i = 0; i < givenLen; i++) {
      if (!Object.hasOwn(given, i)) bad();
      const l: unknown = given[i];
      if (!hasExactKeys(l, ['path', 'value']) || !isValidFieldPath(l.path) || !isFieldValue(l.value)) return bad();
      leaves.push({ path: l.path, value: l.value });
    }
    leaves.sort((a, b) => cmp(a.path, b.path));
    for (let i = 1; i < leaves.length; i++) if ((leaves[i] as FieldLeaf).path === (leaves[i - 1] as FieldLeaf).path) bad();
  }
  if (leaves.length < 1 || leaves.length > MAX_LEAVES) bad();
  if (!isSafeUint(issuedAt) || !isSafeUint(expiresAt)) bad();
  if (!(issuedAt < expiresAt) || expiresAt - issuedAt > MAX_VALIDITY_SEC) bad();
  if (parsePoint(holderPublicKey) === undefined) bad();

  const issuerPub = useSecret(issuerSecret, (k) => {
    try {
      return secp256k1.getPublicKey(k, true);
    } catch {
      return bad('BAD_SECRET');
    }
  });

  const openings: FieldOpening[] = [];
  const digests = new Set<string>();
  const salts = new Set<string>();
  let invoiceOpening: InvoiceOpening | undefined;
  let commitmentHex: HexString | undefined;
  // Salt/decoy buffers are blinding secrets until disclosed: tracked and wiped on every path.
  withScope((scope) => {
    for (const leaf of leaves) {
      const salt = scope.track(randomBytes(rng, 32));
      const saltHex = toHex(salt);
      if (salts.has(saltHex)) bad('RNG_FAILURE');
      salts.add(saltHex);
      const d = toHex(fieldDigest(salt, leaf.path, leaf.value));
      if (digests.has(d)) bad('RNG_FAILURE');
      digests.add(d);
      openings.push({ salt: saltHex, path: leaf.path, value: leaf.value });
    }
    const total = Math.ceil(leaves.length / 8) * 8;
    let guard = 0;
    while (digests.size < total) {
      if (++guard > 1000) bad('RNG_FAILURE');
      const decoy = toHex(scope.track(randomBytes(rng, 32)));
      // A repeated decoy, or one equal to a salt or a field digest, means the RNG is broken: never mask it.
      if (digests.has(decoy) || salts.has(decoy)) bad('RNG_FAILURE');
      digests.add(decoy);
    }
    const invoiceSalt = scope.track(randomBytes(rng, 32));
    const invoiceSaltHex = toHex(invoiceSalt);
    if (salts.has(invoiceSaltHex) || digests.has(invoiceSaltHex)) bad('RNG_FAILURE');
    commitmentHex = toHex(invoiceCommitment(invoiceSalt, digestBytes));
    invoiceOpening = { salt: invoiceSaltHex, invoiceDigest: toHex(digestBytes) };
  });
  if (invoiceOpening === undefined || commitmentHex === undefined) return bad('RNG_FAILURE');
  const fieldDigests = [...digests].sort(cmp) as HexString[];

  const payload: InvoiceFieldAttestationPayload = {
    statement: STATEMENT,
    version: VERSION,
    issuerPublicKey: toHex(issuerPub),
    holderPublicKey,
    invoiceCommitment: commitmentHex,
    fieldDigests,
    issuedAt,
    expiresAt,
  };
  const signature = toHex(useSecret(issuerSecret, (k) => signCompact(attestationDigest(payload), k)));
  const out = { attestation: { payload, signature }, openings, invoiceOpening };
  assertNoSecrets(out);
  return out;
}

export interface PresentParams {
  readonly attestation: InvoiceFieldAttestation;
  readonly openings: readonly FieldOpening[];
  readonly select: readonly string[];
  /** Holder key (32 bytes) in a `SecretBox`; read only inside `use()`, not consumed. */
  readonly holderSecret: SecretBox;
  readonly context: StatementContext;
}

/** Returns the serialized (canonical JSON) envelope text. Only ever throws SelectiveDisclosureError. */
export function presentInvoiceFields(params: PresentParams): string {
  try {
    return presentInner(params);
  } catch (e) {
    if (e instanceof SelectiveDisclosureError) throw e;
    return bad();
  }
}

function presentInner(params: PresentParams): string {
  const { attestation, openings, select, holderSecret, context } = params;
  if (!Array.isArray(select) || select.length < 1 || select.length > MAX_DISCLOSURES) bad();
  const ctx = parseContext(context);
  if (ctx === undefined) bad();
  if (!hasExactKeys(attestation, ['payload', 'signature'])) bad();
  const rawPayload = attestation.payload;
  const rawSignature = attestation.signature;
  if (!isPlainObject(rawPayload) || !Array.isArray(rawPayload.fieldDigests)) bad();
  const digestLen = rawPayload.fieldDigests.length;
  const snapFieldDigests: HexString[] = [];
  for (let i = 0; i < digestLen; i++) {
    if (!Object.hasOwn(rawPayload.fieldDigests, i)) bad();
    snapFieldDigests.push(rawPayload.fieldDigests[i] as HexString);
  }
  const snapPayload: InvoiceFieldAttestationPayload = {
    statement: rawPayload.statement,
    version: rawPayload.version,
    issuerPublicKey: rawPayload.issuerPublicKey,
    holderPublicKey: rawPayload.holderPublicKey,
    invoiceCommitment: rawPayload.invoiceCommitment,
    fieldDigests: snapFieldDigests,
    issuedAt: rawPayload.issuedAt,
    expiresAt: rawPayload.expiresAt,
  };
  const snapAttestation: InvoiceFieldAttestation = { payload: snapPayload, signature: rawSignature };
  const holderPub = parseHex(snapPayload.holderPublicKey, 33);
  const issuerPub = parseHex(snapPayload.issuerPublicKey, 33);
  const issuerSig = parseHex(rawSignature, 64);
  if (issuerPub === undefined || issuerSig === undefined) bad();
  const derived = useSecret(holderSecret, (k) => {
    try {
      return secp256k1.getPublicKey(k, true);
    } catch {
      return bad('BAD_SECRET');
    }
  });
  if (holderPub === undefined || toHex(derived) !== snapPayload.holderPublicKey) bad('BAD_SECRET');

  // The holder never signs over an attestation whose issuer signature does not verify.
  const attDigest = attestationDigest(snapPayload);
  if (!verifyCompact(issuerSig, attDigest, issuerPub)) bad('SIGNATURE_INVALID');

  if (!Array.isArray(openings)) bad();
  const openLen = openings.length;
  const byPath = new Map<string, FieldOpening>();
  for (let i = 0; i < openLen; i++) {
    if (!Object.hasOwn(openings, i)) bad();
    const o = openings[i] as FieldOpening;
    if (typeof o !== 'object' || o === null) bad();
    const path = o.path;
    const salt = o.salt;
    const value = o.value;
    if (typeof path !== 'string' || byPath.has(path)) bad();
    byPath.set(path, { salt, path, value });
  }
  const selectLen = select.length;
  const selectCopy: string[] = [];
  for (let i = 0; i < selectLen; i++) {
    if (!Object.hasOwn(select, i)) bad();
    selectCopy.push(select[i] as string);
  }
  const paths: string[] = [...new Set<string>(selectCopy)].sort(cmp);
  if (paths.length !== selectCopy.length) bad();
  const disclosures = paths.map((p) => {
    const o = byPath.get(p);
    if (o === undefined) return bad();
    return { salt: o.salt, path: o.path, value: o.value };
  });
  const digests = disclosures.map((d) => {
    const salt = parseHex(d.salt, 32);
    if (salt === undefined) return bad();
    const h = toHex(fieldDigest(salt, d.path, d.value));
    if (!snapFieldDigests.includes(h)) bad();
    return h;
  });
  const digest = presentationDigest(attDigest, digests, ctx);
  const holderSignature = toHex(useSecret(holderSecret, (k) => signCompact(digest, k)));
  const out = {
    schema: ENVELOPE_SCHEMA,
    statement: STATEMENT,
    version: VERSION,
    method: METHOD,
    body: { attestation: snapAttestation, disclosures, context: ctx, holderSignature },
  };
  assertNoSecrets(out);
  return canonicalize(out);
}

const invalid = (reason: ReasonCode): StatementCheck => ({ ok: false, status: 'invalid', reason });

function validExpectations(e: unknown): e is InvoiceFieldsExpectations {
  if (!isPlainObject(e)) return false;
  const keys = Object.keys(e);
  if (keys.some((k) => k !== 'issuerPublicKey' && k !== 'requiredPaths')) return false;
  if (parsePoint(e['issuerPublicKey']) === undefined) return false;
  const req = e['requiredPaths'];
  if (req === undefined) return true;
  if (!Array.isArray(req)) return false;
  const len = req.length;
  if (len > MAX_REQUIRED_PATHS) return false;
  for (let i = 0; i < len; i++) {
    if (!Object.hasOwn(req, i) || !isValidFieldPath(req[i])) return false;
  }
  return true;
}

function strictlyAscending(list: readonly string[]): boolean {
  for (let i = 1; i < list.length; i++) if (!((list[i - 1] as string) < (list[i] as string))) return false;
  return true;
}

function check(body: unknown, expectations: InvoiceFieldsExpectations): StatementCheck {
  try {
    return checkInner(body, expectations);
  } catch {
    return invalid('BODY_SCHEMA');
  }
}

function checkInner(body: unknown, expectations: InvoiceFieldsExpectations): StatementCheck {
  // --- body schema (strict) ---
  if (!hasExactKeys(body, ['attestation', 'disclosures', 'context', 'holderSignature'])) return invalid('BODY_SCHEMA');
  const att = body['attestation'];
  if (!hasExactKeys(att, ['payload', 'signature'])) return invalid('BODY_SCHEMA');
  const p = att['payload'];
  if (
    !hasExactKeys(p, [
      'statement',
      'version',
      'issuerPublicKey',
      'holderPublicKey',
      'invoiceCommitment',
      'fieldDigests',
      'issuedAt',
      'expiresAt',
    ])
  )
    return invalid('BODY_SCHEMA');
  if (p['statement'] !== STATEMENT || p['version'] !== VERSION) return invalid('BODY_SCHEMA');
  const issuerKey = parseHex(p['issuerPublicKey'], 33);
  const holderKey = parseHex(p['holderPublicKey'], 33);
  const invCommitment = parseHex(p['invoiceCommitment'], 32);
  const issuerSig = parseHex(att['signature'], 64);
  const holderSig = parseHex(body['holderSignature'], 64);
  if (!issuerKey || !holderKey || !invCommitment || !issuerSig || !holderSig) return invalid('BODY_SCHEMA');
  const issuedAt = p['issuedAt'];
  const expiresAt = p['expiresAt'];
  if (!isSafeUint(issuedAt) || !isSafeUint(expiresAt)) return invalid('BODY_SCHEMA');
  if (!(issuedAt < expiresAt) || expiresAt - issuedAt > MAX_VALIDITY_SEC) return invalid('BODY_SCHEMA');
  const fd = p['fieldDigests'];
  if (!Array.isArray(fd) || fd.length < 1 || fd.length > MAX_DIGESTS) return invalid('BODY_SCHEMA');
  if (!fd.every((d) => parseHex(d, 32) !== undefined)) return invalid('BODY_SCHEMA');
  if (!strictlyAscending(fd as string[])) return invalid('BODY_SCHEMA');
  const fieldDigests = fd as HexString[];
  const ds = body['disclosures'];
  if (!Array.isArray(ds) || ds.length < 1 || ds.length > MAX_DISCLOSURES) return invalid('BODY_SCHEMA');
  const disclosures: { salt: Uint8Array; path: string; value: FieldValue }[] = [];
  for (const d of ds as unknown[]) {
    if (!hasExactKeys(d, ['salt', 'path', 'value'])) return invalid('BODY_SCHEMA');
    const salt = parseHex(d['salt'], 32);
    if (!salt || !isValidFieldPath(d['path']) || !isFieldValue(d['value'])) return invalid('BODY_SCHEMA');
    disclosures.push({ salt, path: d['path'], value: d['value'] });
  }
  if (!strictlyAscending(disclosures.map((d) => d.path))) return invalid('BODY_SCHEMA');
  const context = parseContext(body['context']);
  if (context === undefined) return invalid('BODY_SCHEMA');

  // --- expectations ---
  if (!validExpectations(expectations)) return invalid('BAD_CONTEXT');

  // --- keys and signatures ---
  const issuerPoint = parsePoint(p['issuerPublicKey']);
  const holderPoint = parsePoint(p['holderPublicKey']);
  if (issuerPoint === undefined || holderPoint === undefined) return invalid('BAD_POINT');
  const payload = p as unknown as InvoiceFieldAttestationPayload;
  const attDigest = attestationDigest(payload);
  if (!verifyCompact(issuerSig, attDigest, issuerKey)) return invalid('SIGNATURE_INVALID');
  // --- pin: only a genuinely signed attestation is compared with the pinned issuer ---
  if (p['issuerPublicKey'] !== expectations.issuerPublicKey) return invalid('PIN_MISMATCH');

  const known = new Set<string>(fieldDigests);
  const disclosureDigests: HexString[] = [];
  for (const d of disclosures) {
    const h = toHex(fieldDigest(d.salt, d.path, d.value));
    if (!known.has(h)) return invalid('COMMITMENT_MISMATCH');
    disclosureDigests.push(h);
  }
  const pres = presentationDigest(attDigest, disclosureDigests, context);
  if (!verifyCompact(holderSig, pres, holderKey)) return invalid('SIGNATURE_INVALID');

  const disclosedPaths = new Set(disclosures.map((d) => d.path));
  for (const req of expectations.requiredPaths ?? []) {
    if (!disclosedPaths.has(req)) return invalid('MISSING_REQUIRED_FIELD');
  }

  return {
    ok: true,
    context,
    established: ['issuer-attested-fields', 'holder-presentation-binding', 'audience-challenge-binding'],
    notBeforeSec: issuedAt,
    notAfterSec: expiresAt,
    disclosed: {
      statement: STATEMENT,
      issuerPublicKey: p['issuerPublicKey'],
      holderPublicKey: p['holderPublicKey'] as HexString,
      invoiceCommitment: p['invoiceCommitment'] as HexString,
      fields: disclosures.map((d) => ({ path: d.path, value: d.value })),
    },
  };
}

export const invoiceFieldsStatement: StatementModule<typeof STATEMENT> = {
  id: STATEMENT,
  version: VERSION,
  method: METHOD,
  maxEnvelopeChars: 65_536,
  notEstablished: [
    'invoice-paid',
    'invoice-valid-or-unexpired',
    'invoice-correspondence',
    'real-world-identity',
    'undisclosed-field-values',
    'absence-of-other-fields',
    'completeness',
  ],
  validateExpectations: validExpectations,
  check,
};
