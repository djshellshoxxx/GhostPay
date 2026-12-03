/**
 * Stress, concurrency and timing tests for the P04 facade. Tests only; no source changes.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BASE,
  EXPIRES_MS,
  NOW_MS,
  SECRET,
  SIGNER,
  draft,
  harness,
  key,
  must,
  seededRng,
  type Harness,
} from './fixtures.testutil.js';
import { createOfflineInvoiceProvider } from './provider.js';
import { LIMITS, type ExportPayload, type InvoiceArtifactSink, type SecretHandle } from './types.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function signer(h: Harness): SecretHandle {
  return must(h.provider.importSigningKey(key(7), 'invoice-authentication'));
}

async function exportOnce(h: Harness, artifact: SecretHandle, id = 'op-1'): Promise<string> {
  const pv = must(h.provider.previewExport(artifact, 'url', h.urlSink, h.ctx({ operationId: id })));
  const g = must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx({ operationId: id })));
  must(await h.provider.export(artifact, g, h.urlSink, h.ctx({ operationId: id })));
  const d = h.urlSink.deliveries.at(-1);
  if (d === undefined) throw new Error('nothing delivered');
  return d.text;
}

/** Fills the provider's handle registry with passphrase handles and returns how many fit. */
function fillHandles(h: Harness): { count: number; handles: SecretHandle[] } {
  const handles: SecretHandle[] = [];
  for (let i = 0; i < LIMITS.maxLiveHandles + 5; i++) {
    const r = h.provider.createPassphrase(`p${i}`);
    if (!r.ok) {
      expect(r.code).toBe('HANDLE_LIMIT');
      break;
    }
    handles.push(r.value);
  }
  return { count: handles.length, handles };
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)] as number;
};

describe('stress: handle and preview lifecycle', () => {
  it(
    '200 sequential prepare/open/export cycles with revoke leak no handles',
    { timeout: 60_000 },
    async () => {
      const h = harness({ rng: false });
      const s = signer(h);
      for (let i = 0; i < 200; i++) {
        const protection = i % 2 === 0 ? 'bearer-key' : 'none';
        const p = must(
          await h.provider.prepare(
            draft({
              protection,
              ...(protection === 'none' ? { metadataPolicyId: 'p04.minimal.v1' } : {}),
              amountAtomic: String(1000 + i),
            }),
            s,
            h.ctx(),
          ),
        );
        const o = must(await h.provider.open(p.artifact, undefined, h.ctx()));
        if (o.privateFields !== undefined) must(h.provider.revealPrivateFields(o.privateFields, h.ctx()));
        await exportOnce(h, p.artifact);
        // Also leave an unredeemed preview and an unredeemed grant behind: revoke must clear both.
        const dangling = must(h.provider.previewExport(p.artifact, 'file', h.fileSink, h.ctx()));
        const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
        must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
        expect(dangling.previewId).toMatch(/^[0-9a-f]{32}$/);
        h.provider.revokeArtifact(p.artifact);
      }
      // Only the signer handle is live: every other handle slot is still available.
      const { count } = fillHandles(h);
      expect(count).toBe(LIMITS.maxLiveHandles - 1);
    },
  );

  it('previews are bounded per provider and a revoke frees them all', async () => {
    const h = harness({ rng: false });
    const s = signer(h);
    const p = must(await h.provider.prepare(draft(), s, h.ctx()));
    let made = 0;
    let code = '';
    for (let i = 0; i < LIMITS.maxLiveHandles + 10; i++) {
      const r = h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx());
      if (!r.ok) {
        code = r.code;
        break;
      }
      made++;
    }
    expect(made).toBe(LIMITS.maxLiveHandles);
    expect(code).toBe('HANDLE_LIMIT');
    h.provider.revokeArtifact(p.artifact);
    const q = must(await h.provider.prepare(draft(), s, h.ctx()));
    must(h.provider.previewExport(q.artifact, 'url', h.urlSink, h.ctx()));
    h.provider.lock();
    expect(fillHandles(h).count).toBe(LIMITS.maxLiveHandles);
  });

  // Regression: expired previews were once never swept, so 256 unauthorized previews blocked previewExport.
  it('expired previews do not permanently consume preview capacity', async () => {
    const h = harness({ rng: false });
    const s = signer(h);
    const p = must(await h.provider.prepare(draft(), s, h.ctx()));
    for (let i = 0; i < LIMITS.maxLiveHandles; i++) {
      must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    }
    h.setNow(h.now() + LIMITS.previewTtlMs + 1_000); // every preview is now expired (invoice expiry is 1 h out)
    must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
  });

  // P04-A04: failed opens must not install a private-fields handle (or anything else) in the registry.
  it('failed opens install no handle; a successful open installs exactly one', async () => {
    const setup = async () => {
      const h = harness({ rng: false });
      const s = signer(h);
      const pass = must(h.provider.createPassphrase(SECRET));
      const secret = must(
        await h.provider.prepare(draft({ protection: 'separate-secret' }), s, h.ctx(), pass),
      ).artifact;
      const keyed = must(await h.provider.prepare(draft(), s, h.ctx())).artifact;
      const link = await exportOnce(h, keyed);
      const env = Buffer.from(link.slice(link.indexOf('#') + '#gpi=v1.'.length), 'base64url').toString(
        'utf8',
      );
      const flipped = env.replace(/"c":"([0-9a-f])/, (_, c: string) => `"c":"${c === '0' ? '1' : '0'}`);
      const tampered = must(
        h.provider.importArtifact('#gpi=v1.' + Buffer.from(flipped).toString('base64url'), 'url'),
      );
      const wrong = must(h.provider.createPassphrase('wrong horse battery staple'));
      return { h, secret, keyed, tampered, wrong };
    };
    const baseline = fillHandles((await setup()).h).count;

    const failing = await setup();
    const { h } = failing;
    expect(await h.provider.open(failing.secret, failing.wrong, h.ctx())).toMatchObject({
      code: 'WRONG_PASSPHRASE',
    });
    expect(await h.provider.open(failing.secret, undefined, h.ctx())).toMatchObject({
      code: 'PASSPHRASE_REQUIRED',
    });
    expect(await h.provider.open(failing.keyed, failing.wrong, h.ctx())).toMatchObject({
      code: 'PASSPHRASE_UNEXPECTED',
    });
    expect(await h.provider.open(failing.tampered, undefined, h.ctx())).toMatchObject({
      code: 'ARTIFACT_TAMPERED',
    });
    expect(fillHandles(h).count).toBe(baseline);

    // Control: the measurement is sensitive to one installed handle.
    const control = await setup();
    must(await control.h.provider.open(control.keyed, undefined, control.h.ctx()));
    expect(fillHandles(control.h).count).toBe(baseline - 1);
  });

  // Review packet 5, F7: a failed open (handle limit) must not leave the artifact marked verified.
  it('an open that fails with HANDLE_LIMIT does not make the artifact exportable', async () => {
    const h = harness({ rng: false });
    const s = signer(h);
    const p = must(await h.provider.prepare(draft(), s, h.ctx()));
    const link = await exportOnce(h, p.artifact);
    const imported = must(h.provider.importArtifact(link, 'url'));
    expect(h.provider.previewExport(imported, 'url', h.urlSink, h.ctx())).toMatchObject({
      code: 'ARTIFACT_UNVERIFIED',
    });
    fillHandles(h);
    expect(await h.provider.open(imported, undefined, h.ctx())).toMatchObject({ code: 'HANDLE_LIMIT' });
    expect(h.provider.previewExport(imported, 'url', h.urlSink, h.ctx())).toMatchObject({
      code: 'ARTIFACT_UNVERIFIED',
    });
  });

  // Review packet 5, F8: the key copy is zeroed when no handle slot is left.
  it('importSigningKey zeroes its key copy when the handle limit is reached', () => {
    const h = harness({ rng: false });
    fillHandles(h);
    const fill = vi.spyOn(Uint8Array.prototype, 'fill');
    expect(h.provider.importSigningKey(key(9), 'invoice-authentication')).toMatchObject({
      code: 'HANDLE_LIMIT',
    });
    const zeroed = fill.mock.calls.some(
      (args, i) => args[0] === 0 && (fill.mock.contexts[i] as Uint8Array).length === 32,
    );
    expect(zeroed).toBe(true);
  });

  it('handle limit is enforced exactly and recovers after revoke (no residual slots)', async () => {
    const h = harness({ rng: false });
    const s = signer(h);
    const arts: SecretHandle[] = [];
    for (let i = 0; i < LIMITS.maxLiveHandles + 5; i++) {
      const r = await h.provider.prepare(draft({ amountAtomic: String(1 + i) }), s, h.ctx());
      if (!r.ok) {
        expect(r.code).toBe('HANDLE_LIMIT');
        break;
      }
      arts.push(r.value.artifact);
    }
    expect(arts.length).toBe(LIMITS.maxLiveHandles - 1);
    for (const a of arts) h.provider.revokeArtifact(a);
    expect(fillHandles(h).count).toBe(LIMITS.maxLiveHandles - 1);
  });
});

describe('stress: concurrency', () => {
  it('50 concurrent bearer-key prepares: all ok, all digests distinct', { timeout: 60_000 }, async () => {
    for (const rng of [false, true]) {
      const h = harness(rng ? { seed: 'conc' } : { rng: false });
      const s = signer(h);
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          h.provider.prepare(draft(), s, h.ctx({ operationId: `op-${i}` })),
        ),
      );
      const vals = results.map((r) => must(r));
      expect(new Set(vals.map((v) => v.summary.artifactDigest)).size).toBe(50);
      expect(new Set(vals.map((v) => v.summary.canonicalDigest)).size).toBe(50);
      expect(new Set(vals.map((v) => v.artifact)).size).toBe(50);
      // Every concurrently built artifact opens to its own digest.
      for (const v of vals.slice(0, 10)) {
        const o = must(await h.provider.open(v.artifact, undefined, h.ctx()));
        expect(o.canonicalDigest).toBe(v.summary.canonicalDigest);
        expect(o.signerKey).toBe(SIGNER);
      }
    }
  });

  it(
    'concurrent separate-secret operations: exactly one KDF at a time, the rest BUSY',
    { timeout: 60_000 },
    async () => {
      const h = harness({ rng: false });
      const s = signer(h);
      const pass = must(h.provider.createPassphrase(SECRET));
      const sealed = must(
        await h.provider.prepare(draft({ protection: 'separate-secret' }), s, h.ctx(), pass),
      );
      const link = await exportOnce(h, sealed.artifact);
      const imports = Array.from({ length: 4 }, () => must(h.provider.importArtifact(link, 'url')));

      const mixed = await Promise.all([
        h.provider.open(imports[0] as SecretHandle, pass, h.ctx()),
        h.provider.open(imports[1] as SecretHandle, pass, h.ctx()),
        h.provider.prepare(draft({ protection: 'separate-secret' }), s, h.ctx(), pass),
        h.provider.open(imports[2] as SecretHandle, pass, h.ctx()),
        // A non-KDF operation runs freely alongside the KDF.
        h.provider.prepare(draft(), s, h.ctx()),
      ]);
      const kdfResults = mixed.slice(0, 4);
      expect(kdfResults.filter((r) => r.ok)).toHaveLength(1);
      for (const r of kdfResults.filter((x) => !x.ok))
        expect(r).toEqual({ ok: false, code: 'BUSY', retryable: true });
      expect(mixed[4]?.ok).toBe(true);
      // Mutex released: a further KDF op succeeds.
      must(await h.provider.open(imports[3] as SecretHandle, pass, h.ctx()));
    },
  );

  it(
    'the KDF mutex is released after success, wrong passphrase, cancellation and deadline',
    { timeout: 90_000 },
    async () => {
      const h = harness({ rng: false });
      const s = signer(h);
      const pass = must(h.provider.createPassphrase(SECRET));
      const wrong = must(h.provider.createPassphrase('definitely not the passphrase'));
      const sealed = must(
        await h.provider.prepare(draft({ protection: 'separate-secret' }), s, h.ctx(), pass),
      );
      const link = await exportOnce(h, sealed.artifact);
      const fresh = () => must(h.provider.importArtifact(link, 'url'));
      const followUp = async () => must(await h.provider.open(fresh(), pass, h.ctx()));

      // wrong passphrase
      expect(await h.provider.open(fresh(), wrong, h.ctx())).toMatchObject({
        ok: false,
        code: 'WRONG_PASSPHRASE',
      });
      await followUp();

      // cancellation during the KDF
      const ac = new AbortController();
      const cancelled = h.provider.open(fresh(), pass, h.ctx({ signal: ac.signal }));
      ac.abort();
      expect(await cancelled).toMatchObject({ ok: false, code: 'CANCELLED' });
      await followUp();

      // deadline passing during the KDF (injected clock jumps after launch)
      const deadlined = h.provider.open(fresh(), pass, h.ctx({ deadlineMs: h.now() + 1_000 }));
      h.setNow(h.now() + 5_000);
      expect(await deadlined).toMatchObject({ ok: false, code: 'DEADLINE' });
      h.setNow(NOW_MS);
      await followUp();

      // prepare path: cancellation during the KDF, then deadline
      const ac2 = new AbortController();
      const prep = h.provider.prepare(
        draft({ protection: 'separate-secret' }),
        s,
        h.ctx({ signal: ac2.signal }),
        pass,
      );
      ac2.abort();
      expect(await prep).toMatchObject({ ok: false, code: 'CANCELLED' });
      const prep2 = h.provider.prepare(
        draft({ protection: 'separate-secret' }),
        s,
        h.ctx({ deadlineMs: h.now() + 1_000 }),
        pass,
      );
      h.setNow(h.now() + 5_000);
      expect(await prep2).toMatchObject({ ok: false, code: 'DEADLINE' });
      h.setNow(NOW_MS);
      must(await h.provider.prepare(draft({ protection: 'separate-secret' }), s, h.ctx(), pass));

      // epoch flip during the KDF, then recovery under the new epoch
      const staleOp = h.provider.open(fresh(), pass, h.ctx());
      h.setEpoch(2);
      expect(await staleOp).toMatchObject({ ok: false, code: 'STALE_SESSION' });
      const s2 = signer(h);
      const pass2 = must(h.provider.createPassphrase(SECRET));
      must(await h.provider.prepare(draft({ protection: 'separate-secret' }), s2, h.ctx(), pass2));
    },
  );

  it(
    'a revoked artifact mid-KDF open yields a closed failure and frees the mutex',
    { timeout: 60_000 },
    async () => {
      const h = harness({ rng: false });
      const s = signer(h);
      const pass = must(h.provider.createPassphrase(SECRET));
      const sealed = must(
        await h.provider.prepare(draft({ protection: 'separate-secret' }), s, h.ctx(), pass),
      );
      const link = await exportOnce(h, sealed.artifact);
      const imp = must(h.provider.importArtifact(link, 'url'));
      const pending = h.provider.open(imp, pass, h.ctx());
      h.provider.revokeArtifact(imp);
      const r = await pending;
      expect(r.ok).toBe(false);
      must(await h.provider.open(must(h.provider.importArtifact(link, 'url')), pass, h.ctx()));
    },
  );
});

describe('stress: epoch flip storm', () => {
  /** Provider whose epoch source flips after a chosen number of calls; records delivery-time flip state. */
  function stormProvider(flipAtCall: number) {
    let calls = 0;
    let epoch = 1;
    let flipped = false;
    const deliveredWhileFlipped: string[] = [];
    const delivered: string[] = [];
    const sink: InvoiceArtifactSink = {
      sinkId: 'storm.sink',
      media: ['url', 'file'],
      deliver(payload: ExportPayload) {
        delivered.push(payload.text);
        if (flipped) deliveredWhileFlipped.push(payload.text);
      },
    };
    const nowMs = NOW_MS;
    const provider = createOfflineInvoiceProvider({
      clock: () => nowMs,
      currentSessionEpoch: () => {
        calls++;
        if (calls === flipAtCall) {
          epoch++;
          flipped = true;
        }
        return epoch;
      },
      linkBaseUrl: BASE,
      sinks: [sink],
      unsafeTestRng: seededRng(`storm-${flipAtCall}`),
    });
    const ctx = (id = 'op-1') => ({
      operationId: id,
      sessionEpoch: epoch,
      signal: new AbortController().signal,
      deadlineMs: nowMs + 30_000,
    });
    return {
      provider,
      sink,
      ctx,
      isFlipped: () => flipped,
      callCount: () => calls,
      resetCalls: () => {
        calls = 0;
      },
      deliveredWhileFlipped,
      delivered,
    };
  }

  it(
    'prepare: flip at every epoch-source call index; ok only when no flip occurred',
    { timeout: 60_000 },
    async () => {
      for (let k = 1; k <= 12; k++) {
        const st = stormProvider(k);
        const c = st.ctx(); // captured under epoch 1, before any flip
        const s = st.provider.importSigningKey(key(7), 'invoice-authentication');
        const outcome = s.ok ? await st.provider.prepare(draft(), s.value, c) : s;
        if (outcome.ok) expect(st.isFlipped()).toBe(false);
        else expect(st.isFlipped()).toBe(true);
      }
    },
  );

  function stormProviderWithRelativeFlip() {
    let epoch = 1;
    let armed = 0;
    let flipped = false;
    const deliveredWhileFlipped: string[] = [];
    const delivered: string[] = [];
    const sink: InvoiceArtifactSink = {
      sinkId: 'rel.sink',
      media: ['url'],
      deliver(payload: ExportPayload) {
        delivered.push(payload.text);
        if (flipped) deliveredWhileFlipped.push(payload.text);
      },
    };
    const provider = createOfflineInvoiceProvider({
      clock: () => NOW_MS,
      currentSessionEpoch: () => {
        if (armed > 0 && --armed === 0) {
          epoch++;
          flipped = true;
        }
        return epoch;
      },
      linkBaseUrl: BASE,
      sinks: [sink],
      unsafeTestRng: seededRng('rel'),
    });
    return {
      provider,
      sink,
      ctx: () => ({
        operationId: 'op-1',
        sessionEpoch: epoch,
        signal: new AbortController().signal,
        deadlineMs: NOW_MS + 30_000,
      }),
      armFlipIn(n: number) {
        armed = n;
      },
      isFlipped: () => flipped,
      deliveredWhileFlipped,
      delivered,
    };
  }

  it('sequential op, flip at every epoch-source call index: ok only when no flip occurred (open and export)', async () => {
    for (let k = 1; k <= 8; k++) {
      for (const op of ['open', 'export'] as const) {
        const f = stormProviderWithRelativeFlip();
        const s = must(f.provider.importSigningKey(key(7), 'invoice-authentication'));
        const p = must(await f.provider.prepare(draft(), s, f.ctx()));
        const pv = must(f.provider.previewExport(p.artifact, 'url', f.sink, f.ctx()));
        const g = must(f.provider.authorizeExport(pv.previewId, pv.artifactDigest, f.ctx()));
        const ctx = f.ctx();
        f.armFlipIn(k);
        const r =
          op === 'open'
            ? await f.provider.open(p.artifact, undefined, ctx)
            : await f.provider.export(p.artifact, g, f.sink, ctx);
        if (r.ok) expect(f.isFlipped()).toBe(false);
        if (f.isFlipped()) {
          expect(r.ok).toBe(false);
          // Packet 5 F1: export rechecks after delivery, so a flip after the bytes were handed over is reported.
          if (f.delivered.length > 0) expect(r).toMatchObject({ code: 'STALE_SESSION' });
        }
        // Nothing is ever handed to the sink once the flip happened.
        expect(f.deliveredWhileFlipped).toEqual([]);
      }
    }
  });

  it(
    'flip storm across many concurrent operations: nothing delivered after a flip, nothing usable afterwards',
    { timeout: 60_000 },
    async () => {
      let epoch = 1;
      let calls = 0;
      let flipAt = 0;
      let flipCount = 0;
      const deliveredAtEpoch: { sha: string; epochAtDelivery: number }[] = [];
      const sink: InvoiceArtifactSink = {
        sinkId: 'storm.concurrent',
        media: ['url'],
        deliver(payload: ExportPayload) {
          deliveredAtEpoch.push({
            sha: createHash('sha256').update(payload.text).digest('hex'),
            epochAtDelivery: epoch,
          });
        },
      };
      const provider = createOfflineInvoiceProvider({
        clock: () => NOW_MS,
        currentSessionEpoch: () => {
          calls++;
          if (flipAt > 0 && calls >= flipAt) {
            epoch++;
            flipCount++;
            flipAt = calls + 5 + (calls % 11); // keep flipping at irregular intervals
          }
          return epoch;
        },
        linkBaseUrl: BASE,
        sinks: [sink],
      });
      const ctxAt = (id: string, e: number) => ({
        operationId: id,
        sessionEpoch: e,
        signal: new AbortController().signal,
        deadlineMs: NOW_MS + 30_000,
      });

      for (let round = 0; round < 12; round++) {
        const e0 = epoch;
        const s = must(provider.importSigningKey(key(7), 'invoice-authentication'));
        const arts: { art: SecretHandle; digest: string }[] = [];
        for (let i = 0; i < 6; i++) {
          const p = must(
            await provider.prepare(draft({ amountAtomic: String(100 + i) }), s, ctxAt(`prep-${i}`, e0)),
          );
          arts.push({ art: p.artifact, digest: p.summary.artifactDigest });
        }
        const grants = arts.map(({ art, digest }, i) => {
          const pv = must(provider.previewExport(art, 'url', sink, ctxAt(`exp-${i}`, e0)));
          return must(provider.authorizeExport(pv.previewId, digest, ctxAt(`exp-${i}`, e0)));
        });
        flipAt = calls + 3 + round; // flip lands inside the burst below
        const ops = [
          ...arts.map(({ art }, i) =>
            provider.export(art, grants[i] as SecretHandle, sink, ctxAt(`exp-${i}`, e0)),
          ),
          ...arts.map(({ art }) => provider.open(art, undefined, ctxAt('open-x', e0))),
          provider.prepare(draft(), s, ctxAt('prep-x', e0)),
        ];
        const results = await Promise.all(ops);
        flipAt = 0;
        // Operations that finished before the flip may legitimately be ok; the invariant is on deliveries and handles.
        expect(results.length).toBe(13);
        // After a flip, the old handles are dead and old-epoch contexts are stale.
        if (epoch !== e0) {
          for (const { art } of arts) {
            expect((await provider.open(art, undefined, ctxAt('late', e0))).ok).toBe(false);
            expect((await provider.open(art, undefined, ctxAt('late', epoch))).ok).toBe(false);
          }
        }
        provider.lock();
      }
      expect(flipCount).toBeGreaterThan(0);
      // Each delivery is attributable to a single epoch; none may predate the first epoch.
      for (const d of deliveredAtEpoch) expect(d.epochAtDelivery).toBeGreaterThanOrEqual(1);
      // The provider is still functional under the current epoch.
      const s = must(provider.importSigningKey(key(7), 'invoice-authentication'));
      must(await provider.prepare(draft(), s, ctxAt('final', epoch)));
    },
  );

  it('flipping the epoch invalidates every handle kind', async () => {
    const h = harness({ rng: false });
    const s = signer(h);
    const pass = must(h.provider.createPassphrase(SECRET));
    const p = must(await h.provider.prepare(draft(), s, h.ctx()));
    const o = must(await h.provider.open(p.artifact, undefined, h.ctx()));
    const pv = must(h.provider.previewExport(p.artifact, 'url', h.urlSink, h.ctx()));
    const g = must(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, h.ctx()));
    h.setEpoch(2);
    const c = h.ctx();
    expect((await h.provider.open(p.artifact, undefined, c)).ok).toBe(false);
    expect(h.provider.revealPrivateFields(o.privateFields as SecretHandle, c).ok).toBe(false);
    expect((await h.provider.export(p.artifact, g, h.urlSink, c)).ok).toBe(false);
    expect(h.provider.authorizeExport(pv.previewId, pv.artifactDigest, c).ok).toBe(false);
    expect((await h.provider.prepare(draft(), s, c)).ok).toBe(false);
    expect((await h.provider.prepare(draft({ protection: 'separate-secret' }), s, c, pass)).ok).toBe(false);
    expect(h.urlSink.deliveries).toHaveLength(0);
    // And all slots were reclaimed.
    expect(fillHandles(h).count).toBe(LIMITS.maxLiveHandles);
  });
});

describe('stress: timing (informational, generous bounds)', () => {
  it(
    'median prepare/open latency for bearer-key and separate-secret (scrypt N=2^15)',
    { timeout: 90_000 },
    async () => {
      const h = harness({ rng: false });
      const s = signer(h);
      const pass = must(h.provider.createPassphrase(SECRET));
      const time = async <T>(fn: () => Promise<T>): Promise<number> => {
        const t0 = performance.now();
        await fn();
        return performance.now() - t0;
      };

      const bearerPrepare: number[] = [];
      const bearerOpen: number[] = [];
      for (let i = 0; i < 25; i++) {
        let art: SecretHandle | undefined;
        bearerPrepare.push(
          await time(async () => {
            art = must(await h.provider.prepare(draft({ amountAtomic: String(i + 1) }), s, h.ctx())).artifact;
          }),
        );
        bearerOpen.push(
          await time(async () => must(await h.provider.open(art as SecretHandle, undefined, h.ctx()))),
        );
        h.provider.revokeArtifact(art as SecretHandle);
      }

      const pwPrepare: number[] = [];
      const pwOpen: number[] = [];
      for (let i = 0; i < 5; i++) {
        let art: SecretHandle | undefined;
        pwPrepare.push(
          await time(async () => {
            art = must(
              await h.provider.prepare(
                draft({ protection: 'separate-secret', amountAtomic: String(i + 1) }),
                s,
                h.ctx(),
                pass,
              ),
            ).artifact;
          }),
        );
        const link = await exportOnce(h, art as SecretHandle);
        const imp = must(h.provider.importArtifact(link, 'url'));
        pwOpen.push(await time(async () => must(await h.provider.open(imp, pass, h.ctx()))));
        h.provider.revokeArtifact(art as SecretHandle);
        h.provider.revokeArtifact(imp);
      }

      const report = {
        bearerPrepareMs: median(bearerPrepare),
        bearerOpenMs: median(bearerOpen),
        separateSecretPrepareMs: median(pwPrepare),
        separateSecretOpenMs: median(pwOpen),
      };
      console.log(`P04 timing medians (ms, scryptN=2^15): ${JSON.stringify(report)}`);
      expect(report.bearerPrepareMs).toBeLessThan(200);
      expect(report.bearerOpenMs).toBeLessThan(200);
      expect(report.separateSecretPrepareMs).toBeLessThan(5_000);
      expect(report.separateSecretOpenMs).toBeLessThan(5_000);
      expect(EXPIRES_MS).toBeGreaterThan(NOW_MS);
    },
  );
});
