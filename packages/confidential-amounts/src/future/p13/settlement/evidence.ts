/**
 * GP-P13-CV evidence composition (spec SETTLEMENT-VERIFICATION.md section 5): receipt identity and log extraction
 * (V-RCPT), the executor op graph (V-SYM), input proof (V-IP, payer only), finality and decryption binding (V-DEC).
 * Pure and dormant: nothing here reads a chain, signs, decrypts or stores anything. Local inputs (statement, amounts,
 * expectation, pins) are trusted but checked and throw on a mismatch; evidence is hostile and only ever yields a verdict.
 * Plaintext amounts exist only inside `SecretAmount.reveal` callbacks; verdicts hold no amount, handle or address.
 * Messages are fixed strings. The best state is `verified` with `trust: 'trust-based'`; this module never says `proven`.
 */
import {
  decodeEventLog,
  encodeAbiParameters,
  parseAbi,
  sha256,
  toEventSelector,
  type AbiEvent,
  type AbiParameter,
  type Hex,
} from 'viem';
import { CT_SELECTOR, FEE_DIVISOR, ROUTER_ABI, TOKEN_ABI } from '../../../abi.js';
import { verifyPaymentProvenance, type PaymentLog } from '../../../payment.js';
import { digestOf, type Digest } from '../asset.js';
import { check } from '../errors.js';
import type { SecretAmount } from '../secret.js';
import { dataArray, intIn, matchString } from '../strict.js';
import { copyUint8 } from './bytes.js';
import { evidenceKeyDigest } from './evidence-key.js';
import { ownRecord } from './own-record.js';
import { isLiveSecret, isSecretInstance, revealSecret } from './secret-read.js';
import { splitTransferred } from './fee-terms.js';
import {
  LIMITS,
  type AuthorizedAmounts,
  type CheckResult,
  type PayerSettlementStatementV1,
  type SellerExpectationV1,
  type SettlementPinsV1,
  type SettlementReason,
  type SettlementVerdict,
} from './model.js';
import { verifyInputAttestation, parseInputProof } from './input-proof.js';
import { decodeSettlementPins, settlementPinsDigest } from './pins.js';
import { checkCalldataBinding, decodePayerStatement, decodeSellerExpectation, payerStatementDigest, verifyCommitments } from './statement.js';

const BAD = 'P13_RECORD_INVALID' as const;
const MISMATCH = 'P13_MANIFEST_MISMATCH' as const;
const ADDRESS_ANY = /^0x[0-9a-fA-F]{40}$/;
const WORD_ANY = /^0x[0-9a-fA-F]{64}$/;
const HEX_ANY = /^0x(?:[0-9a-fA-F]{2})*$/;
const EUINT64_TYPE = 5;
const ANNOUNCEMENT_SCHEME = 1n;
const DIVISOR_WORD = `0x${FEE_DIVISOR.toString(16).padStart(64, '0')}`;
/** Hex offsets inside a `0x` + 64 hex handle: byte 21 (index / computed marker), bytes 22..29 (chain id), bytes 30..31. */
const INDEX_AT = 2 + 21 * 2;
const CHAIN_AT = 2 + 22 * 2;
const TYPE_AT = 2 + 30 * 2;

/** Check keys of a verdict. */
type CheckKey = keyof SettlementVerdict['checks'];
type View = SettlementVerdict['view'];

const RETRYABLE: ReadonlySet<SettlementReason> = new Set<SettlementReason>(['no-receipt', 'confirmations', 'not-decrypted', 'reorged']);

/** Every verdict reason (exhaustive by construction); `finish` refuses anything else. */
const ALL_REASONS: ReadonlySet<SettlementReason> = new Set(
  Object.keys({
    delivered: 0,
    'no-receipt': 0,
    confirmations: 0,
    'not-decrypted': 0,
    reorged: 0,
    reverted: 0,
    'binding-mismatch': 0,
    'ambiguous-logs': 0,
    'unverified-source': 0,
    'zero-delivery': 0,
    underpaid: 0,
    'conservation-mismatch': 0,
  } satisfies Record<SettlementReason, 0>) as SettlementReason[],
);
/** The only reasons the value judgement may return, per view (the payer judge sees gross and `t`; the seller only `h`). */
const PAYER_JUDGE: ReadonlySet<SettlementReason> = new Set<SettlementReason>(['delivered', 'zero-delivery', 'conservation-mismatch']);
const SELLER_JUDGE: ReadonlySet<SettlementReason> = new Set<SettlementReason>(['delivered', 'zero-delivery', 'underpaid']);

// ---------------------------------------------------------------------------------------------------------------------
// Event tables (pinned address -> known events). Only these topic0 values are decoded strictly; others are ignored.
// ---------------------------------------------------------------------------------------------------------------------

const EXECUTOR_EVENTS = parseAbi([
  'event FheDiv(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheSub(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheIfThenElse(address indexed caller, bytes32 control, bytes32 ifTrue, bytes32 ifFalse, bytes32 result)',
  'event TrivialEncrypt(address indexed caller, uint256 pt, uint8 toType, bytes32 result)',
  'event VerifyInput(address indexed caller, bytes32 inputHandle, address userAddress, bytes inputProof, uint8 inputType, bytes32 result)',
]);
const ANNOUNCER_EVENTS = parseAbi([
  'event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)',
]);

interface KnownEvent {
  readonly item: AbiEvent;
  readonly selector: string;
}

function known(abi: readonly unknown[], names: readonly string[]): readonly KnownEvent[] {
  return (abi as readonly AbiEvent[])
    .filter((x) => x.type === 'event' && names.includes(x.name))
    .map((item) => ({ item, selector: toEventSelector(item) }));
}

const ROUTER_KNOWN = known(ROUTER_ABI, ['ConfidentialPayment']);
const TOKEN_KNOWN = known(TOKEN_ABI, ['ConfidentialTransfer']);
const ANNOUNCER_KNOWN = known(ANNOUNCER_EVENTS, ['Announcement']);
const EXECUTOR_KNOWN = known(EXECUTOR_EVENTS, ['FheDiv', 'FheSub', 'FheIfThenElse', 'TrivialEncrypt', 'VerifyInput']);

// ---------------------------------------------------------------------------------------------------------------------
// Snapshots of untrusted evidence. Every object is read once with own-data reads into plain values.
// ---------------------------------------------------------------------------------------------------------------------

type Snap<T> = { readonly ok: true; readonly v: T } | { readonly ok: false };

function attempt<T>(fn: () => T): Snap<T> {
  try {
    return { ok: true, v: fn() };
  } catch {
    return { ok: false };
  }
}

interface TxSnap {
  readonly hash: string;
  readonly from: string;
  readonly to: string | null;
  /** The validated plain copy handed to `checkCalldataBinding` (exactly the TxView keys; hash lowercased). */
  readonly raw: Readonly<Record<string, unknown>>;
  readonly chainId: number;
}

interface ReceiptSnap {
  readonly transactionHash: string;
  readonly blockHash: string;
  readonly blockNumber: number;
  readonly status: 0 | 1;
  readonly from: string;
  readonly to: string | null;
  readonly logs: unknown;
}

interface LogSnap {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly logIndex: number;
  readonly transactionHash: string;
  readonly blockHash: string;
  readonly blockNumber: number;
  readonly removed: boolean;
}

interface ChainSnap {
  readonly headNumber: number;
  readonly canonical: string | null;
  readonly minConfirmations: number;
}

interface DecryptionSnap {
  readonly handle: string;
  readonly contractAddress: string;
  readonly value: SecretAmount;
  /** Liveness when the evidence was snapshotted (a value already disposed then is hostile evidence, not a local race). */
  readonly live: boolean;
}

/** Strict own-key record read (own-record.ts: inherited keys never satisfy or supply a field). */
function rec(value: unknown, required: readonly string[], optional: readonly string[]): Readonly<Record<string, unknown>> {
  return ownRecord(value, required, optional, BAD);
}
const ownOptional = (r: Readonly<Record<string, unknown>>, key: string): unknown => (Object.hasOwn(r, key) ? r[key] : undefined);

const lowerAddress = (v: unknown): string => matchString(v, ADDRESS_ANY, BAD).toLowerCase();
const lowerWord = (v: unknown): string => matchString(v, WORD_ANY, BAD).toLowerCase();

function snapTx(value: unknown): TxSnap {
  const t = rec(value, ['hash', 'from', 'to', 'input', 'value', 'chainId', 'type'], []);
  const to = t['to'] === null ? null : lowerAddress(t['to']);
  check(typeof t['input'] === 'string' && typeof t['value'] === 'string', BAD, 'invalid transaction field');
  check(typeof t['input'] === 'string' && t['input'].length <= 2 + 2 * LIMITS.calldataBytes, BAD, 'calldata too large');
  const chainId = intIn(t['chainId'], 0, Number.MAX_SAFE_INTEGER, BAD);
  intIn(t['type'], 0, 2, BAD);
  const hash = lowerWord(t['hash']);
  return { hash, from: lowerAddress(t['from']), to, raw: { ...t, hash }, chainId };
}

function snapReceipt(value: unknown): ReceiptSnap {
  const r = rec(value, ['transactionHash', 'blockHash', 'blockNumber', 'status', 'from', 'to', 'logs'], []);
  const status = intIn(r['status'], 0, 1, BAD) as 0 | 1;
  return {
    transactionHash: lowerWord(r['transactionHash']),
    blockHash: lowerWord(r['blockHash']),
    blockNumber: intIn(r['blockNumber'], 0, Number.MAX_SAFE_INTEGER, BAD),
    status,
    from: lowerAddress(r['from']),
    to: r['to'] === null ? null : lowerAddress(r['to']),
    logs: r['logs'],
  };
}

function snapLogs(value: unknown): readonly LogSnap[] {
  const entries = dataArray(value, LIMITS.receiptLogs, BAD);
  return entries.map((entry) => {
    const l = rec(entry, ['address', 'topics', 'data', 'logIndex', 'transactionHash', 'blockHash', 'blockNumber'], ['removed']);
    const topics = dataArray(l['topics'], LIMITS.logTopics, BAD).map(lowerWord);
    const data = l['data'];
    check(typeof data === 'string' && data.length <= 2 + 2 * LIMITS.logDataBytes, BAD, 'log data too large');
    check(HEX_ANY.test(data), BAD, 'invalid log data');
    const removed = ownOptional(l, 'removed');
    check(removed === undefined || typeof removed === 'boolean', BAD, 'invalid removed flag');
    return {
      address: lowerAddress(l['address']),
      topics,
      data: data.toLowerCase(),
      logIndex: intIn(l['logIndex'], 0, Number.MAX_SAFE_INTEGER, BAD),
      transactionHash: lowerWord(l['transactionHash']),
      blockHash: lowerWord(l['blockHash']),
      blockNumber: intIn(l['blockNumber'], 0, Number.MAX_SAFE_INTEGER, BAD),
      removed: removed === true,
    };
  });
}

function snapChain(value: unknown): ChainSnap {
  const c = rec(value, ['headNumber', 'canonicalHashAtReceiptHeight', 'minConfirmations'], []);
  return {
    headNumber: intIn(c['headNumber'], 0, Number.MAX_SAFE_INTEGER, BAD),
    canonical: c['canonicalHashAtReceiptHeight'] === null ? null : lowerWord(c['canonicalHashAtReceiptHeight']),
    minConfirmations: intIn(c['minConfirmations'], 1, LIMITS.minConfirmationsMax, BAD),
  };
}

function snapDecryptions(value: unknown): readonly DecryptionSnap[] {
  return dataArray(value, LIMITS.decryptions, BAD).map((entry) => {
    const d = rec(entry, ['handle', 'contractAddress', 'value', 'source'], []);
    check(d['source'] === 'user-decrypt', BAD, 'unexpected decryption source');
    const amount = d['value'];
    // Brand-checked: a prototype-only fake, a Proxy or a subclass override is never asked to reveal anything (R1-SEC-01).
    check(isSecretInstance(amount), BAD, 'decryption value must be a SecretAmount');
    return { handle: lowerWord(d['handle']), contractAddress: lowerAddress(d['contractAddress']), value: amount, live: isLiveSecret(amount) };
  });
}

/** Only a genuine Uint8Array of 1..inputProofBytes bytes; length and copy use the intrinsic slots (bytes.ts). */
function snapBytes(value: unknown): Uint8Array {
  return copyUint8(value, 1, LIMITS.inputProofBytes, BAD);
}

interface EvidenceSnap {
  readonly receiptIsNull: boolean;
  readonly tx: Snap<TxSnap>;
  readonly receipt: Snap<ReceiptSnap>;
  readonly logs: Snap<readonly LogSnap[]>;
  readonly chain: Snap<ChainSnap>;
  readonly decryptions: Snap<readonly DecryptionSnap[]>;
  readonly proof: Snap<Uint8Array>;
}

function snapEvidence(raw: unknown, view: View): Snap<EvidenceSnap> {
  const top = attempt(() => rec(raw, ['tx', 'receipt', 'chain', 'decryptions'], ['proofBytes']));
  if (!top.ok) return { ok: false };
  const e = top.v;
  const receipt = attempt(() => snapReceipt(e['receipt']));
  return {
    ok: true,
    v: {
      receiptIsNull: e['receipt'] === null,
      tx: attempt(() => snapTx(e['tx'])),
      receipt,
      logs: receipt.ok ? attempt(() => snapLogs(receipt.v.logs)) : { ok: false },
      chain: attempt(() => snapChain(e['chain'])),
      decryptions: attempt(() => snapDecryptions(e['decryptions'])),
      proof: view === 'payer' ? attempt(() => snapBytes(ownOptional(e, 'proofBytes'))) : { ok: false },
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Strict log decoding
// ---------------------------------------------------------------------------------------------------------------------

interface DecodedLog {
  readonly address: string;
  readonly name: string;
  /** Normalized arguments: addresses and hex lowercase, `uint256` as bigint, `uint8` as number. */
  readonly a: Readonly<Record<string, unknown>>;
}

function topicWord(type: string, value: unknown): string {
  if (type === 'address') return `0x${'0'.repeat(24)}${String(value).slice(2).toLowerCase()}`;
  if (type === 'bytes32') return String(value).toLowerCase();
  check(type === 'uint256' && typeof value === 'bigint', 'P13_INTERNAL', 'unsupported indexed type');
  return `0x${value.toString(16).padStart(64, '0')}`;
}

function normalize(value: unknown): unknown {
  return typeof value === 'string' ? value.toLowerCase() : value;
}

/** viem strict decode plus a canonical re-encode of topics and data (rejects dirty padding and trailing bytes). */
function decodeKnown(log: LogSnap, events: readonly KnownEvent[]): DecodedLog | null {
  const hit = events.find((e) => e.selector === log.topics[0]);
  if (hit === undefined) return null;
  const inputs: readonly AbiParameter[] = hit.item.inputs;
  const indexed = inputs.filter((p) => 'indexed' in p && p.indexed === true);
  const plain = inputs.filter((p) => !('indexed' in p && p.indexed === true));
  check(log.topics.length === 1 + indexed.length, BAD, 'topic count mismatch');
  const decoded = decodeEventLog({ abi: [hit.item], topics: log.topics as [Hex, ...Hex[]], data: log.data as Hex, strict: true });
  const args = decoded.args as unknown as Readonly<Record<string, unknown>>;
  indexed.forEach((p, i) => {
    check(topicWord(p.type, args[p.name ?? '']) === log.topics[i + 1], BAD, 'non-canonical topic');
  });
  const again = plain.length === 0 ? '0x' : encodeAbiParameters(plain, plain.map((p) => args[p.name ?? '']));
  check(again.toLowerCase() === log.data, BAD, 'non-canonical log data');
  const a: Record<string, unknown> = {};
  for (const p of inputs) a[p.name ?? ''] = normalize(args[p.name ?? '']);
  return { address: log.address, name: hit.item.name, a };
}

// ---------------------------------------------------------------------------------------------------------------------
// Verdict machinery
// ---------------------------------------------------------------------------------------------------------------------

/** Internal control flow only: carries the verdict reason of the first failing step. */
class Halt extends Error {
  public readonly reason: SettlementReason;
  public constructor(reason: SettlementReason) {
    super('settlement evidence refused');
    this.reason = reason;
  }
}

interface Subject {
  readonly view: View;
  readonly digest: Digest;
  readonly pins: SettlementPinsV1;
  readonly stealth: string;
  readonly ephemeralPubKey: string;
  readonly viewTag: string;
  readonly statement: PayerSettlementStatementV1 | null;
  readonly minPinBlock: number | undefined;
  /** Value judgement; called with plaintext only inside reveal callbacks of the decrypted amounts. */
  readonly judge: (t: SecretAmount | null, h: SecretAmount) => SettlementReason;
  /** The reasons `judge` may legitimately return; anything else is refused. */
  readonly judgeReasons: ReadonlySet<SettlementReason>;
  /** The caller's own secrets the judgement reads (payer: gross); they must still be live after the only await. */
  readonly localSecrets: readonly SecretAmount[];
}

/** Internal control flow only: a caller-owned secret was disposed while the evaluation was in flight. */
class LocalDisposed extends Error {}

function isStructural(handle: string, chainId: number, marker: '00' | 'ff'): boolean {
  return (
    handle.slice(INDEX_AT, INDEX_AT + 2) === marker &&
    BigInt(`0x${handle.slice(CHAIN_AT, CHAIN_AT + 16)}`) === BigInt(chainId) &&
    handle.slice(TYPE_AT, TYPE_AT + 4) === '0500'
  );
}

async function evaluate(s: Subject, raw: unknown): Promise<SettlementVerdict> {
  const { view, pins } = s;
  const checks: Record<CheckKey, CheckResult> = {
    receipt: 'not-run',
    calldata: view === 'payer' ? 'not-run' : 'not-applicable',
    announcement: 'not-run',
    symbolic: 'not-run',
    inputProof: view === 'payer' ? 'not-run' : 'not-applicable',
    decryption: 'not-run',
    finality: 'not-run',
  };
  let evidenceKey: Digest | null = null;

  const finish = (reason: SettlementReason, allowed: ReadonlySet<SettlementReason> = ALL_REASONS): SettlementVerdict => {
    let r = reason;
    if (!allowed.has(r)) {
      // A reason outside the enum (or outside what the value judgement may return) is never surfaced.
      checks.decryption = 'failed';
      r = 'binding-mismatch';
    }
    const missingTrust = checks.symbolic === 'unpinned' || checks.inputProof === 'unpinned' || checks.inputProof === 'pin-stale';
    // A reorg must reach the registry even when the input or executor has no trusted pin.
    if (missingTrust && (r === 'confirmations' || r === 'not-decrypted')) r = 'unverified-source';
    const required =
      checks.receipt === 'ok' &&
      checks.announcement === 'ok' &&
      checks.symbolic === 'ok' &&
      checks.finality === 'ok' &&
      checks.decryption === 'caller-attested' &&
      (view === 'seller' || (checks.calldata === 'ok' && checks.inputProof === 'ok'));
    if (r === 'delivered' && !required) r = 'unverified-source';
    return Object.freeze({
      state: r === 'delivered' ? ('verified' as const) : r === 'reverted' ? ('reverted' as const) : ('unknown' as const),
      reason: r,
      view,
      subjectDigest: s.digest,
      evidenceKeyDigest: evidenceKey,
      retryable: RETRYABLE.has(r),
      trust: 'trust-based' as const,
      checks: Object.freeze({ ...checks }),
    });
  };
  const halt = (reason: SettlementReason, key?: CheckKey): never => {
    if (key !== undefined) checks[key] = 'failed';
    throw new Halt(reason);
  };
  const need = (ok: boolean, reason: SettlementReason, key?: CheckKey): void => {
    if (!ok) halt(reason, key);
  };

  const snap = snapEvidence(raw, view);
  try {
    if (!snap.ok) return halt('binding-mismatch', 'receipt');
    const ev = snap.v;

    // 1. no receipt yet
    if (ev.receiptIsNull) return finish('no-receipt');
    need(ev.receipt.ok, 'binding-mismatch', 'receipt');
    const receipt = (ev.receipt as { v: ReceiptSnap }).v;
    evidenceKey = evidenceKeyDigest(pins.chainId, receipt.transactionHash);

    // 2. identity
    need(ev.tx.ok, 'binding-mismatch', 'receipt');
    const tx = (ev.tx as { v: TxSnap }).v;
    const payerAddress = s.statement === null ? receipt.from : s.statement.payer;
    need(
      receipt.transactionHash === tx.hash &&
        receipt.from === tx.from &&
        receipt.to === pins.router &&
        tx.to === pins.router &&
        tx.chainId === pins.chainId &&
        (s.statement === null || tx.from === s.statement.payer),
      'binding-mismatch',
      'receipt',
    );

    // 3. calldata (payer only). It runs before the status branch: `reverted` is only ever the authorized call reverting,
    // so any other status-0 payer->router transaction (other calldata, other proof, no proof) is a binding-mismatch.
    if (s.statement !== null) {
      try {
        checkCalldataBinding(s.statement, tx.raw, (ev.proof as { v: Uint8Array }).v);
      } catch {
        halt('binding-mismatch', 'calldata');
      }
      checks.calldata = 'ok';
    }

    // 4. status
    if (receipt.status === 0) return halt('reverted', 'receipt');

    // 5. log integrity and strict decoding of pinned, known logs
    need(ev.logs.ok, 'ambiguous-logs', 'receipt');
    const logs = (ev.logs as { v: readonly LogSnap[] }).v;
    const seen = new Set<number>();
    for (const l of logs) {
      need(
        !l.removed &&
          l.transactionHash === receipt.transactionHash &&
          l.blockHash === receipt.blockHash &&
          l.blockNumber === receipt.blockNumber &&
          !seen.has(l.logIndex),
        'ambiguous-logs',
        'receipt',
      );
      seen.add(l.logIndex);
    }
    const decoded: DecodedLog[] = [];
    try {
      for (const l of logs) {
        const events = [
          ...(l.address === pins.router ? ROUTER_KNOWN : []),
          ...(l.address === pins.token ? TOKEN_KNOWN : []),
          ...(l.address === pins.announcer ? ANNOUNCER_KNOWN : []),
          ...(pins.executor !== null && l.address === pins.executor ? EXECUTOR_KNOWN : []),
        ];
        const d = decodeKnown(l, events);
        if (d !== null) decoded.push(d);
      }
    } catch {
      halt('ambiguous-logs', 'receipt');
    }
    const named = (address: string | null, name: string): DecodedLog[] => decoded.filter((d) => d.address === address && d.name === name);

    // 6. extraction (exactly-one counts first, then bindings)
    const payments = named(pins.router, 'ConfidentialPayment');
    need(payments.length > 0, 'unverified-source', 'receipt');
    const transfers = named(pins.token, 'ConfidentialTransfer');
    const announcements = named(pins.announcer, 'Announcement');
    need(payments.length === 1 && transfers.length === 2, 'ambiguous-logs', 'receipt');
    need(announcements.length === 1, 'ambiguous-logs', 'announcement');
    const outgoing = transfers.filter((d) => d.a['from'] === pins.router);
    const incoming = transfers.filter((d) => d.a['to'] === pins.router);
    need(outgoing.length === 1 && incoming.length === 1, 'ambiguous-logs', 'receipt');
    const pay = (payments[0] as DecodedLog).a;
    const out = (outgoing[0] as DecodedLog).a;
    const inc = (incoming[0] as DecodedLog).a;
    const h = pay['netHandle'] as string;
    const t = inc['amount'] as string;
    need(pay['token'] === pins.token, 'binding-mismatch', 'receipt');
    need(out['to'] === s.stealth && out['amount'] === h, 'binding-mismatch', 'receipt');
    need(inc['from'] === payerAddress, 'binding-mismatch', 'receipt');
    const ann = (announcements[0] as DecodedLog).a;
    const metadata = `0x${s.viewTag.slice(2)}${CT_SELECTOR.slice(2)}${pins.token.slice(2)}${h.slice(2)}`;
    need(
      ann['schemeId'] === ANNOUNCEMENT_SCHEME &&
        ann['stealthAddress'] === s.stealth &&
        ann['caller'] === pins.router &&
        ann['ephemeralPubKey'] === s.ephemeralPubKey &&
        ann['metadata'] === metadata,
      'binding-mismatch',
      'announcement',
    );
    need(isStructural(t, pins.chainId, 'ff') && isStructural(h, pins.chainId, 'ff') && t !== h, 'binding-mismatch', 'receipt');
    const provenance = verifyPaymentProvenance(logs as readonly PaymentLog[], { router: pins.router, token: pins.token, stealth: s.stealth, handle: h as Hex });
    need(provenance === 'verified', 'ambiguous-logs', 'receipt');
    checks.receipt = 'ok';
    checks.announcement = 'ok';

    // 7. symbolic op graph
    if (pins.executor === null) {
      checks.symbolic = 'unpinned';
    } else {
      symbolic(s, decoded, { t, h }, payerAddress, need);
      checks.symbolic = 'ok';
    }

    // 8. input proof (payer only)
    if (s.statement !== null) {
      let att: Awaited<ReturnType<typeof verifyInputAttestation>> = 'failed';
      try {
        const parsed = parseInputProof((ev.proof as { v: Uint8Array }).v, { chainId: s.statement.chainId, amountHandle: s.statement.amountHandle });
        const opts = s.minPinBlock === undefined ? undefined : { minPinBlock: s.minPinBlock };
        att = await verifyInputAttestation(parsed, { payer: s.statement.payer, router: pins.router, chainId: pins.chainId }, pins, opts);
      } catch {
        att = 'failed';
      }
      // The only await: a secret the caller disposed meanwhile is a local error, never a verdict on the evidence.
      if (!s.localSecrets.every((x) => isLiveSecret(x)) || (ev.decryptions.ok && ev.decryptions.v.some((d) => d.live && !isLiveSecret(d.value)))) {
        throw new LocalDisposed();
      }
      checks.inputProof = att;
      need(att !== 'failed', 'binding-mismatch');
    }

    // 9. finality
    need(ev.chain.ok, 'binding-mismatch', 'finality');
    const chain = (ev.chain as { v: ChainSnap }).v;
    if (chain.canonical === null || chain.canonical !== receipt.blockHash) return halt('reorged', 'finality');
    need(chain.headNumber >= receipt.blockNumber && chain.headNumber - receipt.blockNumber + 1 >= chain.minConfirmations, 'confirmations', 'finality');
    checks.finality = 'ok';

    // 10. decryption binding
    need(ev.decryptions.ok, 'binding-mismatch', 'decryption');
    const decs = (ev.decryptions as { v: readonly DecryptionSnap[] }).v;
    if (decs.length === 0) return finish('not-decrypted');
    const wanted = s.statement === null ? [h] : [t, h];
    need(
      decs.length === wanted.length &&
        decs.every((d) => d.contractAddress === pins.token) &&
        wanted.every((w) => decs.filter((d) => d.handle === w).length === 1),
      'binding-mismatch',
      'decryption',
    );
    checks.decryption = 'caller-attested';

    // 11. values (plaintext only inside reveal callbacks of the judge)
    const hv = (decs.find((d) => d.handle === h) as DecryptionSnap).value;
    const tv = s.statement === null ? null : (decs.find((d) => d.handle === t) as DecryptionSnap).value;
    let verdict: SettlementReason;
    try {
      verdict = s.judge(tv, hv);
    } catch {
      return halt('binding-mismatch', 'decryption');
    }
    return finish(verdict, s.judgeReasons);
  } catch (e) {
    check(!(e instanceof LocalDisposed), 'P13_SECRET_DISPOSED', 'secret amount was disposed');
    return finish(e instanceof Halt ? e.reason : 'binding-mismatch');
  }
}

/** V-SYM (spec 5.3): the executor logged exactly the router's fee graph over `t` and `h`. Throws `Halt` via `need`. */
function symbolic(
  s: Subject,
  decoded: readonly DecodedLog[],
  handles: { readonly t: string; readonly h: string },
  payerAddress: string,
  need: (ok: boolean, reason: SettlementReason, key?: CheckKey) => void,
): void {
  const { t, h } = handles;
  const { pins } = s;
  const ex = (name: string, caller: string): DecodedLog[] =>
    decoded.filter((d) => d.address === pins.executor && d.name === name && d.a['caller'] === caller);
  const bad = (ok: boolean): void => need(ok, 'binding-mismatch', 'symbolic');
  const one = (list: readonly DecodedLog[]): Readonly<Record<string, unknown>> => {
    need(list.length === 1, 'ambiguous-logs', 'symbolic');
    return (list[0] as DecodedLog).a;
  };

  const verify = one(ex('VerifyInput', pins.router));
  const a = verify['inputHandle'] as string;
  bad(verify['result'] === a && verify['userAddress'] === payerAddress && verify['inputType'] === EUINT64_TYPE);
  bad(isStructural(a, pins.chainId, '00'));
  if (s.statement !== null) {
    bad(a === s.statement.amountHandle);
    bad(`sha256:${sha256(verify['inputProof'] as Hex).slice(2)}` === s.statement.inputProofDigest);
  }
  const ifThenElse = ex('FheIfThenElse', pins.token);
  const first = one(ifThenElse.filter((d) => d.a['result'] === t));
  bad(first['ifTrue'] === a);
  const div = one(ex('FheDiv', pins.router));
  bad(div['lhs'] === t && div['rhs'] === DIVISOR_WORD && div['scalarByte'] === '0x01');
  const f = div['result'] as string;
  const sub = one(ex('FheSub', pins.router));
  bad(sub['lhs'] === t && sub['rhs'] === f && sub['scalarByte'] === '0x00');
  const n = sub['result'] as string;
  const second = one(ifThenElse.filter((d) => d.a['result'] === h));
  bad(second['ifTrue'] === n);
  const zeros = new Set(ex('TrivialEncrypt', pins.token).filter((d) => d.a['pt'] === 0n && d.a['toType'] === EUINT64_TYPE).map((d) => d.a['result']));
  bad(zeros.has(first['ifFalse']) && zeros.has(second['ifFalse']));
  bad(isStructural(f, pins.chainId, 'ff') && isStructural(n, pins.chainId, 'ff'));
  bad(new Set([t, h, f, n]).size === 4);
}

// ---------------------------------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------------------------------

function decodeOpts(opts: unknown): number | undefined {
  if (opts === undefined) return undefined;
  const o = rec(opts, [], ['minPinBlock']);
  const v = ownOptional(o, 'minPinBlock');
  return v === undefined ? undefined : intIn(v, 0, Number.MAX_SAFE_INTEGER, BAD);
}

/**
 * Judges the evidence of one payment from the payer's view. The payer is the transaction sender named by the locked
 * statement; amounts come from the locked amounts (opened and checked against their commitments first).
 * @throws {P13Error} `P13_MANIFEST_MISMATCH` when the statement and the pins disagree; `P13_RECORD_CONFLICT` when the
 * authorized amounts do not match their commitments; `P13_RECORD_INVALID` for a malformed statement, amounts or options;
 * `P13_SECRET_DISPOSED` when the gross amount is disposed at entry, or when the gross or a decryption value that was live
 * at entry is disposed while the call is in flight (a local error, never a verdict on the evidence).
 * Lifetime: a decryption value disposed while the call is in flight throws `P13_SECRET_DISPOSED` even when the verdict
 * would not have read it (a reorged or unattested payment, say). The caller therefore owns the lifetime of every
 * decryption value (and of the gross amount) for the whole duration of the call and must dispose them only after it
 * settles.
 * Otherwise evidence never throws: hostile or malformed evidence yields a verdict (spec 5.5).
 */
export async function verifyPayerEvidence(
  statement: PayerSettlementStatementV1,
  amounts: AuthorizedAmounts,
  evidence: unknown,
  pins: SettlementPinsV1,
  opts?: { minPinBlock?: number },
): Promise<SettlementVerdict> {
  const st = decodePayerStatement(statement);
  const p = decodeSettlementPins(pins);
  const minPinBlock = decodeOpts(opts);
  check(
    st.pinsDigest === settlementPinsDigest(p) &&
      st.chainId === p.chainId &&
      st.router === p.router &&
      st.token === p.token &&
      st.announcer === p.announcer &&
      st.feeRecipient === p.feeRecipient,
    MISMATCH,
    'statement does not match the pins',
  );
  // One snapshot of the caller's amounts: the commitment check and the judge read the same objects (R1-SEC-02).
  const gross = verifyCommitments(st, amounts).gross;
  return evaluate(
    {
      view: 'payer',
      digest: payerStatementDigest(st),
      pins: p,
      stealth: st.stealth,
      ephemeralPubKey: st.ephemeralPubKey,
      viewTag: st.viewTag,
      statement: st,
      minPinBlock,
      // Brand-checked intrinsic reads only: no caller-supplied `reveal` runs (R1-SEC-01).
      judge: (t, h) =>
        revealSecret(
          gross,
          (g) =>
            revealSecret(
              t,
              (tv) =>
                revealSecret(
                  h,
                  (hv): SettlementReason => {
                    if (tv === 0n) return 'zero-delivery';
                    if (tv !== g || hv !== splitTransferred(tv, st.feeTerms).net) return 'conservation-mismatch';
                    return 'delivered';
                  },
                  BAD,
                ),
              BAD,
            ),
          BAD,
        ),
      judgeReasons: PAYER_JUDGE,
      localSecrets: [gross],
    },
    evidence,
  );
}

/**
 * Judges the evidence of one payment from the seller's view. `expectedNet` is the net the invoice requires; it is read
 * only inside `reveal` and never serialized.
 * @throws {P13Error} `P13_MANIFEST_MISMATCH` when the expectation and the pins disagree; `P13_RECORD_INVALID` for a
 * malformed expectation or amount; `P13_SECRET_DISPOSED` for a disposed amount. Evidence never throws.
 */
export async function verifySellerEvidence(
  expectation: SellerExpectationV1,
  expectedNet: SecretAmount,
  evidence: unknown,
  pins: SettlementPinsV1,
): Promise<SettlementVerdict> {
  const ex = decodeSellerExpectation(expectation);
  const p = decodeSettlementPins(pins);
  check(
    ex.pinsDigest === settlementPinsDigest(p) &&
      ex.chainId === p.chainId &&
      ex.router === p.router &&
      ex.token === p.token &&
      ex.announcer === p.announcer,
    MISMATCH,
    'expectation does not match the pins',
  );
  check(isSecretInstance(expectedNet), BAD, 'expected net must be a SecretAmount');
  check(isLiveSecret(expectedNet), 'P13_SECRET_DISPOSED', 'secret amount was disposed');
  return evaluate(
    {
      view: 'seller',
      digest: digestOf(ex),
      pins: p,
      stealth: ex.stealth,
      ephemeralPubKey: ex.ephemeralPubKey,
      viewTag: ex.viewTag,
      statement: null,
      minPinBlock: undefined,
      judge: (_t, h) =>
        revealSecret(
          expectedNet,
          (e) =>
            revealSecret(
              h,
              (hv): SettlementReason => {
                if (hv === 0n) return 'zero-delivery';
                return hv < e ? 'underpaid' : 'delivered';
              },
              BAD,
            ),
          BAD,
        ),
      judgeReasons: SELLER_JUDGE,
      localSecrets: [],
    },
    evidence,
  );
}
