import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { isHash32, normAddress, type Hex } from './addr.js';
import { HygieneError } from './errors.js';
import { assertTestnetChain } from './testnet.js';

/** Maximum planned legs admitted in a single linkability review (SPEC §6). */
export const MAX_PLANNED_LEGS = 1000;
/** Maximum local history observations admitted in a single linkability review (SPEC §6). */
export const MAX_HISTORY_OBSERVATIONS = 10_000;
/** Maximum findings returned before deterministic summary truncation (SPEC §6). */
export const MAX_FINDINGS = 100;
/** Maximum decoded input size (4 MiB, SPEC §6). */
export const MAX_INPUT_BYTES = 4 * 1024 * 1024;
/** Version of the bundled static P08 rule catalog. */
export const P08_RULE_SET_VERSION = '1.0.0';
/** Chunk size for cooperative cancellation / deadline yielding. */
export const CHUNK_SIZE = 250;

const TIMING_WINDOW_SEC = 3600;
const AMOUNT_BUCKET_CAP = 16;
const ID_RE = /^(?:0x[0-9a-fA-F]{1,64}|[A-Za-z0-9:._-]{1,64})$/;
const DECIMAL_RE = /^(?:0|[1-9][0-9]{0,77})$/;
const NON_EVM_CHAINS = new Set(['btc:testnet', 'btc:signet', 'btc:regtest', 'sol:devnet', 'tron:nile']);
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SECRET_ALIAS_KEYS = new Set([
  'alias',
  'contactname',
  'privatekey',
  'spendingsecret',
  'viewingsecret',
  'mnemonic',
  'seed',
  'signature',
  'signedtx',
  'rawtx',
]);

export interface AssetRefV1 {
  readonly schema: 'ghostpay.asset-ref/v1';
  readonly network: string;
  readonly asset: string;
  readonly decimals: number;
}

export interface OperationContext {
  readonly operationId: string;
  readonly sessionEpoch: number;
  readonly signal: AbortSignal;
  readonly deadlineMs: number;
  readonly nowMs?: () => number;
  readonly sessionFence?: () => number | string;
  readonly profileId?: string;
}

export type ModuleResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string; readonly retryable: boolean };

export interface CapabilityDescriptorV1 {
  readonly schema: 'ghostpay.capability/v1';
  readonly moduleId: 'P08';
  readonly implementationVersion: string;
  readonly evidence: 'unavailable' | 'fixture-only' | 'testnet' | 'qualified';
  readonly chainsAndAssets: readonly AssetRefV1[];
  readonly requires: readonly string[];
  readonly optionalPorts: readonly string[];
  readonly limits: Readonly<Record<string, number>>;
  readonly reveals: readonly string[];
}

export type LinkRole = 'destination' | 'payer' | 'funder' | 'intermediary' | 'fee-recipient' | 'shielded-exit' | 'change';
export type RepeatContext = 'unintended' | 'intentional-business';
export type ObservationProvenance = 'local-rpc' | 'local-vault' | 'imported' | 'reorged';
export type LinkConfidence = 'observed' | 'heuristic' | 'unknown';
export type LinkSeverity = 'notice' | 'review-required';

export type ExplanationCode =
  | 'DESTINATION_REUSE'
  | 'INTENTIONAL_REPEAT_DISCLOSURE'
  | 'CONSOLIDATION_LINKAGE'
  | 'COMMON_FUNDER_LINKAGE'
  | 'AMOUNT_TIMING_HEURISTIC'
  | 'PUBLIC_INTERMEDIARY_HOP'
  | 'SHIELDED_EXIT_PUBLIC_BOUNDARY'
  | 'FEE_RECIPIENT_FINGERPRINT'
  | 'UNKNOWN_HISTORY_COVERAGE'
  | 'IMPORTED_HISTORY_UNVERIFIED'
  | 'REORGED_OBSERVATION_INVALIDATED'
  | 'FINDINGS_TRUNCATED';

export type MitigationCode =
  | 'USE_FRESH_STEALTH_DESTINATION'
  | 'KEEP_INTENTIONAL_DISCLOSURE_VISIBLE'
  | 'SPLIT_OR_SEPARATE_SWEEPS'
  | 'USE_RELAYER_OR_BUFFER'
  | 'STAGGER_AMOUNT_AND_TIMING'
  | 'EXPECT_PUBLIC_HOP_CORRELATION'
  | 'REFRESH_LOCAL_HISTORY'
  | 'VERIFY_SETTLEMENT_ON_LOCAL_RPC'
  | 'REDUCE_PLAN_SCOPE';

export interface PublicDestination {
  readonly legId: string;
  readonly address: string;
  readonly chainId?: string;
  readonly asset?: string;
  readonly amount?: string;
  readonly timestampSec?: number;
  readonly role?: LinkRole;
  readonly payerAddress?: string;
  readonly funderAddress?: string;
  readonly feeRecipientAddress?: string;
  readonly intermediaryAddresses?: readonly string[];
  readonly viaPublicIntermediary?: boolean;
  readonly fromShieldedPoolExit?: boolean;
  readonly repeatContext?: RepeatContext;
  readonly profileId?: string;
}

export interface ScopedPublicObservation {
  readonly refId: string;
  readonly address: string;
  readonly chainId?: string;
  readonly asset?: string;
  readonly amount?: string;
  readonly timestampSec?: number;
  readonly role?: LinkRole;
  readonly relatedAddresses?: readonly string[];
  readonly commonFunder?: string;
  readonly blockNumber?: string;
  readonly blockHash?: string;
  readonly provenance: ObservationProvenance;
  readonly profileId?: string;
}

export interface LinkFactsV1 {
  readonly version: 1;
  readonly chainId: string;
  readonly planDigest: string;
  readonly profileId?: string;
  readonly destinations: readonly PublicDestination[];
  readonly localHistory: readonly ScopedPublicObservation[];
  readonly historyCoverage?: 'complete' | 'partial' | 'missing';
  readonly evidenceAsOf?: { readonly blockNumber: string; readonly blockHash: string };
}

export interface LinkFindingV1 {
  readonly version: 1;
  readonly ruleId: string;
  readonly ruleVersion: string;
  readonly confidence: LinkConfidence;
  readonly severity: LinkSeverity;
  readonly evidenceRefs: readonly string[];
  readonly explanationCode: ExplanationCode;
  readonly mitigationCodes: readonly MitigationCode[];
}

export interface LinkabilityAckV1 {
  readonly version: 1;
  readonly chainId: string;
  readonly planDigest: string;
  readonly canonicalFactsDigest: Hex;
  readonly ruleSetVersion: string;
  readonly evidenceAsOfHash: Hex;
  readonly findingsDigest: Hex;
  readonly acknowledgedAtSec: number;
  readonly signatureBindingDigest: Hex;
}

export interface LinkabilityProvider {
  analyze(facts: LinkFactsV1, ctx: OperationContext): Promise<ModuleResult<readonly LinkFindingV1[]>>;
  capability(): CapabilityDescriptorV1;
}

class P08ValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function failCode(code: string, msg = 'linkability validation failed'): never {
  throw new P08ValidationError(code, msg);
}

function scanObjectSafety(v: unknown, depth = 0, budget = { bytes: 0 }): void {
  if (depth > 8) failCode('INVALID_INPUT', 'excessive object depth');
  if (v === null || typeof v === 'boolean' || typeof v === 'number') {
    budget.bytes += 8;
    if (budget.bytes > MAX_INPUT_BYTES) failCode('LIMIT_EXCEEDED', 'input byte limit exceeded');
    return;
  }
  if (typeof v === 'string') {
    budget.bytes += v.length * 2 + 4;
    if (budget.bytes > MAX_INPUT_BYTES) failCode('LIMIT_EXCEEDED', 'input byte limit exceeded');
    return;
  }
  if (typeof v !== 'object') failCode('INVALID_INPUT', 'unsupported input type');
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      if (!(i in v)) failCode('INVALID_INPUT', 'sparse array forbidden');
      scanObjectSafety(v[i], depth + 1, budget);
    }
    return;
  }
  const keys = Object.keys(v);
  for (const k of keys) {
    if (PROTO_KEYS.has(k)) failCode('INVALID_INPUT', 'forbidden key');
    if (SECRET_ALIAS_KEYS.has(k.toLowerCase())) failCode('SECRET_OR_ALIAS_FORBIDDEN', 'secret or alias field forbidden');
    const desc = Object.getOwnPropertyDescriptor(v, k);
    if (!desc || desc.get !== undefined) failCode('INVALID_INPUT', 'getter property forbidden');
    budget.bytes += k.length + 4;
    scanObjectSafety(desc.value, depth + 1, budget);
  }
}

function normalizeChainNamespace(raw: unknown): string {
  if (typeof raw !== 'string') failCode('CHAIN_NOT_ALLOWED', 'chainId must be string');
  const trimmed = raw.trim();
  if (trimmed.startsWith('eip155:')) {
    const idStr = trimmed.slice('eip155:'.length);
    if (!/^[1-9][0-9]*$/.test(idStr)) failCode('CHAIN_NOT_ALLOWED', 'invalid eip155 chainId');
    assertTestnetChain(Number(idStr));
    return `eip155:${idStr}`;
  }
  if (NON_EVM_CHAINS.has(trimmed)) return trimmed;
  failCode('CHAIN_NOT_ALLOWED', 'unsupported chain namespace');
}

function normalizeChainAddress(chainId: string, raw: unknown): string {
  if (chainId.startsWith('eip155:')) {
    return normAddress(raw);
  }
  if (typeof raw !== 'string' || !/^[A-Za-z0-9]{16,96}$/.test(raw)) {
    failCode('INVALID_ADDRESS', 'malformed non-evm address');
  }
  return raw;
}

function normalizeId(raw: unknown): string {
  if (typeof raw !== 'string' || !ID_RE.test(raw)) failCode('INVALID_INPUT', 'invalid identifier');
  return raw;
}

function normalizeOptDecimal(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !DECIMAL_RE.test(raw)) failCode('INVALID_INPUT', 'invalid decimal unit string');
  return raw;
}

function normalizeOptTs(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) failCode('INVALID_INPUT', 'invalid timestamp');
  return raw;
}

function normalizeOptAsset(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^[A-Za-z0-9:._-]{1,64}$/.test(raw)) failCode('INVALID_INPUT', 'invalid asset id');
  return raw.toLowerCase();
}

interface NormalizedLeg {
  readonly legId: string;
  readonly chainId: string;
  readonly address: string;
  readonly asset: string;
  readonly amount: string | undefined;
  readonly timestampSec: number | undefined;
  readonly payer: string | undefined;
  readonly funder: string | undefined;
  readonly feeRecipient: string | undefined;
  readonly intermediaries: readonly string[];
  readonly viaPublicIntermediary: boolean;
  readonly fromShieldedPoolExit: boolean;
  readonly repeatContext: RepeatContext;
  readonly role: LinkRole;
  readonly profileId: string | undefined;
}

interface NormalizedObs {
  readonly refId: string;
  readonly chainId: string;
  readonly address: string;
  readonly asset: string;
  readonly amount: string | undefined;
  readonly timestampSec: number | undefined;
  readonly funder: string | undefined;
  readonly related: readonly string[];
  readonly provenance: ObservationProvenance;
  readonly role: LinkRole;
  readonly profileId: string | undefined;
}

interface NormalizedFacts {
  readonly chainId: string;
  readonly planDigest: string;
  readonly profileId: string | undefined;
  readonly historyCoverage: 'complete' | 'partial' | 'missing';
  readonly evidenceAsOf: { readonly blockNumber: string; readonly blockHash: string } | undefined;
  readonly legs: readonly NormalizedLeg[];
  readonly history: readonly NormalizedObs[];
}

function isReadonlyArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function normalizeFacts(facts: LinkFactsV1): NormalizedFacts {
  if (typeof facts !== 'object' || facts === null || facts.version !== 1) failCode('INVALID_INPUT', 'unsupported facts');
  try {
    scanObjectSafety(facts);
  } catch (e) {
    if (e instanceof P08ValidationError) throw e;
    failCode('INVALID_INPUT', 'unsafe facts object');
  }
  if (!isReadonlyArray(facts.destinations) || !isReadonlyArray(facts.localHistory)) {
    failCode('INVALID_INPUT', 'missing lists');
  }
  if (facts.destinations.length > MAX_PLANNED_LEGS || facts.localHistory.length > MAX_HISTORY_OBSERVATIONS) {
    failCode('LIMIT_EXCEEDED', 'plan or history exceeds limits');
  }
  const rootChain = normalizeChainNamespace(facts.chainId);
  if (!isHash32(facts.planDigest)) failCode('INVALID_INPUT', 'invalid planDigest');
  const rootProfile = facts.profileId === undefined ? undefined : normalizeId(facts.profileId);

  let evidenceAsOf: { readonly blockNumber: string; readonly blockHash: string } | undefined;
  if (facts.evidenceAsOf !== undefined) {
    const bn = normalizeOptDecimal(facts.evidenceAsOf.blockNumber);
    if (bn === undefined || !isHash32(facts.evidenceAsOf.blockHash)) failCode('INVALID_INPUT', 'invalid evidenceAsOf');
    evidenceAsOf = { blockNumber: bn, blockHash: facts.evidenceAsOf.blockHash.toLowerCase() };
  }

  const legs: NormalizedLeg[] = facts.destinations.map((d) => {
    const chainId = d.chainId === undefined ? rootChain : normalizeChainNamespace(d.chainId);
    const intermediaries = (d.intermediaryAddresses ?? []).map((a) => normalizeChainAddress(chainId, a));
    return {
      legId: normalizeId(d.legId),
      chainId,
      address: normalizeChainAddress(chainId, d.address),
      asset: normalizeOptAsset(d.asset) ?? 'native',
      amount: normalizeOptDecimal(d.amount),
      timestampSec: normalizeOptTs(d.timestampSec),
      payer: d.payerAddress === undefined ? undefined : normalizeChainAddress(chainId, d.payerAddress),
      funder: d.funderAddress === undefined ? undefined : normalizeChainAddress(chainId, d.funderAddress),
      feeRecipient: d.feeRecipientAddress === undefined ? undefined : normalizeChainAddress(chainId, d.feeRecipientAddress),
      intermediaries,
      viaPublicIntermediary: d.viaPublicIntermediary === true || intermediaries.length > 0,
      fromShieldedPoolExit: d.fromShieldedPoolExit === true || d.role === 'shielded-exit',
      repeatContext: d.repeatContext === 'intentional-business' ? 'intentional-business' : 'unintended',
      role: d.role ?? 'destination',
      profileId: d.profileId === undefined ? undefined : normalizeId(d.profileId),
    };
  });

  const history: NormalizedObs[] = facts.localHistory.map((h) => {
    if (h.provenance !== 'local-rpc' && h.provenance !== 'local-vault' && h.provenance !== 'imported' && h.provenance !== 'reorged') {
      failCode('INVALID_INPUT', 'invalid provenance');
    }
    const chainId = h.chainId === undefined ? rootChain : normalizeChainNamespace(h.chainId);
    return {
      refId: normalizeId(h.refId),
      chainId,
      address: normalizeChainAddress(chainId, h.address),
      asset: normalizeOptAsset(h.asset) ?? 'native',
      amount: normalizeOptDecimal(h.amount),
      timestampSec: normalizeOptTs(h.timestampSec),
      funder: h.commonFunder === undefined ? undefined : normalizeChainAddress(chainId, h.commonFunder),
      related: (h.relatedAddresses ?? []).map((a) => normalizeChainAddress(chainId, a)),
      provenance: h.provenance,
      role: h.role ?? 'destination',
      profileId: h.profileId === undefined ? undefined : normalizeId(h.profileId),
    };
  });

  const coverage = facts.historyCoverage ?? (history.length === 0 ? 'missing' : 'complete');
  return {
    chainId: rootChain,
    planDigest: facts.planDigest.toLowerCase(),
    profileId: rootProfile,
    historyCoverage: coverage,
    evidenceAsOf,
    legs,
    history,
  };
}

function shaHex(tag: string, payload: unknown): Hex {
  const bytes = sha256(utf8ToBytes(`${tag}\0${JSON.stringify(payload)}`));
  return `0x${bytesToHex(bytes)}`;
}

/** Computes canonical SHA-256 digest over normalized P08 plan & local evidence inputs. */
export function computeLinkPlanDigest(facts: LinkFactsV1): Hex {
  const norm = normalizeFacts(facts);
  return shaHex('ghostpay:p08:facts:v1', {
    ruleSetVersion: P08_RULE_SET_VERSION,
    chainId: norm.chainId,
    planDigest: norm.planDigest,
    profileId: norm.profileId ?? null,
    historyCoverage: norm.historyCoverage,
    evidenceAsOf: norm.evidenceAsOf ?? null,
    legs: norm.legs,
    history: [...norm.history].sort((a, b) => a.refId.localeCompare(b.refId)),
  });
}

function computeEvidenceHash(evidenceAsOf: LinkFactsV1['evidenceAsOf']): Hex {
  return shaHex('ghostpay:p08:evidence:v1', evidenceAsOf ?? null);
}

function computeFindingsHash(findings: readonly LinkFindingV1[]): Hex {
  const sorted = [...findings].sort((a, b) =>
    `${a.ruleId}:${a.explanationCode}:${a.evidenceRefs.join(',')}`.localeCompare(
      `${b.ruleId}:${b.explanationCode}:${b.evidenceRefs.join(',')}`,
    ),
  );
  return shaHex('ghostpay:p08:findings:v1', sorted);
}

/** Creates an exact-plan acknowledgement bound to plan digest, normalized facts, evidence snapshot, and rule version. */
export function createLinkabilityAck(
  facts: LinkFactsV1,
  findings: readonly LinkFindingV1[],
  acknowledgedAtSec: number,
): LinkabilityAckV1 {
  if (!Number.isSafeInteger(acknowledgedAtSec) || acknowledgedAtSec < 0) failCode('INVALID_INPUT', 'invalid ack time');
  const norm = normalizeFacts(facts);
  const canonicalFactsDigest = computeLinkPlanDigest(facts);
  const evidenceAsOfHash = computeEvidenceHash(norm.evidenceAsOf);
  const findingsDigest = computeFindingsHash(findings);
  const signatureBindingDigest = shaHex('ghostpay:p08:ack:v1', {
    chainId: norm.chainId,
    planDigest: norm.planDigest,
    canonicalFactsDigest,
    ruleSetVersion: P08_RULE_SET_VERSION,
    evidenceAsOfHash,
    findingsDigest,
  });
  return {
    version: 1,
    chainId: norm.chainId,
    planDigest: norm.planDigest,
    canonicalFactsDigest,
    ruleSetVersion: P08_RULE_SET_VERSION,
    evidenceAsOfHash,
    findingsDigest,
    acknowledgedAtSec,
    signatureBindingDigest,
  };
}

/** Verifies whether `ack` still matches exact facts, findings, rule version, and contains zero reorged observations. */
export function verifyLinkabilityAck(
  ack: LinkabilityAckV1,
  facts: LinkFactsV1,
  findings: readonly LinkFindingV1[],
): { readonly valid: true } | { readonly valid: false; readonly reason: string } {
  let norm: NormalizedFacts;
  try {
    norm = normalizeFacts(facts);
  } catch {
    return { valid: false, reason: 'INVALID_FACTS' };
  }
  if (ack.ruleSetVersion !== P08_RULE_SET_VERSION) return { valid: false, reason: 'RULE_VERSION_MISMATCH' };
  if (norm.history.some((h) => h.provenance === 'reorged')) return { valid: false, reason: 'REORG_INVALIDATED' };
  const expectedFacts = computeLinkPlanDigest(facts);
  const expectedEvidence = computeEvidenceHash(norm.evidenceAsOf);
  const expectedFindings = computeFindingsHash(findings);
  const expectedBinding = shaHex('ghostpay:p08:ack:v1', {
    chainId: norm.chainId,
    planDigest: norm.planDigest,
    canonicalFactsDigest: expectedFacts,
    ruleSetVersion: P08_RULE_SET_VERSION,
    evidenceAsOfHash: expectedEvidence,
    findingsDigest: expectedFindings,
  });
  if (
    ack.version !== 1 ||
    ack.chainId !== norm.chainId ||
    ack.planDigest !== norm.planDigest ||
    ack.canonicalFactsDigest !== expectedFacts ||
    ack.evidenceAsOfHash !== expectedEvidence ||
    ack.findingsDigest !== expectedFindings ||
    ack.signatureBindingDigest !== expectedBinding
  ) {
    return { valid: false, reason: 'PLAN_OR_EVIDENCE_CHANGED' };
  }
  return { valid: true };
}

function checkContext(
  ctx: OperationContext,
  epoch0: number,
  fence0: number | string | undefined,
  profile0: string | undefined,
): string | undefined {
  if (ctx.signal.aborted) return 'CANCELLED';
  if (ctx.sessionEpoch !== epoch0) return 'CANCELLED';
  if (ctx.sessionFence && ctx.sessionFence() !== fence0) return 'CANCELLED';
  if (profile0 !== undefined && ctx.profileId !== profile0) return 'CANCELLED';
  const now = ctx.nowMs ? ctx.nowMs() : Date.now();
  if (now > ctx.deadlineMs) return 'DEADLINE_EXCEEDED';
  return undefined;
}

function addFinding(
  out: Map<string, LinkFindingV1>,
  ruleId: string,
  confidence: LinkConfidence,
  severity: LinkSeverity,
  refs: readonly string[],
  explanationCode: ExplanationCode,
  mitigationCodes: readonly MitigationCode[],
): void {
  const evidenceRefs = [...new Set(refs)].sort();
  const key = `${ruleId}|${explanationCode}|${evidenceRefs.join(',')}`;
  if (!out.has(key)) {
    out.set(key, {
      version: 1,
      ruleId,
      ruleVersion: P08_RULE_SET_VERSION,
      confidence,
      severity,
      evidenceRefs,
      explanationCode,
      mitigationCodes,
    });
  }
}

/** Creates a local deterministic P08 linkability analyzer (`LinkabilityProvider`). */
export function createLinkabilityProvider(): LinkabilityProvider {
  return {
    capability(): CapabilityDescriptorV1 {
      return {
        schema: 'ghostpay.capability/v1',
        moduleId: 'P08',
        implementationVersion: P08_RULE_SET_VERSION,
        evidence: 'fixture-only',
        chainsAndAssets: [
          { schema: 'ghostpay.asset-ref/v1', network: 'eip155:31337', asset: 'native', decimals: 18 },
          { schema: 'ghostpay.asset-ref/v1', network: 'eip155:11155111', asset: 'native', decimals: 18 },
          { schema: 'ghostpay.asset-ref/v1', network: 'eip155:84532', asset: 'native', decimals: 18 },
        ],
        requires: [],
        optionalPorts: ['P05'],
        limits: {
          maxPlannedLegs: MAX_PLANNED_LEGS,
          maxHistoryObservations: MAX_HISTORY_OBSERVATIONS,
          maxFindings: MAX_FINDINGS,
          maxInputBytes: MAX_INPUT_BYTES,
        },
        reveals: [],
      };
    },

    async analyze(facts: LinkFactsV1, ctx: OperationContext): Promise<ModuleResult<readonly LinkFindingV1[]>> {
      const epoch0 = ctx.sessionEpoch;
      const fence0 = ctx.sessionFence?.();
      const profile0 = ctx.profileId;
      const preErr = checkContext(ctx, epoch0, fence0, profile0);
      if (preErr) return { ok: false, code: preErr, retryable: preErr === 'DEADLINE_EXCEEDED' };

      let norm: NormalizedFacts;
      try {
        norm = normalizeFacts(facts);
      } catch (e) {
        if (e instanceof P08ValidationError) return { ok: false, code: e.code, retryable: false };
        if (e instanceof HygieneError) return { ok: false, code: e.code, retryable: false };
        return { ok: false, code: 'INVALID_INPUT', retryable: false };
      }

      const activeProfile = profile0 ?? norm.profileId;
      const scopedHist = norm.history.filter((h) => !activeProfile || !h.profileId || h.profileId === activeProfile);

      // O(H) indexes
      const histByAddr = new Map<string, { refs: string[]; local: boolean; imported: boolean; reorged: boolean }>();
      const histByFunder = new Map<string, { refs: string[]; local: boolean; imported: boolean; reorged: boolean }>();
      const histByAmount = new Map<string, Array<{ refId: string; ts: number | undefined }>>();
      let sawReorg = false;

      const recordAddr = (
        map: Map<string, { refs: string[]; local: boolean; imported: boolean; reorged: boolean }>,
        key: string,
        obs: NormalizedObs,
      ): void => {
        let entry = map.get(key);
        if (!entry) {
          entry = { refs: [], local: false, imported: false, reorged: false };
          map.set(key, entry);
        }
        if (entry.refs.length < 32) entry.refs.push(obs.refId);
        if (obs.provenance === 'local-rpc' || obs.provenance === 'local-vault') entry.local = true;
        if (obs.provenance === 'imported') entry.imported = true;
        if (obs.provenance === 'reorged') entry.reorged = true;
      };

      for (let i = 0; i < scopedHist.length; i++) {
        if (i > 0 && i % CHUNK_SIZE === 0) {
          await Promise.resolve();
          const err = checkContext(ctx, epoch0, fence0, profile0);
          if (err) return { ok: false, code: err, retryable: err === 'DEADLINE_EXCEEDED' };
        }
        const h = scopedHist[i]!;
        if (h.provenance === 'reorged') sawReorg = true;
        recordAddr(histByAddr, `${h.chainId}\0${h.address}`, h);
        for (const rel of h.related) recordAddr(histByAddr, `${h.chainId}\0${rel}`, h);
        if (h.funder) recordAddr(histByFunder, `${h.chainId}\0${h.funder}`, h);
        if (h.role === 'funder') recordAddr(histByFunder, `${h.chainId}\0${h.address}`, h);
        if (h.amount !== undefined) {
          const aKey = `${h.chainId}\0${h.asset}\0${h.amount}`;
          let bucket = histByAmount.get(aKey);
          if (!bucket) {
            bucket = [];
            histByAmount.set(aKey, bucket);
          }
          if (bucket.length < AMOUNT_BUCKET_CAP) bucket.push({ refId: h.refId, ts: h.timestampSec });
        }
      }

      const planDestMap = new Map<string, { legIds: string[]; payers: Set<string>; intentional: boolean }>();
      const planFunderMap = new Map<string, string[]>();
      const findingsMap = new Map<string, LinkFindingV1>();

      if (norm.historyCoverage !== 'complete' || scopedHist.length === 0) {
        addFinding(
          findingsMap,
          'P08-R06',
          'unknown',
          'notice',
          ['history-coverage'],
          'UNKNOWN_HISTORY_COVERAGE',
          ['REFRESH_LOCAL_HISTORY'],
        );
      }

      if (sawReorg) {
        const reorgRefs = scopedHist.filter((h) => h.provenance === 'reorged').slice(0, 16).map((h) => h.refId);
        addFinding(
          findingsMap,
          'P08-R07',
          'unknown',
          'review-required',
          reorgRefs,
          'REORGED_OBSERVATION_INVALIDATED',
          ['REFRESH_LOCAL_HISTORY', 'VERIFY_SETTLEMENT_ON_LOCAL_RPC'],
        );
      }

      for (let i = 0; i < norm.legs.length; i++) {
        if (i > 0 && i % CHUNK_SIZE === 0) {
          await Promise.resolve();
          const err = checkContext(ctx, epoch0, fence0, profile0);
          if (err) return { ok: false, code: err, retryable: err === 'DEADLINE_EXCEEDED' };
        }
        const leg = norm.legs[i]!;
        const destKey = `${leg.chainId}\0${leg.address}`;

        let destGroup = planDestMap.get(destKey);
        if (!destGroup) {
          destGroup = { legIds: [], payers: new Set(), intentional: false };
          planDestMap.set(destKey, destGroup);
        }
        destGroup.legIds.push(leg.legId);
        if (leg.payer) destGroup.payers.add(leg.payer);
        if (leg.repeatContext === 'intentional-business') destGroup.intentional = true;

        const histMatch = histByAddr.get(destKey);
        if (histMatch) {
          const conf: LinkConfidence = histMatch.local ? 'observed' : histMatch.imported ? 'heuristic' : 'unknown';
          if (leg.repeatContext === 'intentional-business') {
            addFinding(
              findingsMap,
              'P08-R01',
              conf,
              'notice',
              [leg.legId, ...histMatch.refs],
              'INTENTIONAL_REPEAT_DISCLOSURE',
              ['KEEP_INTENTIONAL_DISCLOSURE_VISIBLE', 'USE_FRESH_STEALTH_DESTINATION'],
            );
          } else {
            addFinding(
              findingsMap,
              'P08-R01',
              conf,
              'review-required',
              [leg.legId, ...histMatch.refs],
              'DESTINATION_REUSE',
              ['USE_FRESH_STEALTH_DESTINATION'],
            );
          }
          if (histMatch.imported && !histMatch.local) {
            addFinding(
              findingsMap,
              'P08-R07',
              'heuristic',
              'notice',
              histMatch.refs,
              'IMPORTED_HISTORY_UNVERIFIED',
              ['VERIFY_SETTLEMENT_ON_LOCAL_RPC'],
            );
          }
        }

        if (leg.funder) {
          const fKey = `${leg.chainId}\0${leg.funder}`;
          let fg = planFunderMap.get(fKey);
          if (!fg) {
            fg = [];
            planFunderMap.set(fKey, fg);
          }
          fg.push(leg.legId);
        }

        if (leg.amount !== undefined && leg.timestampSec !== undefined) {
          const bucket = histByAmount.get(`${leg.chainId}\0${leg.asset}\0${leg.amount}`);
          if (bucket) {
            const matchedRefs = bucket
              .filter((b) => b.ts !== undefined && Math.abs(b.ts - leg.timestampSec!) <= TIMING_WINDOW_SEC)
              .map((b) => b.refId);
            if (matchedRefs.length > 0) {
              addFinding(
                findingsMap,
                'P08-R04',
                'heuristic',
                'notice',
                [leg.legId, ...matchedRefs],
                'AMOUNT_TIMING_HEURISTIC',
                ['STAGGER_AMOUNT_AND_TIMING'],
              );
            }
          }
        }

        if (leg.viaPublicIntermediary) {
          addFinding(
            findingsMap,
            'P08-R05',
            'observed',
            'notice',
            [leg.legId],
            'PUBLIC_INTERMEDIARY_HOP',
            ['EXPECT_PUBLIC_HOP_CORRELATION'],
          );
        }
        if (leg.fromShieldedPoolExit) {
          addFinding(
            findingsMap,
            'P08-R05',
            'observed',
            'review-required',
            [leg.legId],
            'SHIELDED_EXIT_PUBLIC_BOUNDARY',
            ['EXPECT_PUBLIC_HOP_CORRELATION', 'USE_FRESH_STEALTH_DESTINATION'],
          );
        }
        if (leg.feeRecipient) {
          addFinding(
            findingsMap,
            'P08-R05',
            'observed',
            'notice',
            [leg.legId],
            'FEE_RECIPIENT_FINGERPRINT',
            ['EXPECT_PUBLIC_HOP_CORRELATION'],
          );
        }
      }

      for (const [, grp] of planDestMap) {
        if (grp.legIds.length > 1) {
          if (grp.payers.size > 1) {
            addFinding(
              findingsMap,
              'P08-R02',
              'observed',
              'review-required',
              grp.legIds,
              'CONSOLIDATION_LINKAGE',
              ['SPLIT_OR_SEPARATE_SWEEPS', 'USE_FRESH_STEALTH_DESTINATION'],
            );
          } else {
            addFinding(
              findingsMap,
              'P08-R01',
              'observed',
              grp.intentional ? 'notice' : 'review-required',
              grp.legIds,
              grp.intentional ? 'INTENTIONAL_REPEAT_DISCLOSURE' : 'DESTINATION_REUSE',
              grp.intentional
                ? ['KEEP_INTENTIONAL_DISCLOSURE_VISIBLE', 'USE_FRESH_STEALTH_DESTINATION']
                : ['USE_FRESH_STEALTH_DESTINATION'],
            );
          }
        }
      }

      for (const [fKey, fLegs] of planFunderMap) {
        const hf = histByFunder.get(fKey) ?? histByAddr.get(fKey);
        if (fLegs.length > 1 || hf !== undefined) {
          addFinding(
            findingsMap,
            'P08-R03',
            hf ? (hf.local ? 'observed' : 'heuristic') : 'observed',
            'review-required',
            hf ? [...fLegs, ...hf.refs] : fLegs,
            'COMMON_FUNDER_LINKAGE',
            ['USE_RELAYER_OR_BUFFER'],
          );
        }
      }

      // Yield once more and enforce cancellation/epoch/fence before returning findings
      await Promise.resolve();
      const postErr = checkContext(ctx, epoch0, fence0, profile0);
      if (postErr) return { ok: false, code: postErr, retryable: postErr === 'DEADLINE_EXCEEDED' };

      const sorted = [...findingsMap.values()].sort((a, b) =>
        `${a.ruleId}:${a.explanationCode}:${a.evidenceRefs.join(',')}`.localeCompare(
          `${b.ruleId}:${b.explanationCode}:${b.evidenceRefs.join(',')}`,
        ),
      );
      if (sorted.length > MAX_FINDINGS) {
        const capped = sorted.slice(0, MAX_FINDINGS - 1);
        capped.push({
          version: 1,
          ruleId: 'P08-R99',
          ruleVersion: P08_RULE_SET_VERSION,
          confidence: 'unknown',
          severity: 'review-required',
          evidenceRefs: ['findings-cap'],
          explanationCode: 'FINDINGS_TRUNCATED',
          mitigationCodes: ['REDUCE_PLAN_SCOPE'],
        });
        return { ok: true, value: Object.freeze(capped) };
      }
      return { ok: true, value: Object.freeze(sorted) };
    },
  };
}
