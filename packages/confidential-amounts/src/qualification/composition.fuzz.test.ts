/**
 * Seeded fuzz and stress of the P13-07 qualification composition. Complements `composition.test.ts` (fixed cases) and
 * `composition.security-stress.test.ts` (36 scripted epochs per seed): here
 *  1. hostile configs (wrong types, deleted fields, accessors that throw or change, proxies, `__proto__` keys, wrong
 *     digests, pins and manifests) must be refused with a fixed-message `CtError` and leave no lease behind, and the
 *     composition may be built only when every consent, pin and key-digest requirement holds and every download goes to
 *     a pinned URL;
 *  2. hundreds of random open / request / close / caller-abort / lock / unlock / deadline / completion events, with
 *     SDK work that may ignore cancellation, must never run a second SDK instance beside unfinished SDK work, never
 *     return a result after the lease was revoked, and never leak a lease, waiter or timer.
 * The clock is manual (no real timers). A failing run prints its seed, step and recent events.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Hex } from 'viem';
import { CtError } from '../errors.js';
import { CT1_MANIFEST, type CtManifest } from '../manifest.js';
import type { ZamaRequestOptions, ZamaSdkPort, ZamaSession } from '../backends/zama.js';
import type { ArtifactFetch, FheKeyPin } from '../backends/zama-artifacts.js';
import { PAYER, ROUTER, STEALTH_KEY, TOKEN } from '../fixtures.testutil.js';
import { evidence, publicDecryption } from '../backends/zama.testutil.js';
import { SessionAuthority, type AuthorityClock, type LeaseKind } from './authority.js';
import { GuardedZamaPort, QUALIFICATION_ONLY, createQualificationComposition, qualificationDisclosureDigest, type QualificationConfig } from './composition.js';

const SEPOLIA = 11155111;
const RELAYER = 'https://relayer.testnet.zama.org';
const ORIGIN = 'https://keys.example.test';
const KEY = new Uint8Array([1, 2, 3, 4]);
const SHA = createHash('sha256').update(KEY).digest('hex');
const RPC = 'http://127.0.0.1:8545';
const PINS: Record<number, FheKeyPin> = {
  [SEPOLIA]: {
    chainId: SEPOLIA,
    relayerUrl: RELAYER,
    origins: [ORIGIN],
    publicKey: { id: 'pk', url: `${ORIGIN}/pk`, size: 4, sha256: SHA },
    crs: { id: 'crs', url: `${ORIGIN}/crs`, size: 4, sha256: SHA, capacity: 2048 },
    tfhe: '1.5.3',
    kms: '0.13.10',
  },
};
const MANIFEST: CtManifest = {
  ...CT1_MANIFEST,
  chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([k, c]) => [k, { ...c, ghostpay: { router: ROUTER, tokens: [TOKEN] } }])),
};
const HANDLE: Hex = `0x${'cd'.repeat(21)}00${BigInt(SEPOLIA).toString(16).padStart(16, '0')}0500`;
/** Known-answer encrypt evidence and KMS decryption proof (the guarded port checks their structure, P13-15). */
const EV = evidence(SEPOLIA);
const DPROOF = publicDecryption(SEPOLIA).decryptionProof;
const DIGEST = await qualificationDisclosureDigest({ chainId: SEPOLIA, rpcUrl: RPC, relayerUrl: RELAYER, keyOrigins: [ORIGIN] });

function validConfig(): QualificationConfig {
  return { marker: QUALIFICATION_ONLY, chainId: SEPOLIA, rpcUrl: RPC, runtime: 'node', manifest: MANIFEST, keyPins: PINS, requestTimeoutMs: 1000, disclosureDigest: DIGEST };
}

const AUTH_CODES = new Set(['INVALID_INPUT', 'MAINNET_REFUSED', 'CHAIN_NOT_SUPPORTED', 'CAPABILITY_REFUSED', 'ARTIFACT_UNPINNED', 'ARTIFACT_MISMATCH', 'BACKEND_UNAVAILABLE', 'CANCELLED', 'SESSION_LOCKED', 'QUEUE_FULL', 'TIMEOUT', 'STALE_RESULT']);

// ---------------------------------------------------------------------------------------------------------------
// 1. hostile configuration
// ---------------------------------------------------------------------------------------------------------------

const hostile: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom<unknown>(
    undefined, null, Number.NaN, Infinity, -Infinity, -1, 0, 1, 1.5, 2 ** 53, 11155111, 1, 31337, 84532, 10n, 11155111n, true, false, '', ' ', 'x', 'http://127.0.0.1:8545',
    [], {}, [[]], Symbol('s'), () => 1, new Date(0), new Map(), new Set(), new Number(1000), new String('x'), /x/, new Uint8Array(4), new Error('e'), Object.create(null) as object,
    JSON.parse('{"__proto__":{"chainId":1}}') as object, { __proto__: { marker: QUALIFICATION_ONLY } },
  ),
  fc.string({ maxLength: 40 }),
  fc.integer(),
  fc.double(),
  fc.anything({ maxDepth: 2, withBigInt: true, withNullPrototype: true }),
  fc.constant(new Proxy({}, { get: () => 1, ownKeys: () => ['a'], getOwnPropertyDescriptor: () => ({ value: 1, enumerable: true, configurable: true }) })),
);

const FIELDS = ['marker', 'chainId', 'rpcUrl', 'runtime', 'manifest', 'keyPins', 'requestTimeoutMs', 'disclosureDigest'] as const;
type Field = (typeof FIELDS)[number];

interface EditableConfig {
  manifest: { chains: Record<string, { relayerUrl: unknown; ghostpay: { router: unknown; tokens: unknown } }> };
  keyPins: Record<number, { origins: unknown; publicKey: Record<string, unknown>; crs: Record<string, unknown>; tfhe: unknown; relayerUrl: unknown }>;
}

/** Nested edits that keep most of the config valid so the deeper validation is exercised. */
function nested(base: Record<string, unknown>, path: string, value: unknown): Record<string, unknown> {
  const c = structuredClone(base);
  const e = c as unknown as EditableConfig;
  const chain = e.manifest.chains[String(SEPOLIA)] as EditableConfig['manifest']['chains'][string];
  const pin = e.keyPins[SEPOLIA] as EditableConfig['keyPins'][number];
  switch (path) {
    case 'router': chain.ghostpay.router = value; break;
    case 'tokens': chain.ghostpay.tokens = value; break;
    case 'relayerUrl': chain.relayerUrl = value; break;
    case 'pin.origins': pin.origins = value; break;
    case 'pin.pk': (pin as { publicKey: unknown }).publicKey = value; break;
    case 'pin.crs': (pin as { crs: unknown }).crs = value; break;
    case 'pin.pk.sha256': pin.publicKey['sha256'] = value; break;
    case 'pin.crs.url': pin.crs['url'] = value; break;
    case 'pin.tfhe': pin.tfhe = value; break;
    case 'pin.relayerUrl': pin.relayerUrl = value; break;
    default: throw new Error(path);
  }
  return c;
}
const NESTED = ['router', 'tokens', 'relayerUrl', 'pin.origins', 'pin.pk', 'pin.crs', 'pin.pk.sha256', 'pin.crs.url', 'pin.tfhe', 'pin.relayerUrl'];

function keyFetchRecording(calls: string[]): ArtifactFetch {
  return (url) => {
    calls.push(url);
    return Promise.resolve(new Response(KEY, { headers: { 'content-length': '4' } }));
  };
}

function idleAuthority(): SessionAuthority {
  const a = new SessionAuthority({ maxQueued: 2, deadlineMs: 5000 });
  a.unlock();
  return a;
}

function inertPort(): (p: unknown) => ZamaSdkPort {
  return () => ({
    open: () =>
      Promise.resolve({
        encrypt: () => Promise.resolve(EV),
        decryptValue: () => Promise.resolve(1n),
        decryptPublic: () => Promise.resolve({ cleartext: 1n, decryptionProof: DPROOF }),
        close: () => undefined,
      } as ZamaSession),
  });
}

describe('fuzz: createQualificationComposition over hostile configs', () => {
  it('refuses with a fixed-message CtError, or builds only when every consent, pin and digest requirement holds', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(fc.constantFrom(...FIELDS).map((f) => ({ kind: 'field' as const, f })), fc.constantFrom(...NESTED).map((p) => ({ kind: 'nested' as const, p }))),
        hostile,
        fc.boolean(),
        async (edit, value, remove) => {
          let config: Record<string, unknown> = { ...validConfig() };
          if (edit.kind === 'field') {
            if (remove) delete config[edit.f];
            else config[edit.f satisfies Field] = value;
          } else {
            try {
              config = nested(config, edit.p, value);
            } catch {
              return; // the hostile value cannot be placed (not cloneable): not a config shape
            }
          }
          const authority = idleAuthority();
          const calls: string[] = [];
          let portPins = 0;
          let result: { ok: true } | { ok: false; error: unknown };
          try {
            await createQualificationComposition(config as unknown as QualificationConfig, {
              authority,
              fetch: keyFetchRecording(calls),
              port: (p) => {
                portPins += 1;
                return inertPort()(p);
              },
            });
            result = { ok: true };
          } catch (error) {
            result = { ok: false, error };
          }
          // Whatever happened, no lease, waiter or fetch-in-flight remains.
          expect(authority.stats()).toMatchObject({ active: 0, queued: 0 });
          if (!result.ok) {
            const e = result.error;
            expect(e, `raw error: ${String(e)}`).toBeInstanceOf(CtError);
            expect(AUTH_CODES.has((e as CtError).code), (e as CtError).code).toBe(true);
            expect((e as CtError).message.length).toBeLessThanOrEqual(120);
            if (typeof value === 'string' && value.length > 3) expect((e as CtError).message).not.toContain(value);
            expect(portPins).toBe(0); // the SDK port is only built after consent and verified key bytes
            return;
          }
          // Built: re-derive every requirement from the (plain-data) config itself.
          const c = config as unknown as QualificationConfig;
          expect(c.marker).toBe(QUALIFICATION_ONLY);
          expect(c.chainId).toBe(SEPOLIA);
          expect(Number.isInteger(c.requestTimeoutMs) && c.requestTimeoutMs > 0).toBe(true);
          // (The manifest's router/token shape is checked by ZamaBackend at use, not when the composition is built.)
          // A missing manifest falls back to the shipped CT1 manifest, which pins no router and so refuses every operation.
          const chain = ((c.manifest ?? CT1_MANIFEST).chains as Record<string, { relayerUrl: string }>)[String(SEPOLIA)];
          const pin = c.keyPins?.[SEPOLIA];
          expect(pin?.publicKey).not.toBeNull();
          expect(c.disclosureDigest).toBe(await qualificationDisclosureDigest({ chainId: SEPOLIA, rpcUrl: c.rpcUrl, relayerUrl: chain?.relayerUrl as string, keyOrigins: pin?.origins ?? [] }));
          expect(calls).toEqual([`${ORIGIN}/pk`, `${ORIGIN}/crs`].map((u, i) => (i === 0 ? (pin?.publicKey?.url ?? u) : (pin?.crs?.url ?? u))));
          for (const u of calls) expect(pin?.origins).toContain(new URL(u).origin);
          expect(portPins).toBe(1);
        },
      ),
      { seed: 0x70_c0_01, numRuns: 1500 },
    );
  });

  it('accessors and proxies on the config are contained: a throwing or changing field never escapes raw or builds a different composition', async () => {
    const base = validConfig() as unknown as Record<string, unknown>;
    for (const f of FIELDS) {
      for (const mode of ['throw', 'flip'] as const) {
        let reads = 0;
        const config = { ...base } as Record<string, unknown>;
        Object.defineProperty(config, f, {
          enumerable: true,
          get() {
            reads += 1;
            if (mode === 'throw') throw new Error(`secret detail ${RPC}`);
            return reads === 1 ? base[f] : { evil: true };
          },
        });
        const authority = idleAuthority();
        let error: unknown;
        let ok = false;
        try {
          await createQualificationComposition(config as unknown as QualificationConfig, { authority, fetch: keyFetchRecording([]), port: inertPort() });
          ok = true;
        } catch (e) {
          error = e;
        }
        if (mode === 'throw') {
          expect(ok, `${f} throw`).toBe(false);
          expect(error, `${f}: ${String(error)}`).toBeInstanceOf(CtError);
          expect((error as CtError).message).not.toContain('secret');
        } else if (!ok) {
          expect(error, `${f}: ${String(error)}`).toBeInstanceOf(CtError);
        }
        expect(authority.stats()).toMatchObject({ active: 0, queued: 0 });
      }
    }
    const proxied = new Proxy(validConfig(), { get: () => { throw new Error('secret proxy'); }, ownKeys: () => { throw new Error('secret keys'); } });
    for (const bad of [proxied, null, undefined, 7, 'x', [], () => 1]) {
      const r = await createQualificationComposition(bad as unknown as QualificationConfig, { authority: idleAuthority(), fetch: keyFetchRecording([]), port: inertPort() }).then(() => 'ok', (e: unknown) => e);
      expect(r, String(r)).toBeInstanceOf(CtError);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 2. concurrent lease acquire / abort / lock / unlock stress through the guarded port
// ---------------------------------------------------------------------------------------------------------------

const DEADLINE = 150;
const REQUEST_TIMEOUT = 60;
const SEEDS = [0x70_c1_01, 0x70_c1_02, 0x70_c1_03, 0x70_c1_04, 0x70_c1_05, 0x70_c1_06];
const STEPS = 650;
const KINDS: LeaseKind[] = ['encrypt', 'user-decrypt', 'public-decrypt'];

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class SimClock implements AuthorityClock {
  t = 0;
  n = 0;
  readonly timers = new Map<number, { at: number; fn: () => void }>();
  readonly now = (): number => this.t;
  readonly setTimer = (fn: () => void, ms: number): number => {
    this.n += 1;
    this.timers.set(this.n, { at: this.t + ms, fn });
    return this.n;
  };
  readonly clearTimer = (id: unknown): void => {
    this.timers.delete(id as number);
  };
  skip(ms: number): void {
    this.t += ms;
  }
  advance(ms: number): void {
    this.t += ms;
    for (const [id, tm] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) if (tm.at <= this.t && this.timers.delete(id)) tm.fn();
  }
}

interface SimSession {
  readonly id: number;
  closed: boolean;
  unsettled: number;
  terminates: boolean;
}
interface Pending {
  readonly session: SimSession;
  readonly what: string;
  readonly settle: (mode: 'ok' | 'bad' | 'raw') => void;
  readonly kill: () => void;
}
interface SimJob {
  readonly id: number;
  readonly kind: LeaseKind;
  readonly ctl: AbortController;
  readonly steps: number;
  readonly startAt: number;
  readonly epoch0: number;
  done: boolean;
  outcome?: string;
}

class Violation extends Error {}

class Sim {
  readonly rnd: () => number;
  readonly clock = new SimClock();
  readonly auth: SessionAuthority;
  readonly sessions: SimSession[] = [];
  readonly pending: Pending[] = [];
  readonly jobs: SimJob[] = [];
  readonly trace: string[] = [];
  readonly openOrder: number[] = [];
  epochCounter = 0;
  step = 0;
  readonly outcomes: Record<string, number> = {};

  constructor(readonly seed: number) {
    this.rnd = prng(seed);
    this.auth = new SessionAuthority({ maxQueued: 6, deadlineMs: DEADLINE }, this.clock);
    this.auth.unlock();
    this.epochCounter = 1;
  }

  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.rnd() * xs.length)] as T;
  }
  log(s: string): void {
    this.trace.push(`#${String(this.step)} t=${String(this.clock.t)} ${s}`);
  }
  fail(msg: string): never {
    throw new Violation(`${msg}\n  seed=0x${this.seed.toString(16)} step=${String(this.step)}\n  recent:\n    ${this.trace.slice(-18).join('\n    ')}`);
  }

  /** The SDK double: every call can stay pending, can ignore cancellation, can return junk or throw raw text. */
  readonly inner: ZamaSdkPort = {
    open: async (o) => {
      for (const s of this.sessions) {
        if (!s.closed || s.unsettled > 0) this.fail(`SDK instance ${String(this.sessions.length)} started while instance ${String(s.id)} is ${s.closed ? 'closed but has unsettled work' : 'still open'}`);
      }
      const session: SimSession = { id: this.sessions.length, closed: false, unsettled: 0, terminates: this.rnd() < 0.5 };
      this.sessions.push(session);
      this.openOrder.push(session.id);
      try {
        o.fence?.();
        if (this.rnd() < 0.5) {
          await this.gate(session, 'open');
          o.fence?.();
        }
      } catch (e) {
        session.closed = true; // the SDK never came up: no instance exists
        throw e;
      }
      const call = <T>(what: string, good: () => T, junk: () => unknown): Promise<T> => this.gate(session, what, good, junk);
      return {
        encrypt: (_p, opts?: ZamaRequestOptions) => {
          this.checkOptions(opts);
          return call('encrypt', () => (EV), () => ({ handle: '0x12', inputProof: '0xzz' }));
        },
        decryptValue: (_p, opts?: ZamaRequestOptions) => {
          this.checkOptions(opts);
          return call('decrypt', () => 42n, () => 2n ** 70n);
        },
        decryptPublic: (_h, opts?: ZamaRequestOptions) => {
          this.checkOptions(opts);
          return call('decryptPublic', () => ({ cleartext: 9n, decryptionProof: DPROOF }), () => ({ cleartext: -1n, decryptionProof: '0x' }));
        },
        close: () => {
          if (session.closed) return;
          session.closed = true;
          if (session.terminates) for (const p of this.pending.filter((x) => x.session === session)) p.kill();
          if (this.rnd() < 0.05) throw new Error('terminate failed secret');
        },
      };
    },
  };

  checkOptions(opts: ZamaRequestOptions | undefined): void {
    if (opts?.signal === undefined || opts.timeout === undefined) this.fail('SDK request without a lease signal or timeout');
    if (opts.timeout < 1 || opts.timeout > REQUEST_TIMEOUT) this.fail(`SDK request timeout ${String(opts.timeout)} outside 1..${String(REQUEST_TIMEOUT)}`);
  }

  gate<T>(session: SimSession, what: string, good?: () => T, junk?: () => unknown): Promise<T> {
    session.unsettled += 1;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = (): void => {
        settled = true;
        session.unsettled -= 1;
        const i = this.pending.findIndex((p) => p.settle === settle);
        if (i >= 0) this.pending.splice(i, 1);
      };
      const settle = (mode: 'ok' | 'bad' | 'raw'): void => {
        if (settled) return;
        done();
        if (mode === 'raw') reject(new Error('relayer said secret https://evil.test'));
        else if (mode === 'bad' && junk !== undefined) resolve(junk() as T);
        else resolve((good?.() ?? undefined) as T);
      };
      const kill = (): void => {
        if (settled) return;
        done();
        reject(new Error('terminated secret'));
      };
      this.pending.push({ session, what, settle, kill });
    });
  }

  startJob(): void {
    const kind = this.pick(KINDS);
    const job: SimJob = { id: this.jobs.length, kind, ctl: new AbortController(), steps: this.pick([0, 1, 1, 2, 3]), startAt: this.clock.t, epoch0: this.epochCounter, done: false };
    this.jobs.push(job);
    this.log(`start j${String(job.id)} ${kind} steps=${String(job.steps)}`);
    const port = new GuardedZamaPort({ inner: this.inner, authority: this.auth, chainId: SEPOLIA, requestTimeoutMs: REQUEST_TIMEOUT, kind, signal: job.ctl.signal });
    const valid = (what: string): void => {
      // A result is only handed back while the lease is live: same epoch, not cancelled, before the deadline.
      if (this.epochCounter !== job.epoch0 || job.ctl.signal.aborted || this.clock.t >= job.startAt + DEADLINE) {
        this.fail(`j${String(job.id)} got a ${what} result after its lease was revoked (epoch ${String(this.epochCounter)} vs ${String(job.epoch0)}, aborted=${String(job.ctl.signal.aborted)}, t=${String(this.clock.t)} vs deadline ${String(job.startAt + DEADLINE)})`);
      }
    };
    void (async () => {
      let session: ZamaSession | undefined;
      try {
        session = await port.open({ chainId: SEPOLIA, ...(kind === 'user-decrypt' ? { stealthKey: STEALTH_KEY } : {}) });
        valid('open');
        for (let i = 0; i < job.steps; i++) {
          if (kind === 'encrypt') {
            const r = await session.encrypt({ contractAddress: ROUTER, userAddress: PAYER, value: 5n });
            if (r.handle !== EV.handle || r.inputProof !== EV.inputProof) this.fail('a malformed encrypt response was returned to the caller');
          } else if (kind === 'user-decrypt') {
            if ((await session.decryptValue({ handle: HANDLE, contractAddress: ROUTER })) !== 42n) this.fail('an out-of-range decrypted value was returned to the caller');
          } else {
            const r = await session.decryptPublic(HANDLE);
            if (r.cleartext !== 9n || r.decryptionProof !== DPROOF) this.fail('a malformed public decryption was returned to the caller');
          }
          valid('request');
        }
        job.outcome = 'ok';
      } catch (e) {
        if (!(e instanceof CtError)) job.outcome = `RAW:${String(e)}`;
        else {
          job.outcome = e.code;
          if (/secret|evil/.test(e.message)) this.fail(`error message leaks SDK text: ${e.message}`);
        }
      } finally {
        try {
          session?.close();
        } catch {
          this.fail('close() threw to the caller');
        }
        job.done = true;
        this.outcomes[job.outcome ?? 'none'] = (this.outcomes[job.outcome ?? 'none'] ?? 0) + 1;
      }
    })();
  }

  async flush(): Promise<void> {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  }

  check(): void {
    const st = this.auth.stats();
    if (st.active > 1 || st.peakActive > 1) this.fail('more than one lease active');
    if (st.queued > 6) this.fail('queue over its limit');
    // No SDK instance beside another: at most one session is open-or-unsettled at any time.
    const present = this.sessions.filter((s) => !s.closed || s.unsettled > 0);
    if (present.length > 1) this.fail(`${String(present.length)} SDK instances present at once`);
    // A lease is held exactly while an SDK instance is present or being opened (never freed early).
    if (present.length === 1 && st.active !== 1) this.fail('an SDK instance is present but no lease is held');
    if (this.clock.timers.size > st.active + st.queued) this.fail('a timer outlived its waiter');
    for (const j of this.jobs) if (j.outcome?.startsWith('RAW:') === true) this.fail(`raw error escaped: ${j.outcome}`);
  }

  async stepOnce(): Promise<void> {
    this.step += 1;
    const r = this.rnd();
    const live = this.jobs.filter((j) => !j.done);
    if (r < 0.22 && this.jobs.length < 160 && live.length < 24) this.startJob();
    else if (r < 0.52 && this.pending.length > 0) {
      const p = this.pick(this.pending);
      const mode = this.pick(['ok', 'ok', 'ok', 'ok', 'ok', 'ok', 'bad', 'raw'] as const);
      this.log(`settle ${p.what} of s${String(p.session.id)} ${mode}`);
      p.settle(mode);
    } else if (r < 0.64) {
      const ms = this.pick([1, 10, 30, 60, 100, 149, 150, 200]);
      this.log(`advance ${String(ms)}`);
      this.clock.advance(ms);
    } else if (r < 0.68) {
      const ms = this.pick([20, 80, 160]);
      this.log(`skip ${String(ms)} (no timers fire)`);
      this.clock.skip(ms);
    } else if (r < 0.74) {
      this.log('lock');
      this.auth.lock();
      this.epochCounter += 1;
    } else if (r < 0.84) {
      this.log('unlock');
      this.auth.unlock();
      this.epochCounter += 1;
    } else if (r < 0.94 && live.length > 0) {
      const j = this.pick(live);
      this.log(`caller-abort j${String(j.id)}`);
      j.ctl.abort();
    }
    await this.flush();
    this.check();
  }

  async drain(): Promise<void> {
    this.auth.unlock();
    this.epochCounter += 1;
    for (let guard = 0; guard < 400; guard++) {
      for (const p of [...this.pending]) p.settle('ok');
      this.clock.advance(DEADLINE + 1);
      await this.flush();
      this.check();
      if (this.jobs.every((j) => j.done) && this.pending.length === 0) break;
    }
    this.auth.lock();
    await this.flush();
    this.check();
    const stuck = this.jobs.filter((j) => !j.done);
    if (stuck.length > 0) this.fail(`${String(stuck.length)} jobs never finished (lease leak or hang)`);
    const st = this.auth.stats();
    if (st.active !== 0 || st.queued !== 0) this.fail(`lease or waiter leaked: ${JSON.stringify(st)}`);
    if (this.clock.timers.size !== 0) this.fail(`${String(this.clock.timers.size)} timers leaked`);
    if (this.sessions.some((s) => !s.closed || s.unsettled > 0)) this.fail('an SDK session was never closed or settled');
    // The authority is usable again at once.
    this.auth.unlock();
    (await this.auth.acquire('artifact')).release();
  }
}

describe('stress: concurrent lease acquire / abort / lock / unlock through GuardedZamaPort', () => {
  const totals: Record<string, number> = {};
  it.each(SEEDS)('one SDK instance at a time, no result after revocation, no leak, seed %i', async (seed) => {
    const sim = new Sim(seed);
    for (let i = 0; i < STEPS; i++) await sim.stepOnce();
    await sim.drain();
    for (const [k, v] of Object.entries(sim.outcomes)) totals[k] = (totals[k] ?? 0) + v;
    expect(sim.jobs.length).toBeGreaterThan(40);
  }, 50_000);

  it('the random schedules reach success, cancellation, deadline, lock, stale and response-validation outcomes', () => {
    for (const code of ['ok', 'CANCELLED', 'TIMEOUT', 'SESSION_LOCKED', 'STALE_RESULT', 'RESPONSE_INVALID', 'QUEUE_FULL']) expect(totals[code] ?? 0, code).toBeGreaterThan(0);
    console.info(`[P13-07 composition stress] ${JSON.stringify(totals)}`);
  });
});
