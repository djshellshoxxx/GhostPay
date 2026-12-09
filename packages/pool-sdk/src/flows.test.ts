import { generateKeySet, encodeMetaAddress, checkAnnouncement } from '@ghostpay/core-crypto';
import { decodeAbiParameters, decodeFunctionData, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { poolAbi } from './abi.js';
import { buildAspTree, verifyAspSet } from './asp.js';
import { buildSpPayAnnounce } from './announce.js';
import { assertSignals, encodeRagequitCall, encodeWithdrawCall, commitmentOf, planDeposit, prepareRagequit, prepareWithdrawal, type PrepareWithdrawArgs } from './flows.js';
import { buildRagequitInputs, buildWithdrawInputs, expectedWithdrawSignals } from './inputs.js';
import { deriveNoteSecrets, noteCommitment, nullifierHash, type Note } from './notes.js';
import { A1, A2, A3, POOL, dep, foreignDeposit, synced, wd, withOther, withSeed } from './fixtures.testutil.js';
import { SP_OPTION_INFO, LIMIT_COPY, LIMIT_IDS, BANNED_COPY, TEST_POOL_LINE } from './options.js';
import { toCalldataProof } from './wire.js';
import { PoolTree } from './tree.js';
import { recoverNotes } from './recover.js';

function mkNote(index: number, value: bigint, label: bigint, leafIndex?: number): Note {
  const s = deriveNoteSecrets(withSeed, 31337, POOL, index);
  return { chainId: 31337, pool: POOL, index, value, label, ...s, ...(leafIndex === undefined ? {} : { leafIndex }) };
}

describe('asp', () => {
  it('verifies set root', () => {
    const labels = [5n, 6n, 7n];
    const root = buildAspTree(labels).root();
    const json = JSON.stringify({ version: 1, pool: POOL, chainId: 31337, labels: labels.map(String), policy: 'all', generatedAtBlock: 3 });
    const r = verifyAspSet(json, root);
    expect(r.labels).toEqual(labels);
    expect(r.set.pool).toBe(POOL);
    const bad = (s: string, root2 = root): unknown => { try { verifyAspSet(s, root2); return null; } catch (e) { return (e as { code: string }).code; } };
    expect(bad(json, root + 1n)).toBe('ASP_SET_MISMATCH');
    expect(bad('{')).toBe('ASP_SET_MISMATCH');
    expect(bad('5')).toBe('ASP_SET_MISMATCH');
    expect(bad('null')).toBe('ASP_SET_MISMATCH');
    expect(bad('{"version":2}')).toBe('ASP_SET_MISMATCH');
    expect(bad(JSON.stringify({ version: 1, pool: POOL, chainId: 31337, labels: ['x'], policy: 'a', generatedAtBlock: 1 }))).toBe('ASP_SET_MISMATCH');
    expect(bad(JSON.stringify({ version: 1, pool: POOL, chainId: 31337, labels: [5], policy: 'a', generatedAtBlock: 1 }))).toBe('ASP_SET_MISMATCH');
    expect(bad(JSON.stringify({ version: 1, pool: POOL, chainId: 31337, labels: ['21888242871839275222246405745257275088548364400416034343698204186575808495617'], policy: 'a', generatedAtBlock: 1 }))).toBe('ASP_SET_MISMATCH');
    expect(bad(JSON.stringify({ version: 1, pool: POOL, chainId: 31337, labels: ['0'], policy: 'a', generatedAtBlock: 1 }))).toBe('ASP_SET_MISMATCH');
    expect(bad(JSON.stringify({ version: 1, pool: 'not-an-address', chainId: 31337, labels: labels.map(String), policy: 'all', generatedAtBlock: 3 }))).toBe('ASP_SET_MISMATCH');
    expect(bad(JSON.stringify({ version: 1, pool: POOL, chainId: 1, labels: [], policy: 'a', generatedAtBlock: 1 }))).toBe('WRONG_CHAIN');
  });
});

describe('inputs', () => {
  const note = mkNote(0, 1000n, 77n);
  const tree = new PoolTree();
  for (let i = 0; i < 5; i++) tree.insert(BigInt(i + 100));
  tree.insert(noteCommitment(note));
  const ns = deriveNoteSecrets(withSeed, 31337, POOL, 1);
  it('builds without ASP and with ASP', () => {
    const i0 = buildWithdrawInputs({ note, tree, withdrawnValue: 400n, newNote: ns, context: 9n });
    expect(i0.aspEnabled).toBe('0');
    expect(i0.stateIndex).toBe('5');
    expect(i0.stateSiblings.length).toBe(32);
    expect(i0.ASPSiblings.every((x) => x === '0')).toBe(true);
    const e0 = expectedWithdrawSignals(i0);
    expect(e0.length).toBe(9);
    expect(e0[1]).toBe(nullifierHash(note.nullifier));
    expect(e0[2]).toBe(400n);
    const i1 = buildWithdrawInputs({ note, tree, asp: { labels: [1n, 77n, 3n] }, withdrawnValue: 1000n, newNote: ns, context: 9n });
    expect(i1.aspEnabled).toBe('1');
    expect(i1.ASPIndex).toBe('1');
    expect(i1.ASPRoot).toBe(buildAspTree([1n, 77n, 3n]).root().toString());
    expect(expectedWithdrawSignals(i1)[5]).toBe(1n);
  });
  it('rejects bad requests', () => {
    const base = { note, tree, withdrawnValue: 400n, newNote: ns, context: 9n };
    expect(() => buildWithdrawInputs({ ...base, withdrawnValue: 0n })).toThrow();
    expect(() => buildWithdrawInputs({ ...base, withdrawnValue: 1001n })).toThrow(/exceeds/);
    expect(() => buildWithdrawInputs({ ...base, newNote: { nullifier: note.nullifier, secret: 3n } })).toThrow(/new nullifier/);
    expect(() => buildWithdrawInputs({ ...base, asp: { labels: [1n] } })).toThrow(/association set/);
    expect(() => buildWithdrawInputs({ ...base, note: mkNote(9, 500n, 1n) })).toThrow(/not in the synced tree/);
    expect(() => buildWithdrawInputs({ ...base, context: -1n })).toThrow();
    expect(() => expectedWithdrawSignals({ ...buildWithdrawInputs(base), withdrawnValue: '2000' })).toThrow(/remainder/);
  });
  it('ragequit inputs', () => {
    const r = buildRagequitInputs(note);
    expect(r.expectedSignals).toEqual([noteCommitment(note), nullifierHash(note.nullifier), 1000n, 77n]);
    expect(r.inputs.value).toBe('1000');
  });
});

describe('announce', () => {
  it('builds an announcement the seller can find', () => {
    const keys = generateKeySet();
    const meta = encodeMetaAddress(keys);
    const token = '0x00000000000000000000000000000000000000c1';
    const { recipient, announce } = buildSpPayAnnounce(meta, undefined, token, 12345n);
    const [key, metadata] = decodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], announce);
    expect((metadata.length - 2) / 2).toBe(57);
    const chk = checkAnnouncement({ stealthAddress: recipient, ephemeralPublicKey: key, metadata }, keys.viewingSecret, keys.spendingPublicKey);
    expect(chk.matches).toBe(true);
    const nat = buildSpPayAnnounce(meta, undefined, zeroAddress, 5n);
    expect(nat.announce.length).toBeGreaterThan(100);
    expect(() => buildSpPayAnnounce(meta, undefined, token, 0n)).toThrow();
  });
});

describe('prepareWithdrawal', () => {
  const note0 = mkNote(0, 1000n, 77n);
  const d0 = dep(withSeed, 0, 1000n, 77n, 2n, 0, A1);
  const evts = [foreignDeposit(1, 1n), d0];
  const base = (over: Partial<PrepareWithdrawArgs> = {}): PrepareWithdrawArgs => ({
    option: 'SP-EXIT',
    withSeed,
    synced: synced(evts, 2n),
    note: note0,
    scope: 123n,
    withdrawnValue: 400n,
    recipient: '0x00000000000000000000000000000000000000d1',
    submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: 10n },
    asp: { kind: 'none' },
    deadline: 9999n,
    newIndex: 1,
    minCrowd: 0,
    ...over,
  });
  it('SP-EXIT happy path', () => {
    const p = prepareWithdrawal(base());
    expect(p.withdrawal.relayerFee).toBe(10n);
    expect(p.withdrawal.announce).toBe('0x');
    expect(p.changeNote.value).toBe(600n);
    expect(p.expectedSignals[8]).toBe(p.context);
    const cd = encodeWithdrawCall(p.withdrawal, toCalldataProof({ pi_a: ['1', '2', '1'], pi_b: [['3', '4'], ['5', '6'], ['1', '0']], pi_c: ['7', '8', '1'] }, p.expectedSignals.map(String), 9));
    expect(decodeFunctionData({ abi: poolAbi, data: cd }).functionName).toBe('withdraw');
    // GPZK-10: a fresh self-submitter (A3), not the depositor A1.
    const withAsp = prepareWithdrawal(base({ asp: { kind: 'publisher', publisher: A2, labels: [77n] }, submitter: { kind: 'self', submitter: A3 } }));
    expect(withAsp.withdrawal.aspPublisher).toBe(A2);
    expect(withAsp.withdrawal.feeTo).toBe(zeroAddress);
    expect(withAsp.withdrawal.relayerFee).toBe(0n);
    expect(withAsp.inputs.aspEnabled).toBe('1');
  });
  it('guards', () => {
    const code = (o: Partial<PrepareWithdrawArgs>): string => { try { prepareWithdrawal(base(o)); return 'ok'; } catch (e) { return (e as { code: string }).code; } };
    expect(code({ note: { ...note0, spent: true } })).toBe('NOTE_SPENT');
    expect(code({ recipient: zeroAddress })).toBe('BAD_RECIPIENT');
    expect(code({ recipient: POOL })).toBe('BAD_RECIPIENT');
    expect(code({ recipient: A1 })).toBe('BAD_RECIPIENT');
    expect(code({ forbiddenRecipients: ['0x00000000000000000000000000000000000000d1'] })).toBe('BAD_RECIPIENT');
    expect(code({ announce: '0x1234' })).toBe('INVALID_INPUT');
    expect(code({ submitter: { kind: 'relayer', relayer: A2, feeTo: A2, fee: 41n }, maxFeeBps: 1000n })).toBe('FEE_TOO_HIGH');
    expect(code({ minCrowd: 50 })).toBe('CROWD_TOO_SMALL');
    expect(code({ minCrowd: 50, crowdConfirmed: true })).toBe('ok');
    expect(code({ asp: { kind: 'publisher', publisher: zeroAddress, labels: [77n] } })).toBe('INVALID_INPUT');
    expect(code({ withdrawnValue: 0n })).toBe('INVALID_INPUT');
    const s = synced([...evts, { kind: 'withdraw', blockNumber: 3n, logIndex: 0, txHash: d0.txHash, recipient: A2, value: 1n, relayerFee: 0n, spentNullifier: nullifierHash(note0.nullifier), newCommitment: 5n, aspPublisher: zeroAddress, aspRoot: 0n }], 3n);
    expect(code({ synced: s })).toBe('NOTE_SPENT');
  });
  it('rejects a stale unspent note after its commitment has been ragequit', () => {
    const mirror = synced([...evts, { kind: 'ragequit', blockNumber: 3n, logIndex: 0, txHash: d0.txHash, depositor: A1, commitment: commitmentOf(note0), label: note0.label, value: note0.value }], 3n);
    expect(recoverNotes(withSeed, mirror, 4).notes.find((n) => n.index === 0)?.spent).toBe(true);
    let accesses = 0;
    expect(() => prepareWithdrawal(base({ synced: mirror, withSeed: (f) => { accesses++; return withSeed(f); } }))).toThrow(/note was ragequit/);
    expect(accesses).toBe(0);
  });
  it('does not reject a note after an unrelated commitment has been ragequit', () => {
    const other = foreignDeposit(1, 1n);
    const mirror = synced([...evts, { kind: 'ragequit', blockNumber: 3n, logIndex: 0, txHash: d0.txHash, depositor: other.depositor, commitment: other.commitment, label: other.label, value: other.value }], 3n);
    expect(prepareWithdrawal(base({ synced: mirror })).changeNote.value).toBe(600n);
  });
  it('refuses a note from another permitted chain before preparing change', () => {
    expect(() => prepareWithdrawal(base({ note: { ...note0, chainId: 11155111 } }))).toThrow(/note chain differs/);
  });
  it('refuses a note from an unsupported chain', () => {
    expect(() => prepareWithdrawal(base({ note: { ...note0, chainId: 1 } }))).toThrow(/note chain differs/);
  });
  it('refuses a note from another pool even with the same commitment', () => {
    expect(() => prepareWithdrawal(base({ note: { ...note0, pool: A2 } }))).toThrow(/note pool differs/);
  });
  it('refuses a different recovery seed before preparing change', () => {
    expect(() => prepareWithdrawal(base({ withSeed: withOther }))).toThrow(/note does not match recovery seed and index/);
  });
  it('refuses an incorrect derivation index even with the same commitment', () => {
    expect(() => prepareWithdrawal(base({ note: { ...note0, index: 2 } }))).toThrow(/note does not match recovery seed and index/);
  });
  it('derives input and change in one seed scope and recovers the change from events', () => {
    let accesses = 0;
    const p = prepareWithdrawal(base({ withSeed: (f) => (++accesses === 1 ? withSeed : withOther)(f) }));
    expect(accesses).toBe(1);
    const mirror = synced([...evts, wd(nullifierHash(note0.nullifier), 400n, commitmentOf(p.changeNote), 3n)], 3n);
    const recovered = recoverNotes(withSeed, mirror, 4);
    expect(recovered.notes.find((n) => n.index === 1)).toMatchObject({ ...p.changeNote, spent: false });
    expect(recovered.nextIndex).toBe(2);
  });
  it.each([400n, 1000n])('refuses a known-spent change index when withdrawing %s', (withdrawnValue) => {
    const prior = mkNote(1, 200n, 88n);
    const zeroChange = mkNote(2, 0n, 88n);
    const mirror = synced([
      ...evts,
      dep(withSeed, 1, 200n, 88n, 3n),
      wd(nullifierHash(prior.nullifier), 200n, commitmentOf(zeroChange), 4n),
    ], 4n);
    const root = mirror.tree.root();
    const events = [...mirror.events];
    expect(mirror.isSpent(nullifierHash(prior.nullifier))).toBe(true);
    expect(() => prepareWithdrawal(base({ synced: mirror, newIndex: 1, withdrawnValue }))).toThrow(/change note nullifier is already spent/);
    expect(mirror.tree.root()).toBe(root);
    expect(mirror.events).toEqual(events);
    expect(mirror.lastBlock).toBe(4n);
  });
  it.each([400n, 1000n])('preserves fresh change and recovery bookkeeping when withdrawing %s', (withdrawnValue) => {
    const prior = mkNote(1, 200n, 88n);
    const zeroChange = mkNote(2, 0n, 88n);
    const mirror = synced([
      ...evts,
      dep(withSeed, 1, 200n, 88n, 3n),
      wd(nullifierHash(prior.nullifier), 200n, commitmentOf(zeroChange), 4n),
    ], 4n);
    const p = prepareWithdrawal(base({ synced: mirror, newIndex: 3, withdrawnValue }));
    expect(p.changeNote.value).toBe(note0.value - withdrawnValue);
    expect(mirror.isSpent(nullifierHash(p.changeNote.nullifier))).toBe(false);
    mirror.append([wd(nullifierHash(note0.nullifier), withdrawnValue, commitmentOf(p.changeNote), 5n)], 5n);
    const recovered = recoverNotes(withSeed, mirror, 5);
    expect(recovered.nextIndex).toBe(4);
    if (withdrawnValue === note0.value) {
      expect(recovered.notes.find((n) => n.index === 3)).toBeUndefined();
    } else {
      expect(recovered.notes.find((n) => n.index === 3)).toMatchObject({ ...p.changeNote, spent: false });
    }
  });
  it.each([400n, 1000n])('refuses a change index that already holds a live deposit when withdrawing %s', (withdrawnValue) => {
    // Index 1 is an unspent deposit: a change note there would share its nullifier, so one spend burns the other.
    const mirror = synced([...evts, dep(withSeed, 1, 200n, 88n, 3n)], 3n);
    const root = mirror.tree.root();
    const events = [...mirror.events];
    expect(mirror.isSpent(nullifierHash(mkNote(1, 200n, 88n).nullifier))).toBe(false);
    expect(() => prepareWithdrawal(base({ synced: mirror, newIndex: 1, withdrawnValue }))).toThrow(/change index already holds a deposit/);
    expect(prepareWithdrawal(base({ synced: mirror, newIndex: 2, withdrawnValue })).changeNote.index).toBe(2);
    expect(mirror.tree.root()).toBe(root);
    expect(mirror.events).toEqual(events);
  });
  it.each([400n, 1000n])('preserves same-input change-nullifier rejection when withdrawing %s', (withdrawnValue) => {
    expect(() => prepareWithdrawal(base({ newIndex: note0.index, withdrawnValue }))).toThrow(/change note must use a new nullifier/);
  });
  describe('change indexes consumed by ragequit', () => {
    const cases = [
      ['deposit', 400n], ['deposit', 1000n], ['change', 400n], ['change', 1000n],
    ] as const;
    function history(kind: 'deposit' | 'change') {
      const prior = mkNote(1, 200n, 88n);
      const ragequit = kind === 'deposit' ? prior : mkNote(2, 150n, 88n);
      const mirror = synced([
        ...evts,
        dep(withSeed, 1, 200n, 88n, 3n),
        ...(kind === 'deposit' ? [] : [wd(nullifierHash(prior.nullifier), 50n, commitmentOf(ragequit), 4n)]),
        { kind: 'ragequit', blockNumber: 5n, logIndex: 0, txHash: d0.txHash, depositor: A1,
          commitment: commitmentOf(ragequit), label: ragequit.label, value: ragequit.value },
      ], 5n);
      return { mirror, ragequit };
    }
    it.each(cases)('refuses reuse after a %s ragequit when withdrawing %s', (kind, withdrawnValue) => {
      const { mirror, ragequit } = history(kind);
      const events = [...mirror.events];
      const root = mirror.tree.root();
      // The consumed authority is present only in Ragequit, not in Withdrawn.
      expect(mirror.isSpent(nullifierHash(ragequit.nullifier))).toBe(false);
      expect(recoverNotes(withSeed, mirror, 5).notes.find((n) => n.index === ragequit.index)?.spent).toBe(true);
      expect(() => prepareWithdrawal(base({ synced: mirror, newIndex: ragequit.index, withdrawnValue }))).toThrow(/change note nullifier is already spent/);
      expect(mirror.events).toEqual(events);
      expect(mirror.tree.root()).toBe(root);
      expect(mirror.lastBlock).toBe(5n);
    });
    it.each(cases)('permits fresh change after a %s ragequit when withdrawing %s', (kind, withdrawnValue) => {
      const { mirror } = history(kind);
      const p = prepareWithdrawal(base({ synced: mirror, newIndex: 3, withdrawnValue }));
      expect(p.changeNote.value).toBe(note0.value - withdrawnValue);
      mirror.append([wd(nullifierHash(note0.nullifier), withdrawnValue, commitmentOf(p.changeNote), 6n)], 6n);
      const recovered = recoverNotes(withSeed, mirror, 5);
      expect(recovered.nextIndex).toBe(4);
      if (withdrawnValue === note0.value) {
        expect(recovered.notes.find((n) => n.index === 3)).toBeUndefined();
      } else {
        expect(recovered.notes.find((n) => n.index === 3)).toMatchObject({ ...p.changeNote, spent: false });
      }
    });
  });
  it('SP-PAY needs announce and may pay a depositor-linked S1', () => {
    expect(() => prepareWithdrawal(base({ option: 'SP-PAY' }))).toThrow(/announcement/);
    expect(() => prepareWithdrawal(base({ option: 'SP-PAY', announce: '0x' }))).toThrow(/announcement/);
    expect(() => prepareWithdrawal(base({ option: 'SP-PAY', announce: '0x1234', recipient: A1 }))).toThrow();
    const meta = encodeMetaAddress(generateKeySet());
    const { announce } = buildSpPayAnnounce(meta, undefined, '0x00000000000000000000000000000000000000c1', 390n);
    const p = prepareWithdrawal(base({ option: 'SP-PAY', announce, recipient: A1 }));
    expect(p.withdrawal.announce).toBe(announce);
  });
  it('assertSignals, ragequit, deposit', () => {
    const p = prepareWithdrawal(base());
    const proof = toCalldataProof({ pi_a: ['1', '2'], pi_b: [['3', '4'], ['5', '6']], pi_c: ['7', '8'] }, p.expectedSignals.map(String), 9);
    expect(() => assertSignals(p.expectedSignals, proof)).not.toThrow();
    expect(() => assertSignals(p.expectedSignals.slice(1), proof)).toThrow();
    expect(() => assertSignals([...p.expectedSignals.slice(0, 8), 1n], proof)).toThrow();
    expect(() => encodeWithdrawCall(p.withdrawal, { ...proof, pubSignals: [1n] })).toThrow();
    const rq = prepareRagequit(note0);
    expect(rq.expectedSignals[0]).toBe(commitmentOf(note0));
    expect(() => prepareRagequit({ ...note0, spent: true })).toThrow(/spent/);
    expect(() => prepareRagequit({ ...note0, chainId: 1 })).toThrow(/testnet/);
    const rp = toCalldataProof({ pi_a: ['1', '2'], pi_b: [['3', '4'], ['5', '6']], pi_c: ['7', '8'] }, rq.expectedSignals.map(String), 4);
    expect(decodeFunctionData({ abi: poolAbi, data: encodeRagequitCall(rp) }).functionName).toBe('ragequit');
    expect(() => encodeRagequitCall({ ...rp, pubSignals: [1n] })).toThrow();
    const dp = planDeposit(withSeed, 31337, POOL, 0, 1000n);
    expect(decodeFunctionData({ abi: poolAbi, data: dp.data }).functionName).toBe('deposit');
    expect(() => planDeposit(withSeed, 31337, POOL, 0, 0n)).toThrow();
  });
});

describe('options and copy', () => {
  it('SP-GEN-3: option table honesty', () => {
    for (const info of Object.values(SP_OPTION_INFO)) {
      expect(info.testnetOnly).toBe(true);
      expect(info.doesNotHide).toEqual(LIMIT_IDS);
      for (const h of info.hides) {
        expect(['deposit', 'depositor', 'ip', 'anonymity']).not.toContain(h);
        expect(h).not.toMatch(/anonymity|network-address/);
      }
    }
    expect(SP_OPTION_INFO['SP-RQ'].hides).toEqual([]);
  });
  it('SP-UI-3: no banned wording', () => {
    for (const s of [...Object.values(LIMIT_COPY), TEST_POOL_LINE, JSON.stringify(SP_OPTION_INFO)]) expect(s).not.toMatch(BANNED_COPY);
    expect(Object.keys(LIMIT_COPY)).toEqual([...LIMIT_IDS]);
    expect('anonymous').toMatch(BANNED_COPY);
  });
});
