import { describe, expect, it, vi } from 'vitest';
import type { Announcement } from './announcement.js';
import type { RpcTransaction } from './rpc.js';
import { scanAnnouncements, type AnnouncementRecord } from './scan.js';

/** Every tweak that a match hands out, in order. */
const tweaks = vi.hoisted(() => [] as Uint8Array[]);
vi.mock('./stealth.js', () => ({
  checkAnnouncement: () => {
    const tweak = new Uint8Array(32).fill(7);
    tweaks.push(tweak);
    return { stealthAddress: 'one-time', tweak };
  },
}));

const record = (signature: string, credit: bigint) => ({
  signature,
  slot: 1n,
  announcement: { ephemeralPublicKey: new Uint8Array(32), viewTag: 0 } as unknown as Announcement,
  tx: { accountKeys: ['one-time'], instructions: [], preBalances: [0n], postBalances: [credit], preTokenBalances: [], postTokenBalances: [] } as unknown as RpcTransaction,
}) satisfies AnnouncementRecord;

describe('secrets of matches that are not reported', () => {
  it('wipes the tweak of a repeated memo and of a match without a credit', async () => {
    async function* records() {
      await Promise.resolve();
      yield* [record('paid', 5n), record('paid', 5n), record('unpaid', 0n)];
    }
    const secret = new Uint8Array(32) as Parameters<typeof scanAnnouncements>[1];
    const seen: string[] = [];
    for await (const d of scanAnnouncements(records(), secret, new Uint8Array(32))) seen.push(d.signature);
    expect(seen).toEqual(['paid']);
    expect(tweaks.map((t) => t.every((b) => b === 0))).toEqual([false, true, true]);
  });

  it('wipes the tweak when a malformed transaction makes the scan throw', async () => {
    tweaks.length = 0;
    const paid = record('malformed', 5n);
    async function* records() {
      await Promise.resolve();
      yield { ...paid, tx: { ...paid.tx, get postTokenBalances(): never { throw new Error('malformed transaction'); } } };
    }
    const secret = new Uint8Array(32) as Parameters<typeof scanAnnouncements>[1];
    const scan = scanAnnouncements(records(), secret, new Uint8Array(32));
    await expect(scan.next()).rejects.toThrow('malformed transaction');
    expect(tweaks).toHaveLength(1);
    expect(tweaks[0]?.every((b) => b === 0)).toBe(true);
  });

  it('keeps the tweak of a reported match when the caller stops early', async () => {
    tweaks.length = 0;
    async function* records() {
      await Promise.resolve();
      yield record('kept', 5n);
    }
    const secret = new Uint8Array(32) as Parameters<typeof scanAnnouncements>[1];
    const scan = scanAnnouncements(records(), secret, new Uint8Array(32));
    const first = await scan.next();
    await scan.return(undefined);
    expect(first.done).toBe(false);
    expect(tweaks[0]?.every((b) => b === 7)).toBe(true);
  });
});
