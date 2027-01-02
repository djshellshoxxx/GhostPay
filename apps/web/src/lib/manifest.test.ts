import { describe, expect, it } from 'vitest';
import { RELEASE_PUBLIC_KEYS } from './releaseKeys';
import { fakeManifestJson } from '../test/fakeManifest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { mockRpc } from '../test/mockRpc';
import { keccak256, toBytes } from 'viem/utils';
import type { RpcClient } from '@ghostpay/chain-adapters';
import { loadBundledManifest, MANIFEST_READBACK_KEYS, NO_SECONDARY, openSecondaryReadback, verifyManifestForFlow, verifyManifestState, type SecondaryReadback } from './manifest';

/** Source text without comments, produced by the TypeScript printer so comment-like text in strings is kept. */
const stripComments = (text: string): string =>
  ts.createPrinter({ removeComments: true }).printFile(ts.createSourceFile('manifest.ts', text, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS));

// SEC-14 / D-09: the legacy text-manifest scheme (runtime fetch of ./deployments, sha256/ed25519 text signatures, domain
// GhostPay-deployment-manifest-v1, unsigned-dev acceptance on testnets, console.warn) is gone from the app; the only
// manifest source is the bundled, release-signed one.
describe('manifest trust (strict bundled path only)', () => {
  it('keeps the compiled release key list immutable at runtime', () => {
    expect(Object.isFrozen(RELEASE_PUBLIC_KEYS)).toBe(true);
  });

  it('exports no runtime-fetch or unsigned-dev manifest loader', async () => {
    const mod = (await import('./manifest')) as Record<string, unknown>;
    expect(Object.keys(mod).sort()).toEqual(['MANIFEST_READBACK_KEYS', 'NO_SECONDARY', 'loadBundledManifest', 'openSecondaryReadback', 'verifyManifestForFlow', 'verifyManifestState']);
    const source = stripComments(readFileSync(fileURLToPath(new URL('./manifest.ts', import.meta.url)), 'utf8'));
    for (const forbidden of [/\bfetch\b/, /deployments\//, /verifyTextManifestSignature/, /console\./, /\btestnet\b/]) {
      expect(source, String(forbidden)).not.toMatch(forbidden);
    }
    // The type keeps 'unsigned-dev' for the views' warning; every produced state is 'signed'.
    const produced = [...source.matchAll(/\btrust:\s*([^,}\s]+)/g)].map((m) => m[1]);
    expect(produced.length).toBeGreaterThan(0);
    expect(new Set(produced)).toEqual(new Set(["'signed'"]));
  });
  it('never yields unsigned-dev: an unsigned testnet manifest is invalid with or without keys', () => {
    for (const keys of [[], [`02${'11'.repeat(32)}`]]) {
      const s = loadBundledManifest(84532, { '84532': fakeManifestJson(84532) }, keys);
      expect(s.status).toBe('invalid');
    }
  });
  describe('verifyManifestState', () => {
    const base = mockRpc(84532, () => { throw new Error('unexpected'); });
    const state = { status: 'loaded', manifest: backedManifest(84532) } as const;
    it('keeps a manifest that matches the chain', async () => {
      expect((await verifyManifestState(state, withManifestChain(base))).status).toBe('loaded');
    });
    it('turns a fee recipient mismatch, wrong code or RPC failure into invalid (fail closed)', async () => {
      expect((await verifyManifestState(state, withManifestChain(base, { feeRecipient: '0x00000000000000000000000000000000deadbeef' }))).status).toBe('invalid');
      expect((await verifyManifestState(state, withManifestChain(base, { code: {} }))).status).toBe('invalid');
      expect((await verifyManifestState(state, base)).status).toBe('invalid');
    });
    it('passes through absent/invalid states', async () => {
      expect(await verifyManifestState({ status: 'absent' }, base)).toEqual({ status: 'absent' });
    });
  });
  describe('verifyManifestForFlow (A7-3)', () => {
    const base = mockRpc(84532, () => { throw new Error('unexpected'); });
    const state = { status: 'loaded', manifest: backedManifest(84532) } as const;
    it('fails closed with no RPC: a loaded manifest becomes invalid, never loaded', async () => {
      const s = await verifyManifestForFlow(state, undefined);
      expect(s.status).toBe('invalid');
      expect(s.status === 'invalid' && s.reason).toEqual({ key: 'rpcSetup.manifest.needsRpc' });
    });
    it('fails closed on a readback mismatch', async () => {
      expect((await verifyManifestForFlow(state, withManifestChain(base, { feeRecipient: '0x00000000000000000000000000000000deadbeef' }))).status).toBe('invalid');
    });
    it('keeps a matching manifest and passes non-loaded states through, with or without an RPC', async () => {
      expect((await verifyManifestForFlow(state, withManifestChain(base))).status).toBe('loaded');
      expect(await verifyManifestForFlow({ status: 'absent' }, undefined)).toEqual({ status: 'absent' });
      const invalid = { status: 'invalid', reason: { key: 'rpcSetup.manifest.failedValidation' } } as const;
      expect(await verifyManifestForFlow(invalid, base)).toEqual(invalid);
    });
  });
});


describe('static Pages deployment-manifest gates', () => {
  it('rejects testnet manifests without pinned release verification keys', () => {
    const state = loadBundledManifest(84532, { '84532': fakeManifestJson(84532) }, []);
    expect(state.status).toBe('invalid');
    if (state.status === 'invalid') expect(state.reason).toEqual({ key: 'rpcSetup.manifest.noReleaseKey' });
  });

  it('ignores manifests inherited from the source object prototype', () => {
    const inherited = Object.create({ '84532': fakeManifestJson(84532) }) as Record<string, string>;
    expect(loadBundledManifest(84532, inherited, [`02${'11'.repeat(32)}`])).toEqual({ status: 'absent' });
  });

  it('rejects an unsigned bundled manifest even when a release key is configured', () => {
    const state = loadBundledManifest(84532, { '84532': fakeManifestJson(84532) }, [`02${'11'.repeat(32)}`]);
    expect(state.status).toBe('invalid');
  });

  it('requires on-chain verification before a loaded manifest can authorize payment flows', async () => {
    const state = { status: 'loaded', manifest: backedManifest(84532) } as const;
    expect((await verifyManifestForFlow(state, undefined)).status).toBe('invalid');
    const offline = mockRpc(84532, () => { throw new Error('offline'); });
    expect((await verifyManifestForFlow(state, offline)).status).toBe('invalid');
    expect((await verifyManifestForFlow(state, withManifestChain(offline))).status).toBe('loaded');
  });
});

describe('two-provider manifest read-back (L2-I4)', () => {
  const noSleep = { sleep: (): Promise<void> => Promise.resolve() };
  const state = { status: 'loaded', manifest: backedManifest(84532) } as const;
  const WRONG_FEE = { feeRecipient: '0x00000000000000000000000000000000deadbeef' };
  const LEAK = 'https://secret@rpc.example/leak';
  const broken = (chainId = 84532): RpcClient => mockRpc(chainId, () => { throw new Error(LEAK); });
  const good = (chainId = 84532): RpcClient => withManifestChain(broken(chainId));
  const second = (client: RpcClient): SecondaryReadback => ({ kind: 'client', client });
  const counting = (client: RpcClient, log: string[]): RpcClient => ({ ...client, request: (m, p) => { log.push(m); return client.request(m, p); } });
  const causeOf = (s: Awaited<ReturnType<typeof verifyManifestState>>): string | undefined => (s.status === 'invalid' ? s.cause : s.status);

  it('refuses the same client as its own witness before any readback', async () => {
    const calls: string[] = [];
    const client = counting(good(), calls);
    expect(causeOf(await verifyManifestState(state, client, second(client), noSleep))).toBe('second-rpc-unavailable');
    expect(calls).toEqual([]);
  });

  it('opens the second RPC: none when unconfigured, client when it opens, unavailable when it cannot be used', async () => {
    expect(await openSecondaryReadback(() => Promise.resolve(undefined))).toEqual({ kind: 'none' });
    const c = good();
    expect(await openSecondaryReadback(() => Promise.resolve(c))).toEqual({ kind: 'client', client: c });
    expect(await openSecondaryReadback(() => Promise.reject(new Error(LEAK)))).toEqual({ kind: 'unavailable' });
  });
  it('keeps a manifest that both providers confirm, asking both for every read', async () => {
    const la: string[] = [];
    const lb: string[] = [];
    const s = await verifyManifestState(state, counting(good(), la), second(counting(good(), lb)), noSleep);
    expect(s.status).toBe('loaded');
    expect(la.length).toBeGreaterThan(0);
    expect(lb).toEqual(la);
    expect(la).toContain('eth_getCode');
    expect(la).toContain('eth_call');
  });
  it('refuses when the providers disagree, with the fixed-form reason and the cause', async () => {
    const s = await verifyManifestState(state, good(), second(withManifestChain(broken(), WRONG_FEE)), noSleep);
    expect(s).toEqual({ status: 'invalid', reason: { key: MANIFEST_READBACK_KEYS['providers-disagree'] }, cause: 'providers-disagree' });
  });
  it('refuses when the second RPC could not be opened, fails mid-read or is on another chain: no fallback to one provider', async () => {
    const expected = { status: 'invalid', reason: { key: MANIFEST_READBACK_KEYS['second-rpc-unavailable'] }, cause: 'second-rpc-unavailable' };
    expect(await verifyManifestState(state, good(), { kind: 'unavailable' }, noSleep)).toEqual(expected);
    expect(await verifyManifestState(state, good(), second(broken()), noSleep)).toEqual(expected);
    expect(await verifyManifestState(state, good(), second(good(1)), noSleep)).toEqual(expected);
  });
  it('attributes a primary read failure to the RPC and an agreed mismatch to the chain, never to the second provider', async () => {
    expect(causeOf(await verifyManifestState(state, broken(), second(good()), noSleep))).toBe('rpc-unreadable');
    expect(causeOf(await verifyManifestState(state, broken(), second(broken()), noSleep))).toBe('rpc-unreadable');
    expect(causeOf(await verifyManifestState(state, withManifestChain(broken(), WRONG_FEE), second(withManifestChain(broken(), WRONG_FEE)), noSleep))).toBe('readback');
  });
  it('keeps the single-provider behaviour with no second RPC and passes non-loaded states through', async () => {
    expect((await verifyManifestState(state, good(), NO_SECONDARY)).status).toBe('loaded');
    expect(await verifyManifestState(state, withManifestChain(broken(), WRONG_FEE), NO_SECONDARY)).toEqual({ status: 'invalid', reason: { key: MANIFEST_READBACK_KEYS.readback }, cause: 'readback' });
    expect(await verifyManifestState(state, broken(), NO_SECONDARY)).toEqual({ status: 'invalid', reason: { key: MANIFEST_READBACK_KEYS['rpc-unreadable'] }, cause: 'rpc-unreadable' });
    expect(await verifyManifestState({ status: 'absent' }, good(), { kind: 'unavailable' })).toEqual({ status: 'absent' });
  });
  it('has a catalog key for every cause', () => {
    expect(Object.keys(MANIFEST_READBACK_KEYS).sort()).toEqual(['providers-disagree', 'readback', 'rpc-unreadable', 'second-rpc-unavailable']);
    for (const key of Object.values(MANIFEST_READBACK_KEYS)) expect(key).toMatch(/^(manifest\.readback|rpcSetup\.manifest)\./);
  });
  it('verifyManifestForFlow forwards the second provider and still fails closed without a primary', async () => {
    expect(causeOf(await verifyManifestForFlow(state, good(), second(withManifestChain(broken(), WRONG_FEE)), noSleep))).toBe('providers-disagree');
    expect((await verifyManifestForFlow(state, good(), second(good()), noSleep)).status).toBe('loaded');
    const noRpc = await verifyManifestForFlow(state, undefined, { kind: 'unavailable' });
    expect(noRpc.status === 'invalid' && noRpc.reason).toEqual({ key: 'rpcSetup.manifest.needsRpc' });
  });
  it('never puts provider text or URLs into a reason, whichever provider failed', async () => {
    for (const k of Object.values(MANIFEST_READBACK_KEYS)) expect(k).not.toMatch(/https?:|@/);
    for (const s of [
      await verifyManifestState(state, good(), second(broken()), noSleep),
      await verifyManifestState(state, broken(), second(good()), noSleep),
      await verifyManifestState(state, broken(), NO_SECONDARY),
    ]) {
      expect(s.status).toBe('invalid');
      expect(JSON.stringify(s)).not.toContain(LEAK);
    }
  });

  it('refuses a manifest that names another announcer than the canonical one, before asking any RPC', async () => {
    const calls: string[] = [];
    const counted = good();
    const spy: RpcClient = { ...counted, request: (m, p) => { calls.push(m); return counted.request(m, p); } };
    const other = { status: 'loaded', manifest: { ...state.manifest, announcer: '0x00000000000000000000000000000000000a11ce' } } as const;
    expect(causeOf(await verifyManifestState(other, spy, NO_SECONDARY))).toBe('readback');
    expect(causeOf(await verifyManifestState(other, spy, second(good()), noSleep))).toBe('readback');
    expect(calls).toEqual([]);
  });
  it('skips only the announcer comparison for a chain without a canonical entry', async () => {
    const chainId = 999_999;
    const custom = '0x00000000000000000000000000000000000a11ce';
    const base = backedManifest(chainId);
    const local = { status: 'loaded', manifest: { ...base, announcer: custom } } as const;
    const chain = withManifestChain(mockRpc(chainId, (m, p) => {
      if (m === 'eth_getCode') return (p[0] as string).toLowerCase() === custom ? '0x6004600455' : '0x';
      throw new Error(LEAK);
    }));
    const answers: RpcClient = {
      ...chain,
      request: (m, p) => {
        const data = (p[0] as { data?: string }).data;
        // The router reports the custom announcer; everything else is the fake deployment.
        if (m === 'eth_call' && data === keccak256(toBytes('ANNOUNCER()')).slice(0, 10)) return Promise.resolve(`0x${custom.slice(2).padStart(64, '0')}`);
        if (m === 'eth_getCode' && (p[0] as string).toLowerCase() === custom) return Promise.resolve('0x6004600455');
        return chain.request(m, p);
      },
    };
    expect((await verifyManifestState(local, answers, NO_SECONDARY)).status).toBe('loaded');
  });
  it('reports contracts the providers agree are missing or reverting as a mismatch, not as an unreadable RPC', async () => {
    // No contract at the router: every provider answers eth_call with empty data.
    const empty = (): RpcClient => mockRpc(84532, () => '0x');
    expect(causeOf(await verifyManifestState(state, empty(), NO_SECONDARY))).toBe('readback');
    expect(causeOf(await verifyManifestState(state, empty(), second(empty()), noSleep))).toBe('readback');
    const reverting = (): RpcClient => mockRpc(84532, () => { throw Object.assign(new Error('RPC_FAILURE: json-rpc error 3'), { reverted: true }); });
    expect(causeOf(await verifyManifestState(state, reverting(), NO_SECONDARY))).toBe('readback');
    expect(causeOf(await verifyManifestState(state, reverting(), second(reverting()), noSleep))).toBe('readback');
  });
  it('reports a call that only one provider says reverted as a disagreement between the providers', async () => {
    const reverting = (): RpcClient => mockRpc(84532, () => { throw Object.assign(new Error('RPC_FAILURE: json-rpc error 3'), { reverted: true }); });
    expect(causeOf(await verifyManifestState(state, reverting(), second(good()), noSleep))).toBe('providers-disagree');
    expect(causeOf(await verifyManifestState(state, good(), second(reverting()), noSleep))).toBe('providers-disagree');
  });
  it('attributes a failure of both providers to the primary even when the second one fails first', async () => {
    const slow = broken();
    const slowPrimary: RpcClient = { ...slow, request: (m, p) => new Promise((resolve, reject) => { setTimeout(() => { slow.request(m, p).then(resolve, reject); }, 20); }) };
    expect(causeOf(await verifyManifestState(state, slowPrimary, second(broken()), noSleep))).toBe('rpc-unreadable');
  });
});
