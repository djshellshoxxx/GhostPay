/**
 * Privacy-mode catalogue: what each way of paying actually protects, what stays public, who must be trusted and what
 * is needed to recover. Exactly three modes. There is no hybrid mode (research decision: no-go). Every displayed line
 * is a P13 copy key, so the forbidden-wording test and the version digest cover all of it. Experimental modes are
 * unavailable in this phase and are never offered for display or selection.
 */
import { findForbiddenWording } from '../../copy.js';
import { check } from './errors.js';
import { copyText, isKnownCopyKey, type P13CopyKey } from './copy.js';
import { digestOf, type Digest } from './asset.js';

/** The three privacy modes. */
export const PRIVACY_MODE_IDS = Object.freeze(['standard', 'confidential-fhe', 'shielded-zk'] as const);

/** Privacy mode id. */
export type PrivacyModeId = (typeof PRIVACY_MODE_IDS)[number];

/** True if `value` is one of the three mode ids (own, exact string match). */
export function isPrivacyModeId(value: unknown): value is PrivacyModeId {
  return typeof value === 'string' && (PRIVACY_MODE_IDS as readonly string[]).includes(value);
}

/** Whether a mode can be selected in this build, with the copy key that says why. */
export interface ModeAvailability {
  readonly state: 'available' | 'unavailable';
  readonly reasonKey: string;
}

/** Display descriptor of one mode. Frozen; every text is the resolved text of a key in `copyKeys`. */
export interface PrivacyModeDescriptor {
  readonly id: PrivacyModeId;
  readonly title: string;
  /** One concise sentence. */
  readonly summary: string;
  readonly protects: readonly string[];
  readonly remainsPublic: readonly string[];
  readonly technology: readonly string[];
  readonly externalParties: readonly string[];
  readonly recoveryDependencies: readonly string[];
  readonly feesAndPerformance: readonly string[];
  readonly whenUnavailable: string;
  /** Expandable technical lines. */
  readonly details: readonly string[];
  readonly availability: ModeAvailability;
  /** Every copy key shown for this mode, in display order (digest input). */
  readonly copyKeys: readonly string[];
}

interface ModeSpec {
  readonly title: P13CopyKey;
  readonly summary: P13CopyKey;
  readonly protects: readonly P13CopyKey[];
  readonly remainsPublic: readonly P13CopyKey[];
  readonly technology: readonly P13CopyKey[];
  readonly externalParties: readonly P13CopyKey[];
  readonly recoveryDependencies: readonly P13CopyKey[];
  readonly feesAndPerformance: readonly P13CopyKey[];
  readonly whenUnavailable: P13CopyKey;
  readonly details: readonly P13CopyKey[];
  readonly availability: { readonly state: 'available' | 'unavailable'; readonly reasonKey: P13CopyKey };
}

const SPECS: Readonly<Record<PrivacyModeId, ModeSpec>> = {
  standard: {
    title: 'P13_MODE_STANDARD_TITLE',
    summary: 'P13_MODE_STANDARD_SUMMARY',
    protects: ['P13_MODE_STANDARD_PROTECTS_1', 'P13_MODE_STANDARD_PROTECTS_2'],
    remainsPublic: ['P13_MODE_STANDARD_PUBLIC_1', 'P13_MODE_STANDARD_PUBLIC_2'],
    technology: ['P13_MODE_STANDARD_TECH_1', 'P13_MODE_STANDARD_TECH_2'],
    externalParties: ['P13_MODE_STANDARD_PARTIES_1', 'P13_MODE_STANDARD_PARTIES_2'],
    recoveryDependencies: ['P13_MODE_STANDARD_RECOVERY_1'],
    feesAndPerformance: ['P13_MODE_STANDARD_FEES_1', 'P13_MODE_STANDARD_FEES_2'],
    whenUnavailable: 'P13_MODE_STANDARD_WHEN_OFF',
    details: ['P13_MODE_STANDARD_DETAIL_1', 'P13_MODE_STANDARD_DETAIL_2', 'P13_MODE_TESTNET_NOT_REVIEWED'],
    availability: { state: 'available', reasonKey: 'P13_MODE_STANDARD_AVAILABLE' },
  },
  // Zama fhEVM / ERC-7984 on Sepolia (CT-1). Preparation is disabled (P13-6), so it is never selectable here.
  'confidential-fhe': {
    title: 'P13_MODE_FHE_TITLE',
    summary: 'P13_MODE_FHE_SUMMARY',
    protects: ['P13_MODE_FHE_PROTECTS_1', 'P13_MODE_FHE_PROTECTS_2'],
    remainsPublic: ['P13_MODE_FHE_PUBLIC_1', 'P13_MODE_FHE_PUBLIC_2', 'P13_MODE_FHE_PUBLIC_3'],
    technology: ['P13_MODE_FHE_TECH_1', 'P13_MODE_FHE_TECH_2', 'P13_MODE_FHE_TECH_3'],
    externalParties: ['P13_MODE_FHE_PARTIES_1', 'P13_MODE_FHE_PARTIES_2', 'P13_MODE_FHE_PARTIES_3', 'P13_MODE_FHE_PARTIES_4', 'P13_MODE_FHE_PARTIES_5', 'P13_MODE_FHE_PARTIES_6'],
    recoveryDependencies: ['P13_MODE_FHE_RECOVERY_1', 'P13_MODE_FHE_RECOVERY_2', 'P13_MODE_FHE_RECOVERY_3', 'P13_MODE_FHE_RECOVERY_4'],
    feesAndPerformance: ['P13_MODE_FHE_FEES_1', 'P13_MODE_FHE_FEES_2', 'P13_MODE_FHE_FEES_3'],
    whenUnavailable: 'P13_MODE_FHE_WHEN_OFF',
    details: ['P13_MODE_FHE_DETAIL_1', 'P13_MODE_FHE_DETAIL_2', 'P13_MODE_FHE_DETAIL_3', 'P13_MODE_FHE_DETAIL_4', 'P13_MODE_FHE_DETAIL_5', 'P13_MODE_TESTNET_NOT_REVIEWED'],
    availability: { state: 'unavailable', reasonKey: 'P13_MODE_FHE_UNAVAILABLE' },
  },
  // Existing shielded pool (Groth16 / BN254): dormant, not wired into any app flow.
  'shielded-zk': {
    title: 'P13_MODE_ZK_TITLE',
    summary: 'P13_MODE_ZK_SUMMARY',
    protects: ['P13_MODE_ZK_PROTECTS_1'],
    remainsPublic: ['P13_MODE_ZK_PUBLIC_1', 'P13_MODE_ZK_PUBLIC_2', 'P13_MODE_ZK_PUBLIC_3'],
    technology: ['P13_MODE_ZK_TECH_1', 'P13_MODE_ZK_TECH_2', 'P13_MODE_ZK_TECH_3'],
    externalParties: ['P13_MODE_ZK_PARTIES_1', 'P13_MODE_ZK_PARTIES_2', 'P13_MODE_ZK_PARTIES_3', 'P13_MODE_ZK_PARTIES_4'],
    recoveryDependencies: ['P13_MODE_ZK_RECOVERY_1', 'P13_MODE_ZK_RECOVERY_2'],
    feesAndPerformance: ['P13_MODE_ZK_FEES_1', 'P13_MODE_ZK_FEES_2'],
    whenUnavailable: 'P13_MODE_ZK_WHEN_OFF',
    details: ['P13_MODE_ZK_DETAIL_1', 'P13_MODE_ZK_DETAIL_2', 'P13_MODE_ZK_DETAIL_3', 'P13_MODE_ZK_DETAIL_4', 'P13_MODE_TESTNET_NOT_REVIEWED'],
    availability: { state: 'unavailable', reasonKey: 'P13_MODE_ZK_UNAVAILABLE' },
  },
};

/** Resolves one copy key, refusing unknown keys and wording that makes a forbidden claim. */
function line(key: string): string {
  check(isKnownCopyKey(key), 'P13_UNSUPPORTED', 'unknown copy key');
  const text = copyText(key) ?? '';
  check(findForbiddenWording(text) === null, 'P13_UNSUPPORTED', 'copy makes a forbidden claim');
  return text;
}

function lines(keys: readonly string[]): readonly string[] {
  return Object.freeze(keys.map(line));
}

function build(id: PrivacyModeId): PrivacyModeDescriptor {
  const s = SPECS[id];
  const copyKeys = [
    s.title,
    s.summary,
    ...s.protects,
    ...s.remainsPublic,
    ...s.technology,
    ...s.externalParties,
    ...s.recoveryDependencies,
    ...s.feesAndPerformance,
    s.whenUnavailable,
    ...s.details,
    s.availability.reasonKey,
  ];
  return Object.freeze({
    id,
    title: line(s.title),
    summary: line(s.summary),
    protects: lines(s.protects),
    remainsPublic: lines(s.remainsPublic),
    technology: lines(s.technology),
    externalParties: lines(s.externalParties),
    recoveryDependencies: lines(s.recoveryDependencies),
    feesAndPerformance: lines(s.feesAndPerformance),
    whenUnavailable: line(s.whenUnavailable),
    details: lines(s.details),
    availability: Object.freeze({ state: s.availability.state, reasonKey: s.availability.reasonKey }),
    copyKeys: Object.freeze(copyKeys),
  });
}

/**
 * All three mode descriptors, in display order.
 * @throws {P13Error} `P13_UNSUPPORTED` if a copy line is unknown or makes a forbidden claim (a copy regression cannot ship).
 */
export function privacyModes(): readonly PrivacyModeDescriptor[] {
  return Object.freeze(PRIVACY_MODE_IDS.map(build));
}

/**
 * The modes a user may pick and display. Only modes whose availability is `available` are returned; unavailable
 * experimental modes are never listed for display. In this phase the gate refuses every settlement operation and no
 * protocol is built for the other modes, so no gate configuration can widen the result: `gateConfig` is accepted for
 * the composition root's call shape and deliberately cannot enable anything (fail closed, malformed input included).
 */
export function selectableModes(gateConfig: unknown): readonly PrivacyModeDescriptor[] {
  void gateConfig;
  return Object.freeze(privacyModes().filter((m) => m.availability.state === 'available'));
}

/**
 * Version digest of a mode as shown: every field plus the exact text of every line, so any wording or field change
 * invalidates a stored acknowledgement. Identifies what was shown; it is not a signature (same caveat as the P13
 * disclosure digest).
 * @throws {P13Error} `P13_UNSUPPORTED` for an unknown mode or an unknown copy key.
 */
export function modeDisclosureDigest(mode: PrivacyModeId | PrivacyModeDescriptor): Digest {
  const d = typeof mode === 'string' ? (isPrivacyModeId(mode) ? build(mode) : null) : mode;
  check(d !== null && typeof d === 'object' && isPrivacyModeId(d.id), 'P13_UNSUPPORTED', 'unknown privacy mode');
  const keys: readonly unknown[] = d.copyKeys;
  check(Array.isArray(keys) && keys.every((k): k is string => typeof k === 'string' && isKnownCopyKey(k)), 'P13_UNSUPPORTED', 'unknown copy key');
  return digestOf({ mode: d, lines: (keys as readonly string[]).map((key) => ({ key, text: copyText(key) ?? '' })) });
}
