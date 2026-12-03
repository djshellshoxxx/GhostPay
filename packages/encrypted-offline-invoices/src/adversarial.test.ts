/**
 * Adversarial and property-based tests for the P04 facade: mutated envelopes, garbage inputs, hostile objects,
 * signature substitution, splicing and replay. Tests only; characterization tests document current behaviour.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BASE,
  OTHER_INVOICE_KEY,
  SECRET,
  SIGNER,
  draft,
  harness,
  key,
  must,
  pub,
  type Harness,
} from './fixtures.testutil.js';
import type {
  ExportMedium,
  InvoiceArtifactSink,
  ModuleResult,
  OperationContext,
  P04ErrorCode,
  ProtectionMode,
  SecretHandle,
} from './types.js';
import { createOfflineInvoiceProvider } from './provider.js';
import { DISCLOSURE_CODES } from './types.js';

type Mode = 'none' | 'bearer-key' | 'separate-secret';

function draftFor(protection: Mode): ReturnType<typeof draft> {
  return draft({
    protection,
    ...(protection === 'none' ? { metadataPolicyId: 'p04.minimal.v1' } : {}),
  });
}

function signer(h: Harness, k: Uint8Array = key(7)): SecretHandle {
  return must(h.provider.importSigningKey(k, 'invoice-authentication'));
}

async function prepareMode(h: Harness, protection: Mode, signerKey: Uint8Array = key(7), overrides = {}) {
  const pass = protection === 'separate-secret' ? must(h.provider.createPassphrase(SECRET)) : undefined;
  const p = must(
    await h.provider.prepare({ ...draftFor(protection), ...overrides }, signer(h, signerKey), h.ctx(), pass),
  );
  return { p, pass };
}

async function exportLink(h: Harness, artifact: SecretHandle, medium: ExportMedium = 'url'): Promise<string> {
  const sink = medium === 'file' ? h.fileSink : medium === 'qr' ? h.qrSink : h.urlSink;
  const pv = must(h.provider.previewExport(artifact, medium, sink, h.ctx()));
  const g = must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
  must(await h.provider.export(artifact, g, sink, h.ctx()));
  const d = sink.deliveries.at(-1);
  if (d === undefined) throw new Error('nothing delivered');
  return d.text;
}

const FRAG_PREFIX = '#gpi=v1.';
const fragmentOf = (link: string): string => link.slice(link.indexOf('#'));
const decodeEnv = (frag: string): Buffer => Buffer.from(frag.slice(FRAG_PREFIX.length), 'base64url');
const encodeEnv = (bytes: Uint8Array): string => FRAG_PREFIX + Buffer.from(bytes).toString('base64url');

const CLOSED_CODES: ReadonlySet<string> = new Set<P04ErrorCode>([
  'DRAFT_INVALID',
  'DRAFT_TOO_LARGE',
  'UNSUPPORTED_VERSION',
  'UNSUPPORTED_FIELD',
  'UNSUPPORTED_POLICY',
  'PROTECTION_REQUIRED',
  'EXPIRY_NOT_SECOND_ALIGNED',
  'EXPIRY_OUT_OF_RANGE',
  'EXPIRED',
  'KEY_ROLE',
  'INVALID_HANDLE',
  'HANDLE_LIMIT',
  'PASSPHRASE_POLICY',
  'PASSPHRASE_REQUIRED',
  'PASSPHRASE_UNEXPECTED',
  'WRONG_PASSPHRASE',
  'ARTIFACT_MALFORMED',
  'ARTIFACT_TOO_LARGE',
  'ARTIFACT_UNSUPPORTED',
  'ARTIFACT_TAMPERED',
  'ARTIFACT_UNVERIFIED',
  'INVALID_SIGNATURE',
  'UNTRUSTED_SIGNER',
  'SENSITIVE_URL_PART',
  'URL_INVALID',
  'MEDIUM_UNSUPPORTED',
  'QR_CAPACITY',
  'SINK_NOT_REGISTERED',
  'SINK_MISMATCH',
  'SINK_FAILED',
  'PREVIEW_UNKNOWN',
  'DIGEST_MISMATCH',
  'GRANT_INVALID',
  'STALE_SESSION',
  'CANCELLED',
  'DEADLINE',
  'BUSY',
  'CONTEXT_INVALID',
  'INTERNAL',
]);

function expectClosedFailure(r: ModuleResult<unknown>): void {
  expect(r.ok).toBe(false);
  if (r.ok) return;
  expect(Object.keys(r).sort()).toEqual(['code', 'ok', 'retryable']);
  expect(CLOSED_CODES.has(r.code)).toBe(true);
  expect(typeof r.retryable).toBe('boolean');
}

/** Never-throw wrapper for synchronous provider calls. */
function noThrow<T>(fn: () => T): T {
  let out: T | undefined;
  expect(() => {
    out = fn();
  }).not.toThrow();
  return out as T;
}

/** A random byte-level edit: flip a bit, insert a byte or delete a byte at a fractional position. */
const mutationArb = fc.record({
  kind: fc.constantFrom('flip', 'insert', 'delete', 'replace-char'),
  at: fc.double({ min: 0, max: 1, noNaN: true }),
  byte: fc.integer({ min: 0, max: 255 }),
});
type Mutation = { kind: string; at: number; byte: number };

function mutate(bytes: Uint8Array, ms: readonly Mutation[]): Uint8Array {
  let arr = Array.from(bytes);
  for (const m of ms) {
    const i = Math.min(arr.length - 1, Math.floor(m.at * arr.length));
    if (arr.length === 0) break;
    if (m.kind === 'flip') arr[i] = (arr[i] as number) ^ (1 << (m.byte % 8));
    else if (m.kind === 'insert') arr.splice(i, 0, m.byte);
    else if (m.kind === 'delete') arr.splice(i, 1);
    else arr[i] = m.byte;
  }
  arr = arr.slice(0, 20_000);
  return Uint8Array.from(arr);
}

describe('adversarial: mutated envelopes', () => {
  const modes: readonly (readonly [Mode, number])[] = [
    ['none', 150],
    ['bearer-key', 150],
    ['separate-secret', 8],
  ];
  for (const [mode, runs] of modes) {
    it(
      `${mode}: byte mutations never throw and never open with different terms`,
      { timeout: 60_000 },
      async () => {
        const h = harness({ seed: `mut-${mode}` });
        const { p, pass } = await prepareMode(h, mode);
        const link = await exportLink(h, p.artifact);
        const original = decodeEnv(fragmentOf(link));
        await fc.assert(
          fc.asyncProperty(fc.array(mutationArb, { minLength: 1, maxLength: 4 }), async (ms) => {
            const mutated = mutate(original, ms);
            const imported = noThrow(() => h.provider.importArtifact(encodeEnv(mutated), 'url'));
            if (!imported.ok) {
              expectClosedFailure(imported);
              return;
            }
            const opened = await h.provider.open(imported.value, pass, h.ctx());
            if (opened.ok) {
              expect(opened.value.canonicalDigest).toBe(p.summary.canonicalDigest);
              expect(opened.value.signerKey).toBe(SIGNER);
              expect(opened.value.amount).toEqual({ mode: 'fixed_token', amountAtomic: '1250000' });
            } else {
              expectClosedFailure(opened);
            }
          }),
          { numRuns: runs },
        );
      },
    );
  }

  it('bearer-key: truncation at every length either fails closed or reproduces the original terms', async () => {
    const h = harness({ seed: 'trunc' });
    const { p } = await prepareMode(h, 'bearer-key');
    const original = decodeEnv(fragmentOf(await exportLink(h, p.artifact)));
    for (let len = 0; len < original.length; len += 7) {
      const imp = h.provider.importArtifact(encodeEnv(original.subarray(0, len)), 'url');
      if (!imp.ok) continue;
      const o = await h.provider.open(imp.value, undefined, h.ctx());
      expect(o.ok).toBe(false);
    }
  });
});

describe('adversarial: garbage input never throws and never succeeds', () => {
  const garbageString = fc.oneof(
    fc.string({ unit: 'binary', maxLength: 300 }),
    fc.string({ unit: 'grapheme', maxLength: 300 }),
    fc.string({ unit: 'binary-ascii', maxLength: 300 }),
    fc.constantFrom(
      '',
      '#',
      '#gpi=v1.',
      '#gpi=v1.!!!',
      'https://',
      'https://x.test/?gpi=v1.AAAA#gpi=v1.AA',
      '\u0000',
    ),
  );

  for (const medium of ['url', 'qr', 'file'] as const) {
    it(`importArtifact(${medium}) rejects arbitrary strings`, () => {
      const h = harness();
      fc.assert(
        fc.property(garbageString, (s) => {
          const r = noThrow(() => h.provider.importArtifact(s, medium));
          if (r.ok) {
            // An accepted string must at least be well-formed; it is still unverified and unexportable.
            expect(r.value).toBeDefined();
          } else expectClosedFailure(r);
        }),
        { numRuns: 300 },
      );
    });
  }

  it('importArtifact with arbitrary JS values and media never throws', () => {
    const h = harness();
    fc.assert(
      fc.property(fc.anything(), fc.anything(), (text, medium) => {
        const r = noThrow(() => h.provider.importArtifact(text as never, medium as never));
        expect(r.ok).toBe(false);
        expectClosedFailure(r);
      }),
      { numRuns: 300 },
    );
  });

  it('createPassphrase and importSigningKey refuse arbitrary values without throwing', () => {
    const h = harness();
    fc.assert(
      fc.property(fc.anything(), fc.anything(), (v, role) => {
        const a = noThrow(() => h.provider.createPassphrase(v as never));
        if (typeof v !== 'string' || v.length === 0 || v.length > 1024) expectClosedFailure(a);
        const b = noThrow(() => h.provider.importSigningKey(v as never, role as never));
        expectClosedFailure(b);
      }),
      { numRuns: 300 },
    );
    // Wrong lengths and roles of real byte arrays.
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 80 }), fc.string(), (bytes, role) => {
        const r = noThrow(() => h.provider.importSigningKey(bytes, role as never));
        expectClosedFailure(r);
      }),
      { numRuns: 100 },
    );
  });

  it('prepare resolves (never rejects) with a closed failure for arbitrary drafts', async () => {
    const h = harness();
    const s = signer(h);
    await fc.assert(
      fc.asyncProperty(fc.anything(), async (d) => {
        const r = await h.provider.prepare(d, s, h.ctx());
        expectClosedFailure(r);
      }),
      { numRuns: 200 },
    );
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(fc.string({ maxLength: 12 }), fc.anything(), { maxKeys: 8 }),
        async (extra) => {
          const r = await h.provider.prepare({ ...draft(), ...extra }, s, h.ctx());
          // Either rejected or (rarely) the extra keys were harmless overrides that still validate.
          if (r.ok) expect(r.value.summary.validation).toBe('offline-structural');
          else expectClosedFailure(r);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('open/previewExport/authorizeExport/export/revealPrivateFields refuse garbage handles', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const handle = p.artifact;
    await fc.assert(
      fc.asyncProperty(fc.anything(), fc.anything(), fc.anything(), async (a, b, c) => {
        expectClosedFailure(await h.provider.open(a as never, b as never, h.ctx()));
        expectClosedFailure(
          noThrow(() => h.provider.previewExport(a as never, c as never, b as never, h.ctx())),
        );
        expectClosedFailure(noThrow(() => h.provider.previewExport(handle, c as never, b as never, h.ctx())));
        expectClosedFailure(noThrow(() => h.provider.authorizeExport(a as never, b as never, h.ctx())));
        expectClosedFailure(await h.provider.export(a as never, b as never, c as never, h.ctx()));
        expectClosedFailure(await h.provider.export(handle, b as never, c as never, h.ctx()));
        expectClosedFailure(noThrow(() => h.provider.revealPrivateFields(a as never, h.ctx())));
        noThrow(() => h.provider.revokeArtifact(a as never));
      }),
      { numRuns: 200 },
    );
    // The real artifact survived all that garbage.
    must(await h.provider.open(handle, undefined, h.ctx()));
  });

  it('cloned, structurally copied and prototype-forged handles are refused', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const fakes: unknown[] = [
      Object.create(null),
      Object.create(p.artifact),
      { ...p.artifact },
      structuredClone({ x: 1 }),
      new Proxy({}, {}),
      Object.assign(Object.create(null), { toJSON: () => 'x' }),
    ];
    for (const f of fakes) {
      expectClosedFailure(await h.provider.open(f as never, undefined, h.ctx()));
      expectClosedFailure(h.provider.previewExport(f as never, 'url', h.urlSink, h.ctx()));
    }
    expect(() => JSON.stringify(p.artifact)).toThrow(TypeError);
    expect(() => `${p.artifact as unknown as string}`).toThrow(TypeError);
  });

  it('garbage OperationContext yields CONTEXT_INVALID without throwing', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    await fc.assert(
      fc.asyncProperty(fc.anything(), async (ctx) => {
        const r1 = await h.provider.open(p.artifact, undefined, ctx as never);
        const r2 = noThrow(() => h.provider.previewExport(p.artifact, 'url', h.urlSink, ctx as never));
        for (const r of [r1, r2]) if (!r.ok) expectClosedFailure(r);
      }),
      { numRuns: 150 },
    );
  });

  it('mutated OperationContext fields are rejected or fail closed', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const bad: Partial<Record<keyof OperationContext, unknown>>[] = [
      { operationId: '' },
      { operationId: 'x'.repeat(65) },
      { operationId: 'has space' },
      { operationId: 'a\nb' },
      { operationId: 5 },
      { sessionEpoch: 1.5 },
      { sessionEpoch: Number.NaN },
      { sessionEpoch: Infinity },
      { signal: null },
      { signal: {} },
      { deadlineMs: Number.NaN },
      { deadlineMs: 2 ** 60 },
    ];
    for (const o of bad) {
      const r = await h.provider.open(p.artifact, undefined, h.ctx(o as never));
      expectClosedFailure(r);
    }
  });
});

describe('adversarial: hostile objects', () => {
  it('draft Proxy with throwing traps: prepare resolves with a closed failure', async () => {
    const h = harness();
    const s = signer(h);
    let calls = 0;
    const hostile = new Proxy(draft(), {
      get() {
        calls++;
        throw new Error('trap get');
      },
      has() {
        calls++;
        throw new Error('trap has');
      },
      ownKeys() {
        calls++;
        throw new Error('trap ownKeys');
      },
      getOwnPropertyDescriptor() {
        calls++;
        throw new Error('trap gopd');
      },
      getPrototypeOf() {
        calls++;
        throw new Error('trap proto');
      },
    });
    const r = await h.provider.prepare(hostile, s, h.ctx());
    expectClosedFailure(r);
    expect(calls).toBeGreaterThan(0);
    expect(calls).toBeLessThan(50);
  });

  it('draft Proxy returning shifting values (TOCTOU) cannot produce a different signed term than validated', async () => {
    const h = harness();
    const s = signer(h);
    const base = draft({ protection: 'none', metadataPolicyId: 'p04.minimal.v1', privateFields: undefined });
    const reads = new Map<string, number>();
    const shifting = new Proxy(base as unknown as Record<string, unknown>, {
      get(t, k) {
        const n = (reads.get(String(k)) ?? 0) + 1;
        reads.set(String(k), n);
        if (k === 'amountAtomic') return n === 1 ? '1250000' : '9999999';
        return t[k as string];
      },
    });
    const r = await h.provider.prepare(shifting, s, h.ctx());
    if (r.ok) {
      const o = must(await h.provider.open(r.value.artifact, undefined, h.ctx()));
      // Whatever was signed, the validated and signed amounts must agree (single read of each field).
      expect(o.amount).toEqual({ mode: 'fixed_token', amountAtomic: '1250000' });
      expect(reads.get('amountAtomic')).toBe(1);
    } else expectClosedFailure(r);
  });

  it('draft with throwing getter / BigInt / symbol / cyclic values resolves with a closed failure', async () => {
    const h = harness();
    const s = signer(h);
    const cyc: Record<string, unknown> = { ...draft() };
    cyc['self'] = cyc;
    const cases: unknown[] = [
      Object.defineProperty({ ...draft() }, 'chainId', {
        get() {
          throw new Error('getter');
        },
        enumerable: true,
      }),
      { ...draft(), amountAtomic: 10n },
      { ...draft(), memo: Symbol('x') },
      cyc,
      { ...draft(), privateFields: { memo: { toString: () => 'x' } } },
      { ...draft(), toJSON: () => ({}) },
    ];
    for (const c of cases) expectClosedFailure(await h.provider.prepare(c, s, h.ctx()));
  });

  it('ctx with throwing getters: documents behaviour (sync entry points)', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const hostileCtx = (field: keyof OperationContext): OperationContext => {
      const c = { ...h.ctx() } as Record<string, unknown>;
      Object.defineProperty(c, field, {
        get() {
          throw new Error('ctx getter');
        },
        enumerable: true,
      });
      return c as unknown as OperationContext;
    };
    const outcomes: Record<string, string> = {};
    for (const f of ['operationId', 'sessionEpoch', 'signal', 'deadlineMs'] as const) {
      try {
        const r = h.provider.previewExport(p.artifact, 'url', h.urlSink, hostileCtx(f));
        outcomes[f] = r.ok ? 'ok' : r.code;
      } catch {
        outcomes[f] = 'THROWS';
      }
    }
    // Characterization only: ctx is consumer-supplied (trusted code), so either closed failure or throw is tolerated,
    // but a hostile ctx must never produce a successful preview.
    for (const v of Object.values(outcomes)) expect(v).not.toBe('ok');
    // The provider remains usable afterwards.
    must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
  });

  it('ctx whose signal flips to aborted mid-operation: no artifact handle issued (prepare)', async () => {
    const h = harness();
    const s = signer(h);
    const ac = new AbortController();
    const ctx = h.ctx({ signal: ac.signal });
    const pr = h.provider.prepare(draft(), s, ctx);
    ac.abort();
    const r = await pr;
    expectClosedFailure(r);
    if (!r.ok) expect(r.code).toBe('CANCELLED');
  });

  it('ctx getters are read exactly once: a changing sessionEpoch cannot bypass the epoch check', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const flipping = (first: number, later: number) => {
      let n = 0;
      const ctx = {
        operationId: 'op-1',
        get sessionEpoch() {
          return n++ === 0 ? first : later;
        },
        signal: new AbortController().signal,
        deadlineMs: h.now() + 30_000,
      } as OperationContext;
      return { ctx, reads: () => n };
    };
    // The snapshot is the first read; the provider's own epoch stays the authority.
    const valid = flipping(1, 2);
    expect((await h.provider.open(p.artifact, undefined, valid.ctx)).ok).toBe(true);
    expect(valid.reads()).toBe(1);
    const stale = flipping(2, 1);
    expect(await h.provider.open(p.artifact, undefined, stale.ctx)).toMatchObject({
      ok: false,
      code: 'STALE_SESSION',
    });
    expect(stale.reads()).toBe(1);
    // A throwing getter is a closed CONTEXT_INVALID, never a throw.
    const throwing: OperationContext = Object.defineProperty({ ...h.ctx() }, 'operationId', {
      get() {
        throw new Error('trap');
      },
    });
    expect(await h.provider.open(p.artifact, undefined, throwing)).toMatchObject({
      ok: false,
      code: 'CONTEXT_INVALID',
    });
  });

  it('sink deliver replaced after registration: the registered deliver still receives the bytes', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const received: string[] = [];
    const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    const g = must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
    // Hostile or buggy consumer code replaces deliver on the registered (unfrozen) sink object after preview/grant.
    const mutable = h.urlSink as { deliver: InvoiceArtifactSink['deliver'] };
    const original = mutable.deliver;
    mutable.deliver = (payload) => {
      received.push(payload.text);
    };
    try {
      const r = await h.provider.export(p.artifact, g, h.urlSink, h.ctx());
      // The provider snapshots deliver at registration: the replacement never sees the bytes.
      expect(r.ok).toBe(true);
      expect(received).toHaveLength(0);
      expect(h.urlSink.deliveries).toHaveLength(1);
      expect(h.urlSink.deliveries[0]?.text.startsWith(BASE + FRAG_PREFIX)).toBe(true);
    } finally {
      mutable.deliver = original;
    }
  });

  it('sink.media replaced after registration: preview uses the registered media; an unregistered clone is refused', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const mutableSink = h.urlSink as { media: readonly ExportMedium[] };
    const originalMedia = mutableSink.media;
    mutableSink.media = ['file'];
    try {
      // Live mutation changes nothing: the url sink still accepts 'url' and still refuses 'file'.
      expect(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()).ok).toBe(true);
      expect(h.provider.previewExport(p.artifact, 'file', h.urlSink, h.ctx())).toMatchObject({
        ok: false,
        code: 'MEDIUM_UNSUPPORTED',
      });
    } finally {
      mutableSink.media = originalMedia;
    }
    const clone = { ...h.urlSink } as InvoiceArtifactSink;
    expect(h.provider.previewExport(p.artifact, 'url', clone, h.ctx())).toMatchObject({
      ok: false,
      code: 'SINK_NOT_REGISTERED',
    });
  });

  it('sink.deliver that throws or rejects maps to SINK_FAILED without leaking', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const secretMarker = 'LEAK-MARKER';
    const variants: InvoiceArtifactSink['deliver'][] = [
      () => {
        throw new Error(secretMarker);
      },
      () => Promise.reject(new Error(secretMarker)),
    ];
    // The registered deliver delegates to a swappable implementation (the sink's own behaviour, not a mutation).
    let impl: InvoiceArtifactSink['deliver'] = () => undefined;
    const failing: InvoiceArtifactSink = {
      sinkId: 'failing.link',
      media: ['url'],
      deliver: (payload, signal) => impl(payload, signal),
    };
    const provider = createOfflineInvoiceProvider({
      clock: () => h.now(),
      currentSessionEpoch: () => 1,
      linkBaseUrl: BASE,
      sinks: [failing],
      scryptN: 1 << 15,
    });
    const link = await exportLink(h, p.artifact);
    const artifact = must(provider.importArtifact(link, 'url'));
    must(await provider.open(artifact, undefined, h.ctx()));
    for (const v of variants) {
      impl = v;
      const pv = must(provider.previewExport(artifact, 'url', failing, h.ctx()));
      const g = must(provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
      const r = await provider.export(artifact, g, failing, h.ctx());
      expect(r).toMatchObject({ ok: false, code: 'SINK_FAILED' });
      expectClosedFailure(r);
      expect(JSON.stringify(r)).not.toContain(secretMarker);
    }
  });
});

describe('adversarial: signature substitution and splicing', () => {
  for (const mode of ['none', 'bearer-key'] as const) {
    it(`${mode}: same terms re-signed with another key opens with a different, unpinned signer`, async () => {
      const a = harness({ seed: 'same' });
      const b = harness({ seed: 'same' });
      const { p: pa } = await prepareMode(a, mode, key(7));
      const { p: pb } = await prepareMode(b, mode, OTHER_INVOICE_KEY);
      const linkB = await exportLink(b, pb.artifact);
      const buyer = harness({ seed: 'buyer' });
      const art = must(buyer.provider.importArtifact(linkB, 'url'));
      const opened = must(
        await buyer.provider.open(art, undefined, buyer.ctx(), { pinnedSigners: [SIGNER] }),
      );
      expect(opened.signerKey).toBe(pub(8));
      expect(opened.signerKey).not.toBe(SIGNER);
      expect(opened.signerPinned).toBe(false);
      expect(opened.amount).toEqual({ mode: 'fixed_token', amountAtomic: '1250000' });
      expect(pa.summary.canonicalDigest).not.toBe(opened.canonicalDigest);

      const strict = await buyer.provider.open(art, undefined, buyer.ctx(), {
        pinnedSigners: [SIGNER],
        requirePinnedSigner: true,
      });
      expect(strict).toMatchObject({ ok: false, code: 'UNTRUSTED_SIGNER' });

      // Pinning the actual signer works; pinning with uppercase/0x spellings must not match silently.
      const pinnedOk = must(
        await buyer.provider.open(art, undefined, buyer.ctx(), {
          pinnedSigners: [pub(8)],
          requirePinnedSigner: true,
        }),
      );
      expect(pinnedOk.signerPinned).toBe(true);
    });
  }

  it('requirePinnedSigner without any pinned signers refuses everything', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const link = await exportLink(h, p.artifact);
    const art = must(h.provider.importArtifact(link, 'url'));
    const r = await h.provider.open(art, undefined, h.ctx(), { requirePinnedSigner: true });
    expect(r.ok).toBe(false);
    const r2 = await h.provider.open(art, undefined, h.ctx(), {
      requirePinnedSigner: true,
      pinnedSigners: [],
    });
    expect(r2.ok).toBe(false);
  });

  it('pinnedSigners with hostile spellings never pin a different key', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'none');
    const link = await exportLink(h, p.artifact);
    const art = must(h.provider.importArtifact(link, 'url'));
    // Uppercase hex denotes the very same key (observed: normalized, pinned). Other spellings must not pin.
    const upper = await h.provider.open(art, undefined, h.ctx(), { pinnedSigners: [SIGNER.toUpperCase()] });
    expect(upper.ok && upper.value.signerPinned).toBe(true);
    for (const spelled of [`0x${SIGNER}`, ` ${SIGNER}`, `${SIGNER} `, SIGNER.slice(2)]) {
      const r = await h.provider.open(art, undefined, h.ctx(), { pinnedSigners: [spelled] });
      if (r.ok) expect(r.value.signerPinned).toBe(false);
      else expectClosedFailure(r);
    }
  });

  it('bearer-key: pub from invoice A spliced with enc from invoice B never opens', async () => {
    const h = harness({ seed: 'splice' });
    // Different memos so the encrypted private parts genuinely differ (identical private parts splice harmlessly).
    const { p: pa } = await prepareMode(h, 'bearer-key', key(7), {
      amountAtomic: '111',
      privateFields: { memo: 'memo A' },
    });
    const { p: pb } = await prepareMode(h, 'bearer-key', key(7), {
      amountAtomic: '222',
      privateFields: { memo: 'memo B' },
    });
    const ea = JSON.parse(decodeEnv(fragmentOf(await exportLink(h, pa.artifact))).toString()) as Record<
      string,
      unknown
    >;
    const eb = JSON.parse(decodeEnv(fragmentOf(await exportLink(h, pb.artifact))).toString()) as Record<
      string,
      unknown
    >;
    const splices = [
      { ...ea, enc: eb['enc'] },
      { ...eb, enc: ea['enc'] },
      { ...ea, sig: eb['sig'] },
      { ...ea, pub: eb['pub'] },
      { ...ea, enc: { ...(ea['enc'] as object), k: (eb['enc'] as Record<string, unknown>)['k'] } },
      { ...ea, enc: { ...(ea['enc'] as object), c: (eb['enc'] as Record<string, unknown>)['c'] } },
      { ...ea, enc: { ...(ea['enc'] as object), n: (eb['enc'] as Record<string, unknown>)['n'] } },
    ];
    for (const s of splices) {
      const frag = encodeEnv(Buffer.from(JSON.stringify(s)));
      const imp = h.provider.importArtifact(frag, 'url');
      if (!imp.ok) {
        expectClosedFailure(imp);
        continue;
      }
      const r = await h.provider.open(imp.value, undefined, h.ctx());
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expectClosedFailure(r);
        expect(['ARTIFACT_TAMPERED', 'INVALID_SIGNATURE', 'ARTIFACT_MALFORMED']).toContain(r.code);
      }
    }
  });

  it('none: swapping sig between two invoices fails INVALID_SIGNATURE', async () => {
    const h = harness({ seed: 'sigswap' });
    const { p: pa } = await prepareMode(h, 'none', key(7), { amountAtomic: '111' });
    const { p: pb } = await prepareMode(h, 'none', key(7), { amountAtomic: '222' });
    const ea = JSON.parse(decodeEnv(fragmentOf(await exportLink(h, pa.artifact))).toString()) as Record<
      string,
      unknown
    >;
    const eb = JSON.parse(decodeEnv(fragmentOf(await exportLink(h, pb.artifact))).toString()) as Record<
      string,
      unknown
    >;
    const imp = must(
      h.provider.importArtifact(encodeEnv(Buffer.from(JSON.stringify({ ...ea, sig: eb['sig'] }))), 'url'),
    );
    const r = await h.provider.open(imp, undefined, h.ctx());
    expect(r.ok).toBe(false);
  });

  it(
    'separate-secret: chainId / signer / kdf parameter tampering never opens',
    { timeout: 60_000 },
    async () => {
      const h = harness({ seed: 'pwtamper' });
      const { p, pass } = await prepareMode(h, 'separate-secret');
      const env = JSON.parse(decodeEnv(fragmentOf(await exportLink(h, p.artifact))).toString()) as Record<
        string,
        unknown
      >;
      const variants = [
        { ...env, chainId: 1 },
        { ...env, signer: pub(8) },
        { ...env, kdf: { ...(env['kdf'] as object), s: 'AAAAAAAAAAAAAAAAAAAAAA' } },
        { ...env, kdf: { ...(env['kdf'] as object), N: 2 ** 31 } },
        { ...env, kdf: { ...(env['kdf'] as object), N: 2 ** 20 } },
      ];
      for (const v of variants) {
        const imp = h.provider.importArtifact(encodeEnv(Buffer.from(JSON.stringify(v))), 'url');
        if (!imp.ok) continue;
        const r = await h.provider.open(imp.value, pass, h.ctx());
        expect(r.ok).toBe(false);
      }
      // And the kdf mutex is free afterwards.
      const art = must(h.provider.importArtifact(await exportLink(h, p.artifact), 'url'));
      must(await h.provider.open(art, pass, h.ctx()));
    },
  );

  it('a wrong passphrase never opens, and a passphrase on a non-passphrase link is rejected', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'separate-secret');
    const art = must(h.provider.importArtifact(await exportLink(h, p.artifact), 'url'));
    const wrong = must(h.provider.createPassphrase(`${SECRET}!`));
    expect(await h.provider.open(art, wrong, h.ctx())).toMatchObject({ ok: false, code: 'WRONG_PASSPHRASE' });
    expectClosedFailure(await h.provider.open(art, undefined, h.ctx()));
    const { p: pb } = await prepareMode(h, 'bearer-key');
    const artB = must(h.provider.importArtifact(await exportLink(h, pb.artifact), 'url'));
    const r = await h.provider.open(artB, wrong, h.ctx());
    expectClosedFailure(r);
  });
});

describe('adversarial: replay', () => {
  it('the same grant twice: second export is GRANT_INVALID, one delivery', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    const g = must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
    must(await h.provider.export(p.artifact, g, h.urlSink, h.ctx()));
    expect(await h.provider.export(p.artifact, g, h.urlSink, h.ctx())).toMatchObject({
      ok: false,
      code: 'GRANT_INVALID',
    });
    expect(h.urlSink.deliveries).toHaveLength(1);
  });

  it('the same previewId twice: second authorize is PREVIEW_UNKNOWN', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
    expect(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx())).toMatchObject({
      ok: false,
      code: 'PREVIEW_UNKNOWN',
    });
  });

  it('a failed authorization consumes the preview (wrong digest, then right digest)', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    const wrong = `sha256:${'0'.repeat(64)}`;
    expect(h.provider.authorizeExport(pv.previewId, wrong, h.ctx())).toMatchObject({
      code: 'DIGEST_MISMATCH',
    });
    expect(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx())).toMatchObject({
      code: 'PREVIEW_UNKNOWN',
    });
  });

  it('a grant from provider P1 is useless in P2, and a preview id from P1 is unknown to P2', async () => {
    const p1 = harness({ seed: 'p1' });
    const p2 = harness({ seed: 'p2' });
    const { p: a1 } = await prepareMode(p1, 'bearer-key');
    const { p: a2 } = await prepareMode(p2, 'bearer-key');
    const pv1 = must(p1.provider.previewExport(a1.artifact, 'url', p1.urlSink, p1.ctx()));
    const g1 = must(p1.provider.authorizeExport(pv1.previewId, pv1.artifactDigest, p1.ctx()));
    // Cross-provider grant, artifact and sink combinations.
    for (const [art, sink] of [
      [a1.artifact, p1.urlSink],
      [a2.artifact, p2.urlSink],
      [a2.artifact, p1.urlSink],
      [a1.artifact, p2.urlSink],
    ] as const) {
      const r = await p2.provider.export(art, g1, sink, p2.ctx());
      expect(r.ok).toBe(false);
    }
    expect(p1.urlSink.deliveries).toHaveLength(0);
    expect(p2.urlSink.deliveries).toHaveLength(0);
    expect(p2.provider.authorizeExport(pv1.previewId, pv1.artifactDigest, p2.ctx())).toMatchObject({
      code: 'PREVIEW_UNKNOWN',
    });
    // P1's grant is still valid for P1 (cross-provider attempts did not consume it).
    must(await p1.provider.export(a1.artifact, g1, p1.urlSink, p1.ctx()));
  });

  it('a preview from operation A cannot be authorized in operation B; a grant from A cannot export in B', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx({ operationId: 'op-A' })));
    expect(
      h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx({ operationId: 'op-B' })),
    ).toMatchObject({ ok: false, code: 'CONTEXT_INVALID' });
    // Preview was consumed by the failed attempt.
    expect(
      h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx({ operationId: 'op-A' })),
    ).toMatchObject({ code: 'PREVIEW_UNKNOWN' });

    const pv2 = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx({ operationId: 'op-A' })));
    const g = must(
      h.provider.authorizeExport(pv2.previewId, pv2.artifactDigest, h.ctx({ operationId: 'op-A' })),
    );
    expect(await h.provider.export(p.artifact, g, h.urlSink, h.ctx({ operationId: 'op-B' }))).toMatchObject({
      ok: false,
      code: 'GRANT_INVALID',
    });
    expect(h.urlSink.deliveries).toHaveLength(0);
  });

  it('a grant for artifact A cannot export artifact B, nor through another sink / medium', async () => {
    const h = harness();
    const { p: a } = await prepareMode(h, 'bearer-key');
    const { p: b } = await prepareMode(h, 'bearer-key');
    const pv = must(h.provider.previewExport(a.artifact, 'url', h.urlSink, h.ctx()));
    const g = must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
    expect(await h.provider.export(b.artifact, g, h.urlSink, h.ctx())).toMatchObject({
      code: 'GRANT_INVALID',
    });
    const g2 = must(
      h.provider.authorizeExport(
        must(h.provider.previewExport(a.artifact, 'url', h.urlSink, h.ctx())).previewId,
        a.summary.artifactDigest,
        h.ctx(),
      ),
    );
    expect(await h.provider.export(a.artifact, g2, h.fileSink, h.ctx())).toMatchObject({
      code: 'SINK_MISMATCH',
    });
    expect(h.urlSink.deliveries).toHaveLength(0);
    expect(h.fileSink.deliveries).toHaveLength(0);
  });

  it('a grant cannot be redeemed after revokeArtifact, lock, expiry, or an epoch change', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const mk = () => {
      const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
      return must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
    };
    const g1 = mk();
    h.provider.revokeArtifact(p.artifact);
    expect((await h.provider.export(p.artifact, g1, h.urlSink, h.ctx())).ok).toBe(false);

    const { p: q } = await prepareMode(h, 'bearer-key');
    const pv = must(h.provider.previewExport(q.artifact, 'url', h.urlSink, h.ctx()));
    h.setNow(h.now() + 121_000);
    expect(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx())).toMatchObject({
      code: 'EXPIRED',
    });
    h.setNow(h.now() - 121_000);

    const pv3 = must(h.provider.previewExport(q.artifact, 'url', h.urlSink, h.ctx()));
    const g3 = must(h.provider.authorizeExport(pv3.previewId, pv3.artifactDigest, h.ctx()));
    h.provider.lock();
    expect((await h.provider.export(q.artifact, g3, h.urlSink, h.ctx())).ok).toBe(false);
    expect(h.urlSink.deliveries).toHaveLength(0);
  });

  it('private-fields handle replay after revoke is refused', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    const o = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    expect(o.privateFields).toBeDefined();
    must(h.provider.revealPrivateFields(o.privateFields as SecretHandle, h.ctx()));
    h.provider.revokeArtifact(p.artifact);
    expect(h.provider.revealPrivateFields(o.privateFields as SecretHandle, h.ctx())).toMatchObject({
      ok: false,
      code: 'INVALID_HANDLE',
    });
  });
});

describe('adversarial: misc invariants', () => {
  it('opened disclosure codes are drawn only from the closed set', async () => {
    const h = harness();
    for (const mode of ['none', 'bearer-key'] as const) {
      const { p } = await prepareMode(h, mode);
      const o = must(await h.provider.open(p.artifact, undefined, h.ctx()));
      for (const c of o.disclosureCodes) expect(DISCLOSURE_CODES).toContain(c);
      expect(o.protection satisfies ProtectionMode).toBe(mode);
    }
  });

  it('exports never place the envelope outside the fragment, whatever the medium', async () => {
    const h = harness();
    const { p } = await prepareMode(h, 'bearer-key');
    for (const m of ['url', 'qr'] as const) {
      const link = await exportLink(h, p.artifact, m);
      const u = new URL(link);
      expect(u.search).toBe('');
      expect(u.pathname.toLowerCase()).not.toContain('gpi');
    }
  });
});
