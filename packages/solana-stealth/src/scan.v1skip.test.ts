import { describe, expect, it, vi } from 'vitest';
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
function rpcWith(
  errorFor: (signature: string) => { code: number; message: string } | undefined,
  /** Raw JSON of the error object a method answers with (so non-standard shapes and huge integers can be sent). */
  rawErrorFor: (method: string, params: readonly unknown[]) => string | undefined = () => undefined,
  /** Signatures whose getTransaction answers `null` (the node lists them but returns nothing). */
  nullFor: (signature: string) => boolean = () => false,
) {
  const fetch = (_url: unknown, init: { body: string }): Promise<Response> => {
    const req = JSON.parse(init.body) as { id: number; method: string; params: unknown[] };
    const raw = rawErrorFor(req.method, req.params);
    if (raw !== undefined) return Promise.resolve(new Response(`{"jsonrpc":"2.0","id":${req.id},"error":${raw}}`));
    let out: Record<string, unknown>;
    if (req.method === 'getSlot') out = { result: 100 };
    else if (req.method === 'getSignaturesForAddress') {
      out = { result: SIGS.map((signature, i) => ({ signature, slot: 30 - i, err: null })) };
    } else {
      const signature = req.params[0] as string;
      const err = errorFor(signature);
      if (nullFor(signature)) return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: null })));
      out = err !== undefined ? { error: err } : { result: goodTx(signature, 30 - SIGS.indexOf(signature), SIGS.indexOf(signature)) };
    }
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: '2.0', id: req.id, ...out })));
  };
  return createHttpRpc({ url: 'https://rpc.invalid', fetch: fetch as unknown as typeof globalThis.fetch });
}

/** An RPC whose getTransaction(V1) answers with this raw error JSON. */
const rawTx = (raw: string): ReturnType<typeof rpcWith> => rpcWith(() => undefined, (m, p) => (m === 'getTransaction' && p[0] === V1 ? raw : undefined));

async function collect(rpc: ReturnType<typeof rpcWith>, onSkipped?: (s: SkippedTransaction) => void, toSlot: bigint | null = 100n) {
  const out: AnnouncementRecord[] = [];
  for await (const r of fetchAnnouncements(rpc, { fromSlot: 0n, ...(toSlot === null ? {} : { toSlot }), ...(onSkipped ? { onSkipped } : {}) })) out.push(r);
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

  // Every body below is a near-miss for -32015 that a lenient parser could mistake for it; each must fail the scan
  // closed even though the caller asked to be told about skips (so a skip can never hide on a coerced code).
  it.each([
    ['no code at all', '{"message":"x"}'],
    ['a string code', '{"code":"-32015","message":"x"}'],
    ['a nested data.code', '{"code":-32603,"data":{"code":-32015},"message":"x"}'],
    ['data.code without a top-level code', '{"data":{"code":-32015},"message":"x"}'],
    ['a fractional code', '{"code":-32015.5,"message":"x"}'],
    ['a code beyond the safe integer range', '{"code":-9007199254772007,"message":"x"}'],
    ['a null code', '{"code":null,"message":"x"}'],
    ['an array error', '[-32015]'],
  ])('fails closed on %s (onSkipped passed, never called)', async (_name, raw) => {
    const onSkipped = vi.fn();
    await expect(collect(rawTx(raw), onSkipped)).rejects.toMatchObject({ code: 'RPC_ERROR' });
    expect(onSkipped).not.toHaveBeenCalled();
  });

  it('still skips a plain integer -32015 (control for the cases above)', async () => {
    const onSkipped = vi.fn();
    await collect(rawTx('{"code":-32015,"message":"x"}'), onSkipped);
    expect(onSkipped).toHaveBeenCalledTimes(1);
  });

  it('getSignaturesForAddress answering -32015 still fails closed with onSkipped passed', async () => {
    const onSkipped = vi.fn();
    const rpc = rpcWith(() => undefined, (m) => (m === 'getSignaturesForAddress' ? '{"code":-32015,"message":"x"}' : undefined));
    await expect(collect(rpc, onSkipped)).rejects.toMatchObject({ code: 'RPC_ERROR', rpcCode: -32015 });
    expect(onSkipped).not.toHaveBeenCalled();
  });

  it('getSlot (toSlot omitted) answering -32015 still fails closed with onSkipped passed', async () => {
    const onSkipped = vi.fn();
    const rpc = rpcWith(() => undefined, (m) => (m === 'getSlot' ? '{"code":-32015,"message":"x"}' : undefined));
    await expect(collect(rpc, onSkipped, null)).rejects.toMatchObject({ code: 'RPC_ERROR', rpcCode: -32015 });
    expect(onSkipped).not.toHaveBeenCalled();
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

describe('solana scan: a listed finalized signature whose transaction is null (issue 10)', () => {
  const nullV1 = (): ReturnType<typeof rpcWith> => rpcWith(() => undefined, () => undefined, (s) => s === V1);

  it('is reported as skipped (UNAVAILABLE) when onSkipped is passed, and the other announcements still come back', async () => {
    const skipped: SkippedTransaction[] = [];
    const recs = await collect(nullV1(), (s) => skipped.push(s));
    expect(recs.map((r) => r.signature)).toEqual([SIGS[0], SIGS[2]]);
    expect(skipped).toEqual([{ signature: V1, slot: 29n, reason: 'UNAVAILABLE' }]);
  });

  it('keeps today\'s behaviour without onSkipped: the null transaction is ignored, no throw', async () => {
    const recs = await collect(nullV1());
    expect(recs.map((r) => r.signature)).toEqual([SIGS[0], SIGS[2]]);
  });

  it('a transaction that is returned normally is never reported as skipped', async () => {
    const skipped: SkippedTransaction[] = [];
    await collect(rpcWith(() => undefined), (s) => skipped.push(s));
    expect(skipped).toEqual([]);
  });
});
