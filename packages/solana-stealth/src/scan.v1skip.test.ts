import { describe, expect, it } from 'vitest';
import { base58 } from '@scure/base';
import { encodeAnnouncementMemo } from './announcement.js';
import { deriveStealthKeysFromSeed } from './keys.js';
import { MEMO_PROGRAM, SYSTEM_PROGRAM } from './programs.js';
import { createHttpRpc } from './rpc.js';
import { fetchAnnouncements, type AnnouncementRecord, type SkippedTransaction } from './scan.js';

// R2 #8: a v1 transaction in the scanned range makes getTransaction (pinned to maxSupportedTransactionVersion 0)
// fail with JSON-RPC error -32015. That one transaction must be skipped and reported, not abort the scan.

const payer = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const view = deriveStealthKeysFromSeed(new Uint8Array(32).fill(1)).viewPublicKey;
const sig = (n: number): string => base58.encode(Uint8Array.from({ length: 64 }, (_, i) => (i === 0 ? n : 1)));
const SIGS = [sig(1), sig(2), sig(3)]; // newest first
const V1 = SIGS[1] as string;

function goodTx(signature: string, slot: number, tag: number): unknown {
  const memo = encodeAnnouncementMemo(view, tag);
  return {
    slot,
    transaction: {
      signatures: [signature],
      message: {
        accountKeys: [payer, SYSTEM_PROGRAM, MEMO_PROGRAM],
        instructions: [{ programIdIndex: 2, accounts: [], data: base58.encode(new TextEncoder().encode(memo)) }],
      },
    },
    meta: { err: null, preBalances: [0, 0, 0], postBalances: [0, 0, 0] },
  };
}

/** A real HTTP RPC client over a fake fetch, so the JSON-RPC error object takes the production path. */
function rpcWith(errorFor: (signature: string) => { code: number; message: string } | undefined) {
  const fetch = (_url: unknown, init: { body: string }): Promise<Response> => {
    const req = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
    let out: Record<string, unknown>;
    if (req.method === 'getSlot') out = { result: 100 };
    else if (req.method === 'getSignaturesForAddress') {
      out = { result: SIGS.map((signature, i) => ({ signature, slot: 30 - i, err: null })) };
    } else {
      const signature = req.params[0] as string;
      const err = errorFor(signature);
      out = err !== undefined ? { error: err } : { result: goodTx(signature, 30 - SIGS.indexOf(signature), SIGS.indexOf(signature)) };
    }
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...out })));
  };
  return createHttpRpc({ url: 'https://rpc.invalid', fetch: fetch as unknown as typeof globalThis.fetch });
}

async function collect(rpc: ReturnType<typeof rpcWith>, onSkipped?: (s: SkippedTransaction) => void) {
  const out: AnnouncementRecord[] = [];
  for await (const r of fetchAnnouncements(rpc, { fromSlot: 0n, toSlot: 100n, ...(onSkipped ? { onSkipped } : {}) })) out.push(r);
  return out;
}

describe('solana scan: v1 transaction (-32015) is skipped and reported', () => {
  it('returns the other announcements and reports the skipped signature', async () => {
    const skipped: SkippedTransaction[] = [];
    const rpc = rpcWith((s) => (s === V1 ? { code: -32015, message: 'Transaction version (1) is not supported' } : undefined));
    const recs = await collect(rpc, (s) => skipped.push(s));
    expect(recs.map((r) => r.signature)).toEqual([SIGS[0], SIGS[2]]);
    expect(skipped).toEqual([{ signature: V1, slot: 29n, reason: 'UNSUPPORTED_TX_VERSION' }]);
  });

  it('matches the numeric code, not the message text', async () => {
    const skipped: SkippedTransaction[] = [];
    const rpc = rpcWith((s) => (s === V1 ? { code: -32015, message: 'totally different words' } : undefined));
    await collect(rpc, (s) => skipped.push(s));
    expect(skipped.length).toBe(1);
  });

  it('any other RPC error still fails the scan closed (even with the v1 wording)', async () => {
    for (const code of [-32603, -32005, -32014, 0]) {
      const rpc = rpcWith((s) => (s === V1 ? { code, message: 'Transaction version (1) is not supported' } : undefined));
      await expect(collect(rpc, () => undefined)).rejects.toMatchObject({ code: 'RPC_ERROR' });
    }
  });

  it('an error object without a numeric code still fails closed', async () => {
    const rpc = rpcWith((s) => (s === V1 ? ({ message: 'x' } as unknown as { code: number; message: string }) : undefined));
    await expect(collect(rpc)).rejects.toMatchObject({ code: 'RPC_ERROR' });
    const rpc2 = rpcWith((s) => (s === V1 ? ({ code: '-32015', message: 'x' } as unknown as { code: number; message: string }) : undefined));
    await expect(collect(rpc2)).rejects.toMatchObject({ code: 'RPC_ERROR' });
  });

  it('without an onSkipped callback the skip is still never silent: the scan refuses (fails closed)', async () => {
    const rpc = rpcWith((s) => (s === V1 ? { code: -32015, message: 'v1' } : undefined));
    await expect(collect(rpc)).rejects.toMatchObject({ code: 'RPC_ERROR' });
  });

  it('a scan with no v1 transaction reports nothing skipped', async () => {
    const skipped: SkippedTransaction[] = [];
    const recs = await collect(rpcWith(() => undefined), (s) => skipped.push(s));
    expect(recs.length).toBe(3);
    expect(skipped).toEqual([]);
  });
});
