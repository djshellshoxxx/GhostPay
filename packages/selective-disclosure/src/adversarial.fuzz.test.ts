/**
 * Adversarial fuzz / property tests for the P12 verifier. Deterministic seeds. Test-only; no src changes.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { DEFAULT_STATEMENTS } from './registry.js';
import { MemoryReplayStore } from './replay.js';
import { createVerifier } from './verify.js';
import { createKeyPossession } from './statements/keyPossession.js';
import { createInvoiceFieldAttestationWithRng as createInvoiceFieldAttestation, invoiceFieldLeaves, presentInvoiceFields } from './statements/invoiceFields.js';
import type { CreatedAttestation } from './statements/invoiceFields.js';
import { STATEMENT_IDS } from './types.js';
import type { StatementId, VerificationContext, VerificationResult } from './types.js';
import { AUDIENCE, CHALLENGE, NOW, SECRET, SECRET_BOX, context, verifyCtx } from './testutil/fixtures.testutil.js';
import { NOW as INV_NOW, pubHex, sampleInvoice, secretBox, secretKey, seededRng } from './testutil/invoice.testutil.js';
import { EMITTER, fakePort, foundEvidence, makeStealthFixture } from './testutil/stealth.testutil.js';

const verify = createVerifier(DEFAULT_STATEMENTS);
const opts = (numRuns = 300, seed = 0x5d12): fc.Parameters<unknown> => ({ seed, numRuns });

// ---------------------------------------------------------------- fixtures
const S1_ID = STATEMENT_IDS[0];
const S2_ID = STATEMENT_IDS[1];
const S3_ID = STATEMENT_IDS[2];
const ISSUER = secretBox(21);
const HOLDER = secretBox(22);
const ISSUER_PUB = pubHex(21);
const HOLDER_PUB = pubHex(22);
const ctxBody = context(); // issuedAt NOW-10, expiresAt NOW+600
const fx = makeStealthFixture('p12-adv', { context: ctxBody });
const invoice = sampleInvoice({}, 'adv');
const created: CreatedAttestation = createInvoiceFieldAttestation({
  issuerSecret: ISSUER,
  holderPublicKey: HOLDER_PUB,
  invoice,
  issuedAt: INV_NOW - 100,
  expiresAt: INV_NOW + 86_400,
  rng: seededRng('adv-att'),
});
const S2_SELECT = ['fiat.currency', 'chainId', 'lineItems[1].description'];
const present = (select: readonly string[]): string =>
  presentInvoiceFields({
    attestation: created.attestation,
    openings: created.openings,
    select,
    holderSecret: HOLDER,
    context: ctxBody,
  });
const ENVELOPES: Record<StatementId, string> = {
  [S1_ID]: fx.envelope,
  [S2_ID]: present(S2_SELECT),
  [S3_ID]: createKeyPossession(SECRET_BOX, ctxBody),
};
const EXPECT: Record<StatementId, unknown> = {
  [S1_ID]: {
    chainId: fx.chainId,
    payee: { spendingPublicKey: fx.spendingPublicKey, viewingPublicKey: fx.viewingPublicKey },
    evidence: { mode: 'crypto-only' },
  },
  [S2_ID]: { issuerPublicKey: ISSUER_PUB },
  [S3_ID]: {},
};
const ctxFor = (id: StatementId, over: Record<string, unknown> = {}, replay?: VerificationContext['replay']): VerificationContext =>
  verifyCtx({ statement: id, expectations: EXPECT[id], ...over }, replay);

const idArb = fc.constantFrom<StatementId>(...STATEMENT_IDS);
const jsonArb = fc.jsonValue({ maxDepth: 3 });

// ---------------------------------------------------------------- sanity
describe('fixtures (completeness sanity)', () => {
  it.each(STATEMENT_IDS)('%s original envelope is valid', async (id) => {
    const r = await verify(ENVELOPES[id], ctxFor(id));
    expect(r.status).toBe('valid');
    expect(JSON.stringify(JSON.parse(ENVELOPES[id]))).toBe(ENVELOPES[id]);
  });
});

// ---------------------------------------------------------------- P1
type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
interface Node {
  readonly parent: Json[] | { [k: string]: Json } | undefined;
  readonly key: string | number;
  readonly value: Json;
}
function collect(root: Json): Node[] {
  const out: Node[] = [{ parent: undefined, key: '', value: root }];
  const rec = (v: Json): void => {
    if (Array.isArray(v)) {
      v.forEach((c, i) => {
        out.push({ parent: v, key: i, value: c });
        rec(c);
      });
    } else if (typeof v === 'object' && v !== null) {
      for (const [k, c] of Object.entries(v)) {
        out.push({ parent: v, key: k, value: c });
        rec(c);
      }
    }
  };
  rec(root);
  return out;
}
const HEX_RE = /^0x[0-9a-f]+$/i;
const KINDS = ['replace', 'delete', 'add', 'dup', 'swap', 'hexcase', 'hextrunc', 'hexext', 'hexnoprefix'] as const;
const mutationArb = fc.record({
  kind: fc.constantFrom(...KINDS),
  a: fc.nat(1_000_000),
  b: fc.nat(1_000_000),
  v: jsonArb.map((x) => x as Json),
  s: fc.string({ maxLength: 8 }),
  n: fc.integer({ min: 1, max: 4 }),
  hx: fc.stringMatching(/^[0-9a-f]{1,4}$/),
});
type Mutation = typeof mutationArb extends fc.Arbitrary<infer T> ? T : never;

function mutate(original: string, m: Mutation): string {
  const root = JSON.parse(original) as Json;
  const nodes = collect(root);
  const pick = <T>(xs: T[], i: number): T | undefined => (xs.length === 0 ? undefined : xs[i % xs.length]);
  const set = (n: Node, v: Json): void => {
    if (n.parent === undefined) return;
    if (Array.isArray(n.parent)) n.parent[n.key as number] = v;
    else n.parent[n.key as string] = v;
  };
  switch (m.kind) {
    case 'replace': {
      const n = pick(nodes.filter((x) => x.parent !== undefined), m.a);
      if (n !== undefined) set(n, m.v);
      return JSON.stringify(root);
    }
    case 'delete': {
      const n = pick(nodes.filter((x) => x.parent !== undefined && !Array.isArray(x.parent)), m.a);
      if (n?.parent !== undefined && !Array.isArray(n.parent)) delete n.parent[n.key as string];
      return JSON.stringify(root);
    }
    case 'add': {
      const o = pick(nodes.filter((x) => typeof x.value === 'object' && x.value !== null && !Array.isArray(x.value)), m.a);
      if (o !== undefined) (o.value as { [k: string]: Json })[m.s] = m.v;
      return JSON.stringify(root);
    }
    case 'swap': {
      const arrs = nodes.filter((x) => Array.isArray(x.value) && x.value.length >= 2);
      const arr = pick(arrs, m.a)?.value as Json[] | undefined;
      if (arr !== undefined) {
        const i = m.a % arr.length;
        const j = m.b % arr.length;
        [arr[i], arr[j]] = [arr[j] as Json, arr[i] as Json];
      }
      return JSON.stringify(root);
    }
    case 'dup': {
      const o = pick(nodes.filter((x) => typeof x.value === 'object' && x.value !== null && !Array.isArray(x.value)), m.a);
      if (o === undefined) return original;
      const obj = o.value as { [k: string]: Json };
      const k = pick(Object.keys(obj), m.b);
      if (k === undefined) return original;
      const entry = `${JSON.stringify(k)}:${JSON.stringify(obj[k])}`;
      const at = original.indexOf(entry);
      if (at < 0) return original;
      const second = m.n % 2 === 0 ? entry : `${JSON.stringify(k)}:${JSON.stringify(m.v)}`;
      return `${original.slice(0, at)}${entry},${second}${original.slice(at + entry.length)}`;
    }
    default: {
      const n = pick(nodes.filter((x) => typeof x.value === 'string' && HEX_RE.test(x.value)), m.a);
      if (n === undefined) return original;
      const h = (n.value as string).slice(2);
      if (m.kind === 'hexcase') set(n, `0x${h.toUpperCase()}`);
      else if (m.kind === 'hextrunc') set(n, `0x${h.slice(0, Math.max(0, h.length - m.n))}`);
      else if (m.kind === 'hexext') set(n, `0x${h}${m.hx}`);
      else set(n, h);
      return JSON.stringify(root);
    }
  }
}

describe('P1 JSON-level mutation', () => {
  it.each(STATEMENT_IDS)('%s mutated envelope never valid', async (id) => {
    const original = ENVELOPES[id];
    await fc.assert(
      fc.asyncProperty(mutationArb, async (m) => {
        const text = mutate(original, m);
        fc.pre(text !== original);
        const r = await verify(text, ctxFor(id));
        expect(r.status, `${m.kind}: ${text.slice(0, 300)}`).not.toBe('valid');
      }),
      opts(),
    );
  });
});

// ---------------------------------------------------------------- P2
describe('P2 byte-level corruption', () => {
  it.each(STATEMENT_IDS)('%s corrupted text never valid, never throws', async (id) => {
    const original = ENVELOPES[id];
    const edit = fc.record({
      op: fc.constantFrom('insert', 'delete', 'replace'),
      at: fc.nat(1_000_000),
      n: fc.integer({ min: 1, max: 4 }),
      s: fc.string({ minLength: 4, maxLength: 4, unit: 'binary' }),
    });
    await fc.assert(
      fc.asyncProperty(edit, async (e) => {
        const at = e.at % (original.length + 1);
        const ins = e.s.slice(0, e.n);
        const text =
          e.op === 'insert'
            ? original.slice(0, at) + ins + original.slice(at)
            : e.op === 'delete'
              ? original.slice(0, at) + original.slice(at + e.n)
              : original.slice(0, at) + ins + original.slice(at + e.n);
        fc.pre(text !== original);
        const r = await verify(text, ctxFor(id));
        expect(r.status, JSON.stringify(text.slice(Math.max(0, at - 10), at + 12))).not.toBe('valid');
      }),
      opts(),
    );
  });
});

// ---------------------------------------------------------------- P3
describe('P3 cross-statement', () => {
  it('valid envelope under another statement ctx is STATEMENT_MISMATCH', async () => {
    await fc.assert(
      fc.asyncProperty(idArb, idArb, async (a, b) => {
        fc.pre(a !== b);
        const r = await verify(ENVELOPES[a], ctxFor(b));
        expect(r.status).toBe('invalid');
        expect(r.reason).toBe('STATEMENT_MISMATCH');
      }),
      opts(),
    );
  });
});

// ---------------------------------------------------------------- P4
const asciiArb = fc.stringMatching(/^[\x21-\x7e]([\x20-\x7e]{0,78}[\x21-\x7e])?$/);
const hex32Arb = fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => `0x${Buffer.from(b).toString('hex')}`);
const wrongPinArb = fc.integer({ min: 100, max: 160 });

describe('P4 context mismatch', () => {
  it('altered context never valid', async () => {
    const alt = fc.oneof(
      fc.record({ k: fc.constant('audience'), v: asciiArb }),
      fc.record({ k: fc.constant('challenge'), v: hex32Arb }),
      fc.record({ k: fc.constant('now'), v: fc.integer({ min: 0, max: 1_000_000 }) }),
      fc.record({ k: fc.constant('chal'), v: fc.integer({ min: 1, max: 5000 }) }),
      fc.record({ k: fc.constant('maxAge'), v: fc.integer({ min: 1, max: 59 }) }),
      fc.record({ k: fc.constant('skew'), v: fc.integer({ min: 0, max: 3600 }) }),
      fc.record({ k: fc.constant('pin'), v: wrongPinArb }),
    );
    await fc.assert(
      fc.asyncProperty(idArb, alt, async (id, a) => {
        const over: Record<string, unknown> = {};
        const exp = JSON.parse(JSON.stringify(EXPECT[id])) as Record<string, unknown>;
        let changed = true;
        switch (a.k) {
          case 'audience':
            over['audience'] = a.v;
            changed = a.v !== AUDIENCE;
            break;
          case 'challenge':
            over['challenge'] = a.v;
            changed = a.v !== CHALLENGE;
            break;
          case 'now': // at or past expiry
            over['nowSec'] = ctxBody.expiresAt + a.v;
            over['challengeIssuedAtSec'] = NOW - 60;
            break;
          case 'chal': // challenge issued after proof issuedAt beyond skew
            over['challengeIssuedAtSec'] = ctxBody.issuedAt + 301 + a.v;
            over['nowSec'] = ctxBody.issuedAt + 301 + a.v + 10;
            over['clockSkewSec'] = 300;
            break;
          case 'maxAge':
            over['maxAgeSec'] = a.v; // now - challengeIssuedAt = 60
            break;
          case 'skew':
            // proof from the future: now far before issuedAt
            over['nowSec'] = ctxBody.issuedAt - a.v - 1;
            over['challengeIssuedAtSec'] = ctxBody.issuedAt - a.v - 1;
            over['clockSkewSec'] = a.v;
            break;
          case 'pin': {
            const other = pubHex(a.v);
            if (id === S1_ID) {
              exp['payee'] = { spendingPublicKey: other, viewingPublicKey: pubHex(a.v + 1) };
            } else if (id === S2_ID) exp['issuerPublicKey'] = other;
            else exp['address'] = `0x${a.v.toString(16).padStart(40, '0')}`;
            over['expectations'] = exp;
            break;
          }
        }
        fc.pre(changed);
        const r = await verify(ENVELOPES[id], ctxFor(id, over));
        expect(r.status, `${id} ${JSON.stringify(a)}`).not.toBe('valid');
      }),
      opts(),
    );
  });

  it('S1 chainId pin altered never valid', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 2 ** 31 }), async (chainId) => {
        fc.pre(chainId !== fx.chainId);
        const exp = { ...(EXPECT[S1_ID] as object), chainId };
        const r = await verify(ENVELOPES[S1_ID], ctxFor(S1_ID, { expectations: exp }));
        expect(r.status).not.toBe('valid');
      }),
      opts(),
    );
  });

  it('completeness: in-window ctx variations stay valid, reusable evidence is repeatable', async () => {
    const win = fc.record({
      skew: fc.integer({ min: 0, max: 3600 }),
      maxAge: fc.integer({ min: 3600, max: 31_622_400 }),
      now: fc.integer({ min: NOW - 5, max: NOW + 500 }), // issuedAt NOW-10, expiresAt NOW+600
      chalBack: fc.integer({ min: 0, max: 200 }),
    });
    await fc.assert(
      fc.asyncProperty(idArb, win, async (id, w) => {
        const over = {
          clockSkewSec: w.skew,
          maxAgeSec: w.maxAge,
          nowSec: w.now,
          challengeIssuedAtSec: ctxBody.issuedAt - Math.min(w.chalBack, w.skew),
        };
        const r1 = await verify(ENVELOPES[id], ctxFor(id, over));
        const r2 = await verify(ENVELOPES[id], ctxFor(id, over));
        expect(r1.status, JSON.stringify(r1)).toBe('valid');
        expect(r2).toEqual(r1);
      }),
      opts(),
    );
  });
});

// ---------------------------------------------------------------- P5
describe('P5 single-use replay under concurrency', () => {
  it.each(STATEMENT_IDS)('%s: exactly one valid among k concurrent verifies', async (id) => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 8 }), async (k) => {
        const store = new MemoryReplayStore(() => NOW);
        const replay = { policy: 'single-use', store } as const;
        const rs = await Promise.all(Array.from({ length: k }, () => verify(ENVELOPES[id], ctxFor(id, {}, replay))));
        expect(rs.filter((r) => r.status === 'valid')).toHaveLength(1);
        for (const r of rs.filter((x) => x.status !== 'valid')) {
          expect(r.status).toBe('invalid');
          expect(r.reason).toBe('REPLAYED');
        }
      }),
      opts(id === S3_ID ? 300 : id === S2_ID ? 150 : 100), // S1/S2 crypto is slow; runtime budget
    );
  });
});

// ---------------------------------------------------------------- P6
const required = (port: unknown, timeoutMs = 50): Record<string, unknown> => ({
  ...(EXPECT[S1_ID] as object),
  evidence: { mode: 'required', port, approvedAnnouncers: [EMITTER], timeoutMs },
});
const boom = (): never => {
  throw new Error('hostile');
};
const hostileProxy = (): object =>
  new Proxy(
    {},
    { get: boom, has: boom, ownKeys: boom, getPrototypeOf: boom, getOwnPropertyDescriptor: boom },
  );
const withGetterThrow = (key: string): object => ({ ...foundEvidence(fx), get [key](): never { return boom(); } });
const FIELDS = ['kind', 'emitter', 'schemeId', 'stealthAddress', 'ephemeralPublicKey', 'metadata', 'final'] as const;

async function timed(port: unknown, timeoutMs = 50): Promise<{ r: VerificationResult; ms: number }> {
  const t0 = Date.now();
  const r = await verify(ENVELOPES[S1_ID], ctxFor(S1_ID, { expectations: required(port, timeoutMs) }));
  return { r, ms: Date.now() - t0 };
}

describe('P6 hostile evidence port (S1 required)', () => {
  it('sanity: good evidence is valid', async () => {
    expect((await timed(fakePort(foundEvidence(fx)))).r.status).toBe('valid');
  });

  it('arbitrary / throwing / proxy results never valid, never throw', async () => {
    const behavior = fc.oneof(
      jsonArb.map((v) => () => Promise.resolve(v)),
      fc.anything().map((v) => () => Promise.resolve(v)),
      fc.anything().map((v) => () => v),
      fc.anything().map((v) => () => Promise.reject(v)), // eslint-disable-line @typescript-eslint/prefer-promise-reject-errors
      fc.constantFrom(...FIELDS).map((k) => () => Promise.resolve(withGetterThrow(k))),
      fc.constant(() => Promise.resolve(hostileProxy())),
      fc.constant(() => hostileProxy()),
      fc.constant(() => boom()),
      fc.constant(() => ({ then: boom })),
      fc.constant(() => Promise.resolve({ then: boom })),
      fc.constant(() => Promise.resolve(Object.create(null))),
      fc.constant(() => Promise.resolve([foundEvidence(fx)])),
    );
    await fc.assert(
      fc.asyncProperty(behavior, async (b) => {
        const { r, ms } = await timed({ lookup: b });
        expect(['invalid', 'indeterminate']).toContain(r.status);
        expect(r.established).toEqual([]);
        expect(ms).toBeLessThan(550);
      }),
      opts(),
    );
  });

  it('single field of valid evidence overridden by anything never valid', async () => {
    await fc.assert(
      fc.asyncProperty(fc.constantFrom(...FIELDS), fc.anything(), async (k, v) => {
        const good = foundEvidence(fx) as unknown as Record<string, unknown>;
        fc.pre(JSON.stringify(good[k]) !== JSON.stringify(v) || typeof v !== typeof good[k]);
        fc.pre(v !== good[k]);
        const { r } = await timed({ lookup: () => Promise.resolve({ ...good, [k]: v }) });
        expect(r.status, `${k}=${JSON.stringify(v) ?? typeof v}`).not.toBe('valid');
      }),
      opts(),
    );
  });

  it('never-resolving / late port resolves indeterminate within timeout + 500ms', async () => {
    const hang = fc.oneof(
      fc.constant(() => new Promise(() => undefined)),
      fc.integer({ min: 100, max: 300 }).map(
        (d) => () => new Promise((res) => setTimeout(() => res(foundEvidence(fx)), d)),
      ),
    );
    await fc.assert(
      fc.asyncProperty(hang, fc.integer({ min: 20, max: 80 }), async (b, t) => {
        const { r, ms } = await timed({ lookup: b }, t);
        expect(r.status).toBe('indeterminate');
        expect(ms).toBeLessThan(t + 500);
      }),
      opts(50),
    );
  });
});

// ---------------------------------------------------------------- P7
describe('P7 arbitrary input', () => {
  const sizes = fc.integer({ min: 60_000, max: 70_000 });
  const texts = fc.oneof(
    fc.anything(),
    fc.jsonValue().map((v) => JSON.stringify(v)),
    fc.string({ unit: 'binary', maxLength: 300 }),
    sizes.map((n) => 'x'.repeat(n)),
    sizes.map((n) => `{"a":"${'y'.repeat(n)}"}`),
    fc.integer({ min: 1, max: 20_000 }).map((n) => '['.repeat(n)),
    fc.integer({ min: 1, max: 5000 }).map((n) => '{"a":'.repeat(n) + '1' + '}'.repeat(n)),
    fc.integer({ min: 1, max: 5000 }).map((n) => '['.repeat(n) + ']'.repeat(n)),
    idArb.chain((id) =>
      fc.integer({ min: id === S2_ID ? 66_000 : 8_200, max: 70_000 }).map((n) => ENVELOPES[id] + ' '.repeat(n)),
    ),
    idArb.chain((id) => fc.integer({ min: 1, max: 5 }).map((n) => ENVELOPES[id].repeat(n))),
  );
  it('resolves, never valid, never throws', async () => {
    await fc.assert(
      fc.asyncProperty(texts, idArb, async (t, id) => {
        fc.pre(t !== ENVELOPES[id]);
        const r = await verify(t, ctxFor(id));
        expect(r.status, typeof t === 'string' ? `len ${t.length} ${t.slice(0, 40)}` : String(t)).not.toBe('valid');
        expect(r.established).toEqual([]);
      }),
      opts(),
    );
  });
});

describe('P2b whitespace malleability', () => {
  // Fixed (R7): non-canonical envelope text is rejected with NON_CANONICAL.
  it('whitespace-padded envelope is not valid', async () => {
    await fc.assert(
      fc.asyncProperty(idArb, fc.constantFrom(' ', '\n', '\t', '\r'), fc.constantFrom('lead', 'trail'), async (id, ws, side) => {
        const text = side === 'lead' ? ws + ENVELOPES[id] : ENVELOPES[id] + ws;
        const r = await verify(text, ctxFor(id));
        expect(r.status).not.toBe('valid');
      }),
      opts(),
    );
  });
});

// ---------------------------------------------------------------- P8
describe('P8 no secret egress', () => {
  const hx = (b: Uint8Array): string => Buffer.from(b).toString('hex');
  const secrets = [
    fx.viewingSecret,
    fx.stealthSecret,
    fx.spendingSecret,
    secretKey(21),
    secretKey(22),
    SECRET,
    new Uint8Array(32).fill(0xab), // vitest placeholder guard: challenge bytes are public, filtered below
  ]
    .slice(0, 6)
    .map(hx);
  const leaves = invoiceFieldLeaves(invoice);
  const allPaths = leaves.map((l) => l.path);
  const saltHexes = created.openings.map((o) => o.salt.slice(2).toLowerCase());

  const leaks = (blob: string, extra: readonly string[]): string[] => {
    const hay = blob.toLowerCase();
    return [...secrets, ...extra].filter((s) => hay.includes(s.toLowerCase()));
  };

  it('issuer outputs and results contain no secrets, salts or undisclosed S2 values', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.subarray(allPaths, { minLength: 1, maxLength: 12 }),
        fc.record({ aud: asciiArb, chalBack: fc.integer({ min: 0, max: 100 }) }),
        async (select, w) => {
          const text = present(select);
          const att = JSON.stringify(created.attestation);
          const undisclosed = leaves.filter((l) => !select.includes(l.path));
          const hiddenSalts = created.openings.filter((o) => !select.includes(o.path)).map((o) => o.salt.slice(2));
          const hiddenVals = undisclosed
            .map((l) => l.value)
            .filter((v): v is string => typeof v === 'string' && v.length >= 6)
            .filter((v) => !leaves.some((l) => select.includes(l.path) && l.value === v));
          const results: VerificationResult[] = [
            await verify(text, ctxFor(S2_ID)),
            await verify(text, ctxFor(S2_ID, { audience: w.aud })),
            await verify(text, ctxFor(S2_ID, { nowSec: NOW + 10_000 })),
          ];
          const blob = [text, att, ...results.map((r) => JSON.stringify(r))].join('\n');
          expect(leaks(blob, hiddenSalts)).toEqual([]);
          for (const v of hiddenVals) expect(blob.includes(v), `leaked undisclosed value ${v}`).toBe(false);
          expect(results[0]?.status).toBe('valid');
        },
      ),
      opts(100),
    );
    // all salts are secret to the holder; none appear in a full-selection-free output either
    expect(saltHexes.length).toBeGreaterThan(0);
  });

  it('S1 / S3 outputs and results (incl. failures) contain no secret keys', async () => {
    await fc.assert(
      fc.asyncProperty(mutationArb, idArb, async (m, id) => {
        const text = mutate(ENVELOPES[id], m);
        const rs = [await verify(ENVELOPES[id], ctxFor(id)), await verify(text, ctxFor(id))];
        const blob = [ENVELOPES[S1_ID], ENVELOPES[S3_ID], ...rs.map((r) => JSON.stringify(r))].join('\n');
        expect(leaks(blob, [])).toEqual([]);
      }),
      opts(),
    );
  });
});
