import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOW, PAYER_0ZK } from '../../../../../../packages/settlement-railgun/src/testkit.testutil';
import { NEVER, Refusal } from '../../../../../../packages/settlement-railgun/src/runtime/fake-runtime.testutil';
import { RAILGUN_RECOVERY_REQUIREMENTS, RAILGUN_REQUIREMENT_IDS, decodeInventory, runtimeSupportView } from '@ghostpay/settlement-railgun';
import { rawLocalConfig } from '../config/config.testutil';
import type { RailgunController } from '../contract';
import { RailgunVaultError } from '../storage';
import { FILE_PASS, OK, OTHER_WORDS, PASS, WORDS, at, idle, ready, reload, rig, setUp, tearDown, until, type Rig } from './flow.testutil';

const APP_DB = 'ghostpay-railgun';
const ANCHOR = 'ghostpay.railgun.anchor';
beforeEach(setUp);
afterEach(tearDown);
const start = (r: Rig, over?: Parameters<Rig['open']>[0]): Promise<RailgunController> => r.open(over);
const phase = (c: RailgunController) => c.getSnapshot().phase;
const ok = OK;
const refusedInput = (code: string) => ({ ok: false, why: 'input', code });

describe('start checks', () => {
  it('leads to no-vault and names the provider and the assets', async () => {
    const r = await rig();
    const c = await start(r);
    expect(phase(c)).toEqual({ k: 'no-vault', error: null });
    expect(c.getSnapshot()).toMatchObject({ busy: null, error: null, runtime: 'stopped', wallet: null, recovery: null, activity: [], assets: [{ symbol: 'TST' }], sepolia: { status: 'idle' } });
    expect(c.getSnapshot().providers).toMatchObject([{ id: 'railgun-v2', selectable: true }]);
    expect(r.runtime.workers).toHaveLength(0);
  });

  it('stops at the first gate that is closed, and recheck asks again', async () => {
    const r = await rig();
    const why = async (over: Parameters<Rig['open']>[0]): Promise<unknown> => phase(await start(r, over));
    const host = r.deps.host;
    expect(await why({ host: { ...host, runtimePin: undefined } })).toEqual({ k: 'unavailable', why: 'no-runtime' });
    expect(await why({ host: { ...host, runtimePin: 'ab'.repeat(32) } })).toEqual({ k: 'unavailable', why: 'runtime-mismatch' });
    const asked: string[] = [];
    expect(await why({ host: { ...host, hostname: 'ghostpay.example', fetch: (path, init) => { asked.push(path); return host.fetch(path, init); } } })).toEqual({ k: 'unavailable', why: 'no-config' });
    expect(asked.filter((p) => p.includes('railgun-local'))).toEqual([]);
    r.config = await rawLocalConfig({ chainId: 11155111 });
    expect(await why({})).toEqual({ k: 'unavailable', why: 'config-invalid' });
    r.config = await rawLocalConfig();
    r.config.approval['expiresAt'] = NOW - 1;
    const c = await start(r);
    expect(phase(c)).toEqual({ k: 'unavailable', why: 'not-approved' });
    expect(c.getSnapshot().providers).toMatchObject([{ id: 'railgun-v2', selectable: false }]);
    expect(await c.createWallet(PASS)).toEqual({ ok: false, why: 'not-allowed' });
    r.config = await rawLocalConfig();
    expect(await c.recheck()).toEqual(ok);
    expect(phase(c).k).toBe('no-vault');
  });

  it('ASM-1 says that the provider is switched off while no approval was read, and names the approval only after it was', async () => {
    const r = await rig();
    const reason = (c: RailgunController): string | undefined => c.getSnapshot().providers[0]?.why.summary;
    const early = await start(r, { host: { ...r.deps.host, runtimePin: undefined } });
    expect(phase(early)).toEqual({ k: 'unavailable', why: 'no-runtime' });
    expect(early.getSnapshot().providers).toMatchObject([{ id: 'railgun-v2', selectable: false }]);
    expect(reason(early)).toMatch(/switched off by default/);
    r.config = await rawLocalConfig();
    r.config.approval['expiresAt'] = NOW - 1;
    const late = await start(r);
    expect(phase(late)).toEqual({ k: 'unavailable', why: 'not-approved' });
    expect(reason(late)).toMatch(/approval record/);
  });

  it('says what the browser lacks: a feature, storage, or the lock that another tab holds', async () => {
    const r = await rig();
    const view = runtimeSupportView(['webassembly'], { bigint: true, 'crypto-random': true, 'crypto-subtle': true, webassembly: false, 'web-worker': true, 'shared-array-buffer': false, 'cross-origin-isolated': false, indexeddb: true }, { probe: 'active' });
    expect(phase(await start(r, { host: { ...r.deps.host, probe: () => Promise.resolve(view) } }))).toEqual({ k: 'unsupported', view });
    const gone = (): never => { throw new RailgunVaultError('unavailable'); };
    expect(phase(await start(r, { storage: { ...r.deps.storage, vaultExists: () => Promise.resolve().then(gone) } }))).toEqual({ k: 'unavailable', why: 'no-storage' });
    expect(phase(await start(r, { storage: { ...r.deps.storage, withTabLock: () => Promise.resolve().then(gone) } }))).toEqual({ k: 'unavailable', why: 'no-storage' });
    const first = await start(r);
    const second = await start(r);
    expect(phase(second)).toEqual({ k: 'elsewhere' });
    await first.dispose();
    expect(await second.recheck()).toEqual(ok);
    expect(phase(second).k).toBe('no-vault');
  });
});

describe('a new wallet', () => {
  it('shows the words, asks for them again and only then shows the address', async () => {
    const r = await rig();
    const c = await start(r);
    const seen: string[] = [];
    let calls = 0;
    c.subscribe(() => { calls += 1; seen.push(phase(c).k); });
    const making = c.createWallet(PASS);
    expect(phase(c)).toEqual({ k: 'unlocking', doing: 'create' });
    expect(calls).toBe(0); // never inside an action call
    expect(c.getSnapshot().busy).toBe('createWallet');
    expect(await c.createWallet(PASS)).toEqual({ ok: false, why: 'not-allowed' });
    expect(await making).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'seed-show' });
    expect(c.getSnapshot()).toMatchObject({ busy: null, wallet: null, recovery: null, runtime: 'ready' });
    const words = c.revealSeed();
    expect(words?.join(' ')).toBe(WORDS);
    expect(c.revealSeed()).not.toBe(words);
    expect(c.seedWritten()).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'seed-confirm', purpose: 'first', attemptsLeft: 5, canShowAgain: true });
    expect(c.revealSeed()).toBeNull();
    expect(c.showSeedAgain()).toEqual(ok);
    expect(c.revealSeed()).toHaveLength(12);
    c.seedWritten();
    expect(await c.confirmSeed(`  ${WORDS.toUpperCase().replaceAll(' ', '\n ')} `)).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'ready' });
    await idle(c);
    const s = c.getSnapshot();
    expect(s.wallet).toMatchObject({ address: PAYER_0ZK, asOfBlock: 1000, refreshing: false, storage: 'ok', blocks: { deposit: null, 'private-transfer': null, withdrawal: null }, canRequest: true });
    expect(s.wallet?.balances).toMatchObject([{ asset: { symbol: 'TST' } }]);
    expect(s.wallet?.balances[0]?.lines.map((l) => l.bucket)).toEqual(['Spendable', 'ShieldPending', 'ProofSubmitted', 'MissingInternalPOI', 'MissingExternalPOI', 'ShieldBlocked', 'Spent']);
    expect(s.recovery).toMatchObject({ backup: { status: 'current' }, file: { exportedSequence: null, behind: true }, local: { status: 'consistent' }, report: null, loss: null, checklist: { canSpend: true } });
    expect(JSON.stringify(s)).not.toContain('abandon ab');
    expect(Object.isFrozen(s) && Object.isFrozen(s.wallet?.balances[0]?.lines)).toBe(true);
    expect(c.getSnapshot()).toBe(s);
    expect(new Set(seen)).toEqual(new Set(['unlocking', 'seed-show', 'seed-confirm', 'ready']));
  });

  it('takes 5 wrong tries in one unlock and then locks; text that cannot be 12 words costs nothing', async () => {
    const r = await rig();
    const c = await start(r);
    await c.createWallet(PASS);
    c.seedWritten();
    for (const text of ['', 'abandon', `${WORDS} about`, WORDS.replace('about', 'ab0ut')]) expect(await c.confirmSeed(text)).toEqual({ ok: false, why: 'input', code: 'words-malformed' });
    const wrong = { ok: false, why: 'input', code: 'words-wrong' };
    expect(await c.confirmSeed(OTHER_WORDS)).toEqual(wrong);
    expect(phase(c)).toMatchObject({ k: 'seed-confirm', attemptsLeft: 4 });
    expect(await c.confirmSeed('about '.repeat(12))).toEqual(wrong); // no valid phrase at all
    c.showSeedAgain();
    c.seedWritten();
    expect(phase(c)).toMatchObject({ attemptsLeft: 3 }); // looking at them again gives no new tries
    await c.confirmSeed(OTHER_WORDS);
    await c.confirmSeed(OTHER_WORDS);
    expect(await c.confirmSeed(OTHER_WORDS)).toEqual(wrong);
    expect(phase(c)).toEqual({ k: 'locked', error: 'too-many-word-attempts' });
    expect(r.runtime.worker.terminated).toBe(true);
    // The words are gone for good, but the user may still have them on paper.
    expect(await c.unlock(PASS)).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'seed-confirm', purpose: 'first', attemptsLeft: 5, canShowAgain: false });
    expect(c.showSeedAgain()).toEqual({ ok: false, why: 'not-allowed' });
    expect(c.getSnapshot().wallet).toBeNull();
    expect(await c.confirmSeed(WORDS)).toEqual(ok);
    expect(phase(c).k).toBe('ready');
  });

  it('a failed start costs no try, and the error is shown', async () => {
    let broken = false;
    const r = await rig({ on: { 'wallet.derive': () => { if (broken) throw new Refusal('store-write'); return { address: PAYER_0ZK }; } } });
    const c = await start(r);
    await c.createWallet(PASS);
    c.seedWritten();
    broken = true;
    expect(await c.confirmSeed(WORDS)).toMatchObject({ ok: false, why: 'error', view: { reason: 'WALLET_UNAVAILABLE' } });
    expect(phase(c)).toMatchObject({ k: 'seed-confirm', attemptsLeft: 5 });
    expect(c.getSnapshot().error).toMatchObject({ reason: 'WALLET_UNAVAILABLE' });
    broken = false;
    expect(await c.confirmSeed(WORDS)).toEqual(ok);
    expect(c.getSnapshot().error).toBeNull();
  });

  it('V3-ASM-F5: the recovery checklist is about this app: 12 words, an encrypted store, and no key that nobody can see', async () => {
    const { c } = await ready();
    const items = c.getSnapshot().recovery?.checklist.items ?? [];
    const text = items.map((i) => i.title).join('\n');
    expect(items.map((i) => i.id)).toEqual(Object.values(RAILGUN_REQUIREMENT_IDS).filter((id) => id !== RAILGUN_REQUIREMENT_IDS.engineKey));
    expect(text).not.toMatch(/32-byte|unencrypted|24 words|BIP39|passphrase if|restore spending|quick-sync|engine 9/i);
    expect(items.find((i) => i.id === RAILGUN_REQUIREMENT_IDS.seed)?.title).toMatch(/12 recovery words/);
    // The same items are required as in the settlement package.
    expect(items.map((i) => [i.id, i.mandatory])).toEqual(RAILGUN_RECOVERY_REQUIREMENTS.filter((q) => q.id !== RAILGUN_REQUIREMENT_IDS.engineKey).map((q) => [q.id, q.mandatory]));
  });

  it('leaves nothing behind when it cannot be made', async () => {
    const r = await rig({ on: { 'wallet.create': () => { throw new Refusal('store-full'); } } });
    const c = await start(r);
    expect(await c.createWallet('short')).toEqual({ ok: false, why: 'vault', code: 'weak-passphrase' });
    expect(phase(c)).toEqual({ k: 'no-vault', error: 'weak-passphrase' });
    expect(await c.createWallet(PASS)).toMatchObject({ ok: false, why: 'error', view: { reason: 'WALLET_UNAVAILABLE' } });
    expect(phase(c)).toEqual({ k: 'no-vault', error: null });
    expect(await r.deps.storage.vaultExists()).toBe(false);
    expect(r.runtime.worker.terminated).toBe(true);
  });

  it.each([
    ['a link', 'visit https example.invalid to get your twelve words back right now please'],
    ['one space', ' '], ['nothing', ''],
    ['a text that turns the direction', `\u202E${WORDS}`], ['a word that is not plain', `t\u0435st${WORDS.slice(4)}`],
    ['11 words', WORDS.split(' ').slice(1).join(' ')], ['13 words', `${WORDS} test`],
    ['upper case', WORDS.toUpperCase()], ['two spaces', WORDS.replace(' ', '  ')], ['a space at the end', `${WORDS} `], ['a line break', WORDS.replace(' ', '\n')],
  ])('W4-RUNTIME-02: words from the runtime that are not 12 plain words make no wallet: %s', async (_, text) => {
    const r: Rig = await rig({ on: { 'wallet.create': () => { r.engine.address = PAYER_0ZK; return { address: PAYER_0ZK, mnemonic: new TextEncoder().encode(text).buffer }; } } });
    let kept: Uint8Array | null = null;
    const { createClient } = r.deps.runtime;
    const c = await r.open({ runtime: { ...r.deps.runtime, createClient: (o) => {
      const x = createClient(o);
      return { ...x, wallet: { ...x.wallet, create: async (...a: Parameters<typeof x.wallet.create>) => { const made = await x.wallet.create(...a); kept = made.mnemonic; return made; } } };
    } } });
    expect(await c.createWallet(PASS)).toMatchObject({ ok: false, why: 'error', view: { reason: 'WALLET_UNAVAILABLE' } });
    expect(phase(c)).toEqual({ k: 'no-vault', error: null });
    expect(c.revealSeed()).toBeNull();
    expect(await r.deps.storage.vaultExists()).toBe(false);
    expect(r.engine.address).toBeNull();
    expect([...(kept ?? new Uint8Array())].every((b) => b === 0)).toBe(true);
  });

  it('a lost reply to create leads to wallet-unseen, where only the wipe goes on', async () => {
    const r: Rig = await rig({ on: { 'wallet.create': () => { r.engine.address = PAYER_0ZK; return NEVER; } } });
    const c = await start(r);
    const making = c.createWallet(PASS);
    await until(() => r.engine.address !== null);
    c.lock();
    expect(await making).toEqual({ ok: false, why: 'locked' });
    expect(phase(c)).toEqual({ k: 'locked', error: null });
    expect(await c.unlock(PASS)).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'needs-recovery', why: 'wallet-unseen' });
    expect(c.getSnapshot().wallet).toBeNull();
    expect(await c.restore({ kind: 'again', words: WORDS })).toEqual({ ok: false, why: 'not-allowed' });
    expect(await c.wipeAll({ understood: true })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'no-vault', error: null });
    expect(r.engine.address).toBeNull();
  });
});

describe('V3-ASM-F2: a restore that was stopped is not called a new wallet', () => {
  /** What happens in a restore, in order: writes of documents and calls of the runtime. `stop` is called at each one, before it is done. */
  async function watched(stop: (step: string) => void): Promise<Rig> {
    vi.restoreAllMocks(); // the rig before this one has put its spies in
    const x: { r?: Rig } = {};
    const own = (step: string, answer: (r: Rig) => unknown) => () => { stop(step); return answer(x.r as Rig); };
    const r = x.r = await rig({ on: {
      'wallet.derive': own('derive', () => ({ address: PAYER_0ZK })),
      'wallet.import': own('import', (q) => { q.engine.address = PAYER_0ZK; return { address: PAYER_0ZK }; }),
      'restore.scan': own('scan', (q) => { q.engine.scanned = Number(q.chain.block); return { scannedToBlock: q.engine.scanned }; }),
    } });
    r.tap.put = (key) => { stop(`put ${key}`); };
    return r;
  }
  async function backupFile(): Promise<{ readonly text: string; readonly passphrase: string }> {
    const { c } = await ready();
    const file = await c.exportBackup(FILE_PASS);
    if (!file.ok) throw new Error('no file');
    await c.dispose();
    return { text: file.value.text, passphrase: FILE_PASS };
  }

  it.each(['words', 'file'] as const)('with %s: a lock at every step leads to a phase that says so, and the restore can be done again', async (kind) => {
    const file = await backupFile();
    const input = kind === 'words' ? { kind, words: WORDS, passphrase: PASS } : { kind, words: WORDS, passphrase: PASS, file };
    const steps: string[] = [];
    const whole = await watched((s) => { steps.push(s); });
    const first = await start(whole);
    expect(await first.restore(input)).toEqual(ok);
    const end = phase(first);
    expect(steps).toEqual(expect.arrayContaining(['put origin', 'derive', 'put profile', 'import', 'scan']));
    await first.dispose();

    const seen: string[] = [];
    for (let n = 0; n < steps.length; n += 1) {
      const x: { c?: RailgunController } = {};
      let at = 0;
      const r = await watched(() => { if (at === n) x.c?.lock(); at += 1; });
      const c = x.c = await start(r);
      const where = `step ${String(n)}: ${steps[n] ?? ''}`;
      expect(await c.restore(input), where).toMatchObject({ ok: false });
      at = steps.length + 1; // no more locks
      if (phase(c).k === 'locked') expect(await c.unlock(PASS), where).toEqual(ok);
      const p = phase(c);
      seen.push(p.k === 'needs-recovery' ? p.why : p.k);
      if (p.k === 'needs-recovery') expect(p.why, where).not.toBe('wallet-unseen');
      if (p.k === 'needs-recovery' && p.why === 'import-unfinished') {
        expect(await c.restore({ kind: 'again', words: WORDS }), where).toEqual({ ok: false, why: 'not-allowed' });
        expect(await c.wipeAll({ understood: true }), where).toEqual(ok);
      }
      expect(phase(c).k, where).not.toBe('seed-confirm'); // its text says that nobody saw the address
      vi.setSystemTime(Date.now() + 301_000); // the end of the lease of a restore that was cut off
      expect(await c.restore(phase(c).k === 'no-vault' ? input : { kind: 'again', words: WORDS }), where).toEqual(ok);
      expect(phase(c), where).toEqual(end);
      expect(c.getSnapshot().wallet?.address, where).toBe(PAYER_0ZK);
      await c.dispose();
    }
    expect(seen).toContain('import-unfinished');
  });

  it('says of a wallet that was made here that nobody can have paid, and of nothing else', async () => {
    // A vault without the note of its start: it can be either, so it gets the careful text.
    const r = await rig({ on: { 'wallet.create': () => NEVER } });
    r.tap.put = (key) => { if (key === 'origin') x.c?.lock(); };
    const x: { c?: RailgunController } = {};
    const c = x.c = await start(r);
    expect(await c.createWallet(PASS)).toMatchObject({ ok: false });
    r.tap.put = () => undefined;
    expect(await c.unlock(PASS)).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'needs-recovery', why: 'import-unfinished' });
  });

  it('a profile that this version cannot read is damaged data, not an unseen wallet', async () => {
    const { r, c } = await ready();
    await r.vault?.docs.put('profile', new TextEncoder().encode('{"v":2}'));
    const d = await reload(r, c);
    expect(await d.unlock(PASS)).toEqual({ ok: false, why: 'vault', code: 'corrupt' });
    expect(phase(d)).toEqual({ k: 'locked', error: 'corrupt' });
  });
});

describe('W4-PEOPLE-05: a note about the backup that this version cannot read', () => {
  const V2 = new TextEncoder().encode('{"v":2}');
  it('asks for the words again and never as for a new wallet; sending stays closed until they are typed', async () => {
    const { r, c } = await ready();
    await r.vault?.docs.put('backup-confirmation', V2);
    const d = await reload(r, c);
    expect(await d.unlock(PASS)).toEqual(ok);
    expect(phase(d)).toMatchObject({ k: 'seed-confirm', purpose: 'recheck', canShowAgain: false });
    expect(d.back()).toEqual(ok);
    await idle(d);
    expect(d.getSnapshot().wallet?.blocks).toEqual({ deposit: null, 'private-transfer': 'backup-not-current', withdrawal: 'backup-not-current' });
    expect(d.recheckBackup()).toEqual(ok);
    expect(await d.confirmSeed(WORDS)).toEqual(ok);
    expect(d.getSnapshot().wallet?.blocks).toEqual({ deposit: null, 'private-transfer': null, withdrawal: null });
    const e = await reload(r, d);
    expect(await e.unlock(PASS)).toEqual(ok);
    expect(phase(e)).toEqual({ k: 'ready' });
  });

  it('is the same for a wallet that came from a restore', async () => {
    const r = await rig({ policy: { allowAcceptedJournalLoss: true } });
    const c = await start(r);
    expect(await c.restore({ kind: 'words', words: WORDS, passphrase: PASS })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'loss-review' });
    r.chain.block = 1012n;
    vi.setSystemTime(Date.now() + 60_000);
    await r.advance(15_000);
    await until(() => c.getSnapshot().recovery?.loss?.review.allowed === true);
    expect(await c.acceptLoss({ words: WORDS, consent: { journalLossAcknowledged: true } })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'ready' });
    await r.vault?.docs.put('backup-confirmation', V2);
    const d = await reload(r, c);
    expect(await d.unlock(PASS)).toEqual(ok);
    expect(phase(d)).toMatchObject({ k: 'seed-confirm', purpose: 'recheck' });
    expect(d.getSnapshot().wallet?.blocks['private-transfer']).toBe('backup-not-current');
  });
});

describe('unlock', () => {
  it('opens the same wallet after a reload, with the inventory it left', async () => {
    const { r, c } = await ready();
    const sequence = c.getSnapshot().recovery?.file.currentSequence;
    const d = await reload(r, c);
    expect(phase(d)).toEqual({ k: 'locked', error: null });
    expect(await d.unlock('another passphrase')).toEqual({ ok: false, why: 'vault', code: 'wrong-passphrase' });
    expect(phase(d)).toEqual({ k: 'locked', error: 'wrong-passphrase' });
    expect(await d.unlock(PASS)).toEqual(ok);
    expect(phase(d)).toEqual({ k: 'ready' });
    await idle(d);
    expect(d.getSnapshot().wallet?.address).toBe(PAYER_0ZK);
    expect(d.getSnapshot().recovery?.file.currentSequence).toBe(sequence);
    expect(r.runtime.worker.ops()).toContain('wallet.load');
  });

  it('MRG-1: one checksum that the browser did not finish asks for no restore: a restore would leave the wallet for viewing only', async () => {
    const { r, c } = await ready();
    const d = await reload(r, c);
    const real = crypto.subtle.digest.bind(crypto.subtle);
    let failed = 0;
    const digest = vi.spyOn(crypto.subtle, 'digest').mockImplementation((alg, data) => {
      const inventory = failed === 0 && new TextDecoder().decode(data).includes('"journalCoverage"');
      return inventory ? (failed++, Promise.reject(new DOMException('stopped', 'AbortError'))) : real(alg, data);
    });
    expect(await d.unlock(PASS)).toEqual({ ok: false, why: 'vault', code: 'unavailable' });
    expect(failed).toBe(1);
    expect(phase(d)).toEqual({ k: 'locked', error: 'unavailable' });
    digest.mockRestore();
    expect(await d.unlock(PASS)).toEqual(ok);
    expect(phase(d)).toEqual({ k: 'ready' });
    await idle(d);
    expect(d.getSnapshot().recovery?.viewOnly).toBe(false);
    expect(d.getSnapshot().wallet?.blocks).toEqual({ deposit: null, 'private-transfer': null, withdrawal: null });
  });

  it('names what is wrong with the stores, and no operation is possible then', async () => {
    const { r, c } = await ready();
    const old = r.idb.snapshot(APP_DB);
    await c.exportBackup(FILE_PASS); // one more generation of the vault
    let d = await reload(r, c);
    const why = async (): Promise<unknown> => { await d.unlock(PASS); const p = phase(d); d = await reload(r, d); return p; };
    const address = r.engine.address;
    r.engine.address = null;
    expect(await why()).toEqual({ k: 'needs-recovery', why: 'engine-empty' });
    r.engine.address = address;
    r.engine.corrupt = true;
    expect(await why()).toEqual({ k: 'needs-recovery', why: 'engine-corrupt' });
    r.engine.corrupt = false;
    const anchor = localStorage.getItem(ANCHOR);
    localStorage.removeItem(ANCHOR);
    expect(await why()).toEqual({ k: 'needs-recovery', why: 'anchor-missing' });
    localStorage.setItem(ANCHOR, anchor ?? '');
    r.idb.restore(APP_DB, old);
    await d.unlock(PASS);
    expect(phase(d)).toEqual({ k: 'needs-recovery', why: 'rolled-back' });
    expect(d.getSnapshot().wallet).toMatchObject({ address: PAYER_0ZK, blocks: { deposit: 'journal-lost', 'private-transfer': 'journal-lost', withdrawal: 'journal-lost' }, canRequest: false });
    expect(d.continueViewOnly()).toEqual({ ok: false, why: 'not-allowed' });
  });

  it('a runtime that does not start locks again and says so', async () => {
    const { r, c } = await ready();
    const d = await reload(r, c);
    const start = r.runtime.start;
    Object.assign(r.deps.runtime, { start: () => Promise.reject(new Error('no frame')) });
    const e = await reload(r, d);
    expect(await e.unlock(PASS)).toMatchObject({ ok: false, why: 'error', view: { reason: 'WALLET_UNAVAILABLE' } });
    expect(phase(e)).toEqual({ k: 'locked', error: 'runtime-stopped' });
    Object.assign(r.deps.runtime, { start });
    const f = await reload(r, e);
    expect(await f.unlock(PASS)).toEqual(ok);
  });

  it('V3-FLOW-8: a database that is lost right after the vault opened locks again and says why', async () => {
    const { r, c } = await ready();
    let d = c;
    const real = r.deps.storage.openVault;
    for (const [code, open] of [
      ['unavailable', async (p: string) => { const v = await real(p); r.idb.loseConnections(APP_DB); return v; }],
      ['corrupt', async (p: string) => { const v = await real(p); return { ...v, docs: { ...v.docs, get: () => Promise.reject(new RailgunVaultError('corrupt')) } }; }],
    ] as const) {
      d = await reload(r, d);
      Object.assign(r.deps.storage, { openVault: open });
      expect(await d.unlock(PASS)).toEqual({ ok: false, why: 'vault', code });
      expect(phase(d)).toEqual({ k: 'locked', error: code });
      expect(d.getSnapshot()).toMatchObject({ busy: null, runtime: 'stopped', wallet: null });
      Object.assign(r.deps.storage, { openVault: real });
      expect(await d.unlock(PASS)).toEqual(OK);
      await idle(d);
      expect(phase(d)).toEqual({ k: 'ready' });
    }
  });

  it('waits until the runtime of the last session is gone', async () => {
    let gone: (() => void) | null = null;
    const { r, c } = await ready();
    const real = r.runtime.start;
    Object.assign(r.deps.runtime, { start: async () => { const i = await real(); return { ...i, terminate: async () => { await i.terminate(); await new Promise<void>((done) => { gone = done; }); } }; } });
    const d = await reload(r, c);
    await d.unlock(PASS);
    await idle(d);
    const workers = r.runtime.workers.length;
    d.lock();
    const again = d.unlock(PASS);
    await until(() => gone !== null);
    await new Promise((done) => { setTimeout(done, 20); });
    expect(r.runtime.workers).toHaveLength(workers);
    (gone as (() => void) | null)?.();
    gone = null;
    expect(await again).toEqual(ok);
    expect(r.runtime.workers).toHaveLength(workers + 1);
    await idle(d);
    const bye = d.dispose();
    await until(() => gone !== null);
    (gone as (() => void) | null)?.();
    await bye;
  });
});

describe('RT-F02, T17: lock', () => {
  it('settles the running action, drops everything from the vault and ends the worker, also when the scan runs', async () => {
    const { r, c } = await ready({ on: {} });
    const refreshing = c.refreshBalances();
    c.lock();
    const s = c.getSnapshot();
    expect(s.phase).toEqual({ k: 'locked', error: null });
    expect(s).toMatchObject({ busy: null, wallet: null, recovery: null, activity: [], compose: null, payment: null, error: null, publicWallet: { status: 'none' } });
    expect(await refreshing).toEqual({ ok: false, why: 'locked' });
    await until(() => r.runtime.worker.terminated);
    expect(c.getSnapshot()).toBe(s);
    c.lock();
    expect(c.getSnapshot()).toBe(s);
  });

  it('V3-FLOW-12: a lock overwrites the words of a new wallet', async () => {
    const r = await rig();
    let kept: Uint8Array | null = null;
    const { createClient } = r.deps.runtime;
    const c = await r.open({ runtime: { ...r.deps.runtime, createClient: (o) => {
      const x = createClient(o);
      return { ...x, wallet: { ...x.wallet, create: async (...a: Parameters<typeof x.wallet.create>) => { const made = await x.wallet.create(...a); kept = made.mnemonic; return made; } } };
    } } });
    expect(await c.createWallet(PASS)).toEqual(OK);
    expect(new TextDecoder().decode(kept ?? new Uint8Array())).toBe(WORDS);
    expect(c.revealSeed()).toHaveLength(12);
    c.lock();
    expect(kept).toEqual(new Uint8Array(WORDS.length));
    expect(c.revealSeed()).toBeNull();
  });

  it('W4-KEYS-3: no copy of the key of the runtime store stays in the page', async () => {
    const { r, c } = await ready();
    const given: Uint8Array[] = [];
    const { createClient } = r.deps.runtime;
    const { openVault } = r.deps.storage;
    // The vault gives its own bytes. What the runtime gets has to be the same bytes, or they stay here.
    Object.assign(r.deps.storage, { openVault: async (p: string) => {
      const v = await openVault(p);
      return { ...v, get freshness() { return v.freshness; }, engineStoreKey: async () => { const key = await v.engineStoreKey(); given.push(key); return key; } };
    } });
    const d = await (await c.dispose(), r.open({ runtime: { ...r.deps.runtime, createClient } }));
    expect(await d.unlock(PASS)).toEqual(ok);
    await idle(d);
    d.lock();
    await until(() => r.runtime.worker.terminated);
    expect(given.length).toBeGreaterThan(0);
    for (const key of given) expect(key.byteLength, 'moved to the worker').toBe(0);
  });

  it('changes nothing in a phase without an open vault', async () => {
    const r = await rig();
    const c = await start(r);
    const s = c.getSnapshot();
    c.lock();
    expect(c.getSnapshot()).toBe(s);
  });

  it('the loss of the tab lock locks, and the next unlock asks for the lock again', async () => {
    const { r, c } = await ready();
    r.locks.steal('ghostpay.railgun.v1.app');
    await at(c, 'locked');
    expect(phase(c)).toEqual({ k: 'locked', error: 'tab-lock-lost' });
    r.locks.held.add('ghostpay.railgun.v1.app');
    expect(await c.unlock(PASS)).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'elsewhere' });
    r.locks.held.delete('ghostpay.railgun.v1.app');
    await c.recheck();
    expect(phase(c)).toEqual({ k: 'locked', error: null });
    expect(await c.unlock(PASS)).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'ready' });
  });

  it('a runtime that fails by itself ends the session', async () => {
    const { r, c } = await ready();
    r.runtime.worker.send({ nonsense: true });
    await at(c, 'failed');
    expect(c.getSnapshot()).toMatchObject({ runtime: 'failed', wallet: null, recovery: null, error: { reason: 'WALLET_UNAVAILABLE' } });
    expect(c.back()).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'locked', error: 'runtime-stopped' });
    expect(await c.unlock(PASS)).toEqual(ok);
  });

  it('V3-FLOW-7: a database that the browser took away locks the wallet, and the next unlock opens it again', async () => {
    const { r, c } = await ready();
    const phases: string[] = [];
    c.subscribe(() => { const s = c.getSnapshot(); phases.push(`${s.phase.k} ${s.wallet?.storage ?? '-'}`); });
    r.idb.loseConnections(APP_DB);
    await r.advance(2_000);
    expect(phase(c)).toEqual({ k: 'locked', error: 'unavailable' });
    expect(c.getSnapshot()).toMatchObject({ wallet: null, runtime: 'stopped', error: null });
    expect(await c.unlock(PASS)).toEqual(OK);
    await idle(c);
    expect(c.getSnapshot()).toMatchObject({ phase: { k: 'ready' }, wallet: { storage: 'ok', blocks: { deposit: null } } });
    expect(phases).not.toContain('ready write-failed');
  });

  it('V3-FLOW-7: an action or a look at the page finds the lost database at once', async () => {
    const { r, c } = await ready();
    r.idb.loseConnections(APP_DB);
    expect(await c.exportBackup(FILE_PASS)).toEqual({ ok: false, why: 'vault', code: 'unavailable' });
    expect(phase(c)).toEqual({ k: 'locked', error: 'unavailable' });
    await c.unlock(PASS);
    await idle(c);
    r.idb.loseConnections(APP_DB);
    await r.turn(true);
    expect(phase(c)).toEqual({ k: 'locked', error: 'unavailable' });
    await c.unlock(PASS);
    await idle(c);
    r.idb.loseConnections(APP_DB);
    expect(c.startCompose('deposit')).toEqual(refusedInput('operation-blocked'));
    await until(() => phase(c).k === 'locked');
  });

  it('V3-FLOW-7: somebody else wrote to the database: locked, with that reason. A full one stays open for reading', async () => {
    const { r, c } = await ready();
    Object.assign(r.vault as object, { failed: () => 'quota' });
    await c.refreshBalances();
    await r.advance(2_000);
    expect(c.getSnapshot()).toMatchObject({ phase: { k: 'ready' }, wallet: { storage: 'quota' } });
    Object.assign(r.vault as object, { failed: () => 'conflict' });
    await r.advance(2_000);
    expect(phase(c)).toEqual({ k: 'locked', error: 'conflict' });
  });

  it('dispose ends everything; later calls say so', async () => {
    const { r, c } = await ready();
    await c.dispose();
    expect(r.runtime.worker.terminated).toBe(true);
    expect(r.locks.held.size).toBe(0);
    expect(await c.unlock(PASS)).toEqual({ ok: false, why: 'disposed' });
    expect(c.back()).toEqual({ ok: false, why: 'disposed' });
    expect(c.revealSeed()).toBeNull();
    c.lock();
    await c.dispose();
  });
});

describe('T18: restore', () => {
  it('again: puts the words into an empty store of the runtime and scans from the deployment block', async () => {
    const { r, c } = await ready();
    const d = await reload(r, c);
    Object.assign(r.engine, { address: null, scanned: null });
    await d.unlock(PASS);
    expect(d.getSnapshot().recovery).toMatchObject({ local: null, report: null });
    expect(await d.restore({ kind: 'words', words: WORDS, passphrase: PASS })).toEqual({ ok: false, why: 'not-allowed' });
    expect(await d.restore({ kind: 'again', words: 'two words' })).toEqual({ ok: false, why: 'input', code: 'words-malformed' });
    expect(await d.restore({ kind: 'again', words: OTHER_WORDS })).toEqual({ ok: false, why: 'input', code: 'words-wrong' });
    expect(phase(d)).toEqual({ k: 'needs-recovery', why: 'engine-empty' });
    const blocks: (number | null)[] = [];
    d.subscribe(() => { const p = phase(d); if (p.k === 'restoring') blocks.push(p.block); });
    expect(await d.restore({ kind: 'again', words: WORDS })).toEqual(ok);
    expect(phase(d)).toEqual({ k: 'ready' });
    expect(blocks).toContain(1000);
    await idle(d);
    expect(d.getSnapshot().wallet?.blocks).toEqual({ deposit: null, 'private-transfer': null, withdrawal: null });
    expect(d.getSnapshot().recovery?.report).toMatchObject({ phase: 'restored', journal: 'complete' });
    const e = await reload(r, d);
    await e.unlock(PASS);
    expect(phase(e)).toEqual({ k: 'ready' });
  });

  it('again: a damaged store of the runtime is deleted first', async () => {
    const { r, c } = await ready();
    const d = await reload(r, c);
    r.engine.corrupt = true;
    await d.unlock(PASS);
    expect(phase(d)).toEqual({ k: 'needs-recovery', why: 'engine-corrupt' });
    expect(await d.restore({ kind: 'again', words: WORDS })).toEqual(ok);
    expect(phase(d)).toEqual({ k: 'ready' });
    expect(r.engine).toMatchObject({ address: PAYER_0ZK, corrupt: false });
  });

  it('SWP-1: a healthy store that was called damaged is not deleted for words of another wallet', async () => {
    const { r, c } = await ready();
    const d = await reload(r, c);
    let left = 2;
    Object.defineProperty(r.engine, 'corrupt', { configurable: true, get: () => left > 0 && left-- > 0, set: () => undefined });
    await d.unlock(PASS);
    expect(phase(d)).toEqual({ k: 'needs-recovery', why: 'engine-corrupt' });
    expect(await d.restore({ kind: 'again', words: OTHER_WORDS })).toEqual(refusedInput('words-wrong'));
    expect(left).toBe(0);
    expect(r.engine.address).toBe(PAYER_0ZK);
    expect(r.runtime.workers.flatMap((w) => w.ops())).not.toContain('wallet.wipe');
  });

  it('LAP-1: a checksum that the browser did not finish in a restore says "try again", at every place', async () => {
    const { r, c } = await ready();
    const real = crypto.subtle.digest.bind(crypto.subtle);
    let at = 0;
    for (let hit = true; hit;) {
      at += 1;
      let n = 0;
      const digest = vi.spyOn(crypto.subtle, 'digest').mockImplementation((alg, data) => (++n === at ? Promise.reject(new DOMException('stopped', 'AbortError')) : real(alg, data)));
      const answer = await c.restore({ kind: 'again', words: WORDS });
      await idle(c);
      digest.mockRestore();
      hit = n >= at;
      expect(JSON.stringify([answer, c.getSnapshot().error]), `checksum ${String(at)}`).not.toContain('DIGEST_UNAVAILABLE');
      r.chain.block += 1n;
      vi.setSystemTime(Date.now() + 2_000); // the note of a restore that failed holds up the next one for a second
      c.lock(); // a write of the vault that failed closes it for writes until the next unlock
      await c.unlock(PASS);
      expect(await c.restore({ kind: 'again', words: WORDS }), `after checksum ${String(at)}`).toEqual(ok);
      await idle(c);
    }
    expect(at).toBeGreaterThan(20);
  });

  it('LAP-2: a loss that was accepted but not stored is not shown as accepted, and is asked again', async () => {
    const r = await rig({ policy: { allowAcceptedJournalLoss: true } });
    const c = await start(r);
    expect(await c.restore({ kind: 'words', words: WORDS, passphrase: PASS })).toEqual(ok);
    r.chain.block = 1012n;
    await r.advance(15_000);
    await until(() => c.getSnapshot().recovery?.loss?.review.allowed === true);
    const put = r.tap.put;
    r.tap.put = (key) => { if (key === 'inventory') { r.tap.put = put; throw new RailgunVaultError('unavailable'); } };
    const consent = { journalLossAcknowledged: true } as const;
    expect(await c.acceptLoss({ words: WORDS, consent })).toEqual({ ok: false, why: 'vault', code: 'unavailable' });
    expect(phase(c)).toEqual({ k: 'needs-recovery', why: 'restore-required' });
    expect(c.getSnapshot().recovery?.report).toBeNull();
    expect(await c.restore({ kind: 'again', words: WORDS })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'loss-review' });
    expect(c.getSnapshot().recovery?.loss?.review.allowed).toBe(false);
    r.chain.block = 1024n;
    await r.advance(15_000);
    await until(() => c.getSnapshot().recovery?.loss?.review.allowed === true);
    expect(await c.acceptLoss({ words: WORDS, consent })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'ready' });
  });

  describe('REG-1 REG-2: what stops right after an accepted loss was stored does not take it back', () => {
    const stored = async (r: Rig) => {
      const bytes = await r.vault?.docs.get('inventory');
      const i = await decodeInventory(bytes as Uint8Array);
      return { coverage: i.journalCoverage, accepted: (i.journalLossAcceptance ?? null) !== null };
    };
    it.each(['a checksum that the browser did not finish', 'the Stop button'])('%s', async (what) => {
      const { r, c } = await ready({ policy: { allowAcceptedJournalLoss: true } });
      const old = r.idb.snapshot(APP_DB);
      await c.exportBackup(FILE_PASS); // one more generation of the vault
      await c.dispose();
      r.idb.restore(APP_DB, old);
      const d = await start(r);
      await d.unlock(PASS);
      expect(phase(d)).toEqual({ k: 'needs-recovery', why: 'rolled-back' });
      await d.restore({ kind: 'again', words: WORDS });
      r.chain.block += 12n;
      vi.setSystemTime(Date.now() + 60_000);
      await r.advance(15_000);
      await until(() => d.getSnapshot().recovery?.loss?.review.allowed === true);

      const vault = r.vault as { acceptFreshness: (...a: unknown[]) => Promise<void> };
      const accept = vault.acceptFreshness;
      const real = crypto.subtle.digest.bind(crypto.subtle);
      let accepted = 0;
      let failing = false;
      vault.acceptFreshness = async (...a) => {
        await accept(...a);
        accepted += 1;
        if (what === 'the Stop button') void d.cancelWork();
        else failing = true;
      };
      const digest = vi.spyOn(crypto.subtle, 'digest').mockImplementation((alg, data) => {
        if (!failing) return real(alg, data);
        failing = false;
        return Promise.reject(new DOMException('stopped', 'AbortError'));
      });
      await d.acceptLoss({ words: WORDS, consent: { journalLossAcknowledged: true } });
      digest.mockRestore();
      await idle(d);
      expect(accepted).toBe(1);
      expect(await stored(r)).toEqual({ coverage: 'lost', accepted: true });
      if (phase(d).k === 'needs-recovery') expect(await d.restore({ kind: 'again', words: WORDS })).toEqual(ok);
      await idle(d);
      expect(await stored(r)).toEqual({ coverage: 'lost', accepted: true });
    });
  });

  it('from the words alone: the record is lost, the user accepts it after enough blocks, and only the owner switch opens spends', async () => {
    const r = await rig({ policy: { allowAcceptedJournalLoss: true } });
    const c = await start(r);
    expect(await c.restore({ kind: 'again', words: WORDS })).toEqual({ ok: false, why: 'not-allowed' });
    expect(await c.restore({ kind: 'words', words: 'about '.repeat(12), passphrase: PASS })).toEqual({ ok: false, why: 'input', code: 'words-wrong' });
    expect(phase(c)).toEqual({ k: 'no-vault', error: null });
    expect(await r.deps.storage.vaultExists()).toBe(false);
    expect(await c.restore({ kind: 'words', words: WORDS, passphrase: PASS })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'loss-review' });
    expect(c.getSnapshot()).toMatchObject({ wallet: { address: PAYER_0ZK, blocks: { deposit: 'journal-lost' }, canRequest: false }, recovery: { loss: { review: { kind: 'waiting', allowed: false }, blocksSinceFound: 0, blocksNeeded: 1 } } });
    const consent = { journalLossAcknowledged: true } as const;
    expect(await c.acceptLoss({ words: WORDS, consent })).toEqual({ ok: false, why: 'stale' });
    r.chain.block = 1012n;
    await r.advance(15_000);
    await until(() => c.getSnapshot().recovery?.loss?.review.allowed === true);
    expect(await c.acceptLoss({ words: 'x', consent })).toEqual({ ok: false, why: 'input', code: 'words-malformed' });
    expect(await c.acceptLoss({ words: OTHER_WORDS, consent })).toEqual({ ok: false, why: 'input', code: 'words-wrong' });
    expect(await c.acceptLoss({ words: WORDS, consent })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'ready' });
    await idle(c);
    expect(c.getSnapshot().wallet?.blocks).toEqual({ deposit: null, 'private-transfer': null, withdrawal: null });
    expect(c.getSnapshot().recovery?.report?.journal).toBe('loss-accepted');
    const d = await reload(r, c);
    await d.unlock(PASS);
    expect(d.getSnapshot().wallet?.blocks.withdrawal).toBeNull();
  });

  it('without the owner switch the loss cannot be accepted: the wallet is for looking only', async () => {
    const r = await rig();
    const c = await start(r);
    await c.restore({ kind: 'words', words: WORDS, passphrase: PASS });
    r.chain.block = 1012n;
    await r.advance(15_000);
    await until(() => c.getSnapshot().recovery?.loss?.blocksSinceFound === 12);
    expect(c.getSnapshot().recovery?.loss?.review).toMatchObject({ kind: 'switched-off', allowed: false });
    expect(await c.acceptLoss({ words: WORDS, consent: { journalLossAcknowledged: true } })).toEqual({ ok: false, why: 'stale' });
    expect(c.continueViewOnly()).toEqual(ok);
    await idle(c);
    expect(phase(c)).toEqual({ k: 'ready' });
    expect(c.getSnapshot().wallet).toMatchObject({ asOfBlock: 1012, blocks: { deposit: 'journal-lost' }, canRequest: false });
    expect(c.startCompose('deposit')).toEqual({ ok: false, why: 'input', code: 'operation-blocked' });
    const d = await reload(r, c);
    await d.unlock(PASS);
    expect(phase(d)).toEqual({ k: 'ready' });
    expect(d.getSnapshot().wallet?.blocks.deposit).toBe('journal-lost');
  });

  it('W4-PEOPLE-01: a wallet that can only be viewed says so, and its report names no loss to accept', async () => {
    const { c } = await ready();
    expect(c.getSnapshot().recovery?.viewOnly).toBe(false);
    const made = await c.exportBackup(FILE_PASS);
    if (!made.ok) throw new Error('no file');
    await c.wipeAll({ understood: true });
    expect(await c.restore({ kind: 'file', words: WORDS, passphrase: PASS, file: { text: made.value.text, passphrase: FILE_PASS } })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'loss-review' });
    const shown = c.getSnapshot().recovery;
    expect(shown).toMatchObject({ viewOnly: true, loss: { review: { kind: 'switched-off' } }, report: { journal: 'lost' } });
    expect(shown?.report?.journalNextAction).toMatch(/^Do not make a recent payment again before you have checked with the recipient\./);
    expect(`${shown?.report?.journalWarning ?? ''}${shown?.report?.journalNextAction ?? ''}`).not.toMatch(/accept/);
    c.continueViewOnly();
    await idle(c);
    expect(c.getSnapshot().recovery?.viewOnly).toBe(true);
  });

  it('W4-PEOPLE-01: after a restore from the words alone and a reload, when no report and no review is left, the wallet is still marked as one to view only', async () => {
    const words = await rig();
    const d = await start(words);
    expect(await d.restore({ kind: 'words', words: WORDS, passphrase: PASS })).toEqual(ok);
    expect(d.continueViewOnly()).toEqual(ok);
    const e = await reload(words, d);
    await e.unlock(PASS);
    expect(e.getSnapshot()).toMatchObject({ phase: { k: 'ready' }, recovery: { viewOnly: true, loss: null, report: null } });
  });

  it('W4-PEOPLE-01: with the owner switch on, the report keeps the text that leads to the acceptance', async () => {
    const r = await rig({ policy: { allowAcceptedJournalLoss: true } });
    const c = await start(r);
    await c.restore({ kind: 'words', words: WORDS, passphrase: PASS });
    expect(c.getSnapshot().recovery?.viewOnly).toBe(false);
    expect(c.getSnapshot().recovery?.report?.journalNextAction).toMatch(/accepting the loss/);
  });

  it('from a backup file: wrong file, wrong words and wrong wallet leave nothing; a good one still needs the loss accepted', async () => {
    const { r, c } = await ready({ policy: { allowAcceptedJournalLoss: true } });
    const made = await c.exportBackup(FILE_PASS);
    if (!made.ok) throw new Error('no file');
    expect(made.value).toMatchObject({ fileName: 'ghostpay-railgun-backup.json', sequence: c.getSnapshot().recovery?.file.currentSequence });
    expect(c.getSnapshot().recovery?.file).toMatchObject({ behind: false, exportedSequence: made.value.sequence });
    expect(await c.wipeAll({ understood: true })).toEqual(ok);
    const file = { text: made.value.text, passphrase: FILE_PASS };
    const go = (over: object) => c.restore({ kind: 'file', words: WORDS, passphrase: PASS, file, ...over });
    expect(await go({ file: { ...file, passphrase: 'not the passphrase' } })).toEqual({ ok: false, why: 'vault', code: 'wrong-passphrase' });
    expect(phase(c)).toEqual({ k: 'no-vault', error: 'wrong-passphrase' });
    expect(await go({ file: { ...file, text: '{}' } })).toEqual({ ok: false, why: 'vault', code: 'corrupt' });
    expect(await go({ words: OTHER_WORDS })).toEqual({ ok: false, why: 'input', code: 'words-wrong' });
    expect(await r.deps.storage.vaultExists()).toBe(false);
    expect(await go({})).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'loss-review' });
    r.chain.block = 1012n;
    vi.setSystemTime(Date.now() + 60_000);
    await r.advance(15_000);
    await until(() => c.getSnapshot().recovery?.loss?.review.allowed === true);
    expect(await c.acceptLoss({ words: WORDS, consent: { journalLossAcknowledged: true } })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'ready' });
    expect(c.getSnapshot().wallet?.blocks.deposit).toBeNull();
    const d = await reload(r, c);
    await d.unlock(PASS);
    expect(phase(d)).toEqual({ k: 'ready' }); // the vault is fresh again
  });

  it('V3-ASM-F1: with the policy of this version the words and the newest backup file give a wallet that can only be viewed', async () => {
    const { r, c } = await ready();
    const made = await c.exportBackup(FILE_PASS);
    if (!made.ok) throw new Error('no file');
    expect(await c.wipeAll({ understood: true })).toEqual(ok);
    expect(await c.restore({ kind: 'file', words: WORDS, passphrase: PASS, file: { text: made.value.text, passphrase: FILE_PASS } })).toEqual(ok);
    r.chain.block = 1012n;
    await r.advance(15_000);
    await until(() => c.getSnapshot().recovery?.loss?.blocksSinceFound === 12);
    expect(c.getSnapshot().recovery?.loss?.review).toMatchObject({ kind: 'switched-off', allowed: false });
    expect(await c.acceptLoss({ words: WORDS, consent: { journalLossAcknowledged: true } })).toEqual({ ok: false, why: 'stale' });
    expect(c.continueViewOnly()).toEqual(ok);
    await idle(c);
    const blocks = c.getSnapshot().wallet?.blocks;
    expect(Object.values(blocks ?? {})).toHaveLength(3);
    for (const [op, why] of Object.entries(blocks ?? {})) expect(why, op).not.toBeNull();
    for (const op of ['deposit', 'private-transfer', 'withdrawal'] as const) expect(c.startCompose(op), op).toEqual({ ok: false, why: 'input', code: 'operation-blocked' });
  });

  it('cancelWork ends a restore at needs-recovery, with the runtime ready again', async () => {
    let hang = false;
    const { r, c } = await ready({ on: { 'restore.scan': (_a, x) => { x.event('checkpoint', 500); if (hang) return NEVER; r.engine.scanned = 1000; return { scannedToBlock: 1000 }; } } });
    hang = true;
    const going = c.restore({ kind: 'again', words: WORDS });
    await until(() => { const p = phase(c); return p.k === 'restoring' && p.block === 500; });
    expect(c.getSnapshot().progress).not.toBeNull();
    const stop = c.cancelWork();
    expect(await going).toEqual({ ok: false, why: 'cancelled' });
    expect(await stop).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'needs-recovery', why: 'restore-required' });
    expect(c.getSnapshot()).toMatchObject({ busy: null, runtime: 'ready', progress: null, wallet: { blocks: { deposit: 'restore-unfinished' } } });
    hang = false;
    expect(await c.restore({ kind: 'again', words: WORDS })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'ready' });
  });

  it('E2E-RG-01: a restore that a lock stopped in the scan can start again at once', async () => {
    let hang = false;
    const { r, c } = await ready({ on: { 'restore.scan': (_a, x) => { x.event('checkpoint', 500); if (hang) return NEVER; r.engine.scanned = 1000; return { scannedToBlock: 1000 }; } } });
    hang = true;
    const going = c.restore({ kind: 'again', words: WORDS });
    await until(() => { const p = phase(c); return p.k === 'restoring' && p.block === 500; });
    c.lock();
    expect(await going).toEqual({ ok: false, why: 'locked' });
    hang = false;
    vi.setSystemTime(Date.now() + 2_000); // less than the time to unlock and to type the words
    await c.unlock(PASS);
    expect(phase(c)).toEqual({ k: 'needs-recovery', why: 'restore-required' });
    expect(await c.restore({ kind: 'again', words: WORDS })).toEqual(ok);
    expect(phase(c)).toEqual({ k: 'ready' });
  });

  it('a chain that does not answer ends the restore with an error, and it can be tried again', async () => {
    const { r, c } = await ready();
    r.chain.down.add('getBlockNumber');
    expect(await c.restore({ kind: 'again', words: WORDS })).toMatchObject({ ok: false, why: 'error', view: { reason: 'CHAIN_READ_FAILED' } });
    expect(phase(c)).toEqual({ k: 'needs-recovery', why: 'restore-required' });
    r.chain.down.clear();
    expect(await c.restore({ kind: 'again', words: WORDS })).toEqual(ok);
  });
});

describe('wipe', () => {
  it('stops the runtime first, then deletes everything', async () => {
    const { r, c } = await ready();
    const real = r.deps.storage.deleteAll;
    let alive: boolean | null = null;
    Object.assign(r.deps.storage, { deleteAll: () => { alive = !r.runtime.worker.terminated; return real(); } });
    expect(await c.wipeAll({ understood: false } as never)).toEqual({ ok: false, why: 'stale' });
    expect(await c.wipeAll({ understood: true })).toEqual(ok);
    expect(alive).toBe(false);
    expect(phase(c)).toEqual({ k: 'no-vault', error: null });
    expect(await r.deps.storage.vaultExists()).toBe(false);
    expect(localStorage.getItem(ANCHOR)).toBeNull();
    expect(await c.createWallet(PASS)).toEqual(ok);
  });

  it('a wipe that did not finish is never shown as done', async () => {
    const { r, c } = await ready();
    const real = r.deps.storage.deleteAll;
    const d = await (async () => {
      Object.assign(r.deps.storage, { deleteAll: () => Promise.reject(new RailgunVaultError('unavailable')) });
      return reload(r, c);
    })();
    const left = { ok: false, why: 'vault', code: 'unavailable' };
    expect(await d.wipeAll({ understood: true })).toEqual(left);
    expect(phase(d)).toEqual({ k: 'wipe-failed' });
    d.lock();
    expect(phase(d)).toEqual({ k: 'wipe-failed' });
    expect(await d.wipeAll({ understood: true })).toEqual(left);
    Object.assign(r.deps.storage, { deleteAll: real });
    expect(await d.wipeAll({ understood: true })).toEqual(ok);
    expect(phase(d)).toEqual({ k: 'no-vault', error: null });
  });

  it.each([['after the page is closed', false], ['on a second try', true]])('W4-KEYS-1: the end of the view while the runtime still stops does not hold up the wipe: %s', async (_, second) => {
    let gone: (() => void) | null = null;
    const { r, c } = await ready();
    const real = r.runtime.start;
    const { deleteAll } = r.deps.storage;
    Object.assign(r.deps.runtime, { start: async () => { const i = await real(); return { ...i, terminate: async () => { await i.terminate(); await new Promise<void>((done) => { gone = done; }); } }; } });
    const d = await reload(r, c);
    await d.unlock(PASS);
    await idle(d);
    if (second) {
      Object.assign(r.deps.storage, { deleteAll: () => Promise.reject(new RailgunVaultError('unavailable')) });
      const first = d.wipeAll({ understood: true });
      await until(() => gone !== null);
      (gone as (() => void) | null)?.();
      expect(await first).toMatchObject({ ok: false });
    }
    let deleting: (() => void) | null = null;
    Object.assign(r.deps.storage, { deleteAll: async () => { if (second) await new Promise<void>((done) => { deleting = done; }); return deleteAll(); } });
    const wiping = d.wipeAll({ understood: true });
    await until(() => (second ? deleting : gone) !== null);
    let over = false;
    const bye = d.dispose().then(() => { over = true; });
    await new Promise((done) => { setTimeout(done, 5); });
    ((second ? deleting : gone) as (() => void) | null)?.();
    await until(() => over, 'the end of the view');
    await bye;
    expect(await wiping).toEqual({ ok: false, why: 'disposed' });
    expect(await r.deps.storage.vaultExists()).toBe(false);
    expect(r.engine.address).toBeNull();
    expect(phase(await r.open())).toEqual({ k: 'no-vault', error: null });
  });

  it('W4-KEYS-2: a wallet behind a closed gate can be deleted, and the gate is still closed afterwards', async () => {
    const { r, c } = await ready();
    expect(c.getSnapshot().stored).toBe(false); // this phase says it by itself
    await c.dispose();
    const file = r.config;
    r.config = null;
    const d = await r.open();
    expect(phase(d)).toEqual({ k: 'unavailable', why: 'no-config' });
    expect(d.getSnapshot()).toMatchObject({ stored: true, wallet: null, recovery: null });
    expect(await d.wipeAll({ understood: false } as never)).toEqual({ ok: false, why: 'stale' });
    expect(await d.wipeAll({ understood: true })).toEqual(ok);
    expect(phase(d)).toEqual({ k: 'unavailable', why: 'no-config' });
    expect(d.getSnapshot().stored).toBe(false);
    expect(await r.deps.storage.vaultExists()).toBe(false);
    expect(r.engine.address).toBeNull();
    expect(localStorage.getItem(ANCHOR)).toBeNull();
    expect(await d.createWallet(PASS)).toEqual({ ok: false, why: 'not-allowed' });
    // Nothing keeps the lock while the gate is closed, and an open gate leads on.
    r.config = file;
    expect(phase(await r.open())).toEqual({ k: 'no-vault', error: null });
  });

  it('W4-KEYS-2: the same with an approval that ended, and after a wipe that did not finish at first', async () => {
    const { r, c } = await ready();
    await c.dispose();
    r.config = await rawLocalConfig();
    r.config.approval['expiresAt'] = NOW - 1;
    const real = r.deps.storage.deleteAll;
    Object.assign(r.deps.storage, { deleteAll: () => Promise.reject(new RailgunVaultError('unavailable')) });
    const d = await r.open();
    expect(phase(d)).toEqual({ k: 'unavailable', why: 'not-approved' });
    expect(await d.wipeAll({ understood: true })).toEqual({ ok: false, why: 'vault', code: 'unavailable' });
    expect(phase(d)).toEqual({ k: 'wipe-failed' });
    expect(await d.createWallet(PASS)).toEqual({ ok: false, why: 'not-allowed' });
    Object.assign(r.deps.storage, { deleteAll: real });
    expect(await d.wipeAll({ understood: true })).toEqual(ok);
    expect(phase(d)).toEqual({ k: 'unavailable', why: 'not-approved' });
    expect(await d.createWallet(PASS)).toEqual({ ok: false, why: 'not-allowed' });
    expect(await r.deps.storage.vaultExists()).toBe(false);
  });

  it('W4-KEYS-2: a browser that lost a feature, a store that cannot be asked, and a wallet that another tab uses', async () => {
    const { r, c } = await ready();
    const { host, storage } = r.deps;
    // Another tab has the wallet open: nothing of it is deleted, from no phase.
    const other = await r.open();
    expect(phase(other)).toEqual({ k: 'elsewhere' });
    expect(await other.wipeAll({ understood: true })).toEqual({ ok: false, why: 'not-allowed' });
    const gated = await r.open({ host: { ...host, runtimePin: undefined } });
    expect(gated.getSnapshot()).toMatchObject({ phase: { k: 'unavailable', why: 'no-runtime' }, stored: true });
    expect(await gated.wipeAll({ understood: true })).toEqual({ ok: false, why: 'vault', code: 'unavailable' });
    expect(await storage.vaultExists()).toBe(true);
    await c.dispose();

    const blind = await r.open({ host: { ...host, runtimePin: undefined }, storage: { ...storage, vaultExists: () => Promise.reject(new RailgunVaultError('unavailable')) } });
    expect(blind.getSnapshot()).toMatchObject({ phase: { k: 'unavailable', why: 'no-runtime' }, stored: false });

    const view = runtimeSupportView(['webassembly'], { bigint: true, 'crypto-random': true, 'crypto-subtle': true, webassembly: false, 'web-worker': true, 'shared-array-buffer': false, 'cross-origin-isolated': false, indexeddb: true }, { probe: 'active' });
    const old = await r.open({ host: { ...host, probe: () => Promise.resolve(view) } });
    expect(old.getSnapshot()).toMatchObject({ phase: { k: 'unsupported' }, stored: true });
    expect(await old.wipeAll({ understood: true })).toEqual(ok);
    expect(old.getSnapshot()).toMatchObject({ phase: { k: 'unsupported' }, stored: false });
    expect(await old.createWallet(PASS)).toEqual({ ok: false, why: 'not-allowed' });
  });
});
