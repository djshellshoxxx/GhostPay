// Model for `model.fuzz.test.ts`: one RAILGUN wallet on a device, over the real provider, journal guard and recovery module.
// Synthetic data only. The chain is the fake one of the testkit, and the model knows what really happened on it.
import { InMemoryIntentJournal, SettlementError, intentDigest, type JournalRecord } from '@ghostpay/settlement-provider';
import type { Hex } from 'viem';
import { SHIELD_TOPIC } from './chain.js';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { ChainReceipt } from './port.js';
import { noteCommitment, notePublicKey } from './poseidon.js';
import type { ReconcileResult } from './provider.js';
import {
  DEFAULT_SPEND_SAFEGUARD_POLICY, InMemoryRestoreSessionStore, applyReconciliation, assertRailgunSpendSafeguards, buildInventory, confirmRailgunBackup, decodeInventory, encodeInventory, intentClass,
  isRecoveryError, nextInventoryFrom, readRestorePhase, restoreRailgunWallet, type RailgunRecoveryInventory, type RailgunRestorePort, type RestoreReport,
  type VerifiedBackupConfirmation, type VerifiedRailgunInventory,
} from './recovery/index.js';
import { contextOf, foreignTx, h32, intentOf, restorePortOver, sealed } from './remediation.testutil.js';
import {
  DEPOSITOR, EXIT, FakeChain, NOW, PAYEE, PAYER, PAYER_0ZK, SUBMITTER, TOKEN, authorizeReviewed, capturedVerifier, fakePort, harness, lower, mutateTransact, receiptOf, spendReceipt,
  syntheticDeployment, transferProved, verifiedInventory, type Harness,
} from './testkit.testutil.js';

export type Kind = 'transfer' | 'deposit';
export type EventName =
  | 'pay' | 'crash' | 'own' | 'own-reverts' | 'copy' | 'copy-reverts' | 'wrap' | 'other' | 'reorg' | 'wait' | 'long-wait' | 'rpc-down' | 'logs-down' | 'logs-refused' | 'rpc-up'
  | 'reconcile' | 'abandon' | 'abandon-told' | 'export' | 'received' | 'late-birth' | 'lose' | 'back' | 'repair' | 'restore' | 'restore-blind' | 'restore-accept';
/** `who`: which payment, counted from the latest one. `n`: the variant of the event. */
export type Event = readonly [name: EventName, who: number, n: number];
type Part = EventName | readonly [EventName, number];
/** What a run is made of: single events, and sequences about one payment that only matter as a whole. Some variants are fixed. */
export const FRAGMENTS: readonly (readonly Part[])[] = [
  ['pay'], ['pay'], ['pay'], [['pay', 3]], ['crash'], ['own'], ['own-reverts'], ['copy'], ['copy-reverts'], ['wrap'], ['other'], ['reorg'], ['wait'], ['long-wait'], ['rpc-down'], ['logs-down'],
  ['logs-refused'], ['rpc-up'], ['rpc-up'], ['reconcile'], ['reconcile'], ['abandon'], ['abandon-told'], ['export'], ['lose'], ['back'], ['repair'], ['repair'], ['restore'], ['restore-blind'],
  ['own', 'wait', 'wait', ['reconcile', 1]], ['reconcile', 'abandon-told'], ['wait', 'wait', 'wait', 'abandon'], ['wrap', 'wait', 'wait', 'reconcile'], ['other', 'wait', 'wait', 'reconcile'],
  ['copy', ['reconcile', 2], 'reorg', ['reconcile', 0], 'copy-reverts'], ['own-reverts', 'copy', 'wait', 'wait'], ['own-reverts', 'copy', 'wait', 'wait', 'logs-down', ['reconcile', 1]],
  ['repair', 'other', 'wait', 'wait', 'reconcile', 'abandon-told'], ['other', 'wait', 'wait', 'repair', 'abandon-told'], ['crash', 'export'], ['lose', ['restore', 1], 'wait', 'wait', 'restore-accept'], [['restore-blind', 1], 'wait', 'wait', 'restore-accept'], ['back', 'restore'],
  ['late-birth'], ['received'], ['own', 'wait', 'wait', 'late-birth', 'repair', 'wait', 'wait', 'wait', 'abandon'], ['received', ['pay', 0], ['own', 0], ['reconcile', 1], 'export'],
  ['wrap', ['reconcile', 3], 'export', 'lose', 'wait', ['restore', 1]], ['copy', ['reconcile', 2], 'reorg', 'wait', 'wait', 'copy-reverts', ['reconcile', 0], 'abandon'],
  ['lose', ['restore', 1], 'wait', 'wait', ['restore-accept', 40], 'back', ['restore', 1]], ['own', 'lose', ['restore', 1], 'wait', 'wait', ['restore-accept', 41]],
];
/** The proxy exists from the first block. The recovery module needs that once a creation block is too late. */
const DEPLOYED = { 31337: 0 };
const DEPTH = 3n;
/** Finds a note that no event used, so the wallet can pay in the end. */
const FRESH_NOTE = 9;
const noteOf = (n: number): Hex => (n === 0 ? lower(CAPTURE.transfer.nullifiers[0] as string) : h32(0x4000 + n));

/** One payment attempt and everything that can happen to it on chain. */
interface Attempt {
  readonly d: string;
  readonly kind: Kind;
  readonly hashes: Readonly<Record<'own' | 'copy' | 'wrap' | 'other', Hex>>;
  readonly note: Hex | null;
  commitments: readonly Hex[];
  npk: Hex | null;
  /** The transaction left `authorize`. */
  handedOut: boolean;
  /** The vault has listed it. */
  exported: boolean;
  /** A deposit judged `failed`. The user could still send its calldata again: a documented residual (AB2-R3-08), left out here. */
  over: boolean;
  /** The user gave it up after being told that it may be on chain already. */
  told: boolean;
  /** Part of that: the notes were spent by an unknown transaction and the user said "it may be paid". */
  mayBePaid: boolean;
  last: ReconcileResult | null;
  /** The state of the chain and the journal when `last` offered an abandon. */
  offer: string | null;
}

const fault = (e: unknown): string => {
  if (isRailgunError(e) || isRecoveryError(e)) return `${e.code}/${e.reason}`;
  if (e instanceof SettlementError) return e.code;
  throw e; // an untyped error is a bug
};

export class Model {
  public readonly trace: string[] = [];
  /** What the run reached; the test checks that the events are not all refused. */
  public readonly reached = new Set<string>();
  private readonly chain = new FakeChain();
  private readonly attempts: Attempt[] = [];
  private readonly mined = new Map<Hex, { readonly a: Attempt; readonly ok: boolean; readonly at: bigint }>();
  private readonly down = new Set<'rpc' | 'logs' | 'wide-logs'>();
  private readonly healthy: Pick<FakeChain, 'getTransactionReceipt' | 'getTransaction'>;
  private sessions = new InMemoryRestoreSessionStore();
  private lost: InMemoryIntentJournal | null = null;
  private h!: Harness;
  private vault!: VerifiedRailgunInventory;
  private confirmation!: VerifiedBackupConfirmation;
  private report: RestoreReport | null = null;
  private armed = false;
  private crash = false;
  private next = { note: 0, serial: 0 };
  /** The user decided to pay although an earlier payment may exist: two payments are then no defect. */
  private informed = false;

  private constructor() {
    const { chain, down } = this;
    this.healthy = { getTransactionReceipt: chain.getTransactionReceipt.bind(chain), getTransaction: chain.getTransaction.bind(chain) };
    const logs = chain.getLogs.bind(chain);
    chain.getTransactionReceipt = (x) => (down.has('rpc') ? Promise.resolve(null) : this.healthy.getTransactionReceipt(x));
    chain.getTransaction = (x) => (down.has('rpc') ? Promise.resolve(null) : this.healthy.getTransaction(x));
    chain.getLogs = (q) => (down.has('rpc') || down.has('logs') || (down.has('wide-logs') && q.toBlock - q.fromBlock >= 200n) ? Promise.reject(new Error('refused')) : logs(q));
  }

  public static async start(): Promise<Model> {
    const m = new Model();
    const { inventory, fingerprint } = await verifiedInventory(PAYER_0ZK, 31337, Number(m.chain.block));
    m.vault = inventory;
    m.confirmation = await confirmRailgunBackup({ walletFingerprint: fingerprint, port: { deriveRailgunAddress: () => Promise.resolve(PAYER_0ZK) }, now: NOW - 60 });
    await m.open(new InMemoryIntentJournal());
    return m;
  }

  // ------------------------------------------------------------------------------------------------- the device

  private opened = 0;
  private async open(journal: InMemoryIntentJournal): Promise<void> {
    this.opened++;
    this.armed = false; // the factory tests the real verifier
    this.h = await harness({
      chain: this.chain, journal,
      over: {
        ...sealed, deployment: syntheticDeployment({ minConfirmations: Number(DEPTH) }), verifier: (vk, s, p) => (this.armed ? Promise.resolve(true) : capturedVerifier(vk, s, p)),
        recoveryState: async () => ({
          inventory: this.vault, backupConfirmation: this.confirmation, local: await (await this.port()).readLocalState(31337), policy: { ...DEFAULT_SPEND_SAFEGUARD_POLICY, allowAcceptedJournalLoss: true },
          restorePhase: await readRestorePhase(this.sessions, this.vault.walletFingerprint), deploymentBlocks: DEPLOYED,
        }),
      },
      portOver: { proveTransfer: () => this.prove(journal), populateShield: () => this.shield() },
    });
    this.armed = true;
  }
  private port(): Promise<RailgunRestorePort> {
    return restorePortOver(Object.assign(Object.create(this.chain) as FakeChain, this.healthy), PAYER_0ZK);
  }
  private random(k: number): Hex {
    return `0x${(this.next.serial * 4 + k + 1).toString(16).padStart(32, '0')}`;
  }
  private prove(journal: InMemoryIntentJournal) {
    if (this.crash) {
      const cas = journal.compareAndSet.bind(journal);
      journal.compareAndSet = () => Promise.reject(new Error('the tab is gone'));
      this.restoreJournal = () => { journal.compareAndSet = cas; };
      return Promise.reject(new Error('the tab is gone'));
    }
    const p = transferProved();
    const outputs = p.outputs.map((o, k) => ({ ...o, random: this.random(k) }));
    const commitments = outputs.map((o) => h32Big(noteCommitment(notePublicKey(o.role === 'recipient' ? PAYEE : PAYER, BigInt(o.random)), BigInt(TOKEN), o.value)));
    const nullifiers = [noteOf(this.next.note)];
    this.made = { commitments, npk: null };
    return Promise.resolve({ ...p, nullifiers, outputs, transaction: { ...p.transaction, data: mutateTransact(p.transaction.data, (t) => ({ ...t, nullifiers, commitments })) } });
  }
  private async shield() {
    const pop = await fakePort().populateShield({ chainId: 31337, token: TOKEN, amount: 1_000_000n, recipient: PAYER_0ZK, from: DEPOSITOR });
    const random = this.random(0);
    const npk = h32Big(notePublicKey(PAYER, BigInt(random)));
    this.made = { commitments: [], npk };
    return { ...pop, random, shield: { ...pop.shield, data: pop.shield.data.replace(CAPTURED_NPK, npk.slice(2)) as Hex } };
  }
  private made: { readonly commitments: readonly Hex[]; readonly npk: Hex | null } = { commitments: [], npk: null };
  private restoreJournal: () => void = () => undefined;

  // -------------------------------------------------------------------------------------------------- the chain

  private landed(a: Attempt): boolean {
    return (['own', 'copy', 'wrap'] as const).some((k) => this.mined.get(a.hashes[k])?.ok === true);
  }
  private isFinal(at: bigint): boolean {
    return this.chain.block - at + 1n >= DEPTH;
  }
  private mine(a: Attempt | undefined, which: keyof Attempt['hashes'], ok: boolean): void {
    if (a === undefined || !a.handedOut || a.over || (which === 'other' && a.note === null)) return;
    const hash = a.hashes[which];
    if (this.mined.has(hash)) return;
    const works = ok && !(a.note !== null && this.chain.spent.has(`0:${a.note}`));
    this.mined.set(hash, { a, ok: works, at: this.chain.block });
    const base: ChainReceipt = a.note !== null ? spendReceipt(hash, this.chain.block, [[a.note]], which === 'other' ? [h32(8)] : a.commitments)
      : { ...receiptOf(CAPTURE.shield), transactionHash: hash, blockNumber: this.chain.block };
    const logs = base.logs.map((l) => (l.topics[0] === SHIELD_TOPIC ? { ...l, data: l.data.replace(CAPTURED_NPK, (a.npk ?? '0x').slice(2)) as Hex } : l));
    this.chain.receipts.set(hash, { ...base, status: works ? 'success' : 'reverted', logs: works ? logs : [], ...(which === 'wrap' ? { to: EXIT } : {}) });
    this.sync();
  }
  private sync(): void {
    this.chain.spent.clear();
    for (const { a, ok } of this.mined.values()) if (ok && a.note !== null) this.chain.spent.add(`0:${a.note}`);
  }

  // --------------------------------------------------------------------------------------------------- the user

  private async records(): Promise<ReadonlyMap<string, JournalRecord>> {
    return new Map((await this.h.guard.records()).map((r) => [r.intentDigest, r]));
  }
  /** Runs one call, notes its outcome and checks that every record still tells the truth. */
  private async call<T>(name: string, a: Attempt | null, f: () => Promise<T>, plain = true): Promise<T | string> {
    const before = await this.records();
    const out = await f().catch(fault);
    const after = await this.records();
    this.trace.push(`${name}${a === null ? '' : ` #${String(this.attempts.indexOf(a))}`}: ${typeof out === 'string' ? out : 'ok'} [${[...after.values()].map((r) => r.state).join()}]`);
    for (const x of this.attempts) {
      const state = after.get(x.d)?.state;
      if (state === undefined || state === before.get(x.d)?.state) continue;
      this.reached.add(state);
      x.over = state === 'failed' && x.kind === 'deposit';
      if (state === 'confirmed' && !this.landed(x)) throw new Error('a payment that is not on chain is reported as confirmed');
      if (state === 'failed' && this.landed(x)) throw new Error('a landed payment is reported as failed');
      if (state === 'abandoned' && plain && this.landed(x) && !this.down.has('rpc')) throw new Error('a landed payment is given up without a warning');
    }
    return out;
  }

  private async pay(kind: Kind, note: number, how: { readonly crash?: boolean; readonly exportLater?: boolean } = {}): Promise<string> {
    this.next = { note, serial: this.next.serial + 1 };
    this.crash = how.crash === true;
    const i = intentOf(kind);
    const d = await intentDigest(i);
    const base = 0x1000_0000 + this.next.serial * 8;
    const a: Attempt = {
      d, kind, hashes: { own: h32(base), copy: h32(base + 1), wrap: h32(base + 2), other: h32(base + 3) }, note: kind === 'transfer' ? noteOf(note) : null,
      commitments: [], npk: null, handedOut: false, exported: false, over: false, told: false, mayBePaid: false, last: null, offer: null,
    };
    const before = await this.records();
    const repeats = this.attempts.some((x) => x.kind === kind && (before.get(x.d)?.state === 'confirmed' || (x.mayBePaid && before.get(x.d)?.state === 'abandoned')));
    let out = await this.call('pay', null, () => authorizeReviewed(this.h, i, contextOf(kind)));
    if (repeats && typeof out !== 'string') throw new Error('a payment that is or may be made is repeated without a question');
    if (out === 'DUPLICATE_AUTHORIZATION/REPEAT_PAYMENT') {
      this.informed = true; // the user says yes
      this.reached.add('repeat');
      out = await this.call('pay again', null, () => authorizeReviewed(this.h, i, { ...contextOf(kind), repeatPayment: true }));
    }
    this.crash = false;
    this.restoreJournal();
    this.restoreJournal = () => undefined;
    Object.assign(a, this.made);
    if ((await this.records()).has(d)) this.attempts.push(a);
    if (typeof out === 'string') return out;
    a.handedOut = true;
    const [tx] = out.transactions.slice(-1);
    const from = kind === 'deposit' ? DEPOSITOR : SUBMITTER;
    this.chain.txs.set(a.hashes.own, foreignTx(a.hashes.own, tx!.data, from));
    this.chain.txs.set(a.hashes.copy, foreignTx(a.hashes.copy, tx!.data, kind === 'deposit' ? from : EXIT));
    this.chain.txs.set(a.hashes.wrap, foreignTx(a.hashes.wrap, '0xdeadbeef', from, EXIT));
    this.chain.txs.set(a.hashes.other, foreignTx(a.hashes.other));
    if (how.exportLater !== true) await this.export(); // the integration's duty after every journal write; it can be missed
    return 'accepted';
  }

  private async reconcile(a: Attempt, extra: { readonly txHash?: Hex; readonly previous?: VerifiedRailgunInventory; readonly searchFromBlock?: number } = {}): Promise<void> {
    a.offer = null;
    const out = await this.call(`reconcile${Object.keys(extra).join()}`, a, () => this.h.provider.reconcile({ intentDigest: a.d, ...extra }));
    const own = this.mined.get(a.hashes.own);
    // AB2-R3-04: the receipt is there and final. Without the logs only the search for a second copy is open.
    if (typeof out === 'string' && out.includes('RPC_UNAVAILABLE') && !this.down.has('rpc') && a.kind === 'deposit' && extra.txHash === a.hashes.own && own?.ok === false) throw new Error('a deposit that reverted has no answer without the logs');
    if (typeof out === 'string') return;
    a.last = out;
    if (out.abandonable) a.offer = this.now();
    if (out.possiblyPaidIn !== undefined) this.reached.add('possibly-paid');
    if (out.status === 'failed' && this.landed(a)) throw new Error('a landed payment is reported as failed');
  }
  private now(): string {
    return `${String(this.chain.block)} ${[...this.mined.keys()].join()} ${[...this.down].join()} ${String(this.opened)}`;
  }
  /** `told`: the user saw the last answer and accepts what it says. */
  private async abandon(a: Attempt, told: boolean): Promise<void> {
    const acks = !told || a.last === null ? {} : {
      ...(a.last.matchingDeposit === true ? { acknowledgeMatchingDeposit: true as const } : {}),
      ...(a.last.evidence === 'log-range-too-large' ? { acknowledgeUnsearched: true as const } : {}),
      ...(a.last.possiblyPaidIn !== undefined ? { acknowledgePossiblyPaid: true as const, txHashes: [a.last.possiblyPaidIn as Hex] } : {}),
    };
    const warned = Object.keys(acks).length > 0;
    const offered = a.offer === this.now();
    const out = await this.call(warned ? `abandon(${Object.keys(acks).join()})` : 'abandon', a, () => this.h.provider.abandon({ intentDigest: a.d, userAcknowledged: true, ...acks }), !warned);
    a.offer = null;
    if (typeof out === 'string') {
      if (offered) throw new Error('an abandon that the last answer offered is refused');
      return;
    }
    if (warned) a.told = true;
    if (a.last?.possiblyPaidIn !== undefined && warned) a.mayBePaid = true;
  }

  private async store(i: RailgunRecoveryInventory): Promise<void> {
    this.vault = await decodeInventory(await encodeInventory(i));
    for (const a of this.attempts) if (this.vault.intents.some((x) => x.intentDigest === a.d)) a.exported = true;
  }
  /** `received`: with a note that the wallet received in this block, found by a scan from the creation block. */
  private async export(received = false): Promise<void> {
    const block = Number(this.chain.block);
    await this.store(nextInventoryFrom(this.vault, {
      chainId: 31337, ...(await this.h.provider.recoveryBindings({ previous: this.vault })),
      ...(received ? { receivedActivity: { firstBlock: block, lastBlock: block, scannedFromBlock: this.vault.chains[0]!.creationBlock ?? 0 } } : {}),
    }));
  }
  /** The inventory of a wallet that was set up again: its creation block is this block, and nothing says that this is too late. */
  private async lateBirth(): Promise<void> {
    const { walletFingerprint, derivationIndex, usesMnemonicPassword, sequence, journalCoverage, journalRecordCount, journalLossAcceptance, chains, intents } = this.vault;
    const creationBlock = Number(this.chain.block);
    await this.store(buildInventory({
      walletFingerprint, derivationIndex, usesMnemonicPassword, sequence: sequence + 1, journalCoverage, journalRecordCount: journalRecordCount ?? null, journalLossAcceptance: journalLossAcceptance ?? null, intents,
      chains: chains.map((c) => ({ ...c, creationBlock, firstActivityBlock: null, lastActivityBlock: null, lastFullScanBlock: creationBlock })),
    }));
  }
  /** The last inventory holds the payment with its block, and it is still there: every later answer has to know that. */
  private seenLanded(a: Attempt): boolean {
    const i = this.vault.intents.find((x) => x.intentDigest === a.d);
    const at = i?.includedBlock === null ? undefined : this.mined.get(i?.txHash as Hex);
    return at?.a === a && at.ok;
  }
  /** The stored payload of `a` is damaged and rebuilt from the last inventory. */
  private async repair(a: Attempt): Promise<void> {
    const rec = (await this.records()).get(a.d);
    if (rec === undefined || !['may-be-on-chain', 'watched'].includes(intentClass(rec)) || !this.vault.intents.some((i) => i.intentDigest === a.d && i.txKeccak?.length !== 0)) return;
    await this.h.journal.compareAndSet(a.d, rec.version, { ...rec, version: rec.version + 1, payload: new Uint8Array([1, 2, 3]) });
    this.reached.add('repair');
    a.last = null;
    const landed = this.seenLanded(a);
    await this.reconcile(a, { previous: this.vault });
    const status = (a.last as ReconcileResult | null)?.status;
    if (landed && status !== undefined && !this.down.has('rpc') && !['included', 'confirmed'].includes(status)) throw new Error(`a repair forgets that the payment landed: ${status}`);
  }

  private async restore(how: { readonly journal: boolean; readonly accept?: 'loss' | 'all'; readonly store?: boolean; readonly lookup?: boolean }): Promise<RestoreReport | string> {
    const b = await this.h.provider.recoveryBindings({ previous: this.vault });
    const possiblyPaidAcknowledged = how.accept !== 'all' ? [] : (this.report?.reconciliations ?? [])
      .filter((r) => ['conflict', 'unresolved'].includes(r.outcome) && ['nullifiers-spent', 'receipt-unbound'].includes(r.evidence)).map((r) => r.intentDigest);
    const seen = new Set(this.attempts.filter((a) => this.seenLanded(a)));
    const port = await this.port();
    if (how.lookup === false) delete port.findShieldTransaction;
    const out = await this.call(`restore ${JSON.stringify(how)}`, null, async () => restoreRailgunWallet({
      inventory: this.vault, port, sessions: this.sessions, now: () => NOW, deploymentBlocks: DEPLOYED, railgunProxies: b.railgunProxies, minConfirmations: b.minConfirmations,
      ...(how.journal ? { journal: b.journal } : {}), ...(how.accept !== undefined ? { journalLossAcknowledged: true as const, possiblyPaidAcknowledged } : {}),
    }));
    if (typeof out === 'string') return out;
    this.report = out;
    this.reached.add(out.phase);
    for (const r of out.reconciliations) {
      const a = this.attempts.find((x) => x.d === r.intentDigest);
      if (a === undefined) throw new Error('a payment that nobody made');
      this.reached.add(r.detail ?? r.outcome);
      this.trace.push(`  #${String(this.attempts.indexOf(a))} ${r.evidence} ${r.outcome} ${r.detail ?? ''}`);
      const landed = this.landed(a);
      if (seen.has(a) && !['included', 'confirmed'].includes(r.outcome)) throw new Error(`a restore forgets that the payment landed: ${r.evidence} ${r.outcome}`);
      if (r.outcome === 'confirmed' && !landed) throw new Error('a restore confirms a payment that is not on chain');
      if (['failed', 'not-sent'].includes(r.outcome) && landed) throw new Error(`a restore reports a landed payment as ${r.outcome}`);
      if (r.detail === 'journal-loss-accepted' && landed) throw new Error('an accepted loss gives up a landed payment without a warning');
      if (r.detail === 'possibly-paid-acknowledged') a.told = true;
      const rec = how.journal ? (await this.records()).get(a.d) : undefined;
      if (r.outcome === 'not-sent' && rec?.everSubmitted === true) throw new Error('a restore says that a submitted payment was never sent');
      if (r.outcome === 'abandoned-watched' && rec !== undefined && intentClass(rec) === 'may-be-on-chain') throw new Error('a restore gives up a payment that the journal holds as open');
    }
    if (out.journalLossAccepted === true) this.informed = true; // payments of the lost journal are unknown from now on
    if (out.nextInventory === null || how.store === false) return out;
    await this.store(out.nextInventory);
    if (!how.journal) return out;
    for (const r of out.reconciliations) {
      const rec = (await this.records()).get(r.intentDigest);
      if (rec !== undefined) await this.call('apply', null, () => applyReconciliation(this.h.guard, rec, r));
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------------------ a run

  public async step([name, who, n]: Event): Promise<void> {
    const a = this.attempts.at(-1 - (who % Math.max(1, this.attempts.length)));
    const live = a !== undefined && (await this.records()).has(a.d) ? a : undefined;
    this.trace.push(`- ${name} ${String(who)} ${String(n)}`);
    switch (name) {
      case 'pay': await this.pay(n % 4 === 3 ? 'deposit' : 'transfer', n % 3 === 2 ? 1 : 0, { exportLater: n % 5 === 4 }); break;
      case 'crash': await this.pay('transfer', 0, { crash: true }); break;
      case 'own': this.mine(a, 'own', true); break;
      case 'own-reverts': this.mine(a, 'own', false); break;
      case 'copy-reverts': this.mine(a, 'copy', false); break;
      case 'copy': case 'wrap': case 'other': this.mine(a, name, true); break;
      case 'reorg':
        for (const [hash, m] of this.mined) if (!this.isFinal(m.at)) { this.mined.delete(hash); this.chain.receipts.delete(hash); }
        this.sync();
        break;
      case 'wait': this.chain.block += BigInt(1 + (n % 4)); break;
      case 'long-wait': this.chain.block += 60_000n; break;
      case 'rpc-down': this.down.add('rpc'); break;
      case 'logs-refused': this.down.add('wide-logs'); break;
      case 'logs-down': this.down.add('logs'); break;
      case 'rpc-up': this.down.clear(); break;
      case 'reconcile': if (live !== undefined) await this.reconcile(live, n % 4 === 0 ? {} : { txHash: live.hashes[(['own', 'own', 'copy', 'wrap', 'other'] as const)[n % 5]!] }); break;
      case 'abandon': if (live !== undefined) await this.abandon(live, false); break;
      case 'abandon-told': if (live !== undefined) await this.abandon(live, true); break;
      case 'export': await this.export(); break;
      case 'received': await this.export(true); break;
      case 'late-birth': await this.lateBirth(); break;
      case 'lose':
        this.lost = this.h.journal;
        // Payments made after the last export are unknown now (documented).
        if (this.attempts.some((x) => x.handedOut && !x.exported)) this.informed = true;
        if (n % 2 === 0) this.sessions = new InMemoryRestoreSessionStore();
        await this.open(new InMemoryIntentJournal());
        this.reached.add('lose');
        break;
      case 'back': if (this.lost !== null) { const j = this.lost; this.lost = this.h.journal; await this.open(j); this.reached.add('back'); } break;
      case 'repair': if (live !== undefined) await this.repair(live); break;
      case 'restore': await this.restore({ journal: true, store: n % 4 !== 0 }); break;
      case 'restore-blind': await this.restore({ journal: false, store: n % 4 !== 0 }); break;
      case 'restore-accept': await this.restore({ journal: n % 3 !== 0, accept: n % 5 < 2 ? 'loss' : 'all', store: n % 4 !== 0, lookup: n % 7 !== 6 }); break;
    }
  }

  /**
   * The way out that the README describes, with a working RPC, enough blocks and a user who answers every question. After it no
   * payment is open, the spend gate passes and the wallet can pay again.
   */
  public async settle(): Promise<void> {
    this.trace.push('- settle');
    this.down.clear();
    for (let round = 0; round < 3; round++) {
      this.chain.block += 10n;
      for (const a of this.attempts) {
        const open = async (): Promise<boolean> => {
          const r = (await this.records()).get(a.d);
          // a watched payment whose notes are spent for good still has a question for the user (AB2-R3-02)
          return r !== undefined && (!['confirmed', 'failed', 'abandoned'].includes(r.state) || (a.last?.possiblyPaidIn !== undefined && a.last.status === 'needs-scan'));
        };
        const rec = (await this.records()).get(a.d);
        if (rec === undefined || intentClass(rec) === 'final') continue;
        for (const extra of [{}, { searchFromBlock: 1000 }, ...Object.values(a.hashes).filter((x) => this.mined.has(x)).map((txHash) => ({ txHash })), {}]) {
          await this.reconcile(a, extra);
          if (a.last?.possiblyPaidIn !== undefined) break; // a question for the user
        }
        if (await open()) await this.abandon(a, true);
        if (await open()) {
          await this.reconcile(a, { searchFromBlock: 1000 });
          await this.abandon(a, true);
        }
      }
      await this.export();
      for (let k = 0; k < 4; k++) {
        const r = await this.restore({ journal: true, ...(k > 1 ? { accept: 'all' as const } : {}) });
        if (typeof r !== 'string' && r.phase === 'restored' && (r.journalCoverage === 'complete' || r.journalLossAccepted === true)) break;
        this.chain.block += 5n;
      }
      await this.export();
    }
    const records = await this.records();
    for (const a of this.attempts) {
      const state = records.get(a.d)?.state;
      if (state === undefined) continue;
      if (!['confirmed', 'failed', 'abandoned'].includes(state)) throw new Error(`no way out of ${state}`);
      // A deposit that a smart account wrapped cannot be told apart: the last answer has to say so (AB2-NEW-07).
      const told = a.told || a.last?.matchingDeposit === true;
      if (this.landed(a) && state !== 'confirmed' && !(state === 'abandoned' && told)) throw new Error(`a landed payment ends as ${state}`);
    }
    if (this.report?.phase !== 'restored') throw new Error('no way out of the restore');
    const b = await this.h.provider.recoveryBindings({ previous: this.vault });
    await this.call('gate', null, async () => {
      assertRailgunSpendSafeguards({
        inventory: this.vault, chainId: 31337, backupConfirmation: this.confirmation, openJournal: b.journal, journalRecordCount: b.journalRecordCount, headBlock: Number(this.chain.block), now: NOW,
        local: await (await this.port()).readLocalState(31337), restorePhase: await readRestorePhase(this.sessions, this.vault.walletFingerprint),
        policy: { ...DEFAULT_SPEND_SAFEGUARD_POLICY, allowAcceptedJournalLoss: true }, deploymentBlocks: DEPLOYED,
      });
    }).then((r) => { if (typeof r === 'string') throw new Error(`no way out of the spend gate: ${r}`); });
    // One payment too many: the same transfer landed twice and nobody was asked.
    const paid = this.attempts.filter((a) => a.kind === 'transfer' && this.landed(a));
    if (paid.length > 1 && !this.informed && !paid.some((a) => a.told)) throw new Error('paid twice without a question');
    const answers: string[] = [];
    for (const note of [FRESH_NOTE, 0, 1, 2]) {
      const r = await this.pay('transfer', note);
      if (r === 'accepted') return;
      answers.push(r);
    }
    throw new Error(`the wallet cannot pay any more: ${answers.join()}`);
  }
}

const h32Big = (v: bigint): Hex => `0x${v.toString(16).padStart(64, '0')}`;
const CAPTURED_NPK = h32Big(notePublicKey(PAYER, BigInt(CAPTURE.shield.random))).slice(2);
