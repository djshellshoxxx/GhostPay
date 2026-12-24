/**
 * GP-P13-CV bound-field mutation matrix (spec SETTLEMENT-VERIFICATION.md sections 5.2 to 5.5).
 *
 * For each delivered CT-1 mock fixture and both views, the control must be verified/delivered. Then every field the
 * verdict depends on is mutated programmatically (log topics and data words, log addresses, drops and duplicates,
 * every TxView / ReceiptView / ChainView / decryption field, the input proof bytes and the calldata) and EVERY mutated
 * verdict must not be `verified`. A mutation may be accepted only if it carries an `exempt` tag from `ALLOW`, and every
 * ALLOW entry cites the spec text that leaves that byte unbound. Anything else accepted fails the test.
 * Mock-chain data only; no amount, key, witness or handle is printed.
 */
import { decodeEventLog, parseAbi, type Abi } from 'viem';
import { describe, expect, it } from 'vitest';
import { ROUTER_ABI, TOKEN_ABI, UINT64_MAX } from '../../../abi.js';
import { seededBytes } from '../fixtures.testutil.js';
import { SecretAmount } from '../secret.js';
import { ct1Payment, ct1Pins, deploymentIndexOf, hexBytes, type Ct1FixturePayment } from './ct1-fixture.testutil.js';
import { verifyPayerEvidence, verifySellerEvidence } from './evidence.js';
import { protocolFixedTerms } from './fee-terms.js';
import type { AuthorizedAmounts, PayerSettlementStatementV1, SellerExpectationV1, SettlementPinsV1, SettlementVerdict } from './model.js';
import { buildSellerExpectation, lockPayerStatement } from './statement.js';

type Label = Exclude<Ct1FixturePayment['label'], 'silent-zero-insufficient'>;
type View = 'payer' | 'seller';
type Rec = Record<string, unknown>;

const LABELS: readonly Label[] = ['seller-pays-1e6', 'payer-pays-net-1e6', 'fee-boundary-400', 'zero-fee-399', 'second-payer', 'other-router-token'];

/** Every ALLOW entry names the spec sentence that leaves the mutated byte unbound. Keep this table short. */
const ALLOW: Readonly<Record<string, string>> = {
  'control-unconstrained':
    'spec 5.3: FheIfThenElse is bound through caller, ifTrue, ifFalse and result only; control (c1, c2) is a free symbol, and "the graph proves which operations the executor logged, not their values (R4)"',
  'trivial-encrypt-repeat':
    'spec 5.3: z and z\' are "each the result of at least one TrivialEncrypt(...) (repeats share a handle)"; one of several equal logs is not bound individually',
  'seller-proof-bytes-unbound':
    'spec 5.3: only "payer view: sha256(inputProof) == inputProofDigest"; the seller holds no digest, so VerifyInput.inputProof content is unbound in the seller view (the payer rows of this matrix reject the same byte)',
  'seller-calldata-unbound':
    'spec 5.2: "Payer only: checkCalldataBinding holds for tx and proofBytes"; the seller view binds tx.hash, from, to and chainId, not input or value',
  'equal-values-swap':
    'spec 5.4 + 2.1: the payer binds each handle to its own decrypted value; with fee 0 (gross < 400, fixture zero-fee-399) t and h decrypt to the same number, so exchanging the two handles leaves every bound (handle, value) pair unchanged',
  'seller-overpay':
    'spec 5.4 seller: "h < expectedNet -> underpaid"; any h >= expectedNet is delivered, so h+1 stays delivered',
};

// ---------------------------------------------------------------------------------------------------------------------
// Fixture case
// ---------------------------------------------------------------------------------------------------------------------

interface LogRec {
  address: string;
  topics: string[];
  data: string;
  logIndex: number;
  transactionHash: string;
  blockHash: string;
  blockNumber: number;
  removed?: boolean;
}
interface TxRec {
  hash: string;
  from: string;
  to: string | null;
  input: string;
  value: string;
  chainId: number;
  type: number;
}
interface ReceiptRec {
  transactionHash: string;
  blockHash: string;
  blockNumber: number;
  status: number;
  from: string;
  to: string | null;
  logs: LogRec[];
}
interface DecRec {
  handle: string;
  contractAddress: string;
  value: unknown;
  source: string;
}
interface Ev {
  tx: TxRec | null;
  receipt: ReceiptRec | null;
  chain: { headNumber: number; canonicalHashAtReceiptHeight: string | null; minConfirmations: number };
  decryptions: DecRec[];
  proofBytes?: Uint8Array;
}

const sha = (n: string): string => `sha256:${n.repeat(64)}`;
const kec = (n: string): string => `keccak256:${n.repeat(64)}`;
const RECORD_ID = '00112233445566778899aabbccddeeff';
const UINT64_OK = { min: 0n, max: UINT64_MAX };
const secret = (v: bigint): SecretAmount => SecretAmount.from(v, UINT64_OK);

interface Fx {
  readonly label: Label;
  readonly p: Ct1FixturePayment;
  readonly pins: SettlementPinsV1;
  readonly statement: PayerSettlementStatementV1;
  readonly amounts: AuthorizedAmounts;
  readonly expectation: SellerExpectationV1;
  readonly expectedNet: bigint;
  readonly proof: Uint8Array;
  readonly values: { readonly t: bigint; readonly hPayer: bigint; readonly hSeller: bigint };
}

function buildFx(label: Label): Fx {
  const p = ct1Payment(label);
  const pins = ct1Pins(deploymentIndexOf(label));
  const payerPays = label === 'payer-pays-net-1e6';
  const deadline = BigInt(p.deadline);
  const feePolicy = payerPays ? 'payer_pays' : 'seller_pays';
  const terms = protocolFixedTerms(feePolicy);
  const proof = hexBytes(p.inputProof);
  const { statement, amounts } = lockPayerStatement({
    invoiceDigest: kec('1'),
    invoiceExpiresAt: Number(deadline) + 1,
    feePolicy,
    assetDigest: sha('2'),
    planDigest: sha('3'),
    disclosureDigest: sha('4'),
    recordId: RECORD_ID,
    pins,
    payer: p.payer,
    stealth: p.stealth,
    amountHandle: p.amountHandle,
    inputProof: proof,
    amount: SecretAmount.from(payerPays ? 1_000_000n : BigInt(p.gross)),
    feeTerms: terms,
    deadline,
    maxBufferWei: BigInt(p.maxBufferWei),
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    sessionEpoch: 3,
    nowSec: Number(deadline) - 100,
    rng: seededBytes(1),
  });
  const { expectation } = buildSellerExpectation({
    pins,
    invoiceDigest: kec('1'),
    stealth: p.stealth,
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    feeTerms: terms,
  });
  const gross = BigInt(p.gross);
  return {
    label,
    p,
    pins,
    statement,
    amounts,
    expectation,
    expectedNet: payerPays ? 1_000_000n : gross - gross / 400n,
    proof,
    values: { t: BigInt(p.decrypted.payerTransferred), hPayer: BigInt(p.decrypted.payerNetSent), hSeller: BigInt(p.decrypted.stealthNetSent) },
  };
}

function evidence(fx: Fx, view: View): Ev {
  const { nonce: _nonce, ...tx } = fx.p.tx;
  void _nonce;
  return {
    tx: structuredClone(tx),
    receipt: structuredClone(fx.p.receipt) as unknown as ReceiptRec,
    chain: { headNumber: fx.p.receipt.blockNumber + 2, canonicalHashAtReceiptHeight: fx.p.receipt.blockHash, minConfirmations: 3 },
    decryptions:
      view === 'payer'
        ? [
            { handle: fx.p.handles.transferred, contractAddress: fx.pins.token, value: secret(fx.values.t), source: 'user-decrypt' },
            { handle: fx.p.handles.netSent, contractAddress: fx.pins.token, value: secret(fx.values.hPayer), source: 'user-decrypt' },
          ]
        : [{ handle: fx.p.handles.netSent, contractAddress: fx.pins.token, value: secret(fx.values.hSeller), source: 'user-decrypt' }],
    ...(view === 'payer' ? { proofBytes: new Uint8Array(fx.proof) } : {}),
  };
}

function judge(fx: Fx, view: View, ev: unknown): Promise<SettlementVerdict> {
  return view === 'payer'
    ? verifyPayerEvidence(fx.statement, fx.amounts, ev, fx.pins)
    : verifySellerEvidence(fx.expectation, secret(fx.expectedNet), ev, fx.pins);
}

// ---------------------------------------------------------------------------------------------------------------------
// Log roles (found by decoding the pristine receipt, never by hard-coded positions)
// ---------------------------------------------------------------------------------------------------------------------

const EXECUTOR_ABI = parseAbi([
  'event FheDiv(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheSub(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
  'event FheIfThenElse(address indexed caller, bytes32 control, bytes32 ifTrue, bytes32 ifFalse, bytes32 result)',
  'event TrivialEncrypt(address indexed caller, uint256 pt, uint8 toType, bytes32 result)',
  'event VerifyInput(address indexed caller, bytes32 inputHandle, address userAddress, bytes inputProof, uint8 inputType, bytes32 result)',
]);
const ANNOUNCER_ABI = parseAbi([
  'event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)',
]);

interface Decoded {
  readonly name: string;
  readonly args: Rec;
}

function decodeAt(abi: Abi, log: LogRec): Decoded | null {
  try {
    const d = decodeEventLog({ abi, topics: log.topics as [`0x${string}`, ...`0x${string}`[]], data: log.data as `0x${string}` });
    return { name: String(d.eventName), args: (d.args ?? {}) as unknown as Rec };
  } catch {
    return null;
  }
}

const low = (v: unknown): string => String(v).toLowerCase();

interface Role {
  readonly name: string;
  readonly pos: number;
  /** TrivialEncrypt only: another equal-result log exists (spec 5.3 needs at least one). */
  readonly redundant: boolean;
}

function findRoles(fx: Fx): Role[] {
  const { router, token, announcer, executor } = fx.pins;
  const logs = fx.p.receipt.logs as unknown as LogRec[];
  const dec = logs.map((l): Decoded | null => {
    const a = l.address.toLowerCase();
    if (a === router) return decodeAt(ROUTER_ABI, l);
    if (a === token) return decodeAt(TOKEN_ABI, l);
    if (a === announcer) return decodeAt(ANNOUNCER_ABI, l);
    if (executor !== null && a === executor) return decodeAt(EXECUTOR_ABI, l);
    return null;
  });
  const at = (addr: string, name: string, pred: (a: Rec) => boolean = () => true): number[] =>
    logs.flatMap((l, i) => (l.address.toLowerCase() === addr && dec[i]?.name === name && pred(dec[i]?.args) ? [i] : []));
  const one = (xs: number[], what: string): number => {
    expect(xs.length, what).toBe(1);
    return xs[0] as number;
  };
  const roles: Role[] = [];
  const add = (name: string, pos: number, redundant = false): void => {
    roles.push({ name, pos, redundant });
  };
  const pay = one(at(router, 'ConfidentialPayment'), 'ConfidentialPayment');
  const h = low((dec[pay]?.args as Rec)['netHandle']);
  add('router.ConfidentialPayment', pay);
  const outT = one(at(token, 'ConfidentialTransfer', (a) => low(a['from']) === router), 'transfer out');
  const inT = one(at(token, 'ConfidentialTransfer', (a) => low(a['to']) === router), 'transfer in');
  const t = low((dec[inT]?.args as Rec)['amount']);
  add('token.ConfidentialTransfer(out)', outT);
  add('token.ConfidentialTransfer(in)', inT);
  add('announcer.Announcement', one(at(announcer, 'Announcement'), 'Announcement'));
  if (executor !== null) {
    add('executor.VerifyInput', one(at(executor, 'VerifyInput', (a) => low(a['caller']) === router), 'VerifyInput'));
    const ite = (res: string): number => one(at(executor, 'FheIfThenElse', (a) => low(a['caller']) === token && low(a['result']) === res), 'FheIfThenElse');
    const first = ite(t);
    const second = ite(h);
    add('executor.FheIfThenElse(t)', first);
    add('executor.FheIfThenElse(h)', second);
    add('executor.FheDiv', one(at(executor, 'FheDiv', (a) => low(a['caller']) === router), 'FheDiv'));
    add('executor.FheSub', one(at(executor, 'FheSub', (a) => low(a['caller']) === router), 'FheSub'));
    const zs = [low((dec[first]?.args as Rec)['ifFalse']), low((dec[second]?.args as Rec)['ifFalse'])];
    const zeros = at(executor, 'TrivialEncrypt', (a) => low(a['caller']) === token && a['pt'] === 0n && a['toType'] === 5 && zs.includes(low(a['result'])));
    expect(zeros.length, 'TrivialEncrypt').toBeGreaterThanOrEqual(1);
    for (const pos of zeros) {
      const result = low((dec[pos]?.args as Rec)['result']);
      add(`executor.TrivialEncrypt(z${zs.indexOf(result) === 0 ? '' : "'"})`, pos, zeros.filter((q) => low((dec[q]?.args as Rec)['result']) === result).length > 1);
    }
  }
  return roles;
}

// ---------------------------------------------------------------------------------------------------------------------
// Mutation generation
// ---------------------------------------------------------------------------------------------------------------------

interface Mutation {
  readonly category: string;
  readonly name: string;
  readonly apply: (ev: Ev) => void;
  readonly exempt?: keyof typeof ALLOW;
}

function flipHex(hex: string, byteIdx: number, mask: number): string {
  const at = 2 + byteIdx * 2;
  const b = Number.parseInt(hex.slice(at, at + 2), 16) ^ mask;
  return `${hex.slice(0, at)}${b.toString(16).padStart(2, '0')}${hex.slice(at + 2)}`;
}
const setField = (o: object, key: string, v: unknown): void => {
  (o as Rec)[key] = v;
};
const RANDOM_ADDRESS = `0x${Buffer.from(seededBytes(0x5eed)(20)).toString('hex')}`;
const FLIPS: ReadonlyArray<readonly [string, number]> = [
  ['last^01', 0x01],
  ['first^80', 0x80],
];

/** Both flips (last byte ^ 0x01, first byte ^ 0x80) of a `0x` hex string as `[name, newValue]` pairs. */
function hexFlips(hex: string, byteLen: number): Array<[string, string]> {
  return FLIPS.map(([n, mask]): [string, string] => [n, flipHex(hex, n.startsWith('last') ? byteLen - 1 : 0, mask)]);
}

function logMutations(fx: Fx, view: View, role: Role): Mutation[] {
  const base = fx.p.receipt.logs[role.pos] as unknown as LogRec;
  const cat = `log:${role.name}`;
  const tag = (name: string, extra?: keyof typeof ALLOW): Pick<Mutation, 'category' | 'exempt'> & { name: string } => ({
    category: cat,
    name: `${role.name}@${String(role.pos)}.${name}`,
    ...(extra === undefined ? {} : { exempt: extra }),
  });
  const out: Mutation[] = [];
  const isTe = role.name.startsWith('executor.TrivialEncrypt');
  const isIte = role.name.startsWith('executor.FheIfThenElse');
  const isVerify = role.name === 'executor.VerifyInput';
  const reps: keyof typeof ALLOW | undefined = isTe && role.redundant ? 'trivial-encrypt-repeat' : undefined;
  const mut = (name: string, apply: (l: LogRec, logs: LogRec[], pos: number) => void, extra?: keyof typeof ALLOW): void => {
    out.push({
      ...tag(name, extra ?? reps),
      apply: (ev) => {
        const logs = (ev.receipt as ReceiptRec).logs;
        apply(logs[role.pos] as LogRec, logs, role.pos);
      },
    });
  };
  base.topics.forEach((_t, k) => {
    for (const [n, mask] of FLIPS) mut(`topic${String(k)}.${n}`, (l) => (l.topics[k] = flipHex(l.topics[k] as string, n.startsWith('last') ? 31 : 0, mask)));
  });
  const len = (base.data.length - 2) / 2;
  // data layout of VerifyInput: (inputHandle, userAddress, offset, inputType, result) then len + padded content.
  let proofRange: [number, number] | undefined;
  if (isVerify) {
    const offset = Number(BigInt(`0x${base.data.slice(2 + 64 * 2, 2 + 64 * 3)}`));
    proofRange = [offset, len]; // length word, content and padding of the dynamic `inputProof`
  }
  const seen = new Set<string>();
  const dataFlip = (idx: number, mask: number, why: string): void => {
    const key = `${String(idx)}:${String(mask)}`;
    if (seen.has(key) || idx < 0 || idx >= len) return;
    seen.add(key);
    let extra: keyof typeof ALLOW | undefined;
    if (isIte && idx < 32) extra = 'control-unconstrained';
    if (isVerify && view === 'seller' && proofRange !== undefined && idx >= proofRange[0] && idx < proofRange[1]) extra = 'seller-proof-bytes-unbound';
    mut(`data[${String(idx)}]^${mask.toString(16)}(${why})`, (l) => (l.data = flipHex(l.data, idx, mask)), extra);
  };
  for (let w = 0; w * 32 < len; w++) {
    dataFlip(w * 32, 0x80, `word${String(w)}.first`);
    dataFlip(Math.min(w * 32 + 31, len - 1), 0x01, `word${String(w)}.last`);
  }
  dataFlip(len - 1, 0x01, 'tail');
  dataFlip(len - 1, 0x80, 'tail');
  const pinned = [fx.pins.router, fx.pins.token, fx.pins.announcer, fx.pins.executor, fx.pins.feeRecipient].filter((a): a is string => a !== null);
  for (const other of pinned.filter((a) => a !== base.address.toLowerCase())) mut(`address->pinned:${other.slice(2, 8)}`, (l) => (l.address = other));
  mut('address->random', (l) => (l.address = RANDOM_ADDRESS));
  mut('drop', (_l, logs, pos) => void logs.splice(pos, 1));
  mut('duplicate(new logIndex)', (l, logs) => void logs.push({ ...structuredClone(l), logIndex: 5000 }));
  mut('logIndex->collide', (l, logs, pos) => (l.logIndex = (logs[pos === 0 ? 1 : 0] as LogRec).logIndex));
  for (const [n, mask] of FLIPS) {
    mut(`transactionHash.${n}`, (l) => (l.transactionHash = flipHex(l.transactionHash, n.startsWith('last') ? 31 : 0, mask)));
    mut(`blockHash.${n}`, (l) => (l.blockHash = flipHex(l.blockHash, n.startsWith('last') ? 31 : 0, mask)));
  }
  mut('blockNumber+1', (l) => (l.blockNumber += 1));
  mut('removed=true', (l) => (l.removed = true));
  return out;
}

function txMutations(fx: Fx, view: View): Mutation[] {
  const out: Mutation[] = [];
  const unbound: keyof typeof ALLOW | undefined = view === 'seller' ? 'seller-calldata-unbound' : undefined;
  const m = (name: string, apply: (tx: TxRec) => void, exempt?: keyof typeof ALLOW): void => {
    out.push({
      category: 'tx',
      name,
      apply: (ev) => apply(ev.tx as TxRec),
      ...(exempt === undefined ? {} : { exempt }),
    });
  };
  const others = [fx.pins.token, fx.pins.announcer, fx.p.payer.toLowerCase(), RANDOM_ADDRESS];
  for (const f of ['hash', 'from', 'to'] as const) {
    const bytes = f === 'hash' ? 32 : 20;
    for (const [n, mask] of FLIPS) m(`${f}.${n}`, (tx) => setField(tx, f, flipHex(tx[f] as string, n.startsWith('last') ? bytes - 1 : 0, mask)));
  }
  m('to=null', (tx) => (tx.to = null));
  for (const a of others) m(`to->${a.slice(2, 8)}`, (tx) => (tx.to = a));
  for (const a of [fx.pins.router, ...others].filter((x) => x !== fx.p.payer.toLowerCase())) m(`from->${a.slice(2, 8)}`, (tx) => (tx.from = a));
  m('chainId+1', (tx) => (tx.chainId += 1));
  m('chainId-1', (tx) => (tx.chainId -= 1));
  m('chainId=0', (tx) => (tx.chainId = 0));
  m('chainId=1.5', (tx) => setField(tx, 'chainId', 1.5));
  m('chainId=string', (tx) => setField(tx, 'chainId', String(tx.chainId)));
  // type: only the set {0,1,2} is bound (spec 3.1); values inside the set are not generated.
  for (const v of [3, 4, -1, 99, 1.5, '2', null]) m(`type=${String(v)}`, (tx) => setField(tx, 'type', v));
  // value and input: payer binds both exactly (checkCalldataBinding); the seller view binds neither.
  for (const v of ['1', '00', '0x0', ' 0', '', '1'.repeat(80)]) m(`value=${JSON.stringify(v)}`, (tx) => (tx.value = v), unbound);
  m('value=number', (tx) => setField(tx, 'value', 0), undefined);
  m('value=null', (tx) => setField(tx, 'value', null), undefined);
  const inputLen = (fx.p.tx.input.length - 2) / 2;
  const words = new Set<number>([0, 3, 4]);
  for (let i = 4; i < inputLen; i += 32) {
    words.add(i);
    words.add(Math.min(i + 31, inputLen - 1));
  }
  words.add(inputLen - 1);
  const idxs = view === 'payer' ? [...words] : [0, 4, inputLen - 1];
  for (const idx of idxs) {
    for (const [n, mask] of FLIPS) m(`input[${String(idx)}]^${n}`, (tx) => (tx.input = flipHex(tx.input, idx, mask)), unbound);
  }
  m('input+00', (tx) => (tx.input = `${tx.input}00`), unbound);
  m('input-1byte', (tx) => (tx.input = tx.input.slice(0, -2)), unbound);
  m('input=0x', (tx) => (tx.input = '0x'), unbound);
  m('input=nonhex', (tx) => (tx.input = 'zz'), unbound);
  m('input>8192B', (tx) => (tx.input = `0x${'00'.repeat(8193)}`));
  m('input=null', (tx) => setField(tx, 'input', null));
  m('input=uppercase-prefix', (tx) => (tx.input = `0X${tx.input.slice(2)}`), unbound);
  return out;
}

function receiptMutations(fx: Fx): Mutation[] {
  const out: Mutation[] = [];
  const m = (name: string, apply: (r: ReceiptRec) => void): void => {
    out.push({ category: 'receipt', name, apply: (ev) => apply(ev.receipt as ReceiptRec) });
  };
  for (const f of ['transactionHash', 'blockHash', 'from', 'to'] as const) {
    const bytes = f === 'transactionHash' || f === 'blockHash' ? 32 : 20;
    for (const [n, mask] of FLIPS) m(`${f}.${n}`, (r) => setField(r, f, flipHex(r[f] as string, n.startsWith('last') ? bytes - 1 : 0, mask)));
  }
  m('to=null', (r) => (r.to = null));
  m('to->token', (r) => (r.to = fx.pins.token));
  m('from->random', (r) => (r.from = RANDOM_ADDRESS));
  m('blockNumber+1', (r) => (r.blockNumber += 1));
  m('blockNumber-1', (r) => (r.blockNumber -= 1));
  m('blockNumber=-1', (r) => (r.blockNumber = -1));
  m('blockNumber=string', (r) => setField(r, 'blockNumber', String(r.blockNumber)));
  for (const v of [0, 2, -1, '1', true, null]) m(`status=${String(v)}`, (r) => setField(r, 'status', v));
  m('logs=[]', (r) => (r.logs = []));
  m('logs=null', (r) => setField(r, 'logs', null));
  m('logs=not-array', (r) => setField(r, 'logs', { length: 0 }));
  // Reordering the logs array is not generated: logIndex travels with each log, so the set of logs is unchanged.
  return out;
}

function chainMutations(fx: Fx): Mutation[] {
  const out: Mutation[] = [];
  const m = (name: string, apply: (c: Ev['chain']) => void): void => {
    out.push({ category: 'chain', name, apply: (ev) => apply(ev.chain) });
  };
  const bn = fx.p.receipt.blockNumber;
  // headNumber: anything that leaves fewer than minConfirmations (3) confirmations, or is malformed.
  for (const v of [bn - 1, bn, bn + 1, 0, -1, 1.5, Number.NaN]) m(`headNumber=${String(v)}`, (c) => (c.headNumber = v));
  m('headNumber=string', (c) => setField(c, 'headNumber', String(bn + 2)));
  m('canonical=null', (c) => (c.canonicalHashAtReceiptHeight = null));
  for (const [n, h] of hexFlips(fx.p.receipt.blockHash, 32)) m(`canonical.${n}`, (c) => (c.canonicalHashAtReceiptHeight = h));
  m('canonical=txHash', (c) => (c.canonicalHashAtReceiptHeight = fx.p.tx.hash));
  m('canonical=undefined', (c) => setField(c, 'canonicalHashAtReceiptHeight', undefined));
  // minConfirmations: raising it above the head distance must refuse; lowering it is the caller's own finality policy.
  for (const v of [4, 1000, 0, -1, 1025, 1.5]) m(`minConfirmations=${String(v)}`, (c) => (c.minConfirmations = v));
  out.push({ category: 'chain', name: 'chain=null', apply: (ev) => setField(ev, 'chain', null) });
  return out;
}

function decryptionMutations(fx: Fx, view: View): Mutation[] {
  const out: Mutation[] = [];
  const base = evidence(fx, view).decryptions;
  const vals = base.map((d) => (d.value as SecretAmount).reveal((v) => v));
  const m = (name: string, apply: (ds: DecRec[]) => void, exempt?: keyof typeof ALLOW): void => {
    out.push({ category: 'decryption', name, apply: (ev) => apply(ev.decryptions), ...(exempt === undefined ? {} : { exempt }) });
  };
  base.forEach((_d, i) => {
    const slot = view === 'payer' ? (i === 0 ? 't' : 'h') : 'h';
    for (const [n, h] of hexFlips(base[i]?.handle as string, 32)) m(`${slot}.handle.${n}`, (ds) => ((ds[i] as DecRec).handle = h));
    for (const [n, a] of hexFlips(base[i]?.contractAddress as string, 20)) m(`${slot}.contractAddress.${n}`, (ds) => ((ds[i] as DecRec).contractAddress = a));
    m(`${slot}.contractAddress->router`, (ds) => ((ds[i] as DecRec).contractAddress = fx.pins.router));
    m(`${slot}.contractAddress->random`, (ds) => ((ds[i] as DecRec).contractAddress = RANDOM_ADDRESS));
    const v = vals[i] as bigint;
    if (v + 1n <= UINT64_MAX) {
      m(`${slot}.value+1`, (ds) => ((ds[i] as DecRec).value = secret(v + 1n)), view === 'seller' ? 'seller-overpay' : undefined);
    }
    if (v >= 1n) m(`${slot}.value-1`, (ds) => ((ds[i] as DecRec).value = secret(v - 1n)));
    m(`${slot}.value=0`, (ds) => ((ds[i] as DecRec).value = secret(0n)));
    m(`${slot}.value=bigint(not SecretAmount)`, (ds) => ((ds[i] as DecRec).value = v));
    m(`${slot}.value=disposed`, (ds) => {
      const s = secret(v);
      s.dispose();
      (ds[i] as DecRec).value = s;
    });
    m(`${slot}.source=other`, (ds) => ((ds[i] as DecRec).source = 'rpc'));
    m(`${slot}.extra-key`, (ds) => setField(ds[i] as DecRec, 'extra', 1));
    m(`${slot}.remove`, (ds) => void ds.splice(i, 1));
  });
  if (view === 'payer') {
    m(
      'swap handles (values stay)',
      (ds) => {
        const [a, b] = [(ds[0] as DecRec).handle, (ds[1] as DecRec).handle];
        (ds[0] as DecRec).handle = b;
        (ds[1] as DecRec).handle = a;
      },
      fx.values.t === fx.values.hPayer ? 'equal-values-swap' : undefined,
    );
    m('both handles = h', (ds) => ((ds[0] as DecRec).handle = (ds[1] as DecRec).handle));
    m('both handles = t', (ds) => ((ds[1] as DecRec).handle = (ds[0] as DecRec).handle));
  } else {
    m('h handle -> t handle', (ds) => ((ds[0] as DecRec).handle = fx.p.handles.transferred));
    m('add payer t decryption', (ds) => void ds.push({ handle: fx.p.handles.transferred, contractAddress: fx.pins.token, value: secret(fx.values.t), source: 'user-decrypt' }));
  }
  m('duplicate first decryption', (ds) => void ds.push({ ...(structuredClone({ ...(ds[0] as DecRec), value: null }) as DecRec), value: secret(vals[0] as bigint) }));
  m('three decryptions', (ds) => {
    for (let k = 0; k < 2; k++) ds.push({ handle: `0x${'ab'.repeat(32)}`, contractAddress: fx.pins.token, value: secret(1n), source: 'user-decrypt' });
  });
  out.push({ category: 'decryption', name: 'decryptions=not-array', apply: (ev) => setField(ev, 'decryptions', null) });
  return out;
}

function proofMutations(fx: Fx): Mutation[] {
  const out: Mutation[] = [];
  const proof = fx.proof;
  const s = proof[1] as number;
  const handlesEnd = 2 + 32;
  const sigsEnd = handlesEnd + 65 * s;
  // section boundaries: count, signature count, handle (first, version-byte index 21, type 30, last), each signature
  // (r first, r last, s first, s last, v), extra data byte.
  const idxs = new Set<number>([0, 1, 2, 2 + 21, 2 + 22, 2 + 29, 2 + 30, 2 + 31, handlesEnd - 1]);
  for (let k = 0; k < s; k++) {
    const o = handlesEnd + 65 * k;
    for (const d of [0, 31, 32, 63, 64]) idxs.add(o + d);
  }
  idxs.add(sigsEnd);
  const inInput = (input: string, proofHex: string): number => input.indexOf(proofHex.slice(2));
  for (const idx of idxs) {
    for (const [n, mask] of FLIPS) {
      out.push({
        category: 'proofBytes',
        name: `proof[${String(idx)}]^${n}`,
        apply: (ev) => {
          (ev.proofBytes as Uint8Array)[idx] = (ev.proofBytes as Uint8Array)[idx]! ^ mask;
        },
      });
      // consistent edit of the proof inside the calldata AND the proof bytes: only the statement digest can catch it
      out.push({
        category: 'proof+calldata',
        name: `proof[${String(idx)}]^${n} (both)`,
        apply: (ev) => {
          const tx = ev.tx as TxRec;
          const pos = inInput(tx.input, fx.p.inputProof);
          const flipped = flipHex(fx.p.inputProof, idx, mask);
          tx.input = `${tx.input.slice(0, pos)}${flipped.slice(2)}${tx.input.slice(pos + (flipped.length - 2))}`;
          (ev.proofBytes as Uint8Array)[idx] = (ev.proofBytes as Uint8Array)[idx]! ^ mask;
        },
      });
    }
  }
  out.push({ category: 'proofBytes', name: 'proof truncated by 1', apply: (ev) => (ev.proofBytes = (ev.proofBytes as Uint8Array).slice(0, -1)) });
  out.push({ category: 'proofBytes', name: 'proof +0x00', apply: (ev) => (ev.proofBytes = Uint8Array.from([...(ev.proofBytes as Uint8Array), 0])) });
  out.push({ category: 'proofBytes', name: 'proof empty', apply: (ev) => (ev.proofBytes = new Uint8Array(0)) });
  out.push({ category: 'proofBytes', name: 'proof absent', apply: (ev) => void delete ev.proofBytes });
  out.push({ category: 'proofBytes', name: 'proof not bytes', apply: (ev) => setField(ev, 'proofBytes', 'abcd') });
  out.push({ category: 'proofBytes', name: 'proof 4097 bytes', apply: (ev) => (ev.proofBytes = new Uint8Array(4097)) });
  return out;
}

function shapeMutations(): Mutation[] {
  const out: Mutation[] = [];
  const m = (name: string, apply: (ev: Ev) => void): void => {
    out.push({ category: 'shape', name, apply });
  };
  m('tx=null', (ev) => (ev.tx = null));
  m('receipt=null', (ev) => (ev.receipt = null));
  m('tx extra key', (ev) => setField(ev.tx as TxRec, 'nonce', 1));
  m('tx missing key (type)', (ev) => void delete (ev.tx as Partial<TxRec>).type);
  m('receipt extra key', (ev) => setField(ev.receipt as ReceiptRec, 'extra', 1));
  m('receipt missing key (status)', (ev) => void delete (ev.receipt as Partial<ReceiptRec>).status);
  m('chain extra key', (ev) => setField(ev.chain, 'extra', 1));
  m('evidence extra key', (ev) => setField(ev, 'extra', 1));
  m('evidence missing key (decryptions)', (ev) => void delete (ev as Partial<Ev>).decryptions);
  m('log extra key', (ev) => setField((ev.receipt as ReceiptRec).logs[0] as LogRec, 'extra', 1));
  m('log missing key (data)', (ev) => void delete (((ev.receipt as ReceiptRec).logs[0]) as Partial<LogRec>).data);
  m('log topics=5', (ev) => ((ev.receipt as ReceiptRec).logs[0] as LogRec).topics.push(`0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`, `0x${'00'.repeat(32)}`));
  m('log data odd hex', (ev) => (((ev.receipt as ReceiptRec).logs[0]) as LogRec).data = '0xabc');
  m('log data >4096B', (ev) => (((ev.receipt as ReceiptRec).logs[0]) as LogRec).data = `0x${'00'.repeat(4097)}`);
  m('1025 logs', (ev) => {
    const r = ev.receipt as ReceiptRec;
    for (let i = 0; r.logs.length < 1025; i++) r.logs.push({ ...structuredClone(r.logs[0] as LogRec), address: RANDOM_ADDRESS, logIndex: 7000 + i, topics: [`0x${'11'.repeat(32)}`], data: '0x' });
  });
  out.push({ category: 'shape', name: 'evidence=null', apply: () => undefined });
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------------------------------------------------

const totals = { mutations: 0, rejected: 0, acceptedAllowed: 0, exemptRejected: 0, controls: 0 };
const byCategory = new Map<string, number>();
const byView = new Map<string, number>();
const reasons = new Map<string, number>();
const acceptedAllowed = new Map<string, number>();
const t0 = Date.now();
const violations: string[] = [];
const bump = (m: Map<string, number>, k: string): void => void m.set(k, (m.get(k) ?? 0) + 1);

async function run(fx: Fx, view: View, m: Mutation): Promise<void> {
  const ev = evidence(fx, view);
  let verdict: SettlementVerdict | undefined;
  let threw: string | undefined;
  try {
    if (m.name === 'evidence=null') {
      verdict = await judge(fx, view, null);
    } else {
      m.apply(ev);
      verdict = await judge(fx, view, ev);
    }
  } catch (e) {
    threw = (e as { code?: string }).code ?? 'other';
  }
  totals.mutations++;
  bump(byCategory, m.category.split(':')[0] as string);
  bump(byView, view);
  const where = `${fx.label}/${view}/${m.category}/${m.name}`;
  if (threw !== undefined || verdict === undefined) {
    violations.push(`THREW(${String(threw)}): ${where}`);
    return;
  }
  const v = verdict;
  bump(reasons, `${v.state}:${v.reason}`);
  if (v.state === 'verified') {
    if (m.exempt === undefined) violations.push(`ACCEPTED without allow-list entry: ${where}`);
    totals.acceptedAllowed++;
    bump(acceptedAllowed, `${view}:${m.exempt as string}`);
  } else {
    totals.rejected++;
    if (m.exempt !== undefined) totals.exemptRejected++;
  }
}

function printSummary(): void {
  const fmt = (m: Map<string, number>): string =>
    [...m.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, n]) => `${k}=${String(n)}`)
      .join(' ');
  console.log(
    [
      `mutation-matrix: ${String(totals.mutations)} mutations over ${String(totals.controls)} (fixture x view) controls in ${String(Date.now() - t0)} ms`,
      `  rejected=${String(totals.rejected)} accepted(allow-listed)=${String(totals.acceptedAllowed)} exempt-but-rejected=${String(totals.exemptRejected)}`,
      `  per category: ${fmt(byCategory)}`,
      `  per view: ${fmt(byView)}`,
      `  accepted by allow-list entry: ${fmt(acceptedAllowed)}`,
      `  verdict histogram (state:reason): ${fmt(reasons)}`,
    ].join('\n'),
  );
}

// The last test aggregates what the per-fixture tests recorded, so this suite keeps its declared order even under
// --sequence.shuffle (an aggregate that ran first saw nothing and failed).
describe('bound-field mutation matrix: every mutated verdict is not verified (mock trust only)', { shuffle: false }, () => {
  for (const label of LABELS) {
    for (const view of ['payer', 'seller'] as const) {
      it(`${label} / ${view}: control verified, all mutations refused`, async () => {
        const fx = buildFx(label);
        const control = await judge(fx, view, evidence(fx, view));
        expect(control).toMatchObject({ state: 'verified', reason: 'delivered' });
        totals.controls++;
        const roles = findRoles(fx);
        expect(roles.length).toBeGreaterThanOrEqual(10);
        const mutations: Mutation[] = [
          ...roles.flatMap((r) => logMutations(fx, view, r)),
          ...txMutations(fx, view),
          ...receiptMutations(fx),
          ...chainMutations(fx),
          ...decryptionMutations(fx, view),
          ...(view === 'payer' ? proofMutations(fx) : []),
          ...shapeMutations(),
        ];
        // names must be unique per category so a failure points at exactly one mutation
        const names = new Set(mutations.map((m) => `${m.category}/${m.name}`));
        expect(names.size).toBe(mutations.length);
        const before = violations.length;
        for (const m of mutations) await run(fx, view, m);
        expect(violations.slice(before)).toEqual([]);
        // the pristine fixture is still accepted afterwards (no state leaks between mutations)
        expect((await judge(fx, view, evidence(fx, view))).state).toBe('verified');
      }, 120_000);
    }
  }

  it('every allow-list entry is used by at least one accepted mutation or documented as a rejected exemption', () => {
    // An entry no mutation ever exercises is dead weight and must be deleted from ALLOW.
    for (const id of Object.keys(ALLOW)) {
      const hits = [...acceptedAllowed.keys()].filter((k) => k.endsWith(`:${id}`)).length;
      expect(hits, `ALLOW entry ${id} was never exercised by an accepted mutation`).toBeGreaterThan(0);
    }
    printSummary();
    expect(totals.mutations).toBeGreaterThan(3000);
    for (const c of ['log', 'tx', 'receipt', 'chain', 'decryption', 'proofBytes', 'proof+calldata', 'shape']) expect(byCategory.get(c) ?? 0, c).toBeGreaterThan(0);
  });
});
