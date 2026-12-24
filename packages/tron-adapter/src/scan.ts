import { keccak_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import type { CompressedPoint, SecretScalar } from '@ghostpay/core-crypto';
import { tronAddressFromHex, tronAddressToHex } from './address.js';
import { fail } from './errors.js';
import { checkTronAnnouncement } from './meta.js';
import { getBlockRange, getNowBlock, getTransactionInfo, type TronRpc } from './rpc.js';
import { decodeRawTx, TRC20_TRANSFER_SELECTOR } from './tx.js';

/** keccak256("Transfer(address,address,uint256)") as hex, the ERC-20/TRC-20 event topic. */
export const TRANSFER_TOPIC = bytesToHex(keccak_256(new TextEncoder().encode('Transfer(address,address,uint256)')));

/** A payment that matches the viewing key. */
export interface DetectedTronPayment {
  readonly stealthAddress: string;
  readonly txID: string;
  readonly blockNumber: bigint;
  /** `'native'` (TRX, amount in sun) or TRC-20 contract (base58). */
  readonly asset: string;
  readonly amount: bigint;
  readonly payer: string;
  /** False unless native or the contract is in `trustedTokens` (fail closed when unset). Never credit untrusted tokens as value. */
  readonly trustedToken: boolean;
}

/** Scan options. */
export interface TronScanOptions {
  readonly fromBlock: bigint;
  /** Inclusive; defaults to the node head. */
  readonly toBlock?: bigint;
  readonly viewingSecret: SecretScalar;
  readonly spendingPublicKey: CompressedPoint;
  /** Base58 TRC-20 contracts considered real value (fake-token spoofing defence). Unset: no token is trusted. */
  readonly trustedTokens?: readonly string[];
  readonly pageSize?: number;
  readonly signal: AbortSignal;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const HEX = /^[0-9a-f]*$/i;

interface Candidate {
  readonly to: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly payer: string;
  readonly memo: Uint8Array;
  readonly contractHex?: string;
}

/** @internal Extracts a GhostPay-shaped candidate from a block transaction; undefined if not one. */
export function parseCandidate(tx: unknown): (Candidate & { txID: string }) | undefined {
  if (!isRec(tx)) return undefined;
  const rawTxId = tx['txID'];
  if (typeof rawTxId !== 'string') return undefined;
  const raw = tx['raw_data'];
  const rawHex = tx['raw_data_hex'];
  if (!isRec(raw) || typeof rawHex !== 'string' || !HEX.test(rawHex) || rawHex.length % 2 !== 0) return undefined;
  const txID = rawTxId.toLowerCase();
  // Never trust a node-supplied id: recompute it from the bytes the node claims it signed.
  if (bytesToHex(sha256(hexToBytes(rawHex))) !== txID) return undefined;
  const ret = tx['ret'];
  if (!Array.isArray(ret) || ret.length !== 1 || !isRec(ret[0]) || ret[0]['contractRet'] !== 'SUCCESS') return undefined;
  const memoHex = raw['data'];
  if (typeof memoHex !== 'string' || !HEX.test(memoHex) || memoHex.length !== 76) return undefined;
  const contracts = raw['contract'];
  if (!Array.isArray(contracts) || contracts.length !== 1 || !isRec(contracts[0])) return undefined;
  const c = contracts[0];
  const param = c['parameter'];
  const value = isRec(param) && isRec(param['value']) ? param['value'] : undefined;
  if (value === undefined) return undefined;
  const ownerAddrHex = value['owner_address'];
  if (typeof ownerAddrHex !== 'string') return undefined;
  const memo = hexToBytes(memoHex);
  try {
    const payer = tronAddressFromHex(ownerAddrHex);
    const cand = jsonCandidate(c, value, payer, txID, memo);
    if (cand === undefined) return undefined;
    // The node-supplied JSON `raw_data` is NOT covered by the txID hash; only `raw_data_hex` is.
    // Decode the hashed bytes strictly and require them to say exactly what the JSON says.
    const d = decodeRawTx(hexToBytes(rawHex));
    const sameMemo = d.memo.length === memo.length && d.memo.every((b, i) => b === memo[i]);
    const kindOk = cand.asset === 'native' ? d.kind === 'trx' : d.kind === 'trc20' && d.contract === cand.asset;
    if (!kindOk || !sameMemo || d.owner !== cand.payer || d.to !== cand.to || d.amount !== cand.amount) return undefined;
    return cand;
  } catch {
    return undefined;
  }
}

function jsonCandidate(
  c: Rec,
  value: Rec,
  payer: string,
  txID: string,
  memo: Uint8Array,
): (Candidate & { txID: string }) | undefined {
  try {
    const cType = c['type'];
    if (cType === 'TransferContract') {
      const amt = value['amount'];
      const toAddrHex = value['to_address'];
      if (typeof toAddrHex !== 'string' || typeof amt !== 'number' || !Number.isSafeInteger(amt) || amt <= 0) return undefined;
      return { txID, to: tronAddressFromHex(toAddrHex), asset: 'native', amount: BigInt(amt), payer, memo };
    }
    if (cType === 'TriggerSmartContract') {
      const data = value['data'];
      const ch = value['contract_address'];
      const callVal = value['call_value'];
      if (typeof data !== 'string' || typeof ch !== 'string' || data.length !== 136 || !HEX.test(data)) return undefined;
      if (data.slice(0, 8).toLowerCase() !== TRC20_TRANSFER_SELECTOR || !/^0{24}$/.test(data.slice(8, 32))) return undefined;
      if (callVal !== undefined && callVal !== 0) return undefined;
      const amount = BigInt(`0x${data.slice(72, 136)}`);
      if (amount <= 0n) return undefined;
      return {
        txID,
        to: tronAddressFromHex(`41${data.slice(32, 72)}`),
        asset: tronAddressFromHex(ch),
        amount,
        payer,
        memo,
        contractHex: ch.toLowerCase(),
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Confirms a TRC-20 `Transfer(from, to, amount)` event really happened in the receipt. */
async function confirmTrc20(rpc: TronRpc, c: Candidate & { txID: string }, signal: AbortSignal): Promise<boolean> {
  const info = await getTransactionInfo(rpc, c.txID, signal);
  if (!info.resultOk) return false;
  const contract20 = (c.contractHex ?? '').slice(2);
  const toTopic = `${'0'.repeat(24)}${tronAddressToHex(c.to).slice(2)}`;
  const amountData = c.amount.toString(16).padStart(64, '0');
  return info.logs.some(
    (l) =>
      contract20.length === 40 &&
      (l.address === contract20 || l.address === `41${contract20}`) &&
      l.topics.length === 3 &&
      l.topics[0] === TRANSFER_TOPIC &&
      l.topics[2] === toTopic &&
      l.data === amountData,
  );
}

/**
 * Scans blocks for GhostPay memos that pay the viewing key. No announcer contract is used
 * (ADR-0019): the announcement lives in `raw_data.data` of the payment transaction itself.
 * TRC-20 credits are confirmed against the receipt's `Transfer` log. Malformed or hostile
 * transactions are skipped, never thrown on.
 */
export async function* scanTron(rpc: TronRpc, o: TronScanOptions): AsyncGenerator<DetectedTronPayment> {
  if (typeof rpc !== 'object' || rpc === null || typeof rpc.post !== 'function') fail('INVALID_INPUT');
  if (typeof o !== 'object' || o === null) fail('INVALID_INPUT');
  const signal = o.signal;
  if (typeof signal !== 'object' || signal === null || typeof signal.aborted !== 'boolean') fail('INVALID_INPUT');
  const assertActive = (): void => {
    if (signal.aborted) fail('ABORTED');
  };
  assertActive();
  const rawPage = o.pageSize ?? 50;
  if (!Number.isSafeInteger(rawPage)) fail('INVALID_INPUT');
  const page = BigInt(Math.min(Math.max(rawPage, 1), 100));
  const fromBlock = o.fromBlock;
  const rawToBlock = o.toBlock;
  if (typeof fromBlock !== 'bigint' || fromBlock < 0n) fail('INVALID_INPUT');
  if (rawToBlock !== undefined && (typeof rawToBlock !== 'bigint' || rawToBlock < 0n)) fail('INVALID_INPUT');
  const rawTrusted = o.trustedTokens;
  let trusted: Set<string> | undefined;
  if (rawTrusted !== undefined) {
    if (typeof rawTrusted !== 'object' || rawTrusted === null || !(Symbol.iterator in rawTrusted)) fail('INVALID_INPUT');
    trusted = new Set<string>();
    for (const t of rawTrusted) {
      if (typeof t !== 'string') fail('INVALID_INPUT');
      trusted.add(t);
    }
  }
  const viewingSecret = o.viewingSecret;
  const spendingPublicKey = o.spendingPublicKey;
  // AUD-P1-05: validate viewingSecret & spendingPublicKey before any RPC query.
  checkTronAnnouncement({ stealthAddress: '', memo: new Uint8Array(0) }, viewingSecret, spendingPublicKey);
  const head = rawToBlock ?? (await getNowBlock(rpc, signal)).number;
  if (head < fromBlock) fail('INVALID_INPUT');
  assertActive();
  for (let start = fromBlock; start <= head; start += page) {
    assertActive();
    const end = start + page - 1n > head ? head : start + page - 1n;
    const blocks = await getBlockRange(rpc, start, end, signal);
    assertActive();
    for (const block of blocks) {
      assertActive();
      for (const tx of block.transactions) {
        // The generator can be suspended at yield while a complete page stays in memory.
        // A fresh next() after cancellation must never release another buffered payment.
        assertActive();
        const c = parseCandidate(tx);
        if (c === undefined) continue;
        if (!checkTronAnnouncement({ stealthAddress: c.to, memo: c.memo }, viewingSecret, spendingPublicKey)) continue;
        if (c.asset !== 'native') {
          const confirmed = await confirmTrc20(rpc, c, signal);
          assertActive();
          if (!confirmed) continue;
        }
        assertActive();
        yield {
          stealthAddress: c.to,
          txID: c.txID,
          blockNumber: block.number,
          asset: c.asset,
          amount: c.amount,
          payer: c.payer,
          trustedToken: c.asset === 'native' || (trusted?.has(c.asset) ?? false),
        };
      }
    }
  }
  assertActive();
}
