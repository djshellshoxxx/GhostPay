/**
 * P13-21 qualification properties for the privacy-mode catalogue and seller-signed confidential terms (P13-19, P13-28):
 * a single-character change to signed terms never verifies and binds, present terms never resolve to `standard` unless
 * they are verified `standard` terms bound to this invoice, terms bind only to the invoice, signer and chain they name,
 * `assertSettlementMode` returns only the bound mode, and no gate configuration makes an unavailable mode selectable.
 * Oracles are restated here from the documented rules. Public test keys only (secrets 7 and 9); no network.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { bytesToHex } from '@noble/hashes/utils.js';
import { canonicalize, invoiceDigest, signInvoice, type SignedInvoice } from '@ghostpay/invoice-schema';
import { P13Error } from './errors.js';
import { PINNED_MANIFEST_DIGESTS } from './asset.js';
import { sampleInvoice } from './fixtures.testutil.js';
import { PRIVACY_MODE_IDS, privacyModes, selectableModes, type PrivacyModeId } from './modes.js';
import {
  assertSettlementMode,
  bindTermsToInvoice,
  parseConfidentialTerms,
  resolveInvoicePrivacyMode,
  signConfidentialTerms,
  verifyConfidentialTerms,
  type ConfidentialTerms,
} from './terms.js';
import { QUAL_SEED, qualAssert, qualRuns } from '../../qual.testutil.js';

function key(n: number): Uint8Array {
  const out = new Uint8Array(32);
  out[31] = n;
  return out;
}
const SELLER = key(7);
const OTHER = key(9);
const MANIFEST = PINNED_MANIFEST_DIGESTS['ct1-zama'];
const POOL_MANIFEST = `sha256:${'ab'.repeat(32)}`;
/** The documented catalogue rule restated: only `standard` is selectable, whatever the gate configuration. */
const SELECTABLE: readonly string[] = ['standard'];

const digestHex = (s: SignedInvoice): string => `0x${bytesToHex(invoiceDigest(s.invoice))}`;
function sign(mode: PrivacyModeId, s: SignedInvoice, k: Uint8Array = SELLER): ConfidentialTerms {
  return signConfidentialTerms(
    {
      invoiceDigest: digestHex(s),
      chainId: s.invoice.chainId,
      privacyMode: mode,
      asset: mode === 'standard' ? null : mode === 'confidential-fhe' ? { protocolId: 'ct1-zama', manifestDigest: MANIFEST } : { protocolId: 'shielded-pool', manifestDigest: POOL_MANIFEST },
    },
    k,
  );
}
function code(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    if (e instanceof P13Error) return e.code;
    throw e;
  }
}
const hostile = fc.anything({ withBigInt: true, withNullPrototype: true, withObjectString: true, withSparseArray: true, withTypedArray: true });
const RUNS = qualRuns(200);
const cfg = { seed: QUAL_SEED, numRuns: RUNS };

// Invoice pool: three invoices on two chains, all signed by the seller.
const INVOICES = [signInvoice(sampleInvoice({}, 7), SELLER), signInvoice(sampleInvoice({}, 8), SELLER), signInvoice(sampleInvoice({ chainId: 11155111 }, 7), SELLER)];
const s0 = INVOICES[0]!;

/**
 * Fixtures that call the code under test are built on first use inside a test, never while the file is collected: a
 * defect that makes signing throw then fails a test (a mutant is killed) instead of aborting collection.
 */
function lazy<T>(make: () => T): () => T {
  let held: { value: T } | undefined;
  return () => (held ??= { value: make() }).value;
}

describe('P13-21 signed terms: qualification properties', () => {
  /** True when `mutated` is the same JSON value as the canonical `text` (insignificant whitespace only). */
  function sameObject(mutated: string, text: string): boolean {
    try {
      return canonicalize(JSON.parse(mutated)) === text;
    } catch {
      return false;
    }
  }
  const textsOf = lazy(() => PRIVACY_MODE_IDS.map((m) => canonicalize(sign(m, s0))));
  const accepts = (text: string): boolean => code(() => bindTermsToInvoice(parseConfidentialTerms(text), s0)) === 'ok';

  it('any single-character substitution, deletion or insertion of signed terms fails verification or binding', () => {
    const texts = textsOf();
    for (const text of texts) expect(accepts(text)).toBe(true);
    qualAssert(
      'terms.single-char-tamper-rejected',
      fc.property(
        fc.integer({ min: 0, max: texts.length - 1 }),
        fc.nat(),
        fc.constantFrom('sub', 'del', 'ins'),
        fc.oneof(fc.string({ minLength: 1, maxLength: 1 }), fc.constantFrom(...'0123456789abcdef"{}:,')),
        (which, pos, kind, ch) => {
          const text = texts[which]!;
          const i = pos % text.length;
          const mutated = kind === 'sub' ? text.slice(0, i) + ch + text.slice(i + 1) : kind === 'del' ? text.slice(0, i) + text.slice(i + 1) : text.slice(0, i) + ch + text.slice(i);
          // An unchanged text or insignificant whitespace is not a change to the signed object.
          fc.pre(mutated !== text && !sameObject(mutated, text));
          expect(accepts(mutated)).toBe(false);
        },
      ),
      cfg,
    );
  });

  // Valid, foreign-bound and foreign-signed terms; the mode of each is what a downgrade would have to change.
  const basesOf = lazy((): { terms: ConfidentialTerms; mode: PrivacyModeId; bound: boolean }[] => [
    ...PRIVACY_MODE_IDS.map((m) => ({ terms: sign(m, s0), mode: m, bound: true })),
    { terms: sign('confidential-fhe', INVOICES[1]!), mode: 'confidential-fhe', bound: false },
    { terms: sign('standard', INVOICES[2]!), mode: 'standard', bound: false },
    { terms: sign('shielded-zk', s0, OTHER), mode: 'shielded-zk', bound: false },
  ]);

  it('present terms never resolve to standard unless they are verified standard terms bound to this invoice', () => {
    const outcomes = new Set<string>();
    const bases = basesOf();
    const fieldNames = Object.keys(bases[0]!.terms);
    qualAssert(
      'terms.resolve-no-downgrade',
      fc.property(
        fc.integer({ min: 0, max: bases.length - 1 }),
        fc.oneof(
          { weight: 2, arbitrary: fc.constant(undefined) },
          { weight: 3, arbitrary: fc.record({ field: fc.constantFrom(...fieldNames), value: fc.oneof(hostile, fc.constantFrom<unknown>(...PRIVACY_MODE_IDS, null, '0'.repeat(128), 1, 31337, 11155111)) }) },
          { weight: 1, arbitrary: fc.record({ wild: hostile }) },
        ),
        (i, mut) => {
          const base = bases[i]!;
          const terms: unknown = mut === undefined ? base.terms : 'wild' in mut ? mut.wild : { ...base.terms, [mut.field]: mut.value };
          fc.pre(terms !== undefined); // absence is the only way to standard-by-absence; it is checked below
          let r: PrivacyModeId | undefined;
          try {
            r = resolveInvoicePrivacyMode(s0, terms);
          } catch (e) {
            expect(e).toBeInstanceOf(P13Error);
          }
          outcomes.add(r ?? 'refused');
          // Oracle: accepted only if the terms verify, are the unchanged bound base terms, and the result is their mode.
          const unchanged = mut === undefined || (!('wild' in mut) && Object.is((base.terms as unknown as Record<string, unknown>)[mut.field], mut.value));
          if (r === undefined) {
            expect(unchanged && base.bound).toBe(false);
            return;
          }
          expect(verifyConfidentialTerms(terms)).toBe(true);
          expect(unchanged && base.bound).toBe(true);
          expect(r).toBe(base.mode);
        },
      ),
      cfg,
    );
    expect(resolveInvoicePrivacyMode(s0, undefined)).toBe('standard');
    expect([...outcomes].sort()).toEqual(['confidential-fhe', 'refused', 'shielded-zk', 'standard']);
  });

  // Terms for every (invoice, mode, signer) of the pool; binding must succeed exactly on the named invoice and signer.
  const poolOf = lazy(() => INVOICES.flatMap((inv, ii) => PRIVACY_MODE_IDS.flatMap((m) => [SELLER, OTHER].map((k, ki) => ({ terms: sign(m, inv, k), ii, ki, mode: m })))));

  it('terms bind only to the invoice, chain and signer they name', () => {
    const seen = new Set<string>();
    const pool = poolOf();
    qualAssert(
      'terms.bind-only-named-invoice',
      fc.property(fc.integer({ min: 0, max: pool.length - 1 }), fc.integer({ min: 0, max: INVOICES.length - 1 }), (pi, target) => {
        const t = pool[pi]!;
        const want = t.ii === target && t.ki === 0 ? 'ok' : 'P13_TERMS_MISMATCH';
        const got = code(() => bindTermsToInvoice(t.terms, INVOICES[target]!));
        seen.add(got);
        expect(got).toBe(want);
        if (got === 'ok') expect(bindTermsToInvoice(t.terms, INVOICES[target]!).privacyMode).toBe(t.mode);
      }),
      cfg,
    );
    expect([...seen].sort()).toEqual(['P13_TERMS_MISMATCH', 'ok']);
  });

  const modeOrHostile = fc.oneof(fc.constantFrom<unknown>(...PRIVACY_MODE_IDS), hostile, fc.constantFrom<unknown>('hybrid', '', 'Standard', 'toString'));
  const entry = fc.oneof(fc.constantFrom<unknown>(...PRIVACY_MODE_IDS), fc.constantFrom(...PRIVACY_MODE_IDS).map((id) => ({ id })), hostile);
  const isMode = (v: unknown): boolean => typeof v === 'string' && (PRIVACY_MODE_IDS as readonly string[]).includes(v);

  it('assertSettlementMode returns only the bound mode when offered and selectable, else the documented refusal', () => {
    const seen = new Set<string>();
    qualAssert(
      'terms.settlement-mode-only-bound',
      fc.property(
        fc.oneof({ weight: 3, arbitrary: fc.constant<unknown>('standard') }, { weight: 2, arbitrary: modeOrHostile }),
        fc.oneof({ weight: 3, arbitrary: fc.constant<unknown>('standard') }, { weight: 2, arbitrary: modeOrHostile }),
        fc.oneof({ weight: 4, arbitrary: fc.array(entry, { maxLength: 6 }) }, { weight: 1, arbitrary: hostile }),
        (bound, offered, selectable) => {
          let want: string;
          if (!isMode(bound) || !isMode(offered) || !Array.isArray(selectable)) want = 'P13_UNSUPPORTED';
          else {
            const listed = (selectable as unknown[]).some((e) => e === bound || (typeof e === 'object' && e !== null && (e as { id?: unknown }).id === bound));
            if (!listed || !SELECTABLE.includes(bound as string)) want = 'P13_MODE_UNAVAILABLE';
            else want = offered === bound ? 'ok' : 'P13_MODE_MISMATCH';
          }
          let r: unknown;
          const got = code(() => {
            r = assertSettlementMode(bound as PrivacyModeId, offered as PrivacyModeId, selectable as never);
          });
          seen.add(got);
          expect(got).toBe(want);
          if (got === 'ok') expect(r).toBe(bound);
        },
      ),
      cfg,
    );
    expect([...seen].sort()).toEqual(['P13_MODE_MISMATCH', 'P13_MODE_UNAVAILABLE', 'P13_UNSUPPORTED', 'ok']);
  });
});

describe('P13-21 mode catalogue: qualification property', () => {
  it('no gate configuration, however hostile, makes a mode other than standard selectable; the catalogue stays three modes', () => {
    qualAssert(
      'modes.selectable-fail-closed',
      fc.property(
        fc.oneof(
          hostile,
          fc.record({ enabled: fc.boolean(), protocolId: fc.oneof(fc.string(), fc.constantFrom('ct1-zama', 'shielded-pool')), allowFixture: fc.boolean(), consentDigest: fc.string(), modes: fc.array(fc.constantFrom(...PRIVACY_MODE_IDS, 'hybrid')) }, { requiredKeys: [] }),
        ),
        (gate) => {
          const sel = selectableModes(gate);
          expect(sel.map((m) => m.id)).toEqual(SELECTABLE);
          for (const m of sel) expect(m.availability.state).toBe('available');
          const all = privacyModes();
          expect(all.map((m) => m.id)).toEqual(['standard', 'confidential-fhe', 'shielded-zk']);
          expect(all.filter((m) => m.availability.state === 'available').map((m) => m.id)).toEqual(SELECTABLE);
        },
      ),
      cfg,
    );
  });
});
