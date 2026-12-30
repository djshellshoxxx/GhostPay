// Exhaustiveness of the UI texts (GP-RAILGUN-01, lane UI; REG-2, AB2-R3-05). The test reads the source of provider.ts and
// recovery/** with the TypeScript parser and collects every closed list of text values that an export can return or name.
// Each list must either have a reviewed UI text per value, or be named below with the reason why no user sees it. A new
// list or a new value fails here until someone writes its text.
import { readFileSync, readdirSync } from 'node:fs';
import { ELIGIBILITY_STATUSES, SETTLEMENT_ERROR_CODES, SETTLEMENT_STATES, SettlementError, isTerminal, type EligibilityResult } from '@ghostpay/settlement-provider';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { RAILGUN_ERROR_MAP, RailgunSettlementError, type RailgunErrorReason } from './errors.js';
import { RECOVERY_REASON_CODES, RailgunRecoveryError, type RecoveryDetail, type RecoveryReason } from './recovery/errors.js';
import type { Reconciliation, ReconciliationDetail, RestoreReport } from './recovery/restore.js';
import {
  authorizeProgressView, eligibilityView, localStateView, reconcileView, reconciliationItemView, restoreReportView, settlementErrorView, transactionStatusView, type ReconcileViewInput, type Tone,
} from './ui-model.js';
import { BANNED_COPY, SYNTHETIC_NOW, allStrings } from './ui-model.testutil.js';

// ---------------------------------------------------------------------------------------------------------------
// What the source can return

const SRC = new URL('./', import.meta.url);
const FILES = ['provider.ts', ...readdirSync(new URL('recovery/', SRC)).filter((f) => f.endsWith('.ts') && !/\.(test|testutil)\.ts$/.test(f)).map((f) => `recovery/${f}`)].sort();

const literals = (t: ts.TypeNode): readonly string[] =>
  ts.isUnionTypeNode(t) ? t.types.flatMap(literals) : ts.isParenthesizedTypeNode(t) ? literals(t.type) : ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) ? [t.literal.text] : [];
/** `T['key']`, `Pick<T, 'key'>` and `Omit<T, 'key'>` name fields, not values. */
const namesFields = (n: ts.Node): boolean =>
  ts.isIndexedAccessTypeNode(n.parent) || (ts.isTypeReferenceNode(n.parent) && ['Pick', 'Omit', 'Exclude', 'Extract'].includes(n.parent.typeName.getText()));
const stringArray = (n: ts.Expression): readonly string[] | null => {
  if (ts.isCallExpression(n) && n.expression.getText() === 'Object.freeze' && n.arguments[0] !== undefined) return stringArray(n.arguments[0]);
  if (ts.isAsExpression(n)) return n.type.getText() === 'const' ? stringArray(n.expression) : null;
  return ts.isArrayLiteralExpression(n) && n.elements.length > 0 && n.elements.every((e) => ts.isStringLiteral(e)) ? n.elements.map((e) => (e as ts.StringLiteral).text) : null;
};
const named = (n: ts.Node): string | null =>
  (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isPropertySignature(n) || ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n) || ts.isParameter(n)) && n.name !== undefined
    ? n.name.getText() : null;

type Declared = ts.InterfaceDeclaration | ts.TypeAliasDeclaration | ts.FunctionDeclaration | ts.VariableStatement;
const isDeclared = (n: ts.Node): n is Declared => ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isFunctionDeclaration(n) || ts.isVariableStatement(n);
const isExported = (n: Declared): boolean => n.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
const declaredNames = (n: Declared): readonly string[] => (ts.isVariableStatement(n) ? n.declarationList.declarations.map((d) => d.name.getText()) : [n.name?.getText() ?? '']);
/** Types and signatures only: a function body and the fields inside it cannot be named by a caller. */
const isBody = (n: ts.Node): boolean => ts.isBlock(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n);

/** The exported declarations and every local type they refer to. */
function returnable(sf: ts.SourceFile): readonly Declared[] {
  const all = sf.statements.filter(isDeclared);
  const out = all.filter(isExported);
  for (const d of out) {
    const visit = (n: ts.Node): void => {
      if (isBody(n)) return;
      if (ts.isTypeReferenceNode(n) || ts.isTypeQueryNode(n)) {
        const name = (ts.isTypeReferenceNode(n) ? n.typeName : n.exprName).getText();
        for (const local of all) if (!out.includes(local) && declaredNames(local).includes(name)) out.push(local); // `out` grows: visited in turn
      }
      ts.forEachChild(n, visit);
    };
    visit(d);
  }
  return out;
}

/** `file:path.to.type` -> its values, for each closed list that the exports of one source text can return or name. */
function closedLists(file: string, text: string): ReadonlyMap<string, ReadonlySet<string>> {
  const out = new Map<string, Set<string>>();
  const add = (path: readonly string[], values: readonly string[]): void => {
    const key = `${file}:${path.join('.')}`;
    out.set(key, new Set([...(out.get(key) ?? []), ...values]));
  };
  const visit = (n: ts.Node, path: readonly string[]): void => {
    if (isBody(n)) return;
    const name = named(n);
    const here = name === null ? path : [...path, name];
    if (ts.isVariableDeclaration(n) && n.initializer !== undefined && n.type === undefined) {
      const values = stringArray(n.initializer);
      if (values !== null) return add(here, values);
    }
    if ((ts.isUnionTypeNode(n) || ts.isLiteralTypeNode(n)) && !namesFields(n)) {
      const values = literals(n);
      if (values.length > 0) return add(here, values);
    }
    if (ts.isIndexedAccessTypeNode(n)) return visit(n.objectType, here);
    ts.forEachChild(n, (c) => visit(c, here));
  };
  for (const d of returnable(ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true))) visit(d, []);
  return out;
}
const LISTS = new Map(FILES.flatMap((f) => [...closedLists(f, readFileSync(new URL(f, SRC), 'utf8'))]));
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
};

/** Closed lists that no view renders, each with the reason. */
const NOT_SHOWN: Readonly<Record<string, string>> = {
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
  it('exhaustive: the parser finds the closed lists it is meant to find', () => {
    const text = [
      "export type A = 'a' | ('b' | 'c');", "interface Local { readonly s: 'd' | null; readonly p: A['length']; q: Pick<Local, 's'>; }", "export const P = Object.freeze(['e', 'f'] as const);",
      "export function g(x: 'h'): readonly Local[] { type Inner = 'i'; return [] as Inner[] as never; }", "type Unused = 'j';", "const KEYS = ['k'] as const;",
      "export const h = (o: { kind: 'l' }): void => undefined;",
    ].join('\n');
    expect([...closedLists('x.ts', text)].map(([k, v]) => [k, [...v]])).toEqual([['x.ts:A', ['a', 'b', 'c']], ['x.ts:P', ['e', 'f']], ['x.ts:g.x', ['h']], ['x.ts:Local.s', ['d']]]);
    expect(FILES).toEqual(expect.arrayContaining(['provider.ts', 'recovery/errors.ts', 'recovery/inventory.ts', 'recovery/restore.ts', 'recovery/state.ts']));
  });

  it('exhaustive: each closed list in the source is rendered by a view or named with a reason, and nothing stale is listed', () => {
    const known = [...Object.keys(VIEWS), ...Object.keys(NOT_SHOWN)];
    expect([...LISTS.keys()].filter((k) => !known.includes(k)), 'new list without a UI text').toEqual([]);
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
