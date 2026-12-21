import * as fc from 'fast-check';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { bech32m } from '@scure/base';
import { schnorr } from '@noble/curves/secp256k1.js';
import { bytesToHex as toHex, concatBytes } from '@noble/hashes/utils.js';
import { Address, OutScript, TEST_NETWORK, Transaction } from '@scure/btc-signer';
import {
  BlindBitClient,
  HeaderAnchoredTweakSource,
  InMemoryTweakSource,
  SilentPaymentError,
  SoftwareSilentPaymentSigner,
  bech32mEncode,
  bip32Derive,
  buildSpendTransaction,
  buildSpendTransactionWithSigner,
  checkAmountSats,
  createBitcoinAdapter,
  createScanState,
  decodeSilentPaymentAddress,
  generateSilentPaymentKeys,
  parseRawTransaction,
  parseScanState,
  previewSweep,
  recordScannedBlock,
  resumeScan,
  scanBlocks,
  serializeScanState,
  silentPaymentAddress,
  syncHeaderChain,
  verifyKeyPathSpend,
  type BlockOutputs,
  type BlockTweaks,
  type FetchLike,
  type RandomSource,
  type ReceivedOutput,
  type SpendableOutput,
  type TweakSource,
} from './index.js';
import { blockHashOf, fakeTxid, makeBlock, p2wpkhInput } from './fixtures.testutil.js';
import { extend, regtestChain, REGTEST_GENESIS } from './headers.testutil.js';
import { seededRng } from './rng.testutil.js';

function errCode(fn: () => unknown): string {
  try {
    fn();
    return 'NO_THROW';
  } catch (e) {
    return e instanceof SilentPaymentError ? e.code : `NON_TYPED:${e instanceof Error ? e.constructor.name : typeof e}`;
  }
}

async function errCodeAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return 'NO_THROW';
  } catch (e) {
    return e instanceof SilentPaymentError ? e.code : `NON_TYPED:${e instanceof Error ? e.constructor.name : typeof e}`;
  }
}

describe('btc-silent-payments hardening regressions', () => {
  it('state.ts: handles chain shrinkage with omitted hashAt, rejects replayed confirmed outpoint before yield, and avoids key-only matchKey collisions', async () => {
    const alice = generateSilentPaymentKeys(seededRng('btc-state-alice'));
    const addr = silentPaymentAddress(alice, 'mainnet');
    const keys = { scanSecret: alice.scanSecret, spendPublicKey: alice.spendPublicKey };

    const b100 = makeBlock(100, [{ inputs: [p2wpkhInput('s0')], recipients: [addr] }]);
    const b101 = makeBlock(101, [{ inputs: [p2wpkhInput('s1')], recipients: [addr] }]);
    const b102 = makeBlock(102, [{ inputs: [p2wpkhInput('s2')], recipients: [addr] }]);
    const fullSource = new InMemoryTweakSource([b100, b101, b102]);
    let state = createScanState('mainnet', 100);
    const itFull = resumeScan({ source: fullSource, keys, state });
    for (;;) {
      const n = await itFull.next();
      if (n.done) {
        state = n.value;
        break;
      }
    }
    expect(state.lastHeight).toBe(102);

    // 1. Chain shrinkage without caller hashAt: source shrunk back to tip 100 and errors on >100
    const shrunkSource: TweakSource = {
      getTipHeight: () => Promise.resolve(100),
      getTweaks: (h) => (h <= 100 ? fullSource.getTweaks(h) : Promise.reject(new SilentPaymentError('TRANSPORT_FAILURE'))),
      getOutputs: (h) => (h <= 100 ? fullSource.getOutputs(h) : Promise.reject(new SilentPaymentError('TRANSPORT_FAILURE'))),
    };
    const rolledStates: number[] = [];
    const itShrunk = resumeScan({
      source: shrunkSource,
      keys,
      state,
      onState: (s) => {
        rolledStates.push(s.lastHeight);
      },
    });
    const endShrunk = await itShrunk.next();
    expect(endShrunk.done).toBe(true);
    expect(rolledStates).toEqual([100]);
    if (endShrunk.done) {
      expect(endShrunk.value.lastHeight).toBe(100);
      expect(endShrunk.value.matches.filter((m) => m.height > 100).every((m) => m.status === 'pending')).toBe(true);
    }

    // 2. Confirmed outpoint replay must throw INVALID_INPUT BEFORE yielding the replayed output
    const replayBlock: typeof b100 = {
      tweaks: { ...b100.tweaks, height: 103, blockHash: blockHashOf(103) },
      outputs: { ...b100.outputs, height: 103, blockHash: blockHashOf(103) },
    };
    const replaySource = new InMemoryTweakSource([b100, b101, b102, replayBlock]);
    const replayIt = resumeScan({ source: replaySource, keys, state });
    let yieldedBeforeThrow = 0;
    let replayCode = 'NO_THROW';
    try {
      for (;;) {
        const next = await replayIt.next();
        if (next.done) break;
        yieldedBeforeThrow++;
      }
    } catch (e) {
      replayCode = e instanceof SilentPaymentError ? e.code : 'OTHER';
    }
    expect(yieldedBeforeThrow).toBe(0);
    expect(replayCode).toBe('INVALID_INPUT');

    // 3. Key-only matches sharing identical xOnlyPublicKey across heights must not collide/overwrite in recordScannedBlock or parseScanState
    const reusedKey = new Uint8Array(32).fill(0x55);
    const dummyFound = (h: number, k: number): ReceivedOutput => ({
      xOnlyPublicKey: reusedKey,
      spendTweak: alice.spendSecret,
      k,
      label: null,
      height: h,
      blockHash: blockHashOf(h),
      duplicateKey: false,
      verified: false,
    });
    let keyState = createScanState('mainnet', 10);
    keyState = recordScannedBlock(keyState, 10, blockHashOf(10), [dummyFound(10, 0)]);
    keyState = recordScannedBlock(keyState, 11, blockHashOf(11), [dummyFound(11, 0)]);
    expect(keyState.matches).toHaveLength(2);
    expect(parseScanState(serializeScanState(keyState)).matches).toHaveLength(2);
  });

  it('scanner.ts: validates xOnlyPublicKey bounds, defers seenKeys/seenOutpoints commit on verifier rejection, and catches duplicate omission in crossCheckBlock without extra getTweaks', async () => {
    const alice = generateSilentPaymentKeys(seededRng('btc-scan-alice'));
    const addr = silentPaymentAddress(alice, 'mainnet');
    const keys = { scanSecret: alice.scanSecret, spendPublicKey: alice.spendPublicKey };

    const b100 = makeBlock(100, [{ inputs: [p2wpkhInput('x0')], recipients: [addr] }]);
    // Reject bad xOnlyPublicKey length upfront
    const badLenSource: TweakSource = {
      getTipHeight: () => Promise.resolve(100),
      getTweaks: () => Promise.resolve(b100.tweaks),
      getOutputs: () =>
        Promise.resolve({
          height: 100,
          blockHash: b100.outputs.blockHash,
          outputs: [{ xOnlyPublicKey: new Uint8Array(31), txid: fakeTxid('t0'), vout: 0, amountSats: 1000n }],
        }),
    };
    expect(
      await errCodeAsync(async () => {
        for await (const item of scanBlocks({ source: badLenSource, keys, fromHeight: 100 })) {
          void item;
        }
      }),
    ).toBe('INVALID_RESPONSE');

    // Deferred commit: rejected output must not pollute caller's seenKeys
    const primary = new InMemoryTweakSource([b100]);
    const seenKeys = new Set<string>();
    expect(
      await errCodeAsync(async () => {
        for await (const item of scanBlocks({
          source: primary,
          keys,
          fromHeight: 100,
          seenKeys,
          verifyOutput: () => false,
        })) {
          void item;
        }
      }),
    ).toBe('INVALID_RESPONSE');
    expect(seenKeys.size).toBe(0);

    // Duplicate same-key outputs in primary vs omitted second duplicate in crossCheck (must fail INVALID_RESPONSE with 0 extra getTweaks)
    const origOut = b100.outputs.outputs[0]!;
    const dupPrimary: TweakSource = {
      getTipHeight: () => Promise.resolve(100),
      getTweaks: (): Promise<BlockTweaks> => Promise.resolve(b100.tweaks),
      getOutputs: (): Promise<BlockOutputs> =>
        Promise.resolve({
          height: 100,
          blockHash: b100.outputs.blockHash,
          outputs: [
            origOut,
            { xOnlyPublicKey: origOut.xOnlyPublicKey, txid: fakeTxid('dup-copy'), vout: 1, amountSats: 5000n },
          ],
        }),
    };
    const crossGetTweaksCalls: number[] = [];
    const crossOmittingDup: TweakSource = {
      getTipHeight: () => Promise.resolve(100),
      getTweaks: (h) => {
        crossGetTweaksCalls.push(h);
        return Promise.resolve(b100.tweaks);
      },
      getOutputs: (): Promise<BlockOutputs> =>
        Promise.resolve({
          height: 100,
          blockHash: b100.outputs.blockHash,
          outputs: [origOut],
        }),
    };
    expect(
      await errCodeAsync(async () => {
        for await (const item of scanBlocks({
          source: dupPrimary,
          keys,
          fromHeight: 100,
          crossCheck: crossOmittingDup,
        })) {
          void item;
        }
      }),
    ).toBe('INVALID_RESPONSE');
    expect(crossGetTweaksCalls).toEqual([]);
  });

  it('blindbit.ts: aborts pre-aborted signal before fetch and does not stall when cancel() hangs', async () => {
    let fetchCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    const clientAbort = new BlindBitClient({
      baseUrl: 'https://blindbit.example',
      fetch: () => {
        fetchCalls++;
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ height: 1 }) });
      },
    });
    expect(await errCodeAsync(() => clientAbort.getTipHeight(preAborted.signal))).toBe('ABORTED');
    expect(fetchCalls).toBe(0);

    let cancels = 0;
    const hangingFetch: FetchLike = () =>
      Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => null },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(64));
          },
          cancel() {
            cancels++;
            return new Promise(() => {
              // Never settles — must not stall BlindBitClient until timeoutMs
            });
          },
        }),
        json: () => Promise.resolve({}),
      });
    const capped = new BlindBitClient({
      baseUrl: 'https://blindbit.example',
      fetch: hangingFetch,
      timeoutMs: 5_000,
      maxResponseBytes: 16,
    });
    const t0 = Date.now();
    expect(await errCodeAsync(() => capped.getTipHeight())).toBe('INVALID_RESPONSE');
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(cancels).toBe(1);
  });

  it('spend.ts, headersync.ts, witness.ts, keys.ts, and adapter.ts harden signer, P2TR check, planSpend, header bounds, stack-free parsing, scan zeroization, and sp1 version preservation', async () => {
    const keys = generateSilentPaymentKeys(seededRng('btc-spend-sec'));
    const txidA = fakeTxid('in-a');
    const signer = new SoftwareSilentPaymentSigner(keys.spendSecret);

    // Signer #keys rejects duplicate outpoints and out-of-range amountSats with SIGNER_REFUSED
    const baseIn = {
      txid: txidA,
      vout: 0,
      amountSats: 10_000n,
      xOnlyPublicKey: new Uint8Array(32).fill(1),
      spendTweak: keys.scanSecret,
    };
    expect(
      await errCodeAsync(() =>
        signer.computeEcdhShare({
          inputs: [baseIn, { ...baseIn, txid: txidA.toUpperCase() }],
          scanPublicKey: keys.scanPublicKey,
        }),
      ),
    ).toBe('SIGNER_REFUSED');
    expect(
      await errCodeAsync(() =>
        signer.computeEcdhShare({
          inputs: [{ ...baseIn, amountSats: 21_000_000n * 100_000_000n + 1n }],
          scanPublicKey: keys.scanPublicKey,
        }),
      ),
    ).toBe('SIGNER_REFUSED');

    // verifyKeyPathSpend rejects 34-byte P2WSH script (0x00 0x20 ...) even with matching xOnly bytes
    const priv = new Uint8Array(keys.spendSecret);
    const pubX = schnorr.getPublicKey(priv);
    const tx = new Transaction({ version: 2 });
    const dummySig = schnorr.sign(new Uint8Array(32).fill(3), priv);
    tx.addInput({ txid: txidA, index: 0, witnessUtxo: { script: concatBytes(Uint8Array.of(0x51, 0x20), pubX), amount: 10_000n } });
    tx.addOutputAddress(Address(TEST_NETWORK).encode({ type: 'wpkh', hash: new Uint8Array(20).fill(1) }), 9_000n, TEST_NETWORK);
    tx.updateInput(0, { tapKeySig: dummySig, finalScriptWitness: [dummySig] });
    const rawTx = tx.toBytes(true, true);
    expect(
      verifyKeyPathSpend(rawTx, [{ script: concatBytes(Uint8Array.of(0x00, 0x20), pubX), amountSats: 10_000n }]),
    ).toBe(false);

    // planSpend validates sp1/tsp1 changeAddress even when sweep means change === 0n, and rejects total > SATS_MAX
    const spMain = silentPaymentAddress(keys, 'mainnet');
    const outOk: SpendableOutput = {
      txid: txidA,
      vout: 0,
      amountSats: 20_000n,
      xOnlyPublicKey: pubX,
      spendTweak: keys.scanSecret,
    };
    const badChangeAddr = `${spMain.slice(0, -1)}${spMain.endsWith('q') ? 'p' : 'q'}`;
    expect(
      errCode(() =>
        buildSpendTransaction({
          outputs: [outOk],
          spendSecret: keys.spendSecret,
          destinations: [{ address: spMain }],
          changeAddress: badChangeAddr,
          feeRate: 2,
          network: 'mainnet',
        }),
      ),
    ).toBe('INVALID_ADDRESS');

    // HeaderAnchoredTweakSource pre-checks tip - (minConf - 1) before invoking inner source & clamps getTipHeight
    const chain = regtestChain();
    const hdrs = [REGTEST_GENESIS, ...extend(REGTEST_GENESIS, 4, 600, 0x207fffff, 1)];
    await syncHeaderChain(chain, {
      getTipHeight: () => Promise.resolve(4),
      getHeaders: (from, count) => Promise.resolve(hdrs.slice(from, from + count)),
    });
    let innerCalls = 0;
    const anchored = new HeaderAnchoredTweakSource(
      {
        getTipHeight: () => Promise.resolve(4),
        getTweaks: (h) => {
          innerCalls++;
          return Promise.resolve({ height: h, blockHash: chain.hashAt(h) ?? blockHashOf(h), tweaks: [] });
        },
        getOutputs: (h) => Promise.resolve({ height: h, blockHash: chain.hashAt(h) ?? blockHashOf(h), outputs: [] }),
      },
      chain,
      { minConfirmations: 3 },
    );
    expect(await anchored.getTipHeight()).toBe(2);
    expect(await errCodeAsync(() => anchored.getTweaks(3))).toBe('INVALID_INPUT');
    expect(innerCalls).toBe(0);

    // witness.ts: parses large SegWit witness (>70KB, would exceed call stack with [...subarray] spread)
    const bigWitness = new Uint8Array(72_000).fill(0xab);
    const bigTx = new Transaction({ version: 2 });
    bigTx.addOutput({ script: OutScript.encode({ type: 'wpkh', hash: new Uint8Array(20).fill(2) }), amount: 1_000n });
    bigTx.addInput({ txid: txidA, index: 0, finalScriptWitness: [bigWitness] });
    const bigBytes = bigTx.toBytes(true, true);
    const parsedBig = parseRawTransaction(toHex(bigBytes));
    expect(parsedBig.inputs[0]?.witness[0]?.length).toBe(72_000);

    // keys.ts: generateSilentPaymentKeys zeroizes intermediate scan key if RNG fails on subsequent draw
    let rngDraws = 0;
    let firstBuf: Uint8Array | undefined;
    const failingRng: RandomSource = {
      getRandomValues(b) {
        rngDraws++;
        if (rngDraws === 1) {
          const u8 = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
          u8.fill(0x11);
          firstBuf = u8;
          return b;
        }
        throw new Error('entropy exhausted');
      },
    };
    expect(() => generateSilentPaymentKeys(failingRng)).toThrow();
    expect(firstBuf?.every((x) => x === 0)).toBe(true);

    // adapter.ts: preserves non-zero BIP-352 version v1 in canonical / payment request address
    const decoded0 = decodeSilentPaymentAddress(spMain, 'mainnet');
    const payload = concatBytes(decoded0.scanPublicKey, decoded0.spendPublicKey);
    const v1Addr = bech32mEncode('sp', [1, ...bech32m.toWords(payload)], 1023);
    const adp = createBitcoinAdapter({ network: 'mainnet' });
    expect(adp.parseRecipient(v1Addr).canonical).toBe(v1Addr);
    const req = adp.buildPaymentRequest({ chainId: 'btc-mainnet', address: v1Addr, amountSats: 5_000n });
    expect(req.address).toBe(v1Addr);
  });

  it('1,000 deterministic fast-check fuzz runs never throw untyped errors on parseRawTransaction, parseScanState, decodeSilentPaymentAddress, or checkAmountSats', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 140 }), fc.uint8Array({ maxLength: 140 }), fc.bigInt(), (s, bytes, amt) => {
        for (const fn of [
          () => parseRawTransaction(s),
          () => parseRawTransaction(bytes),
          () => parseScanState(s),
          () => decodeSilentPaymentAddress(s),
          () => checkAmountSats(amt),
        ]) {
          try {
            fn();
          } catch (e) {
            expect(e).toBeInstanceOf(SilentPaymentError);
          }
        }
      }),
      { seed: 0x42544331, numRuns: 1000 },
    );
  });

  it('review finding 1 & 7: resumeScan propagates transient errors on h <= tip without wiping confirmed state and rejects bad explicit toHeight', async () => {
    const alice = generateSilentPaymentKeys(seededRng('btc-review-f1'));
    const addr = silentPaymentAddress(alice, 'mainnet');
    const keys = { scanSecret: alice.scanSecret, spendPublicKey: alice.spendPublicKey };
    const b100 = makeBlock(100, [{ inputs: [p2wpkhInput('f1-0')], recipients: [addr] }]);
    const b101 = makeBlock(101, [{ inputs: [p2wpkhInput('f1-1')], recipients: [addr] }]);
    const base = new InMemoryTweakSource([b100, b101]);

    let state = createScanState('mainnet', 100);
    const init = resumeScan({ source: base, keys, state });
    for (;;) {
      const n = await init.next();
      if (n.done) {
        state = n.value;
        break;
      }
    }

    const transientDrop: TweakSource = {
      getTipHeight: () => Promise.resolve(101),
      getTweaks: () => Promise.reject(new SilentPaymentError('TRANSPORT_FAILURE')),
      getOutputs: (h) => base.getOutputs(h),
    };
    const savedStates: number[] = [];
    expect(
      await errCodeAsync(async () => {
        for await (const item of resumeScan({
          source: transientDrop,
          keys,
          state,
          onState: (s) => {
            savedStates.push(s.lastHeight);
          },
        })) {
          void item;
        }
      }),
    ).toBe('TRANSPORT_FAILURE');
    expect(savedStates).toEqual([]);

    expect(
      await errCodeAsync(async () => {
        for await (const item of resumeScan({ source: base, keys, state, toHeight: -1 })) {
          void item;
        }
      }),
    ).toBe('INVALID_INPUT');
  });

  it('review finding 2: BlindBitClient maps abort during stream/json to ABORTED and cancels promptly without waiting timeoutMs', async () => {
    const acStream = new AbortController();
    const streamAbortClient = new BlindBitClient({
      baseUrl: 'https://blindbit.example',
      timeoutMs: 20_000,
      fetch: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: () => Promise.resolve({}),
          body: new ReadableStream<Uint8Array>({
            pull() {
              acStream.abort();
              return Promise.reject(new DOMException('The operation was aborted', 'AbortError'));
            },
          }),
        }),
    });
    expect(await errCodeAsync(() => streamAbortClient.getTipHeight(acStream.signal))).toBe('ABORTED');

    const acJson = new AbortController();
    const jsonAbortClient = new BlindBitClient({
      baseUrl: 'https://blindbit.example',
      timeoutMs: 20_000,
      fetch: () =>
        Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: () => {
            acJson.abort();
            return Promise.reject(new DOMException('Aborted', 'AbortError'));
          },
        }),
    });
    expect(await errCodeAsync(() => jsonAbortClient.getTipHeight(acJson.signal))).toBe('ABORTED');

    const acHang = new AbortController();
    const hangClient = new BlindBitClient({
      baseUrl: 'https://blindbit.example',
      timeoutMs: 20_000,
      fetch: () => new Promise(() => undefined),
    });
    setTimeout(() => {
      acHang.abort();
    }, 10);
    const t0 = Date.now();
    expect(await errCodeAsync(() => hangClient.getTipHeight(acHang.signal))).toBe('ABORTED');
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it('review finding 3 & 7: scanner validates tweak elements, crossCheckWholeBlock shapes, and rejects uppercase blockHash', async () => {
    const alice = generateSilentPaymentKeys(seededRng('btc-review-f3'));
    const addr = silentPaymentAddress(alice, 'mainnet');
    const keys = { scanSecret: alice.scanSecret, spendPublicKey: alice.spendPublicKey };
    const b100 = makeBlock(100, [{ inputs: [p2wpkhInput('f3-0')], recipients: [addr] }]);

    const badTweakSrc = (tweaks: unknown[]): TweakSource => ({
      getTipHeight: () => Promise.resolve(100),
      getTweaks: (): Promise<BlockTweaks> =>
        Promise.resolve({ height: 100, blockHash: b100.tweaks.blockHash, tweaks: tweaks as BlockTweaks['tweaks'] }),
      getOutputs: (): Promise<BlockOutputs> => Promise.resolve(b100.outputs),
    });

    const sparseTweaks: unknown[] = [];
    sparseTweaks.length = 1;
    const sabTweak = new Uint8Array(new SharedArrayBuffer(33));
    sabTweak[0] = 0x02;
    sabTweak[32] = 1;

    for (const tweaks of [[null as unknown], [new Uint8Array(32)], sparseTweaks, [sabTweak]]) {
      expect(
        await errCodeAsync(async () => {
          for await (const item of scanBlocks({ source: badTweakSrc(tweaks), keys, fromHeight: 100 })) {
            void item;
          }
        }),
      ).toBe('INVALID_RESPONSE');
    }

    // crossCheckWholeBlock malformed second-source tweaks fail closed with INVALID_RESPONSE
    const emptyB100 = makeBlock(100, []);
    const primaryEmpty = new InMemoryTweakSource([emptyB100]);
    const malformedSecond: TweakSource = {
      getTipHeight: () => Promise.resolve(100),
      getTweaks: (): Promise<BlockTweaks> =>
        Promise.resolve({
          height: 100,
          blockHash: emptyB100.tweaks.blockHash,
          tweaks: [new Uint8Array(32)] as unknown as BlockTweaks['tweaks'],
        }),
      getOutputs: () => Promise.resolve(emptyB100.outputs),
    };
    expect(
      await errCodeAsync(async () => {
        for await (const item of scanBlocks({
          source: primaryEmpty,
          crossCheck: malformedSecond,
          crossCheckSample: { rate: 1, random: () => 0 },
          keys,
          fromHeight: 100,
        })) {
          void item;
        }
      }),
    ).toBe('INVALID_RESPONSE');

    // uppercase blockHash rejected consistently with recordScannedBlock
    const upperSrc: TweakSource = {
      getTipHeight: () => Promise.resolve(100),
      getTweaks: () => Promise.resolve({ ...emptyB100.tweaks, blockHash: emptyB100.tweaks.blockHash.toUpperCase() }),
      getOutputs: () => Promise.resolve({ ...emptyB100.outputs, blockHash: emptyB100.outputs.blockHash.toUpperCase() }),
    };
    expect(
      await errCodeAsync(async () => {
        for await (const item of scanBlocks({ source: upperSrc, keys, fromHeight: 100 })) {
          void item;
        }
      }),
    ).toBe('REORG_DETECTED');
  });

  it('review finding 4, 5, 6, 8: previewSweep SATS_MAX, async computeEcdhShare, signer #keys validation, post-confirm dispose/abort, cross-realm Uint8Array, and bip32Derive cleanup', async () => {
    const keys = generateSilentPaymentKeys(seededRng('btc-review-f4'));
    const spMain = silentPaymentAddress(keys, 'mainnet');

    // previewSweep enforces total <= SATS_MAX
    expect(
      errCode(() =>
        previewSweep({
          inputAmountsSats: [15_000_000_000_000_00n, 15_000_000_000_000_00n],
          address: spMain,
          feeRate: 2,
          network: 'mainnet',
        }),
      ),
    ).toBe('INVALID_AMOUNT');

    // computeEcdhShare always returns a rejected Promise on invalid input (never throws synchronously)
    const signer = new SoftwareSilentPaymentSigner(keys.spendSecret);
    let syncThrew = false;
    let rejectedCode = 'NONE';
    try {
      const promise = signer.computeEcdhShare({ inputs: [], scanPublicKey: keys.scanPublicKey });
      await promise.catch((e: unknown) => {
        rejectedCode = e instanceof SilentPaymentError ? e.code : 'OTHER';
      });
    } catch {
      syncThrew = true;
    }
    expect(syncThrew).toBe(false);
    expect(rejectedCode).toBe('SIGNER_REFUSED');

    // #keys validates spendTweak and xOnlyPublicKey strictly as unshared scalars / 32B Uint8Arrays
    const outSpend = spendPrivateKeyForTest(keys);
    const badTweakZero: SpendableOutput = { ...outSpend, spendTweak: new Uint8Array(32) as unknown as typeof outSpend.spendTweak };
    const badXOnlyPlain: SpendableOutput = { ...outSpend, xOnlyPublicKey: Array.from(outSpend.xOnlyPublicKey) as unknown as Uint8Array };
    for (const bad of [badTweakZero, badXOnlyPlain, { ...outSpend, spendTweak: undefined as never }]) {
      expect(await errCodeAsync(() => signer.computeEcdhShare({ inputs: [bad], scanPublicKey: keys.scanPublicKey }))).toBe('SIGNER_REFUSED');
    }

    // post-confirm abort & dispose races inside signSpend
    const ac = new AbortController();
    const signerAbortAfterConfirm = new SoftwareSilentPaymentSigner(keys.spendSecret, {
      confirm: () => {
        ac.abort();
        return true;
      },
    });
    expect(
      await errCodeAsync(() =>
        buildSpendTransactionWithSigner(
          {
            outputs: [outSpend],
            destinations: [{ address: spMain }],
            feeRate: 2,
            network: 'mainnet',
          },
          signerAbortAfterConfirm,
          ac.signal,
        ),
      ),
    ).toBe('ABORTED');

    const signerRef: SoftwareSilentPaymentSigner = new SoftwareSilentPaymentSigner(keys.spendSecret, {
      confirm: () => {
        signerRef.dispose();
        return true;
      },
    });
    expect(
      await errCodeAsync(() =>
        buildSpendTransactionWithSigner(
          {
            outputs: [outSpend],
            destinations: [{ address: spMain }],
            feeRate: 2,
            network: 'mainnet',
          },
          signerRef,
        ),
      ),
    ).toBe('SIGNER_REFUSED');

    // Cross-realm Uint8Array in parseRawTransaction and buildSpendTransactionWithSigner
    const toCrossRealm = runInNewContext('(arr) => Uint8Array.from(arr)') as (arr: Uint8Array) => Uint8Array;
    const built = buildSpendTransaction({
      outputs: [outSpend],
      spendSecret: keys.spendSecret,
      destinations: [{ address: spMain }],
      feeRate: 2,
      network: 'mainnet',
    });
    const crossRealmRaw = toCrossRealm(built.rawTx);
    expect(parseRawTransaction(crossRealmRaw).outputs.length).toBeGreaterThan(0);

    const signerOk = new SoftwareSilentPaymentSigner(keys.spendSecret);
    const wrappedSigner = {
      kind: 'software' as const,
      getSpendPublicKey: async (sig?: AbortSignal) =>
        toCrossRealm(await signerOk.getSpendPublicKey(sig)) as Awaited<
          ReturnType<SoftwareSilentPaymentSigner['getSpendPublicKey']>
        >,
      computeEcdhShare: async (r: Parameters<SoftwareSilentPaymentSigner['computeEcdhShare']>[0], sig?: AbortSignal) =>
        toCrossRealm(await signerOk.computeEcdhShare(r, sig)),
      signSpend: async (r: Parameters<SoftwareSilentPaymentSigner['signSpend']>[0], sig?: AbortSignal) => {
        const sigs = await signerOk.signSpend(r, sig);
        return sigs.map((s) => toCrossRealm(s));
      },
    };
    const signedCross = await buildSpendTransactionWithSigner(
      { outputs: [outSpend], destinations: [{ address: spMain }], feeRate: 2, network: 'mainnet' },
      wrappedSigner,
    );
    expect(signedCross.rawTx.length).toBeGreaterThan(0);

    // bip32Derive failure mid-path throws INVALID_INPUT without unhandled error
    expect(errCode(() => bip32Derive(new Uint8Array(32).fill(7), [0, -1]))).toBe('INVALID_INPUT');
  });

  it('re-review findings 1-4: allows genesis -1 clamped tipHeight, rejects corrupt sourceTip before reconcile, rejects sparse sigs, validates silentPaymentOutputs, and guards null getSpends', async () => {
    const keys = generateSilentPaymentKeys(seededRng('btc-rereview'));
    const spMain = silentPaymentAddress(keys, 'mainnet');
    const scanKeys = { scanSecret: keys.scanSecret, spendPublicKey: keys.spendPublicKey };

    // 1a. HeaderAnchoredTweakSource anchored at checkpointHeight 0 with < minConf blocks returns tipHeight = -1; resumeScan must return state cleanly
    const chain0 = regtestChain();
    const hdr0 = [REGTEST_GENESIS, ...extend(REGTEST_GENESIS, 1, 600, 0x207fffff, 1)];
    await syncHeaderChain(chain0, {
      getTipHeight: () => Promise.resolve(1),
      getHeaders: (from, count) => Promise.resolve(hdr0.slice(from, from + count)),
    });
    const anchoredGenesis = new HeaderAnchoredTweakSource(
      new InMemoryTweakSource([]),
      chain0,
      { minConfirmations: 6 },
    );
    expect(await anchoredGenesis.getTipHeight()).toBe(-1);
    const s0 = createScanState('mainnet', 0);
    const it0 = resumeScan({ source: anchoredGenesis, keys: scanKeys, state: s0 });
    const res0 = await it0.next();
    expect(res0.done).toBe(true);
    if (res0.done) expect(res0.value.lastHeight).toBe(-1);

    // 1b. Corrupt source.getTipHeight() (< -1 or non-integer) fails BEFORE reconcile/onState even when p.toHeight is passed
    const b100 = makeBlock(100, []);
    const base100 = new InMemoryTweakSource([b100]);
    let s100 = createScanState('mainnet', 100);
    const it100 = resumeScan({ source: base100, keys: scanKeys, state: s100 });
    for (;;) {
      const n = await it100.next();
      if (n.done) {
        s100 = n.value;
        break;
      }
    }
    const rolledOnBadTip: number[] = [];
    const badTipSrc: TweakSource = {
      getTipHeight: () => Promise.resolve(-5),
      getTweaks: (h) => base100.getTweaks(h),
      getOutputs: (h) => base100.getOutputs(h),
    };
    expect(
      await errCodeAsync(async () => {
        for await (const item of resumeScan({
          source: badTipSrc,
          keys: scanKeys,
          state: s100,
          toHeight: 100,
          onState: (next) => {
            rolledOnBadTip.push(next.lastHeight);
          },
        })) {
          void item;
        }
      }),
    ).toBe('INVALID_RESPONSE');
    expect(rolledOnBadTip).toEqual([]);

    // 2. External signer returning sparse array of signatures must fail with SIGNER_REFUSED (never @scure finalize Error)
    const outSpend = spendPrivateKeyForTest(keys);
    const signerOk = new SoftwareSilentPaymentSigner(keys.spendSecret);
    const sparseSigner = {
      kind: 'software' as const,
      getSpendPublicKey: (sig?: AbortSignal) => signerOk.getSpendPublicKey(sig),
      computeEcdhShare: (r: Parameters<SoftwareSilentPaymentSigner['computeEcdhShare']>[0], sig?: AbortSignal) =>
        signerOk.computeEcdhShare(r, sig),
      signSpend: () => {
        const sparse = new Array<Uint8Array>(1);
        return Promise.resolve(sparse);
      },
    };
    expect(
      await errCodeAsync(() =>
        buildSpendTransactionWithSigner(
          { outputs: [outSpend], destinations: [{ address: spMain }], feeRate: 2, network: 'mainnet' },
          sparseSigner,
        ),
      ),
    ).toBe('SIGNER_REFUSED');

    // 3. SoftwareSilentPaymentSigner.signSpend rejects malformed req.silentPaymentOutputs cleanly with SIGNER_REFUSED
    const built = buildSpendTransaction({
      outputs: [outSpend],
      spendSecret: keys.spendSecret,
      destinations: [{ address: spMain }],
      feeRate: 2,
      network: 'mainnet',
    });
    const psbtBytes = Transaction.fromRaw(built.rawTx).toPSBT();
    for (const badSp of [undefined, [null], [{ outputIndex: 0 }]]) {
      expect(
        await errCodeAsync(() =>
          signerOk.signSpend({
            psbt: psbtBytes,
            inputs: [outSpend],
            silentPaymentOutputs: badSp as never,
            network: 'mainnet',
          }),
        ),
      ).toBe('SIGNER_REFUSED');
    }

    // 4. scanBlocks rejects null getSpends response with REORG_DETECTED (not untyped TypeError)
    const nullSpendsSrc: TweakSource = {
      getTipHeight: () => Promise.resolve(100),
      getTweaks: (h) => base100.getTweaks(h),
      getOutputs: (h) => base100.getOutputs(h),
      getSpends: () => Promise.resolve(null as never),
    };
    expect(
      await errCodeAsync(async () => {
        for await (const item of scanBlocks({
          source: nullSpendsSrc,
          keys: scanKeys,
          fromHeight: 100,
          onSpend: () => undefined,
        })) {
          void item;
        }
      }),
    ).toBe('REORG_DETECTED');
  });
});

function spendPrivateKeyForTest(keys: ReturnType<typeof generateSilentPaymentKeys>): SpendableOutput {
  const pubCompressed = keys.spendPublicKey;
  const xOnly = pubCompressed.subarray(1);
  // Derive an actual tweaked output using valid scalar keys.scanSecret:
  const priv = schnorr.utils.randomSecretKey();
  void priv;
  const bSpendNum = BigInt(`0x${toHex(keys.spendSecret)}`);
  const tweakNum = BigInt(`0x${toHex(keys.scanSecret)}`);
  const n = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141');
  const sumBytes = Uint8Array.from(
    ((bSpendNum + tweakNum) % n)
      .toString(16)
      .padStart(64, '0')
      .match(/../g)!
      .map((h) => Number.parseInt(h, 16)),
  );
  const pub = schnorr.getPublicKey(sumBytes);
  void xOnly;
  return {
    txid: fakeTxid('review-spend'),
    vout: 0,
    amountSats: 20_000n,
    xOnlyPublicKey: pub,
    spendTweak: keys.scanSecret,
  };
}
