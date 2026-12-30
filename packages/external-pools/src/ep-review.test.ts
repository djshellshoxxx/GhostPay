import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { MockPoolAdapter, MockPoolLedger } from './adapters/mock/index.js';
import { ExternalPoolError } from './errors.js';
import { TESTNET_MANIFEST } from './manifest-data.js';
import { planRoute } from './planner.js';
import {
  APPROVED_TESTNET_STABLECOINS, canAttemptSubmission, createSettlementState, redactProviderError, redactSensitiveText, reduceSettlementState,
  verifyProviderCapabilities, verifyProviderConsent, type ExplicitProviderConsent, type ProviderQuoteTerms, type SettlementReconciliationState,
} from './provider-boundary.js';
import { recoverNotes } from './recovery.js';
import { AdapterRegistry } from './registry.js';
import { S1, fakeChainReader, makeRequest } from './testkit.js';
import type { ExternalPoolAdapter, NoteState, PoolNote, PreparedTx } from './types.js';
import { MemoryVaultStorage, Vault } from './vault.js';

/** Regressions of the GP-1230-S8 lane EP review. Each test name carries its finding id. */
const KDF = { N: 1 << 14, r: 8, p: 1 };
const NOTE: PoolNote = {
  noteId: 'n1', routeId: 'mock-pool', chainId: 31337, asset: 'native', depositedAmount: 500n, depositor: S1,
  depositTx: `0x${'11'.repeat(32)}`, depositBlock: 5n, state: 'pending', adapterData: new Uint8Array([1]), createdAt: 3600,
};

const adapterYielding = (...notes: PoolNote[]): ExternalPoolAdapter => {
  const a: ExternalPoolAdapter = new MockPoolAdapter(new MockPoolLedger());
  a.recover = async function* () {
    await Promise.resolve();
    yield* notes;
  };
  return a;
};

describe('recovery (EP-VAULT-2)', () => {
  const rescan = async (stored: NoteState, found: Partial<PoolNote>): Promise<{ state: NoteState | undefined; reported: NoteState | undefined; errors: number }> => {
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', KDF);
    await vault.putNote({ ...NOTE, state: stored });
    const rep = await recoverNotes([adapterYielding({ ...NOTE, ...found })], makeRequest().rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, vault);
    return { state: (await vault.getNote('n1'))?.state, reported: rep.recovered[0]?.state, errors: rep.errors.length };
  };
  const at = (s: NoteState): Awaited<ReturnType<typeof rescan>> => ({ state: s, reported: s, errors: 0 });

  it('EP-R20: a rescan moves a stored note forward', async () => {
    expect(await rescan('pending', { state: 'confirmed' })).toEqual(at('confirmed'));
    expect(await rescan('pending', { state: 'exited' })).toEqual(at('exited'));
    expect(await rescan('exiting', { state: 'exited' })).toEqual(at('exited'));
    expect(await rescan('confirmed', { state: 'ragequit' })).toEqual(at('ragequit'));
  });

  it('EP-R20: a rescan never moves a note back, out of a final state, or on another amount', async () => {
    expect(await rescan('confirmed', { state: 'pending' })).toEqual(at('confirmed'));
    expect(await rescan('exiting', { state: 'confirmed' })).toEqual(at('exiting'));
    expect(await rescan('exited', { state: 'ragequit' })).toEqual(at('exited'));
    expect(await rescan('confirmed', { state: 'lost-sync' })).toEqual(at('confirmed'));
    expect(await rescan('confirmed', { state: 'exited', depositedAmount: 499n })).toEqual(at('confirmed'));
  });

  it('EP-R21: secrets and endpoints in a scan error do not reach the report', async () => {
    const vault = await Vault.create(new MemoryVaultStorage(), 'correct horse battery', KDF);
    const a = adapterYielding();
    a.recover = async function* () {
      yield await Promise.reject<PoolNote>(new Error('request to https://rpc.example/v3/SECRETKEY123 failed, privateKey=0xdeadbeef'));
    };
    const rep = await recoverNotes([a], makeRequest().rootSeed, { chainId: 31337, chain: fakeChainReader(), stealthAddresses: [S1], fromBlock: 0n }, vault);
    expect(rep.errors).toHaveLength(1);
    expect(rep.errors[0]?.message).not.toMatch(/SECRETKEY123|deadbeef/);
  });
});

describe('planner', () => {
  const planWith = async (txs: (good: PreparedTx) => PreparedTx[]): Promise<{ code: string; data: string | undefined }> => {
    const ledger = new MockPoolLedger();
    const adapter = new MockPoolAdapter(ledger);
    const build = adapter.prepareEntry.bind(adapter);
    adapter.prepareEntry = async (r, q) => {
      const good = (await build(r, q))[0];
      if (good === undefined) throw new Error('fixture');
      return txs(good);
    };
    const reg = new AdapterRegistry(TESTNET_MANIFEST);
    reg.register(adapter);
    try {
      return { code: 'none', data: (await planRoute(reg, makeRequest(), 'mock-pool')).steps[0]?.tx?.data };
    } catch (e) {
      return { code: e instanceof ExternalPoolError ? e.code : 'RAW', data: undefined };
    }
  };

  it('EP-R22: the plan carries the transaction fields that were checked', async () => {
    for (const after of [2, 1, 3]) {
      let reads = 0;
      let original = '';
      const r = await planWith((good) => {
        original = good.data;
        return [{ ...good, get data() { return ++reads > after ? '0xdeadbeef' : good.data; } }];
      });
      expect(r, `swapped after ${String(after)} reads`).toEqual({ code: 'none', data: original });
    }
  });

  it('EP-R22: an oversized transaction list is refused', async () => {
    expect((await planWith((good) => Array.from({ length: 17 }, () => ({ ...good, value: 0n })))).code).toBe('SDK_OUTPUT_REJECTED');
  });
});

const codeOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return e instanceof ExternalPoolError ? e.code : `RAW:${(e as Error).name}`;
  }
  return 'none';
};
const revoked = (target: object): never => {
  const p = Proxy.revocable(target, {});
  p.revoke();
  return p.proxy as never;
};

describe('provider capabilities', () => {
  const [usdc] = APPROVED_TESTNET_STABLECOINS;
  const decl = {
    providerId: 'example-provider', chainIds: [11155111], assets: [usdc], custody: 'client-only', qualificationStatus: 'qualified-testnet',
    clientSideSigningOnly: true, supportsIndependentRecovery: true,
  };
  const run = (over: object, approvedAssets: unknown = [usdc]): unknown => {
    const r = verifyProviderCapabilities({ ...decl, ...over } as never, { approvedAssets } as never);
    return r.ok ? 'ok' : r.reasons;
  };

  it('EP-R23: hostile arrays are refused with a reason instead of a throw or an endless loop', () => {
    const endless = (first: unknown): unknown[] =>
      Object.assign([first], {
        *[Symbol.iterator]() {
          for (let i = 0; ; i++) {
            if (i > 1_000) throw new Error('endless');
            yield first;
          }
        },
      });
    expect(run({})).toBe('ok');
    expect(run({ chainIds: revoked([]) })).toEqual(['INVALID_DECLARATION', 'ASSET_INVALID']);
    expect(run({ assets: revoked([]) })).toEqual(['ASSET_INVALID']);
    expect(run({}, revoked([]))).toEqual(['INVALID_DECLARATION']);
    expect(run({ chainIds: endless(11155111) })).toBe('ok'); // indexes are read, not the iterator
    expect(run({ assets: endless(usdc) })).toBe('ok');
    expect(run({ assets: Array.from({ length: 1_000 }, () => usdc) })).toEqual(['ASSET_INVALID']);
    expect(run({ assets: Object.defineProperty([usdc], 0, { get: () => usdc }) })).toEqual(['ASSET_INVALID']);
    expect(run({ chainIds: new Array(1) })).toEqual(['INVALID_DECLARATION', 'ASSET_INVALID']);
  });

  it('EP-R27: an async signature check is refused and leaves no unhandled rejection', async () => {
    const seen: unknown[] = [];
    const onRejection = (e: unknown): void => { seen.push(e); };
    process.on('unhandledRejection', onRejection);
    try {
      const quote: ProviderQuoteTerms = {
        providerId: 'example-provider', chainId: 31337, asset: usdc!.address, grossAmount: 100n, feeAmount: 1n, netAmount: 99n, maxFeeBps: 100, expiresAt: 2_000,
        quoteDigest: `0x${'ab'.repeat(32)}`,
      };
      const consent: ExplicitProviderConsent = { ...quote, acknowledged: true, signature: '0x1234' };
      const verifySignature = (() => Promise.reject(new Error('late'))) as never;
      expect(codeOf(() => verifyProviderConsent(quote, consent, { nowSeconds: 1, maxAllowedFeeBps: 100, verifySignature }))).toBe('ACK_REQUIRED');
      await new Promise((r) => setTimeout(r, 10));
      expect(seen).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

describe('settlement state machine', () => {
  const A: Hex = `0x${'aa'.repeat(32)}`;
  const B: Hex = `0x${'bb'.repeat(32)}`;
  const state = (phase: SettlementReconciliationState['phase'], depositTxHash: unknown, withdrawalTxHash: unknown): SettlementReconciliationState => ({
    ...createSettlementState('a1'), phase, depositTxHash: depositTxHash as Hex, withdrawalTxHash: withdrawalTxHash as Hex,
    settled: phase === 'reconciled', requiresReconciliation: phase.endsWith('uncertain'),
  });

  it('EP-R24: a stored state whose hashes contradict its phase is refused', () => {
    const bad: [SettlementReconciliationState['phase'], unknown, unknown][] = [
      ['deposit-prepared', A, null], ['deposit-prepared', null, B], ['deposit-submitted', null, null], ['deposit-uncertain', null, B],
      ['deposit-confirmed', null, null], ['deposit-confirmed', A, B], ['withdrawal-prepared', null, null], ['withdrawal-prepared', A, B],
      ['withdrawal-submitted', A, null], ['withdrawal-uncertain', null, B], ['withdrawal-confirmed', A, null], ['withdrawal-confirmed', A, A],
      ['reconciled', null, null], ['deposit-submitted', '0x12', null], ['deposit-submitted', undefined, null], ['deposit-submitted', A.toUpperCase(), null],
    ];
    for (const [phase, d, w] of bad) {
      expect(codeOf(() => canAttemptSubmission(state(phase, d, w))), `${phase} ${String(d)} ${String(w)}`).toBe('INVALID_INPUT');
      expect(codeOf(() => reduceSettlementState(state(phase, d, w), { type: 'WITHDRAWAL_PREPARED' })), phase).toBe('INVALID_INPUT');
    }
    const good: typeof bad = [
      ['deposit-prepared', null, null], ['deposit-submitted', A, null], ['deposit-uncertain', null, null], ['deposit-uncertain', A, null], ['deposit-confirmed', A, null],
      ['withdrawal-prepared', A, null], ['withdrawal-submitted', A, B], ['withdrawal-uncertain', A, null], ['withdrawal-uncertain', A, B], ['withdrawal-confirmed', A, B], ['reconciled', A, B],
    ];
    for (const [phase, d, w] of good) expect(canAttemptSubmission(state(phase, d, w)), phase).toBe(phase.endsWith('prepared'));
  });

  it('EP-R24: states and events are read once and only as plain data', () => {
    const base = state('withdrawal-confirmed', A, B);
    let reads = 0;
    const moving = { ...base, get phase() { return ++reads > 3 ? 'withdrawal-prepared' : 'withdrawal-confirmed'; } } as never;
    expect(codeOf(() => canAttemptSubmission(moving))).toBe('INVALID_INPUT');
    expect(codeOf(() => canAttemptSubmission({ ...base, extra: 1 } as never))).toBe('INVALID_INPUT');
    expect(codeOf(() => canAttemptSubmission(revoked({})))).toBe('INVALID_INPUT');
    expect(codeOf(() => reduceSettlementState(base, revoked({})))).toBe('INVALID_INPUT');
    expect(codeOf(() => reduceSettlementState(base, { get type() { return 'MARK_RECONCILED'; }, journalSynced: true } as never))).toBe('INVALID_INPUT');
    expect(reduceSettlementState(base, { type: 'MARK_RECONCILED', journalSynced: true })).toMatchObject({ phase: 'reconciled', settled: true });
  });
});

describe('error redaction', () => {
  it('EP-R25: a refused or reverted request is never marked as retryable because of digits or words in its text', () => {
    for (const message of [
      'execution reverted: 0x4290000000', 'execution reverted at block 1429077', 'user rejected the request after 15030 ms', 'denied: account 5025', 'transaction reverted, network fee kept', 'request rejected: offline signing disabled',
    ]) {
      expect(redactProviderError(new Error(message)), message).toMatchObject({ code: 'PROVIDER_REJECTED', retryable: false });
    }
    expect(redactProviderError(new Error('block 1429077 not found'))).toMatchObject({ code: 'UNKNOWN_PROVIDER_ERROR', retryable: false });
    expect(redactProviderError(new Error('HTTP 429'))).toMatchObject({ code: 'PROVIDER_RATE_LIMITED', retryable: true });
    expect(redactProviderError(new Error('HTTP 503 from upstream'))).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', retryable: true });
  });

  it('EP-R25: hostile error objects do not make the redactor throw', () => {
    const trap = new Proxy({}, { getPrototypeOf: () => { throw new Error('trap'); } });
    for (const e of [revoked({}), trap]) expect(redactProviderError(e)).toMatchObject({ code: 'UNKNOWN_PROVIDER_ERROR', retryable: false });
  });

  it('EP-R26: quoted, multi-word and bearer secrets are removed from diagnostic text', () => {
    const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident';
    const cases = [
      '{"password":"hunter2 and more","id":7}', "password = 'correct horse battery'", `mnemonic: ${words}`, `could not open wallet ${words}`,
      'Authorization: Bearer abcDEF123456.xyz', 'privateKey=hunter2abc', '"spendingKey": "hunter2abc"', `viewing_key ${'ab'.repeat(20)}`,
      '0zk1qyqqqhunter2qqqqqqqqqqqq', 'seed phrase: correct horse battery staple',
    ];
    for (const c of cases) {
      expect(redactSensitiveText(c), c).not.toMatch(/hunter2|horse|battery|abandon|accident|abcDEF|abab/);
    }
    expect(redactSensitiveText('engine offline')).toBe('engine offline');
    expect(redactSensitiveText('mock indexer is offline')).toBe('mock indexer is offline');
  });

  it('EP-R26: huge input is cut before it is searched, without leaving a partial secret', () => {
    const huge = `${'x '.repeat(2_000)}token=${'s3cr3t'.repeat(200_000)}`;
    const t0 = performance.now();
    expect(redactSensitiveText(huge)).not.toContain('s3cr3t');
    expect(performance.now() - t0).toBeLessThan(500);
    expect(redactSensitiveText(`${' '.repeat(4_090)}s3cr3tvalue`)).toBe('');
  });
});
