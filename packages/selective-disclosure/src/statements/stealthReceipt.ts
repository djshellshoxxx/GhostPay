/**
 * S1 `ghostpay.sd.stealth-receipt` v1 (sigma-dleq+signature). Normative: docs/DESIGN.md section 3 (S1).
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE } from '@noble/curves/utils.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { canonicalize } from '@ghostpay/invoice-schema';
import { withScope, type SecretBox } from '@ghostpay/secret-box';
import { assertNoSecrets, useSecret } from '../secrets.js';
import { normalizeStealthAddress, type ReceiptIssuanceRegistry } from '../exportGuard.js';
import { proveDleq, verifyDleq } from '../dleq.js';
import {
  addressOf,
  canonicalBytes,
  CURVE_ORDER,
  eip191Digest,
  hasExactKeys,
  isPlainObject,
  parseContext,
  parseHex,
  parsePoint,
  personalMessage,
  recoverEip191Address,
  signEip191,
  taggedSha256,
  toHex,
} from '../encoding.js';
import {
  ENVELOPE_SCHEMA,
  SelectiveDisclosureError,
  type AnnouncementEvidence,
  type Claim,
  type EvidenceOutcome,
  type HexString,
  type NonClaim,
  type StatementContext,
  type StatementModule,
  type StealthReceiptExpectations,
} from '../types.js';

export const STEALTH_RECEIPT_ID = 'ghostpay.sd.stealth-receipt' as const;
const VERSION = 1;
const METHOD = 'sigma-dleq+signature' as const;
const FACTS_TAG = 'GhostPay/sd/stealth-receipt/facts/v1\0';
const DEFAULT_EVIDENCE_TIMEOUT_MS = 10_000;
const MAX_EVIDENCE_TIMEOUT_MS = 60_000;
const MAX_APPROVED = 16;
const META_HEX_RE = /^0x(?:[0-9a-f]{2})*$/;
const G = secp256k1.Point.BASE;

export interface StealthReceiptFacts {
  readonly chainId: number;
  readonly txHash: HexString;
  readonly logIndex: number;
  readonly stealthAddress: HexString;
  readonly ephemeralPublicKey: HexString;
  readonly payee: { readonly spendingPublicKey: HexString; readonly viewingPublicKey: HexString };
  readonly sharedSecret: HexString;
}

export function computeFactsDigest(facts: StealthReceiptFacts): Uint8Array {
  return taggedSha256(FACTS_TAG, canonicalBytes(facts));
}

function signaturePayload(
  facts: StealthReceiptFacts,
  c: HexString,
  s: HexString,
  context: StatementContext,
): unknown {
  return {
    statement: STEALTH_RECEIPT_ID,
    version: VERSION,
    chainId: facts.chainId,
    factsDigest: toHex(computeFactsDigest(facts)),
    dleq: { c, s },
    context,
  };
}

function controlDigest(payload: unknown): Uint8Array {
  return eip191Digest(personalMessage(STEALTH_RECEIPT_ID, VERSION, payload));
}

/** h = int(keccak256(S33)) mod n; undefined when zero. */
function hashToScalar(sCompressed: Uint8Array): bigint | undefined {
  const h = bytesToNumberBE(keccak_256(sCompressed)) % CURVE_ORDER;
  return h === 0n ? undefined : h;
}

type FactsParse = {
  facts: StealthReceiptFacts;
  c: HexString;
  s: HexString;
  context: StatementContext;
  signature: Uint8Array;
};

function parseBody(body: unknown): FactsParse | undefined {
  if (!hasExactKeys(body, ['facts', 'dleq', 'context', 'signature'])) return undefined;
  const { facts, dleq, context, signature } = body;
  if (
    !hasExactKeys(facts, [
      'chainId',
      'txHash',
      'logIndex',
      'stealthAddress',
      'ephemeralPublicKey',
      'payee',
      'sharedSecret',
    ])
  ) {
    return undefined;
  }
  if (!hasExactKeys(facts.payee, ['spendingPublicKey', 'viewingPublicKey'])) return undefined;
  if (!hasExactKeys(dleq, ['c', 's'])) return undefined;
  const { chainId, logIndex } = facts;
  if (typeof chainId !== 'number' || !Number.isSafeInteger(chainId) || chainId < 1) return undefined;
  if (typeof logIndex !== 'number' || !Number.isSafeInteger(logIndex) || logIndex < 0) return undefined;
  if (parseHex(facts.txHash, 32) === undefined) return undefined;
  if (parseHex(facts.stealthAddress, 20) === undefined) return undefined;
  if (parseHex(facts.ephemeralPublicKey, 33) === undefined) return undefined;
  if (parseHex(facts.payee.spendingPublicKey, 33) === undefined) return undefined;
  if (parseHex(facts.payee.viewingPublicKey, 33) === undefined) return undefined;
  if (parseHex(facts.sharedSecret, 33) === undefined) return undefined;
  if (parseHex(dleq.c, 32) === undefined || parseHex(dleq.s, 32) === undefined) return undefined;
  const sig = parseHex(signature, 65);
  if (sig === undefined) return undefined;
  const ctx = parseContext(context);
  if (ctx === undefined) return undefined;
  return {
    facts: {
      chainId,
      txHash: facts.txHash as HexString,
      logIndex,
      stealthAddress: facts.stealthAddress as HexString,
      ephemeralPublicKey: facts.ephemeralPublicKey as HexString,
      payee: {
        spendingPublicKey: facts.payee.spendingPublicKey as HexString,
        viewingPublicKey: facts.payee.viewingPublicKey as HexString,
      },
      sharedSecret: facts.sharedSecret as HexString,
    },
    c: dleq.c as HexString,
    s: dleq.s as HexString,
    context: ctx,
    signature: sig,
  };
}

interface EvidenceConfig {
  readonly port: { lookup: unknown; countAnnouncements?: unknown };
  readonly approved: readonly string[];
  readonly timeoutMs: number;
}

/** Returns undefined for crypto-only, null for a malformed config, else the validated config. */
function parseEvidenceConfig(ev: unknown): EvidenceConfig | undefined | null {
  if (hasExactKeys(ev, ['mode']) && ev.mode === 'crypto-only') return undefined;
  if (!isPlainObject(ev) || ev.mode !== 'required') return null;
  const keys = Object.keys(ev);
  const hasTimeout = Object.prototype.hasOwnProperty.call(ev, 'timeoutMs');
  const expected = hasTimeout ? 4 : 3;
  if (keys.length !== expected || !('port' in ev) || !('approvedAnnouncers' in ev)) return null;
  const port = ev.port as { lookup?: unknown; countAnnouncements?: unknown } | null | undefined;
  if (typeof port !== 'object' || port === null || typeof port.lookup !== 'function') return null;
  if (port.countAnnouncements !== undefined && typeof port.countAnnouncements !== 'function') return null;
  const list = ev.approvedAnnouncers;
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_APPROVED) return null;
  for (const a of list) if (parseHex(a, 20) === undefined) return null;
  let timeoutMs = DEFAULT_EVIDENCE_TIMEOUT_MS;
  if (hasTimeout) {
    const t = ev.timeoutMs;
    if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > MAX_EVIDENCE_TIMEOUT_MS) return null;
    timeoutMs = t;
  }
  return { port: port as EvidenceConfig['port'], approved: list as string[], timeoutMs };
}

function parseFound(
  v: unknown,
): Extract<AnnouncementEvidence, { kind: 'found' }> | 'not-found' | 'unavailable' | undefined {
  if (!isPlainObject(v)) return undefined;
  if (hasExactKeys(v, ['kind']) && (v.kind === 'not-found' || v.kind === 'unavailable')) return v.kind;
  if (
    !hasExactKeys(v, [
      'kind',
      'emitter',
      'schemeId',
      'stealthAddress',
      'ephemeralPublicKey',
      'metadata',
      'final',
    ])
  ) {
    return undefined;
  }
  if (v.kind !== 'found') return undefined;
  if (parseHex(v.emitter, 20) === undefined || parseHex(v.stealthAddress, 20) === undefined) return undefined;
  if (parseHex(v.ephemeralPublicKey, 33) === undefined) return undefined;
  if (typeof v.schemeId !== 'number' || !Number.isSafeInteger(v.schemeId)) return undefined;
  if (typeof v.metadata !== 'string' || !META_HEX_RE.test(v.metadata)) return undefined;
  if (typeof v.final !== 'boolean') return undefined;
  return v as unknown as Extract<AnnouncementEvidence, { kind: 'found' }>;
}

/** Step 0: pinned keys must be canonical compressed valid points; evidence config well-formed; chainId a safe uint. */
function validExpectations(e: unknown): e is StealthReceiptExpectations {
  if (!isPlainObject(e)) return false;
  if (Object.keys(e).some((k) => k !== 'chainId' && k !== 'payee' && k !== 'evidence')) return false;
  if (typeof e['chainId'] !== 'number' || !Number.isSafeInteger(e['chainId']) || e['chainId'] < 1) return false;
  if (!('evidence' in e) || parseEvidenceConfig(e['evidence']) === null) return false;
  if (!('payee' in e)) return true;
  const pin = e['payee'];
  return (
    hasExactKeys(pin, ['spendingPublicKey', 'viewingPublicKey']) &&
    parsePoint(pin['spendingPublicKey']) !== undefined &&
    parsePoint(pin['viewingPublicKey']) !== undefined
  );
}

const UNAVAILABLE: EvidenceOutcome = { ok: false, status: 'indeterminate', reason: 'EVIDENCE_UNAVAILABLE' };

function makeEvidence(cfg: EvidenceConfig, facts: StealthReceiptFacts, viewTag: number) {
  return async (signal: AbortSignal): Promise<EvidenceOutcome> => {
    let raw: unknown;
    try {
      raw = await (cfg.port.lookup as (q: unknown, s: AbortSignal) => Promise<unknown>).call(
        cfg.port,
        { chainId: facts.chainId, txHash: facts.txHash, logIndex: facts.logIndex },
        signal,
      );
    } catch {
      return UNAVAILABLE;
    }
    const ev = parseFound(raw);
    if (ev === undefined || ev === 'unavailable') return UNAVAILABLE;
    if (ev === 'not-found') return { ok: false, status: 'invalid', reason: 'EVIDENCE_NOT_FOUND' };
    if (!cfg.approved.includes(ev.emitter)) {
      return { ok: false, status: 'invalid', reason: 'EVIDENCE_UNAPPROVED_EMITTER' };
    }
    const tag = parseHex(ev.metadata.length >= 4 ? `0x${ev.metadata.slice(2, 4)}` : '', 1);
    if (
      ev.schemeId !== 1 ||
      ev.stealthAddress !== facts.stealthAddress ||
      ev.ephemeralPublicKey !== facts.ephemeralPublicKey ||
      tag === undefined ||
      tag[0] !== viewTag
    ) {
      return { ok: false, status: 'invalid', reason: 'EVIDENCE_MISMATCH' };
    }
    if (ev.final !== true) return { ok: false, status: 'indeterminate', reason: 'EVIDENCE_NOT_FINAL' };
    if (typeof cfg.port.countAnnouncements !== 'function') {
      return { ok: true, established: ['announcement-on-chain-final'] };
    }
    // R1-09: one stealth address must not carry a second announcement (anyone can re-announce another payer's R).
    let counted: unknown;
    try {
      counted = await (cfg.port.countAnnouncements as (q: unknown, s: AbortSignal) => Promise<unknown>).call(
        cfg.port,
        { chainId: facts.chainId, stealthAddress: facts.stealthAddress, emitters: [...cfg.approved] },
        signal,
      );
    } catch {
      return UNAVAILABLE;
    }
    const n = parseCount(counted);
    if (n === undefined) return UNAVAILABLE;
    if (n.count > 1) return { ok: false, status: 'invalid', reason: 'EVIDENCE_REANNOUNCED' };
    if (!n.complete || n.count !== 1) return UNAVAILABLE; // a missing hit contradicts the announcement just found
    return { ok: true, established: ['announcement-on-chain-final', 'announcement-unique-for-address'] };
  };
}

function parseCount(v: unknown): { count: number; complete: boolean } | undefined {
  if (!hasExactKeys(v, ['kind', 'count', 'complete']) || v.kind !== 'counted') return undefined;
  if (typeof v.count !== 'number' || !Number.isSafeInteger(v.count) || v.count < 0) return undefined;
  if (typeof v.complete !== 'boolean') return undefined;
  return { count: v.count, complete: v.complete };
}

const fail = (reason: import('../types.js').ReasonCode) => ({
  ok: false as const,
  status: 'invalid' as const,
  reason,
});

export const stealthReceiptStatement: StatementModule<typeof STEALTH_RECEIPT_ID> = {
  id: STEALTH_RECEIPT_ID,
  version: VERSION,
  method: METHOD,
  maxEnvelopeChars: 8192,
  notEstablished: [
    'payer-identity',
    'amount-or-asset',
    'invoice-correspondence',
    'funds-still-held',
    'real-world-identity',
    'completeness',
    'exclusive-key-control',
    'announcement-authenticity',
  ],
  validateExpectations: validExpectations,
  check(body: unknown, expectations: StealthReceiptExpectations) {
    try {
      const parsed = parseBody(body);
      if (parsed === undefined) return fail('BODY_SCHEMA');
      if (!validExpectations(expectations)) return fail('BAD_CONTEXT');
      const { facts, c, s, context, signature } = parsed;
      const R = parsePoint(facts.ephemeralPublicKey);
      const pSpend = parsePoint(facts.payee.spendingPublicKey);
      const pView = parsePoint(facts.payee.viewingPublicKey);
      const S = parsePoint(facts.sharedSecret);
      if (R === undefined || pSpend === undefined || pView === undefined || S === undefined)
        return fail('BAD_POINT');
      const sBytes = parseHex(facts.sharedSecret, 33) as Uint8Array;
      const digest = keccak_256(sBytes);
      const h = hashToScalar(sBytes);
      if (h === undefined) return fail('DERIVATION_MISMATCH');
      const Q = pSpend.add(G.multiplyUnsafe(h));
      if (Q.is0() || addressOf(Q) !== facts.stealthAddress) return fail('DERIVATION_MISMATCH');
      const factsDigest = computeFactsDigest(facts);
      if (
        !verifyDleq(pView, R, S, factsDigest, parseHex(c, 32) as Uint8Array, parseHex(s, 32) as Uint8Array)
      ) {
        return fail('PROOF_INVALID');
      }
      const signer = recoverEip191Address(controlDigest(signaturePayload(facts, c, s, context)), signature);
      if (signer === undefined || signer !== facts.stealthAddress) return fail('SIGNATURE_INVALID');

      if (expectations.chainId !== facts.chainId) return fail('CHAIN_MISMATCH');
      const pin = expectations.payee;
      const pinned =
        pin !== undefined &&
        pin.spendingPublicKey === facts.payee.spendingPublicKey &&
        pin.viewingPublicKey === facts.payee.viewingPublicKey;
      if (pin !== undefined && !pinned) return fail('PIN_MISMATCH');
      const cfg = parseEvidenceConfig(expectations.evidence) as EvidenceConfig | undefined;

      // Without a pinned payee, a holder of q can fabricate M' = (Q - h(S')G, x'G): derivation and DLEQ then
      // prove nothing about any real meta-address, so those claims are made only for a pinned payee.
      const established: Claim[] = ['stealth-key-control-at-issuance', 'audience-challenge-binding'];
      if (pinned) established.push('stealth-address-derivation', 'shared-secret-dleq', 'payee-meta-address-pinned');
      const extra: NonClaim[] = [];
      if (!pinned) extra.push('meta-address-genuine');
      if (cfg === undefined) extra.push('announcement-on-chain-final');
      const base = {
        ok: true as const,
        context,
        established,
        notEstablished: extra,
        disclosed: {
          statement: STEALTH_RECEIPT_ID,
          chainId: facts.chainId,
          txHash: facts.txHash,
          logIndex: facts.logIndex,
          stealthAddress: facts.stealthAddress,
          payee: { ...facts.payee },
        },
      };
      if (cfg === undefined) return base;
      return {
        ...base,
        evidence: makeEvidence(cfg, facts, digest[0] as number),
        evidenceTimeoutMs: cfg.timeoutMs,
      };
    } catch {
      return fail('BODY_SCHEMA');
    }
  },
};

export interface CreateStealthReceiptInput {
  /** Viewing secret p_view (32 bytes) in a `SecretBox`. Read only inside `use()`; not consumed. */
  readonly viewingSecret: SecretBox;
  /** One-time stealth private key q = p_spend + h (32 bytes) in a `SecretBox`. Not consumed. */
  readonly stealthSecret: SecretBox;
  readonly spendingPublicKey: HexString;
  readonly viewingPublicKey: HexString;
  readonly chainId: number;
  readonly txHash: HexString;
  readonly logIndex: number;
  readonly ephemeralPublicKey: HexString;
  readonly context: StatementContext;
  /**
   * Must be the literal `true`. Issuing discloses the shared secret S, so whoever holds the receipt can derive
   * this payment's stealth public key; the per-payment stealth private key must not be exported afterwards.
   */
  readonly acknowledgeSpendKeyExposureRisk: true;
  /** Issuance is marked here BEFORE the envelope is returned (see `reserveStealthKeyExport`). */
  readonly registry: ReceiptIssuanceRegistry;
}

/** Result of the synchronous builder: the envelope text and the facts the registry needs. */
export interface BuiltStealthReceipt {
  readonly envelope: string;
  readonly stealthAddress: HexString;
  readonly chainId: number;
}

type BuildInput = Omit<CreateStealthReceiptInput, 'acknowledgeSpendKeyExposureRisk' | 'registry'>;

/**
 * INTERNAL test seam, not exported from index.ts: builds the envelope without recording issuance and with an
 * optional caller-chosen nonce `aux`. Production code must use {@link createStealthReceipt}.
 */
export function buildStealthReceiptWithAux(input: BuildInput, aux?: Uint8Array): BuiltStealthReceipt {
  const bad = (): never => {
    throw new SelectiveDisclosureError('BAD_INPUT');
  };
  const {
    chainId,
    logIndex,
    txHash,
    context: rawContext,
    ephemeralPublicKey,
    spendingPublicKey,
    viewingPublicKey,
    viewingSecret,
    stealthSecret,
  } = input;
  if (!Number.isSafeInteger(chainId) || chainId < 1) bad();
  if (!Number.isSafeInteger(logIndex) || logIndex < 0) bad();
  if (parseHex(txHash, 32) === undefined) bad();
  const context = parseContext(rawContext);
  if (context === undefined) return bad();
  const R = parsePoint(ephemeralPublicKey);
  const pSpend = parsePoint(spendingPublicKey);
  const pView = parsePoint(viewingPublicKey);
  if (R === undefined || pSpend === undefined || pView === undefined) return bad();
  return useSecret(viewingSecret, (pvBytes) =>
    useSecret(stealthSecret, (qBytes) =>
      withScope((scope) => {
        for (const k of [pvBytes, qBytes]) {
          if (k.length !== 32) throw new SelectiveDisclosureError('BAD_SECRET');
          const n = bytesToNumberBE(k);
          if (n < 1n || n >= CURVE_ORDER) throw new SelectiveDisclosureError('BAD_SECRET');
        }
        // bigint scalars below cannot be wiped (JS has no mutable bigint); only the byte buffers are.
        const pv = bytesToNumberBE(pvBytes);
        const q = bytesToNumberBE(qBytes);
        if (!G.multiply(pv).equals(pView)) throw new SelectiveDisclosureError('BAD_SECRET');
        const S = R.multiply(pv);
        const sBytes = scope.track(S.toBytes(true));
        const h = hashToScalar(sBytes);
        if (h === undefined) return bad();
        const Q = pSpend.add(G.multiplyUnsafe(h));
        if (Q.is0()) return bad();
        const stealthAddress = addressOf(Q);
        if (addressOf(G.multiply(q)) !== stealthAddress) throw new SelectiveDisclosureError('BAD_SECRET');

        const facts: StealthReceiptFacts = {
          chainId,
          txHash,
          logIndex,
          stealthAddress,
          ephemeralPublicKey,
          payee: { spendingPublicKey, viewingPublicKey },
          sharedSecret: toHex(sBytes),
        };
        const proof = proveDleq(pvBytes, R, computeFactsDigest(facts), aux);
        scope.track(proof.c);
        scope.track(proof.s);
        const c = toHex(proof.c);
        const s = toHex(proof.s);
        const sig = scope.track(signEip191(controlDigest(signaturePayload(facts, c, s, context)), qBytes));
        const out = {
          schema: ENVELOPE_SCHEMA,
          statement: STEALTH_RECEIPT_ID,
          version: VERSION,
          method: METHOD,
          body: { facts, dleq: { c, s }, context, signature: toHex(sig) },
        };
        assertNoSecrets(out);
        return { envelope: canonicalize(out), stealthAddress, chainId };
      }),
    ),
  );
}

/**
 * Issues a serialized stealth-receipt envelope. Errors carry only fixed codes.
 *
 * Requires `acknowledgeSpendKeyExposureRisk: true` and a `registry`; issuance is marked (address-keyed, all chains)
 * BEFORE the envelope is returned. A failing registry means no envelope (`REGISTRY_UNAVAILABLE`); an address whose
 * key was already exported means no envelope (`RECEIPT_BLOCKED`). Randomness is always the platform
 * CSPRNG: there is no public nonce/aux injection (an `aux` or `rng` key is rejected with `BAD_INPUT`).
 */
export async function createStealthReceipt(input: CreateStealthReceiptInput): Promise<string> {
  const raw: unknown = input;
  if (typeof raw !== 'object' || raw === null || 'aux' in raw || 'rng' in raw) {
    throw new SelectiveDisclosureError('BAD_INPUT');
  }
  const {
    acknowledgeSpendKeyExposureRisk,
    chainId,
    logIndex,
    txHash,
    context,
    ephemeralPublicKey,
    spendingPublicKey,
    viewingPublicKey,
    viewingSecret,
    stealthSecret,
  } = input;
  if (acknowledgeSpendKeyExposureRisk !== true) throw new SelectiveDisclosureError('BAD_INPUT');
  let registry: Partial<ReceiptIssuanceRegistry> | undefined;
  let markIssued: ReceiptIssuanceRegistry['markIssued'] | undefined;
  try {
    registry = input.registry;
    markIssued = registry?.markIssued;
  } catch {
    throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
  }
  if (typeof markIssued !== 'function') throw new SelectiveDisclosureError('BAD_INPUT');
  const built = buildStealthReceiptWithAux({
    chainId,
    logIndex,
    txHash,
    context,
    ephemeralPublicKey,
    spendingPublicKey,
    viewingPublicKey,
    viewingSecret,
    stealthSecret,
  });
  let mark: unknown;
  try {
    mark = await Reflect.apply(markIssued, registry, [normalizeStealthAddress(built.stealthAddress)]);
  } catch {
    throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
  }
  // The stealth key was already exported: issuing S now would let the holder recover p_spend.
  if (mark === 'already-exported') throw new SelectiveDisclosureError('RECEIPT_BLOCKED');
  if (mark !== 'recorded') throw new SelectiveDisclosureError('REGISTRY_UNAVAILABLE');
  return built.envelope;
}
