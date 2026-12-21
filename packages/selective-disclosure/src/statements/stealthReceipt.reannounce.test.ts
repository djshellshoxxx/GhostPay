import { describe, expect, it } from 'vitest';
import type { EvidenceOutcome } from '../types.js';
import { fakePort, foundEvidence, makeStealthFixture, EMITTER, bodyOf, AUDIENCE, CHALLENGE } from '../testutil/stealth.testutil.js';
import type {
  AnnouncementCount,
  AnnouncementCountQuery,
  AnnouncementEvidencePort,
  AnnouncementLookup,
} from '../types.js';
import { MemoryReplayStore } from '../replay.js';
import { createVerifier } from '../verify.js';
import { stealthReceiptStatement as stmt } from './stealthReceipt.js';

const f = makeStealthFixture();
const OTHER = '0x3333333333333333333333333333333333333333';

type CountResult = AnnouncementCount | ((q: AnnouncementCountQuery, s: AbortSignal) => unknown);
interface CountingPort extends AnnouncementEvidencePort {
  readonly countCalls: { query: AnnouncementCountQuery; signal: AbortSignal }[];
}
const portWith = (count: CountResult | undefined, lookup = foundEvidence(f)): CountingPort => {
  const base = fakePort(lookup);
  const countCalls: CountingPort['countCalls'] = [];
  const port: CountingPort = {
    countCalls,
    lookup: base.lookup.bind(base),
    ...(count === undefined
      ? {}
      : {
          countAnnouncements(query: AnnouncementCountQuery, signal: AbortSignal) {
            countCalls.push({ query, signal });
            return Promise.resolve(typeof count === 'function' ? count(query, signal) : count) as Promise<AnnouncementCount>;
          },
        }),
  };
  return port;
};
const evidenceOf = async (port: AnnouncementEvidencePort, approved = [EMITTER]): Promise<EvidenceOutcome> => {
  const r = stmt.check(bodyOf(f), { chainId: f.chainId, evidence: { mode: 'required', port, approvedAnnouncers: approved } });
  if (!r.ok || r.evidence === undefined) throw new Error('no evidence closure');
  return r.evidence(new AbortController().signal);
};
const counted = (count: number, complete = true): AnnouncementCount => ({ kind: 'counted', count, complete });
const UNAVAILABLE = { ok: false, status: 'indeterminate', reason: 'EVIDENCE_UNAVAILABLE' };

describe('S1 re-announcement check (R1-09)', () => {
  it('exactly one complete announcement for the address establishes announcement-unique-for-address', async () => {
    const port = portWith(counted(1));
    expect(await evidenceOf(port)).toEqual({
      ok: true,
      established: ['announcement-on-chain-final', 'announcement-unique-for-address'],
    });
    expect(port.countCalls[0]?.query).toEqual({ chainId: f.chainId, stealthAddress: f.stealthAddress, emitters: [EMITTER] });
  });

  it('passes every approved emitter, so a re-announcement from any approved emitter is counted', async () => {
    const port = portWith(counted(1));
    await evidenceOf(port, [EMITTER, OTHER]);
    expect(port.countCalls[0]?.query.emitters).toEqual([EMITTER, OTHER]);
  });

  it('more than one announcement is invalid EVIDENCE_REANNOUNCED, even when the port says the list is incomplete', async () => {
    expect(await evidenceOf(portWith(counted(2)))).toEqual({ ok: false, status: 'invalid', reason: 'EVIDENCE_REANNOUNCED' });
    expect(await evidenceOf(portWith(counted(2, false)))).toEqual({ ok: false, status: 'invalid', reason: 'EVIDENCE_REANNOUNCED' });
    expect(await evidenceOf(portWith(counted(10_000)))).toEqual({ ok: false, status: 'invalid', reason: 'EVIDENCE_REANNOUNCED' });
  });

  it('an incomplete single-hit count, a zero count and an unavailable answer are indeterminate (uniqueness is unproven)', async () => {
    expect(await evidenceOf(portWith(counted(1, false)))).toEqual(UNAVAILABLE);
    expect(await evidenceOf(portWith(counted(0)))).toEqual(UNAVAILABLE); // contradicts the announcement just found
    expect(await evidenceOf(portWith({ kind: 'unavailable' }))).toEqual(UNAVAILABLE);
  });

  it('a throwing, rejecting or malformed counter is indeterminate, never a pass', async () => {
    const bad: unknown[] = [
      () => {
        throw new Error('rpc');
      },
      () => Promise.reject(new Error('rpc')),
      undefined,
      null,
      'counted',
      {},
      { kind: 'counted' },
      { kind: 'counted', count: 1 },
      { kind: 'counted', count: '1', complete: true },
      { kind: 'counted', count: 1.5, complete: true },
      { kind: 'counted', count: -1, complete: true },
      { kind: 'counted', count: Number.NaN, complete: true },
      { kind: 'counted', count: 2 ** 53, complete: true },
      { kind: 'counted', count: 1, complete: 'yes' },
      { kind: 'counted', count: 1, complete: true, extra: 1 },
      { kind: 'other', count: 1, complete: true },
      { kind: 'unavailable', count: 1 },
    ];
    for (const result of bad) {
      expect(await evidenceOf(portWith(typeof result === 'function' ? (result as CountResult) : () => result))).toEqual(UNAVAILABLE);
    }
  });

  it('is asked only after the announcement itself passed (not found, unapproved, mismatch, not final skip it)', async () => {
    const cases: [ReturnType<typeof foundEvidence> | { kind: 'not-found' }, string][] = [
      [{ kind: 'not-found' }, 'EVIDENCE_NOT_FOUND'],
      [foundEvidence(f, { emitter: OTHER }), 'EVIDENCE_UNAPPROVED_EMITTER'],
      [foundEvidence(f, { schemeId: 2 }), 'EVIDENCE_MISMATCH'],
      [foundEvidence(f, { final: false }), 'EVIDENCE_NOT_FINAL'],
    ];
    for (const [lookup, reason] of cases) {
      const port = portWith(counted(1), lookup);
      expect(await evidenceOf(port)).toMatchObject({ ok: false, reason });
      expect(port.countCalls).toHaveLength(0);
    }
  });

  it('a port without the counter behaves exactly as before: no new claim', async () => {
    expect(await evidenceOf(portWith(undefined))).toEqual({ ok: true, established: ['announcement-on-chain-final'] });
  });

  it('a non-function counter is a malformed expectation (BAD_CONTEXT), like a non-function lookup', () => {
    const base = fakePort(foundEvidence(f));
    const port = {
      lookup: (q: AnnouncementLookup, s: AbortSignal) => base.lookup(q, s),
      countAnnouncements: 'yes',
    } as unknown as AnnouncementEvidencePort;
    const r = stmt.check(bodyOf(f), { chainId: f.chainId, evidence: { mode: 'required', port, approvedAnnouncers: [EMITTER] } });
    expect(r).toMatchObject({ ok: false, reason: 'BAD_CONTEXT' });
  });

  it('a counter that never settles is cut off by the abort signal (verifier timeout path)', async () => {
    const port = portWith((_q, signal) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')))));
    const r = stmt.check(bodyOf(f), { chainId: f.chainId, evidence: { mode: 'required', port, approvedAnnouncers: [EMITTER], timeoutMs: 20 } });
    if (!r.ok || r.evidence === undefined) throw new Error('no evidence closure');
    const ac = new AbortController();
    const pending = r.evidence(ac.signal);
    setTimeout(() => ac.abort(), 5);
    expect(await pending).toEqual(UNAVAILABLE);
  });
});

describe('createVerifier port snapshot for R1-09 countAnnouncements', () => {
  const verify = createVerifier([stmt]);
  const verifyWith = (port: AnnouncementEvidencePort) =>
    verify(f.envelope, {
      statement: stmt.id,
      audience: AUDIENCE,
      challenge: CHALLENGE,
      nowSec: f.context.issuedAt + 60,
      challengeIssuedAtSec: f.context.issuedAt - 1,
      maxAgeSec: 600,
      replay: { policy: 'reusable-evidence' },
      expectations: {
        chainId: f.chainId,
        evidence: { mode: 'required', port, approvedAnnouncers: [EMITTER] },
      },
    });

  it('rejects re-announced proofs through createVerifier (count > 1 -> EVIDENCE_REANNOUNCED)', async () => {
    const res = await verifyWith(portWith(counted(2)));
    expect(res).toMatchObject({ status: 'invalid', reason: 'EVIDENCE_REANNOUNCED', established: [] });
    expect(res.disclosed).toBeUndefined();
  });

  it('fails closed on incomplete count through createVerifier (count === 1, complete: false)', async () => {
    const res = await verifyWith(portWith(counted(1, false)));
    expect(res).toMatchObject({ status: 'indeterminate', reason: 'EVIDENCE_UNAVAILABLE', established: [] });
    expect(res.disclosed).toBeUndefined();
  });

  it('establishes announcement-unique-for-address through createVerifier when count === 1 and complete', async () => {
    const res = await verifyWith(portWith(counted(1, true)));
    expect(res).toMatchObject({ status: 'valid' });
    expect(res.established).toEqual([
      'stealth-key-control-at-issuance',
      'audience-challenge-binding',
      'announcement-on-chain-final',
      'announcement-unique-for-address',
    ]);
    expect(res.notEstablished).toContain('announcement-authenticity');
    expect(res.disclosed).toBeDefined();
  });

  it('allows omitted and explicit undefined countAnnouncements without claiming uniqueness', async () => {
    const omitted = await verifyWith(portWith(undefined));
    expect(omitted).toMatchObject({ status: 'valid' });
    expect(omitted.established).toEqual([
      'stealth-key-control-at-issuance',
      'audience-challenge-binding',
      'announcement-on-chain-final',
    ]);

    const base = portWith(counted(1));
    const explicitUndefined = await verifyWith({
      lookup: (q: AnnouncementLookup, s: AbortSignal) => base.lookup(q, s),
      countAnnouncements: undefined,
    } as unknown as AnnouncementEvidencePort);
    expect(explicitUndefined).toMatchObject({ status: 'valid' });
    expect(explicitUndefined.established).not.toContain('announcement-unique-for-address');
  });

  it('rejects non-function, null, and throwing-getter countAnnouncements with BAD_CONTEXT', async () => {
    const base = portWith(counted(1));
    const lookup: AnnouncementEvidencePort['lookup'] = (q, s) => base.lookup(q, s);
    const nonFn = { lookup, countAnnouncements: 'not-a-function' } as unknown as AnnouncementEvidencePort;
    expect(await verifyWith(nonFn)).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT', established: [] });

    const nullCounter = { lookup, countAnnouncements: null } as unknown as AnnouncementEvidencePort;
    expect(await verifyWith(nullCounter)).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT', established: [] });

    const throwingPort = {
      lookup,
      get countAnnouncements() {
        throw new Error('getter failed');
      },
    } as unknown as AnnouncementEvidencePort;
    expect(await verifyWith(throwingPort)).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT', established: [] });
  });

  it('snapshots countAnnouncements once against mid-lookup mutation and preserves port this receiver (plain and class instance)', async () => {
    const base = fakePort(foundEvidence(f));
    let getterReads = 0;
    let seenSameReceiver = false;
    let seenTag: unknown;
    const tag = 'port-receiver-ok';
    const portObj: {
      tag: string;
      lookup: AnnouncementEvidencePort['lookup'];
      countAnnouncements?: AnnouncementEvidencePort['countAnnouncements'];
    } = {
      tag,
      lookup(q, s) {
        // Replace countAnnouncements on the caller port object during lookup: frozen snapshot must ignore it.
        portObj.countAnnouncements = () => Promise.resolve(counted(1));
        return base.lookup(q, s);
      },
    };
    const countMethod = function (this: { tag: string }): Promise<AnnouncementCount> {
      seenSameReceiver = this === portObj;
      seenTag = this.tag;
      return Promise.resolve(counted(2));
    };
    let currentCounter: AnnouncementEvidencePort['countAnnouncements'] = countMethod;
    Object.defineProperty(portObj, 'countAnnouncements', {
      enumerable: true,
      configurable: true,
      get() {
        getterReads += 1;
        return getterReads === 1 ? currentCounter : () => Promise.resolve(counted(1));
      },
      set(next: AnnouncementEvidencePort['countAnnouncements']) {
        currentCounter = next;
      },
    });
    const res = await verifyWith(portObj as AnnouncementEvidencePort);
    expect(getterReads).toBe(1);
    expect(seenSameReceiver).toBe(true);
    expect(seenTag).toBe(tag);
    expect(res).toMatchObject({ status: 'invalid', reason: 'EVIDENCE_REANNOUNCED', established: [] });

    class ClassPort implements AnnouncementEvidencePort {
      private readonly label = 'class-port';
      public seenLabel: string | undefined;
      public lookup(q: AnnouncementLookup, s: AbortSignal) {
        return base.lookup(q, s);
      }
      public countAnnouncements(): Promise<AnnouncementCount> {
        this.seenLabel = this.label;
        return Promise.resolve(counted(1, true));
      }
    }
    const clsPort = new ClassPort();
    const clsRes = await verifyWith(clsPort);
    expect(clsPort.seenLabel).toBe('class-port');
    expect(clsRes).toMatchObject({ status: 'valid' });
    expect(clsRes.established).toContain('announcement-unique-for-address');
  });

  it('does not consume single-use replay key when countAnnouncements causes EVIDENCE_REANNOUNCED or EVIDENCE_UNAVAILABLE', async () => {
    const store = new MemoryReplayStore(() => f.context.issuedAt + 60);
    const verifySingleUse = (port: AnnouncementEvidencePort) =>
      verify(f.envelope, {
        statement: stmt.id,
        audience: AUDIENCE,
        challenge: CHALLENGE,
        nowSec: f.context.issuedAt + 60,
        challengeIssuedAtSec: f.context.issuedAt - 1,
        maxAgeSec: 600,
        replay: { policy: 'single-use', store },
        expectations: {
          chainId: f.chainId,
          evidence: { mode: 'required', port, approvedAnnouncers: [EMITTER] },
        },
      });

    expect(await verifySingleUse(portWith(counted(2)))).toMatchObject({ status: 'invalid', reason: 'EVIDENCE_REANNOUNCED' });
    expect(store.size).toBe(0);
    expect(await verifySingleUse(portWith(() => Promise.reject(new Error('rpc down'))))).toMatchObject({
      status: 'indeterminate',
      reason: 'EVIDENCE_UNAVAILABLE',
    });
    expect(store.size).toBe(0);
    expect(await verifySingleUse(portWith(counted(1, true)))).toMatchObject({ status: 'valid' });
    expect(store.size).toBe(1);
  });
});
