import { createHash } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { generateKeySet, zeroize } from '@ghostpay/core-crypto';
import { describe, expect, it } from 'vitest';
import {
  TronAdapterError,
  buildAnnouncementMemo,
  buildTrc20Transfer,
  buildTrxTransfer,
  checkTronAnnouncement,
  createHttpRpc,
  createTronAdapter,
  decodeRawTx,
  decodeTronAddress,
  deriveTronStealth,
  deriveTronStealthKey,
  encodeSignedTransactionHex,
  encodeTrc20TransferData,
  encodeTronAddress,
  encodeTronMetaAddress,
  estimateBandwidthBytes,
  estimateBurn,
  getBlockRange,
  getChainParametersRaw,
  getTransactionInfo,
  parseAnnouncementMemo,
  parseChainParameters,
  scanTron,
  signTronTx,
  suggestFeeLimit,
  tronAddressFromEvm,
  tronAddressToHex,
  type TronAsset,
  type TronInvoice,
  type TronNetwork,
  type TronRpc,
  type UnsignedTronTx,
} from './index.js';
import { decodeFields, fBytes, fVarint, varint } from './protobuf.js';
import { seededRng } from './rng.testutil.js';

const I64_MAX = (1n << 63n) - 1n;
const OWNER = tronAddressFromEvm(`0x${'11'.repeat(20)}`);
const TO = tronAddressFromEvm(`0x${'22'.repeat(20)}`);
const CONTRACT = tronAddressFromEvm(`0x${'33'.repeat(20)}`);
const REF_BLOCK = { number: 123n, blockId: 'aa'.repeat(32) };
const TS = 1_700_000_000_000n;

function errCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof TronAdapterError) return e.code;
    return `NON_TYPED:${e instanceof Error ? e.constructor.name : typeof e}`;
  }
  return 'NO_THROW';
}

async function errCodeAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    if (e instanceof TronAdapterError) return e.code;
    return `NON_TYPED:${e instanceof Error ? e.constructor.name : typeof e}`;
  }
  return 'NO_THROW';
}

describe('tron-adapter hardening regressions', () => {
  describe('signing TOCTOU & encodeSignedTransactionHex hardening (tx.ts)', () => {
    it('snapshots tx.txID and clones non-empty tx.rawData once in signTronTx and compares full 33-byte keys', () => {
      const keys = generateKeySet(seededRng('tron-sign-1'));
      const validTx = buildTrxTransfer({
        owner: OWNER,
        to: TO,
        amountSun: 1_000_000n,
        refBlock: REF_BLOCK,
        timestampMs: TS,
      });
      const decoyTx = buildTrxTransfer({
        owner: OWNER,
        to: CONTRACT,
        amountSun: 9_000_000n,
        refBlock: REF_BLOCK,
        timestampMs: TS + 1000n,
      });

      // Getter TOCTOU: read 1 checks sha256(rawData) === txID (passes if read 1 == validTx.txID),
      // read 2 signs decoyTx.txID on vulnerable code!
      let idReads = 0;
      let rawReads = 0;
      const toctouTx: UnsignedTronTx = {
        get txID() {
          idReads++;
          return idReads === 1 ? validTx.txID : decoyTx.txID;
        },
        rawDataHex: validTx.rawDataHex,
        get rawData() {
          rawReads++;
          return rawReads === 1 ? validTx.rawData : decoyTx.rawData;
        },
      };
      const sigHex = signTronTx(toctouTx, keys.spendingSecret);
      expect(idReads).toBe(1);
      expect(rawReads).toBe(1);
      expect(sigHex).toMatch(/^[0-9a-f]{130}$/);

      // Wait — check malformed txID / empty rawData / encodeSignedTransactionHex validation
      expect(errCode(() => signTronTx({ ...validTx, txID: 'not-hex' }, keys.spendingSecret))).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          signTronTx(
            { rawData: new Uint8Array(0), rawDataHex: '', txID: validTx.txID },
            keys.spendingSecret,
          ),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          encodeSignedTransactionHex(
            { rawData: new Uint8Array(0), rawDataHex: '', txID: validTx.txID },
            sigHex,
          ),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          encodeSignedTransactionHex(
            { rawData: validTx.rawData, rawDataHex: validTx.rawDataHex, txID: decoyTx.txID },
            sigHex,
          ),
        ),
      ).toBe('INVALID_INPUT');
    });
  });

  describe('protobuf & Transaction.raw bounds (tx.ts, protobuf.ts)', () => {
    it('rejects field 11 with non-length-delimited wire type, int64 > I64_MAX, 0n amounts, missing headers, and non-bigint inputs', () => {
      // Field 11 with varint wire type (tag = (11 << 3) | 0 = 0x58, value = 1)
      expect(errCode(() => decodeRawTx(Uint8Array.of(0x58, 0x01)))).toBe('INVALID_PROTOBUF');

      // I64_MAX + 1n overflow rejected in builders
      expect(
        errCode(() =>
          buildTrxTransfer({
            owner: OWNER,
            to: TO,
            amountSun: I64_MAX + 1n,
            refBlock: REF_BLOCK,
            timestampMs: TS,
          }),
        ),
      ).toBe('INVALID_AMOUNT');
      expect(
        errCode(() =>
          buildTrc20Transfer({
            owner: OWNER,
            contract: CONTRACT,
            to: TO,
            amount: 100n,
            feeLimitSun: I64_MAX + 1n,
            refBlock: REF_BLOCK,
            timestampMs: TS,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          buildTrxTransfer({
            owner: OWNER,
            to: TO,
            amountSun: '1000' as unknown as bigint,
            refBlock: REF_BLOCK,
            timestampMs: TS,
          }),
        ),
      ).toBe('INVALID_AMOUNT');

      // Hand-crafted Transaction.raw missing refBlockBytes/hash or timestamp/expiration or > I64_MAX
      const tx = buildTrxTransfer({
        owner: OWNER,
        to: TO,
        amountSun: 10n,
        refBlock: REF_BLOCK,
        timestampMs: TS,
        memo: Uint8Array.of(1, 2, 3),
      });
      const validDec = decodeRawTx(tx.rawData);
      expect(validDec.memo).toEqual(Uint8Array.of(1, 2, 3));

      // Extract contract field (11) only — omits refBlockBytes(1), refBlockHash(4), expiration(8), timestamp(14)
      const f11 = decodeFields(tx.rawData).find((x) => x.field === 11)!.bytes!;
      expect(errCode(() => decodeRawTx(fBytes(11, f11)))).toBe('INVALID_PROTOBUF');

      // Over-large varint field shift or NaN in protobuf helpers fails with INVALID_PROTOBUF
      expect(errCode(() => varint(Number.NaN))).toBe('INVALID_PROTOBUF');
      expect(errCode(() => fVarint(1 << 29, 1n))).toBe('INVALID_PROTOBUF');
      expect(errCode(() => decodeFields('not-bytes' as unknown as Uint8Array))).toBe('INVALID_PROTOBUF');
    });
  });

  describe('scanner, RPC, AUD-P1-05 meta keys, adapter, fees, and address hardening', () => {
    it('rejects 0n TRC-20, FAILED top-level tx info, non-41 log prefix, multi-ret failures, and pageSize NaN upfront', async () => {
      const keys = generateKeySet(seededRng('tron-scan-sec'));
      const meta = encodeTronMetaAddress(keys);
      const payment = deriveTronStealth(meta, seededRng('pay-sec'));
      const tx0 = buildTrc20Transfer({
        owner: OWNER,
        contract: CONTRACT,
        to: payment.stealthAddress,
        amount: 1n,
        feeLimitSun: 1_000_000n,
        refBlock: REF_BLOCK,
        timestampMs: TS,
        memo: payment.memo,
      });
      const txMulti = buildTrc20Transfer({
        owner: OWNER,
        contract: CONTRACT,
        to: payment.stealthAddress,
        amount: 2n,
        feeLimitSun: 1_000_000n,
        refBlock: REF_BLOCK,
        timestampMs: TS + 1n,
        memo: payment.memo,
      });

      // Craft a structurally valid 0n TRC-20 Transfer raw_data payload by zeroing the 32-byte BE amount inside calldata.
      const zeroRaw = new Uint8Array(tx0.rawData);
      const callPrefixHex = `a9059cbb${'0'.repeat(24)}${tronAddressToHex(payment.stealthAddress).slice(2)}${'0'.repeat(63)}1`;
      const callOffset = Buffer.from(zeroRaw).indexOf(Buffer.from(callPrefixHex, 'hex'));
      expect(callOffset).toBeGreaterThan(0);
      zeroRaw[callOffset + 67] = 0;
      const zeroRawHex = Buffer.from(zeroRaw).toString('hex');
      const zeroTxId = createHash('sha256').update(zeroRaw).digest('hex');

      const rpc = {
        calls: [] as { path: string; body: unknown }[],
        async post(path: string, body: unknown) {
          await Promise.resolve();
          this.calls.push({ path, body });
          if (path === '/wallet/getnowblock') return { block_header: { raw_data: { number: 5 } }, blockID: '00'.repeat(32) };
          if (path === '/wallet/getblockbylimitnext') {
            return {
              block: [
                {
                  block_header: { raw_data: { number: 5 } },
                  blockID: 'aa'.repeat(32),
                  transactions: [
                    // 0n TRC-20 transfer calldata (authentic protobuf + sha256 txID)
                    {
                      txID: zeroTxId,
                      raw_data_hex: zeroRawHex,
                      ret: [{ contractRet: 'SUCCESS' }],
                      raw_data: {
                        data: Buffer.from(payment.memo).toString('hex'),
                        contract: [
                          {
                            type: 'TriggerSmartContract',
                            parameter: {
                              value: {
                                owner_address: tronAddressToHex(OWNER),
                                contract_address: tronAddressToHex(CONTRACT),
                                data: `a9059cbb${'0'.repeat(24)}${tronAddressToHex(payment.stealthAddress).slice(2)}${'0'.repeat(64)}`,
                              },
                            },
                          },
                        ],
                      },
                    },
                    // Multi-ret where a subsequent contractRet is OUT_OF_ENERGY
                    {
                      txID: txMulti.txID,
                      raw_data_hex: txMulti.rawDataHex,
                      ret: [{ contractRet: 'SUCCESS' }, { contractRet: 'OUT_OF_ENERGY' }],
                      raw_data: {
                        data: Buffer.from(payment.memo).toString('hex'),
                        contract: [
                          {
                            type: 'TriggerSmartContract',
                            parameter: {
                              value: {
                                owner_address: tronAddressToHex(OWNER),
                                contract_address: tronAddressToHex(CONTRACT),
                                data: `a9059cbb${'0'.repeat(24)}${tronAddressToHex(payment.stealthAddress).slice(2)}${'0'.repeat(63)}2`,
                              },
                            },
                          },
                        ],
                      },
                    },
                    // Valid TRC-20 tx with FAILED top-level result on receipt endpoint
                    {
                      txID: tx0.txID,
                      raw_data_hex: tx0.rawDataHex,
                      ret: [{ contractRet: 'SUCCESS' }],
                      raw_data: {
                        data: Buffer.from(payment.memo).toString('hex'),
                        contract: [
                          {
                            type: 'TriggerSmartContract',
                            parameter: {
                              value: {
                                owner_address: tronAddressToHex(OWNER),
                                contract_address: tronAddressToHex(CONTRACT),
                                data: callPrefixHex,
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            };
          }
          if (path === '/wallet/gettransactioninfobyid') {
            return { id: tx0.txID, result: 'FAILED', receipt: {}, log: [] };
          }
          throw new Error(`unexpected ${path}`);
        },
      };

      const ac = new AbortController();
      const found: unknown[] = [];
      for await (const p of scanTron(rpc, {
        fromBlock: 5n,
        toBlock: 5n,
        viewingSecret: keys.viewingSecret,
        spendingPublicKey: keys.spendingPublicKey,
        signal: ac.signal,
      })) {
        found.push(p);
      }
      expect(found).toHaveLength(0);
      // Proves 0n & multi-ret failed before receipt lookup, while tx0 reached gettransactioninfobyid and was rejected by result: 'FAILED'.
      const infoCalls = rpc.calls.filter((c) => c.path === '/wallet/gettransactioninfobyid');
      expect(infoCalls).toHaveLength(1);
      expect(infoCalls[0]?.body).toEqual({ value: tx0.txID });

      // getTransactionInfo treats top-level result: 'FAILED' as resultOk: false
      const failedInfo = await getTransactionInfo(rpc, tx0.txID);
      expect(failedInfo.resultOk).toBe(false);

      // Spoofed log prefix '99...' (not '41...') must not confirm TRC-20
      const badPrefixCalls: string[] = [];
      const badPrefixRpc: TronRpc = {
        async post(path: string, body: unknown) {
          await Promise.resolve();
          if (path === '/wallet/getblockbylimitnext') {
            return {
              block: [
                {
                  block_header: { raw_data: { number: 5 } },
                  blockID: 'aa'.repeat(32),
                  transactions: [
                    {
                      txID: tx0.txID,
                      raw_data_hex: tx0.rawDataHex,
                      ret: [{ contractRet: 'SUCCESS' }],
                      raw_data: {
                        data: Buffer.from(payment.memo).toString('hex'),
                        contract: [
                          {
                            type: 'TriggerSmartContract',
                            parameter: {
                              value: {
                                owner_address: tronAddressToHex(OWNER),
                                contract_address: tronAddressToHex(CONTRACT),
                                data: callPrefixHex,
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            };
          }
          if (path === '/wallet/gettransactioninfobyid') {
            badPrefixCalls.push((body as { value: string }).value);
            return {
              id: tx0.txID,
              log: [
                {
                  address: `99${tronAddressToHex(CONTRACT).slice(2)}`,
                  topics: [
                    'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                    '0'.repeat(64),
                    `${'0'.repeat(24)}${tronAddressToHex(payment.stealthAddress).slice(2)}`,
                  ],
                  data: `${'0'.repeat(63)}1`,
                },
              ],
            };
          }
          throw new Error(`unexpected ${path}`);
        },
      };
      const outBadPrefix: unknown[] = [];
      for await (const p of scanTron(badPrefixRpc, {
        fromBlock: 5n,
        toBlock: 5n,
        viewingSecret: keys.viewingSecret,
        spendingPublicKey: keys.spendingPublicKey,
        signal: ac.signal,
      })) {
        outBadPrefix.push(p);
      }
      expect(badPrefixCalls).toEqual([tx0.txID]);
      expect(outBadPrefix).toHaveLength(0);

      // pageSize NaN / float / negative fromBlock must reject BEFORE RPC calls
      rpc.calls.length = 0;
      const badScan = scanTron(rpc, {
        fromBlock: 1n,
        pageSize: Number.NaN,
        viewingSecret: keys.viewingSecret,
        spendingPublicKey: keys.spendingPublicKey,
        signal: ac.signal,
      });
      expect(await errCodeAsync(() => badScan.next())).toBe('INVALID_INPUT');
      expect(rpc.calls).toEqual([]);
    });

    it('AUD-P1-05: checkTronAnnouncement validates viewingSecret/spendingPublicKey even when memo/address is invalid and maps GhostPayCryptoError to TronAdapterError', () => {
      const keys = generateKeySet(seededRng('tron-p1-05'));
      const badSecret = generateKeySet(seededRng('tron-zero')).viewingSecret;
      zeroize(badSecret);

      // Zeroized viewingSecret + invalid memo/stealthAddress MUST fail closed (throw TronAdapterError), never return false
      expect(
        errCode(() =>
          checkTronAnnouncement(
            { stealthAddress: 'not-tron', memo: new Uint8Array(2) },
            badSecret,
            keys.spendingPublicKey,
          ),
        ),
      ).toBe('INVALID_INPUT');

      expect(
        errCode(() =>
          checkTronAnnouncement(
            { stealthAddress: 'not-tron', memo: new Uint8Array(2) },
            keys.viewingSecret,
            new Uint8Array(33) as typeof keys.spendingPublicKey,
          ),
        ),
      ).toBe('INVALID_META_ADDRESS');

      // encodeTronMetaAddress / deriveTronStealthKey wrap GhostPayCryptoError into TronAdapterError
      expect(
        errCode(() =>
          encodeTronMetaAddress({
            spendingPublicKey: new Uint8Array(33) as typeof keys.spendingPublicKey,
            viewingPublicKey: keys.viewingPublicKey,
          }),
        ),
      ).toBe('INVALID_META_ADDRESS');
      expect(
        errCode(() =>
          deriveTronStealth(`st:trx:0x${'02'.repeat(66)}`),
        ),
      ).toBe('INVALID_META_ADDRESS');

      expect(errCode(() => buildAnnouncementMemo(new Array(33).fill(2) as unknown as Uint8Array, 1))).toBe(
        'INVALID_MEMO',
      );
      expect(parseAnnouncementMemo({ length: 38 } as unknown as Uint8Array)).toBeUndefined();
    });

    it('hardens createHttpRpc, getBlockRange, adapter getters/asset/prototype lookup, fees, and address codecs', async () => {
      expect(
        errCode(() => createHttpRpc({ baseUrl: { toString: () => 'https://nile.trongrid.io' } as unknown as string })),
      ).toBe('INVALID_INPUT');

      const rpc = createHttpRpc({
        baseUrl: 'https://nile.trongrid.io///',
        fetch: async () => {
          await Promise.resolve();
          return new Response(Uint8Array.of(0xff, 0xfe), { status: 200 });
        },
      });
      expect(await errCodeAsync(() => rpc.post('/wallet/getnowblock?bad=1', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => rpc.post('/wallet/getnowblock', { bad: 1n }))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => rpc.post('/wallet/getnowblock', {}))).toBe('INVALID_RESPONSE');
      expect(await errCodeAsync(() => getBlockRange(rpc, '1' as unknown as bigint, 2n))).toBe('INVALID_INPUT');

      expect(errCode(() => createTronAdapter({ network: 'constructor' as TronNetwork }))).toBe('CHAIN_DISABLED');

      const keys = generateKeySet(seededRng('tron-adp-1'));
      const meta = encodeTronMetaAddress(keys);
      const adapter = createTronAdapter({ network: 'nile' });

      expect(
        errCode(() =>
          adapter.buildPaymentRequest({
            chainId: 'tron-nile',
            recipient: meta,
            asset: { kind: 'bogus' } as unknown as TronAsset,
            amount: 100n,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          adapter.buildPaymentRequest({
            chainId: 'tron-nile',
            recipient: meta,
            asset: { kind: 'native' },
            amount: '100' as unknown as bigint,
          }),
        ),
      ).toBe('INVALID_AMOUNT');

      // Getter TOCTOU on buildPaymentRequest inv.recipient / inv.asset / b.payer / b.feeLimitSun
      let assetReads = 0;
      const inv: TronInvoice = {
        chainId: 'tron-nile',
        recipient: meta,
        get asset(): TronAsset {
          assetReads++;
          return assetReads === 1 ? { kind: 'native' } : { kind: 'trc20', contract: CONTRACT };
        },
        amount: 1_000_000n,
      };
      const req = adapter.buildPaymentRequest(inv);
      expect(req.asset).toBe('native');
      expect(assetReads).toBe(1);
      let payerReads = 0;
      const built = req.build({
        get payer() {
          payerReads++;
          return OWNER;
        },
        refBlock: REF_BLOCK,
        timestampMs: TS,
      });
      expect(built.preview.from).toBe(OWNER);
      expect(payerReads).toBe(1);

      expect(errCode(() => estimateBandwidthBytes(-1))).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          estimateBurn({
            params: { energyFeeSun: 0n, bandwidthFeeSun: 1000n },
            energy: 10n,
            bandwidthBytes: 10n,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(errCode(() => suggestFeeLimit({ energyFeeSun: 420n, bandwidthFeeSun: 1000n }, '10' as unknown as bigint))).toBe(
        'INVALID_INPUT',
      );
      expect(errCode(() => parseChainParameters([]))).toBe('INVALID_RESPONSE');
      expect(errCode(() => encodeTronAddress(new Array(21).fill(0x41) as unknown as Uint8Array))).toBe(
        'INVALID_ADDRESS',
      );
      expect(errCode(() => tronAddressFromEvm(null as unknown as string))).toBe('INVALID_ADDRESS');
    });

    it('covers defensive boundary, sparse-array, and error-mapping checks across all tron-adapter modules', async () => {
      const keys = generateKeySet(seededRng('tron-cov-keys'));
      const meta = encodeTronMetaAddress(keys);
      const payment = deriveTronStealth(meta, seededRng('tron-cov-pay'));

      // tx.ts & protobuf.ts boundaries
      expect(errCode(() => encodeTrc20TransferData('bad', 1n))).toBe('INVALID_ADDRESS');
      expect(errCode(() => encodeTrc20TransferData(TO, 0n))).toBe('INVALID_AMOUNT');
      expect(errCode(() => encodeTrc20TransferData(TO, 1n << 256n))).toBe('INVALID_AMOUNT');
      expect(
        errCode(() =>
          buildTrc20Transfer({
            owner: OWNER,
            contract: CONTRACT,
            to: TO,
            amount: 1n,
            feeLimitSun: '100' as unknown as bigint,
            refBlock: REF_BLOCK,
            timestampMs: TS,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          buildTrc20Transfer({
            owner: OWNER,
            contract: CONTRACT,
            to: TO,
            amount: 1n,
            feeLimitSun: I64_MAX + 1n,
            refBlock: REF_BLOCK,
            timestampMs: TS,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          buildTrxTransfer({
            owner: OWNER,
            to: TO,
            amountSun: 1n,
            refBlock: REF_BLOCK,
            timestampMs: 0n,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          buildTrxTransfer({
            owner: OWNER,
            to: TO,
            amountSun: 1n,
            refBlock: REF_BLOCK,
            timestampMs: TS,
            expirationMs: TS,
          }),
        ),
      ).toBe('INVALID_INPUT');
      const txNative = buildTrxTransfer({ owner: OWNER, to: TO, amountSun: 5n, refBlock: REF_BLOCK, timestampMs: TS });
      let encodeRead = 0;
      const proxyUnsigned = {
        rawData: txNative.rawData,
        rawDataHex: txNative.rawDataHex,
        get txID(): string {
          encodeRead++;
          return encodeRead === 1 ? txNative.txID : '00'.repeat(32);
        },
      };
      const signedOk = signTronTx(txNative, keys.spendingSecret);
      expect(encodeSignedTransactionHex(proxyUnsigned, signedOk)).toBe(encodeSignedTransactionHex(txNative, signedOk));
      expect(encodeRead).toBe(1);
      expect(errCode(() => encodeSignedTransactionHex({ ...txNative, txID: '00'.repeat(32) }, signedOk))).toBe(
        'INVALID_INPUT',
      );
      expect(errCode(() => encodeSignedTransactionHex(txNative, '00'.repeat(64)))).toBe('INVALID_INPUT');
      expect(errCode(() => encodeSignedTransactionHex({ ...txNative, rawData: new Uint8Array(0) }, signedOk))).toBe(
        'INVALID_INPUT',
      );
      expect(errCode(() => decodeFields(Uint8Array.of(0x80)))).toBe('INVALID_PROTOBUF');
      expect(errCode(() => decodeFields(Uint8Array.of(0x0a, 0x05, 0x01)))).toBe('INVALID_PROTOBUF');
      expect(errCode(() => decodeFields(Uint8Array.of(0x0e)))).toBe('INVALID_PROTOBUF');
      expect(errCode(() => fVarint(0, 1n))).toBe('INVALID_PROTOBUF');
      expect(errCode(() => fBytes(1 << 29, new Uint8Array(1)))).toBe('INVALID_PROTOBUF');
      expect(errCode(() => varint(-1))).toBe('INVALID_PROTOBUF');

      // rpc.ts defensive options, paths, serialization, block ranges, sparse logs
      expect(errCode(() => createHttpRpc(null as unknown as { baseUrl: string }))).toBe('INVALID_INPUT');
      expect(errCode(() => createHttpRpc({ baseUrl: 'https://nile.trongrid.io', apiKey: 123 as unknown as string }))).toBe(
        'INVALID_INPUT',
      );
      expect(
        errCode(() => createHttpRpc({ baseUrl: 'https://nile.trongrid.io', fetch: 'bad' as unknown as typeof fetch })),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() => createHttpRpc({ baseUrl: 'https://nile.trongrid.io', timeoutMs: '100' as unknown as number })),
      ).toBe('INVALID_INPUT');

      const mockHttp = createHttpRpc({
        baseUrl: 'https://nile.trongrid.io',
        apiKey: 'test-key',
        fetch: async () => {
          await Promise.resolve();
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });
      expect(await errCodeAsync(() => mockHttp.post('no-slash', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => mockHttp.post('//evil', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => mockHttp.post('/wallet/../bad', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => mockHttp.post('/wallet/getnowblock#frag', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => mockHttp.post('/wallet/getnowblock\\bad', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => mockHttp.post('/wallet/getnowblock', undefined))).toBe('INVALID_INPUT');
      const acSerialize = new AbortController();
      expect(
        await errCodeAsync(() =>
          mockHttp.post(
            '/wallet/getnowblock',
            {
              toJSON() {
                acSerialize.abort();
                throw new Error('boom');
              },
            },
            acSerialize.signal,
          ),
        ),
      ).toBe('ABORTED');
      expect(await getChainParametersRaw(mockHttp)).toEqual({ ok: true });
      expect(await errCodeAsync(() => getBlockRange(mockHttp, 1n, '2' as unknown as bigint))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => getBlockRange(mockHttp, 1n, BigInt(Number.MAX_SAFE_INTEGER)))).toBe('INVALID_INPUT');

      const sparseLogs: unknown[] = [];
      sparseLogs.length = 1;
      const sparseTopics: unknown[] = [];
      sparseTopics.length = 1;
      const fakeRpc = (reply: unknown): TronRpc => ({
        post: async () => {
          await Promise.resolve();
          return reply;
        },
      });
      expect(await errCodeAsync(() => getTransactionInfo(fakeRpc({}), ''))).toBe('INVALID_INPUT');
      // Hex ids compare case-insensitively; a different or non-string id is still refused.
      expect((await getTransactionInfo(fakeRpc({ id: 'ab'.repeat(32) }), 'AB'.repeat(32))).id).toBe('AB'.repeat(32));
      expect(await errCodeAsync(() => getTransactionInfo(fakeRpc({ id: 'cd'.repeat(32) }), 'AB'.repeat(32)))).toBe('INVALID_RESPONSE');
      expect(await errCodeAsync(() => getTransactionInfo(fakeRpc({ id: 'a', result: 123 }), 'a'))).toBe('INVALID_RESPONSE');
      expect(await errCodeAsync(() => getTransactionInfo(fakeRpc({ id: 'a', receipt: { result: 123 } }), 'a'))).toBe(
        'INVALID_RESPONSE',
      );
      expect(await errCodeAsync(() => getTransactionInfo(fakeRpc({ id: 'a', log: sparseLogs }), 'a'))).toBe(
        'INVALID_RESPONSE',
      );
      expect(
        await errCodeAsync(() => getTransactionInfo(fakeRpc({ id: 'a', log: [{ address: '41' + '11'.repeat(20), topics: sparseTopics }] }), 'a')),
      ).toBe('INVALID_RESPONSE');
      expect(
        await errCodeAsync(() =>
          getTransactionInfo(fakeRpc({ id: 'a', log: [{ address: '41' + '11'.repeat(20), topics: [], data: 123 }] }), 'a'),
        ),
      ).toBe('INVALID_RESPONSE');

      // scan.ts invalid arguments + meta.ts + fees.ts + address.ts + adapter.ts guards
      const txConfirmed = buildTrc20Transfer({
        owner: OWNER,
        contract: CONTRACT,
        to: payment.stealthAddress,
        amount: 42n,
        feeLimitSun: 1_000_000n,
        refBlock: REF_BLOCK,
        timestampMs: TS,
        memo: payment.memo,
      });
      const confirmedRpc: TronRpc = {
        post: async (path) => {
          await Promise.resolve();
          if (path === '/wallet/getnowblock') return { block_header: { raw_data: { number: 1 } }, blockID: 'aa'.repeat(32) };
          if (path === '/wallet/getblockbylimitnext') {
            return {
              block: [
                {
                  block_header: { raw_data: { number: 2 } },
                  blockID: 'bb'.repeat(32),
                  transactions: [
                    {
                      txID: txConfirmed.txID,
                      raw_data_hex: txConfirmed.rawDataHex,
                      ret: [{ contractRet: 'SUCCESS' }],
                      raw_data: {
                        data: Buffer.from(payment.memo).toString('hex'),
                        contract: [
                          {
                            type: 'TriggerSmartContract',
                            parameter: {
                              value: {
                                owner_address: tronAddressToHex(OWNER),
                                contract_address: tronAddressToHex(CONTRACT),
                                data: `a9059cbb${'0'.repeat(24)}${tronAddressToHex(payment.stealthAddress).slice(2)}${(42n).toString(16).padStart(64, '0')}`,
                              },
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              ],
            };
          }
          if (path === '/wallet/gettransactioninfobyid') {
            return {
              id: txConfirmed.txID,
              result: 'SUCCESS',
              receipt: { result: 'SUCCESS' },
              log: [
                {
                  address: tronAddressToHex(CONTRACT),
                  topics: [
                    'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
                    '0'.repeat(64),
                    `${'0'.repeat(24)}${tronAddressToHex(payment.stealthAddress).slice(2)}`,
                  ],
                  data: (42n).toString(16).padStart(64, '0'),
                },
              ],
            };
          }
          throw new Error(`unexpected ${path}`);
        },
      };
      const liveAc = new AbortController();
      expect(await errCodeAsync(() => scanTron(confirmedRpc, null as unknown as Parameters<typeof scanTron>[1]).next())).toBe(
        'INVALID_INPUT',
      );
      expect(
        await errCodeAsync(() =>
          scanTron(confirmedRpc, {
            fromBlock: -1n,
            viewingSecret: keys.viewingSecret,
            spendingPublicKey: keys.spendingPublicKey,
            signal: liveAc.signal,
          }).next(),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await errCodeAsync(() =>
          scanTron(confirmedRpc, {
            fromBlock: 2n,
            toBlock: -1n,
            viewingSecret: keys.viewingSecret,
            spendingPublicKey: keys.spendingPublicKey,
            signal: liveAc.signal,
          }).next(),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await errCodeAsync(() =>
          scanTron(confirmedRpc, {
            fromBlock: 5n,
            viewingSecret: keys.viewingSecret,
            spendingPublicKey: keys.spendingPublicKey,
            signal: liveAc.signal,
          }).next(),
        ),
      ).toBe('INVALID_INPUT');
      const confirmedHits: { trustedToken: boolean; amount: bigint }[] = [];
      for await (const hit of scanTron(confirmedRpc, {
        fromBlock: 2n,
        toBlock: 2n,
        trustedTokens: [CONTRACT],
        viewingSecret: keys.viewingSecret,
        spendingPublicKey: keys.spendingPublicKey,
        signal: liveAc.signal,
      })) {
        confirmedHits.push(hit);
      }
      expect(confirmedHits).toEqual([expect.objectContaining({ trustedToken: true, amount: 42n })]);

      expect(errCode(() => buildAnnouncementMemo(new Uint8Array(32), 1))).toBe('INVALID_MEMO');
      expect(errCode(() => buildAnnouncementMemo(new Uint8Array(33).fill(2), 256))).toBe('INVALID_MEMO');
      expect(errCode(() => encodeTronMetaAddress(null as unknown as typeof keys))).toBe('INVALID_META_ADDRESS');
      expect(errCode(() => deriveTronStealth(null as unknown as string))).toBe('INVALID_META_ADDRESS');
      expect(
        errCode(() => deriveTronStealthKey({ stealthAddress: payment.stealthAddress, memo: new Uint8Array(2) }, keys)),
      ).toBe('INVALID_MEMO');
      expect(errCode(() => estimateBurn(null as unknown as Parameters<typeof estimateBurn>[0]))).toBe('INVALID_INPUT');
      expect(errCode(() => suggestFeeLimit(null as unknown as Parameters<typeof suggestFeeLimit>[0], 1n))).toBe(
        'INVALID_INPUT',
      );
      expect(errCode(() => tronAddressFromEvm('0x1234'))).toBe('INVALID_ADDRESS');
      expect(errCode(() => tronAddressToHex(123 as unknown as string))).toBe('INVALID_ADDRESS');
      expect(errCode(() => decodeTronAddress(123 as unknown as string))).toBe('INVALID_ADDRESS');

      expect(errCode(() => createTronAdapter(null as unknown as { network: TronNetwork }))).toBe('CHAIN_DISABLED');
      const adp = createTronAdapter({ network: 'nile' });
      expect(errCode(() => adp.buildPaymentRequest(null as unknown as TronInvoice))).toBe('CHAIN_MISMATCH');
      expect(
        errCode(() =>
          adp.buildPaymentRequest({
            chainId: 'tron-mainnet',
            recipient: meta,
            asset: { kind: 'native' },
            amount: 1n,
          }),
        ),
      ).toBe('CHAIN_MISMATCH');
      const adpReq = adp.buildPaymentRequest({
        chainId: 'tron-nile',
        recipient: meta,
        asset: { kind: 'trc20', contract: CONTRACT },
        amount: 5n,
      });
      expect(errCode(() => adpReq.build(null as unknown as Parameters<typeof adpReq.build>[0]))).toBe('INVALID_INPUT');
      expect(() => adp.scan({ fromBlock: -1n }, { viewingSecret: keys.viewingSecret, spendingPublicKey: keys.spendingPublicKey }, liveAc.signal)).toThrow();

      // Additional tx.ts & meta.ts guard branches
      expect(errCode(() => signTronTx(null as unknown as UnsignedTronTx, keys.spendingSecret))).toBe('INVALID_INPUT');
      expect(errCode(() => signTronTx({ ...txNative, txID: '00'.repeat(32) }, keys.spendingSecret))).toBe('INVALID_INPUT');
      expect(errCode(() => signTronTx(txNative, new Uint8Array(31) as unknown as typeof keys.spendingSecret))).toBe(
        'INVALID_INPUT',
      );
      expect(
        errCode(() =>
          buildTrxTransfer({
            owner: OWNER,
            to: TO,
            amountSun: 1n,
            refBlock: REF_BLOCK,
            timestampMs: TS,
            expirationMs: I64_MAX + 1n,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(errCode(() => decodeRawTx(fVarint(11, 1n)))).toBe('INVALID_PROTOBUF');
      const txTrcZero = buildTrc20Transfer({
        owner: OWNER,
        contract: CONTRACT,
        to: TO,
        amount: 1n,
        feeLimitSun: 1_000_000n,
        refBlock: REF_BLOCK,
        timestampMs: TS,
      });
      const zeroTrcRaw = new Uint8Array(txTrcZero.rawData);
      const trcHex = `a9059cbb${'0'.repeat(24)}${tronAddressToHex(TO).slice(2)}${'0'.repeat(63)}1`;
      const trcOff = Buffer.from(zeroTrcRaw).indexOf(Buffer.from(trcHex, 'hex'));
      expect(trcOff).toBeGreaterThan(0);
      zeroTrcRaw[trcOff + 67] = 0;
      expect(errCode(() => decodeRawTx(zeroTrcRaw))).toBe('INVALID_PROTOBUF');
      expect(
        errCode(() =>
          buildTrxTransfer({
            owner: OWNER,
            to: TO,
            amountSun: 0n,
            refBlock: REF_BLOCK,
            timestampMs: TS,
          }),
        ),
      ).toBe('INVALID_AMOUNT');
      expect(
        errCode(() =>
          buildTrxTransfer({
            owner: OWNER,
            to: TO,
            amountSun: 1n,
            refBlock: { number: -1n, blockId: 'aa'.repeat(32) },
            timestampMs: TS,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          buildTrxTransfer({
            owner: OWNER,
            to: TO,
            amountSun: 1n,
            refBlock: { number: 1n, blockId: 'short' },
            timestampMs: TS,
          }),
        ),
      ).toBe('INVALID_INPUT');

      expect(errCode(() => buildAnnouncementMemo(new Uint8Array(33).fill(2), -1))).toBe('INVALID_MEMO');
      const badPrefixMemo = new Uint8Array(38).fill(0x04);
      expect(parseAnnouncementMemo(badPrefixMemo)).toBeUndefined();
      expect(
        errCode(() =>
          deriveTronStealthKey({ stealthAddress: payment.stealthAddress, memo: payment.memo }, null as unknown as typeof keys),
        ),
      ).toBe('INVALID_INPUT');
      expect(() => deriveTronStealthKey({ stealthAddress: OWNER, memo: payment.memo }, keys)).toThrow(TronAdapterError);
      expect(
        errCode(() =>
          deriveTronStealth(`st:eth:0x${Buffer.from(keys.spendingPublicKey).toString('hex')}${Buffer.from(keys.viewingPublicKey).toString('hex')}`),
        ),
      ).toBe('INVALID_META_ADDRESS');

      expect(errCode(() => estimateBandwidthBytes(1.5))).toBe('INVALID_INPUT');
      expect(errCode(() => suggestFeeLimit({ energyFeeSun: 420n, bandwidthFeeSun: 1000n }, -1n))).toBe('INVALID_INPUT');
      expect(
        parseChainParameters({
          chainParameter: [
            { key: 'getEnergyFee', value: 420 },
            { key: 'getTransactionFee', value: 1000 },
          ],
        }),
      ).toEqual({ energyFeeSun: 420n, bandwidthFeeSun: 1000n });

      expect(
        errCode(() =>
          adp.buildPaymentRequest({
            chainId: 'tron-nile',
            recipient: meta,
            asset: { kind: 'trc20', contract: 'not-tron' },
            amount: 5n,
          }),
        ),
      ).toBe('INVALID_ADDRESS');
      expect(
        errCode(() =>
          adp.buildPaymentRequest({
            chainId: 'tron-nile',
            recipient: meta,
            asset: { kind: 'native' },
            amount: 0n,
          }),
        ),
      ).toBe('INVALID_AMOUNT');
      expect(
        errCode(() =>
          adpReq.build({
            payer: OWNER,
            refBlock: REF_BLOCK,
            timestampMs: TS,
            feeLimitSun: 0n,
          }),
        ),
      ).toBe('INVALID_INPUT');

      const unknownContract = Buffer.concat([
        fVarint(1, 99n),
        fBytes(
          2,
          Buffer.concat([
            fBytes(1, new TextEncoder().encode('type.googleapis.com/protocol.OtherContract')),
            fBytes(2, Uint8Array.of(0)),
          ]),
        ),
      ]);
      const unknownTx = Buffer.concat([
        fBytes(1, Uint8Array.of(0, 1)),
        fBytes(4, new Uint8Array(8)),
        fVarint(8, TS + 60_000n),
        fBytes(11, unknownContract),
        fVarint(14, TS),
      ]);
      expect(errCode(() => decodeRawTx(unknownTx))).toBe('INVALID_PROTOBUF');
      const dirtyPadRaw = new Uint8Array(txTrcZero.rawData);
      dirtyPadRaw[trcOff + 4] = 1;
      expect(errCode(() => decodeRawTx(dirtyPadRaw))).toBe('INVALID_PROTOBUF');

      const rpcAdp = createTronAdapter({ network: 'nile', rpc: confirmedRpc, trustedTokens: [CONTRACT] });
      const adpHits: unknown[] = [];
      for await (const item of rpcAdp.scan({ fromBlock: 2n, toBlock: 2n }, keys, liveAc.signal)) {
        adpHits.push(item);
      }
      expect(adpHits).toHaveLength(1);

      expect(
        errCode(() =>
          estimateBurn({
            params: { energyFeeSun: 420n, bandwidthFeeSun: 1000n },
            energy: -1n,
            bandwidthBytes: 1n,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          estimateBurn({
            params: { energyFeeSun: 420n, bandwidthFeeSun: 1000n },
            energy: 1n,
            bandwidthBytes: -1n,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(errCode(() => suggestFeeLimit({ energyFeeSun: 420n, bandwidthFeeSun: 1000n }, 0n))).toBe('INVALID_INPUT');
      expect(errCode(() => buildAnnouncementMemo(new Uint8Array(33).fill(2), 1.5))).toBe('INVALID_MEMO');
      expect(errCode(() => deriveTronStealthKey({ stealthAddress: 'not-tron', memo: payment.memo }, keys))).toBe(
        'INVALID_ADDRESS',
      );
      expect(
        errCode(() =>
          encodeTronMetaAddress({
            spendingPublicKey: keys.spendingPublicKey,
            viewingPublicKey: new Uint8Array(32) as unknown as typeof keys.viewingPublicKey,
          }),
        ),
      ).toBe('INVALID_META_ADDRESS');
      expect(errCode(() => signTronTx({ ...txNative, rawData: 'bad' as unknown as Uint8Array }, keys.spendingSecret))).toBe(
        'INVALID_INPUT',
      );
      expect(errCode(() => encodeSignedTransactionHex(null as unknown as UnsignedTronTx, signedOk))).toBe('INVALID_INPUT');
      expect(
        errCode(() => encodeSignedTransactionHex({ ...txNative, rawData: 'bad' as unknown as Uint8Array }, signedOk)),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          estimateBurn({
            params: { energyFeeSun: 420n, bandwidthFeeSun: 1000n },
            energy: '1' as unknown as bigint,
            bandwidthBytes: 1n,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          adpReq.build({
            payer: OWNER,
            refBlock: REF_BLOCK,
            timestampMs: TS,
            feeLimitSun: 'bad' as unknown as bigint,
          }),
        ),
      ).toBe('INVALID_INPUT');

      // Wrong viewTag maps GhostPayCryptoError('VIEW_TAG_MISMATCH') to TronAdapterError('KEY_MISMATCH')
      const badViewTagMemo = new Uint8Array(payment.memo);
      badViewTagMemo[37] = ((badViewTagMemo[37] as number) + 1) & 0xff;
      expect(
        errCode(() => deriveTronStealthKey({ stealthAddress: payment.stealthAddress, memo: badViewTagMemo }, keys)),
      ).toBe('KEY_MISMATCH');

      // Spoofed Symbol.toStringTag DataView must not pass isUint8Array
      const fakeView = new DataView(new ArrayBuffer(21));
      Object.defineProperty(fakeView, Symbol.toStringTag, { value: 'Uint8Array' });
      expect(errCode(() => encodeTronAddress(fakeView as unknown as Uint8Array))).toBe('INVALID_ADDRESS');
    });

    it('closes cross-realm Uint8Array, Proxy/SharedArrayBuffer/detached buffers, RPC path control chars, and getter TOCTOU vectors', async () => {
      const keys = generateKeySet(seededRng('tron-rev-fixes'));
      const meta = encodeTronMetaAddress(keys);
      const payment = deriveTronStealth(meta, seededRng('tron-rev-pay'));
      const txNative = buildTrxTransfer({
        owner: OWNER,
        to: payment.stealthAddress,
        amountSun: 10n,
        refBlock: REF_BLOCK,
        timestampMs: TS,
        memo: payment.memo,
      });

      // High #1: cross-realm Uint8Array (e.g. jsdom TextEncoder vs Node realm) succeeds in decodeRawTx / memo / address
      const crossRaw = runInNewContext('new Uint8Array(arr)', { arr: txNative.rawData }) as Uint8Array;
      const crossDec = decodeRawTx(crossRaw);
      expect(crossDec.amount).toBe(10n);
      const crossMemo = runInNewContext('new Uint8Array(arr)', { arr: payment.memo }) as Uint8Array;
      expect(parseAnnouncementMemo(crossMemo)?.viewTag).toBe(payment.viewTag);
      const crossEph = runInNewContext('new Uint8Array(arr)', { arr: payment.ephemeralPublicKey }) as Uint8Array;
      expect(buildAnnouncementMemo(crossEph, payment.viewTag)).toEqual(payment.memo);

      // Medium #1: Int8Array/Uint8ClampedArray with spoofed Symbol.toStringTag, Proxy, SharedArrayBuffer, detached ArrayBuffer
      const spoofInt8 = new Int8Array(21);
      spoofInt8[0] = 0x41;
      Object.defineProperty(spoofInt8, Symbol.toStringTag, { value: 'Uint8Array' });
      expect(errCode(() => encodeTronAddress(spoofInt8 as unknown as Uint8Array))).toBe('INVALID_ADDRESS');

      const spoofClamped = new Uint8ClampedArray(38);
      Object.defineProperty(spoofClamped, Symbol.toStringTag, { value: 'Uint8Array' });
      expect(parseAnnouncementMemo(spoofClamped as unknown as Uint8Array)).toBeUndefined();

      let trapHit = false;
      const proxiedBytes = new Proxy(new Uint8Array(21).fill(0x41), {
        get(target, prop, receiver) {
          trapHit = true;
          return Reflect.get(target, prop, receiver) as unknown;
        },
        getOwnPropertyDescriptor(target, prop) {
          trapHit = true;
          return Reflect.getOwnPropertyDescriptor(target, prop);
        },
      });
      expect(errCode(() => encodeTronAddress(proxiedBytes))).toBe('INVALID_ADDRESS');
      expect(trapHit).toBe(false);

      const sabMemo = new Uint8Array(new SharedArrayBuffer(38));
      sabMemo.set(payment.memo);
      expect(parseAnnouncementMemo(sabMemo)).toBeUndefined();
      expect(errCode(() => buildAnnouncementMemo(new Uint8Array(new SharedArrayBuffer(33)).fill(2), 1))).toBe(
        'INVALID_MEMO',
      );
      expect(errCode(() => decodeRawTx(new Uint8Array(new SharedArrayBuffer(txNative.rawData.length))))).toBe(
        'INVALID_PROTOBUF',
      );

      const detachedMemo = new Uint8Array(38);
      detachedMemo.set(payment.memo);
      structuredClone(detachedMemo.buffer, { transfer: [detachedMemo.buffer] });
      expect(parseAnnouncementMemo(detachedMemo)).toBeUndefined();
      expect(errCode(() => decodeRawTx(detachedMemo))).toBe('INVALID_PROTOBUF');

      // Medium #4: WHATWG URL control characters and percent-encoded path traversal
      const safeRpc = createHttpRpc({
        baseUrl: 'https://nile.trongrid.io',
        fetch: async () => {
          await Promise.resolve();
          return new Response('{}', { status: 200 });
        },
      });
      expect(await errCodeAsync(() => safeRpc.post('/wallet/.\n./admin', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => safeRpc.post('/wallet/\r/evil', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => safeRpc.post('/wallet/\t../admin', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => safeRpc.post('/%2e%2e/admin', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => safeRpc.post('/wallet/getnowblock%3fbad=1', {}))).toBe('INVALID_INPUT');
      expect(await errCodeAsync(() => safeRpc.post('/wallet/getnowblock%23frag', {}))).toBe('INVALID_INPUT');

      // Medium #2: Getter TOCTOU and null/non-iterable type-guard checks in tx/fees/adapter/scan
      let refReads = 0;
      const toctouTx = buildTrxTransfer({
        owner: OWNER,
        to: TO,
        amountSun: 5n,
        timestampMs: TS,
        get refBlock() {
          refReads++;
          return refReads === 1 ? REF_BLOCK : (null as unknown as typeof REF_BLOCK);
        },
      });
      expect(refReads).toBe(1);
      expect(toctouTx.rawData.length).toBeGreaterThan(0);

      let feeReads = 0;
      const burnRes = estimateBurn({
        params: {
          get energyFeeSun() {
            feeReads++;
            return feeReads <= 2 ? 420n : -1n;
          },
          bandwidthFeeSun: 1000n,
        },
        energy: 10n,
        bandwidthBytes: 10n,
      });
      expect(burnRes.energySun).toBe(4200n);
      expect(feeReads).toBe(1);

      let sugReads = 0;
      const limit = suggestFeeLimit(
        {
          get energyFeeSun() {
            sugReads++;
            return sugReads <= 2 ? 420n : -1n;
          },
          bandwidthFeeSun: 1000n,
        },
        10n,
      );
      expect(limit).toBe(5040n);
      expect(sugReads).toBe(1);

      let netReads = 0;
      const getterAdp = createTronAdapter({
        get network(): TronNetwork {
          netReads++;
          return netReads === 1 ? 'nile' : ('bogus' as TronNetwork);
        },
        trustedTokens: [CONTRACT],
      });
      expect(getterAdp.chainId).toBe('tron-nile');
      expect(netReads).toBe(1);
      expect(
        errCode(() =>
          createTronAdapter({
            network: 'nile',
            trustedTokens: 123 as unknown as readonly string[],
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          getterAdp.buildPaymentRequest(
            {
              chainId: 'tron-nile',
              recipient: meta,
              asset: { kind: 'native' },
              amount: 5n,
            },
            null as unknown as Record<string, never>,
          ),
        ),
      ).toBe('INVALID_INPUT');

      const dummyRpc: TronRpc = {
        post: async () => {
          await Promise.resolve();
          return { block_header: { raw_data: { number: 1 } }, blockID: '00'.repeat(32) };
        },
      };
      const liveAdp = createTronAdapter({ network: 'nile', rpc: dummyRpc });
      const liveAc = new AbortController();
      expect(
        errCode(() =>
          liveAdp.scan(
            null as unknown as Parameters<typeof liveAdp.scan>[0],
            { viewingSecret: keys.viewingSecret, spendingPublicKey: keys.spendingPublicKey },
            liveAc.signal,
          ),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          liveAdp.scan(
            { fromBlock: 0n },
            null as unknown as { viewingSecret: typeof keys.viewingSecret; spendingPublicKey: typeof keys.spendingPublicKey },
            liveAc.signal,
          ),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          liveAdp.scan(
            { fromBlock: 0n },
            { viewingSecret: keys.viewingSecret, spendingPublicKey: keys.spendingPublicKey },
            null as unknown as AbortSignal,
          ),
        ),
      ).toBe('INVALID_INPUT');

      let trustedReads = 0;
      const scanBlockRpc: TronRpc = {
        post: async (path) => {
          await Promise.resolve();
          if (path === '/wallet/getnowblock') return { block_header: { raw_data: { number: 1 } }, blockID: '00'.repeat(32) };
          if (path === '/wallet/getblockbylimitnext') {
            return { block: [{ block_header: { raw_data: { number: 1 } }, blockID: '00'.repeat(32), transactions: [] }] };
          }
          throw new Error(`unexpected ${path}`);
        },
      };
      const scanOut: unknown[] = [];
      const scanOpts = {
        fromBlock: 1n,
        toBlock: 1n,
        get trustedTokens() {
          trustedReads++;
          return trustedReads === 1 ? [CONTRACT] : undefined;
        },
        viewingSecret: keys.viewingSecret,
        spendingPublicKey: keys.spendingPublicKey,
        signal: liveAc.signal,
      } as unknown as Parameters<typeof scanTron>[1];
      for await (const item of scanTron(scanBlockRpc, scanOpts)) {
        scanOut.push(item);
      }
      expect(scanOut).toEqual([]);
      expect(trustedReads).toBe(1);

      expect(
        errCode(() =>
          buildTrxTransfer({
            owner: OWNER,
            to: TO,
            amountSun: 5n,
            timestampMs: TS,
            refBlock: null as unknown as typeof REF_BLOCK,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          estimateBurn({
            params: null as unknown as { energyFeeSun: bigint; bandwidthFeeSun: bigint },
            energy: 1n,
            bandwidthBytes: 1n,
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        errCode(() =>
          createTronAdapter({
            network: 'nile',
            trustedTokens: [123 as unknown as string],
          }),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await errCodeAsync(() =>
          scanTron(null as unknown as TronRpc, {
            fromBlock: 1n,
            viewingSecret: keys.viewingSecret,
            spendingPublicKey: keys.spendingPublicKey,
            signal: liveAc.signal,
          }).next(),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await errCodeAsync(() =>
          scanTron(scanBlockRpc, {
            fromBlock: 1n,
            viewingSecret: keys.viewingSecret,
            spendingPublicKey: keys.spendingPublicKey,
            signal: null as unknown as AbortSignal,
          }).next(),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await errCodeAsync(() =>
          scanTron(scanBlockRpc, {
            fromBlock: 1n,
            trustedTokens: 123 as unknown as readonly string[],
            viewingSecret: keys.viewingSecret,
            spendingPublicKey: keys.spendingPublicKey,
            signal: liveAc.signal,
          }).next(),
        ),
      ).toBe('INVALID_INPUT');
      expect(
        await errCodeAsync(() =>
          scanTron(scanBlockRpc, {
            fromBlock: 1n,
            trustedTokens: [123 as unknown as string],
            viewingSecret: keys.viewingSecret,
            spendingPublicKey: keys.spendingPublicKey,
            signal: liveAc.signal,
          }).next(),
        ),
      ).toBe('INVALID_INPUT');
    });
  });

  describe('seeded deterministic fuzz: protobuf frames, I64 bounds, and signer safety', () => {
    it('1,000 deterministic seeded trials throw only TronAdapterError on hostile inputs', () => {
      const rng = seededRng('tron-hardening-fuzz-20261221');
      const keys = generateKeySet(seededRng('tron-fuzz-keys'));

      for (let i = 0; i < 1000; i++) {
        const b = new Uint8Array(48);
        rng.getRandomValues(b);
        const mode = (b[0] as number) % 3;
        if (mode === 0) {
          const len = ((b[1] as number) % 44) + 1;
          const frame = b.subarray(2, 2 + len);
          try {
            const dec = decodeRawTx(frame);
            expect(dec.amount > 0n).toBe(true);
            expect(dec.timestampMs > 0n && dec.timestampMs <= I64_MAX).toBe(true);
            expect(dec.expirationMs > dec.timestampMs && dec.expirationMs <= I64_MAX).toBe(true);
          } catch (e) {
            expect(e).toBeInstanceOf(TronAdapterError);
          }
        } else if (mode === 1) {
          const amt = I64_MAX + 1n + BigInt(b[1] as number);
          expect(
            errCode(() =>
              buildTrxTransfer({
                owner: OWNER,
                to: TO,
                amountSun: amt,
                refBlock: REF_BLOCK,
                timestampMs: TS,
              }),
            ),
          ).toBe('INVALID_AMOUNT');
        } else {
          expect(
            errCode(() =>
              signTronTx(
                { rawData: b.subarray(1, 20), rawDataHex: '', txID: '00'.repeat(32) },
                keys.spendingSecret,
              ),
            ),
          ).toBe('INVALID_INPUT');
        }
      }
    });
  });
});
