import { DEFAULT_ACTIVATION, SettlementError, SettlementGuard, type ActivationDecision } from '@ghostpay/settlement-provider';
import {
  RailgunRuntimeError, SEPOLIA_CANDIDATE, applyReconciliation, confirmRailgunBackup, createChainReader, createRailgunSettlementProvider, createRuntimeRestorePort, decodeBackupConfirmation, decodeInventory, encodeBackupConfirmation, encodeInventory,
  isRailgunError, isRecoveryError, providerSelectionEntries, readRestorePhase, restoreRailgunWallet, type RailgunRestorePort, type RestoreReport, type VerifiedBackupConfirmation,
} from '@ghostpay/settlement-railgun';
import { activationOf } from '../config/activation';
import { railgunDescriptor } from '../config/descriptor';
import { LOCAL_CHAIN, LocalConfigError, loadLocalConfig, readLocalConfig, type LocalConfig } from '../config/local-config';
import { runtimePin } from '../config/runtime-pin';
import { SEED_WORD_COUNT, MAX_WORD_ATTEMPTS, type ActionResult, type BackupDownload, type RailgunController, type RecoveryReasonCode, type RestoreInput, type UnavailableReason } from '../contract';
import { checkRuntimeFiles } from '../runtime/frame';
import { RAILGUN_BACKUP_FILE_NAME, RailgunVaultError, type AppVault, type LossReport } from '../storage';
import { badInput, errorView, hasCode, refuse, runtimeFailed, type Core, type Open, type Run } from './core';
import { decodeProfile, decodeSubmission, encodeOrigin, encodeProfile, isNewWallet } from './records';
import { firstInventory, followJournal, loadInventory, saveInventory } from './recovery';
import { lossOf, spendPolicy } from './view';

type Bytes = Uint8Array<ArrayBuffer>;
const NOT_READY = { ok: false, why: 'not-allowed' } as const;
const STALE = { ok: false, why: 'stale' } as const;
/** Longest scan of the balances. The provider has the same limit for its own scan. */
const SCAN_MS = 900_000;
const HEAD_MS = 15_000;
const STORE_MS = 2_000;

/** The words as the runtime takes them, or null for text that cannot be 12 words. The string itself cannot be wiped. */
function wordsOf(text: string): Bytes | null {
  const words = text.trim().toLowerCase().split(/\s+/);
  return words.length === SEED_WORD_COUNT && words.every((w) => /^[a-z]{3,8}$/.test(w)) ? new TextEncoder().encode(words.join(' ')) : null;
}
/** Whether the bytes are 12 words in exactly the form that the runtime takes back. The runtime is not trusted with more than that. */
function areWords(bytes: Uint8Array): boolean {
  const same = wordsOf(new TextDecoder().decode(bytes));
  const ok = same !== null && same.length === bytes.length && same.every((b, i) => b === bytes[i]);
  same?.fill(0);
  return ok;
}
const vaultCode = (e: unknown) => (e instanceof RailgunVaultError ? e.code : null);

// ---------------------------------------------------------------- the open vault

/** Everything that a payment, a scan or a restore needs from the open vault. */
export interface Setup {
  /** Runs the start checks and leads to `no-vault`, `locked` or the first gate that is closed. */
  readonly check: () => Promise<void>;
  /** Frees the tab lock. */
  readonly release: () => Promise<void>;
  /** Reads the approval of this moment. @throws SettlementError unless it holds now, for exactly the deployment that is in use. */
  readonly assertApproved: (o: Open, signal: AbortSignal) => Promise<void>;
  /** Reads the approval again after it ended, because it may be back. Changes what the view offers, nothing else. Never rejects. */
  readonly readApproval: (o: Open, signal?: AbortSignal) => Promise<void>;
  /** Brings the inventory, the records and the view up to date. To call after every write of the journal. */
  readonly follow: (o: Open) => Promise<void>;
  /** Scans the chain in the background. Never rejects. */
  readonly refresh: (o: Open) => Promise<void>;
  /** While `job` runs, the end of the runtime is no surprise. */
  readonly quietly: <T>(o: Open, job: () => Promise<T>) => Promise<T>;
  /** Starts the runtime again after the flow stopped it. */
  readonly restart: (r: Run, o: Open) => Promise<void>;
  /** What a restore that was stopped leaves behind. */
  readonly readPhase: (o: Open) => Promise<void>;
  /** Asks for the newest block every 15 s, as long as a loss waits for more blocks. */
  readonly watchHead: () => void;
  readonly actions: Pick<RailgunController,
    | 'recheck' | 'createWallet' | 'unlock' | 'revealSeed' | 'seedWritten' | 'showSeedAgain' | 'confirmSeed' | 'recheckBackup' | 'restore' | 'acceptLoss' | 'openPossiblyPaid' | 'confirmPossiblyPaid' | 'continueViewOnly'
    | 'repairRecord' | 'cancelRecord' | 'exportBackup' | 'wipeAll' | 'refreshBalances'>;
}

export function createSetup(core: Core): Setup {
  const { deps } = core;
  const { storage, clock } = deps;
  const life = new AbortController();
  let tab: { readonly free: () => void; readonly done: Promise<unknown> } | null = null;

  // -------------------------------------------------------------- start checks and the tab lock

  /** Holds the RAILGUN lock of this browser until {@link release}. @throws RailgunVaultError without Web Locks. */
  async function holdTab(): Promise<boolean> {
    if (tab !== null) return true;
    let free = (): void => undefined;
    const kept = new Promise<void>((resolve) => { free = resolve; });
    return new Promise<boolean>((resolve, reject) => {
      const mine: { readonly free: () => void; done: Promise<unknown> } = { free, done: Promise.resolve() };
      mine.done = storage.withTabLock((signal) => {
        tab = mine;
        signal.addEventListener('abort', () => {
          if (tab !== mine) return; // freed by us
          tab = null;
          free();
          core.lock('tab-lock-lost');
        });
        resolve(true);
        return kept;
      }).then((r) => { if (r === 'open-elsewhere') resolve(false); }, (e: unknown) => { reject(e instanceof Error ? e : new RailgunVaultError('unavailable')); });
    });
  }
  async function freeTab(): Promise<void> {
    const held = tab;
    tab = null;
    held?.free();
    await held?.done;
  }
  /** The start checks that run or ran last. The tab lock may arrive at their end. */
  let checking: Promise<unknown> = Promise.resolve();
  /** Whether the last start checks went through every gate. */
  let passed = false;
  async function release(): Promise<void> {
    life.abort();
    await checking.catch(() => undefined);
    await freeTab();
  }
  const check = (): Promise<void> => {
    const now = runChecks();
    checking = now;
    return now;
  };

  const entry = (config: LocalConfig | null, activation: ActivationDecision): void => {
    const deployment = config?.deployment ?? SEPOLIA_CANDIDATE;
    core.providers = providerSelectionEntries([{ descriptor: railgunDescriptor(deployment), activation }], deployment.chainId);
    core.config = config;
    core.changed();
  };

  async function runChecks(): Promise<void> {
    const { host } = deps;
    const { signal } = life;
    const look = async (): Promise<void> => { core.stored = await storage.vaultExists().catch(() => false); };
    const shut = async (why: UnavailableReason): Promise<void> => {
      await look();
      core.send({ t: 'gate', why });
    };
    passed = false;
    entry(null, DEFAULT_ACTIVATION); // no approval record was read yet, so none is called refused
    const view = await host.probe();
    if (!view.supported) await look();
    core.send({ t: 'probed', view });
    if (!view.supported) return;
    const pin = runtimePin(host.runtimePin);
    const files = pin === null ? 'no-runtime' : await checkRuntimeFiles(host.fetch, pin, signal);
    if (files !== 'ok') return shut(files);
    let config: LocalConfig | null;
    try {
      config = await loadLocalConfig(host, signal);
    } catch (e) {
      if (!(e instanceof LocalConfigError)) throw e;
      return shut('config-invalid');
    }
    if (config === null) return shut('no-config');
    const activation = await activationOf(config, clock.now());
    entry(config, activation);
    if (!activation.enabled) return shut('not-approved');
    if (signal.aborted) return;
    try {
      const held = await holdTab();
      const vault = !held ? 'elsewhere' : await storage.vaultExists() ? 'present' : 'none';
      passed = true;
      core.send({ t: 'lock-state', vault });
    } catch {
      await freeTab();
      await shut('no-storage');
    }
  }

  async function assertApproved(o: Open, signal: AbortSignal): Promise<void> {
    const c = await readLocalConfig(deps.host, signal).catch(() => 'none' as const); // a file that is refused is no approval
    // One read that failed says nothing about the approval. This step stops, and the other operations stay as they are.
    if (c === 'unread') throw new SettlementError('DEPENDENCY_UNAVAILABLE', 'the approval could not be read');
    const now = clock.now();
    const ok = c !== 'none' && c.deploymentDigest === o.config.deploymentDigest && (await activationOf(c, now)).enabled && (await activationOf(o.config, now)).enabled;
    if (o.approved !== ok) {
      o.approved = ok;
      core.changed();
    }
    if (!ok) throw new SettlementError('ACTIVATION_REFUSED', 'the approval ended');
  }
  const readApproval = async (o: Open, signal: AbortSignal = o.life): Promise<void> => { if (!o.approved) await assertApproved(o, signal).catch(() => undefined); };

  // -------------------------------------------------------------- the open vault

  /** Makes the session of a vault that was opened or made just now. */
  function openWith(vault: AppVault): Open {
    const config = core.config as LocalConfig;
    const { proxy } = config.deployment;
    const client = deps.runtime.createClient({
      start: deps.runtime.start, boot: { chainId: LOCAL_CHAIN, proxy, deploymentBlock: config.deploymentBlock }, storeKey: () => vault.engineStoreKey(), // moved to the worker: no copy of it stays here
    });
    const end = new AbortController();
    let tail: Promise<unknown> = Promise.resolve();
    const o: Open = {
      vault, client, config, reader: createChainReader(deps.runtime.localRpc(config.rpcPath)), guard: new SettlementGuard(vault.journal), life: end.signal, close: () => { end.abort(); },
      serial: (job) => {
        const next = tail.then(job, job);
        tail = next.catch(() => undefined);
        return next;
      },
      address: null, exportedSequence: null, inventory: null, confirmation: null, provider: null, restorePhase: null, approved: true, seed: null, wordsLeft: MAX_WORD_ATTEMPTS, loaded: false, holds: null, quiet: 0, ended: false, local: null, scanHead: 0,
      balances: new Map(), refreshing: false, stale: true, bindings: null, records: [], submissions: new Map(), checks: new Map(), restored: null, givenUp: [], payer: null, draft: null, current: null, proofError: null, authorized: null, sendable: null, unsent: null,
    };
    client.subscribe(() => {
      if (!core.alive(o)) return;
      core.changed();
      const state = client.state();
      if (state === 'ready') o.ended = false;
      if (state === 'failed' && o.quiet === 0 && !o.ended) core.fail();
    });
    core.open = o;
    core.changed();
    nextStoreCheck.start();
    return o;
  }
  const nextStoreCheck = core.single(STORE_MS, () => {
    core.checkStore();
    if (core.open !== null) nextStoreCheck.start();
  });
  /** Waits for a vault. When the action was ended meanwhile, the vault is locked again at once. */
  async function vaultFrom(r: Run, p: Promise<AppVault>): Promise<Open> {
    const vault = await p;
    try {
      r.check();
    } catch (e) {
      vault.lock();
      throw e;
    }
    return openWith(vault);
  }

  /** While `job` runs, the flow itself stops and starts the runtime, so its end is no surprise. */
  async function quietly<T>(o: Open, job: () => Promise<T>): Promise<T> {
    o.quiet += 1;
    try {
      return await job();
    } finally {
      o.quiet -= 1;
      o.ended = o.client.state() === 'failed';
    }
  }
  /** What the store of the runtime holds. The runtime runs afterwards, unless the store is damaged. */
  async function engineOf(o: Open): Promise<'wallet' | 'empty' | 'corrupt'> {
    if (o.holds !== null && ['ready', 'busy'].includes(o.client.state())) return o.holds;
    o.holds = null;
    try {
      return o.holds = (await o.client.start()).wallet ? 'wallet' : 'empty';
    } catch (e) {
      if (hasCode(e, 'store-corrupt')) return 'corrupt';
      throw e instanceof RailgunRuntimeError ? e : runtimeFailed(); // the frame did not load
    }
  }
  async function emptyEngine(o: Open): Promise<void> {
    o.loaded = false;
    o.holds = null;
    await o.client.wallet.wipe();
    await engineOf(o);
  }
  /** Loads the wallet of this vault. False: the store holds another one. */
  async function load(o: Open, address: string): Promise<boolean> {
    try {
      await o.client.wallet.load(address);
      o.loaded = true;
      return true;
    } catch (e) {
      if (hasCode(e, 'wallet-mismatch', 'wallet-missing')) return false;
      throw e;
    }
  }
  async function restart(r: Run, o: Open): Promise<void> {
    await quietly(o, async () => {
      await o.client.stop();
      if (await r.of(engineOf(o)) === 'wallet' && o.address !== null) await r.of(load(o, o.address));
    });
  }

  /** The provider runs its self-test through the runtime, so the runtime has to be started. */
  async function makeProvider(o: Open, address: string): Promise<void> {
    if (o.provider !== null) return;
    const { vault, client, config } = o;
    // The provider says only that the proof failed. What the runtime said is kept, because one answer has its own way out: a smaller amount.
    const noted = <Q, A>(prove: (req: Q) => Promise<A>) => (req: Q): Promise<A> => prove(req).catch((e: unknown) => { o.proofError = e; throw e; });
    const { port: engine } = client;
    const port: typeof engine = { ...engine, proveTransfer: noted((q) => engine.proveTransfer(q)), proveUnshield: noted((q) => engine.proveUnshield(q)) };
    o.provider = await createRailgunSettlementProvider({
      deployment: config.deployment, policy: config.policy, port, reader: o.reader, verifier: client.verifier, journal: vault.journal, seal: vault.seal, open: vault.open, expectedWallet: address,
      contentKeySecret: await vault.contentKeySecret(), approval: config.approval, clock: () => clock.now() * 1000,
      recoveryState: async () => {
        const { inventory } = o;
        if (inventory === null) throw new SettlementError('RECOVERY_SAFEGUARD_UNMET', 'no inventory');
        return {
          inventory, backupConfirmation: o.confirmation, local: await client.localState(LOCAL_CHAIN), restorePhase: await readRestorePhase(vault.sessions, inventory.walletFingerprint), policy: spendPolicy(deps.policy),
          deploymentBlocks: { [LOCAL_CHAIN]: config.deploymentBlock },
        };
      },
    });
  }

  async function readRecords(o: Open): Promise<void> {
    const records = await o.vault.journal.list();
    for (const { intentDigest: id } of records) if (!o.submissions.has(id)) o.submissions.set(id, decodeSubmission(await o.vault.docs.get(`submissions:${id}`)));
    o.records = records;
    core.changed();
  }
  async function follow(o: Open): Promise<void> {
    try {
      if (o.inventory === null || o.provider === null) return;
      const { local } = o;
      const ready = o.client.state() === 'ready'; // never wait behind a scan or a proof
      const { inventory, bindings } = await followJournal({
        vault: o.vault, provider: o.provider, previous: o.inventory, block: o.config.deploymentBlock, activity: ready ? await o.client.activity(LOCAL_CHAIN) : null,
        scan: local?.scannedToBlock == null || local.scannedAt == null ? null : { block: local.scannedToBlock, at: local.scannedAt },
      });
      Object.assign(o, { inventory, bindings });
    } finally {
      await readRecords(o); // the view shows the payments also when the inventory cannot be written
    }
  }
  async function readPhase(o: Open): Promise<void> {
    o.restorePhase = o.inventory === null ? null : await readRestorePhase(o.vault.sessions, o.inventory.walletFingerprint);
    core.changed();
  }

  let scanning: { readonly o: Open; readonly done: Promise<void> } | null = null;
  /** One scan at a time: a second caller waits for the one that runs. */
  function refresh(o: Open): Promise<void> {
    if (scanning?.o === o) return scanning.done;
    const done = scan(o).catch((e: unknown) => {
      if (core.alive(o) && o.quiet === 0) core.show(e);
    }).finally(() => {
      scanning = null;
      o.refreshing = false;
      if (core.alive(o)) core.changed();
    });
    scanning = { o, done };
    return done;
  }
  async function scan(o: Open): Promise<void> {
    const { client } = o;
    o.refreshing = true;
    o.stale = true;
    core.changed();
    const late = new AbortController();
    const cancel = clock.after(SCAN_MS, () => { late.abort(); });
    const signal = AbortSignal.any([o.life, late.signal]);
    try {
      await readApproval(o, signal);
      await client.port.sync({ chainId: LOCAL_CHAIN, signal, onProgress: () => undefined });
    } finally {
      cancel();
    }
    const balances = new Map<string, Open['balances'] extends ReadonlyMap<string, infer B> ? B : never>();
    for (const { address } of o.config.policy.assets) balances.set(address, await client.port.balances({ chainId: LOCAL_CHAIN, token: address as `0x${string}` }));
    o.local = await client.localState(LOCAL_CHAIN);
    o.balances = balances;
    o.stale = false;
    await o.serial(() => follow(o));
  }

  // -------------------------------------------------------------- create, unlock, words

  const saveProfile = (o: Open): Promise<void> => o.vault.docs.put('profile', encodeProfile({ address: o.address as string, exportedSequence: o.exportedSequence }));
  async function saveConfirmation(o: Open, c: VerifiedBackupConfirmation): Promise<void> {
    await o.vault.docs.put('backup-confirmation', await encodeBackupConfirmation(c));
    o.confirmation = c;
  }

  /**
   * Makes a vault and fills it with `fill`. When that fails, nothing of it stays: the app never keeps a vault without a wallet. Only a lock
   * in between can leave one, and the next unlock then offers the wipe. `made` is stored first, so that the next unlock can tell a wallet that
   * nobody saw from one that has funds.
   */
  async function newVault(r: Run, passphrase: string, made: 'new' | 'restored', fill: (o: Open) => Promise<void>): Promise<Open> {
    let o: Open | null = null;
    try {
      if (await r.of(storage.vaultExists())) throw new RailgunVaultError('vault-exists');
      await r.of(storage.deleteAll()); // a store of the runtime without a vault, from a wipe that was stopped
      o = await vaultFrom(r, storage.createVault(passphrase));
      const v = o;
      await quietly(v, async () => {
        await v.vault.docs.put('origin', encodeOrigin(made));
        r.check();
        await fill(v);
      });
      r.check();
      return v;
    } catch (e) {
      r.check();
      const left = await removeVault(o);
      r.check();
      const error = left ?? vaultCode(e);
      if (error === null) core.send({ t: 'lock-state', vault: 'none' });
      else core.send({ t: 'unlock-failed', error, vault: left === null && error !== 'vault-exists' ? 'none' : 'present' });
      throw e;
    }
  }
  /** @returns why the vault is still there, or null. */
  async function removeVault(o: Open | null) {
    if (o === null) return null;
    core.open = null;
    o.close();
    o.seed?.fill(0);
    try {
      await o.client.stop();
      o.vault.lock();
      await storage.deleteAll();
      return null;
    } catch (e) {
      o.vault.lock();
      return vaultCode(e) ?? 'unavailable';
    }
  }

  /** Waits for the end of the session before and for the tab lock. False: another tab has it, and the phase says so. */
  async function enter(r: Run): Promise<boolean> {
    await r.of(core.settled());
    if (await r.of(holdTab().catch(() => false))) return true;
    core.send({ t: 'lock-state', vault: 'elsewhere' });
    return false;
  }

  const createWallet: RailgunController['createWallet'] = (passphrase) => core.act('createWallet', async (r) => {
    core.send({ t: 'unlock-start', doing: 'create' });
    if (!await enter(r)) return null;
    await newVault(r, passphrase, 'new', async (o) => {
      await r.of(engineOf(o));
      const { address, mnemonic } = await o.client.wallet.create(o.config.deploymentBlock);
      if (!areWords(mnemonic)) { // before anything can show them
        mnemonic.fill(0);
        throw runtimeFailed();
      }
      o.seed = mnemonic;
      if (!core.alive(o)) mnemonic.fill(0);
      r.check();
      Object.assign(o, { loaded: true, holds: 'wallet' });
      o.address = address;
      o.inventory = await r.of(saveInventory(o.vault, await firstInventory({ address, block: o.config.deploymentBlock, record: 'new' })));
      await r.of(saveProfile(o));
      await r.of(makeProvider(o, address));
    });
    core.send({ t: 'created' });
    return null;
  });

  const unlock: RailgunController['unlock'] = (passphrase) => core.act('unlock', async (r) => {
    core.send({ t: 'unlock-start', doing: 'open' });
    if (!await enter(r)) return null;
    let o: Open;
    try {
      o = await vaultFrom(r, storage.openVault(passphrase));
    } catch (e) {
      r.check();
      const error = vaultCode(e) ?? 'unavailable';
      core.send({ t: 'unlock-failed', error, vault: error === 'no-vault' ? 'none' : 'present' });
      throw e;
    }
    let profile: ReturnType<typeof decodeProfile>;
    let madeHere: boolean;
    /** The words were typed once, also when this version cannot read what was noted about it. */
    let typed: boolean;
    try {
      const stored = await r.of(o.vault.docs.get('profile'));
      profile = decodeProfile(stored);
      if (stored !== null && profile === null) throw new RailgunVaultError('corrupt');
      madeHere = isNewWallet(await r.of(o.vault.docs.get('origin')));
      o.inventory = await r.of(loadInventory(o.vault));
      typed = await r.of(readConfirmation(o));
      await r.of(readPhase(o));
    } catch (e) {
      r.check();
      return lockAgain(e, 'unavailable');
    }
    if (profile === null) return needs(madeHere ? 'wallet-unseen' : 'import-unfinished');
    const { address } = profile;
    Object.assign(o, profile);
    let engine: Awaited<ReturnType<typeof engineOf>>;
    try {
      engine = await r.of(quietly(o, async () => {
        const holds = await engineOf(o);
        return holds !== 'wallet' ? holds : await load(o, address) ? 'wallet' : 'corrupt'; // a store with another wallet is of no use
      }));
      if (engine !== 'corrupt') await r.of(makeProvider(o, address));
    } catch (e) {
      r.check();
      return lockAgain(e, 'runtime-stopped');
    }
    // A record that cannot be read keeps the operations closed. The wallet opens all the same, because the way out is inside.
    const problem = await r.of(o.serial(() => (engine === 'wallet' && o.vault.freshness === 'ok' ? follow(o) : readRecords(o))).then(() => null, (e: unknown) => ({ e })));
    if (o.vault.freshness !== 'ok') return needs(o.vault.freshness);
    if (engine !== 'wallet') return needs(engine === 'empty' ? 'engine-empty' : 'engine-corrupt');
    // Only a wallet that was made here may have no restore on record, and only such a one may ask for its words as new ones.
    const restored = o.restorePhase === 'restored' && (madeHere || typed);
    if (o.inventory === null || (!restored && !(madeHere && o.restorePhase === null))) return needs('restore-required');
    core.send(o.confirmation === null ? { t: 'seed-needed', purpose: typed ? 'recheck' : 'first', canShowAgain: false, attemptsLeft: o.wordsLeft } : { t: 'unlocked' });
    if (problem !== null) core.show(problem.e);
    return null;
  });
  /** The vault opened, and what is behind it did not. Nothing of it stays open, and the start screen says why. `other`: when it was not the vault. */
  function lockAgain(e: unknown, other: 'unavailable' | 'runtime-stopped'): never {
    const code = vaultCode(e) ?? (other === 'unavailable' ? other : null);
    core.close(code === null ? { ok: false, why: 'error', view: errorView(e) } : { ok: false, why: 'vault', code });
    core.send({ t: 'lock', error: code ?? other });
    throw e;
  }
  const needs = (why: RecoveryReasonCode): null => {
    core.send({ t: 'recovery-needed', why });
    return null;
  };
  /** One that cannot be read confirms nothing, so spends stay closed. @returns whether there is one. */
  async function readConfirmation(o: Open): Promise<boolean> {
    const bytes = await o.vault.docs.get('backup-confirmation');
    o.confirmation = bytes === null ? null : await decodeBackupConfirmation(bytes).catch(() => null);
    return bytes !== null;
  }

  const confirmSeed: RailgunController['confirmSeed'] = (text) => core.act('confirmSeed', async (r) => {
    const o = core.session;
    const words = wordsOf(text) ?? badInput('words-malformed');
    let cause: unknown = null;
    try {
      const confirmation = await r.of(confirmRailgunBackup({
        walletFingerprint: o.inventory?.walletFingerprint ?? '', now: clock.now(), port: { deriveRailgunAddress: () => o.client.wallet.derive(words).catch((e: unknown) => { cause = e; throw e; }) },
      }));
      await r.of(saveConfirmation(o, confirmation));
    } catch (e) {
      r.check();
      if (!hasCode(cause, 'bad-mnemonic') && !isRecoveryError(e, 'WRONG_CREDENTIALS')) throw cause ?? e;
      o.wordsLeft -= 1;
      if (o.wordsLeft > 0) core.send({ t: 'seed-wrong' });
      else {
        core.close({ ok: false, why: 'input', code: 'words-wrong' });
        core.send({ t: 'lock', error: 'too-many-word-attempts' });
      }
      return badInput('words-wrong');
    }
    o.seed?.fill(0);
    o.seed = null;
    core.send({ t: 'seed-confirmed' });
    return null;
  });

  // -------------------------------------------------------------- restore

  /** Runs `job` with the bytes of the words and overwrites them at the end. */
  async function withWords<T>(words: Bytes, job: (copy: () => Bytes) => Promise<T>): Promise<T> {
    try {
      return await job(() => new Uint8Array(words));
    } finally {
      words.fill(0);
    }
  }
  async function addressOf(o: Open, copy: () => Bytes): Promise<string> {
    try {
      return await o.client.wallet.derive(copy());
    } catch (e) {
      if (hasCode(e, 'bad-mnemonic')) badInput('words-wrong');
      throw e;
    }
  }
  /**
   * Starts the runtime and compares the words. The runtime takes no words without a store that opens, so a damaged one is deleted before
   * they are known to be right. Only a store that did not open twice counts as damaged: it has the only copy of the keys (SWP-1).
   */
  async function checkWords(r: Run, o: Open, copy: () => Bytes): Promise<void> {
    if (await r.of(engineOf(o)) === 'corrupt' && await r.of(engineOf(o)) === 'corrupt') await r.of(emptyEngine(o));
    if (await r.of(addressOf(o, copy)) !== o.address) badInput('words-wrong');
  }

  interface Answers { readonly journalLossAcknowledged?: true; readonly possiblyPaidAcknowledged?: readonly string[] }
  /** The wallet is in the store of the runtime afterwards, made at the first block of the deployment. */
  async function fillEngine(r: Run, o: Open, copy: () => Bytes, again: boolean): Promise<void> {
    const address = o.address as string;
    if (again) await r.of(emptyEngine(o));
    else if (await r.of(engineOf(o)) === 'wallet') {
      if (await r.of(load(o, address))) return;
      await r.of(emptyEngine(o));
    }
    await r.of(o.client.wallet.import({ mnemonic: copy(), creationBlock: o.config.deploymentBlock, expectedAddress: address }));
    Object.assign(o, { loaded: true, holds: 'wallet' });
  }

  async function runRestore(r: Run, o: Open, copy: () => Bytes, pass: 1 | 2, answers: Answers): Promise<void> {
    const { vault } = o;
    let unstored = (): void => undefined;
    core.send({ t: 'restore-start', pass });
    try {
      await quietly(o, async () => {
        await fillEngine(r, o, copy, false);
        await r.of(makeProvider(o, o.address as string));
        const inventory = o.inventory ??= await r.of(saveInventory(vault, await firstInventory({ address: o.address as string, block: o.config.deploymentBlock, record: 'lost' })));
        const provider = o.provider as NonNullable<Open['provider']>;
        const { journal, railgunProxies, minConfirmations } = o.bindings = await r.of(o.serial(() => provider.recoveryBindings({ previous: inventory })));
        const inputs = { inventory, ...(vault.freshness === 'ok' ? { journal } : {}) };
        const start = o.scanHead = Number(await r.of(o.reader.getBlockNumber().catch(() => 0n)));
        const attempt = (): Promise<RestoreReport> => r.of(restoreRailgunWallet({
          // The Web Lock allows one tab only, and a restore that a lock stopped cannot write any more. So its note must not hold up the next one (E2E-RG-01).
          leaseSeconds: 1,
          ...inputs, ...answers, sessions: vault.sessions, now: clock.now, minConfirmations, railgunProxies, deploymentBlocks: { [LOCAL_CHAIN]: o.config.deploymentBlock }, port: shown(o, createRuntimeRestorePort({ client: o.client, reader: o.reader, proxy: o.config.deployment.proxy, mnemonic: copy })),
        }));
        const report = await attempt().catch(async (e: unknown) => {
          // The store was filled from a later block. Only a new one can be scanned from the first block.
          if (!isRecoveryError(e) || e.detail !== 'scan-starts-too-late') throw e;
          await fillEngine(r, o, copy, true);
          return attempt();
        });
        const before = lossOf(o, deps.policy) === null ? null : o.restored;
        o.restored = { report, inputs, lastError: undefined, head: Math.max(start, before?.head ?? 0), foundAt: before?.foundAt ?? start };
        // The report says "accepted" before that is stored. Without that the next restore finds the loss again, and the wait starts anew (LAP-2).
        unstored = () => { if (report.journalLossAccepted === true && o.inventory === inventory) o.restored = null; };
        await r.of(finishRestore(r, o, report));
      });
    } catch (e) {
      unstored();
      r.check();
      await r.of(readPhase(o)).catch(() => undefined);
      r.check();
      if (isRecoveryError(e) && e.detail === 'journal-loss-too-recent' && o.restored !== null) {
        o.restored = { ...o.restored, lastError: e };
        core.send({ t: 'loss-found' });
      } else core.send({ t: 'recovery-needed', why: 'restore-required' });
      throw e;
    }
  }
  /** Shows how far the scan is. */
  function shown(o: Open, port: RailgunRestorePort): RailgunRestorePort {
    const say = (phase: 'balances-unverified' | 'reconciling', block: number): void => { if (core.alive(o)) core.send({ t: 'restore-progress', phase, block }); };
    return {
      ...port,
      scan: async (chainId, from, checkpoint) => {
        say('balances-unverified', from);
        const last = await port.scan(chainId, from, async (block) => { await checkpoint(block); say('balances-unverified', block); });
        say('reconciling', last);
        return last;
      },
    };
  }

  async function finishRestore(r: Run, o: Open, report: RestoreReport): Promise<void> {
    const { vault } = o;
    o.restorePhase = report.phase;
    o.stale = true;
    if (report.backupConfirmation !== undefined) await r.of(saveConfirmation(o, report.backupConfirmation));
    if (lossOf(o, deps.policy) !== null) {
      await r.of(o.serial(() => readRecords(o)));
      core.send({ t: 'loss-found' });
      return;
    }
    if (vault.freshness === 'ok') {
      const records = new Map((await r.of(vault.journal.list())).map((x) => [x.intentDigest, x]));
      for (const x of report.reconciliations) {
        const record = records.get(x.intentDigest);
        if (record !== undefined) await r.of(o.serial(() => applyReconciliation(o.guard, record, x)));
      }
    }
    const next = report.phase === 'restored' ? report.nextInventory : null;
    if (next !== null) {
      // What is stored is in use at once, also when the user stops here: the next restore starts from `o.inventory`. With an older one it
      // would write over an accepted loss (REG-1, REG-2). So nothing that can fail comes between the two.
      if (vault.freshness === 'ok') await r.of(saveInventory(vault, next).then((stored) => { o.inventory = stored; }));
      else {
        const accepted = await r.of(encodeInventory(next).then(decodeInventory));
        await r.of(vault.acceptFreshness(report as LossReport, encodeInventory).then(() => { o.inventory = accepted; }));
      }
    }
    o.local = await r.of(o.client.localState(LOCAL_CHAIN));
    // Everything is stored. One payment record that could not be opened now undoes nothing of it: the scan in `ready` follows again (END-1).
    const problem = await r.of(o.serial(() => follow(o)).then(() => null, (e: unknown) => {
      if (isRailgunError(e) && e.reason === 'WALLET_UNAVAILABLE') return { e };
      throw e;
    }));
    if (next === null) needs('unresolved');
    else core.send({ t: 'restored' });
    if (problem !== null) core.show(problem.e);
  }

  const restore: RailgunController['restore'] = (input) => {
    const again = input.kind === 'again';
    const no = core.guard('restore');
    if (no !== null) return Promise.resolve(no);
    if (again === (core.phase.k === 'no-vault') || (core.phase.k === 'needs-recovery' && (core.phase.why === 'wallet-unseen' || core.phase.why === 'import-unfinished'))) return Promise.resolve(NOT_READY);
    return core.act('restore', async (r) => {
      const words = wordsOf(input.words) ?? badInput('words-malformed');
      await withWords(words, async (copy) => {
        if (input.kind !== 'again') return restoreNew(r, copy, input);
        const o = core.session;
        await quietly(o, () => checkWords(r, o, copy));
        return runRestore(r, o, copy, 1, {});
      });
      return null;
    });
  };
  async function restoreNew(r: Run, copy: () => Bytes, input: Exclude<RestoreInput, { readonly kind: 'again' }>): Promise<void> {
    core.send({ t: 'unlock-start', doing: 'import' });
    if (!await enter(r)) return;
    const o = await newVault(r, input.passphrase, 'restored', async (made) => {
      const { vault } = made;
      await r.of(engineOf(made));
      const address = made.address = await r.of(addressOf(made, copy));
      if (input.kind === 'file') {
        const { sequence } = await r.of(storage.importBackup(vault, input.file.passphrase, input.file.text, address).catch((e: unknown) => { if (vaultCode(e) === 'conflict') badInput('words-wrong'); throw e; }));
        made.exportedSequence = sequence;
        made.inventory = await r.of(loadInventory(vault));
        await r.of(readRecords(made));
      }
      made.inventory ??= await r.of(saveInventory(vault, await firstInventory({ address, block: made.config.deploymentBlock, record: 'lost' })));
      await r.of(saveProfile(made));
    });
    await runRestore(r, o, copy, 1, {});
  }

  const acceptLoss: RailgunController['acceptLoss'] = ({ words: text, consent }) => core.act('acceptLoss', async (r) => {
    const o = core.session;
    const review = lossOf(o, deps.policy)?.review;
    if (consent.journalLossAcknowledged !== true || review?.allowed !== true) refuse(STALE);
    await withWords(wordsOf(text) ?? badInput('words-malformed'), async (copy) => {
      await quietly(o, () => checkWords(r, o, copy));
      await runRestore(r, o, copy, 2, { journalLossAcknowledged: true, ...(o.givenUp.length === 0 ? {} : { possiblyPaidAcknowledged: o.givenUp }) });
    });
    return null;
  });

  const openPossiblyPaid: RailgunController['openPossiblyPaid'] = (intentDigest) => core.now('openPossiblyPaid', () => {
    const o = core.session;
    const report = core.getSnapshot().recovery?.report;
    if (lossOf(o, deps.policy)?.review.kind === 'switched-off') refuse(NOT_READY);
    if (report?.items.some((i) => i.intentDigest === intentDigest && i.acknowledgedExit === 'possibly-paid') !== true) refuse(STALE);
    core.backTo = core.phase;
    core.send({ t: 'possibly-paid', intentDigest });
  });
  const confirmPossiblyPaid: RailgunController['confirmPossiblyPaid'] = ({ words: text, consent }) => core.act('confirmPossiblyPaid', async (r) => {
    const o = core.session;
    const view = core.getSnapshot().recovery?.possiblyPaid;
    if (view?.allowed !== true || JSON.stringify(consent) !== JSON.stringify(view.consent)) return refuse(STALE);
    if (view.needsLossAcceptance !== (text === null)) return text === null ? badInput('words-malformed') : refuse(STALE);
    const givenUp = [...new Set([...o.givenUp, ...consent.possiblyPaidAcknowledged])];
    if (text === null) {
      o.givenUp = givenUp;
      core.send({ t: 'loss-found' });
      return null;
    }
    await withWords(wordsOf(text) ?? badInput('words-malformed'), async (copy) => {
      await quietly(o, () => checkWords(r, o, copy));
      o.givenUp = givenUp;
      await runRestore(r, o, copy, 2, { possiblyPaidAcknowledged: givenUp });
    });
    return null;
  });

  /** The wait for more blocks goes on while the user looks at the review. */
  const nextHead = core.single(HEAD_MS, () => {
    const o = core.open;
    if (o === null || (core.phase.k !== 'loss-review' && core.phase.k !== 'possibly-paid-review')) return;
    const { restored } = o;
    const seen = clock.visible() && restored !== null ? o.reader.getBlockNumber().then((n) => { if (Number(n) > restored.head) { restored.head = Number(n); core.changed(); } }) : Promise.resolve();
    void seen.catch(() => undefined).then(() => { if (core.alive(o)) nextHead.start(); });
  });

  // -------------------------------------------------------------- records, backup file, wipe

  /** `action`: what the view of unreadable records offers for this payment. */
  const fixRecord = (name: 'repairRecord' | 'cancelRecord', action: 'repair' | 'cancel', id: string): Promise<ActionResult> => core.act(name, async (r) => {
    const o = core.session;
    const { provider, inventory } = o;
    if (core.getSnapshot().recovery?.unreadable?.records.some((x) => x.intentDigest === id && x.action === action) !== true) return refuse(STALE);
    if (provider === null || inventory === null) return refuse(NOT_READY);
    await r.of(o.serial(async () => {
      if (action === 'repair') o.checks.set(id, await provider.reconcile({ intentDigest: id, previous: inventory }));
      else await provider.abandon({ intentDigest: id, userAcknowledged: true });
      await follow(o);
    }));
    return null;
  });

  const exportBackup: RailgunController['exportBackup'] = (passphrase) => core.act('exportBackup', async (r): Promise<BackupDownload> => {
    const o = core.session;
    const { address, inventory } = o;
    if (address === null || inventory === null) return refuse(NOT_READY);
    const { sequence } = inventory;
    const text = await r.of(storage.exportBackup(o.vault, passphrase, { address, sequence }));
    o.exportedSequence = sequence;
    // A store that is full can still give a file. Then only the note about the file is lost.
    await r.of(saveProfile(o).catch(() => undefined));
    core.changed();
    return { fileName: RAILGUN_BACKUP_FILE_NAME, text, sequence };
  });

  const wipeAll: RailgunController['wipeAll'] = (consent) => core.act('wipeAll', async () => {
    if ((consent as { readonly understood?: unknown }).understood !== true) refuse(STALE);
    const before = core.settled(); // now: a `dispose` during the wipe waits for the wipe, so the wipe must not wait for it
    const o = core.drop();
    core.send({ t: 'wipe-start' });
    try {
      // The runtime first: a worker that still runs keeps its database open.
      await o?.client.stop().catch(() => { throw new RailgunVaultError('unavailable'); });
      await before;
      if (!await holdTab()) throw new RailgunVaultError('unavailable');
      await storage.deleteAll();
    } catch (e) {
      core.send({ t: 'wipe-failed' });
      throw vaultCode(e) === null ? new RailgunVaultError('unavailable') : e;
    }
    if (passed) core.send({ t: 'wiped' });
    else { // the gate that was closed before is asked again, so a new wallet is offered only behind an open one
      core.send({ t: 'recheck' });
      await freeTab();
      await check();
    }
    return null;
  });

  return {
    check, release, assertApproved, readApproval, follow, refresh, quietly, restart, readPhase, watchHead: nextHead.start,
    actions: {
      createWallet, unlock, confirmSeed, restore, acceptLoss, openPossiblyPaid, confirmPossiblyPaid, exportBackup, wipeAll,
      recheck: () => core.act('recheck', async () => {
        core.send({ t: 'recheck' });
        await check();
        return null;
      }),
      revealSeed: () => {
        const seed = core.phase.k === 'seed-show' ? core.open?.seed ?? null : null;
        return seed === null ? null : new TextDecoder().decode(seed).split(' ');
      },
      seedWritten: () => core.now('seedWritten', () => { core.send({ t: 'seed-seen', attemptsLeft: core.session.wordsLeft }); }),
      showSeedAgain: () => core.now('showSeedAgain', () => {
        if (core.phase.k !== 'seed-confirm' || !core.phase.canShowAgain) refuse(NOT_READY);
        core.send({ t: 'seed-again' });
      }),
      recheckBackup: () => core.now('recheckBackup', () => { core.send({ t: 'seed-needed', purpose: 'recheck', canShowAgain: false, attemptsLeft: core.session.wordsLeft }); }),
      continueViewOnly: () => core.now('continueViewOnly', () => {
        if (core.phase.k === 'needs-recovery' && core.phase.why !== 'unresolved') refuse(NOT_READY);
        core.send({ t: 'view-only' });
      }),
      repairRecord: (id) => fixRecord('repairRecord', 'repair', id),
      cancelRecord: (id) => fixRecord('cancelRecord', 'cancel', id),
      refreshBalances: () => core.act('refreshBalances', async (r) => {
        const o = core.session;
        if (o.client.state() === 'stopped') await r.of(restart(r, o));
        core.error = null;
        await r.of(refresh(o));
        const { error } = core;
        return error === null ? null : refuse({ ok: false, why: 'error', view: error });
      }),
    },
  };
}
