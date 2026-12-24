// GP-ZK-FINAL audit regressions (GPZK-03..08). Each block was written red-first against the #896 head.
import { encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { scrypt } from '@noble/hashes/scrypt.js';
import { zeroAddress, type Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { A1, A2, A3, POOL, dep, foreignDeposit, synced, wd, withSeed } from './fixtures.testutil.js';
import {
  BANNED_COPY,
  LIMIT_COPY,
  PoolRelayerClient,
  SP_OPTION_INFO,
  PoolSdkError,
  RECOVERY_GAP,
  buildSpPayAnnounce,
  commitment,
  deriveNoteSecrets,
  estimatePoolCrowd,
  exportSeedEncrypted,
  findSettledWithdrawal,
  importSeedEncrypted,
  inField,
  nullifierHash,
  planDeposit,
  planPaymentAmounts,
  precommitment,
  prepareRagequit,
  prepareWithdrawal,
  recoverNotes,
  restoreNotes,
  toRecord,
  parseProofWire,
  proofToWire,
  toCalldataProof,
  validateSpPayAnnounce,
  type Note,
  type NoteRecord,
  type PrepareWithdrawArgs,
  type SyncedPool,
} from './index.js';

const D1: Address = '0x00000000000000000000000000000000000000d1';

function codeOf(f: () => unknown): string | undefined {
  try {
    f();
  } catch (e) {
    return e instanceof PoolSdkError ? e.code : `non-sdk: ${String(e)}`;
  }
  return undefined;
}

async function codeOfAsync(f: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await f();
  } catch (e) {
    return e instanceof PoolSdkError ? e.code : `non-sdk: ${String(e)}`;
  }
  return undefined;
}

function noteAt(index: number, value: bigint, label: bigint): Note {
  return { chainId: 31337, pool: POOL, index, value, label, ...deriveNoteSecrets(withSeed, 31337, POOL, index) };
}

function exitArgs(mirror: SyncedPool, note: Note, extra: Partial<PrepareWithdrawArgs> = {}): PrepareWithdrawArgs {
  return {
    option: 'SP-EXIT',
    withSeed,
    synced: mirror,
    note,
    scope: 123n,
    withdrawnValue: note.value,
    recipient: D1,
    submitter: { kind: 'self', submitter: A3 },
    asp: { kind: 'none' },
    deadline: 9999n,
    newIndex: 50,
    crowdConfirmed: true,
    ...extra,
  };
}

describe('GPZK-03 duplicate-precommitment (shadowed) notes', () => {
  // Anyone who saw deposit 0 can deposit 1 wei with the same precommitment and a fresh label: two leaves, one
  // nullifier. Spending the dust burns that nullifier and locks the real deposit forever (withdraw and ragequit
  // share the spent set). The client must refuse to spend the smaller of two notes that share a nullifier.
  const real = dep(withSeed, 0, 1_000_000n, 71n, 1n, 0, A1);
  const dust = dep(withSeed, 0, 1n, 72n, 2n, 0, A2);
  const mirror = synced([real, dust, ...Array.from({ length: 3 }, (_, i) => foreignDeposit(i, 3n))], 3n);

  it('recoverNotes reports both leaves, which share one nullifier', () => {
    const rec = recoverNotes(withSeed, mirror, 5);
    expect(rec.notes.map((n) => n.value).sort()).toEqual([1n, 1_000_000n]);
    expect(new Set(rec.notes.map((n) => nullifierHash(n.nullifier))).size).toBe(1);
  });

  it('refuses to spend the dust sibling (NOTE_SHADOWED) and allows the larger one', () => {
    expect(codeOf(() => prepareWithdrawal(exitArgs(mirror, noteAt(0, 1n, 72n))))).toBe('NOTE_SHADOWED');
    expect(codeOf(() => prepareWithdrawal(exitArgs(mirror, noteAt(0, 1_000_000n, 71n), { withdrawnValue: 400_000n })))).toBeUndefined();
  });

  it('equal-value siblings stay spendable (either choice keeps the full value)', () => {
    const twin = dep(withSeed, 0, 1_000_000n, 73n, 2n, 1, A2);
    const m = synced([real, twin], 2n);
    expect(codeOf(() => prepareWithdrawal(exitArgs(m, noteAt(0, 1_000_000n, 73n))))).toBeUndefined();
  });
});

describe('GPZK-04 recovery scan does not stop at maxIndex while notes continue', () => {
  it('finds deposits past the default 200 indices and returns a free nextIndex', () => {
    const deps = Array.from({ length: 205 }, (_, i) => dep(withSeed, i, 10n, BigInt(10_000 + i), 1n, i));
    const rec = recoverNotes(withSeed, synced(deps, 1n));
    expect(rec.notes).toHaveLength(205);
    expect(rec.nextIndex).toBe(205);
  });

  it('accesses the seed once however far the scan extends', () => {
    const deps = Array.from({ length: 3 }, (_, i) => dep(withSeed, i * (RECOVERY_GAP - 1), 10n, BigInt(30_000 + i), 1n, i));
    let accesses = 0;
    const rec = recoverNotes((f) => { accesses += 1; return withSeed(f); }, synced(deps, 1n), 1);
    expect(rec.notes.map((n) => n.index)).toEqual([0, RECOVERY_GAP - 1, 2 * (RECOVERY_GAP - 1)]);
    expect(accesses).toBe(1);
  });

  it('extends past a gap shorter than RECOVERY_GAP and follows change notes found there', () => {
    const d0 = dep(withSeed, 0, 100n, 9n, 1n, 0);
    const d15 = dep(withSeed, 15, 50n, 8n, 1n, 1);
    const s15 = deriveNoteSecrets(withSeed, 31337, POOL, 15);
    const s30 = deriveNoteSecrets(withSeed, 31337, POOL, 30);
    const change = commitment(30n, 8n, precommitment(s30));
    const rec = recoverNotes(withSeed, synced([d0, d15, wd(nullifierHash(s15.nullifier), 20n, change, 2n)], 2n), 10);
    expect(rec.notes.map((n) => [n.index, n.value])).toEqual([[0, 100n], [15, 50n], [30, 30n]]);
    expect(rec.nextIndex).toBe(31);
  });

  it('fails closed (RECOVERY_INCOMPLETE) instead of returning an index that may be in use', () => {
    const deps = Array.from({ length: 12 }, (_, i) => dep(withSeed, i, 10n, BigInt(20_000 + i), 1n, i));
    expect(codeOf(() => recoverNotes(withSeed, synced(deps, 1n), 5, { gap: 4, scanLimit: 12 }))).toBe('RECOVERY_INCOMPLETE');
    expect(codeOf(() => recoverNotes(withSeed, synced(deps, 1n), 5, { gap: 0 }))).toBe('INVALID_INPUT');
    expect(codeOf(() => recoverNotes(withSeed, synced(deps, 1n), 50, { scanLimit: 10 }))).toBe('INVALID_INPUT');
  });
});

describe('GPZK-05 relay result is submission evidence; settlement needs the Withdrawn event', () => {
  const w = { recipient: A1, relayer: A2, relayerFee: 5n, feeTo: A2, deadline: 77n, aspPublisher: '0x0000000000000000000000000000000000000000' as Address, announce: '0x' as const };
  const proof = toCalldataProof({ pi_a: ['1', '2', '1'], pi_b: [['3', '4'], ['5', '6'], ['1', '0']], pi_c: ['7', '8', '1'] }, ['1', '2', '3', '4', '5', '6', '7', '8', '9'], 9);
  const tx = `0x${'12'.repeat(32)}`;
  const client = (body: unknown): PoolRelayerClient => new PoolRelayerClient('https://r.example', { fetch: ((() => Promise.resolve({ status: 200, text: () => Promise.resolve(JSON.stringify(body)) }))) });

  it('relayWithStatus keeps the relayer status and rejects anything but confirmed/pending', async () => {
    expect(await client({ txHash: tx, status: 'confirmed' }).relayWithStatus(31337, POOL, w, proof)).toEqual({ txHash: tx, status: 'confirmed' });
    expect(await client({ txHash: tx, status: 'pending' }).relayWithStatus(31337, POOL, w, proof)).toEqual({ txHash: tx, status: 'pending' });
    for (const status of [undefined, 'ok', 'CONFIRMED', 1]) {
      expect(await codeOfAsync(() => client({ txHash: tx, status }).relayWithStatus(31337, POOL, w, proof))).toBe('RELAYER_ERROR');
    }
  });

  it('findSettledWithdrawal matches nullifier, change commitment, value, recipient and fee', () => {
    const note = noteAt(0, 1000n, 71n);
    const m0 = synced([dep(withSeed, 0, 1000n, 71n, 1n, 10), ...Array.from({ length: 3 }, (_, i) => foreignDeposit(i, 1n))], 1n);
    const prepared = prepareWithdrawal(exitArgs(m0, note, { withdrawnValue: 400n, newIndex: 1 }));
    expect(findSettledWithdrawal(m0, prepared)).toBeUndefined();
    const [newCommitment, spentNullifier, value] = prepared.expectedSignals as [bigint, bigint, bigint];
    const ok = { ...wd(spentNullifier, value, newCommitment, 2n), recipient: prepared.withdrawal.recipient, relayerFee: prepared.withdrawal.relayerFee };
    const m1 = synced([...m0.deposits, ok], 2n);
    expect(findSettledWithdrawal(m1, prepared)?.txHash).toBe(ok.txHash);
    for (const bad of [{ ...ok, newCommitment: newCommitment + 1n }, { ...ok, value: value - 1n }, { ...ok, recipient: A1 }, { ...ok, relayerFee: 1n }]) {
      expect(findSettledWithdrawal(synced([...m0.deposits, bad], 2n), prepared)).toBeUndefined();
    }
  });
});

describe('GPZK-06 seed backup passphrase is Unicode-normalized (NFKC) with a legacy fallback', () => {
  const seed = new Uint8Array(32).map((_, i) => i + 7);
  const withS = (f: (s: Uint8Array) => unknown): never => f(seed.slice()) as never;
  const nfd = 'Café backup passphrase';
  const nfc = 'Café backup passphrase';

  it('a backup made with one normalization form opens with another', async () => {
    const blob = await exportSeedEncrypted(withS, nfd, { logN: 10 });
    const box = await importSeedEncrypted(blob, nfc);
    expect(box.use((s) => Array.from(s))).toEqual(Array.from(seed));
    box.dispose();
  });

  it('still opens a legacy backup sealed with the raw (non-NFKC) passphrase bytes', async () => {
    const raw = 'legacy ﬁ ligature pass';
    expect(raw.normalize('NFKC')).not.toBe(raw);
    const salt = new Uint8Array(16).fill(5);
    const iv = new Uint8Array(12).fill(6);
    const key = await crypto.subtle.importKey('raw', scrypt(new TextEncoder().encode(raw), salt, { N: 2 ** 10, r: 8, p: 1, dkLen: 32 }), 'AES-GCM', false, ['encrypt']);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('ghostpay/pool-notes/v1') }, key, seed));
    const b64 = (u: Uint8Array): string => btoa(String.fromCharCode(...u));
    const blob = JSON.stringify({ v: 1, logN: 10, salt: b64(salt), iv: b64(iv), ct: b64(ct) });
    const box = await importSeedEncrypted(blob, raw);
    expect(box.use((s) => Array.from(s))).toEqual(Array.from(seed));
    box.dispose();
    expect(await codeOfAsync(() => importSeedEncrypted(blob, 'wrong passphrase!'))).toBe('STORE_CORRUPT');
  });
});

describe('GPZK-07 crowd gate fails closed on a malformed minCrowd', () => {
  const m = synced([dep(withSeed, 0, 1000n, 71n, 1n)], 1n);
  it.each([Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, '' as unknown as number])('minCrowd %s -> INVALID_INPUT', (minCrowd) => {
    expect(codeOf(() => prepareWithdrawal(exitArgs(m, noteAt(0, 1000n, 71n), { minCrowd, crowdConfirmed: false })))).toBe('INVALID_INPUT');
  });
});

describe('GPZK-08 SP-PAY announcement asset is bound to the pool asset', () => {
  const TOKEN: Address = '0x00000000000000000000000000000000000000c1';
  const OTHER: Address = '0x00000000000000000000000000000000000000c2';
  const metaAddr = encodeMetaAddress(generateKeySet());
  const m = synced([dep(withSeed, 0, 1000n, 71n, 1n, 10), ...Array.from({ length: 3 }, (_, i) => foreignDeposit(i, 1n))], 1n);
  const pay = (token: Address, asset: Address | undefined): PrepareWithdrawArgs => {
    const { recipient, announce } = buildSpPayAnnounce(metaAddr, undefined, token, 1000n);
    return { ...exitArgs(m, noteAt(0, 1000n, 71n), { option: 'SP-PAY', recipient, announce }), ...(asset === undefined ? {} : { asset }) };
  };
  it('rejects an announcement for another asset, accepts the pool asset', () => {
    expect(codeOf(() => prepareWithdrawal(pay(OTHER, TOKEN)))).toBe('INVALID_INPUT');
    expect(codeOf(() => prepareWithdrawal(pay(TOKEN, zeroAddress)))).toBe('INVALID_INPUT');
    expect(codeOf(() => prepareWithdrawal(pay(zeroAddress, TOKEN)))).toBe('INVALID_INPUT');
    expect(codeOf(() => prepareWithdrawal(pay(TOKEN, TOKEN)))).toBeUndefined();
    expect(codeOf(() => prepareWithdrawal(pay(zeroAddress, zeroAddress)))).toBeUndefined();
  });
});

describe('GPZK-09 crowd estimate excludes ragequit labels and labels outside the ASP set', () => {
  it('counts only plausible sources', () => {
    const deps = Array.from({ length: 4 }, (_, i) => foreignDeposit(i, 1n, 1000n));
    const [d0, d1] = deps as [typeof deps[0], typeof deps[0]];
    const rq = { kind: 'ragequit' as const, blockNumber: 2n, logIndex: 0, txHash: d0.txHash, depositor: d0.depositor, commitment: d0.commitment, label: d0.label, value: d0.value };
    const m = synced([...deps, rq], 2n);
    expect(estimatePoolCrowd(m, 500n, 3600).deposits).toBe(3);
    expect(estimatePoolCrowd(m, 500n, 3600, { labels: [d0.label, d1.label] }).deposits).toBe(1);
  });

  it('prepareWithdrawal applies the ASP set to the crowd gate', () => {
    const own = dep(withSeed, 0, 1000n, 71n, 1n, 10);
    const m = synced([own, ...Array.from({ length: 3 }, (_, i) => foreignDeposit(i, 1n, 1000n))], 1n);
    const base = exitArgs(m, noteAt(0, 1000n, 71n), { minCrowd: 2, crowdConfirmed: false });
    expect(prepareWithdrawal(base).crowd.deposits).toBe(4);
    expect(codeOf(() => prepareWithdrawal({ ...base, asp: { kind: 'publisher', publisher: A2, labels: [71n] } }))).toBe('CROWD_TOO_SMALL');
  });
});

describe('GPZK-10 SP-EXIT refuses a self-submitter linked to the deposit', () => {
  it('rejects the depositor and forbidden addresses as msg.sender', () => {
    const m = synced([dep(withSeed, 0, 1000n, 71n, 1n, 10, A1)], 1n);
    const n = noteAt(0, 1000n, 71n);
    expect(codeOf(() => prepareWithdrawal(exitArgs(m, n, { submitter: { kind: 'self', submitter: A1 } })))).toBe('BAD_SUBMITTER');
    expect(codeOf(() => prepareWithdrawal(exitArgs(m, n, { submitter: { kind: 'self', submitter: A2 }, forbiddenRecipients: [A2] })))).toBe('BAD_SUBMITTER');
    expect(codeOf(() => prepareWithdrawal(exitArgs(m, n, { submitter: { kind: 'self', submitter: A2 } })))).toBeUndefined();
  });
});

describe('GPZK-13 ragequit of a change note needs an explicit re-link acknowledgement', () => {
  it('detects the change note from the mirror and requires acknowledgeRelink', () => {
    const s0 = deriveNoteSecrets(withSeed, 31337, POOL, 0);
    const s1 = deriveNoteSecrets(withSeed, 31337, POOL, 1);
    const changeCommitment = commitment(600n, 71n, precommitment(s1));
    const m = synced([dep(withSeed, 0, 1000n, 71n, 1n, 10), wd(nullifierHash(s0.nullifier), 400n, changeCommitment, 2n)], 2n);
    const change = noteAt(1, 600n, 71n);
    expect(codeOf(() => prepareRagequit(change, { synced: m }))).toBe('RELINK_UNACKNOWLEDGED');
    expect(prepareRagequit(change, { synced: m, acknowledgeRelink: true }).expectedSignals[0]).toBe(changeCommitment);
    // An original deposit note is not a change note: no acknowledgement needed.
    expect(codeOf(() => prepareRagequit(noteAt(0, 1000n, 71n), { synced: synced([dep(withSeed, 0, 1000n, 71n, 1n, 10)], 1n) }))).toBeUndefined();
  });
});

describe('privacy-1 ragequit of a change note: disclosure names the withdrawal link (GPZK-13 disclosure half)', () => {
  it('the opened commitment equals the earlier Withdrawn.newCommitment, and N7 and SP-RQ whoSees say so', () => {
    const s0 = deriveNoteSecrets(withSeed, 31337, POOL, 0);
    const s1 = deriveNoteSecrets(withSeed, 31337, POOL, 1);
    const changeCommitment = commitment(600n, 71n, precommitment(s1));
    const m = synced([dep(withSeed, 0, 1000n, 71n, 1n, 10), wd(nullifierHash(s0.nullifier), 400n, changeCommitment, 2n)], 2n);
    // The ragequit publishes exactly the leaf the withdrawal emitted: a deterministic public join.
    expect(prepareRagequit(noteAt(1, 600n, 71n), { synced: m, acknowledgeRelink: true }).expectedSignals[0]).toBe(changeCommitment);
    expect(LIMIT_COPY.N7).toMatch(/earlier withdrawal/i);
    expect(LIMIT_COPY.N7).toMatch(/recipient and value/i);
    expect(SP_OPTION_INFO['SP-RQ'].whoSees.public).toContain('earlier-withdrawal-from-this-deposit');
    expect(BANNED_COPY.test(LIMIT_COPY.N7)).toBe(false);
  });
});

describe('GPZK-14 explicit relayer-fee liability for SP-PAY', () => {
  it('sender pays: the recipient gets exactly the amount; recipient pays: the note spends exactly the amount', () => {
    expect(planPaymentAmounts(1000n, 10n, 'sender')).toEqual({ withdrawnValue: 1010n, net: 1000n, fee: 10n, liability: 'sender' });
    expect(planPaymentAmounts(1000n, 10n, 'recipient')).toEqual({ withdrawnValue: 1000n, net: 990n, fee: 10n, liability: 'recipient' });
    expect(planPaymentAmounts(1000n, 0n, 'sender')).toEqual({ withdrawnValue: 1000n, net: 1000n, fee: 0n, liability: 'sender' });
  });

  it('matches an independent integer oracle on 5,000 seeded cases (conservation, cap, liability)', () => {
    let x = 0x5eed;
    const r = (n: bigint): bigint => {
      x = (Math.imul(x ^ (x >>> 13), 0x5bd1e995) + 0x6b43a9b5) >>> 0;
      return BigInt(x) % n;
    };
    for (let i = 0; i < 5000; i++) {
      const amount = 1n + r(i % 3 === 0 ? 100n : 10n ** 12n);
      const bps = r(1001n);
      const fee = r(amount / 5n + 2n);
      const liability = i % 2 === 0 ? 'sender' : 'recipient';
      const withdrawn = liability === 'sender' ? amount + fee : amount;
      const ok = fee <= (withdrawn * bps) / 10_000n && withdrawn - fee > 0n;
      const got = codeOf(() => planPaymentAmounts(amount, fee, liability, bps));
      expect(got).toBe(ok ? undefined : 'FEE_TOO_HIGH');
      if (ok) {
        const p = planPaymentAmounts(amount, fee, liability, bps);
        expect(p.withdrawnValue).toBe(p.net + p.fee);
        expect(liability === 'sender' ? p.net : p.withdrawnValue).toBe(amount);
      }
    }
  });

  it('rejects bad inputs and a withdrawn value above MAX_VALUE', () => {
    const MAX = (1n << 128n) - 1n;
    expect(codeOf(() => planPaymentAmounts(MAX, 1n, 'sender'))).toBe('INVALID_INPUT');
    expect(codeOf(() => planPaymentAmounts(MAX, 0n, 'sender'))).toBeUndefined();
    expect(codeOf(() => planPaymentAmounts(0n, 0n, 'sender'))).toBe('INVALID_INPUT');
    expect(codeOf(() => planPaymentAmounts(10n, -1n, 'sender'))).toBe('INVALID_INPUT');
    expect(codeOf(() => planPaymentAmounts(10n, 1n, 'payer' as 'sender'))).toBe('INVALID_INPUT');
    expect(codeOf(() => planPaymentAmounts(10n, 1n, 'sender', 1001n))).toBe('INVALID_INPUT');
    expect(codeOf(() => planPaymentAmounts(10n, 10n, 'recipient', 1000n))).toBe('FEE_TOO_HIGH');
  });
});

describe('GPZK-15 planDeposit refuses an index that already holds a deposit', () => {
  it('checks the fresh mirror when given', () => {
    const m = synced([dep(withSeed, 0, 1000n, 71n, 1n, 10)], 1n);
    expect(codeOf(() => planDeposit(withSeed, 31337, POOL, 0, 5n, m))).toBe('INVALID_INPUT');
    expect(planDeposit(withSeed, 31337, POOL, 1, 5n, m).index).toBe(1);
    expect(codeOf(() => planDeposit(withSeed, 84532, POOL, 1, 5n, m))).toBe('INVALID_INPUT');
    expect(planDeposit(withSeed, 31337, POOL, 0, 5n).index).toBe(0);
  });
});

describe('FSL-1..5 (fuzz-sdk-light findings) input validation', () => {
  const Q = 21888242871839275222246405745257275088696311157297823662689037894645226208583n;
  const P = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
  const good = { pi_a: ['1', '2', '1'], pi_b: [['3', '4'], ['5', '6'], ['1', '0']], pi_c: ['7', '8', '1'] };
  const sigs = ['1', '2', '3', '4'];

  it('FSL-1 inField rejects non-bigints', () => {
    for (const v of [true, null, [], 5, 5.5, -0, '0', Object(5)]) expect(inField(v as unknown as bigint)).toBe(false);
    expect(inField(0n)).toBe(true);
    expect(inField(P)).toBe(false);
  });

  it('FSL-2 toCalldataProof refuses non-array shapes with INVALID_INPUT', () => {
    for (const bad of [null, 5, { ...good, pi_a: '12' }, { ...good, pi_b: [['3', '4'], '56'] }, { ...good, pi_c: { 0: '7', 1: '8', length: 2 } }, { pi_a: ['1', '2'] }]) {
      expect(codeOf(() => toCalldataProof(bad as never, sigs, 4))).toBe('INVALID_INPUT');
    }
    expect(codeOf(() => toCalldataProof(good, '1234' as unknown as string[], 4))).toBe('INVALID_INPUT');
  });

  it('FSL-3 proof coordinates are bounded by the base field q, public signals by p', () => {
    const atP = { ...good, pi_a: [P.toString(), (Q - 1n).toString(), '1'] };
    expect(toCalldataProof(atP, sigs, 4).pA).toEqual([P, Q - 1n]);
    expect(codeOf(() => toCalldataProof({ ...good, pi_c: [Q.toString(), '8', '1'] }, sigs, 4))).toBe('INVALID_INPUT');
    expect(codeOf(() => toCalldataProof(good, ['1', '2', '3', P.toString()], 4))).toBe('INVALID_INPUT');
    const wire = proofToWire(toCalldataProof(atP, sigs, 4));
    expect(parseProofWire(wire, 4).pA).toEqual([P, Q - 1n]);
    expect(codeOf(() => parseProofWire({ ...wire, pC: [Q.toString(), '1'] }, 4))).toBe('INVALID_INPUT');
  });

  it('FSL-4/5 malformed addresses are INVALID_INPUT, not viem errors', () => {
    const metaAddr = encodeMetaAddress(generateKeySet());
    const { announce } = buildSpPayAnnounce(metaAddr, undefined, zeroAddress, 5n);
    expect(codeOf(() => validateSpPayAnnounce(announce, 5n, '0x'))).toBe('INVALID_INPUT');
    expect(codeOf(() => buildSpPayAnnounce(metaAddr, undefined, '0x1234', 5n))).toBe('INVALID_INPUT');
  });
});

describe('FSS-1 SP-EXIT depositor guard holds for a non-checksummed Deposited event', () => {
  const LOWER = '0x00000000000000000000000000000000000000a1' as Address;
  const MIXED = '0xC0FFEE254729296A45A3885639AC7E10F9D54979' as Address;

  it('SyncedPool.append checksums event addresses before they reach any comparison', () => {
    const m = synced([{ ...dep(withSeed, 0, 1000n, 71n, 1n, 10), depositor: MIXED.toLowerCase() as Address }], 1n);
    expect(m.deposits[0]?.depositor).toBe('0xc0ffee254729296a45a3885639AC7E10F9d54979');
  });

  it('refuses the depositor as recipient and as self-submitter when the event was lowercase', () => {
    const m = synced([{ ...dep(withSeed, 0, 1000n, 71n, 1n, 10), depositor: LOWER }], 1n);
    const n = noteAt(0, 1000n, 71n);
    expect(codeOf(() => prepareWithdrawal(exitArgs(m, n, { recipient: A1 })))).toBe('BAD_RECIPIENT');
    expect(codeOf(() => prepareWithdrawal(exitArgs(m, n, { submitter: { kind: 'self', submitter: A1 } })))).toBe('BAD_SUBMITTER');
  });

  it('refuses a malformed event address before mutating the mirror', () => {
    const m = synced([], 0n);
    expect(codeOf(() => m.append([{ ...dep(withSeed, 0, 1000n, 71n, 1n, 10), depositor: '0x1234' }], 1n))).toBe('INVALID_INPUT');
    expect(codeOf(() => m.append([{ ...wd(5n, 10n, 77n, 1n, 0), recipient: 42 as unknown as Address }], 1n))).toBe('INVALID_INPUT');
    expect(codeOf(() => m.append([{ ...wd(5n, 10n, 77n, 1n, 0), aspPublisher: 'zz' as Address }], 1n))).toBe('INVALID_INPUT');
    expect(m.deposits).toHaveLength(0);
    expect(m.withdrawals).toHaveLength(0);
  });
});

describe('FSS-2 restoreNotes applies the v1 record schema and fails closed with a typed error', () => {
  const good: NoteRecord = { chainId: 31337, pool: POOL, index: 2, value: '1000', label: '71', leafIndex: 2, spent: false };

  it('restores a valid record unchanged', () => {
    expect(restoreNotes(withSeed, [good]).map(toRecord)).toEqual([good]);
  });

  it.each<[string, unknown]>([
    ['value 1e3', { ...good, value: '1e3' }],
    ['value hex', { ...good, value: '0x10' }],
    ['value leading zero', { ...good, value: '0123' }],
    ['value empty', { ...good, value: '' }],
    ['label negative zero', { ...good, label: '-0' }],
    ['label >= P', { ...good, label: '21888242871839275222246405745257275088548364400416034343698204186575808495617' }],
    ['leafIndex -1', { ...good, leafIndex: -1 }],
    ['leafIndex string', { ...good, leafIndex: '3' }],
    ['spent string', { ...good, spent: 'false' }],
    ['spent missing', { chainId: 31337, pool: POOL, index: 2, value: '1000', label: '71' }],
    ['pool malformed', { ...good, pool: '0x12' }],
    ['label missing', { chainId: 31337, pool: POOL, index: 2, value: '1000', spent: false }],
    ['null record', null],
  ])('refuses %s with INVALID_INPUT', (_name, rec) => {
    expect(codeOf(() => restoreNotes(withSeed, [rec as NoteRecord]))).toBe('INVALID_INPUT');
  });

  it('refuses a non-array argument', () => {
    expect(codeOf(() => restoreNotes(withSeed, 'x' as unknown as NoteRecord[]))).toBe('INVALID_INPUT');
  });
});
