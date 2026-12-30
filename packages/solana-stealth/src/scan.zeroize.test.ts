import { afterEach, describe, expect, it, vi } from 'vitest';
import { deriveStealthKeysFromSeed } from './keys.js';
import type { RpcTransaction } from './rpc.js';
import type { AnnouncementRecord, DetectedSolanaPayment } from './scan.js';
import type { SecretScalar } from './secret.js';

const captured = vi.hoisted(() => ({ tweaks: [] as SecretScalar[] }));

vi.mock('./stealth.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./stealth.js')>();
  return {
    ...actual,
    checkAnnouncement: (
      ...args: Parameters<typeof actual.checkAnnouncement>
    ): ReturnType<typeof actual.checkAnnouncement> => {
      const match = actual.checkAnnouncement(...args);
      if (match !== null) captured.tweaks.push(match.tweak);
      return match;
    },
  };
});

import { scanAnnouncements } from './scan.js';
import { deriveStealthPayment } from './stealth.js';
import { seededRng } from './testutil.testutil.js';

const alice = deriveStealthKeysFromSeed(new Uint8Array(32).fill(11));

const isAllZero = (bytes: Uint8Array): boolean => bytes.every((b) => b === 0);

async function* recordStream(records: readonly AnnouncementRecord[]): AsyncGenerator<AnnouncementRecord> {
  for (const record of records) {
    yield await Promise.resolve(record);
  }
}

async function collect(it: AsyncIterable<DetectedSolanaPayment>): Promise<DetectedSolanaPayment[]> {
  const out: DetectedSolanaPayment[] = [];
  for await (const item of it) out.push(item);
  return out;
}

function makeTx(signature: string, slot: bigint, stealthAddress: string, lamports: bigint): RpcTransaction {
  return {
    slot,
    signature,
    failed: false,
    accountKeys: [stealthAddress],
    instructions: [],
    preBalances: [0n],
    postBalances: [lamports],
    preTokenBalances: [],
    postTokenBalances: [],
  };
}

function makeRecord(signature: string, slot: bigint, tx: RpcTransaction, seed: string): AnnouncementRecord {
  const payment = deriveStealthPayment(alice.spendPublicKey, alice.viewPublicKey, seededRng(seed));
  return {
    signature,
    slot,
    announcement: { ephemeralPublicKey: payment.ephemeralPublicKey, viewTag: payment.viewTag },
    tx,
  };
}

afterEach(() => {
  captured.tweaks.length = 0;
  vi.restoreAllMocks();
});

describe('scanAnnouncements tweak zeroization', () => {
  it('keeps yielded tweaks live across normal completion and early generator return', async () => {
    const payment = deriveStealthPayment(alice.spendPublicKey, alice.viewPublicKey, seededRng('z-live'));
    const rec: AnnouncementRecord = {
      signature: 'sig-live',
      slot: 10n,
      announcement: { ephemeralPublicKey: payment.ephemeralPublicKey, viewTag: payment.viewTag },
      tx: makeTx('sig-live', 10n, payment.stealthAddress, 1_000n),
    };

    const gen = scanAnnouncements(recordStream([rec]), alice.viewSecret, alice.spendPublicKey);
    const first = await gen.next();
    expect(first.done).toBe(false);
    if (first.done) throw new Error('expected yielded payment');
    expect(isAllZero(first.value.tweak)).toBe(false);

    await gen.return(undefined);
    expect(isAllZero(first.value.tweak)).toBe(false);
    expect(captured.tweaks).toHaveLength(1);
    expect(isAllZero(captured.tweaks[0]!)).toBe(false);
  });

  it('zeroizes tweaks on duplicate and zero-credit matches while keeping the yielded tweak live', async () => {
    const credited = deriveStealthPayment(alice.spendPublicKey, alice.viewPublicKey, seededRng('z-dup'));
    const unpaid = deriveStealthPayment(alice.spendPublicKey, alice.viewPublicKey, seededRng('z-zero'));
    const tx = makeTx('sig-dup', 20n, credited.stealthAddress, 5_000n);
    const firstRec: AnnouncementRecord = {
      signature: 'sig-dup',
      slot: 20n,
      announcement: { ephemeralPublicKey: credited.ephemeralPublicKey, viewTag: credited.viewTag },
      tx,
    };
    const dupRec: AnnouncementRecord = {
      signature: 'sig-dup',
      slot: 20n,
      announcement: { ephemeralPublicKey: credited.ephemeralPublicKey, viewTag: credited.viewTag },
      tx,
    };
    const zeroRec: AnnouncementRecord = {
      signature: 'sig-zero',
      slot: 21n,
      announcement: { ephemeralPublicKey: unpaid.ephemeralPublicKey, viewTag: unpaid.viewTag },
      tx: makeTx('sig-zero', 21n, unpaid.stealthAddress, 0n),
    };

    const found = await collect(
      scanAnnouncements(recordStream([firstRec, dupRec, zeroRec]), alice.viewSecret, alice.spendPublicKey),
    );
    expect(found).toHaveLength(1);
    expect(captured.tweaks).toHaveLength(3);
    expect(isAllZero(captured.tweaks[0]!)).toBe(false);
    expect(isAllZero(captured.tweaks[1]!)).toBe(true);
    expect(isAllZero(captured.tweaks[2]!)).toBe(true);
  });

  it('zeroizes tweak when creditsFor throws on mixed number/bigint balances in malformed tx', async () => {
    const payment = deriveStealthPayment(alice.spendPublicKey, alice.viewPublicKey, seededRng('z-mix'));
    const malformedTx = {
      ...makeTx('sig-mix', 30n, payment.stealthAddress, 0n),
      preBalances: [0n],
      postBalances: [100],
    } as unknown as RpcTransaction;
    const rec: AnnouncementRecord = {
      signature: 'sig-mix',
      slot: 30n,
      announcement: { ephemeralPublicKey: payment.ephemeralPublicKey, viewTag: payment.viewTag },
      tx: malformedTx,
    };

    await expect(
      collect(scanAnnouncements(recordStream([rec]), alice.viewSecret, alice.spendPublicKey)),
    ).rejects.toThrow(TypeError);
    expect(captured.tweaks).toHaveLength(1);
    expect(isAllZero(captured.tweaks[0]!)).toBe(true);
  });

  it('zeroizes tweak when creditsFor throws from a malformed postTokenBalances getter', async () => {
    const payment = deriveStealthPayment(alice.spendPublicKey, alice.viewPublicKey, seededRng('z-getter'));
    const baseTx = makeTx('sig-getter', 31n, payment.stealthAddress, 0n);
    const malformedTx: RpcTransaction = {
      slot: baseTx.slot,
      signature: baseTx.signature,
      failed: baseTx.failed,
      accountKeys: baseTx.accountKeys,
      instructions: baseTx.instructions,
      preBalances: baseTx.preBalances,
      postBalances: baseTx.postBalances,
      preTokenBalances: baseTx.preTokenBalances,
      get postTokenBalances(): readonly never[] {
        throw new Error('malformed postTokenBalances');
      },
    };
    const rec: AnnouncementRecord = {
      signature: 'sig-getter',
      slot: 31n,
      announcement: { ephemeralPublicKey: payment.ephemeralPublicKey, viewTag: payment.viewTag },
      tx: malformedTx,
    };

    await expect(
      collect(scanAnnouncements(recordStream([rec]), alice.viewSecret, alice.spendPublicKey)),
    ).rejects.toThrow('malformed postTokenBalances');
    expect(captured.tweaks).toHaveLength(1);
    expect(isAllZero(captured.tweaks[0]!)).toBe(true);
  });

  it('zeroizes tweak when building the deduplication key throws', async () => {
    const badTx = makeTx('sig-key', 32n, 'unused', 0n);
    const rec = makeRecord('sig-key', 32n, badTx, 'z-key');
    const badRecord: AnnouncementRecord = {
      ...rec,
      signature: {
        toString(): string {
          throw new Error('malformed signature');
        },
      } as unknown as string,
    };

    await expect(
      collect(scanAnnouncements(recordStream([badRecord]), alice.viewSecret, alice.spendPublicKey)),
    ).rejects.toThrow('malformed signature');
    expect(captured.tweaks).toHaveLength(1);
    expect(isAllZero(captured.tweaks[0]!)).toBe(true);
  });
});
