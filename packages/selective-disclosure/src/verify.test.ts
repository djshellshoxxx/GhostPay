import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { canonicalize } from '@ghostpay/invoice-schema';
import { describe, expect, it, vi } from 'vitest';
import { CURVE_ORDER, toHex } from './encoding.js';
import { MemoryReplayStore } from './replay.js';
import { createVerifier } from './verify.js';
import { createKeyPossession, keyPossessionStatement } from './statements/keyPossession.js';
import type { EvidenceOutcome, KeyPossessionExpectations, ReplayStore, StatementCheck, StatementModule, VerificationContext } from './types.js';
import { ADDRESS, AUDIENCE, CHALLENGE, NOW, SECRET, SECRET_BOX, context, newStore, verifyCtx } from './testutil/fixtures.testutil.js';

const verify = createVerifier([keyPossessionStatement]);
const text = createKeyPossession(SECRET_BOX, context());
const NE = keyPossessionStatement.notEstablished;

describe('verify core', () => {
  it('valid', async () => {
    const r = await verify(text, verifyCtx());
    expect(r).toEqual({
      status: 'valid',
      statement: 'ghostpay.sd.key-possession',
      established: ['key-possession-at-issuance', 'audience-challenge-binding'],
      notEstablished: NE,
      disclosed: { statement: 'ghostpay.sd.key-possession', address: ADDRESS },
    });
  });
  it('failures carry no claims or disclosure', async () => {
    const r = await verify(text, verifyCtx({ audience: 'other' }));
    expect(r).toEqual({ status: 'invalid', statement: 'ghostpay.sd.key-possession', reason: 'AUDIENCE_MISMATCH', established: [], notEstablished: NE });
    expect(r.disclosed).toBeUndefined();
  });
  it.each([
    ['not object', null],
    ['unregistered statement', { statement: 'ghostpay.sd.invoice-fields' }],
    ['bad statement', { statement: 'x' }],
    ['audience empty', { audience: '' }],
    ['audience padded', { audience: ' a' }],
    ['audience nonascii', { audience: 'é' }],
    ['audience long', { audience: 'a'.repeat(81) }],
    ['challenge short', { challenge: '0x12' }],
    ['challenge upper', { challenge: `0x${'AB'.repeat(32)}` }],
    ['now neg', { nowSec: -1 }],
    ['now NaN', { nowSec: Number.NaN }],
    ['now Infinity', { nowSec: Number.POSITIVE_INFINITY }],
    ['now -Infinity', { nowSec: Number.NEGATIVE_INFINITY }],
    ['now string', { nowSec: '1800000000' }],
    ['now unsafe', { nowSec: 2 ** 53 }],
    ['maxAge NaN', { maxAgeSec: Number.NaN }],
    ['maxAge frac', { maxAgeSec: 1.5 }],
    ['skew NaN', { clockSkewSec: Number.NaN }],
    ['skew Infinity', { clockSkewSec: Number.POSITIVE_INFINITY }],
    ['challengeIssuedAt missing', { challengeIssuedAtSec: undefined }],
    ['challengeIssuedAt NaN', { challengeIssuedAtSec: Number.NaN }],
    ['challengeIssuedAt Infinity', { challengeIssuedAtSec: Number.POSITIVE_INFINITY }],
    ['challengeIssuedAt neg', { challengeIssuedAtSec: -1 }],
    ['challengeIssuedAt frac', { challengeIssuedAtSec: 1.5 }],
    ['challengeIssuedAt beyond now+skew', { challengeIssuedAtSec: NOW + 301 }],
    ['challengeIssuedAt beyond now+custom skew', { challengeIssuedAtSec: NOW + 11, clockSkewSec: 10 }],
    ['replay null', { replay: null }],
    ['replay array', { replay: [] }],
    ['expectations pin: S3 address upper', { expectations: { address: ADDRESS.toUpperCase().replace('0X', '0x') } }],
    ['expectations pin: S3 address short', { expectations: { address: '0x1234' } }],
    ['expectations pin: S3 address not string', { expectations: { address: 5 } }],
    ['expectations pin: S3 unknown key', { expectations: { x: 1 } }],
    ['expectations not object', { expectations: 5 }],
    ['now frac', { nowSec: 1.5 }],
    ['maxAge 0', { maxAgeSec: 0 }],
    ['maxAge huge', { maxAgeSec: 31_622_401 }],
    ['skew neg', { clockSkewSec: -1 }],
    ['skew big', { clockSkewSec: 3601 }],
    ['replay missing', { replay: undefined }],
    ['replay bad policy', { replay: { policy: 'x' } }],
    ['replay extra key', { replay: { policy: 'reusable-evidence', store: {} } }],
    ['single-use no store', { replay: { policy: 'single-use' } }],
    ['single-use bad store', { replay: { policy: 'single-use', store: {} } }],
    ['single-use null store', { replay: { policy: 'single-use', store: null } }],
    ['no expectations', { expectations: undefined, __drop: 'expectations' }],
  ])('BAD_CONTEXT: %s', async (_n, over) => {
    let ctx: unknown;
    if (over === null) ctx = null;
    else {
      const c: Record<string, unknown> = { ...verifyCtx(), ...over };
      if ('__drop' in over) { delete c['__drop']; delete c['expectations']; }
      ctx = c;
    }
    const r = await verify(text, ctx as VerificationContext);
    expect(r.status).toBe('invalid');
    expect(r.reason).toBe('BAD_CONTEXT');
    expect(r.established).toEqual([]);
  });
  it('BAD_CONTEXT is returned before parsing, even for garbage text', async () => {
    const r = await verify('not json', verifyCtx({ nowSec: Number.NaN }));
    expect(r).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT', established: [] });
  });
  it('nowSec NaN never yields valid, for any text or replay policy', async () => {
    for (const t of [text, 'x', '']) {
      const r = await verify(t, verifyCtx({ nowSec: Number.NaN }, { policy: 'single-use', store: newStore() }));
      expect(r.status).not.toBe('valid');
      expect(r.established).toEqual([]);
    }
  });
  it('challengeIssuedAtSec equal to now + skew is accepted', async () => {
    const r = await verify(text, verifyCtx({ challengeIssuedAtSec: NOW + 300 }));
    expect(r.reason).not.toBe('BAD_CONTEXT');
    expect((await verify(text, verifyCtx({ challengeIssuedAtSec: NOW + 301 }))).reason).toBe('BAD_CONTEXT');
  });
  it('BAD_CONTEXT for unregistered statement has empty notEstablished', async () => {
    const r = await verify(text, verifyCtx({ statement: 'ghostpay.sd.invoice-fields' }));
    expect(r).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT', notEstablished: [] });
  });
  it('envelope statuses', async () => {
    expect(await verify(5, verifyCtx())).toMatchObject({ status: 'invalid', reason: 'MALFORMED', notEstablished: NE });
    expect(await verify('x'.repeat(70_000), verifyCtx())).toMatchObject({ reason: 'TOO_LARGE' });
    expect(await verify('x'.repeat(9000), verifyCtx())).toMatchObject({ reason: 'MALFORMED' });
    expect(await verify(text.replace('key-possession', 'unknown'), verifyCtx())).toMatchObject({ status: 'unsupported', reason: 'UNKNOWN_STATEMENT', notEstablished: [] });
    expect(await verify(text.replace('"version":1', '"version":2'), verifyCtx())).toMatchObject({ status: 'unsupported', reason: 'UNSUPPORTED_VERSION' });
    expect(await verify(text.replace('"method":"signature"', '"method":"other"'), verifyCtx())).toMatchObject({ status: 'unsupported', reason: 'METHOD_MISMATCH' });
    expect(await verify(text.replace('"schema":"ghostpay.sd.envelope/v1"', '"schema":"z"'), verifyCtx())).toMatchObject({ reason: 'ENVELOPE_SCHEMA' });
    const withExtra = JSON.parse(text) as { body: Record<string, unknown> };
    withExtra.body['x'] = 1;
    expect(await verify(canonicalize(withExtra), verifyCtx())).toMatchObject({ reason: 'BODY_SCHEMA' });
    expect(await verify(text.replace('"audience":"verifier.example"', '"audience":"verifier.example","__proto__":1'), verifyCtx())).toMatchObject({ status: 'invalid' });
  });
  it('tampering reasons via real module', async () => {
    const tamperedAddr = text.replace(ADDRESS, `0x${'33'.repeat(20)}`);
    expect(await verify(tamperedAddr, verifyCtx())).toMatchObject({ reason: 'SIGNATURE_INVALID' });
    expect(await verify(text, verifyCtx({ expectations: { address: `0x${'44'.repeat(20)}` } }))).toMatchObject({ reason: 'PIN_MISMATCH' });
    expect(await verify(text, verifyCtx({ expectations: { address: ADDRESS } }))).toMatchObject({ status: 'valid' });
    expect(await verify(text, verifyCtx({ challenge: `0x${'cd'.repeat(32)}` }))).toMatchObject({ reason: 'CHALLENGE_MISMATCH' });
  });
  it('throwing module -> BODY_SCHEMA; statement mismatch', async () => {
    const boom: StatementModule = { ...keyPossessionStatement, check: () => { throw new Error('x'); } };
    expect(await createVerifier([boom])(text, verifyCtx())).toMatchObject({ status: 'invalid', reason: 'BODY_SCHEMA' });
    // module id differs from ctx statement: register under key-possession but ctx asks stealth (unregistered) -> BAD_CONTEXT
    const fake = { ...keyPossessionStatement, id: 'ghostpay.sd.invoice-fields' } as unknown as StatementModule;
    const v2 = createVerifier([keyPossessionStatement, fake]);
    expect(await v2(text, verifyCtx({ statement: 'ghostpay.sd.invoice-fields' }))).toMatchObject({ status: 'invalid', reason: 'STATEMENT_MISMATCH' });
  });
});

describe('freshness boundaries', () => {
  const mk = (iat: number, exp: number): string => createKeyPossession(SECRET_BOX, context({ issuedAt: iat, expiresAt: exp }));
  const at = (t: string, over: Record<string, unknown>) => verify(t, verifyCtx(over));
  it('expiry: now == expiresAt is stale, now == expiresAt-1 valid', async () => {
    const t = mk(NOW - 100, NOW);
    expect(await at(t, {})).toMatchObject({ status: 'stale', reason: 'EXPIRED' });
    expect((await at(t, { nowSec: NOW - 1 })).status).toBe('valid');
  });
  it('max age boundary', async () => {
    const t = mk(NOW - 60, NOW + 1000);
    expect((await at(t, { maxAgeSec: 60 })).status).toBe('valid');
    expect(await at(t, { maxAgeSec: 59 })).toMatchObject({ status: 'stale', reason: 'TOO_OLD' });
  });
  it('future skew boundary', async () => {
    const t = mk(NOW + 300, NOW + 1000);
    expect((await at(t, {})).status).toBe('valid');
    const t2 = mk(NOW + 301, NOW + 1000);
    expect(await at(t2, {})).toMatchObject({ status: 'invalid', reason: 'FUTURE_ISSUED' });
    expect((await at(t2, { clockSkewSec: 301 })).status).toBe('valid');
    expect(await at(t, { clockSkewSec: 299 })).toMatchObject({ reason: 'FUTURE_ISSUED' });
    expect((await at(t, { clockSkewSec: 0, nowSec: NOW + 300 })).status).toBe('valid');
  });
  it('challenge freshness: now - challengeIssuedAt > maxAge is stale TOO_OLD even if issuedAt is recent', async () => {
    const t = mk(NOW - 1, NOW + 1000);
    expect((await at(t, { challengeIssuedAtSec: NOW - 3600, maxAgeSec: 3600 })).status).toBe('valid');
    expect(await at(t, { challengeIssuedAtSec: NOW - 3601, maxAgeSec: 3600 })).toMatchObject({ status: 'stale', reason: 'TOO_OLD' });
  });
  it('issuedAt before challenge issuance (beyond skew) is invalid ISSUED_BEFORE_CHALLENGE', async () => {
    const t = mk(NOW - 1000, NOW + 1000);
    expect((await at(t, { challengeIssuedAtSec: NOW - 700 })).status).toBe('valid'); // exactly skew
    expect(await at(t, { challengeIssuedAtSec: NOW - 699 })).toMatchObject({ status: 'invalid', reason: 'ISSUED_BEFORE_CHALLENGE' });
    expect((await at(t, { challengeIssuedAtSec: NOW - 699, clockSkewSec: 301 })).status).toBe('valid');
    // invalid beats stale: prover-chosen old issuedAt cannot launder a proof made before the challenge
    expect(await at(t, { challengeIssuedAtSec: NOW - 100, maxAgeSec: 3600 })).toMatchObject({ reason: 'ISSUED_BEFORE_CHALLENGE' });
  });
  it('context failure does not consume replay key', async () => {
    const store = newStore();
    const t = mk(NOW - 100, NOW);
    await at(t, { replay: { policy: 'single-use', store } });
    expect(store.size).toBe(0);
  });
});

describe('replay', () => {
  it('a short prover-chosen expiresAt does not free a single-use key while the challenge is still acceptable', async () => {
    let clock = NOW;
    const store = new MemoryReplayStore(() => clock);
    const replay = { policy: 'single-use', store };
    const first = createKeyPossession(SECRET_BOX, context({ issuedAt: NOW - 10, expiresAt: NOW + 1 }));
    expect((await verify(first, verifyCtx({ replay }))).status).toBe('valid');
    // After the first proof expires, a second proof for the same challenge and audience must still be refused.
    const second = createKeyPossession(SECRET_BOX, context({ issuedAt: NOW - 10, expiresAt: NOW + 3600 }));
    clock = NOW + 2;
    expect(await verify(second, verifyCtx({ replay, nowSec: NOW + 2 }))).toMatchObject({ status: 'invalid', reason: 'REPLAYED' });
    // Last second the verifier still accepts the challenge (challengeIssuedAtSec NOW-60, maxAgeSec 3600).
    clock = NOW + 3540;
    expect(await verify(second, verifyCtx({ replay, nowSec: NOW + 3540 }))).toMatchObject({ status: 'invalid', reason: 'REPLAYED' });
    // Once the challenge window is closed the proof is stale before the replay store is consulted.
    expect(await verify(second, verifyCtx({ replay, nowSec: NOW + 3541 }))).toMatchObject({ status: 'stale', reason: 'TOO_OLD' });
  });
  it('retention depends only on the challenge window, never on the prover-chosen expiresAt', async () => {
    const seen: Array<[string, number]> = [];
    const recorder: ReplayStore = {
      consume: (key, until) => {
        seen.push([key, until]);
        return Promise.resolve('consumed');
      },
    };
    const replay = { policy: 'single-use', store: recorder };
    // challengeIssuedAtSec NOW-60 + maxAgeSec 3600 + custom skew 120 + 1
    const expected = NOW - 60 + 3600 + 120 + 1;
    for (const expiresAt of [NOW + 1, NOW + 3600, NOW + 300 * 86_400]) {
      const proof = createKeyPossession(SECRET_BOX, context({ issuedAt: NOW - 10, expiresAt }));
      expect((await verify(proof, verifyCtx({ replay, clockSkewSec: 120 }))).status).toBe('valid');
    }
    expect(seen.map(([, until]) => until)).toEqual([expected, expected, expected]);
    expect(new Set(seen.map(([key]) => key)).size).toBe(1);
  });
  it('a replay store clock ahead of nowSec fails closed instead of accepting a second proof', async () => {
    let clock = NOW;
    const store = new MemoryReplayStore(() => clock);
    const replay = { policy: 'single-use', store };
    const first = createKeyPossession(SECRET_BOX, context({ issuedAt: NOW - 10, expiresAt: NOW + 1 }));
    expect((await verify(first, verifyCtx({ replay, clockSkewSec: 0 }))).status).toBe('valid');
    const second = createKeyPossession(SECRET_BOX, context({ issuedAt: NOW - 10, expiresAt: NOW + 3600 }));
    // Last accepted second for the challenge; the store clock has already passed the retention bound.
    clock = NOW + 3541;
    expect(await verify(second, verifyCtx({ replay, clockSkewSec: 0, nowSec: NOW + 3540 }))).toMatchObject({
      status: 'indeterminate',
      reason: 'REPLAY_STORE_UNAVAILABLE',
      established: [],
    });
  });
  it('concurrent verifies: exactly one valid', async () => {
    const store = newStore();
    const ctx = verifyCtx({ replay: { policy: 'single-use', store } });
    const rs = await Promise.all([verify(text, ctx), verify(text, ctx)]);
    expect(rs.filter((r) => r.status === 'valid')).toHaveLength(1);
    expect(rs.filter((r) => r.reason === 'REPLAYED' && r.status === 'invalid')).toHaveLength(1);
    expect((await verify(text, ctx)).reason).toBe('REPLAYED');
  });
  it('reusable-evidence accepts repeats', async () => {
    expect((await verify(text, verifyCtx())).status).toBe('valid');
    expect((await verify(text, verifyCtx())).status).toBe('valid');
  });
  it('store unavailable / throwing / garbage -> indeterminate', async () => {
    const full = new MemoryReplayStore(() => NOW, 1);
    await full.consume(`0x${'01'.repeat(32)}`, NOW + 1000);
    expect(await verify(text, verifyCtx({ replay: { policy: 'single-use', store: full } }))).toMatchObject({ status: 'indeterminate', reason: 'REPLAY_STORE_UNAVAILABLE', established: [] });
    const thrower: ReplayStore = { consume: () => Promise.reject(new Error('down')) };
    expect(await verify(text, verifyCtx({ replay: { policy: 'single-use', store: thrower } }))).toMatchObject({ status: 'indeterminate', reason: 'REPLAY_STORE_UNAVAILABLE' });
    const sync: ReplayStore = { consume: () => { throw new Error('x'); } };
    expect(await verify(text, verifyCtx({ replay: { policy: 'single-use', store: sync } }))).toMatchObject({ reason: 'REPLAY_STORE_UNAVAILABLE' });
    const garbage = { consume: () => Promise.resolve('maybe') } as unknown as ReplayStore;
    expect(await verify(text, verifyCtx({ replay: { policy: 'single-use', store: garbage } }))).toMatchObject({ reason: 'REPLAY_STORE_UNAVAILABLE' });
  });
  it('replay is consumed last: evidence failure leaves key unconsumed', async () => {
    const store = newStore();
    const fake = fakeModule({ evidence: () => Promise.reject(new Error('rpc')) });
    const v = createVerifier([fake]);
    expect(await v(text, verifyCtx({ replay: { policy: 'single-use', store } }))).toMatchObject({ reason: 'EVIDENCE_UNAVAILABLE' });
    expect(store.size).toBe(0);
  });
});

function fakeModule(extra: Partial<Extract<StatementCheck, { ok: true }>>): StatementModule {
  return {
    ...keyPossessionStatement,
    check: (b, e) => {
      const r = keyPossessionStatement.check(b, e as KeyPossessionExpectations);
      return r.ok ? { ...r, ...extra } : r;
    },
  };
}

describe('evidence and notAfter (fake module)', () => {
  const run = (extra: Partial<Extract<StatementCheck, { ok: true }>>, over: Record<string, unknown> = {}) =>
    createVerifier([fakeModule(extra)])(text, verifyCtx(over));
  it('evidence ok merges claims without duplicates', async () => {
    const r = await run({ evidence: () => Promise.resolve<EvidenceOutcome>({ ok: true, established: ['announcement-on-chain-final', 'audience-challenge-binding'] }) });
    expect(r.status).toBe('valid');
    expect(r.established).toEqual(['key-possession-at-issuance', 'audience-challenge-binding', 'announcement-on-chain-final']);
  });
  it('evidence outcome failures pass through', async () => {
    expect(await run({ evidence: () => Promise.resolve({ ok: false, status: 'invalid', reason: 'EVIDENCE_MISMATCH' }) })).toMatchObject({ status: 'invalid', reason: 'EVIDENCE_MISMATCH', established: [] });
    expect(await run({ evidence: () => Promise.resolve({ ok: false, status: 'indeterminate', reason: 'EVIDENCE_NOT_FINAL' }) })).toMatchObject({ status: 'indeterminate', reason: 'EVIDENCE_NOT_FINAL' });
  });
  it('evidence throw (sync and async) -> indeterminate', async () => {
    expect(await run({ evidence: () => { throw new Error('x'); } })).toMatchObject({ status: 'indeterminate', reason: 'EVIDENCE_UNAVAILABLE' });
    expect(await run({ evidence: () => Promise.reject(new Error('x')) })).toMatchObject({ status: 'indeterminate', reason: 'EVIDENCE_UNAVAILABLE' });
  });
  it('evidence timeout aborts the signal', async () => {
    let aborted = false;
    const r = await run({
      evidenceTimeoutMs: 20,
      evidence: (signal) => new Promise(() => { signal.addEventListener('abort', () => { aborted = true; }); }),
    });
    expect(r).toMatchObject({ status: 'indeterminate', reason: 'EVIDENCE_UNAVAILABLE' });
    expect(aborted).toBe(true);
  });
  it('evidence abort rejection -> indeterminate; fast evidence beats timeout', async () => {
    const r = await run({
      evidenceTimeoutMs: 20,
      evidence: (signal) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))),
    });
    expect(r.reason).toBe('EVIDENCE_UNAVAILABLE');
    const ok = await run({ evidenceTimeoutMs: 1000, evidence: () => Promise.resolve({ ok: true, established: [] }) });
    expect(ok.status).toBe('valid');
  });
  it('notAfterSec boundary', async () => {
    expect(await run({ notAfterSec: NOW })).toMatchObject({ status: 'stale', reason: 'ATTESTATION_EXPIRED' });
    expect((await run({ notAfterSec: NOW + 1 })).status).toBe('valid');
  });
  it('evidence runs only after context checks', async () => {
    let called = false;
    const r = await run({ evidence: () => { called = true; return Promise.resolve({ ok: true, established: [] }); } }, { audience: 'nope' });
    expect(r.reason).toBe('AUDIENCE_MISMATCH');
    expect(called).toBe(false);
  });
});

describe('notEstablished merge (F1)', () => {
  const run = (extra: Partial<Extract<StatementCheck, { ok: true }>>) =>
    createVerifier([fakeModule(extra)])(text, verifyCtx());
  it('module list first, then check extras, then evidence extras; deduped in stable order', async () => {
    const r = await run({
      notEstablished: ['meta-address-genuine', 'balance', 'meta-address-genuine'],
      evidence: () =>
        Promise.resolve<EvidenceOutcome>({ ok: true, established: [], notEstablished: ['balance', 'announcement-authenticity'] }),
    });
    expect(r.status).toBe('valid');
    expect(r.notEstablished).toEqual([...NE, 'meta-address-genuine', 'announcement-authenticity']);
  });
  it('failures carry only the static module list', async () => {
    const r = await createVerifier([fakeModule({ notEstablished: ['meta-address-genuine'], notAfterSec: NOW })])(text, verifyCtx());
    expect(r.status).toBe('stale');
    expect(r.notEstablished).toEqual(NE);
  });
});

describe('malleability and corruption', () => {
  it('high-s twin and v flips never verify', async () => {
    const env = JSON.parse(text) as { body: { signature: string } };
    const sig = hexToBytes(env.body.signature.slice(2));
    const twin = sig.slice();
    twin.set(numberToBytesBE(CURVE_ORDER - bytesToNumberBE(sig.subarray(32, 64)), 32), 32);
    twin[64] = sig[64] === 27 ? 28 : 27;
    for (const s of [twin, Object.assign(sig.slice(), { 64: sig[64]! - 27 })]) {
      env.body.signature = toHex(s);
      expect((await verify(JSON.stringify(env), verifyCtx())).status).toBe('invalid');
    }
    expect(secp256k1.utils.isValidSecretKey(SECRET)).toBe(true);
  });
  it('single-character corruption never yields valid (property)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.nat({ max: text.length - 1 }), fc.integer({ min: 1, max: 0x7e }), async (i, c) => {
        const ch = String.fromCharCode(c);
        if (ch === text[i]) return;
        const t = text.slice(0, i) + ch + text.slice(i + 1);
        const r = await verify(t, verifyCtx());
        expect(r.status).not.toBe('valid');
        expect(r.established).toEqual([]);
      }),
      { numRuns: 400, seed: 12345 },
    );
  });
  it('single-bit corruption of the signature bytes never valid', async () => {
    const env = JSON.parse(text) as { body: { signature: string } };
    const sig = hexToBytes(env.body.signature.slice(2));
    await fc.assert(
      fc.asyncProperty(fc.nat({ max: 64 }), fc.nat({ max: 7 }), async (i, bit) => {
        const t = sig.slice();
        t[i] = (t[i] as number) ^ (1 << bit);
        env.body.signature = toHex(t);
        expect((await verify(JSON.stringify(env), verifyCtx())).status).not.toBe('valid');
      }),
      { numRuns: 200, seed: 7 },
    );
  });
  it('audience constant sanity', () => {
    expect(AUDIENCE).toBe('verifier.example');
    expect(CHALLENGE).toHaveLength(66);
  });
});

describe('R1 context snapshot (TOCTOU / hostile getters)', () => {
  const never = (): never => {
    throw new Error('should not be reached');
  };
  it('getter returning NaN after first read cannot yield valid', async () => {
    let reads = 0;
    const ctx = verifyCtx();
    Object.defineProperty(ctx, 'nowSec', { enumerable: true, get: () => (reads++ === 0 ? NOW : Number.NaN) });
    const r = await verify(text, ctx);
    expect(reads).toBe(1);
    expect(r.status).toBe('valid');
    expect(r.disclosed).toBeDefined();
  });
  it('audience getter changing after first read is ignored', async () => {
    let reads = 0;
    const ctx = verifyCtx();
    Object.defineProperty(ctx, 'audience', { enumerable: true, get: () => (reads++ === 0 ? AUDIENCE : 'other') });
    const r = await verify(text, ctx);
    expect(reads).toBe(1);
    expect(r.status).toBe('valid');
  });
  it('expectations mutated after validation are not seen', async () => {
    const exp = { address: ADDRESS };
    let reads = 0;
    const ctx = verifyCtx();
    Object.defineProperty(ctx, 'expectations', {
      enumerable: true,
      get: () => (reads++ === 0 ? exp : { address: `0x${'11'.repeat(20)}` }),
    });
    expect((await verify(text, ctx)).status).toBe('valid');
  });
  it('Proxy throwing in getPrototypeOf -> invalid BAD_CONTEXT, never rejects', async () => {
    const p = new Proxy({}, { getPrototypeOf: never });
    expect(await verify(text, p as unknown as VerificationContext)).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT' });
    const inner = new Proxy({}, { getPrototypeOf: never });
    expect(await verify(text, verifyCtx({ expectations: inner }))).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT' });
    const replay = new Proxy({ policy: 'reusable-evidence' }, { ownKeys: never });
    expect(await verify(text, verifyCtx({ replay }))).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT' });
  });
  it('throwing getters -> invalid BAD_CONTEXT', async () => {
    const ctx = verifyCtx();
    Object.defineProperty(ctx, 'challenge', { enumerable: true, get: never });
    expect(await verify(text, ctx)).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT' });
    const ctx2 = verifyCtx();
    Object.defineProperty(ctx2, 'statement', { enumerable: true, get: never });
    expect(await verify(text, ctx2)).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT' });
  });
  it('store.consume is captured once', async () => {
    const store = newStore();
    let reads = 0;
    const real = store.consume.bind(store);
    const wrapper = {} as ReplayStore;
    Object.defineProperty(wrapper, 'consume', { get: () => (reads++ === 0 ? real : never) });
    const r = await verify(text, verifyCtx({ replay: { policy: 'single-use', store: wrapper } }));
    expect(r.status).toBe('valid');
    expect(reads).toBe(1);
  });
});

describe('R5/R8 replay hardening', () => {
  it('ms clock: second presentation is not valid', async () => {
    const store = new MemoryReplayStore(() => NOW * 1000);
    const ctx = verifyCtx({ replay: { policy: 'single-use', store } });
    const a = await verify(text, ctx);
    const b = await verify(text, ctx);
    expect(a.status).toBe('indeterminate');
    expect(b).toMatchObject({ status: 'indeterminate', reason: 'REPLAY_STORE_UNAVAILABLE' });
  });
  it('never-resolving store times out -> indeterminate; timer cleared', async () => {
    const hang: ReplayStore = { consume: () => new Promise(() => undefined) };
    const t0 = Date.now();
    const r = await verify(text, verifyCtx({ replayTimeoutMs: 20, replay: { policy: 'single-use', store: hang } }));
    expect(r).toMatchObject({ status: 'indeterminate', reason: 'REPLAY_STORE_UNAVAILABLE', established: [] });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  it('default replay timeout is 5 s (fake timers)', async () => {
    vi.useFakeTimers();
    try {
      const hang: ReplayStore = { consume: () => new Promise(() => undefined) };
      const p = verify(text, verifyCtx({ replay: { policy: 'single-use', store: hang } }));
      await vi.advanceTimersByTimeAsync(4999);
      let done = false;
      void p.then(() => (done = true));
      await vi.advanceTimersByTimeAsync(0);
      expect(done).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(await p).toMatchObject({ status: 'indeterminate', reason: 'REPLAY_STORE_UNAVAILABLE' });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([0, -1, 1.5, 60_001, Number.NaN, '5', null])('replayTimeoutMs %s -> BAD_CONTEXT', async (v) => {
    expect(await verify(text, verifyCtx({ replayTimeoutMs: v }))).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT' });
  });
  it('replayTimeoutMs 1 and 60000 accepted', async () => {
    expect((await verify(text, verifyCtx({ replayTimeoutMs: 1 }))).status).toBe('valid');
    expect((await verify(text, verifyCtx({ replayTimeoutMs: 60_000 }))).status).toBe('valid');
  });
});

describe('R3 attestation not yet valid', () => {
  it('notBeforeSec in the future beyond skew -> invalid ATTESTATION_NOT_YET_VALID', async () => {
    const run = (nb: number) => createVerifier([fakeModule({ notBeforeSec: nb })])(text, verifyCtx());
    expect(await run(NOW + 301)).toMatchObject({ status: 'invalid', reason: 'ATTESTATION_NOT_YET_VALID' });
    expect((await run(NOW + 300)).status).toBe('valid');
  });
});
