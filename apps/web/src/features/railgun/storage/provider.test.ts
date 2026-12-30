// The RAILGUN provider of the merged package (its own test harness, fake engine and chain) on a real vault.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SettlementError, createIntent } from '@ghostpay/settlement-provider';
import { DEPOSITOR, type FakeChain, type Harness, NOW, PAYER_0ZK, TOKEN, authorizeReviewed, harness } from '../../../../../../packages/settlement-railgun/src/testkit.testutil';
import { type AppVault, createVault, openVault } from './index';
import { FakeIndexedDb, dump, installLocalStorage } from './storage.testutil';

const PASS = 'correct horse battery';
let idb: FakeIndexedDb;
beforeEach(() => { idb = new FakeIndexedDb().install(); installLocalStorage(); });
afterEach(() => { vi.unstubAllGlobals(); });

const on = async (v: AppVault, chain?: FakeChain): Promise<Harness> =>
  harness({ over: { journal: v.journal, seal: v.seal, open: v.open, contentKeySecret: await v.contentKeySecret() }, ...(chain === undefined ? {} : { chain }) });
const deposit = createIntent({
  providerId: 'railgun-v2', operation: 'deposit', submission: 'self-submission', chainId: 31337, asset: TOKEN, amount: 1_000_000n, recipient: PAYER_0ZK, createdAt: NOW, expiresAt: NOW + 600,
});
const code = async (f: () => Promise<unknown>): Promise<string> => {
  try { await f(); } catch (e) { if (e instanceof SettlementError) return e.code; throw e; }
  return 'NO_ERROR';
};

describe('RAILGUN provider on the vault', () => {
  it('RT-S10: an authorized payment is known after a reload, with its evidence, and cannot be authorized twice', async () => {
    let v = await createVault(PASS);
    const first = await on(v);
    const sent = await authorizeReviewed(first, deposit, { from: DEPOSITOR });
    v.lock();
    expect(dump(idb.raw('ghostpay-railgun'))).not.toContain(sent.intentDigest.slice(7));
    v = await openVault(PASS);
    const second = await on(v, first.chain);
    const bindings = await second.provider.recoveryBindings();
    expect(bindings.unreadable).toEqual([]);
    expect(bindings.intents).toHaveLength(1);
    expect(bindings.intents[0]).toMatchObject({ intentDigest: sent.intentDigest, state: 'submitted', everSubmitted: true });
    expect(bindings.intents[0]?.npk).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await code(() => authorizeReviewed(second, deposit, { from: DEPOSITOR }))).toBe('DUPLICATE_AUTHORIZATION');
  });

  it('RT-S09: authorize refuses when the vault is full, whichever journal write fails, and no transaction leaves it', async () => {
    for (const failing of [1, 2]) {
      idb = new FakeIndexedDb().install();
      const v = await createVault(PASS);
      const h = await on(v);
      let commits = 0;
      idb.onCommit = () => { if (++commits === failing) throw new DOMException('full', 'QuotaExceededError'); };
      expect(await code(() => authorizeReviewed(h, deposit, { from: DEPOSITOR }))).toBe('JOURNAL_UNAVAILABLE');
      expect(commits).toBe(failing);
      expect(v.failed()).toBe('quota');
      expect((await v.journal.list()).map((r) => r.state)).toEqual(failing === 1 ? [] : ['authorized']);
    }
  });

  it('a locked vault is reported as such: nothing is exported as unreadable', async () => {
    const v = await createVault(PASS);
    const h = await on(v);
    await authorizeReviewed(h, deposit, { from: DEPOSITOR });
    v.lock();
    expect(await code(() => h.provider.recoveryBindings())).toBe('JOURNAL_UNAVAILABLE');
    expect(await code(() => authorizeReviewed(h, deposit, { from: DEPOSITOR }))).toBe('JOURNAL_UNAVAILABLE');
  });
});
