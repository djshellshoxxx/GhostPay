import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { hexToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { CURVE_ORDER, toHex } from './encoding.js';
import { MemoryReplayStore } from './replay.js';
import { createVerifier } from './verify.js';
import { createKeyPossession, keyPossessionStatement } from './statements/keyPossession.js';
import type { EvidenceOutcome, KeyPossessionExpectations, ReplayStore, StatementCheck, StatementModule, VerificationContext } from './types.js';
import { ADDRESS, AUDIENCE, CHALLENGE, NOW, SECRET, context, newStore, verifyCtx } from './testutil/fixtures.testutil.js';

const verify = createVerifier([keyPossessionStatement]);
const text = createKeyPossession(SECRET, context());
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
  it('BAD_CONTEXT for unregistered statement has empty notEstablished', async () => {
    const r = await verify(text, verifyCtx({ statement: 'ghostpay.sd.invoice-fields' }));
    expect(r).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT', notEstablished: [] });
  });
  it('envelope statuses', async () => {
    expect(await verify(5, verifyCtx())).toMatchObject({ status: 'invalid', reason: 'MALFORMED', notEstablished: NE });
    expect(await verify('x'.repeat(70_000), verifyCtx())).toMatchObject({ reason: 'TOO_LARGE' });
    expect(await verify('x'.repeat(9000), verifyCtx())).toMatchObject({ reason: 'MALFORMED' });
    const pad = text.replace('"body"', '"body"');
    expect(await verify(pad.replace('key-possession', 'unknown'), verifyCtx())).toMatchObject({ status: 'unsupported', reason: 'UNKNOWN_STATEMENT', notEstablished: [] });
    expect(await verify(text.replace('"version":1', '"version":2'), verifyCtx())).toMatchObject({ status: 'unsupported', reason: 'UNSUPPORTED_VERSION' });
    expect(await verify(text.replace('"method":"signature"', '"method":"other"'), verifyCtx())).toMatchObject({ status: 'unsupported', reason: 'METHOD_MISMATCH' });
    expect(await verify(text.replace('"schema":"ghostpay.sd.envelope/v1"', '"schema":"z"'), verifyCtx())).toMatchObject({ reason: 'ENVELOPE_SCHEMA' });
    expect(await verify(text.replace('"body":{', '"body":{"x":1,'), verifyCtx())).toMatchObject({ reason: 'BODY_SCHEMA' });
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
  const mk = (iat: number, exp: number): string => createKeyPossession(SECRET, context({ issuedAt: iat, expiresAt: exp }));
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
  it('context failure does not consume replay key', async () => {
    const store = newStore();
    const t = mk(NOW - 100, NOW);
    await at(t, { replay: { policy: 'single-use', store } });
    expect(store.size).toBe(0);
  });
});

describe('replay', () => {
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
