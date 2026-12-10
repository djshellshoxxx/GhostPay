/**
 * PL-7 parity: every `profileRule` refinement declared by this package's chain rules is checked against the
 * canonical `RULES` of `@ghostpay/privacy-profiles`.
 *
 * Source: adapted from the PL-7 canonical-refinement test of draft PR #855 (head 67fe483c, branch
 * feat/f18-dormant-app-integration) in this same repository (djshellshoxxx/GhostPay), not third-party code.
 * That draft only compared severity and the per-id `profileRule` of the profile package's own chain rules; this file
 * adds the exact key id check (reviewed exceptions pinned), pinned classification of every chain rule and every
 * profile rule so a new entry on either side fails here until someone classifies it, a relation/effect/key
 * comparison against the profile package's own chain rules (known divergences pinned), a content check that the
 * built `dist` still matches `rules.ts`, and the dormant-boundary checks.
 *
 * Dormant: `@ghostpay/privacy-profiles` is a devDependency of this package, imported by tests only. No runtime
 * import, no apps/web wiring, no activation.
 *
 * What this does NOT prove: that the local restatement in `profile.ts` (`evaluateSelection`) fires the same
 * conditions as the canonical `when` predicates, that pipeline projections reach every rule, or anything about live
 * providers, apps or deployed behaviour. It compares rule metadata (id, kind, code, key, ack) only. Profile rules
 * R-02 and R-41..R-46 have no restatement tagged with their id in this package (see the package README, Limits,
 * and DEVIATIONS C.15): they are pinned below as unrefined, which proves nothing about their enforcement.
 *
 * The profile package is read from its built `dist` (its package `main`), so it must be built first
 * (`npm run build:libs`, or `npm run build -w @ghostpay/privacy-profiles`). Staleness is checked by content (`rules.ts`
 * against the loaded `RULES`), not by file mtime: the CI setup action restores every package's
 * `dist` from a cache keyed on the sources, so a restored `dist` is older than the freshly checked-out `src` and an
 * mtime comparison would fail on every cache hit. Staleness is checked on the fields this file consumes: rule id, key,
 * kind, code and `then.ack`. `when`, `then` predicates other than `ack`, and `specRef` are not compared.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAIN_RULES as PROFILE_CHAIN_RULES, RULES, type RuleDef } from '@ghostpay/privacy-profiles';
import { afterAll, describe, expect, it } from 'vitest';
import { CHAIN_RULES, type Effect } from './chainRules.js';

type Severity = 'warn' | 'ack' | 'block';
type Family = 'err' | 'warn' | 'ack';

const RANK: Readonly<Record<Effect, number>> = { none: 0, warn: 1, ack: 2, block: 3 };

/**
 * Chain rule id -> profile rule id it refines. Pinned on purpose: a new or changed `profileRule` in
 * `chainRules.ts` fails until a person reads the refined RULES entry and updates this table.
 */
const REFINEMENTS: Readonly<Record<string, string>> = {
  'C-01': 'R-08',
  'C-02': 'R-09',
  'C-05': 'R-04',
  'C-10': 'R-18',
  'C-12': 'R-17',
  'C-13': 'R-11',
  'C-13-unwrap': 'R-11',
  'C-16': 'R-12',
  'C-17': 'R-16',
  'C-18': 'R-14',
  'C-19': 'R-15',
  'C-20': 'R-32',
  'C-22': 'R-20',
  'C-25': 'R-36',
  'C-26': 'R-10',
  'C-28': 'R-34',
  'C-29': 'R-03',
  'C-30': 'R-07',
  'C-32': 'R-31',
};

/**
 * Chain rules that declare no profile counterpart today. Pinned so a new chain rule must be classified: either give
 * it a `profileRule` (and a REFINEMENTS row) or list it here. This records the declared state, it does not claim
 * that no profile rule is related.
 */
const CHAIN_ONLY: readonly string[] = [
  'C-03',
  'C-04',
  'C-06',
  'C-07',
  'C-08',
  'C-09',
  'C-10-fan',
  'C-11',
  'C-14',
  'C-15',
  'C-15-eq',
  'C-23',
  'C-24',
  'C-27',
  'C-34',
  'C-35',
];

/**
 * Profile rules that no chain rule refines today. Pinned so a new `RULES` entry must be classified: refine it from a
 * chain rule (REFINEMENTS) or list it here. Membership here does not mean the pipeline restates the rule locally:
 * `profile.ts` has no restatement tagged R-02 or R-41..R-46, and R-21, R-23..R-25, R-27, R-33, R-38 are documented
 * there as not pipeline-projected (see the package README, Limits).
 */
const UNREFINED_PROFILE_RULES: readonly string[] = [
  'R-01',
  'R-02',
  'R-05',
  'R-06',
  'R-13',
  'R-19',
  'R-21',
  'R-22',
  'R-23',
  'R-24',
  'R-25',
  'R-26',
  'R-27',
  'R-28',
  'R-29',
  'R-30',
  'R-33',
  'R-35',
  'R-37',
  'R-38',
  'R-39',
  'R-40',
  'R-41',
  'R-42',
  'R-43',
  'R-44',
  'R-45',
  'R-46',
];

/**
 * Chain rules allowed to be stricter than the profile rule they refine, with the reason. Empty today: every
 * refinement agrees with its profile rule. A silent change (for example the profile package loosening a rule) is
 * not accepted as "stricter"; it must be recorded here.
 */
const INTENTIONALLY_STRICTER: ReadonlyMap<string, string> = new Map<string, string>();

interface KeyException {
  readonly chainKey: string;
  readonly profileKey: string;
  readonly reason: string;
}

/**
 * Chain rules whose key id differs from the key of the profile rule they refine, on purpose. Both ids are pinned: a
 * rename on either side (or the two becoming equal, which makes the row stale) fails until someone reviews it. Every
 * other refinement must use the exact key id of its profile rule (the acknowledgement key for an ack rule).
 */
const KEY_EXCEPTIONS: ReadonlyMap<string, KeyException> = new Map<string, KeyException>([
  [
    'C-13',
    {
      chainKey: 'privacy.err.chain.ctToPool',
      profileKey: 'privacy.err.conflict.ctNoPoolOrHops',
      reason:
        'chain-level message for a confidential step before a pool step; R-11 is the option-level conflict message. ' +
        'The privacy-profiles chain rule C-13 uses the same chain key.',
    },
  ],
  [
    'C-13-unwrap',
    {
      chainKey: 'privacy.err.chain.ctToPool',
      profileKey: 'privacy.err.conflict.ctNoPoolOrHops',
      reason: 'rule added by this build (DEVIATIONS B); reuses the C-13 chain key.',
    },
  ],
]);

type Compared = 'relation' | 'effect' | 'key';
const COMPARED: readonly Compared[] = ['relation', 'effect', 'key'];

type Divergence = Partial<
  Record<Compared, { readonly local: string | null; readonly canonical: string | null }>
>;

interface PinnedDivergence {
  readonly diff: Divergence;
  readonly reason: string;
}

/**
 * Chain rules that exist in both packages but differ in relation, effect or key from the privacy-profiles chain rule
 * of the same id. Observed, not endorsed: none of these refines a profile rule (a refining rule must agree), and each
 * is listed for owner review in DEVIATIONS C.15. Pinned so any other divergence, or one of these changing or
 * disappearing, fails until someone reviews it.
 */
const PINNED_DIVERGENCES: ReadonlyMap<string, PinnedDivergence> = new Map<string, PinnedDivergence>([
  [
    'C-09',
    {
      diff: {
        key: {
          local: 'privacy.err.conflict.poolDepositSponsored',
          canonical: 'privacy.err.conflict.poolPayPayerMode',
        },
      },
      reason: 'local key is one of the keys added by this build (DEVIATIONS B).',
    },
  ],
  [
    'C-11',
    {
      diff: { key: { local: null, canonical: 'privacy.warn.amountTimingMatch' } },
      reason: 'both effects are none; the local rule has no key, the canonical rule carries a warning key.',
    },
  ],
  [
    'C-15',
    {
      diff: {
        key: { local: 'privacy.warn.wrapUnwrapPublic', canonical: 'privacy.warn.chain.amountContinuity' },
      },
      reason:
        'C-15 is split locally into C-15 and C-15-eq (DEVIATIONS B); the local warning key differs from the canonical one.',
    },
  ],
  [
    'C-24',
    {
      diff: {
        effect: { local: 'none', canonical: 'warn' },
        key: { local: null, canonical: 'privacy.warn.payjoinNoSilentPayment' },
      },
      reason: 'the local rule is informational (effect none, no key); the canonical rule warns.',
    },
  ],
]);

interface ChainRuleLike {
  readonly id: string;
  readonly relation: string;
  readonly effect: string;
  readonly key: string | null;
}

/** Per rule id present in both lists, the fields of {@link COMPARED} that differ. Ids with no difference are absent. */
function divergences(
  local: readonly ChainRuleLike[],
  canonical: readonly ChainRuleLike[],
): Record<string, Divergence> {
  const out: Record<string, Divergence> = {};
  for (const l of local) {
    const c = canonical.find((x) => x.id === l.id);
    if (c === undefined) continue;
    const diff: { -readonly [K in Compared]?: { local: string | null; canonical: string | null } } = {};
    for (const f of COMPARED) if (l[f] !== c[f]) diff[f] = { local: l[f], canonical: c[f] };
    if (Object.keys(diff).length > 0) out[l.id] = diff;
  }
  return out;
}

const profileRule = (id: string): RuleDef | undefined => RULES.find((r) => r.id === id);

/** What a rule does when it fires, read from its data: ack requirement, explicit code, else its kind. */
function profileSeverity(r: RuleDef): Severity {
  if (r.kind === 'requires' && r.then !== undefined && 'ack' in r.then) return 'ack';
  if (r.code !== undefined) return r.code.startsWith('W_') ? 'warn' : 'block';
  return r.kind === 'warn' || r.kind === 'moot' ? 'warn' : 'block';
}

const SEVERITY_FAMILY: Readonly<Record<Severity, Family>> = { block: 'err', warn: 'warn', ack: 'ack' };

function keyFamily(key: string | null): Family | 'none' | 'other' {
  if (key === null) return 'none';
  if (key.startsWith('privacy.err.')) return 'err';
  if (key.startsWith('privacy.warn.')) return 'warn';
  if (key.startsWith('privacy.ack.')) return 'ack';
  return 'other';
}

/** The key a chain rule refining `r` must use: the acknowledgement key for an ack rule, else the rule's own key. */
function canonicalKey(r: RuleDef): string {
  return profileSeverity(r) === 'ack' && r.then !== undefined && 'ack' in r.then ? r.then.ack : r.key;
}

/**
 * The fields of a profile rule that this file consumes (`profileSeverity` reads `kind`, `code` and `then.ack`;
 * `canonicalKey` and the key checks read `key` and `then.ack`), as read from the text of `rules.ts`.
 */
interface SourceRule {
  readonly key: string;
  readonly kind: string;
  readonly code: string | null;
  readonly ack: string | null;
}

/** The same fields taken from a loaded `RuleDef` (the built `dist`). */
type LoadedRule = Pick<RuleDef, 'id' | 'kind' | 'code' | 'then' | 'key'>;

const STALE_FIELDS = ['key', 'kind', 'code', 'ack'] as const;

/**
 * Rule id -> {@link SourceRule} read from the text of `rules.ts`, one chunk per `{ id: 'R-xx', ... }` entry:
 * `key: err('x') | warn('x')`, `kind: '...'`, `code: '...'` (absent -> null) and `then: { ack: '...' }` (absent ->
 * null). A rule whose key or kind cannot be read is left out, so the comparison in {@link staleRules} fails closed if
 * the layout changes. A `code` or `then.ack` written in some other layout reads as null and so also fails closed
 * against a loaded rule that has one.
 */
function sourceRules(text: string): Map<string, SourceRule> {
  const out = new Map<string, SourceRule>();
  for (const chunk of text.split(/(?=\bid: 'R-\d{2}')/)) {
    const id = /^id: '(R-\d{2})'/.exec(chunk)?.[1];
    const key = /\bkey: (err|warn)\('([^']+)'\)/.exec(chunk);
    const kind = /\bkind: '([^']+)'/.exec(chunk)?.[1];
    if (id === undefined || key === null || kind === undefined) continue;
    out.set(id, {
      key: `privacy.${key[1] ?? ''}.${key[2] ?? ''}`,
      kind,
      code: /\bcode: '([^']+)'/.exec(chunk)?.[1] ?? null,
      ack: /\bthen: \{\s*ack: '([^']+)'/.exec(chunk)?.[1] ?? null,
    });
  }
  return out;
}

/**
 * Where the loaded rules (the built `dist`) differ from the `rules.ts` text in rule ids or in the key, kind, code or
 * `then.ack` of a rule; [] when they agree.
 */
function staleRules(sourceText: string, loaded: readonly LoadedRule[]): string[] {
  const fromSource = sourceRules(sourceText);
  const out: string[] = [];
  for (const r of loaded) {
    const s = fromSource.get(r.id);
    if (s === undefined) {
      out.push(`${r.id}: in dist, not read from rules.ts`);
      continue;
    }
    const dist: SourceRule = {
      key: r.key,
      kind: r.kind,
      code: r.code ?? null,
      ack: r.then !== undefined && 'ack' in r.then ? r.then.ack : null,
    };
    for (const f of STALE_FIELDS)
      if (dist[f] !== s[f])
        out.push(`${r.id}: ${f} ${dist[f] ?? 'none'} in dist, ${s[f] ?? 'none'} in rules.ts`);
  }
  for (const id of fromSource.keys())
    if (!loaded.some((r) => r.id === id)) out.push(`${id}: in rules.ts, not in dist`);
  return out;
}

const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;

/**
 * Files under `root` (recursively) that are not tests and mention the profile package: any `.ts`, `.tsx`, `.js`,
 * `.jsx`, `.mts`, `.cts`, `.mjs` or `.cjs` file, test files (`*.test.<those extensions>`) excluded. Matches the bare
 * package name, so it covers `@ghostpay/privacy-profiles` and relative paths into `packages/privacy-profiles`
 * (`../../privacy-profiles/src/...`) in imports, requires and comments alike. Returns paths relative to `root` with
 * `/` separators, plus how many files were scanned.
 *
 * Symbolic links are not followed: a `Dirent` for a link is neither `isFile()` nor `isDirectory()`, so a linked file
 * or directory is skipped, not scanned. `src` holds no links; a link into it would hide a mention from this scan.
 */
function profileMentions(root: string): { scanned: number; mentions: string[] } {
  const mentions: string[] = [];
  let scanned = 0;
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(join(dir, entry.name), path);
      else if (entry.isFile() && SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
        scanned += 1;
        if (readFileSync(join(dir, entry.name), 'utf8').includes('privacy-profiles')) mentions.push(path);
      }
    }
  };
  walk(root, '');
  return { scanned, mentions: mentions.sort() };
}

const sorted = (xs: readonly string[]): string[] => [...xs].sort();
const duplicates = (xs: readonly string[]): string[] => xs.filter((x, i) => xs.indexOf(x) !== i);
const refining = CHAIN_RULES.filter((r) => r.profileRule !== undefined);

const here = dirname(fileURLToPath(import.meta.url));

describe('PL-7 parity with @ghostpay/privacy-profiles RULES: data sanity', () => {
  it('RULES is non-empty with unique, well-formed ids', () => {
    expect(RULES.length).toBeGreaterThan(0);
    const ids = RULES.map((r) => r.id as string);
    expect(duplicates(ids)).toEqual([]);
    for (const id of ids) expect(id).toMatch(/^R-\d{2}$/);
  });

  it('the loaded RULES (built dist) match the ids, keys, kinds, codes and ack keys in privacy-profiles src/rules.ts', () => {
    const rulesSource = join(here, '..', '..', 'privacy-profiles', 'src', 'rules.ts');
    expect(
      staleRules(readFileSync(rulesSource, 'utf8'), RULES),
      'privacy-profiles dist is stale, or the rules.ts layout changed: rebuild with `npm run build -w @ghostpay/privacy-profiles`, or update sourceRules',
    ).toEqual([]);
  });

  describe('staleRules (synthetic rules.ts text)', () => {
    const text = [
      "{ id: 'R-01', kind: 'conflict', key: err('a') },",
      "{ id: 'R-02', kind: 'warn', when: {},",
      "    key: warn('b'), specRef: 'new' },",
      "{ id: 'R-03', kind: 'conflict' },",
      "{ id: 'R-04', kind: 'requires', when: {}, then: { ack: 'privacy.ack.x' }, code: 'E_ACK_MISSING', key: err('ackMissing.x') },",
      "{ id: 'R-05', kind: 'requires', when: {}, then: { cap: 'c' }, code: 'E_CAPABILITY', key: err('requires.c') },",
    ].join('\n');
    const loaded = (): LoadedRule[] => [
      { id: 'R-01', kind: 'conflict', key: 'privacy.err.a' },
      { id: 'R-02', kind: 'warn', key: 'privacy.warn.b' },
      {
        id: 'R-04',
        kind: 'requires',
        then: { ack: 'privacy.ack.x' },
        code: 'E_ACK_MISSING',
        key: 'privacy.err.ackMissing.x',
      },
      {
        id: 'R-05',
        kind: 'requires',
        then: { cap: 'multi-relayer' },
        code: 'E_CAPABILITY',
        key: 'privacy.err.requires.c',
      },
    ];
    const withRule = (id: string, patch: Partial<LoadedRule>): LoadedRule[] =>
      loaded().map((r) => (r.id === id ? { ...r, ...patch } : r));

    it('sourceRules reads key, kind, code and then.ack per rule, and leaves out a rule with no readable key', () => {
      expect([...sourceRules(text)]).toEqual([
        ['R-01', { key: 'privacy.err.a', kind: 'conflict', code: null, ack: null }],
        ['R-02', { key: 'privacy.warn.b', kind: 'warn', code: null, ack: null }],
        [
          'R-04',
          { key: 'privacy.err.ackMissing.x', kind: 'requires', code: 'E_ACK_MISSING', ack: 'privacy.ack.x' },
        ],
        ['R-05', { key: 'privacy.err.requires.c', kind: 'requires', code: 'E_CAPABILITY', ack: null }],
      ]);
    });

    it('agrees when id, key, kind, code and ack all match', () => {
      expect(staleRules(text, loaded())).toEqual([]);
    });

    it('reports a renamed key, a missing rule and an extra rule', () => {
      expect(
        staleRules(text, [
          { id: 'R-01', kind: 'conflict', key: 'privacy.err.renamed' },
          { id: 'R-03', kind: 'conflict', key: 'privacy.err.c' },
        ]),
      ).toEqual([
        'R-01: key privacy.err.renamed in dist, privacy.err.a in rules.ts',
        'R-03: in dist, not read from rules.ts',
        'R-02: in rules.ts, not in dist',
        'R-04: in rules.ts, not in dist',
        'R-05: in rules.ts, not in dist',
      ]);
    });

    it('reports a changed kind (conflict -> warn with dist not rebuilt)', () => {
      expect(staleRules(text, withRule('R-01', { kind: 'warn' }))).toEqual([
        'R-01: kind warn in dist, conflict in rules.ts',
      ]);
    });

    it('reports a changed, added or removed code', () => {
      expect(staleRules(text, withRule('R-05', { code: 'E_WRONG_ASSET' }))).toEqual([
        'R-05: code E_WRONG_ASSET in dist, E_CAPABILITY in rules.ts',
      ]);
      expect(staleRules(text, withRule('R-01', { code: 'E_CONFLICT' }))).toEqual([
        'R-01: code E_CONFLICT in dist, none in rules.ts',
      ]);
      const noCode = loaded().map((r): LoadedRule => {
        const copy: { -readonly [K in keyof LoadedRule]: LoadedRule[K] } = { ...r };
        delete copy.code;
        return copy;
      });
      expect(staleRules(text, noCode)).toEqual([
        'R-04: code none in dist, E_ACK_MISSING in rules.ts',
        'R-05: code none in dist, E_CAPABILITY in rules.ts',
      ]);
    });

    it('reports a changed, added or removed then.ack', () => {
      expect(staleRules(text, withRule('R-04', { then: { ack: 'privacy.ack.y' } }))).toEqual([
        'R-04: ack privacy.ack.y in dist, privacy.ack.x in rules.ts',
      ]);
      expect(staleRules(text, withRule('R-04', { then: { cap: 'multi-relayer' } }))).toEqual([
        'R-04: ack none in dist, privacy.ack.x in rules.ts',
      ]);
      expect(staleRules(text, withRule('R-05', { then: { ack: 'privacy.ack.z' } }))).toEqual([
        'R-05: ack privacy.ack.z in dist, none in rules.ts',
      ]);
    });
  });

  it('the severity read from each profile rule agrees with its key family', () => {
    for (const r of RULES) {
      const sev = profileSeverity(r);
      if (sev === 'ack') {
        expect(r.key.startsWith('privacy.err.ackMissing.'), r.id).toBe(true);
        const then = r.then;
        expect(then !== undefined && 'ack' in then ? then.ack.startsWith('privacy.ack.') : false, r.id).toBe(
          true,
        );
      } else {
        expect(keyFamily(r.key), r.id).toBe(SEVERITY_FAMILY[sev]);
      }
    }
  });

  it('the effect of each chain rule agrees with its key family', () => {
    for (const r of CHAIN_RULES) {
      if (r.effect === 'none') expect(r.key, r.id).toBeNull();
      else expect(keyFamily(r.key), r.id).toBe(SEVERITY_FAMILY[r.effect]);
    }
  });
});

describe('PL-7 parity: every refinement is checked against the canonical rule', () => {
  it('there are refinements to check', () => {
    expect(refining.length).toBe(Object.keys(REFINEMENTS).length);
    expect(refining.length).toBeGreaterThan(0);
  });

  for (const chain of refining) {
    const id = chain.profileRule as string;
    describe(`${chain.id} refines ${id}`, () => {
      it('the refined rule exists in RULES', () => {
        expect(profileRule(id), `${chain.id} refines unknown profile rule ${id}`).toBeDefined();
      });

      it('is at least as strict as the profile rule, and stricter only when recorded', () => {
        const prof = profileRule(id);
        if (prof === undefined) throw new Error(`unknown profile rule ${id}`);
        const diff = RANK[chain.effect] - RANK[profileSeverity(prof)];
        expect(
          diff,
          `${chain.id} (${chain.effect}) is weaker than ${id} (${profileSeverity(prof)})`,
        ).toBeGreaterThanOrEqual(0);
        if (diff > 0)
          expect(
            INTENTIONALLY_STRICTER.has(chain.id),
            `${chain.id} (${chain.effect}) is stricter than ${id} (${profileSeverity(prof)}): record it in INTENTIONALLY_STRICTER with a reason`,
          ).toBe(true);
      });

      it('uses a key of the same family (block, warn or ack) as the profile rule', () => {
        const prof = profileRule(id);
        if (prof === undefined) throw new Error(`unknown profile rule ${id}`);
        if (INTENTIONALLY_STRICTER.has(chain.id)) return;
        expect(keyFamily(chain.key), `${chain.id} key ${String(chain.key)} vs ${id} ${prof.key}`).toBe(
          SEVERITY_FAMILY[profileSeverity(prof)],
        );
      });

      it('uses the exact key id of the profile rule, or a pinned reviewed exception', () => {
        const prof = profileRule(id);
        if (prof === undefined) throw new Error(`unknown profile rule ${id}`);
        const exception = KEY_EXCEPTIONS.get(chain.id);
        if (exception === undefined) {
          expect(
            chain.key,
            `${chain.id} key differs from ${id} (${canonicalKey(prof)}): align it, or record the reviewed difference in KEY_EXCEPTIONS with a reason`,
          ).toBe(canonicalKey(prof));
          return;
        }
        expect(chain.key, `${chain.id}: chain key changed, review KEY_EXCEPTIONS`).toBe(exception.chainKey);
        expect(canonicalKey(prof), `${chain.id}: key of ${id} changed, review KEY_EXCEPTIONS`).toBe(
          exception.profileKey,
        );
        expect(keyFamily(chain.key), `${chain.id} exception must stay in the family of ${id}`).toBe(
          SEVERITY_FAMILY[profileSeverity(prof)],
        );
      });
    });
  }

  it('KEY_EXCEPTIONS has no stale entry', () => {
    for (const [cid, ex] of KEY_EXCEPTIONS) {
      expect(ex.reason.length, cid).toBeGreaterThan(0);
      expect(ex.chainKey, `${cid}: the exception no longer differs, remove it`).not.toBe(ex.profileKey);
      const chain = refining.find((r) => r.id === cid);
      expect(chain, `${cid} no longer refines a profile rule`).toBeDefined();
    }
  });

  it('INTENTIONALLY_STRICTER has no stale entry', () => {
    for (const [cid, reason] of INTENTIONALLY_STRICTER) {
      expect(reason.length, cid).toBeGreaterThan(0);
      const chain = refining.find((r) => r.id === cid);
      expect(chain, `${cid} no longer refines a profile rule`).toBeDefined();
      const prof = profileRule(chain?.profileRule ?? '');
      expect(prof, cid).toBeDefined();
      if (chain !== undefined && prof !== undefined)
        expect(RANK[chain.effect], `${cid} is no longer stricter than ${prof.id}`).toBeGreaterThan(
          RANK[profileSeverity(prof)],
        );
    }
  });
});

describe('PL-7 parity: the mapping is exhaustive and pinned', () => {
  it('pinned lists have no duplicates', () => {
    expect(duplicates(CHAIN_ONLY)).toEqual([]);
    expect(duplicates(UNREFINED_PROFILE_RULES)).toEqual([]);
  });

  it('every chain rule is classified exactly once (refining or chain-only)', () => {
    const all = CHAIN_RULES.map((r) => r.id);
    expect(duplicates(all)).toEqual([]);
    const refined = Object.keys(REFINEMENTS);
    expect(refined.filter((x) => CHAIN_ONLY.includes(x))).toEqual([]);
    expect(
      sorted(all),
      'a chain rule was added or removed: give it a profileRule and a REFINEMENTS row, or add it to CHAIN_ONLY',
    ).toEqual(sorted([...refined, ...CHAIN_ONLY]));
  });

  it('the declared profileRule of every chain rule equals the pinned refinement', () => {
    const declared = Object.fromEntries(refining.map((r) => [r.id, r.profileRule]));
    expect(declared).toEqual(REFINEMENTS);
    for (const id of CHAIN_ONLY)
      expect(
        CHAIN_RULES.find((r) => r.id === id)?.profileRule,
        `${id} is listed as chain-only`,
      ).toBeUndefined();
  });

  it('every profile rule is classified exactly once (refined or unrefined)', () => {
    const refinedRules = new Set(Object.values(REFINEMENTS));
    expect(UNREFINED_PROFILE_RULES.filter((x) => refinedRules.has(x))).toEqual([]);
    expect(
      sorted(RULES.map((r) => r.id)),
      'a profile rule was added or removed: refine it from a chain rule (REFINEMENTS) or add it to UNREFINED_PROFILE_RULES',
    ).toEqual(sorted([...refinedRules, ...UNREFINED_PROFILE_RULES]));
  });
});

describe('PL-7 parity: canonical chain rule refinements are preserved', () => {
  it('every profile-package chain rule with a profileRule has the same refinement here', () => {
    const canonical = PROFILE_CHAIN_RULES.filter((c) => c.profileRule !== undefined);
    expect(canonical.length).toBeGreaterThan(0);
    for (const c of canonical)
      expect(CHAIN_RULES.find((r) => r.id === c.id)?.profileRule, `${c.id} in privacy-profiles`).toBe(
        c.profileRule,
      );
  });

  it('a chain rule that exists in both packages never disagrees on its profileRule', () => {
    for (const r of CHAIN_RULES) {
      const canonical = PROFILE_CHAIN_RULES.find((c) => c.id === r.id);
      if (canonical === undefined) continue;
      expect(r.profileRule, r.id).toBe(canonical.profileRule);
    }
  });

  it('relation, effect and key of every shared chain rule match the profile package, except pinned divergences', () => {
    const observed = divergences(CHAIN_RULES, PROFILE_CHAIN_RULES);
    const pinned = Object.fromEntries([...PINNED_DIVERGENCES].map(([id, p]) => [id, p.diff]));
    expect(
      observed,
      'a chain rule differs from privacy-profiles (or a pinned difference changed): align it, or review PINNED_DIVERGENCES and DEVIATIONS C.15',
    ).toEqual(pinned);
  });

  it('PINNED_DIVERGENCES has a reason per entry and never covers a rule that refines a profile rule', () => {
    for (const [id, p] of PINNED_DIVERGENCES) {
      expect(p.reason.length, id).toBeGreaterThan(0);
      expect(Object.keys(p.diff).length, id).toBeGreaterThan(0);
      expect(Object.keys(REFINEMENTS), `${id} refines a profile rule, so it must agree`).not.toContain(id);
    }
  });

  it('divergences reports relation, effect and key differences and ignores ids present on one side (synthetic)', () => {
    const base = { id: 'C-X', relation: 'harmful', effect: 'warn', key: 'privacy.warn.a' };
    expect(divergences([base], [base])).toEqual({});
    expect(divergences([base], [{ ...base, id: 'C-Y', effect: 'block' }])).toEqual({});
    expect(divergences([base], [{ ...base, relation: 'impossible', effect: 'block', key: null }])).toEqual({
      'C-X': {
        relation: { local: 'harmful', canonical: 'impossible' },
        effect: { local: 'warn', canonical: 'block' },
        key: { local: 'privacy.warn.a', canonical: null },
      },
    });
  });
});

describe('dormant boundary: the profile package is a development dependency only', () => {
  const manifest = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };

  it('is pinned in devDependencies and in no runtime dependency field', () => {
    expect(manifest.devDependencies?.['@ghostpay/privacy-profiles']).toBe('0.1.0');
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies'] as const)
      expect(
        Object.keys(manifest[field] ?? {}).filter((k) => k.startsWith('@ghostpay/')),
        field,
      ).toEqual([]);
  });

  it('no non-test source file under src (recursively) mentions it', () => {
    const { scanned, mentions } = profileMentions(here);
    expect(scanned).toBeGreaterThan(0);
    expect(
      mentions,
      'non-test source must not import @ghostpay/privacy-profiles (dormant, devDependency only)',
    ).toEqual([]);
  });

  describe('profileMentions (synthetic tree)', () => {
    const roots: string[] = [];
    afterAll(() => {
      for (const r of roots) rmSync(r, { recursive: true, force: true });
    });
    const tree = (files: Record<string, string>): string => {
      const root = mkdtempSync(join(tmpdir(), 'pl7-scan-'));
      roots.push(root);
      for (const [rel, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), text);
      }
      return root;
    };

    it('finds a package import in a nested directory and a relative import into packages/privacy-profiles', () => {
      const root = tree({
        'ok.ts': 'export const a = 1;\n',
        'lib/nested/deep.ts': "import { RULES } from '@ghostpay/privacy-profiles';\n",
        'lib/rel.tsx': "import r from '../../../privacy-profiles/src/rules.js';\n",
        'lib/dyn.ts': "export const m = () => import('../../privacy-profiles/dist/index.js');\n",
        'x.test.ts': "import '@ghostpay/privacy-profiles';\n",
        'lib/y.test.tsx': "import '@ghostpay/privacy-profiles';\n",
        'notes.md': '@ghostpay/privacy-profiles\n',
      });
      expect(profileMentions(root)).toEqual({
        scanned: 4,
        mentions: ['lib/dyn.ts', 'lib/nested/deep.ts', 'lib/rel.tsx'],
      });
    });

    it('also scans .js, .mjs, .cjs, .jsx, .mts and .cts source and still skips every *.test.* variant', () => {
      const imp = "import '@ghostpay/privacy-profiles';\n";
      const root = tree({
        'a.js': imp,
        'b.mjs': imp,
        'c.cjs': "require('../../privacy-profiles/dist/index.js');\n",
        'd.jsx': imp,
        'e.mts': imp,
        'f.cts': imp,
        'clean.mjs': 'export {};\n',
        'a.test.js': imp,
        'b.test.mjs': imp,
        'c.test.cjs': imp,
        'd.test.jsx': imp,
        'e.test.mts': imp,
        'f.test.cts': imp,
        'g.test.tsx': imp,
        'notes.md': imp,
        'data.json': imp,
      });
      expect(profileMentions(root)).toEqual({
        scanned: 7,
        mentions: ['a.js', 'b.mjs', 'c.cjs', 'd.jsx', 'e.mts', 'f.cts'],
      });
    });

    it('does not follow symbolic links (a linked file or directory is not scanned)', () => {
      const root = tree({
        'real/ok.ts': 'export {};\n',
        'outside/leak.ts': "import '@ghostpay/privacy-profiles';\n",
      });
      symlinkSync(join(root, 'outside', 'leak.ts'), join(root, 'real', 'link.ts'));
      symlinkSync(join(root, 'outside'), join(root, 'real', 'linkdir'), 'dir');
      // Only `real` is scanned: `real/link.ts` and `real/linkdir` are links, so neither is read.
      expect(profileMentions(join(root, 'real'))).toEqual({ scanned: 1, mentions: [] });
    });

    it('reports nothing for a clean tree', () => {
      expect(profileMentions(tree({ 'a.ts': 'export {};\n', 'sub/b.ts': 'export {};\n' }))).toEqual({
        scanned: 2,
        mentions: [],
      });
    });
  });
});
