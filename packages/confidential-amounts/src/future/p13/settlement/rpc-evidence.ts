/** Dormant CT-1 evidence reader. The only I/O capability is a caller-supplied, approved HTTP transport. */
import { decodeFunctionData, hexToBytes, numberToHex, type Hex } from 'viem';
import { getHttpRpcClient } from 'viem/utils';
import { ROUTER_ABI } from '../../../abi.js';
import { BACKEND_CHAINS } from '../../../manifest.js';
import { digestOf } from '../asset.js';
import { check, fail, P13Error } from '../errors.js';
import type { SecretAmount } from '../secret.js';
import { dataArray, intIn } from '../strict.js';
import { verifyPayerEvidence, verifySellerEvidence } from './evidence.js';
import {
  LIMITS,
  type AuthorizedAmounts,
  type DecryptionEvidence,
  type PayerSettlementStatementV1,
  type ReceiptView,
  type SellerExpectationV1,
  type SettlementPinsV1,
  type SettlementVerdict,
  type TxView,
} from './model.js';
import { ownRecord } from './own-record.js';
import { decodeSettlementPins, settlementPinsDigest } from './pins.js';
import { isLiveSecret, isSecretInstance } from './secret-read.js';
import { decodePayerStatement, decodeSellerExpectation, verifyCommitments } from './statement.js';

const BAD = 'P13_RECORD_INVALID';
const RESPONSE_LIMIT = 2 * 1024 * 1024;
const OPERATION_LIMIT = 32 * 1024 * 1024;
const DEADLINE_MS = 30_000;
const NO_MATCH = 'inconsistent settlement RPC evidence';
const WORD = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;

interface ReadScope {
  readonly endpoint: string;
  readonly chainId: number;
  readonly transactionHash: string;
  readonly minConfirmations: number;
}

/** Display locally before authorizing. The digest covers these fields, including the exact provider and transaction. */
export function settlementReadDisclosure(scope: ReadScope) {
  const { endpoint, chainId, transactionHash, minConfirmations } = scope;
  check(BACKEND_CHAINS['ct1-zama'].includes(chainId), 'P13_NETWORK_REFUSED', 'unsupported settlement chain');
  intIn(minConfirmations, 1, LIMITS.minConfirmationsMax, BAD);
  check(
    typeof endpoint === 'string' && endpoint.length <= 2048,
    'P13_NETWORK_REFUSED',
    'invalid RPC destination',
  );
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return fail('P13_NETWORK_REFUSED', 'invalid RPC destination');
  }
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  check(
    (url.protocol === 'https:' || (loopback && url.protocol === 'http:')) &&
      (chainId !== 31337 || loopback) &&
      !url.username &&
      !url.password &&
      !url.href.includes('?') &&
      !url.href.includes('#'),
    'P13_NETWORK_REFUSED',
    'unsupported RPC destination',
  );
  return Object.freeze({
    schema: 'ghostpay.p13.settlement-read/v1',
    endpoint: url.href,
    chainId,
    transactionHash: word(transactionHash),
    minConfirmations,
    purpose:
      'Read one confidential settlement. The RPC provider sees the transaction hash, block heights, request timing and network address. It can associate this lookup with the payment and retain it.',
  });
}

export interface SettlementReadOptions {
  readonly endpoint: string;
  readonly pins: SettlementPinsV1;
  readonly transactionHash: string;
  readonly minConfirmations: number;
  /** digestOf(settlementReadDisclosure(...)) after the caller obtained approval. */
  readonly approvedDigest: string;
  /** Caller aborts on cancellation, vault lock, session replacement or withdrawal of approval. */
  readonly signal: AbortSignal;
  /** Mandatory single-destination transport. Must respect redirect, credential and abort settings. */
  readonly fetchFn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

export type SettlementReadSubject = (
  | {
      readonly view: 'payer';
      readonly statement: PayerSettlementStatementV1;
      readonly amounts: AuthorizedAmounts;
      readonly minPinBlock?: number;
    }
  | { readonly view: 'seller'; readonly expectation: SellerExpectationV1; readonly expectedNet: SecretAmount }
) & { readonly decryptions: readonly DecryptionEvidence[] };

type Read = (
  method:
    | 'eth_chainId'
    | 'eth_blockNumber'
    | 'eth_getTransactionByHash'
    | 'eth_getTransactionReceipt'
    | 'eth_getBlockByNumber',
  params: readonly (string | false)[],
) => Promise<unknown>;

// Only fields used by verification are copied. JSON-RPC objects also contain unrelated client- and fork-specific fields.
function field(object: unknown, key: string): unknown {
  check(
    typeof object === 'object' && object !== null && !Array.isArray(object) && Object.hasOwn(object, key),
    BAD,
    'missing RPC field',
  );
  return (object as Record<string, unknown>)[key];
}
function word(value: unknown): Hex {
  check(typeof value === 'string' && value.length === 66 && WORD.test(value), BAD, 'invalid RPC word');
  return value.toLowerCase() as Hex;
}
function address(value: unknown): string {
  check(typeof value === 'string' && value.length === 42 && ADDRESS.test(value), BAD, 'invalid RPC address');
  return value.toLowerCase();
}
function bytes(value: unknown, max: number): Hex {
  check(
    typeof value === 'string' && value.length <= 2 + 2 * max && /^0x(?:[0-9a-fA-F]{2})*$/.test(value),
    BAD,
    'invalid RPC bytes',
  );
  return value.toLowerCase() as Hex;
}
function quantity(value: unknown): bigint {
  check(typeof value === 'string' && value.length <= 66 && QUANTITY.test(value), BAD, 'invalid RPC quantity');
  return BigInt(value);
}
function natural(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  return intIn(Number(quantity(value)), 0, max, BAD);
}
function list(value: unknown, max: number): unknown[] {
  check(Array.isArray(value) && value.length <= max, BAD, 'invalid RPC array');
  return value as unknown[];
}

function receiptView(raw: unknown, requested: Hex) {
  const transactionHash = word(field(raw, 'transactionHash'));
  check(transactionHash === requested, BAD, NO_MATCH);
  const blockNumber = natural(field(raw, 'blockNumber'));
  const blockHash = word(field(raw, 'blockHash'));
  const index = natural(field(raw, 'transactionIndex'));
  const seen = new Set<number>();
  const logs = list(field(raw, 'logs'), LIMITS.receiptLogs).map((log) => {
    const logIndex = natural(field(log, 'logIndex'));
    check(
      word(field(log, 'transactionHash')) === transactionHash &&
        word(field(log, 'blockHash')) === blockHash &&
        natural(field(log, 'blockNumber')) === blockNumber &&
        natural(field(log, 'transactionIndex')) === index &&
        (!Object.hasOwn(log as object, 'removed') || field(log, 'removed') === false) &&
        !seen.has(logIndex),
      BAD,
      NO_MATCH,
    );
    seen.add(logIndex);
    return {
      transactionHash,
      blockNumber,
      blockHash,
      logIndex,
      address: address(field(log, 'address')),
      topics: list(field(log, 'topics'), LIMITS.logTopics).map(word),
      data: bytes(field(log, 'data'), LIMITS.logDataBytes),
    };
  });
  const receipt: ReceiptView = {
    transactionHash,
    blockNumber,
    blockHash,
    logs,
    status: natural(field(raw, 'status'), 1) as 0 | 1,
    from: address(field(raw, 'from')),
    to: address(field(raw, 'to')),
  };
  check(receipt.status === 1 || logs.length === 0, BAD, NO_MATCH);
  return { receipt, index };
}

function transaction(raw: unknown, receipt: ReceiptView, index: number, chainId: number): TxView {
  check(
    word(field(raw, 'hash')) === receipt.transactionHash &&
      word(field(raw, 'blockHash')) === receipt.blockHash &&
      natural(field(raw, 'blockNumber')) === receipt.blockNumber &&
      natural(field(raw, 'transactionIndex')) === index &&
      natural(field(raw, 'chainId')) === chainId &&
      address(field(raw, 'from')) === receipt.from &&
      address(field(raw, 'to')) === receipt.to,
    BAD,
    NO_MATCH,
  );
  return {
    hash: receipt.transactionHash,
    from: receipt.from,
    to: receipt.to,
    input: bytes(field(raw, 'input'), LIMITS.calldataBytes),
    value: quantity(field(raw, 'value')).toString(),
    chainId,
    type: natural(field(raw, 'type'), 2),
  };
}

async function chainEvidence(read: Read, scope: ReturnType<typeof settlementReadDisclosure>) {
  const { transactionHash, chainId, minConfirmations } = scope;
  const checkChain = async () =>
    check(
      natural(await read('eth_chainId', [])) === chainId,
      'P13_NETWORK_REFUSED',
      'RPC chain differs from approval',
    );
  await checkChain(); // Do not disclose the hash until the provider identifies the approved chain.
  const raw = await read('eth_getTransactionReceipt', [transactionHash]);
  if (raw === null) {
    await checkChain();
    return {
      receipt: null,
      tx: null,
      chain: { headNumber: 0, canonicalHashAtReceiptHeight: null, minConfirmations },
    };
  }
  const { receipt, index } = receiptView(raw, transactionHash);
  const tx = transaction(await read('eth_getTransactionByHash', [transactionHash]), receipt, index, chainId);
  const headNumber = natural(await read('eth_blockNumber', []));
  const anchorHeight = receipt.blockNumber + (minConfirmations - 1);
  if (!Number.isSafeInteger(anchorHeight) || headNumber < anchorHeight)
    fail('P13_STALE', 'waiting for confirmations', true);

  const blockAt = async (height: number) => {
    const block = await read('eth_getBlockByNumber', [numberToHex(height), false]);
    if (block === null) fail('P13_STALE', 'canonical block unavailable', true);
    check(natural(field(block, 'number')) === height, BAD, NO_MATCH);
    const hash = word(field(block, 'hash'));
    const parent = word(field(block, 'parentHash'));
    check(hash !== parent, BAD, NO_MATCH);
    return { raw: block, hash, parent };
  };
  // Check a continuous canonical suffix of the exact requested depth, then re-read its tip. A head counter alone
  // cannot establish that the receipt is on the branch on which these confirmations accrued.
  const anchor = await blockAt(anchorHeight);
  const seen = new Set([anchor.hash]);
  let block = anchor;
  for (let height = anchorHeight - 1; height >= receipt.blockNumber; height--) {
    const parent = await blockAt(height);
    check(!seen.has(parent.hash), BAD, NO_MATCH);
    seen.add(parent.hash);
    if (parent.hash !== block.parent) fail('P13_STALE', 'canonical branch changed', true);
    block = parent;
  }
  if (block.hash !== receipt.blockHash) fail('P13_STALE', 'receipt left the canonical branch', true);
  const checkMembership = (receiptBlock: unknown) => {
    const hashes = field(receiptBlock, 'transactions');
    check(
      Array.isArray(hashes) && index < hashes.length && word(hashes[index]) === transactionHash,
      BAD,
      NO_MATCH,
    );
    const members = new Set<Hex>();
    for (const value of hashes as unknown[]) {
      const hash = word(value);
      check(!members.has(hash), BAD, NO_MATCH);
      members.add(hash);
    }
  };
  checkMembership(block.raw);
  const currentAnchor = await blockAt(anchorHeight);
  if (currentAnchor.hash !== anchor.hash || currentAnchor.parent !== anchor.parent)
    fail('P13_STALE', 'canonical branch changed', true);
  if (minConfirmations === 1) checkMembership(currentAnchor.raw);
  await checkChain();
  return { receipt, tx, chain: { headNumber, canonicalHashAtReceiptHeight: block.hash, minConfirmations } };
}

function proofFrom(tx: TxView | null): Uint8Array | undefined {
  if (!tx) return undefined;
  try {
    const call = decodeFunctionData({ abi: ROUTER_ABI, data: tx.input as Hex });
    if (call.functionName === 'payConfidential')
      return hexToBytes(bytes(call.args[3], LIMITS.inputProofBytes));
  } catch {
    /* The payer verifier reports a calldata mismatch for an absent or malformed proof. */
  }
  return undefined;
}

function captureSubject(subject: SettlementReadSubject) {
  const data = ownRecord(
    subject,
    ['view', 'decryptions'],
    ['statement', 'amounts', 'minPinBlock', 'expectation', 'expectedNet'],
    BAD,
  );
  const view = data['view'];
  const decryptions = dataArray(data['decryptions'], LIMITS.decryptions, BAD).map((entry) =>
    ownRecord(entry, ['handle', 'contractAddress', 'value', 'source'], [], BAD),
  );
  if (view === 'payer') {
    check(
      !Object.hasOwn(data, 'expectation') && !Object.hasOwn(data, 'expectedNet'),
      BAD,
      'invalid payer subject',
    );
    const statement = decodePayerStatement(data['statement']);
    // verifyCommitments validates the amount record, freezes a copy and binds all three openings.
    const amounts = verifyCommitments(statement, data['amounts'] as AuthorizedAmounts);
    const minPinBlock =
      data['minPinBlock'] === undefined
        ? undefined
        : intIn(data['minPinBlock'], 0, Number.MAX_SAFE_INTEGER, BAD);
    return { view, statement, amounts, minPinBlock, decryptions } as const;
  }
  check(
    view === 'seller' &&
      !Object.hasOwn(data, 'statement') &&
      !Object.hasOwn(data, 'amounts') &&
      !Object.hasOwn(data, 'minPinBlock'),
    BAD,
    'invalid seller subject',
  );
  const expectation = decodeSellerExpectation(data['expectation']);
  const expectedNet = data['expectedNet'];
  check(isSecretInstance(expectedNet), BAD, 'expected net must be a SecretAmount');
  check(isLiveSecret(expectedNet), 'P13_SECRET_DISPOSED', 'secret amount was disposed');
  return { view, expectation, expectedNet, decryptions } as const;
}

/**
 * Returns the existing payer/seller verdict for a depth-confirmed snapshot or a missing receipt. Throws a retryable P13_STALE
 * for insufficient depth or an observed reorg. RPC errors never include provider text. Caller-supplied user-decrypt
 * evidence stays local; an empty list allows a read without decryption. This function does not update the registry.
 */
export async function verifySettlementFromRpc(
  options: SettlementReadOptions,
  subject: SettlementReadSubject,
): Promise<SettlementVerdict> {
  const config = ownRecord(
    options,
    ['endpoint', 'transactionHash', 'minConfirmations', 'approvedDigest', 'fetchFn', 'signal', 'pins'],
    [],
    BAD,
  );
  const { endpoint, transactionHash, minConfirmations, approvedDigest, fetchFn, signal } =
    config as unknown as SettlementReadOptions;
  const pins = decodeSettlementPins(config['pins']);
  const scope = settlementReadDisclosure({
    endpoint,
    chainId: pins.chainId,
    transactionHash,
    minConfirmations,
  });
  check(
    approvedDigest === digestOf(scope),
    'P13_CONSENT_REQUIRED',
    'approval for this settlement read is required',
  );
  check(typeof fetchFn === 'function', 'P13_NETWORK_REFUSED', 'explicit RPC transport required');
  const local = captureSubject(subject);
  const target = local.view === 'payer' ? local.statement : local.expectation;
  check(
    target.pinsDigest === settlementPinsDigest(pins) &&
      target.chainId === pins.chainId &&
      target.router === pins.router &&
      target.token === pins.token &&
      target.announcer === pins.announcer &&
      (local.view === 'seller' || local.statement.feeRecipient === pins.feeRecipient),
    'P13_MANIFEST_MISMATCH',
    'settlement subject differs from pins',
  );
  let operation: AbortSignal;
  try {
    operation = AbortSignal.any([signal, AbortSignal.timeout(DEADLINE_MS)]);
  } catch {
    return fail(BAD, 'valid cancellation signal required');
  }
  const expired = () =>
    new P13Error(signal.aborted ? 'P13_CANCELLED' : 'P13_STALE', 'settlement read ended', true);
  const checkActive = () => {
    if (operation.aborted) throw expired();
  };
  checkActive();
  let remainingBytes = OPERATION_LIMIT;
  const rpc = getHttpRpcClient(scope.endpoint, {
    fetchFn: async (input, init) => {
      checkActive();
      const response = await fetchFn(input, init);
      const wrongDestination = response.redirected || (response.url && response.url !== scope.endpoint);
      const oversized =
        Number(response.headers.get('Content-Length')) > Math.min(remainingBytes, RESPONSE_LIMIT);
      if (operation.aborted || wrongDestination || oversized) {
        await response.body?.cancel();
        checkActive();
        fail('P13_NETWORK_REFUSED', 'RPC response refused');
      }
      if (!response.body) return response;
      // viem bounds each response while parsing it. Count the bytes across the complete confirmation walk too.
      const body = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            checkActive();
            remainingBytes -= chunk.byteLength;
            check(remainingBytes >= 0, 'P13_RECORD_LIMIT', 'settlement read byte limit exceeded');
            controller.enqueue(chunk);
          },
        }),
        { signal: operation },
      );
      return new Response(body, { status: response.status, headers: response.headers });
    },
    fetchOptions: {
      credentials: 'omit',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
    },
    timeout: 0,
    maxResponseBodySize: RESPONSE_LIMIT,
  });
  let id = 0;
  const read: Read = async (method, params) => {
    checkActive();
    const requestId = ++id;
    let result: unknown;
    try {
      result = await rpc.request({
        body: { id: requestId, method, params },
        fetchOptions: { signal: operation },
      });
    } catch {
      checkActive();
      return fail('P13_NETWORK_REFUSED', 'settlement RPC read failed', true);
    }
    checkActive();
    check(field(result, 'jsonrpc') === '2.0' && field(result, 'id') === requestId, BAD, 'invalid RPC reply');
    if (Object.hasOwn(result as object, 'error'))
      fail('P13_NETWORK_REFUSED', 'settlement RPC read failed', true);
    return field(result, 'result');
  };

  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(expired());
  });
  operation.addEventListener('abort', onAbort, { once: true });
  const verify = async () => {
    const snapshot = await chainEvidence(read, scope);
    checkActive();
    const evidence = { ...snapshot, decryptions: local.decryptions };
    const verdict =
      local.view === 'payer'
        ? await verifyPayerEvidence(
            local.statement,
            local.amounts,
            { ...evidence, proofBytes: proofFrom(snapshot.tx) },
            pins,
            local.minPinBlock === undefined ? undefined : { minPinBlock: local.minPinBlock },
          )
        : await verifySellerEvidence(local.expectation, local.expectedNet, evidence, pins);
    checkActive();
    return verdict;
  };
  try {
    return await Promise.race([verify(), cancelled]);
  } finally {
    operation.removeEventListener('abort', onAbort);
  }
}
