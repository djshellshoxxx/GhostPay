/**
 * PL-7 parity: every `profileRule` refinement declared by this package's chain rules is checked against the
 * canonical `RULES` of `@ghostpay/privacy-profiles`.
 *
 * Source: adapted from the PL-7 canonical-refinement test of draft PR #855 (head 67fe483c, branch
 * feat/f18-dormant-app-integration) in this same repository (djshellshoxxx/GhostPay), not third-party code.
 * That draft only compared severity and the per-id `profileRule` of the profile package's own chain rules; this file
 * adds the key-family check, pinned classification of every chain rule and every profile rule so a new entry on
 * either side fails here until someone classifies it, and the dormant-boundary checks.
 *
 * Dormant: `@ghostpay/privacy-profiles` is a devDependency of this package, imported by tests only. No runtime
 * import, no apps/web wiring, no activation.
 *
 * What this does NOT prove: that the local restatement in `profile.ts` (`evaluateSelection`) fires the same
 * conditions as the canonical `when` predicates, that pipeline projections reach every rule, or anything about live
 * providers, apps or deployed behaviour. It compares rule metadata (id, kind, code, key, ack) only.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHAIN_RULES as PROFILE_CHAIN_RULES, RULES, type RuleDef } from '@ghostpay/privacy-profiles';
import { describe, expect, it } from 'vitest';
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

const sorted = (xs: readonly string[]): string[] => [...xs].sort();
const duplicates = (xs: readonly string[]): string[] => xs.filter((x, i) => xs.indexOf(x) !== i);
const refining = CHAIN_RULES.filter((r) => r.profileRule !== undefined);

describe('PL-7 parity with @ghostpay/privacy-profiles RULES: data sanity', () => {
  it('RULES is non-empty with unique, well-formed ids', () => {
    expect(RULES.length).toBeGreaterThan(0);
    const ids = RULES.map((r) => r.id as string);
    expect(duplicates(ids)).toEqual([]);
    for (const id of ids) expect(id).toMatch(/^R-\d{2}$/);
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
        const sev = profileSeverity(prof);
        expect(keyFamily(chain.key), `${chain.id} key ${String(chain.key)} vs ${id} ${prof.key}`).toBe(
          SEVERITY_FAMILY[sev],
        );
        if (sev === 'ack' && prof.then !== undefined && 'ack' in prof.then)
          expect(chain.key, `${chain.id} must use the acknowledgement key of ${id}`).toBe(prof.then.ack);
      });
    });
  }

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
});

describe('dormant boundary: the profile package is a development dependency only', () => {
  const here = dirname(fileURLToPath(import.meta.url));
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

  it('no non-test source file imports it', () => {
    const files = readdirSync(here).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.testutil.ts'),
    );
    expect(files.length).toBeGreaterThan(0);
    for (const f of files)
      expect(readFileSync(join(here, f), 'utf8'), f).not.toContain('@ghostpay/privacy-profiles');
  });
});
