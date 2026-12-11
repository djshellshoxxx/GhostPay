import { describe, expect, it } from 'vitest';
import type { EvidenceOutcome } from '../types.js';
import { fakePort, foundEvidence, makeStealthFixture, EMITTER, bodyOf } from '../testutil/stealth.testutil.js';
import type {
  AnnouncementCount,
  AnnouncementCountQuery,
  AnnouncementEvidencePort,
  AnnouncementLookup,
} from '../types.js';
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
