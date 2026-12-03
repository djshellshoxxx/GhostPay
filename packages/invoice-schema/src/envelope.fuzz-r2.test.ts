import fc from 'fast-check';
import { beforeAll, describe, expect, it } from 'vitest';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import {
  FRAGMENT_PREFIX,
  InvoiceError,
  PassphraseRequiredError,
  PassphraseUnexpectedError,
  WrongPassphraseError,
  decodeBase64Url,
  encodeBase64Url,
  encodeFragment,
  openFragment,
  parseFragment,
  validateInvoice,
  type OpenFragmentResult,
  type ParseOptions,
  type ParsedInvoice,
} from './index.js';
import { OTHER_SIGNER, SIGNER, sampleSigned, seededRng } from './fixtures.testutil.js';
import {
  allPaths,
  assertNoPollution,
  editTree,
  rawJson,
  textMutation,
  treeEdit,
  withinAsync,
} from './fuzz-r2.testutil.js';

const PASS = 'correct horse battery';
const TYPED = [InvoiceError] as const;
/** scrypt is deliberately slow (and slower under a parallel suite); only guard against a hang here. */
const KDF_HANG_GUARD_MS = 60_000;
let PLAIN = '';
let ENC = '';
let PW = '';
let V2 = '';

beforeAll(async () => {
  PLAIN = await encodeFragment(sampleSigned());
  ENC = await encodeFragment(sampleSigned({}, 'enc'), { encrypt: true, rng: seededRng('enc-rng') });
  PW = await encodeFragment(sampleSigned({}, 'pw'), { passphrase: PASS, scryptN: 1 << 15, rng: seededRng('pw-rng') });
  V2 = await encodeFragment(
    sampleSigned({ bufferPolicy: { accepted: true, maxWei: '1000', minWei: '1', refund: 'none' } }, 'v2'),
  );
});

const body = (f: string): string => f.slice(FRAGMENT_PREFIX.length);
const envelopeOf = (f: string): unknown => JSON.parse(new TextDecoder().decode(decodeBase64Url(body(f))));
const fragmentOf = (json: string): string => FRAGMENT_PREFIX + encodeBase64Url(utf8ToBytes(json));

/** Oracle for any accepted fragment: canonical transport, schema fixed point, coherent trust, exact re-encode. */
async function assertAccepted(fragment: string, r: OpenFragmentResult, options: ParseOptions): Promise<void> {
  expect(FRAGMENT_PREFIX + encodeBase64Url(decodeBase64Url(body(fragment)))).toBe(fragment);
  if (r.status === 'needsPassphrase') {
    expect(options.passphrase).toBeUndefined();
    expect(Number.isSafeInteger(r.header.chainId) && r.header.chainId >= 1).toBe(true);
    expect(r.header.signer).toMatch(/^0[23][0-9a-f]{64}$/);
    expect([1 << 15, 1 << 16, 1 << 17]).toContain(r.header.kdf.N);
    expect([r.header.kdf.r, r.header.kdf.p]).toEqual([8, 1]);
    return;
  }
  const p: ParsedInvoice = r.parsed;
  expect(validateInvoice(p.invoice)).toEqual(p.invoice);
  expect(p.trust).toBe(
    !p.verification.signatureValid ? 'invalid-signature' : p.verification.signerPinned ? 'trusted-seller' : 'valid-signature',
  );
  if (options.requirePinnedSigner !== undefined && options.requirePinnedSigner !== false) expect(p.trust).toBe('trusted-seller');
  if (p.verification.signatureValid && !p.encrypted) {
    // Plain envelopes are canonical: an accepted valid one must be byte-identical to our own encoding.
    expect(await encodeFragment({ invoice: p.invoice, signature: p.signature })).toBe(fragment);
  }
  if (p.verification.signatureValid && p.encrypted && !p.passphraseProtected) {
    const again = await parseFragment(await encodeFragment(p, { encrypt: true }));
    expect(again.invoice).toEqual(p.invoice);
  }
}

const optionsArb: fc.Arbitrary<ParseOptions> = fc
  .tuple(
    fc.constantFrom<readonly string[] | undefined>(undefined, [], [SIGNER], [SIGNER.toUpperCase()], ['zz']),
    // Untyped callers may pass non-boolean policy values; anything but undefined/false enforces pinning.
    fc.constantFrom<unknown>(undefined, false, true, 0, 'yes'),
  )
  .map(([pins, req]): ParseOptions => ({
    ...(pins === undefined ? {} : { pinnedSigners: pins }),
    ...(req === undefined ? {} : { requirePinnedSigner: req as boolean }),
  }));

async function check(fragment: string, options: ParseOptions): Promise<void> {
  const r = await withinAsync(() => openFragment(fragment, options), TYPED);
  if (r.ok) await assertAccepted(fragment, r.value, options);
  const p = await withinAsync(() => parseFragment(fragment, options), TYPED);
  if (p.ok) await assertAccepted(fragment, { status: 'ok', parsed: p.value }, options);
  // openFragment and parseFragment agree except that a passphrase link prompts instead of throwing.
  if (r.ok && r.value.status === 'needsPassphrase') expect(!p.ok && p.error instanceof PassphraseRequiredError).toBe(true);
  else expect(p.ok).toBe(r.ok);
}

const PREFIX_VARIANTS = [
  '#gpi=v1.', '#GPI=v1.', '#gpi=V1.', '#gpi=v2.', '#gpi=v0.', '#gpi=v01.', '#gpi=v1', '#gpi=v1..', 'gpi=v1.',
  '##gpi=v1.', ' #gpi=v1.', '#gpi=v1. ', '#gpi%3Dv1.', '%23gpi=v1.', '#gpi=v1%2E', '＃gpi=v1.', '#gpi​=v1.',
  '#gpi=v1.​', '#gpi:v1.', '#gpi=v1/', '#gpi=v1-', '#gpi=v1_', '#gpi=v1.', '#gpi=v1.', '#gpi=v1.\n',
];

const BODY_MUTATIONS: readonly ((b: string) => string)[] = [
  (b) => `${b}=`, (b) => `${b}==`, (b) => b.replaceAll('-', '+').replaceAll('_', '/'), (b) => `${b}\n`, (b) => ` ${b}`,
  (b) => `${b}.${b}`, (b) => `${b}.`, (b) => b.replace(/[A-Za-z]/, (c) => `%${c.charCodeAt(0).toString(16)}`),
  (b) => encodeURIComponent(`${b}=`), (b) => b.toUpperCase(), (b) => b.toLowerCase(), (b) => b + b,
  (b) => b.slice(0, -1), (b) => b.slice(0, -2), (b) => b.slice(0, -3), (b) => b.slice(1), (b) => `A${b}`,
  (b) => `${b}A`, (b) => `${b}AA`, (b) => `${b}AAA`, (b) => b.padEnd(21_846, 'A'), (b) => b.padEnd(21_847, 'A'),
  (b) => b.slice(0, -1) + String.fromCharCode(b.charCodeAt(b.length - 1) ^ 1), (b) => b.replace(/.$/, 'Ā'),
  (b) => b.replace(/^./, '\u{1f600}'), (b) => `${b}\u0000`,
];

describe('envelope fuzz round 2 (parseFragment / openFragment)', () => {
  it('prefix/version tag and separator variants around valid bodies', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...PREFIX_VARIANTS),
        fc.constantFrom('plain', 'enc', 'pw', 'v2'),
        optionsArb,
        async (prefix, which, options) => {
          const f = { plain: PLAIN, enc: ENC, pw: PW, v2: V2 }[which];
          const mutated = prefix + body(f);
          await check(mutated, options);
          if (prefix !== FRAGMENT_PREFIX) await expect(openFragment(mutated)).rejects.toBeInstanceOf(InvoiceError);
        },
      ),
      { seed: 0xf2a1, numRuns: 300 },
    );
  });

  it('base64url body mutations: padding, alphabet swaps, %-encoding, separators, truncation, length limits', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...BODY_MUTATIONS),
        fc.constantFrom('plain', 'enc', 'pw', 'v2'),
        fc.nat(),
        fc.constantFrom(...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'.split('')),
        async (mutate, which, at, ch) => {
          const f = { plain: PLAIN, enc: ENC, pw: PW, v2: V2 }[which];
          await check(FRAGMENT_PREFIX + mutate(body(f)), {});
          // Single in-alphabet character substitution anywhere in the body.
          const b = body(f);
          const i = at % b.length;
          await check(FRAGMENT_PREFIX + b.slice(0, i) + ch + b.slice(i + 1), {});
        },
      ),
      { seed: 0xf2a2, numRuns: 400 },
    );
  });

  it('structural envelope mutations (type confusion, missing/extra keys) for all algorithms, sorted keys', async () => {
    const trees = [PLAIN, ENC, PW, V2].map(envelopeOf);
    const paths = trees.map((t) => allPaths(t));
    await fc.assert(
      fc.asyncProperty(fc.nat(3), fc.nat(), treeEdit, optionsArb, async (which, pi, edit, options) => {
        const ps = paths[which] as (string | number)[][];
        const mutated = editTree(trees[which], ps[pi % ps.length] as (string | number)[], edit);
        await check(fragmentOf(rawJson(mutated)), options);
      }),
      { seed: 0xf2a3, numRuns: 700 },
    );
    assertNoPollution();
  });

  it('JSON text mutations of the decoded envelope (dup/proto keys, escapes, numbers, whitespace, nesting)', async () => {
    const texts = [PLAIN, ENC, PW, V2].map((f) => new TextDecoder().decode(decodeBase64Url(body(f))));
    await fc.assert(
      fc.asyncProperty(fc.nat(3), textMutation, async (which, mutate) => {
        const mutatedText = mutate(texts[which] as string);
        const f = fragmentOf(mutatedText);
        await check(f, {});
        if (mutatedText !== texts[which]) {
          const r = await withinAsync(() => openFragment(f), TYPED);
          // A changed canonical envelope may still be well-formed, but never with a valid signature.
          if (r.ok && r.value.status === 'ok') expect(r.value.parsed.verification.signatureValid).toBe(false);
        }
      }),
      { seed: 0xf2a4, numRuns: 500 },
    );
    assertNoPollution();
  });

  it('passphrase option is refused on non-passphrase links and required on passphrase links', async () => {
    await expect(parseFragment(PLAIN, { passphrase: PASS })).rejects.toBeInstanceOf(PassphraseUnexpectedError);
    await expect(parseFragment(ENC, { passphrase: PASS })).rejects.toBeInstanceOf(PassphraseUnexpectedError);
    await expect(parseFragment(PW)).rejects.toBeInstanceOf(PassphraseRequiredError);
    const ok = await openFragment(PW, { passphrase: PASS });
    expect(ok.status).toBe('ok');
  });

  it('tampered authenticated fields of a passphrase link give only WrongPassphraseError (no oracle)', async () => {
    const tree = envelopeOf(PW) as Record<string, Record<string, unknown>>;
    // Edits that keep the envelope structurally valid so the KDF and AEAD actually run.
    const edits: ((t: Record<string, Record<string, unknown>>) => void)[] = [
      (t) => { t['chainId'] = 1 as unknown as Record<string, unknown>; },
      (t) => { t['signer'] = OTHER_SIGNER as unknown as Record<string, unknown>; },
      (t) => { (t['kdf'] as Record<string, unknown>)['N'] = 1 << 16; },
      (t) => { (t['kdf'] as Record<string, unknown>)['s'] = 'A'.repeat(21) + 'Q'; },
      (t) => { (t['enc'] as Record<string, unknown>)['n'] = 'B'.repeat(16); },
      (t) => { const c = (t['enc'] as Record<string, string>)['c'] as string; (t['enc'] as Record<string, unknown>)['c'] = (c[0] === 'A' ? 'B' : 'A') + c.slice(1); },
    ];
    for (const edit of edits) {
      const t = structuredClone(tree);
      edit(t);
      const r = await withinAsync(() => openFragment(fragmentOf(rawJson(t)), { passphrase: PASS }), TYPED, KDF_HANG_GUARD_MS);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toBeInstanceOf(WrongPassphraseError);
    }
    const wrong = await withinAsync(() => openFragment(PW, { passphrase: 'incorrect horse battery' }), TYPED, KDF_HANG_GUARD_MS);
    expect(!wrong.ok && wrong.error instanceof WrongPassphraseError).toBe(true);
  });

  it('valid invoices of random shape survive encode -> parse for every algorithm without the KDF', async () => {
    const memo = fc.constantFrom('x', 'a\nb', 'Ünïcødé ✓', '日本語', 'e\u0301'.normalize('NFC'), 'm'.repeat(500));
    await fc.assert(
      fc.asyncProperty(memo, fc.nat({ max: 50 }), fc.boolean(), async (m, items, encrypt) => {
        const lineItems = Array.from({ length: items }, (_, i) => ({ description: `item ${i}`, quantity: '1', unitMinorUnits: '1' }));
        const signed = sampleSigned({ lineItems, memo: m });
        const f = await encodeFragment(signed, { encrypt, rng: seededRng(`r${items}`) });
        const r = await withinAsync(() => openFragment(f), TYPED);
        expect(r.ok).toBe(true);
        if (r.ok) await assertAccepted(f, r.value, {});
      }),
      { seed: 0xf2a5, numRuns: 60 },
    );
  });
});
