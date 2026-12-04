// Dormant F18 decision inputs. The composition root owns the reviewed registry,
// qualification records and already-consented observations. Preferences never supply these.
import { canonicalize } from '@ghostpay/invoice-schema';
import { TESTNET_CHAIN_IDS, type Maturity } from '@ghostpay/privacy-profiles';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import catalogue from '../../../../../../docs/future/modules/modules.json';

export interface AssetRefV1 {
  readonly schema: 'ghostpay.asset-ref/v1';
  readonly network: string;
  readonly asset: string;
  readonly decimals: number;
}

export interface CapabilityDescriptorV1 {
  readonly schema: 'ghostpay.capability/v1';
  readonly moduleId: string;
  readonly implementationVersion: string;
  readonly evidence: 'unavailable' | 'fixture-only' | 'testnet' | 'qualified';
  readonly chainsAndAssets: readonly AssetRefV1[];
  readonly requires: readonly string[];
  readonly optionalPorts: readonly string[];
  readonly limits: Readonly<Record<string, number>>;
  readonly reveals: readonly string[];
  readonly qualificationRef?: string;
}

export interface EvidenceContext {
  readonly browserId: string;
  readonly buildRevision: string;
  readonly providerId: string | null;
  readonly endpointId: string | null;
  readonly policyRevision: string;
  readonly evidenceRevision: string;
  readonly sessionEpoch: number;
  readonly asset: AssetRefV1;
}

interface RegistryEntry {
  readonly moduleId: string;
  readonly maturity: Maturity | 'unknown';
  readonly maxObservationAgeMs?: number;
}

interface QualificationRecord {
  readonly moduleId: string;
  readonly descriptorDigest: string;
  readonly qualificationRef: string;
  readonly qualificationContextDigest: string;
}

interface ConsentedObservation {
  readonly moduleId: string;
  readonly descriptorDigest: string;
  readonly observationContextDigest: string;
  readonly consented: boolean;
  readonly availability: 'available' | 'unavailable';
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
}

export interface CapabilityInputs {
  readonly descriptors: readonly CapabilityDescriptorV1[];
  readonly enabledModuleIds: readonly string[];
  readonly approvedAssets: readonly AssetRefV1[];
  readonly context: EvidenceContext;
  readonly registry: readonly RegistryEntry[];
  readonly qualifications: readonly QualificationRecord[];
  readonly observations: readonly ConsentedObservation[];
  readonly nowMs: number;
}

export interface CapabilityEvaluationV1 {
  readonly version: 1;
  readonly moduleId: string;
  readonly descriptorDigest: string;
  readonly evidence: CapabilityDescriptorV1['evidence'];
  readonly supportedInContext: boolean;
  readonly registryMaturity: RegistryEntry['maturity'];
  readonly availability: 'untested' | 'available' | 'unavailable' | 'stale';
  readonly observationContextDigest: string;
  readonly observedAtMs?: number;
  readonly reasons: readonly string[];
  readonly qualificationContextDigest: string;
  readonly qualifiedForContext: boolean;
  /** Exclusive deadline for this module and its mandatory dependencies, never a grant. */
  readonly readyUntilMs: number | null;
}

export type CapabilityResult =
  | { readonly ok: true; readonly evaluations: readonly CapabilityEvaluationV1[]; readonly descriptorSetDigest: string }
  | { readonly ok: false; readonly code: 'PRESET_EVIDENCE_INCOMPLETE' | 'PRESET_DEPENDENCY_CONFLICT' };

const MODULES = new Map(catalogue.modules.map(row => [row.id, row]));
const STOPPED = new Set([
  ...catalogue.owner_stop_work.archived, ...catalogue.owner_stop_work.deferred_excluded_beta_v1,
  ...catalogue.owner_stop_work.separately_excluded,
]);
const TEST_NETWORKS = new Set<string>(TESTNET_CHAIN_IDS.map(id => `eip155:${id}`));
const MATURITIES: readonly RegistryEntry['maturity'][] = [
  'existing', 'poc', 'spike-gated', 'experimental', 'test-only', 'stub', 'watch', 'unknown',
];

// Archive references are display metadata. They are never accepted as module IDs.
export function architectureAliasTargets(id: string): readonly string[] {
  const targets: Readonly<Record<string, readonly string[]>> = catalogue.architecture_aliases;
  return Object.hasOwn(targets, id) ? [...targets[id]!] : [];
}

function requireValid(value: unknown): asserts value {
  if (!value) throw new Error('PRESET_EVIDENCE_INCOMPLETE');
}

function unsigned(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);
}

function token(s: unknown): s is string {
  return typeof s === 'string' && s.length <= 160 && /^[a-zA-Z0-9][a-zA-Z0-9._:+-]*$/.test(s);
}

function digest(value: unknown): string {
  return 'sha256:' + bytesToHex(sha256(utf8ToBytes(canonicalize(value))));
}

function validDigest(s: unknown): boolean {
  return typeof s === 'string' && /^sha256:[a-f0-9]{64}$/.test(s);
}

// Snapshot plain data once. Never call accessors, overridden array methods or toJSON.
// The descriptor graph has separate 64-module/256-edge bounds before hashing or traversal.
function snapshot(value: unknown, budget: { left: number }, depth = 0): unknown {
  requireValid(--budget.left >= 0 && depth <= 8);
  if (value === null || typeof value === 'boolean' || unsigned(value)) return value;
  if (typeof value === 'string') {
    requireValid(value.length <= 4096 && (budget.left -= value.length) >= 0);
    return value;
  }
  requireValid(value !== null && typeof value === 'object');
  const array = Array.isArray(value);
  const proto: unknown = Object.getPrototypeOf(value);
  requireValid(array ? proto === Array.prototype && value.length <= 64 : proto === null || proto === Object.prototype);
  const keys = Reflect.ownKeys(value);
  requireValid(array ? keys.length === value.length + 1 : keys.length <= 64);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const items: unknown[] = [];
  for (const k of keys) {
    if (array && k === 'length') continue;
    requireValid(typeof k === 'string' && token(k) && k !== 'constructor' && k !== 'prototype');
    const d = Object.getOwnPropertyDescriptor(value, k);
    requireValid(d?.enumerable && Object.hasOwn(d, 'value'));
    if (array) requireValid(k === String(items.length));
    const entry = snapshot(d.value, budget, depth + 1);
    if (array) items.push(entry);
    else out[k] = entry;
  }
  return array ? items : out;
}

function fields(data: object, required: readonly string[], optional: readonly string[] = []): void {
  requireValid(typeof data === 'object' && data !== null && !Array.isArray(data));
  requireValid(required.every(key => Object.hasOwn(data, key))
    && Object.keys(data).every(key => required.includes(key) || optional.includes(key)));
}

function requireArray(value: unknown): void {
  requireValid(Array.isArray(value));
}

function checkedAssets(assets: readonly AssetRefV1[]): void {
  requireArray(assets);
  const identities = new Set<string>();
  for (const asset of assets) {
    fields(asset, ['schema', 'network', 'asset', 'decimals']);
    requireValid(asset.schema === 'ghostpay.asset-ref/v1' && token(asset.network)
      && /^eip155:[1-9][0-9]{0,15}$/.test(asset.network) && Number.isSafeInteger(Number(asset.network.slice(7))));
    requireValid(unsigned(asset.decimals) && asset.decimals <= 255 && (asset.asset === 'native'
      ? asset.decimals === 18 : token(asset.asset) && /^0x[0-9a-f]{40}$/.test(asset.asset) && !/^0x0+$/.test(asset.asset)));
    const id = asset.network + '/' + asset.asset;
    requireValid(!identities.has(id));
    identities.add(id);
  }
}

function checkedIds(ids: readonly string[]): void {
  requireArray(ids);
  requireValid(ids.every(id => MODULES.has(id)) && new Set(ids).size === ids.length);
}

function checkedDescriptor(d: CapabilityDescriptorV1): void {
  fields(d, ['schema', 'moduleId', 'implementationVersion', 'evidence', 'chainsAndAssets', 'requires', 'optionalPorts', 'limits', 'reveals'], ['qualificationRef']);
  requireValid(d.schema === 'ghostpay.capability/v1' && MODULES.has(d.moduleId) && token(d.implementationVersion)
    && ['unavailable', 'fixture-only', 'testnet', 'qualified'].includes(d.evidence)
    && (d.qualificationRef === undefined || token(d.qualificationRef)));
  checkedAssets(d.chainsAndAssets);
  checkedIds(d.requires);
  checkedIds(d.optionalPorts);
  requireValid(d.requires.every(id => !d.optionalPorts.includes(id)));
  requireValid(typeof d.limits === 'object' && d.limits !== null && !Array.isArray(d.limits)
    && Object.values(d.limits).every(unsigned));
  requireValid(Array.isArray(d.reveals) && d.reveals.every(s => typeof s === 'string' && s.length > 0 && s.normalize() === s)
    && new Set(d.reveals).size === d.reveals.length);
}

function checkedContext(c: EvidenceContext): void {
  fields(c, ['browserId', 'buildRevision', 'providerId', 'endpointId', 'policyRevision', 'evidenceRevision', 'sessionEpoch', 'asset']);
  requireValid([c.browserId, c.buildRevision, c.policyRevision, c.evidenceRevision].every(token)
    && [c.providerId, c.endpointId].every(id => id === null || token(id)) && unsigned(c.sessionEpoch));
  checkedAssets([c.asset]);
}

function indexRecords<T extends { readonly moduleId: string }>(records: readonly T[], check: (record: T) => void): Map<string, T> {
  requireArray(records);
  const result = new Map<string, T>();
  for (const r of records) {
    check(r);
    requireValid(MODULES.has(r.moduleId) && !result.has(r.moduleId));
    result.set(r.moduleId, r);
  }
  return result;
}

function currentObservation(
  record: ConsentedObservation | undefined, descriptorDigest: string, observationContextDigest: string,
  maxAgeMs: number | undefined, nowMs: number,
): { availability: CapabilityEvaluationV1['availability']; observedAtMs?: number; until: number | null } {
  if (!record?.consented) return { availability: 'untested', until: null };
  const until = maxAgeMs === undefined ? null : Math.min(record.expiresAtMs, record.observedAtMs + maxAgeMs);
  if (record.descriptorDigest !== descriptorDigest || record.observationContextDigest !== observationContextDigest
    || until === null || nowMs < record.observedAtMs || nowMs >= until) {
    return { availability: 'stale', until: null };
  }
  return { availability: record.availability, observedAtMs: record.observedAtMs,
    until: record.availability === 'available' ? until : null };
}

/** Pure bounded evaluation. Input sources must be supplied independently by the composition root. */
export function evaluateCapabilitySet(input: CapabilityInputs): CapabilityResult {
  try {
    // Limit the total input as well as the size of each nested record and string.
    const data = snapshot(input, { left: 1024 * 1024 }) as CapabilityInputs;
    fields(data, ['descriptors', 'enabledModuleIds', 'approvedAssets', 'context', 'registry', 'qualifications', 'observations', 'nowMs']);
    checkedContext(data.context);
    checkedAssets(data.approvedAssets);
    checkedIds(data.enabledModuleIds);
    requireValid(unsigned(data.nowMs));
    const descriptors = indexRecords(data.descriptors, checkedDescriptor);
    requireValid(data.enabledModuleIds.every(id => descriptors.has(id)));
    const enabled = new Set(data.enabledModuleIds);
    requireValid(data.descriptors.reduce((n, d) => n + d.requires.length + d.optionalPorts.length, 0) <= 256);
    const registry = indexRecords(data.registry, r => {
      fields(r, ['moduleId', 'maturity'], ['maxObservationAgeMs']);
      requireValid(MATURITIES.includes(r.maturity) && (r.maxObservationAgeMs === undefined || unsigned(r.maxObservationAgeMs)));
    });
    const qualifications = indexRecords(data.qualifications, r => {
      fields(r, ['moduleId', 'descriptorDigest', 'qualificationRef', 'qualificationContextDigest']);
      requireValid(validDigest(r.descriptorDigest) && token(r.qualificationRef) && validDigest(r.qualificationContextDigest));
    });
    const observations = indexRecords(data.observations, r => {
      fields(r, ['moduleId', 'descriptorDigest', 'observationContextDigest', 'consented', 'availability', 'observedAtMs', 'expiresAtMs']);
      requireValid(validDigest(r.descriptorDigest) && validDigest(r.observationContextDigest)
        && typeof r.consented === 'boolean' && ['available', 'unavailable'].includes(r.availability)
        && unsigned(r.observedAtMs) && unsigned(r.expiresAtMs) && r.observedAtMs <= r.expiresAtMs);
    });

    // Validate the complete declared graph before evaluating, including present optional ports.
    const ordered: CapabilityDescriptorV1[] = [];
    const complete = new Set<string>();
    const visiting = new Set<string>();
    function visit(d: CapabilityDescriptorV1): boolean {
      if (complete.has(d.moduleId)) return true;
      if (visiting.has(d.moduleId)) return false;
      visiting.add(d.moduleId);
      for (const id of [...d.requires, ...d.optionalPorts]) {
        const child = descriptors.get(id);
        if (child && !visit(child)) return false;
      }
      visiting.delete(d.moduleId);
      complete.add(d.moduleId);
      ordered.push(d);
      return true;
    }
    if (!data.descriptors.every(visit)) return { ok: false, code: 'PRESET_DEPENDENCY_CONFLICT' };

    const c = data.context;
    const qualificationContextDigest = digest(['F18/qualification/v1', c.browserId, c.buildRevision, c.providerId,
      c.asset, c.evidenceRevision]);
    const observationContextDigest = digest(['F18/observation/v1', c]);
    const sameAsset = (a: AssetRefV1) => a.network === c.asset.network && a.asset === c.asset.asset && a.decimals === c.asset.decimals;
    const approved = TEST_NETWORKS.has(c.asset.network) && data.approvedAssets.some(sameAsset);
    const rows = new Map<string, CapabilityEvaluationV1>();
    for (const d of ordered) {
      const descriptorDigest = digest(d);
      const policy = registry.get(d.moduleId);
      const proof = qualifications.get(d.moduleId);
      const qualifiedForContext = d.evidence === 'qualified' && proof?.qualificationContextDigest === qualificationContextDigest
        && proof.descriptorDigest === descriptorDigest && proof.qualificationRef === d.qualificationRef;
      const observed = currentObservation(observations.get(d.moduleId), descriptorDigest, observationContextDigest,
        policy?.maxObservationAgeMs, data.nowMs);
      const registryMaturity = policy?.maturity ?? 'unknown';
      const reasons: string[] = [];
      if (STOPPED.has(d.moduleId)) reasons.push('module-excluded');
      for (const required of MODULES.get(d.moduleId)!.hard_dependencies) {
        if (!d.requires.includes(required)) reasons.push('undeclared-dependency:' + required);
      }
      if (!approved || !d.chainsAndAssets.some(sameAsset)) reasons.push('unsupported-asset');
      for (const id of d.requires) {
        if (!enabled.has(id) || !rows.get(id)?.supportedInContext) reasons.push('unsupported-dependency:' + id);
      }
      const supportedInContext = reasons.length === 0;
      if (!enabled.has(d.moduleId)) reasons.push('module-disabled');
      if (!qualifiedForContext) reasons.push('qualification-incomplete');
      if (registryMaturity !== 'existing') reasons.push('maturity-unqualified');
      if (observed.until === null) reasons.push('observation-' + observed.availability);
      let readyUntilMs = observed.until;
      for (const id of d.requires) {
        const until = rows.get(id)?.readyUntilMs;
        if (until == null) reasons.push('dependency-not-ready:' + id);
        else if (readyUntilMs !== null) readyUntilMs = Math.min(readyUntilMs, until);
      }
      rows.set(d.moduleId, Object.freeze({
        version: 1, moduleId: d.moduleId, descriptorDigest, evidence: d.evidence, supportedInContext,
        registryMaturity, availability: observed.availability, observationContextDigest, qualificationContextDigest,
        ...(observed.observedAtMs === undefined ? {} : { observedAtMs: observed.observedAtMs }),
        qualifiedForContext, readyUntilMs: reasons.length ? null : readyUntilMs, reasons: Object.freeze(reasons),
      }));
    }
    const evaluations = Object.freeze([...rows.keys()].sort().map(id => rows.get(id)!));
    return Object.freeze({ ok: true, evaluations,
      descriptorSetDigest: digest(['F18/descriptors/v1', evaluations.map(row => [row.moduleId, row.descriptorDigest])]) });
  } catch {
    return { ok: false, code: 'PRESET_EVIDENCE_INCOMPLETE' };
  }
}
