import { ALLOWED_CHAIN_IDS, D1, D2, S1, type PoolNote } from '@ghostpay/external-pools';
import { keccak256, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { PrivacyPoolsAdapter, decodeNoteData } from './adapter.js';
import { RelayFeeAboveCapError, RelayOutcomeUnknownError } from './errors.js';
import { ENTRYPOINT, ENTRYPOINT_IMPL, IMPL_CODE, POOL } from './fakes.testutil.js';
import { DIGESTS, manifestFor, rig, type Rig } from './harness.testutil.js';

const code = async (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'none', (e: unknown) => (e as { code?: string }).code ?? 'other');
const HASH: Hex = `0x${'ab'.repeat(32)}`;
const without = <T>(o: Readonly<Record<string, T>>, key: string): Record<string, T> => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));

async function quoted(r: Rig): Promise<{ note: PoolNote; q: Awaited<ReturnType<Rig['adapter']['quoteExit']>> }> {
  const note = await r.enter();
  return { note, q: await r.adapter.quoteExit(note, { destination: D1 }) };
}
const posted = (r: Rig): string[] => r.calls.filter((c) => c.method === 'POST').map((c) => new URL(c.url).pathname);

describe('a note leaves `confirmed` only on chain evidence (D8)', () => {
  it('reports exiting, not exited, when the relayer claims success but the nullifier is unspent', async () => {
    const r = rig({ relayer: { badRequestResult: { success: true, txHash: HASH } } });
    const { note, q } = await quoted(r);
    const res = await r.adapter.executeExit(note, q, r.transport);
    expect(res).toMatchObject({ newState: 'exiting', txHash: HASH });
    expect(await r.adapter.noteEvidence(note)).toEqual({ spent: false, inStateTree: true });
  });

  it('reports exited once the nullifier is spent, and noteEvidence says the same', async () => {
    const r = rig();
    const { note, q } = await quoted(r);
    expect((await r.adapter.executeExit(note, q, r.transport)).newState).toBe('exited');
    expect(await r.adapter.noteEvidence(note)).toMatchObject({ spent: true });
  });

  it('never throws after the relay was accepted: an unreadable nullifier check is just `exiting`', async () => {
    const r = rig();
    const { note, q } = await quoted(r);
    const env = r.env;
    const submit = env.relayerSubmit.bind(env);
    env.relayerSubmit = (body) => {
      const h = submit(body);
      env.spent = new Proxy(env.spent, { get: () => { throw new Error('rpc down'); } });
      return h;
    };
    expect((await r.adapter.executeExit(note, q, r.transport)).newState).toBe('exiting');
  });

  it('a lost connection after sending is an unknown outcome and is sent exactly once', async () => {
    const r = rig();
    const { note, q } = await quoted(r);
    r.env.relayerSubmit = () => { throw new TypeError('socket closed'); };
    await expect(r.adapter.executeExit(note, q, r.transport)).rejects.toBeInstanceOf(RelayOutcomeUnknownError);
    expect(posted(r).filter((p) => p === '/relayer/request')).toHaveLength(1);
  });

  it('noteEvidence says a commitment that is not in the tree yet is not', async () => {
    const r = rig();
    const note = await r.enter();
    r.env.leaves[POOL.toLowerCase()] = [];
    r.env.logs = [];
    expect(await r.adapter.noteEvidence(note)).toEqual({ spent: false, inStateTree: false });
  });
});

describe('quote expiry across slow proving (D7)', () => {
  const slowProver = (r: Rig, ms: number, then?: () => void): void => {
    const prove = r.env.crypto.proveWithdrawal.bind(r.env.crypto);
    r.env.crypto.proveWithdrawal = async (i) => {
      const out = await prove(i);
      r.clock.now += ms;
      then?.();
      return out;
    };
  };

  it('re-quotes and reuses the proof when the withdrawal data is unchanged', async () => {
    const r = rig();
    const { note, q } = await quoted(r);
    slowProver(r, 90_000);
    expect((await r.adapter.executeExit(note, q, r.transport)).newState).toBe('exited');
    expect(r.env.crypto.proveCalls).toBe(1);
    expect(posted(r)).toEqual(['/relayer/quote', '/relayer/quote', '/relayer/request']);
    const sent = JSON.parse(r.calls.at(-1)!.body!) as { feeCommitment: { expiration: number } };
    expect(sent.feeCommitment.expiration).toBeGreaterThan(r.clock.now);
  });

  it('also replaces a quote about to expire, inside a safety margin', async () => {
    const r = rig();
    const { note, q } = await quoted(r);
    slowProver(r, 58_000);
    await r.adapter.executeExit(note, q, r.transport);
    expect(posted(r)).toEqual(['/relayer/quote', '/relayer/quote', '/relayer/request']);
  });

  it('keeps a quote that is still fresh', async () => {
    const r = rig();
    const { note, q } = await quoted(r);
    slowProver(r, 10_000);
    await r.adapter.executeExit(note, q, r.transport);
    expect(posted(r)).toEqual(['/relayer/quote', '/relayer/request']);
  });

  it.each([
    ['another fee', { quoteBps: '60' }],
    ['another fee receiver', { feeReceiverOverride: D2 }],
    ['an expired one', { expired: true }],
    ['none', { noCommitment: true }],
  ] as const)('refuses and sends nothing when the new quote has %s', async (_n, opts) => {
    const r = rig();
    const { note, q } = await quoted(r);
    slowProver(r, 90_000, () => r.setRelayer(opts));
    expect(await code(r.adapter.executeExit(note, q, r.transport))).toBe('RELAYER_REJECTED');
    expect(posted(r)).not.toContain('/relayer/request');
  });
});

describe('relay fee cap (D7)', () => {
  const expensive = (): Rig => {
    const r = rig({ relayer: { quoteBps: '150' } });
    r.env.config = { min: 1000n, vetting: 100n, maxRelay: 3000n };
    return r;
  };

  it('refuses above 100 bps by default, with the numbers the user needs', async () => {
    const r = expensive();
    const note = await r.enter();
    const e = await r.adapter.quoteExit(note, { destination: D1 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RelayFeeAboveCapError);
    expect(e).toMatchObject({ code: 'FEE_TOO_HIGH', quotedBps: 150, capBps: 100 });
  });

  it('allows a fee the user explicitly raised the cap for, and holds that cap at execution', async () => {
    const r = expensive();
    const note = await r.enter();
    const q = await r.adapter.quoteExit(note, { destination: D1, maxFeeBps: 200 });
    expect(q.feeBps).toBe(150);
    expect(await code(r.adapter.executeExit(note, { ...q, adapterData: without(q.adapterData, 'capBps') }, r.transport))).toBe('FEE_TOO_HIGH');
    expect((await r.adapter.executeExit(note, q, r.transport)).newState).toBe('exited');
  });

  it('never lets a raised cap pass the pool maximum, whatever the relayer details say', async () => {
    const r = rig({ relayer: { detailsBps: '50', quoteBps: '150' } });
    const note = await r.enter();
    expect(r.env.config.maxRelay).toBe(100n);
    const e = await r.adapter.quoteExit(note, { destination: D1, maxFeeBps: 10_000 }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: 'FEE_TOO_HIGH', message: expect.stringContaining('pool maximum') as string });
  });

  it('refuses at execution a quote above a pool maximum lowered since it was made', async () => {
    const r = expensive();
    const note = await r.enter();
    const q = await r.adapter.quoteExit(note, { destination: D1, maxFeeBps: 200 });
    r.env.config = { ...r.env.config, maxRelay: 100n };
    expect(await code(r.adapter.executeExit(note, q, r.transport))).toBe('FEE_TOO_HIGH');
    expect(posted(r)).toEqual(['/relayer/quote']);
  });
});

describe('the deployment is checked again just before signing', () => {
  it.each([
    ['the Entrypoint', ENTRYPOINT],
    ['the pool', POOL],
  ])('refuses a deposit when the code of %s changed after the quote', async (_name, changed) => {
    const r = rig();
    const q = await r.adapter.quoteEntry(r.req);
    r.env.codes[changed.toLowerCase()] = '0x00';
    expect(await code(r.adapter.prepareEntry(r.req, q))).toBe('CODE_HASH_MISMATCH');
  });

  it('requires a new review after a fee change and rejects inconsistent deposit quotes', async () => {
    const r = rig();
    const q = await r.adapter.quoteEntry(r.req);
    expect(await code(r.adapter.prepareEntry(r.req, { ...q, creditedAmount: q.creditedAmount + 1n }))).toBe('INVALID_INPUT');
    expect(await code(r.adapter.prepareEntry(r.req, { ...q, feeAmount: q.feeAmount + 1n }))).toBe('INVALID_INPUT');
    expect(await code(r.adapter.prepareEntry(r.req, { ...q, adapterData: { ...q.adapterData, scope: '999' } }))).toBe('INVALID_INPUT');
    r.env.config.vetting += 100n;
    expect(await code(r.adapter.prepareEntry(r.req, q))).toBe('INVALID_INPUT');
    const fresh = await r.adapter.quoteEntry(r.req);
    expect(fresh.creditedAmount).toBeLessThan(q.creditedAmount);
    await expect(r.adapter.prepareEntry(r.req, fresh)).resolves.toHaveLength(1);
  });

  it('refuses prepareEntry when the pool winds down, raises its minimum, or consumes the precommitment after the quote', async () => {
    const r = rig();
    const q = await r.adapter.quoteEntry(r.req);
    expect(await code(r.adapter.prepareEntry({ ...r.req, amount: (1n << 128n) - 1n }, { ...q, amount: (1n << 128n) - 1n }))).toBe('INVALID_INPUT');
    r.env.dead = true;
    expect(await code(r.adapter.prepareEntry(r.req, q))).toBe('POOL_NOT_ACTIVE');
    r.env.dead = false;
    r.env.config.min = r.req.amount + 1n;
    expect(await code(r.adapter.prepareEntry(r.req, q))).toBe('NOT_SUPPORTED');
    r.env.config.min = 1000n;
    r.env.used.add(BigInt(q.adapterData['precommitment']!));
    expect(await code(r.adapter.prepareEntry(r.req, q))).toBe('INVALID_INPUT');
  });

  it('refuses state leaves from logs when LeafInserted._leaf does not match LeafInserted._root', async () => {
    const r = rig();
    const note = await r.enter();
    r.env.logs = r.env.logs.map((l) => {
      if (l.address.toLowerCase() !== POOL.toLowerCase() || l.logIndex !== 0) return l;
      const leaf = BigInt(`0x${l.data.slice(66, 130)}`);
      const fake = (leaf === 1n ? 2n : 1n).toString(16).padStart(64, '0');
      return { ...l, data: `0x${l.data.slice(2, 66)}${fake}${l.data.slice(130)}` as Hex };
    });
    expect(await code(r.adapter.noteState(note))).toBe('STATE_UNAVAILABLE');
  });

  it('checks routeId, note state, zero-fee accounting, and spent nullifier in prepareSelfRelayExit', async () => {
    const r = rig();
    const note = await r.enter();
    const q = await r.adapter.quoteExit(note, { destination: D1, selfBroadcast: true, ackN3: true });
    expect(await code(r.adapter.prepareSelfRelayExit(note, { ...q, routeId: 'mock-pool' }, D2))).toBe('NOTE_STATE');
    expect(await code(r.adapter.prepareSelfRelayExit({ ...note, state: 'exited' }, q, D2))).toBe('NOTE_STATE');
    expect(await code(r.adapter.prepareSelfRelayExit(note, { ...q, feeAmount: 1n, netAmount: q.grossAmount - 1n }, D2))).toBe('ACCOUNTING_MISMATCH');
    expect(await code(r.adapter.prepareSelfRelayExit(note, { ...q, grossAmount: q.grossAmount + 1n }, D2))).toBe('ACCOUNTING_MISMATCH');
    r.env.spent.add(decodeNoteData(note.adapterData).nullifierHash);
    expect(await code(r.adapter.prepareSelfRelayExit(note, q, D2))).toBe('NOTE_STATE');
  });
});

describe('deposit bounds and pool health', () => {
  it('refuses amounts the pool would revert on (uint128) before touching the chain', async () => {
    const r = rig();
    expect(await code(r.adapter.quoteEntry({ ...r.req, amount: (1n << 128n) - 1n }))).toBe('INVALID_INPUT');
    expect(r.env.calls).toHaveLength(0);
  });

  it('a wound-down pool is sunset, and says withdrawals still work', async () => {
    const r = rig();
    r.env.dead = true;
    const h = await r.adapter.health();
    expect(h.lifecycle).toBe('sunset');
    expect(h.reason).toMatch(/withdrawals and ragequit still work/);
  });
});

describe('any of the pool’s last 64 roots is accepted', () => {
  const afterProof = (r: Rig, deposits: number): void => {
    const verify = r.env.crypto.verifyWithdrawal.bind(r.env.crypto);
    r.env.crypto.verifyWithdrawal = async (p) => {
      const ok = await verify(p);
      for (let i = 0; i < deposits; i++) r.env.leaves[POOL.toLowerCase()]!.push(BigInt(1000 + i));
      return ok;
    };
  };

  it('a deposit landing while we prove does not stop the withdrawal', async () => {
    const r = rig();
    const { note, q } = await quoted(r);
    afterProof(r, 3);
    expect((await r.adapter.executeExit(note, q, r.transport)).newState).toBe('exited');
  });

  it('a root that has dropped out of the history is refused before sending', async () => {
    const r = rig();
    const { note, q } = await quoted(r);
    afterProof(r, 64);
    expect(await code(r.adapter.executeExit(note, q, r.transport))).toBe('STATE_UNAVAILABLE');
    expect(posted(r)).not.toContain('/relayer/request');
  });
});

describe('ragequit (D9): local proof check, preflight, commitment artifacts only', () => {
  it('needs only the commitment artifacts', async () => {
    const r = rig();
    const note = await r.enter();
    r.env.crypto.digests = { ...DIGESTS, 'withdraw.zkey': '0'.repeat(64) };
    await expect(r.adapter.prepareEmergencyExit(note)).resolves.toHaveLength(1);
    expect(r.env.crypto.digestRequests).toEqual([['commitment']]);
    r.env.crypto.digests = { ...DIGESTS, 'commitment.zkey': '0'.repeat(64) };
    expect(await code(r.adapter.prepareEmergencyExit(note))).toBe('ARTIFACT_HASH_MISMATCH');
  });

  it('refuses a manifest that does not pin all three commitment files', async () => {
    const r = rig({ manifest: manifestFor({ artifactSha256: without(DIGESTS, 'commitment.vkey') }) });
    const note = await r.enter();
    expect(await code(r.adapter.prepareEmergencyExit(note))).toBe('ARTIFACT_HASH_MISMATCH');
    expect(r.env.crypto.ragequitCalls).toBe(0);
  });

  it('simulates the exact call from the depositor before returning it', async () => {
    const r = rig();
    const note = await r.enter();
    await r.adapter.prepareEmergencyExit(note);
    expect(r.env.simulations).toEqual([{ from: S1, to: POOL }]);
  });

  it.each([
    ['the proof does not verify locally', (r: Rig) => { r.env.crypto.ragequitInvalid = true; }, 'PROOF_INVALID'],
    ['the pool recorded another depositor', (r: Rig) => { for (const k of r.env.depositors.keys()) r.env.depositors.set(k, D2); }, 'DEPOSITOR_MISMATCH'],
    ['the call would revert', (r: Rig) => { r.env.revertSimulation = true; }, 'STATE_UNAVAILABLE'],
  ] as const)('returns nothing when %s', async (_n, break_, want) => {
    const r = rig();
    const note = await r.enter();
    break_(r);
    expect(await code(r.adapter.prepareEmergencyExit(note))).toBe(want);
  });

  it('returns nothing for a note that is already spent', async () => {
    const r = rig();
    const note = await r.enter();
    r.env.spent.add(decodeNoteData(note.adapterData).nullifierHash);
    expect(await code(r.adapter.prepareEmergencyExit(note))).toBe('NOTE_STATE');
  });
});

describe('Entrypoint implementation pin (D4)', () => {
  const upgraded = (r: Rig): void => { r.env.implementation = D2; };

  it('is checked before every deposit and relayed or self-relayed exit', async () => {
    const r = rig();
    const eq = await r.adapter.quoteEntry(r.req);
    const { note, q } = await quoted(r);
    const self = await r.adapter.quoteExit(note, { destination: D1, selfBroadcast: true, ackN3: true });
    upgraded(r);
    expect(await code(r.adapter.quoteEntry(r.req))).toBe('MANIFEST_MISMATCH');
    expect(await code(r.adapter.prepareEntry(r.req, eq))).toBe('MANIFEST_MISMATCH');
    expect(await code(r.adapter.quoteExit(note, { destination: D1 }))).toBe('MANIFEST_MISMATCH');
    expect(await code(r.adapter.executeExit(note, q, r.transport))).toBe('MANIFEST_MISMATCH');
    expect(await code(r.adapter.prepareSelfRelayExit(note, self, D2))).toBe('MANIFEST_MISMATCH');
    expect((await r.adapter.health()).lifecycle).toBe('unknown');
    expect(posted(r)).toEqual(['/relayer/quote']);
  });

  it('never blocks ragequit, even with the Entrypoint upgraded and its code changed', async () => {
    const r = rig();
    const note = await r.enter();
    upgraded(r);
    r.env.codes[ENTRYPOINT.toLowerCase()] = '0x00';
    r.env.codes[ENTRYPOINT_IMPL.toLowerCase()] = '0x00';
    await expect(r.adapter.prepareEmergencyExit(note)).resolves.toHaveLength(1);
  });

  it('refuses a manifest that pins no implementation, changed implementation code and a malformed slot', async () => {
    const plain = manifestFor();
    const entry = plain.entries[0]!;
    const none = rig({ manifest: manifestFor({ contracts: without(entry.contracts, 'entrypointImpl'), codeHashes: without(entry.codeHashes, 'entrypointImpl') }) });
    expect(await code(none.adapter.quoteEntry(none.req))).toBe('MANIFEST_MISMATCH');
    const changed = rig();
    changed.env.codes[ENTRYPOINT_IMPL.toLowerCase()] = '0x00';
    expect(await code(changed.adapter.quoteEntry(changed.req))).toBe('CODE_HASH_MISMATCH');
    const broken = rig();
    broken.env.implementationWord = `0x${'ff'.repeat(32)}`;
    expect(await code(broken.adapter.quoteEntry(broken.req))).toBe('STATE_UNAVAILABLE');
    expect(keccak256(IMPL_CODE)).toBe(entry.codeHashes['entrypointImpl']);
    expect(ALLOWED_CHAIN_IDS).toContain(31337);
  });

  it('a reader without the extra calls fails closed', async () => {
    const r = rig();
    const bare = r.env.reader();
    const narrow = Object.fromEntries(Object.entries(bare).filter(([k]) => !['getStorageAt', 'callFrom', 'getTransactionLogs'].includes(k)));
    const adapter = new PrivacyPoolsAdapter({ manifest: manifestFor(), chain: narrow as never, transport: r.transport, crypto: r.env.crypto, asp: r.env });
    expect(await code(adapter.quoteEntry(r.req))).toBe('STATE_UNAVAILABLE');
  });
});

describe('indexer state leaves are an accelerator, never trusted', () => {
  const leavesOf = (r: Rig): bigint[] => r.env.leaves[POOL.toLowerCase()]!;
  const withSource = (source: (r: Rig) => Promise<readonly bigint[]>): Rig => {
    const holder: { r?: Rig } = {};
    holder.r = rig({ deps: { stateSource: { getStateLeaves: () => source(holder.r!) } } });
    return holder.r;
  };
  const exit = async (r: Rig): Promise<{ state: string; scans: number }> => {
    const { note, q } = await quoted(r);
    const before = r.env.logCalls;
    const res = await r.adapter.executeExit(note, q, r.transport);
    return { state: res.newState, scans: r.env.logCalls - before };
  };

  it('uses listed leaves whose root the pool knows, without scanning logs', async () => {
    expect(await exit(withSource((r) => Promise.resolve([...leavesOf(r)])))).toEqual({ state: 'exited', scans: 0 });
  });

  it.each([
    ['the root is unknown to the pool', (r: Rig) => Promise.resolve([...leavesOf(r), 9n])],
    ['the note is missing', () => Promise.resolve([9n])],
    ['a leaf is not a field element', (r: Rig) => Promise.resolve([...leavesOf(r), -1n])],
    ['the indexer is down', () => Promise.reject(new Error('down'))],
  ] as const)('falls back to the chain when %s', async (_n, source) => {
    const out = await exit(withSource(source));
    expect(out.state).toBe('exited');
    expect(out.scans).toBeGreaterThan(0);
  });
});

describe('deposit review status, filtered locally', () => {
  const HISTORY_HASH: Hex = `0x${'cd'.repeat(32)}`;
  const reviewed = async (status: 'approved' | 'declined' | 'poi_required' | 'pending' | 'unrecognised' | undefined): Promise<{ r: Rig; note: PoolNote; asked: unknown[] }> => {
    const asked: unknown[] = [];
    let pre = 0n;
    const r = rig({
      deps: {
        history: {
          getDeposits: (...args) => {
            asked.push(args);
            return Promise.resolve(status === undefined ? [] : [{ precommitment: pre, txHash: HISTORY_HASH, reviewStatus: status }]);
          },
        },
      },
    });
    const note = await r.enter();
    const d = decodeNoteData(note.adapterData);
    pre = r.env.crypto.precommitment(d.nullifier, d.secret);
    return { r, note, asked };
  };

  it.each(['approved', 'declined', 'poi_required', 'pending'] as const)('reports %s, asking only for the whole list', async (status) => {
    const { r, note, asked } = await reviewed(status);
    expect(await r.adapter.depositReview(note)).toBe(status);
    expect(asked).toEqual([[31337, 111n]]);
  });

  it('reports not-listed, and fails on a status it does not know or without a list', async () => {
    const missing = await reviewed(undefined);
    expect(await missing.r.adapter.depositReview(missing.note)).toBe('not-listed');
    const odd = await reviewed('unrecognised');
    expect(await code(odd.r.adapter.depositReview(odd.note))).toBe('ASP_UNAVAILABLE');
    const plain = rig();
    expect(await code(plain.adapter.depositReview(await plain.enter()))).toBe('ASP_UNAVAILABLE');
  });
});
