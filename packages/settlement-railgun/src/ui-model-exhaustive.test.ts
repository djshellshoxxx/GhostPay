// Exhaustiveness of the UI texts (GP-RAILGUN-01, lane UI; REG-2, AB2-R3-05, UI-V2-05). The TypeScript type checker reads
// provider.ts and recovery/** and lists every closed set of text values that an export can return, take or name, wherever
// it is declared (ui-model-lists.testutil.ts). Each list must either have a reviewed UI text per value, or be named below
// with the reason why no user sees it. A new list or a new value fails here until someone writes its text.
import { readFileSync, readdirSync } from 'node:fs';
import {
  ELIGIBILITY_STATUSES, RUNTIME_FEATURES, SETTLEMENT_ERROR_CODES, SETTLEMENT_STATES, SettlementError, isTerminal, type EligibilityResult, type RuntimeReport,
} from '@ghostpay/settlement-provider';
import { describe, expect, it } from 'vitest';
import { RAILGUN_ERROR_MAP, RailgunSettlementError, type RailgunErrorReason } from './errors.js';
import { RECOVERY_REASON_CODES, RailgunRecoveryError, type RecoveryDetail, type RecoveryReason } from './recovery/errors.js';
import type { Reconciliation, ReconciliationDetail, RestoreReport } from './recovery/restore.js';
import { closedLists } from './ui-model-lists.testutil.js';
import {
  authorizationSummary, authorizeProgressView, eligibilityView, feeDisclosureView, localStateView, providerSelectionEntries, reconcileView, reconciliationItemView, recoveryChecklistView,
  restoreReportView, runtimeSupportView, settlementErrorView, transactionStatusView, type AuthorizationSummary, type ReconcileViewInput, type Tone,
} from './ui-model.js';
import { BANNED_COPY, ENABLED, RAILGUN_DESCRIPTOR, SYNTHETIC_NOW, allStrings, preparedFor } from './ui-model.testutil.js';

// ---------------------------------------------------------------------------------------------------------------
// What the source can return

const SRC = new URL('./', import.meta.url);
const FILES = ['provider.ts', ...readdirSync(new URL('recovery/', SRC)).filter((f) => f.endsWith('.ts') && !/\.(test|testutil)\.ts$/.test(f)).map((f) => `recovery/${f}`)].sort();
const { lists: LISTS, unresolved: UNRESOLVED, outside: OUTSIDE } = closedLists(FILES);
const valuesOf = (key: string): readonly string[] => [...(LISTS.get(key) ?? [])];

// ---------------------------------------------------------------------------------------------------------------
// What the UI says

/** What a user reads for one value: at least a label or a sentence, and a tone when the view has one. */
interface Shown {
  readonly texts: readonly string[];
  readonly tone: Tone | null;
}
const shown = (v: object, tone: Tone | null = (v as { tone?: Tone }).tone ?? null): Shown => ({ texts: allStrings(v), tone });

const rc = (over: object): ReconcileViewInput => ({ status: 'needs-scan', evidence: 'none', state: 'included', abandonable: false, feeCheck: 'not-applicable', ...over });
const DIGEST = `sha256:${'ab'.repeat(32)}`;
const rec = (over: object): Reconciliation => ({ intentDigest: DIGEST, chainId: 31337, evidence: 'not-found', outcome: 'unresolved', block: null, recommendedState: null, ...over });
const report = (over: object): RestoreReport => ({
  phase: 'restored', walletFingerprint: DIGEST, inventorySequence: 1, canSpend: false, journalLost: false, flags: [], chains: [], reconciliations: [], unresolved: [], nextInventory: null,
  journalCoverage: 'complete', journalLossAccepted: false, ...over,
});
const DETAIL_OUTCOME: Readonly<Record<ReconciliationDetail | 'possibly-paid-acknowledged' | 'shield-search-missing', string>> = {
  'spender-unbindable': 'unresolved', 'receipt-unbindable': 'unresolved', 'journal-loss-accepted': 'abandoned-watched', 'notes-spent-elsewhere': 'abandoned-watched',
  'possibly-paid-acknowledged': 'abandoned-watched', 'shield-search-missing': 'unresolved',
};

const PREPARED = await preparedFor('deposit', 'self-submission');
/** The review of a payment with one value replaced. Unknown values give the review that offers nothing (UI-V2-06). */
const summaryOf = (over: object, guarantees: object = {}, services: readonly string[] = []): AuthorizationSummary => authorizationSummary({
  prepared: { ...PREPARED, ...over, guarantees: { ...PREPARED.guarantees, ...guarantees } }, chainId: 31337, recipient: '0zk1synthetic', externalServices: services as never,
});
const reviewed = (v: AuthorizationSummary, part: string | undefined): Shown => shown({ part: v.blockedReason ?? part ?? '' }, null);
/** The view of one fee line. */
const feeLine = (over: object, pick: 'label' | 'amountText' | 'payerText' | 'sourceText'): Shown => {
  const [first] = PREPARED.fees.components;
  const v = feeDisclosureView({ ...PREPARED.fees, components: [{ ...first, ...over }] } as never, { requiredKinds: [], nowSeconds: SYNTHETIC_NOW });
  return shown({ part: v.lines[0]?.[pick] ?? v.summary }, null);
};
const selection = (descriptor: object, availability?: object) =>
  providerSelectionEntries([{ descriptor: { ...RAILGUN_DESCRIPTOR, ...descriptor }, activation: ENABLED, ...(availability === undefined ? {} : { availability: availability as never }) }], 31337)[0]!;
const checklist = (kind: string, status: string) => recoveryChecklistView([{ id: 'x', kind: kind as 'chain-state', description: 'Synthetic item', mandatory: true, offlineCapable: false }], { x: status as 'verified' });

/** The view of each list a user can see. The part that must differ between values is selected here. */
const VIEWS: Readonly<Record<string, (value: string) => Shown>> = {
  'provider.ts:ProgressEvent.phase': (phase) => shown({ label: authorizeProgressView({ phase: phase as 'sync', fraction: 0.5 }).label }),
  'provider.ts:ReconcileStatus': (status) => {
    const v = reconcileView(rc({ status }));
    return shown({ label: v.label, summary: v.explanation.summary }, v.tone);
  },
  'provider.ts:ReconcileEvidence': (evidence) => {
    const v = reconcileView(rc({ evidence }));
    return shown({ label: v.label, explanation: v.explanation }, v.tone);
  },
  'provider.ts:FeeCheck': (feeCheck) => {
    const v = reconcileView(rc({ status: 'included', evidence: 'receipt', feeCheck }));
    return shown({ fee: v.feeText ?? v.explanation.summary }, v.tone);
  },
  'recovery/errors.ts:RecoveryReason': (reason) => {
    const v = settlementErrorView(new RailgunRecoveryError(reason as RecoveryReason, 'fixed'));
    return shown({ title: v.title, summary: v.summary }, v.tone);
  },
  'recovery/errors.ts:RecoveryDetail': (detail) => {
    const v = settlementErrorView(new RailgunRecoveryError('INVENTORY_INCOMPLETE', 'fixed', detail as RecoveryDetail));
    return shown({ title: v.title, summary: v.summary }, v.tone);
  },
  'recovery/inventory.ts:JournalCoverage': (journalCoverage) => {
    const v = restoreReportView(report({ journalCoverage }), null);
    return shown({ label: v.phaseLabel, summary: v.summary }, v.tone);
  },
  'recovery/inventory.ts:CompletenessFlag.flag': (flag) => {
    const v = restoreReportView(report({ flags: [{ chainId: 31337, flag }] }), null);
    return shown({ flags: v.flags }, v.tone);
  },
  'recovery/inventory.ts:ScanPlanEntry.source': (source) => {
    const v = restoreReportView(report({ chains: [{ chainId: 31337, startBlock: 1, source, checkpointBlock: 2, scannedToBlock: 2, scannedAt: 3 }] }), null);
    return shown({ networks: v.networks }, v.tone);
  },
  'recovery/restore.ts:RestoreChainStatus.source': (source) => VIEWS['recovery/inventory.ts:ScanPlanEntry.source']!(source),
  'recovery/restore.ts:ReconciliationEvidence': (evidence) => {
    const v = reconciliationItemView(rec({ evidence }));
    return shown({ label: v.label, explanation: v.explanation }, v.tone);
  },
  'recovery/restore.ts:ReconciliationOutcome': (outcome) => {
    const v = reconciliationItemView(rec({ outcome }));
    return shown({ label: v.label, summary: v.explanation.summary }, v.tone);
  },
  'recovery/restore.ts:ReconciliationDetail': (detail) => {
    const v = reconciliationItemView(rec({ detail, outcome: DETAIL_OUTCOME[detail as ReconciliationDetail] ?? 'unresolved' }));
    return shown({ label: v.label, explanation: v.explanation }, v.tone);
  },
  'recovery/restore.ts:assessLocalState.status': (status) => {
    const v = localStateView({ chainId: 31337, status: status as 'consistent' });
    return shown({ label: v.label, summary: v.explanation.summary }, v.tone);
  },
  'recovery/state.ts:RESTORE_PHASES': (phase) => {
    const v = restoreReportView(report({ phase }), null);
    return shown({ label: v.phaseLabel, summary: v.summary }, v.tone);
  },
  'settlement-provider:SETTLEMENT_ERROR_CODES': (code) => {
    // Not with the constructor, which turns an unknown code into INVALID_INPUT.
    const v = settlementErrorView(Object.create(SettlementError.prototype, { code: { value: code } }));
    return shown({ title: v.title, summary: v.summary }, v.tone);
  },
  'settlement-provider:SETTLEMENT_STATES': (state) => {
    const v = transactionStatusView({ state: state as 'draft' });
    return shown({ label: v.label, summary: v.explanation.summary }, v.tone);
  },
  'settlement-provider:ELIGIBILITY_STATUSES': (status) => {
    const v = eligibilityView({ status, reason: 'synthetic', source: 'synthetic', checkedAt: SYNTHETIC_NOW } as EligibilityResult, 'not-required', SYNTHETIC_NOW, 60);
    return shown({ label: v.label, summary: v.explanation.summary }, v.tone);
  },
  'settlement-provider:OPERATIONS': (operation) => {
    const v = summaryOf({ operation });
    return reviewed(v, v.operationText);
  },
  'settlement-provider:SUBMISSION_MODES': (submission) => {
    const v = summaryOf({ submission });
    return reviewed(v, v.submissionText);
  },
  'settlement-provider/provider:PreparedStep.kind': (kind) => {
    const v = summaryOf({ steps: [{ kind, description: 'Synthetic step' }] });
    return reviewed(v, v.signs[0]?.kindText);
  },
  'settlement-provider:DATA_ITEMS': (item) => {
    const v = summaryOf({}, { hiddenOnChain: [item] });
    return reviewed(v, v.hiddenOnChain[0]);
  },
  'settlement-provider/provider:Observer': (party) => {
    const v = summaryOf({}, { visibleTo: [{ party, items: ['amount'] }] });
    return reviewed(v, v.observers.find((o) => o.party === party)?.partyText);
  },
  'settlement-provider:EXTERNAL_PARTIES': (party) => {
    const v = summaryOf({}, { visibleTo: [] }, [party]);
    return reviewed(v, v.acknowledgements.find((a) => a.id === 'external-services')?.text);
  },
  'settlement-provider/provider:PrivacyGuarantees.atRest.party': (party) => {
    const v = summaryOf({}, { atRest: [{ party, items: ['amount'] }] });
    return reviewed(v, v.atRest[0]?.partyText);
  },
  'settlement-provider:FEE_KINDS': (kind) => feeLine({ kind }, 'label'),
  'settlement-provider/fees:FeeAmount.kind': (kind) => feeLine({ amount: { kind, value: 5n, min: 1n, max: 2n } }, 'amountText'),
  'settlement-provider/fees:FeeComponent.payer': (payer) => feeLine({ payer }, 'payerText'),
  'settlement-provider/fees:FeeComponent.source': (source) => feeLine({ source }, 'sourceText'),
  'settlement-provider/provider:ProviderFamily': (family) => {
    const v = selection({ family });
    return shown({ name: v.name }, null);
  },
  'settlement-provider/provider:ProviderMaturity': (maturity) => {
    const v = selection({ maturity });
    return shown({ maturity: v.maturityText }, null);
  },
  'settlement-provider/provider:ProviderAvailability.status': (status) => {
    const v = selection({}, { status, reason: 'synthetic reason' });
    return shown({ badge: v.badgeText, summary: v.why.summary }, v.selectable && status === 'available' ? null : v.tone);
  },
  'settlement-provider:RUNTIME_FEATURES': (feature) => {
    const all = Object.fromEntries(RUNTIME_FEATURES.map((f) => [f, true])) as unknown as RuntimeReport;
    const v = runtimeSupportView([feature as 'bigint'], { ...all, [feature]: false }, { probe: 'active' });
    return shown({ missing: v.missing.map((m) => m.text).join(' ') || v.summary }, null);
  },
  'settlement-provider/recovery:RecoveryKind': (kind) => {
    const v = checklist(kind, 'verified');
    return shown({ kind: v.items[0]?.kindText ?? v.summary }, null);
  },
  'settlement-provider/recovery:InventoryStatus': (status) => {
    const v = checklist('chain-state', status);
    return shown({ status: v.items[0]?.statusText ?? v.summary }, null);
  },
};

/** Lists of lane R3SR (AB2-R3-02), which is not merged yet. They may be missing; after the merge they belong in NOT_SHOWN. */
const NOT_SHOWN_AFTER_MERGE: Readonly<Record<string, string>> = {
  'settlement-provider/lifecycle:PossiblyPaidAbandonEvidence.receiptFound': 'one fixed value in the journal',
};

/** Closed lists that no view renders, each with the reason. */
const NOT_SHOWN: Readonly<Record<string, string>> = {
  'artifacts.ts:Sha256Port.digest.algorithm': 'name of the hash for the browser',
  'deployment.ts:DeploymentStatus': 'the provider refuses a deployment that does not fit before it starts',
  'port.ts:ChainReceipt.status': 'engine port; the user sees the reconcile evidence',
  'port.ts:GasEstimateRequest.operation': 'engine port; the user sees the settlement operation',
  'port.ts:OutputPoiStatus': 'engine port; the user sees the eligibility status',
  'port.ts:OutputRole': 'engine port; checked against the reviewed payment',
  'port.ts:PoiNodeStatus': 'engine port; the user sees the eligibility status',
  'port.ts:SnarkjsProof.curve': 'proof format',
  'port.ts:SnarkjsProof.pi_a': 'proof format',
  'port.ts:SnarkjsProof.pi_b': 'proof format',
  'port.ts:SnarkjsProof.protocol': 'proof format',
  'settlement-provider:CAPABILITIES': 'for the caller; the review names the operation and the services',
  'settlement-provider/lifecycle:RevertedReplayableAbandonEvidence.receiptFound': 'one fixed value in the journal',
  'settlement-provider/lifecycle:DigestPort.digest.algorithm': 'name of the hash for the browser',
  'settlement-provider/provider:CapabilityStatus': 'for the caller; the provider entry says why it cannot be used',
  'recovery/backup.ts:MnemonicBackupConfirmation.method': 'one fixed value: how the backup was confirmed',
  'recovery/inventory.ts:IntentClass': 'internal grouping of settlement states; the user sees the state',
  'recovery/restore.ts:ReceiptEvidence.status': 'adapter input; the user sees the reconciliation evidence',
};

const UNKNOWN_VALUES = ['new-value', '', 'constructor', '__proto__', 'toString'] as const;

const check = (key: string, value: string, s: Shown): void => {
  expect(s.texts.length, `${key} ${value}`).toBeGreaterThan(0);
  for (const t of s.texts) {
    expect(t, `${key} ${value}`).toMatch(/\S/);
    expect(t, `${key} ${value}`).not.toMatch(BANNED_COPY);
  }
};

describe('REG-2 / AB2-R3-05: every value that provider.ts and recovery/** can return has its own reviewed text', () => {
  const plain = (lists: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string> => Object.fromEntries([...lists].map(([k, v]) => [k, [...v].sort().join(' ')]));

  it('exhaustive / UI-V2-05: the type checker finds a list however it is written and wherever it is declared', () => {
    const r = closedLists(['zz-a.ts'], {
      'zz-a.ts': [
        "import type { Far, FarShape } from './zz-b.js'; import { TABLE } from './zz-b.js';", "export type A = 'a' | ('b' | 'c');", "interface Local { readonly s: 'd' | 'd2' | null; readonly p: A['length']; q: Pick<Local, 's'>; }",
        "export const P = Object.freeze(['e', 'f'] as const);", "export const ONE = 'one';", 'export const SETTINGS = { mode: ONE } as const;',
        "export function g(x: 'h'): readonly Local[] { type Inner = 'i'; return [] as Inner[] as never; }", "type Unused = 'j' | 'j2';", "const KEYS = ['k', 'k2'] as const;", "export const h = (o: { kind: 'l' }): void => undefined;",
        'export interface Uses { far: Far; keys: keyof typeof TABLE; shape: Promise<FarShape>; map: ReadonlyMap<string, readonly FarShape[]>; same: A; table: Record<string, "n" | "o"> }',
        "type Hidden = 'p' | 'q'; interface HiddenShape { deep: { x?: 'r' | 's' } }", 'export { type Hidden as Shown, type HiddenShape };', "export type { Passed } from './zz-b.js';",
        'export class C { #own: "t" | "u" = "t"; private old: "v" | "w" = "v"; get(): "x" | "y" { return "x"; } }', 'export type Text = `z-${"1" | "2"}`; export type Open = string;',
      ].join('\n'),
      'zz-b.ts': "export type Far = 'far1' | 'far2'; export const TABLE = { k1: 1, k2: 2 } as const; export interface FarShape { readonly kind: 'fs1' | 'fs2' } export type Passed = 'pa1' | 'pa2'; export type NotUsed = 'nu1' | 'nu2';",
    });
    expect(r.unresolved).toEqual([]);
    expect(plain(r.lists)).toEqual({
      'zz-a.ts:A': 'a b c', 'zz-a.ts:P': 'e f', 'zz-a.ts:Local.s': 'd d2', 'zz-a.ts:Local.q.s': 'd d2', 'zz-a.ts:g.x': 'h', 'zz-a.ts:h.o.kind': 'l', 'zz-b.ts:Far': 'far1 far2', 'zz-a.ts:Uses.keys': 'k1 k2', 'zz-b.ts:FarShape.kind': 'fs1 fs2',
      'zz-a.ts:Uses.table.[key]': 'n o', 'zz-a.ts:Hidden': 'p q', 'zz-a.ts:HiddenShape.deep.x': 'r s', 'zz-b.ts:Passed': 'pa1 pa2', 'zz-a.ts:C.get': 'x y', 'zz-a.ts:Text': 'z-1 z-2',
    });
  });

  it('exhaustive / UI-V2-05: a place that the checker cannot resolve is reported, so no list can hide there', () => {
    const r = closedLists(['zz-a.ts'], { 'zz-a.ts': "import type { Gone } from './zz-gone.js'; export interface A { gone: Gone; open: any; fine: unknown }\nexport { Nothing } from './zz-gone.js';" });
    expect(r.unresolved).toEqual(expect.arrayContaining(['zz-a.ts:A.gone', 'zz-a.ts:A.open']));
    expect(r.unresolved.length).toBeGreaterThan(2);
    expect(r.unresolved).not.toContain('zz-a.ts:A.fine');
    expect(closedLists(['zz-missing.ts']).unresolved).toEqual(['zz-missing.ts']);
  });

  it('exhaustive / UI-V2-05: a list added to provider.ts in any of these ways fails the check below (changed copy of the real source)', () => {
    const provider = readFileSync(new URL('provider.ts', SRC), 'utf8');
    const changed = closedLists(FILES, {
      'provider.ts': `${provider}\nimport type { FarReason } from './zz-far.js'; import { FAR_TABLE } from './zz-far.js';\nexport interface AddedResult { readonly why: FarReason; readonly which: keyof typeof FAR_TABLE }\ntype AddedKind = 'ak1' | 'ak2';\nexport { type AddedKind };\n`,
      'zz-far.ts': "export type FarReason = 'fr1' | 'fr2'; export const FAR_TABLE = { t1: 1, t2: 2 } as const;",
    });
    expect([...changed.lists.keys()].filter((k) => !LISTS.has(k)).sort()).toEqual(['provider.ts:AddedKind', 'provider.ts:AddedResult.which', 'zz-far.ts:FarReason']);
    expect(changed.unresolved).toEqual([]);
  });

  it('exhaustive: the whole source resolves, and no object type of another package is skipped', () => {
    expect(FILES).toEqual(expect.arrayContaining(['provider.ts', 'recovery/errors.ts', 'recovery/inventory.ts', 'recovery/restore.ts', 'recovery/state.ts']));
    expect(UNRESOLVED).toEqual([]);
    expect(OUTSIDE).toEqual([]);
    expect(LISTS.size).toBeGreaterThan(40);
  });

  it('exhaustive: each closed list in the source is rendered by a view or named with a reason, and nothing stale is listed', () => {
    const known = [...Object.keys(VIEWS), ...Object.keys(NOT_SHOWN)];
    expect([...LISTS.keys()].filter((k) => !known.includes(k) && !Object.hasOwn(NOT_SHOWN_AFTER_MERGE, k)), 'new list without a UI text').toEqual([]);
    expect(known.filter((k) => !LISTS.has(k)), 'listed here but gone from the source').toEqual([]);
    expect(new Set(known).size).toBe(known.length);
  });

  it('exhaustive: each value has its own text, different from every other value and from the unknown-value text', () => {
    for (const [key, view] of Object.entries(VIEWS)) {
      const seen = new Map<string, string>();
      for (const value of valuesOf(key)) {
        const s = view(value);
        check(key, value, s);
        const text = s.texts.join(' | ');
        expect(seen.get(text), `${key}: ${value} has the text of another value`).toBeUndefined();
        seen.set(text, value);
      }
      for (const value of UNKNOWN_VALUES) expect(seen.has(view(value).texts.join(' | ')), `${key}: a known value uses the text of the unknown "${value}"`).toBe(false);
    }
  });

  it('exhaustive: an unknown value renders a fail-closed text, never blank, never a success tone, never the raw value', () => {
    for (const [key, view] of Object.entries(VIEWS)) {
      for (const value of UNKNOWN_VALUES) {
        const s = view(value);
        check(key, value, s);
        if (s.tone !== null) expect(['warning', 'danger'], `${key} "${value}"`).toContain(s.tone);
        if (value !== '') expect(s.texts.join(' '), key).not.toContain(value);
      }
    }
  });
});

describe('REG-2 / REG-09: every error code, reason, state and eligibility status has its own text', () => {
  const own = (views: readonly (readonly [string, object])[]): void => {
    const seen = new Set(views.map(([, v]) => allStrings(v).join(' | ')));
    expect(seen.size).toBe(views.length);
    for (const [name, v] of views) check('error', name, shown(v));
  };
  const textOf = (e: SettlementError): object => {
    const { title, summary, nextAction, tone } = settlementErrorView(e);
    expect(tone).not.toBe('success');
    return { title, summary, nextAction };
  };

  it('exhaustive: settlement codes, adapter reasons and recovery reasons', () => {
    own(SETTLEMENT_ERROR_CODES.map((c) => [c, textOf(new SettlementError(c, 'fixed'))]));
    own((Object.keys(RAILGUN_ERROR_MAP) as RailgunErrorReason[]).map((r) => [r, textOf(new RailgunSettlementError(r, 'fixed'))]));
    own((Object.keys(RECOVERY_REASON_CODES) as RecoveryReason[]).map((r) => [r, textOf(new RailgunRecoveryError(r, 'fixed'))]));
  });

  it('exhaustive: settlement states and eligibility statuses; only confirmed and verified have the success tone', () => {
    const states = SETTLEMENT_STATES.map((state) => [state, transactionStatusView({ state })] as const);
    own(states.map(([s, v]) => [s, { label: v.label, summary: v.explanation.summary }]));
    expect(states.filter(([, v]) => v.tone === 'success').map(([s]) => s)).toEqual(['confirmed']);
    expect(isTerminal('confirmed')).toBe(true);
    const result = (status: string): EligibilityResult => ({ status, reason: 'synthetic', source: 'synthetic', checkedAt: SYNTHETIC_NOW }) as EligibilityResult;
    const eligibility = ELIGIBILITY_STATUSES.map((status) => [status, eligibilityView(result(status), 'not-required', SYNTHETIC_NOW, 60)] as const);
    own(eligibility.map(([s, v]) => [s, { label: v.label, summary: v.explanation.summary }]));
    expect(eligibility.filter(([, v]) => v.tone === 'success').map(([s]) => s)).toEqual(['verified']);
    for (const value of UNKNOWN_VALUES) {
      expect(transactionStatusView({ state: value as never })).toMatchObject({ tone: 'danger', terminal: false });
      expect(eligibilityView(result(value), 'required', SYNTHETIC_NOW, 60)).toMatchObject({ status: 'unknown', tone: 'danger', canSpend: false });
    }
  });
});
