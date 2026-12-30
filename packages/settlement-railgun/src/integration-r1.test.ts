// R1 integration-round tests (GP-RAILGUN-01, int-r1): the adapter (worker B) wired to the hardened recovery API
// (worker C) and to the settlement-provider follow-ups. Each test name starts with the finding id it closes. Written
// before the wiring (red log in the int-r1 report).
import {
  SettlementGuard, SettlementError, createIntent, createNetworkPolicy, intentDigest, validateGuarantees, type Operation, type SettlementIntent,
} from '@ghostpay/settlement-provider';
import { officialArtifactPins } from './artifacts.js';
import { keccak256, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { RailgunProviderOptions, RailgunRecoveryState } from './provider.js';
import {
  InMemoryRestoreSessionStore, applyReconciliation, buildInventory, decodeInventory, encodeInventory, railgunWalletFingerprint,
  restoreRailgunWallet, type LocalEngineState, type RailgunRestorePort, type ReceiptEvidence,
} from './recovery/index.js';
import {
  DEPOSITOR, EXIT, FIX, FakeChain, NOW, PAYEE_0ZK, PAYER_0ZK, POI_LIST_KEY, PROXY, SUBMITTER, authorizeReviewed, capturedVerifier, harness, lower, mutateTransact, receiptOf,
  syntheticDeployment, transferProved, type Harness, type HarnessOptions,
} from './testkit.testutil.js';

const intent = (operation: Operation, amount: bigint, recipient: string, over: Partial<SettlementIntent> = {}): SettlementIntent => createIntent({
  providerId: 'railgun-v2', operation, submission: 'self-submission', chainId: 31337, asset: lower(CAPTURE.token.address), amount, recipient, createdAt: NOW,
  expiresAt: NOW + 600, ...over,
});
const deposit = () => intent('deposit', 1_000_000n, PAYER_0ZK);
const transfer = () => intent('private-transfer', 250_000n, PAYEE_0ZK);
const withdrawal = () => intent('withdrawal', 100_000n, EXIT);
const H = (s: string): Hex => lower(s);
const transferHash = H(CAPTURE.transfer.receipt.transactionHash);
const unshieldHash = H(CAPTURE.unshield.receipt.transactionHash);
const shieldHash = H(CAPTURE.shield.receipt.transactionHash);
const NULLIFIER = lower(CAPTURE.transfer.nullifiers[0] as string);

async function err(p: unknown): Promise<string> {
  try {
    await (typeof p === 'function' ? (p as () => unknown)() : p);
  } catch (e) {
    if (isRailgunError(e)) return `${e.code}/${e.reason}`;
    if (e instanceof SettlementError) return `${e.code}${'reason' in e ? `/${String((e as { reason: unknown }).reason)}` : ''}`;
    return `non-settlement:${String(e)}`;
  }
  return 'accepted';
}

async function submitted(op: 'transfer' | 'withdrawal' | 'deposit', h: HarnessOptions = {}) {
  const s = await harness({ ...h, ...(op === 'withdrawal' ? { wallet: 'payee' as const } : {}) });
  const i = op === 'transfer' ? transfer() : op === 'withdrawal' ? withdrawal() : deposit();
  const out = await authorizeReviewed(s, i, { from: op === 'deposit' ? DEPOSITOR : SUBMITTER });
  return { ...s, i, d: await intentDigest(i), out };
}
const stateOf = async (s: Harness): Promise<RailgunRecoveryState> => (s.options.recoveryState as NonNullable<RailgunProviderOptions['recoveryState']>)();

// ------------------------------------------------------------------------------------------------ spend gate wiring

describe('RG-REC-01 / RG-REC-02 / RG-REC-03 / RG-REC-04: the spend gate gets the hardened recovery inputs', () => {
  it('RG-REC-03: a look-alike backup confirmation is refused through the provider; the branded one passes', async () => {
    const s = await harness();
    const st = await stateOf(s);
    expect(st.backupConfirmation).not.toBeNull();
    const plain = { ...st.backupConfirmation } as never;
    const lookAlike = await harness({ over: { recoveryState: () => Promise.resolve({ ...st, backupConfirmation: plain }) } });
    expect(await err(authorizeReviewed(lookAlike, transfer(), { from: SUBMITTER }))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect((await authorizeReviewed(s, transfer(), { from: SUBMITTER })).operation).toBe('private-transfer');
  });
  it('RG-REC-03 / RG-REC-04: local engine state must name the pinned wallet and a scan lower bound at or below the plan start', async () => {
    const s = await harness();
    const st = await stateOf(s);
    const local = (l: Partial<LocalEngineState>) => harness({ over: { recoveryState: () => Promise.resolve({ ...st, local: { ...st.local, ...l } }) } });
    const noFp = { ...st.local } as Record<string, unknown>;
    delete noFp['walletFingerprint'];
    const noFingerprint = await harness({ over: { recoveryState: () => Promise.resolve({ ...st, local: noFp as unknown as LocalEngineState }) } });
    expect(await err(authorizeReviewed(noFingerprint, transfer(), { from: SUBMITTER }))).toBe('RECOVERY_SAFEGUARD_UNMET/ENGINE_WALLET_MISMATCH');
    const otherFp = await railgunWalletFingerprint(PAYEE_0ZK);
    expect(await err(authorizeReviewed(await local({ walletFingerprint: otherFp }), transfer(), { from: SUBMITTER }))).toBe('RECOVERY_SAFEGUARD_UNMET/ENGINE_WALLET_MISMATCH');
    expect(await err(authorizeReviewed(await local({ scannedFromBlock: null }), transfer(), { from: SUBMITTER }))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
    expect(await err(authorizeReviewed(await local({ scannedFromBlock: 1 }), transfer(), { from: SUBMITTER }))).toBe('RECOVERY_SAFEGUARD_UNMET/SCAN_INCOMPLETE');
  });
  it('RG-REC-01: the gate sees every journal record (released ones included) and the live record count', async () => {
    const a = await submitted('deposit');
    // The deposit lands and is released: the journal keeps the record, released.
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: shieldHash })).status).toBe('confirmed');
    const rec = await a.journal.get(a.d);
    await a.guard.release(a.d, rec?.version as number);
    // The live inventory recorded 1 journal record; the gate must count the released one too.
    const s = await harness({ chain: a.chain, journal: a.journal, wallet: 'payee' });
    const snapshot = await stateOf(s);
    expect(snapshot.inventory.journalRecordCount).toBe(1);
    expect(snapshot.inventory.intents).toEqual([]);
    expect((await authorizeReviewed(s, withdrawal(), { from: SUBMITTER })).operation).toBe('withdrawal');
    // A journal that lost records (replaced storage) is caught by the count alone.
    const fresh = await harness({ chain: a.chain, wallet: 'payee', over: { recoveryState: () => Promise.resolve(snapshot) } });
    expect(await err(authorizeReviewed(fresh, withdrawal(), { from: SUBMITTER }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
  });
  it('RG-REC-01 / W6-04: a watched abandoned intent must be in the inventory; then it does not block other spends', async () => {
    const a = await submitted('transfer', { inventory: 'snapshot' });
    a.chain.block += 2n;
    await a.provider.abandon({ intentDigest: a.d, userAcknowledged: true });
    expect(await err(authorizeReviewed(a, withdrawal(), { from: SUBMITTER }))).toBe('RECOVERY_SAFEGUARD_UNMET/INVENTORY_INCOMPLETE');
    const live = await harness({ chain: a.chain, journal: a.journal, wallet: 'payee' });
    expect((await stateOf(live)).inventory.intents.map((i) => [i.intentDigest, i.state, i.everSubmitted])).toEqual([[a.d, 'abandoned', true]]);
    expect((await authorizeReviewed(live, withdrawal(), { from: SUBMITTER })).operation).toBe('withdrawal');
  });
});

// ------------------------------------------------------------------------------------------------ recovery bindings

describe('RG-REC-06 / W6-03 / W6-10: recoveryBindings() feeds the inventory and restore', () => {
  it('RG-REC-06: inventory intents carry npk and txKeccak (deposits) or nullifiers and txKeccak (spends), plus the journal view', async () => {
    const a = await submitted('deposit');
    const b = await a.provider.recoveryBindings();
    expect(b.journal).toEqual([{ intentDigest: a.d, state: 'submitted', everSubmitted: true }]);
    expect(b.journalRecordCount).toBe(1);
    expect(b.railgunProxies).toEqual({ 31337: PROXY });
    expect(b.minConfirmations).toEqual({ 31337: 1 });
    expect(b.ownActivity).toBeNull();
    const shield = a.out.transactions.map((t) => keccak256(t.data));
    expect(b.intents[0]?.npk).toMatch(/^0x[0-9a-f]{64}$/);
    expect(b.intents).toEqual([{
      intentDigest: a.d, chainId: 31337, state: 'submitted', everSubmitted: true, txHash: null, nullifiers: [], includedBlock: null, txKeccak: shield,
      npk: b.intents[0]?.npk,
    }]);
    const t = await submitted('transfer');
    const bt = await t.provider.recoveryBindings();
    expect(bt.intents[0]).toMatchObject({ npk: null, nullifiers: [{ treeNumber: 0, nullifier: NULLIFIER }], txKeccak: [keccak256(CAPTURE.transfer.transaction.data)] });
    // The exported intents build a verified inventory (the format the gate and restore read).
    const inv = buildInventory({
      walletFingerprint: await railgunWalletFingerprint(PAYER_0ZK), derivationIndex: 0, usesMnemonicPassword: false, sequence: 1, journalCoverage: 'complete',
      journalRecordCount: bt.journalRecordCount, intents: bt.intents,
      chains: [{ chainId: 31337, creationBlock: 0, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }],
    });
    expect((await decodeInventory(await encodeInventory(inv))).intents).toHaveLength(1);
  });
  it('RG-REC-06: a reconciled receipt records its hash and block; final intents leave the export and become own activity', async () => {
    const a = await submitted('withdrawal', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.receipts.set(unshieldHash, receiptOf(CAPTURE.unshield));
    a.chain.block = BigInt(CAPTURE.unshield.receipt.blockNumber) + 1n;
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash })).state).toBe('included');
    const inc = await a.provider.recoveryBindings();
    expect(inc.minConfirmations).toEqual({ 31337: 3 });
    expect(inc.intents[0]).toMatchObject({ state: 'included', txHash: unshieldHash, includedBlock: CAPTURE.unshield.receipt.blockNumber });
    expect(inc.ownActivity).toEqual({ firstBlock: CAPTURE.unshield.receipt.blockNumber, lastBlock: CAPTURE.unshield.receipt.blockNumber });
    a.chain.block += 1n;
    expect((await a.provider.reconcile({ intentDigest: a.d, txHash: unshieldHash })).state).toBe('confirmed');
    const fin = await a.provider.recoveryBindings();
    expect(fin.intents).toEqual([]);
    expect(fin.journal).toEqual([{ intentDigest: a.d, state: 'confirmed', everSubmitted: true }]);
    expect(fin.ownActivity).toEqual({ firstBlock: CAPTURE.unshield.receipt.blockNumber, lastBlock: CAPTURE.unshield.receipt.blockNumber });
  });
  it('RG-REC-06 / W6-03 / W6-10: restore with the bindings attributes the bound Shield and applies it to the journal', async () => {
    const a = await submitted('deposit');
    a.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield));
    const b = await a.provider.recoveryBindings();
    const fp = await railgunWalletFingerprint(PAYER_0ZK);
    const inventory = await decodeInventory(await encodeInventory(buildInventory({
      walletFingerprint: fp, derivationIndex: 0, usesMnemonicPassword: false, sequence: 1, journalCoverage: 'complete', journalRecordCount: b.journalRecordCount,
      intents: b.intents, chains: [{ chainId: 31337, creationBlock: 0, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }],
    })));
    const port = restorePortOver(a, fp);
    const report = await restoreRailgunWallet({
      inventory, port, sessions: new InMemoryRestoreSessionStore(), now: () => NOW, journal: b.journal, railgunProxies: b.railgunProxies, minConfirmations: b.minConfirmations,
    });
    const rec = report.reconciliations.find((r) => r.intentDigest === a.d);
    expect(rec).toMatchObject({ outcome: 'confirmed', evidence: 'shield-event', recommendedState: 'confirmed' });
    const record = await a.journal.get(a.d);
    expect((await applyReconciliation(new SettlementGuard(a.journal), record!, rec!)).state).toBe('confirmed');
    // A foreign proxy in the bindings attributes nothing: the restore cannot confirm.
    const other = await restoreRailgunWallet({
      inventory, port: restorePortOver(a, fp), sessions: new InMemoryRestoreSessionStore(), now: () => NOW, journal: b.journal,
      railgunProxies: { 31337: EXIT }, minConfirmations: b.minConfirmations,
    });
    expect(other.reconciliations.find((r) => r.intentDigest === a.d)?.outcome).not.toBe('confirmed');
  });
  it('W6-10: the bindings carry the deployment depth (12 for a Sepolia-shaped deployment), which restore accepts; a lower one is refused', async () => {
    const SEPOLIA = 11155111;
    const chain = new FakeChain();
    chain.block = 6_000_000n;
    const s = await harness({
      chain,
      over: {
        deployment: syntheticDeployment({ id: 'sepolia-shaped-test', chainId: SEPOLIA, status: 'owner-approved', poiRequired: true, poiListKeys: [POI_LIST_KEY], artifacts: officialArtifactPins() }),
        approvalVerifier: () => true,
      },
      policy: createNetworkPolicy({ chainIds: [SEPOLIA], assets: [{ ...FIX, chainId: SEPOLIA, status: 'owner-approved' }] }),
      portOver: { status: () => Promise.resolve({ ready: true, chainId: SEPOLIA, proxy: PROXY, poiRequired: true }) },
    });
    const b = await s.provider.recoveryBindings();
    expect(b.minConfirmations).toEqual({ [SEPOLIA]: 12 });
    expect(b.railgunProxies).toEqual({ [SEPOLIA]: PROXY });
    const fp = await railgunWalletFingerprint(PAYER_0ZK);
    const inventory = await decodeInventory(await encodeInventory(buildInventory({
      walletFingerprint: fp, derivationIndex: 0, usesMnemonicPassword: false, sequence: 1, journalCoverage: 'complete', intents: [], journalRecordCount: 0,
      chains: [{ chainId: SEPOLIA, creationBlock: 0, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }],
    })));
    const args = { inventory, sessions: new InMemoryRestoreSessionStore(), now: () => NOW, journal: b.journal, railgunProxies: b.railgunProxies };
    expect((await restoreRailgunWallet({ ...args, port: restorePortOver(s, fp), minConfirmations: b.minConfirmations })).phase).toBe('restored');
    expect(await err(restoreRailgunWallet({ ...args, sessions: new InMemoryRestoreSessionStore(), port: restorePortOver(s, fp), minConfirmations: { [SEPOLIA]: 1 } }))).toBe('INVALID_INPUT');
  });
});

/** A restore port over the harness fake chain: receipts with `to`, `input` and logs, like the D harness must serve them. */
function restorePortOver(s: Pick<Harness, 'chain'>, fp: string): RailgunRestorePort {
  const local: LocalEngineState = { walletLoaded: true, scannedToBlock: Number(s.chain.block), scannedAt: NOW, walletFingerprint: fp, scannedFromBlock: 0 };
  return {
    deriveRailgunAddress: () => Promise.resolve(PAYER_0ZK),
    readLocalState: () => Promise.resolve(local),
    headBlock: () => Promise.resolve(Number(s.chain.block)),
    scan: async (_c, _from, checkpoint) => {
      await checkpoint(Number(s.chain.block));
      return Number(s.chain.block);
    },
    nullifierStatus: (_c, _t, n) => Promise.resolve(s.chain.spent.has(`0:${n}`) ? { spent: true, blockNumber: 1 } : { spent: false }),
    receipt: async (_c, h): Promise<ReceiptEvidence> => {
      const rc = await s.chain.getTransactionReceipt(h as Hex);
      const tx = await s.chain.getTransaction(h as Hex);
      if (rc === null || tx === null) return { status: 'not-found' };
      return { status: rc.status, blockNumber: Number(rc.blockNumber), to: rc.to, input: tx.input, logs: rc.logs };
    },
    findShieldTransaction: (_c, npk) => {
      for (const [h, r] of s.chain.receipts) {
        const rc = r as { logs: { data: string }[] };
        if (rc.logs.some((l) => l.data.includes(npk.slice(2)))) return Promise.resolve(h);
      }
      return Promise.resolve(null);
    },
  };
}

// ------------------------------------------------------------------------------------------------ abandon: reverted replayable

describe('W6-04 follow-up: a bound reverted spend with unspent nullifiers can be abandoned; retries stay exclusive', () => {
  it('W6-04: reconcile marks it abandonable at depth; abandon records the reverted-bound evidence and keeps it watched', async () => {
    const a = await submitted('transfer', { over: { deployment: syntheticDeployment({ minConfirmations: 3 }) } });
    a.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer, 'reverted'));
    a.chain.block = 1003n;
    // Not deep enough for the reverted receipt at block 1002 (depth 2 < 3).
    a.chain.receipts.set(transferHash, { ...receiptOf(CAPTURE.transfer, 'reverted'), blockNumber: 1002n });
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).toMatchObject({ status: 'pending', evidence: 'reverted-not-final', abandonable: false });
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [transferHash], userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.block = 1004n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).toMatchObject({ status: 'pending', evidence: 'reverted-replayable', abandonable: true });
    const ab = await a.provider.abandon({ intentDigest: a.d, txHashes: [transferHash], userAcknowledged: true });
    expect(ab).toMatchObject({ status: 'abandoned', state: 'abandoned', evidence: 'reverted-replayable' });
    expect((await a.guard.open()).find((x) => x.record.intentDigest === a.d)?.interruption.action).toBe('watch-late-inclusion');
    // The old calldata is replayed and lands: late inclusion is still recorded.
    a.chain.receipts.set(transferHash, { ...receiptOf(CAPTURE.transfer), blockNumber: 1004n });
    a.chain.block = 1010n;
    expect(await a.provider.reconcile({ intentDigest: a.d, txHash: transferHash })).toMatchObject({ status: 'confirmed', state: 'confirmed' });
  });
  it('W6-04: the reverted variant is refused for an unbound receipt, a spent nullifier, a deposit, or without acknowledgement', async () => {
    const a = await submitted('transfer');
    a.chain.block += 5n;
    a.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer, 'reverted'));
    a.chain.txs.set(transferHash, { hash: transferHash, from: EXIT, to: PROXY, input: CAPTURE.transfer.transaction.data });
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [transferHash], userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.txs.set(transferHash, { hash: transferHash, from: SUBMITTER, to: PROXY, input: CAPTURE.transfer.transaction.data });
    a.chain.spent.add(`0:${NULLIFIER}`);
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [transferHash], userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    a.chain.spent.clear();
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [transferHash], userAcknowledged: false as never }))).toBe('CONSENT_REQUIRED');
    a.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer));
    expect(await err(a.provider.abandon({ intentDigest: a.d, txHashes: [transferHash], userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    const dep = await submitted('deposit');
    dep.chain.block += 5n;
    dep.chain.receipts.set(shieldHash, receiptOf(CAPTURE.shield, 'reverted'));
    expect(await err(dep.provider.abandon({ intentDigest: dep.d, txHashes: [shieldHash], userAcknowledged: true }))).toBe('RECONCILIATION_REQUIRED');
    expect(await dep.provider.reconcile({ intentDigest: dep.d, txHash: shieldHash })).toMatchObject({ status: 'failed', state: 'failed' });
  });
  it('W6-04: while the old proof could land, a retry of the same payment is refused unless it spends the same notes; once they are spent, every retry is refused', async () => {
    const a = await submitted('transfer');
    a.chain.block += 5n;
    a.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer, 'reverted'));
    await a.provider.abandon({ intentDigest: a.d, txHashes: [transferHash], userAcknowledged: true });
    const p = transferProved();
    const other: Hex = `0x${'02'.repeat(32)}`;
    const otherNotes = { ...p, nullifiers: [other], transaction: { ...p.transaction, data: mutateTransact(p.transaction.data, (t) => ({ ...t, nullifiers: [other] })) } };
    let armed = false;
    const permissive: RailgunProviderOptions['verifier'] = (vk, sig, pr) => (armed ? Promise.resolve(true) : capturedVerifier(vk, sig, pr));
    const retry = await harness({ chain: a.chain, journal: a.journal, over: { verifier: permissive }, portOver: { proveTransfer: () => Promise.resolve(otherNotes) } });
    armed = true;
    expect(await err(authorizeReviewed(retry, transfer(), { from: SUBMITTER }))).toBe('RECONCILIATION_REQUIRED/RETRY_NOT_EXCLUSIVE');
    a.chain.spent.add(`0:${NULLIFIER}`);
    const again = await harness({ chain: a.chain, journal: a.journal });
    expect(await err(authorizeReviewed(again, transfer(), { from: SUBMITTER }))).toBe('RECONCILIATION_REQUIRED/NULLIFIER_SPENT');
    a.chain.spent.clear();
    const same = await harness({ chain: a.chain, journal: a.journal });
    expect((await authorizeReviewed(same, transfer(), { from: SUBMITTER })).operation).toBe('private-transfer');
  });
  it('W6-04: a nullifier only excludes within its tree, so a retry with the same nullifier value in another tree is not exclusive', async () => {
    // The nullifier is poseidon(nullifyingKey, leafIndex) (engine 9.9.1 transact-note.js:419-421) and the contract
    // keys spent nullifiers per tree (Commitments.sol:27 `nullifiers[tree][nullifier]`): equal values in two trees
    // are two notes, and both transactions could be included.
    const a = await submitted('transfer');
    a.chain.block += 5n;
    a.chain.receipts.set(transferHash, receiptOf(CAPTURE.transfer, 'reverted'));
    await a.provider.abandon({ intentDigest: a.d, txHashes: [transferHash], userAcknowledged: true });
    const p = transferProved();
    const otherTree = { ...p, transaction: { ...p.transaction, data: mutateTransact(p.transaction.data, (t) => ({ ...t, boundParams: { ...t.boundParams, treeNumber: 1 } })) } };
    a.chain.roots.add(`1:${CAPTURE.transfer.merkleRootAtSubmit.toLowerCase()}`);
    let armed = false;
    const permissive: RailgunProviderOptions['verifier'] = (vk, sig, pr) => (armed ? Promise.resolve(true) : capturedVerifier(vk, sig, pr));
    const retry = await harness({ chain: a.chain, journal: a.journal, over: { verifier: permissive }, portOver: { proveTransfer: () => Promise.resolve(otherTree) } });
    armed = true;
    expect(await err(authorizeReviewed(retry, transfer(), { from: SUBMITTER }))).toBe('RECONCILIATION_REQUIRED/RETRY_NOT_EXCLUSIVE');
  });
});

// ------------------------------------------------------------------------------------------------ RG-PRIV-02

describe('RG-PRIV-02: plaintext at rest is stated with the local-device observer', () => {
  it('RG-PRIV-02: every RAILGUN guarantee names local-device in atRest (prepared operations too)', async () => {
    const s = await harness();
    for (const op of ['deposit', 'private-transfer', 'withdrawal'] as const) {
      const g = validateGuarantees(s.provider.guarantees(op, 'self-submission'));
      expect(g.atRest?.map((x) => x.party)).toEqual(['local-device']);
      expect(g.atRest?.[0]?.items).toEqual(expect.arrayContaining(['amount', 'asset', 'balance', 'timing']));
    }
    expect(validateGuarantees(s.provider.guarantees('private-transfer', 'self-submission')).atRest?.[0]?.items).toEqual(expect.arrayContaining(['sender-recipient-link', 'recipient-shielded-address']));
    expect(validateGuarantees(s.provider.guarantees('withdrawal', 'self-submission')).atRest?.[0]?.items).toEqual(expect.arrayContaining(['recipient-public-address']));
    const prepared = await s.provider.prepareDeposit?.(deposit());
    expect(prepared?.guarantees.atRest?.[0]?.party).toBe('local-device');
  });
});
