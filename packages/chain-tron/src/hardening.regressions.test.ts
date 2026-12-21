import { runInNewContext } from 'node:vm';
import * as fc from 'fast-check';
import { generateKeySet, zeroize } from '@ghostpay/core-crypto';
import { describe, expect, it } from 'vitest';
import {
  TronError,
  buildTrc20TransferRequest,
  buildTronAnnouncementMemo,
  checkTronAnnouncement,
  createTronAdapter,
  decodeTronAddress,
  deriveTronStealthSecret,
  encodeTronAddress,
  parseTronAnnouncementMemo,
  selectorOf,
  tronAddressFromHex,
} from './index.js';
import { seededRng } from './testutil.testutil.js';

const OWNER = tronAddressFromHex(`41${'11'.repeat(20)}`);
const CONTRACT = tronAddressFromHex(`41${'22'.repeat(20)}`);
const TO = tronAddressFromHex(`41${'33'.repeat(20)}`);

function tronErrCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof TronError) return e.code;
    return `NON_TYPED:${e instanceof Error ? e.constructor.name : typeof e}`;
  }
  return 'NO_THROW';
}

describe('chain-tron hardening regressions', () => {
  it('snapshots feeLimit once in buildTrc20TransferRequest and validates object/string inputs', () => {
    let feeLimitReads = 0;
    const req = buildTrc20TransferRequest({
      owner: OWNER,
      contract: CONTRACT,
      to: TO,
      amount: 500n,
      get feeLimit() {
        feeLimitReads++;
        return feeLimitReads <= 3 ? 1_000_000n : 999_999_999_999n;
      },
    });
    expect(req.fee_limit).toBe(1_000_000);
    expect(feeLimitReads).toBe(1);

    expect(tronErrCode(() => buildTrc20TransferRequest(null as unknown as Parameters<typeof buildTrc20TransferRequest>[0]))).toBe('INVALID_INPUT');
    expect(tronErrCode(() => selectorOf(null as unknown as string))).toBe('INVALID_INPUT');
  });

  it('snapshots amount in adapter.buildPaymentRequest, checks pre-aborted signal before source(), and validates keys on empty scan', async () => {
    let sourceCalled = false;
    const adapter = createTronAdapter('tron-nile', async function* () {
      await Promise.resolve();
      sourceCalled = true;
      yield* [];
    });
    const meta = 'st:trx:0x' + Buffer.from(generateKeySet(seededRng(1)).spendingPublicKey).toString('hex') +
      Buffer.from(generateKeySet(seededRng(2)).viewingPublicKey).toString('hex');

    let amountReads = 0;
    const req = adapter.buildPaymentRequest({
      metaAddress: meta,
      owner: OWNER,
      tokenContract: CONTRACT,
      get amount() {
        amountReads++;
        return amountReads <= 2 ? 1_000n : 0n;
      },
      feeLimit: 1_000_000n,
    });
    expect(req.grossAmount).toBe(1_000n);
    expect(req.netAmount).toBe(1_000n);
    expect(amountReads).toBe(1);

    const keys = generateKeySet(seededRng(3));
    const ac = new AbortController();
    ac.abort();
    const out: unknown[] = [];
    for await (const p of adapter.scan({ fromBlock: 0n }, keys, ac.signal)) out.push(p);
    expect(out).toEqual([]);
    expect(sourceCalled).toBe(false);

    // Invalid keys must throw even if source() yields zero announcements
    const acLive = new AbortController();
    const zeroKeys = generateKeySet(seededRng(4));
    zeroize(zeroKeys.viewingSecret);
    await expect(async () => {
      for await (const item of adapter.scan({ fromBlock: 0n }, zeroKeys, acLive.signal)) {
        out.push(item);
      }
    }).rejects.toThrow();

    // AUD-P1-05 in chain-tron stealth: invalid viewingSecret throws even when stealthAddress is invalid
    expect(() =>
      checkTronAnnouncement(
        { stealthAddress: 'bad', ephemeralPublicKey: `0x${'02'.repeat(33)}`, metadata: '0x00' },
        zeroKeys.viewingSecret,
        keys.spendingPublicKey,
      ),
    ).toThrow();
  });

  it('validates Uint8Array in encodeTronAddress and rejects short/oversized Base58 strings with INVALID_LENGTH', () => {
    expect(tronErrCode(() => encodeTronAddress(new Array(21).fill(0x41) as unknown as Uint8Array))).toBe('INVALID_LENGTH');
    expect(tronErrCode(() => decodeTronAddress('11111'))).toBe('INVALID_LENGTH');
    expect(tronErrCode(() => decodeTronAddress('T'.repeat(5000)))).toBe('INVALID_LENGTH');
  });

  it('hardens cross-realm Uint8Array, Proxy/SharedArrayBuffer/detached buffers, range TOCTOU, and mid-call key zeroize', async () => {
    const eph = new Uint8Array(33).fill(2);
    const memo = buildTronAnnouncementMemo(eph, 7);

    // High #1: cross-realm Uint8Array works across meta.ts and address.ts
    const crossEph = runInNewContext('new Uint8Array(arr)', { arr: eph }) as Uint8Array;
    expect(buildTronAnnouncementMemo(crossEph, 7)).toEqual(memo);
    const crossMemo = runInNewContext('new Uint8Array(arr)', { arr: memo }) as Uint8Array;
    expect(parseTronAnnouncementMemo(crossMemo)?.viewTag).toBe(7);
    const rawAddr = new Uint8Array(21).fill(0x11);
    rawAddr[0] = 0x41;
    const crossAddr = runInNewContext('new Uint8Array(arr)', { arr: rawAddr }) as Uint8Array;
    expect(encodeTronAddress(crossAddr)).toBe(encodeTronAddress(rawAddr));

    // Medium #1: Int8Array/Uint8ClampedArray spoofed tag, Proxy, SharedArrayBuffer, detached buffer
    const spoof = new Int8Array(21).fill(0x41);
    Object.defineProperty(spoof, Symbol.toStringTag, { value: 'Uint8Array' });
    expect(tronErrCode(() => encodeTronAddress(spoof as unknown as Uint8Array))).toBe('INVALID_LENGTH');

    let proxyHit = false;
    const proxy = new Proxy(new Uint8Array(38), {
      get(t, p, r) {
        proxyHit = true;
        return Reflect.get(t, p, r) as unknown;
      },
    });
    expect(parseTronAnnouncementMemo(proxy)).toBeUndefined();
    expect(proxyHit).toBe(false);

    const sabMemo = new Uint8Array(new SharedArrayBuffer(38));
    sabMemo.set(memo);
    expect(parseTronAnnouncementMemo(sabMemo)).toBeUndefined();
    expect(tronErrCode(() => buildTronAnnouncementMemo(new Uint8Array(new SharedArrayBuffer(33)), 1))).toBe('INVALID_INPUT');

    const detached = new Uint8Array(38);
    detached.set(memo);
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    expect(parseTronAnnouncementMemo(detached)).toBeUndefined();
    expect(tronErrCode(() => buildTronAnnouncementMemo(detached, 1))).toBe('INVALID_INPUT');

    // Medium #3: adapter.scan snapshots range bounds before forwarding to source(range)
    const keys = generateKeySet(seededRng(77));
    const seenRanges: { fromBlock: bigint; toBlock?: bigint }[] = [];
    const adapter = createTronAdapter('tron-nile', async function* (range) {
      await Promise.resolve();
      seenRanges.push(range);
      yield* [];
    });
    let fromReads = 0;
    const ac = new AbortController();
    for await (const item of adapter.scan(
      {
        get fromBlock() {
          fromReads++;
          return fromReads <= 3 ? 5n : -99n;
        },
        toBlock: 10n,
      },
      keys,
      ac.signal,
    )) {
      seenRanges.push(item as unknown as { fromBlock: bigint });
    }
    expect(seenRanges).toEqual([{ fromBlock: 5n, toBlock: 10n }]);

    // Medium #3: announcement getter zeroizing viewingSecret mid-call cannot bypass key validation or corrupt isolated check
    const zeroMid = generateKeySet(seededRng(88));
    const validEphHex = `0x${Buffer.from(generateKeySet(seededRng(12)).spendingPublicKey).toString('hex')}`;
    let ephGetterCalls = 0;
    const midRes = checkTronAnnouncement(
      {
        stealthAddress: OWNER,
        get ephemeralPublicKey() {
          ephGetterCalls++;
          zeroize(zeroMid.viewingSecret);
          return validEphHex;
        },
        metadata: '0x00',
      },
      zeroMid.viewingSecret,
      keys.spendingPublicKey,
    );
    expect(midRes).toEqual({ matches: false });
    expect(ephGetterCalls).toBe(1);

    expect(
      tronErrCode(() =>
        deriveTronStealthSecret(null as unknown as Parameters<typeof deriveTronStealthSecret>[0], keys),
      ),
    ).toBe('INVALID_INPUT');
  });

  it('1,000 fast-check runs never throw untyped errors on address decoding or feeLimit TOCTOU', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 120 }), fc.bigInt({ min: 1n, max: 1_000_000n }), (s, fee) => {
        try {
          decodeTronAddress(s);
        } catch (e) {
          expect(e).toBeInstanceOf(TronError);
        }
        let reads = 0;
        const body = buildTrc20TransferRequest({
          owner: OWNER,
          contract: CONTRACT,
          to: TO,
          amount: 1n,
          get feeLimit() {
            reads++;
            return reads === 1 ? fee : 999_999_999_999n;
          },
        });
        expect(body.fee_limit).toBe(Number(fee));
        expect(reads).toBe(1);
      }),
      { seed: 0x54524f4e, numRuns: 1000 },
    );
  });
});
