import { describe, expect, it } from 'vitest';
import { decodeEventLog, encodeAbiParameters, encodeEventTopics, encodeFunctionData, parseAbi, sha256, type Abi, type AbiEvent, type Hex } from 'viem';
import { ROUTER_ABI, TOKEN_ABI, UINT64_MAX } from '../../../abi.js';
import { seededBytes } from '../fixtures.testutil.js';
import { SecretAmount } from '../secret.js';
import { ct1Payment, ct1Pins, deploymentIndexOf, hexBytes, type Ct1FixturePayment } from './ct1-fixture.testutil.js';
import { verifyPayerEvidence, verifySellerEvidence } from './evidence.js';
import { protocolFixedTerms } from './fee-terms.js';
import { LIMITS } from './model.js';
import type {
  AuthorizedAmounts,
  ChainView,
  PayerSettlementStatementV1,
  ReceiptLogView,
  ReceiptView,
  SellerExpectationV1,
  SettlementPinsV1,
  SettlementReason,
  SettlementVerdict,
  TxView,
} from './model.js';
import { buildSellerExpectation, decodePayerStatement, lockPayerStatement } from './statement.js';

type Label = Ct1FixturePayment['label'];
type Mut<T> = { -readonly [K in keyof T]: T[K] };
type MLog = Omit<Mut<ReceiptLogView>, 'topics'> & { topics: string[] };
interface Ev {
  tx: Mut<TxView> | null;
  receipt: (Omit<Mut<ReceiptView>, 'logs'> & { logs: MLog[] }) | null;
  chain: Mut<ChainView>;
  decryptions: Array<{ handle: string; contractAddress: string; value: unknown; source: string }>;
  proofBytes?: Uint8Array;
}
export const LABELS: Label[] = [
  'seller-pays-1e6',
  'payer-pays-net-1e6',
  'fee-boundary-400',
  'zero-fee-399',
  'silent-zero-insufficient',
  'second-payer',
  'other-router-token',
];
const sha = (n: string): string => `sha256:${n.repeat(64)}`;
const RECORD_ID = '00112233445566778899aabbccddeeff';
const UINT64_OK = { min: 0n, max: UINT64_MAX };
const secret = (v: bigint): SecretAmount => SecretAmount.from(v, UINT64_OK);

/** Everything one fixture payment needs, built fresh (statements, amounts and SecretAmounts are single-use friendly). */
export interface Case {
  readonly label: Label;
  readonly p: Ct1FixturePayment;
  readonly pins: SettlementPinsV1;
  readonly statement: PayerSettlementStatementV1;
  readonly amounts: AuthorizedAmounts;
  readonly expectation: SellerExpectationV1;
  readonly expectedNet: bigint;
  readonly t: string;
  readonly h: string;
  /** Fresh evidence; `view` selects decryptions (payer: t,h; seller: h) and proof bytes (payer only). */
  readonly evidence: (view: 'payer' | 'seller') => Ev;
  readonly payer: (ev: unknown, opts?: { minPinBlock?: number }) => Promise<SettlementVerdict>;
  readonly seller: (ev: unknown, net?: SecretAmount) => Promise<SettlementVerdict>;
}

export function buildCase(label: Label, over: { pins?: SettlementPinsV1; proof?: Uint8Array } = {}): Case {
  const p = ct1Payment(label);
  const pins = over.pins ?? ct1Pins(deploymentIndexOf(label));
  const payerPays = label === 'payer-pays-net-1e6';
  const deadline = BigInt(p.deadline);
  const feePolicy = payerPays ? 'payer_pays' : 'seller_pays';
  const terms = protocolFixedTerms(feePolicy);
  const proof = over.proof ?? hexBytes(p.inputProof);
  const locked = lockPayerStatement({
    invoiceDigest: sha('1'),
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
    inputProof: hexBytes(p.inputProof),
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
  // Lock over the real proof (the lock parses it); a test-supplied proof only changes the bound digest.
  const { amounts } = locked;
  const statement =
    over.proof === undefined
      ? locked.statement
      : decodePayerStatement({ ...locked.statement, inputProofDigest: `sha256:${sha256(over.proof).slice(2)}` });
  const { expectation } = buildSellerExpectation({
    pins,
    invoiceDigest: sha('1'),
    stealth: p.stealth,
    ephemeralPubKey: p.ephemeralPubKey,
    viewTag: p.viewTag,
    feeTerms: terms,
  });
  const gross = BigInt(p.gross);
  const expectedNet = payerPays ? 1_000_000n : gross - gross / 400n;
  const tx = (): Mut<TxView> => {
    const { nonce: _nonce, ...rest } = p.tx;
    void _nonce;
    return structuredClone(rest);
  };
  const evidence = (view: 'payer' | 'seller'): Ev => ({
    tx: tx(),
    receipt: structuredClone(p.receipt) as unknown as NonNullable<Ev['receipt']>,
    chain: { headNumber: p.receipt.blockNumber + 2, canonicalHashAtReceiptHeight: p.receipt.blockHash, minConfirmations: 3 },
    decryptions:
      view === 'payer'
        ? [
            { handle: p.handles.transferred, contractAddress: pins.token, value: secret(BigInt(p.decrypted.payerTransferred)), source: 'user-decrypt' },
            { handle: p.handles.netSent, contractAddress: pins.token, value: secret(BigInt(p.decrypted.payerNetSent)), source: 'user-decrypt' },
          ]
        : [{ handle: p.handles.netSent, contractAddress: pins.token, value: secret(BigInt(p.decrypted.stealthNetSent)), source: 'user-decrypt' }],
    ...(view === 'payer' ? { proofBytes: new Uint8Array(proof) } : {}),
  });
  return {
    label,
    p,
    pins,
    statement,
    amounts,
    expectation,
    expectedNet,
    t: p.handles.transferred,
    h: p.handles.netSent,
    evidence,
    payer: (ev, opts) => verifyPayerEvidence(statement, amounts, ev, pins, opts),
    seller: (ev, net) => verifySellerEvidence(expectation, net ?? secret(expectedNet), ev, pins),
  };
}

/** No verdict may carry an address, handle, hash or amount-like value. */
export function expectNoLeak(v: SettlementVerdict): void {
  const text = JSON.stringify(v);
  expect(text).not.toMatch(/0x[0-9a-fA-F]{40}/);
  expect(text).not.toMatch(/0x[0-9a-fA-F]{64}/);
  expect(Object.isFrozen(v) && Object.isFrozen(v.checks)).toBe(true);
  expect(v.trust).toBe('trust-based');
}

// ---- log editing helpers (decode, change one argument, re-encode canonically) ----
const ALL_ABI: Abi = [
  ...parseAbi([
    'event FheDiv(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
    'event FheSub(address indexed caller, bytes32 lhs, bytes32 rhs, bytes1 scalarByte, bytes32 result)',
    'event FheIfThenElse(address indexed caller, bytes32 control, bytes32 ifTrue, bytes32 ifFalse, bytes32 result)',
    'event TrivialEncrypt(address indexed caller, uint256 pt, uint8 toType, bytes32 result)',
    'event VerifyInput(address indexed caller, bytes32 inputHandle, address userAddress, bytes inputProof, uint8 inputType, bytes32 result)',
    'event Announcement(uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata)',
  ]),
  ...ROUTER_ABI,
  ...TOKEN_ABI,
];
type Args = Record<string, unknown>;
interface Found {
  readonly i: number;
  readonly name: string;
  readonly args: Args;
}
const decodeLog = (l: MLog): { name: string; args: Args } | null => {
  try {
    const d = decodeEventLog({ abi: ALL_ABI, topics: l.topics as [Hex, ...Hex[]], data: l.data as Hex, strict: true });
    return { name: String(d.eventName), args: { ...((d.args ?? {}) as Args) } };
  } catch {
    return null;
  }
};
const logs = (ev: Ev): MLog[] => (ev.receipt as NonNullable<Ev['receipt']>).logs;
/** Logs of event `name` whose arguments satisfy `where` (lowercase comparison of strings). */
function find(ev: Ev, name: string, where: Args = {}): Found[] {
  const out: Found[] = [];
  logs(ev).forEach((l, i) => {
    const d = decodeLog(l);
    if (d === null || d.name !== name) return;
    const ok = Object.entries(where).every(([k, v]) => String(d.args[k]).toLowerCase() === String(v).toLowerCase());
    if (ok) out.push({ i, name, args: d.args });
  });
  return out;
}
function one(ev: Ev, name: string, where: Args = {}): Found {
  const f = find(ev, name, where);
  expect(f.length, `${name} ${JSON.stringify(where, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}`).toBe(1);
  return f[0] as Found;
}
function encodeLog(l: MLog, name: string, args: Args): void {
  const item = (ALL_ABI as readonly AbiEvent[]).find((x) => x.type === 'event' && x.name === name) as AbiEvent;
  const plain = item.inputs.filter((p) => !('indexed' in p && p.indexed === true));
  l.topics = encodeEventTopics({ abi: [item], eventName: name, args }) as string[];
  l.data = plain.length === 0 ? '0x' : encodeAbiParameters(plain, plain.map((p) => args[p.name ?? '']));
}
/** Rewrites one log's arguments through `fn` and re-encodes it canonically. */
function edit(ev: Ev, f: Found, fn: (a: Args) => void): void {
  const args = { ...f.args };
  fn(args);
  encodeLog(logs(ev)[f.i] as MLog, f.name, args);
}
const at = (ev: Ev, i: number): MLog => logs(ev)[i] as MLog;
const drop = (ev: Ev, f: Found): void => void logs(ev).splice(f.i, 1);
function dup(ev: Ev, f: Found, fn: (a: Args) => void = () => undefined): void {
  const copy = structuredClone(logs(ev)[f.i] as MLog);
  copy.logIndex = Math.max(...logs(ev).map((l) => l.logIndex)) + 1;
  logs(ev).splice(f.i + 1, 0, copy);
  if (Object.keys(f.args).length > 0) fn(f.args);
  edit(ev, { ...f, i: f.i + 1 }, fn);
}
const flipHex = (s: string, at: number): string => `${s.slice(0, at)}${s[at] === '0' ? '1' : '0'}${s.slice(at + 1)}`;

type Mutation = (ev: Ev, c: Case, view: 'payer' | 'seller') => void;
const word = (n: number): string => `0x${n.toString(16).padStart(64, '0')}`;

type View = 'payer' | 'seller';
const BASE: Label = 'seller-pays-1e6';
const judge = (c: Case, view: View, ev: unknown): Promise<SettlementVerdict> => (view === 'payer' ? c.payer(ev) : c.seller(ev));
interface Spec {
  readonly name: string;
  readonly mutate: Mutation;
  /** One reason for both views, or a per-view map (only the listed views run). */
  readonly reason: SettlementReason | Partial<Record<View, SettlementReason>>;
  readonly checks?: Partial<SettlementVerdict['checks']>;
  /** Check expectations that only apply to the payer view. */
  readonly payerChecks?: Partial<SettlementVerdict['checks']>;
  readonly label?: Label;
}

/** Decisive control: the unmodified evidence is verified first, then exactly one thing changes. */
function run(specs: readonly Spec[]): void {
  for (const spec of specs) {
    const views = (typeof spec.reason === 'string' ? ['payer', 'seller'] : Object.keys(spec.reason)) as View[];
    for (const view of views) {
      it(`${spec.name} [${view}]`, async () => {
        const c = buildCase(spec.label ?? BASE);
        const control = await judge(c, view, c.evidence(view));
        expect(control).toMatchObject({ state: 'verified', reason: 'delivered' });
        const ev = c.evidence(view);
        spec.mutate(ev, c, view);
        const v = await judge(c, view, ev);
        const want = typeof spec.reason === 'string' ? spec.reason : (spec.reason[view] as SettlementReason);
        expect(v.reason).toBe(want);
        expect(v.state).toBe(want === 'delivered' ? 'verified' : want === 'reverted' ? 'reverted' : 'unknown');
        if (spec.checks !== undefined) expect(v.checks).toMatchObject(spec.checks);
        if (spec.payerChecks !== undefined && view === 'payer') expect(v.checks).toMatchObject(spec.payerChecks);
        expectNoLeak(v);
      });
    }
  }
}

const secretOf = (v: bigint): SecretAmount => SecretAmount.from(v, { min: 0n, max: UINT64_MAX });
const valueOf = (s: unknown): bigint => (s as SecretAmount).reveal((v) => v);
const decFor = (ev: Ev, handle: string): Ev['decryptions'][number] => ev.decryptions.find((d) => d.handle === handle) as Ev['decryptions'][number];

describe('drop each required log', () => {
  run([
    { name: 'router ConfidentialPayment', mutate: (ev) => drop(ev, one(ev, 'ConfidentialPayment')), reason: 'unverified-source', checks: { receipt: 'failed' } },
    { name: 'token transfer router->stealth', mutate: (ev, c) => drop(ev, one(ev, 'ConfidentialTransfer', { from: c.pins.router })), reason: 'ambiguous-logs', checks: { receipt: 'failed' } },
    { name: 'token transfer payer->router', mutate: (ev, c) => drop(ev, one(ev, 'ConfidentialTransfer', { to: c.pins.router })), reason: 'ambiguous-logs', checks: { receipt: 'failed' } },
    { name: 'announcement', mutate: (ev) => drop(ev, one(ev, 'Announcement')), reason: 'ambiguous-logs', checks: { announcement: 'failed' } },
    { name: 'VerifyInput', mutate: (ev) => drop(ev, one(ev, 'VerifyInput')), reason: 'ambiguous-logs', checks: { symbolic: 'failed', receipt: 'ok', announcement: 'ok' } },
    { name: 'IfThenElse producing t', mutate: (ev, c) => drop(ev, one(ev, 'FheIfThenElse', { result: c.t })), reason: 'ambiguous-logs', checks: { symbolic: 'failed' } },
    { name: 'IfThenElse producing h', mutate: (ev, c) => drop(ev, one(ev, 'FheIfThenElse', { result: c.h })), reason: 'ambiguous-logs', checks: { symbolic: 'failed' } },
    { name: 'FheDiv by 400', mutate: (ev) => drop(ev, one(ev, 'FheDiv')), reason: 'ambiguous-logs', checks: { symbolic: 'failed' } },
    { name: 'router FheSub', mutate: (ev, c) => drop(ev, one(ev, 'FheSub', { caller: c.pins.router })), reason: 'ambiguous-logs', checks: { symbolic: 'failed' } },
    { name: 'every TrivialEncrypt (no zero handle)', mutate: (ev) => find(ev, 'TrivialEncrypt').reverse().forEach((f) => drop(ev, f)), reason: 'binding-mismatch', checks: { symbolic: 'failed' } },
  ]);
});

describe('duplicate each required log under a fresh logIndex', () => {
  run([
    { name: 'router ConfidentialPayment', mutate: (ev) => dup(ev, one(ev, 'ConfidentialPayment')), reason: 'ambiguous-logs' },
    { name: 'token transfer router->stealth', mutate: (ev, c) => dup(ev, one(ev, 'ConfidentialTransfer', { from: c.pins.router })), reason: 'ambiguous-logs' },
    { name: 'token transfer payer->router', mutate: (ev, c) => dup(ev, one(ev, 'ConfidentialTransfer', { to: c.pins.router })), reason: 'ambiguous-logs' },
    { name: 'announcement', mutate: (ev) => dup(ev, one(ev, 'Announcement')), reason: 'ambiguous-logs', checks: { announcement: 'failed' } },
    { name: 'VerifyInput', mutate: (ev) => dup(ev, one(ev, 'VerifyInput')), reason: 'ambiguous-logs', checks: { symbolic: 'failed' } },
    { name: 'IfThenElse producing t', mutate: (ev, c) => dup(ev, one(ev, 'FheIfThenElse', { result: c.t })), reason: 'ambiguous-logs' },
    { name: 'IfThenElse producing h', mutate: (ev, c) => dup(ev, one(ev, 'FheIfThenElse', { result: c.h })), reason: 'ambiguous-logs' },
    { name: 'FheDiv', mutate: (ev) => dup(ev, one(ev, 'FheDiv')), reason: 'ambiguous-logs' },
    { name: 'extra router FheDiv with other operands', mutate: (ev) => dup(ev, one(ev, 'FheDiv'), (a) => (a['result'] = word(9))), reason: 'ambiguous-logs' },
    { name: 'router FheSub', mutate: (ev, c) => dup(ev, one(ev, 'FheSub', { caller: c.pins.router })), reason: 'ambiguous-logs' },
    { name: 'TrivialEncrypt (repeats share a handle: still verified)', mutate: (ev) => dup(ev, find(ev, 'TrivialEncrypt')[0] as Found), reason: 'delivered' },
    { name: 'extra FheDiv by another caller is ignored', mutate: (ev, c) => dup(ev, one(ev, 'FheDiv'), (a) => (a['caller'] = c.pins.token)), reason: 'delivered' },
  ]);
});

describe('log order, removal flag and receipt consistency', () => {
  run([
    { name: 'reversed log order is still verified', mutate: (ev) => { logs(ev).reverse(); }, reason: 'delivered' },
    { name: 'removed:true on one log', mutate: (ev) => { at(ev, 3).removed = true; }, reason: 'ambiguous-logs', checks: { receipt: 'failed' } },
    { name: 'removed:false on every log is fine', mutate: (ev) => logs(ev).forEach((l) => (l.removed = false)), reason: 'delivered' },
    { name: 'removed is not a boolean', mutate: (ev) => { (at(ev, 0) as unknown as Record<string, unknown>)['removed'] = 'no'; }, reason: 'ambiguous-logs' },
    { name: 'one log with another blockHash', mutate: (ev) => { at(ev, 5).blockHash = word(5); }, reason: 'ambiguous-logs' },
    { name: 'one log with another transactionHash', mutate: (ev) => { at(ev, 5).transactionHash = word(5); }, reason: 'ambiguous-logs' },
    { name: 'one log with another blockNumber', mutate: (ev) => { at(ev, 5).blockNumber += 1; }, reason: 'ambiguous-logs' },
    { name: 'a repeated logIndex', mutate: (ev) => { at(ev, 7).logIndex = at(ev, 6).logIndex; }, reason: 'ambiguous-logs' },
    {
      name: 'logs of deployment 1 inside a deployment-0 receipt',
      mutate: (ev) => {
        const other = ct1Payment('other-router-token').receipt;
        ev.receipt!.logs = structuredClone(other.logs).map((l) => ({ ...l, topics: [...l.topics], transactionHash: ev.receipt!.transactionHash, blockHash: ev.receipt!.blockHash, blockNumber: ev.receipt!.blockNumber }));
      },
      reason: 'unverified-source',
    },
    {
      name: 'transaction and receipt of deployment 1 judged with deployment-0 pins',
      mutate: (ev) => {
        const other = ct1Payment('other-router-token');
        const { nonce: _n, ...tx } = other.tx;
        void _n;
        ev.tx = tx;
        ev.receipt = structuredClone(other.receipt) as unknown as Ev['receipt'];
        ev.chain = { headNumber: other.receipt.blockNumber + 2, canonicalHashAtReceiptHeight: other.receipt.blockHash, minConfirmations: 3 };
      },
      reason: 'binding-mismatch',
      checks: { receipt: 'failed' },
    },
    {
      name: 'a copy of VerifyInput at an unpinned address is ignored',
      mutate: (ev) => {
        const f = one(ev, 'VerifyInput');
        dup(ev, f);
        at(ev, f.i + 1).address = `0x${'42'.repeat(20)}`;
      },
      reason: 'delivered',
    },
    {
      name: 'garbage at unpinned addresses and unknown topics at pinned addresses is ignored',
      mutate: (ev, c) => {
        const base = logs(ev).length;
        const mk = (address: string, topics: string[], data: string, n: number): MLog => ({
          address,
          topics,
          data,
          logIndex: 1000 + base + n,
          transactionHash: ev.receipt!.transactionHash,
          blockHash: ev.receipt!.blockHash,
          blockNumber: ev.receipt!.blockNumber,
        });
        const known = (logs(ev)[logs(ev).length - 1] as MLog).topics[0] as string;
        logs(ev).push(
          mk(`0x${'ab'.repeat(20)}`, [known, word(1), word(2)], '0xdeadbeef', 1),
          mk(`0x${'cd'.repeat(20)}`, [], '0x', 2),
          mk(c.pins.token, [word(77)], '0x1234', 3),
          mk(c.pins.router, [word(78), word(1), word(2), word(3)], `0x${'ff'.repeat(300)}`, 4),
          mk(c.pins.announcer, [], '0x', 5),
        );
      },
      reason: 'delivered',
    },
  ]);
});

describe('executor op graph (V-SYM)', () => {
  run([
    { name: 'second IfThenElse ifTrue repointed (n -> t link broken)', mutate: (ev, c) => edit(ev, one(ev, 'FheIfThenElse', { result: c.h }), (a) => (a['ifTrue'] = c.t)), reason: 'binding-mismatch', checks: { symbolic: 'failed' } },
    { name: 'first IfThenElse ifTrue repointed (a -> t link broken)', mutate: (ev, c) => edit(ev, one(ev, 'FheIfThenElse', { result: c.t }), (a) => (a['ifTrue'] = word(7))), reason: 'binding-mismatch', checks: { symbolic: 'failed' } },
    { name: 'FheDiv divisor 401', mutate: (ev) => edit(ev, one(ev, 'FheDiv'), (a) => (a['rhs'] = word(401))), reason: 'binding-mismatch' },
    { name: 'FheDiv scalarByte 0x00', mutate: (ev) => edit(ev, one(ev, 'FheDiv'), (a) => (a['scalarByte'] = '0x00')), reason: 'binding-mismatch' },
    { name: 'FheDiv over another lhs', mutate: (ev, c) => edit(ev, one(ev, 'FheDiv'), (a) => (a['lhs'] = c.h)), reason: 'binding-mismatch' },
    { name: 'FheSub operands swapped', mutate: (ev, c) => edit(ev, one(ev, 'FheSub', { caller: c.pins.router }), (a) => ([a['lhs'], a['rhs']] = [a['rhs'], a['lhs']])), reason: 'binding-mismatch' },
    { name: 'FheSub scalarByte 0x01', mutate: (ev, c) => edit(ev, one(ev, 'FheSub', { caller: c.pins.router }), (a) => (a['scalarByte'] = '0x01')), reason: 'binding-mismatch' },
    { name: 'n equals f', mutate: (ev, c) => {
      const div = one(ev, 'FheDiv');
      edit(ev, one(ev, 'FheSub', { caller: c.pins.router }), (a) => (a['result'] = div.args['result']));
      edit(ev, one(ev, 'FheIfThenElse', { result: c.h }), (a) => (a['ifTrue'] = div.args['result']));
    }, reason: 'binding-mismatch' },
    { name: 'f is not a computed handle', mutate: (ev, c) => {
      edit(ev, one(ev, 'FheDiv'), (a) => (a['result'] = word(5)));
      edit(ev, one(ev, 'FheSub', { caller: c.pins.router }), (a) => (a['rhs'] = word(5)));
    }, reason: 'binding-mismatch' },
    { name: 'VerifyInput userAddress changed', mutate: (ev) => edit(ev, one(ev, 'VerifyInput'), (a) => (a['userAddress'] = `0x${'99'.repeat(20)}`)), reason: 'binding-mismatch', checks: { symbolic: 'failed' } },
    { name: 'VerifyInput inputType 4', mutate: (ev) => edit(ev, one(ev, 'VerifyInput'), (a) => (a['inputType'] = 4)), reason: 'binding-mismatch' },
    { name: 'VerifyInput result differs from its input handle', mutate: (ev) => edit(ev, one(ev, 'VerifyInput'), (a) => (a['result'] = word(3))), reason: 'binding-mismatch' },
    { name: 'VerifyInput of another input handle', mutate: (ev, c) => {
      const other = ct1Payment('second-payer').amountHandle;
      edit(ev, one(ev, 'VerifyInput'), (a) => ((a['inputHandle'] = other), (a['result'] = other)));
      void c;
    }, reason: 'binding-mismatch' },
    { name: 'VerifyInput inputProof changed (payer binds its digest)', mutate: (ev) => edit(ev, one(ev, 'VerifyInput'), (a) => (a['inputProof'] = flipHex(a['inputProof'] as string, 10))), reason: { payer: 'binding-mismatch', seller: 'delivered' } },
    { name: 'VerifyInput emitted by the token, not the router', mutate: (ev, c) => edit(ev, one(ev, 'VerifyInput'), (a) => (a['caller'] = c.pins.token)), reason: 'ambiguous-logs' },
    { name: 'zero handle is TrivialEncrypt of 1', mutate: (ev) => find(ev, 'TrivialEncrypt').forEach((f) => edit(ev, f, (a) => (a['pt'] = 1n))), reason: 'binding-mismatch' },
    { name: 'zero handle is a type-4 TrivialEncrypt', mutate: (ev) => find(ev, 'TrivialEncrypt').forEach((f) => edit(ev, f, (a) => (a['toType'] = 4))), reason: 'binding-mismatch' },
    { name: 'zero handle emitted by the router', mutate: (ev, c) => find(ev, 'TrivialEncrypt').forEach((f) => edit(ev, f, (a) => (a['caller'] = c.pins.router))), reason: 'binding-mismatch' },
    { name: 'ifFalse of the first IfThenElse is not a zero handle', mutate: (ev, c) => edit(ev, one(ev, 'FheIfThenElse', { result: c.t }), (a) => (a['ifFalse'] = word(11))), reason: 'binding-mismatch' },
    { name: 'ifFalse of the second IfThenElse is not a zero handle', mutate: (ev, c) => edit(ev, one(ev, 'FheIfThenElse', { result: c.h }), (a) => (a['ifFalse'] = word(11))), reason: 'binding-mismatch' },
  ]);
});

describe('announcement and handle bindings (V-RCPT)', () => {
  const flipAt = (field: 'metadata', at: number): Mutation => (ev) => edit(ev, one(ev, 'Announcement'), (a) => (a[field] = flipHex(a[field] as string, at)));
  run([
    { name: 'metadata view tag byte flipped', mutate: flipAt('metadata', 3), reason: 'binding-mismatch', checks: { announcement: 'failed' } },
    { name: 'metadata selector flipped', mutate: flipAt('metadata', 5), reason: 'binding-mismatch' },
    { name: 'metadata token flipped', mutate: flipAt('metadata', 30), reason: 'binding-mismatch' },
    { name: 'metadata handle flipped', mutate: flipAt('metadata', 100), reason: 'binding-mismatch' },
    { name: 'metadata one byte short', mutate: (ev) => edit(ev, one(ev, 'Announcement'), (a) => (a['metadata'] = (a['metadata'] as string).slice(0, -2))), reason: 'binding-mismatch' },
    { name: 'ephemeral public key changed', mutate: (ev) => edit(ev, one(ev, 'Announcement'), (a) => (a['ephemeralPubKey'] = flipHex(a['ephemeralPubKey'] as string, 10))), reason: 'binding-mismatch' },
    { name: 'scheme id 2', mutate: (ev) => edit(ev, one(ev, 'Announcement'), (a) => (a['schemeId'] = 2n)), reason: 'binding-mismatch' },
    { name: 'announced stealth address changed', mutate: (ev) => edit(ev, one(ev, 'Announcement'), (a) => (a['stealthAddress'] = `0x${'55'.repeat(20)}`)), reason: 'binding-mismatch' },
    { name: 'announcement caller is not the router', mutate: (ev, c) => edit(ev, one(ev, 'Announcement'), (a) => (a['caller'] = c.pins.token)), reason: 'binding-mismatch' },
    { name: 'announcement emitted by an unpinned contract', mutate: (ev) => { at(ev, one(ev, 'Announcement').i).address = `0x${'66'.repeat(20)}`; }, reason: 'ambiguous-logs' },
    { name: 'router payment names another token', mutate: (ev) => edit(ev, one(ev, 'ConfidentialPayment'), (a) => (a['token'] = `0x${'77'.repeat(20)}`)), reason: 'binding-mismatch' },
    { name: 'delivered transfer goes to another address', mutate: (ev, c) => edit(ev, one(ev, 'ConfidentialTransfer', { from: c.pins.router }), (a) => (a['to'] = `0x${'88'.repeat(20)}`)), reason: 'binding-mismatch' },
    { name: 'delivered transfer carries another handle than the router event', mutate: (ev, c) => edit(ev, one(ev, 'ConfidentialTransfer', { from: c.pins.router }), (a) => (a['amount'] = flipHex(a['amount'] as string, 8))), reason: 'binding-mismatch' },
    { name: 'inbound transfer comes from another sender', mutate: (ev, c) => edit(ev, one(ev, 'ConfidentialTransfer', { to: c.pins.router }), (a) => (a['from'] = `0x${'99'.repeat(20)}`)), reason: 'binding-mismatch' },
    { name: 'third token transfer', mutate: (ev, c) => dup(ev, one(ev, 'ConfidentialTransfer', { to: c.pins.router }), (a) => (a['from'] = c.pins.feeRecipient)), reason: 'ambiguous-logs' },
    { name: 't equals h', mutate: (ev, c) => edit(ev, one(ev, 'ConfidentialTransfer', { to: c.pins.router }), (a) => (a['amount'] = c.h)), reason: 'binding-mismatch' },
    ...(['chain id', 'computed marker', 'type byte'] as const).map((what, i): Spec => ({
      name: `delivered handle with a wrong ${what}`,
      mutate: (ev, c) => {
        const at = [50, 44, 64][i] as number;
        const bad = flipHex(c.h, at);
        ev.receipt!.logs = JSON.parse(JSON.stringify(logs(ev)).split(c.h.slice(2)).join(bad.slice(2))) as MLog[];
      },
      reason: 'binding-mismatch',
    })),
    {
      name: 'transferred handle with a wrong chain id',
      mutate: (ev, c) => {
        const bad = flipHex(c.t, 50);
        ev.receipt!.logs = JSON.parse(JSON.stringify(logs(ev)).split(c.t.slice(2)).join(bad.slice(2))) as MLog[];
      },
      reason: 'binding-mismatch',
    },
  ]);
});

describe('V-SYM / V-RCPT rules that need a decisive control (R2-TQ-1)', () => {
  const setMarker = (h: string, m: string): string => `${h.slice(0, 44)}${m}${h.slice(46)}`;
  const swapAll = (ev: Ev, from: string, to: string): void => {
    ev.receipt!.logs = JSON.parse(JSON.stringify(logs(ev)).split(from.slice(2)).join(to.slice(2))) as MLog[];
  };
  run([
    // kills: dropping the `caller == token` filter on FheIfThenElse
    { name: 'IfThenElse producing t emitted for the router, not the token', mutate: (ev, c) => edit(ev, one(ev, 'FheIfThenElse', { result: c.t }), (a) => (a['caller'] = c.pins.router)), reason: 'ambiguous-logs', checks: { symbolic: 'failed' } },
    { name: 'IfThenElse producing h emitted for the router, not the token', mutate: (ev, c) => edit(ev, one(ev, 'FheIfThenElse', { result: c.h }), (a) => (a['caller'] = c.pins.router)), reason: 'ambiguous-logs', checks: { symbolic: 'failed' } },
    // kills: dropping `isStructural(a, chainId, '00')` (the payer view is also bound by the statement handle, so seller only)
    { name: 'VerifyInput handle whose index byte is not 00 (consistent rewrite)', mutate: (ev, c) => swapAll(ev, c.p.amountHandle, setMarker(c.p.amountHandle, '07')), reason: { seller: 'binding-mismatch' }, checks: { symbolic: 'failed' } },
    // kills: dropping `isStructural(n, chainId, 'ff')`
    {
      name: 'FheSub result n whose marker is not ff (consistent rewrite)',
      mutate: (ev, c) => {
        const n = one(ev, 'FheSub', { caller: c.pins.router }).args['result'] as string;
        swapAll(ev, n, setMarker(n, '01'));
      },
      reason: 'binding-mismatch',
      checks: { symbolic: 'failed' },
    },
  ]);

  for (const view of ['payer', 'seller'] as const) {
    it(`t equals h with an unpinned executor is a receipt binding-mismatch, not the unpinned cap [${view}]`, async () => {
      const c = buildCase(BASE, { pins: ct1Pins(0, { executor: false }) });
      const ev = c.evidence(view);
      edit(ev, one(ev, 'ConfidentialTransfer', { to: c.pins.router }), (a) => (a['amount'] = c.h));
      const v = await judge(c, view, ev);
      expect(v).toMatchObject({ state: 'unknown', reason: 'binding-mismatch', retryable: false });
      expect(v.checks).toMatchObject({ receipt: 'failed', symbolic: 'not-run' });
    });
  }
});

describe('malformed pinned logs are refused, not ignored', () => {
  run([
    { name: 'token transfer with data', mutate: (ev, c) => { at(ev, one(ev, 'ConfidentialTransfer', { from: c.pins.router }).i).data = '0x00'; }, reason: 'ambiguous-logs' },
    { name: 'executor FheDiv data truncated', mutate: (ev) => { const l = at(ev, one(ev, 'FheDiv').i); l.data = l.data.slice(0, -2); }, reason: 'ambiguous-logs' },
    { name: 'executor FheSub data with a trailing word', mutate: (ev, c) => { at(ev, one(ev, 'FheSub', { caller: c.pins.router }).i).data += '00'.repeat(32); }, reason: 'ambiguous-logs' },
    { name: 'announcement data truncated', mutate: (ev) => { const l = at(ev, one(ev, 'Announcement').i); l.data = l.data.slice(0, -64); }, reason: 'ambiguous-logs' },
    { name: 'router payment with an extra topic', mutate: (ev) => (logs(ev)[one(ev, 'ConfidentialPayment').i] as MLog).topics.push(word(1)), reason: 'ambiguous-logs' },
    { name: 'router payment data is not one word', mutate: (ev) => { at(ev, one(ev, 'ConfidentialPayment').i).data = '0x'; }, reason: 'ambiguous-logs' },
    { name: 'dirty address padding in an indexed topic', mutate: (ev, c) => { const l = at(ev, one(ev, 'ConfidentialTransfer', { to: c.pins.router }).i); l.topics[1] = `0x01${'00'.repeat(11)}${l.topics[1]!.slice(26)}`; }, reason: 'ambiguous-logs' },
    { name: 'dirty padding in a uint8 data word', mutate: (ev) => { const l = at(ev, find(ev, 'TrivialEncrypt')[0]!.i); l.data = flipHex(l.data, 70); }, reason: 'ambiguous-logs' },
    { name: 'executor VerifyInput with a malformed dynamic offset', mutate: (ev) => { const l = at(ev, one(ev, 'VerifyInput').i); l.data = `${l.data.slice(0, 130)}${'ff'.repeat(32)}${l.data.slice(194)}`; }, reason: 'ambiguous-logs' },
  ]);
});

describe('transaction and receipt identity', () => {
  const OTHER = `0x${'3c'.repeat(20)}`;
  run([
    { name: 'receipt.transactionHash differs from tx.hash', mutate: (ev) => void (ev.receipt!.transactionHash = word(1)), reason: 'binding-mismatch', checks: { receipt: 'failed' } },
    { name: 'tx.hash differs from receipt.transactionHash', mutate: (ev) => void (ev.tx!.hash = word(1)), reason: 'binding-mismatch' },
    { name: 'tx.from differs from receipt.from', mutate: (ev) => void (ev.tx!.from = OTHER), reason: 'binding-mismatch' },
    {
      name: 'sender is not the authorized payer (tx and receipt agree)',
      mutate: (ev) => {
        ev.tx!.from = OTHER;
        ev.receipt!.from = OTHER;
      },
      reason: 'binding-mismatch',
    },
    { name: 'tx.to is not the router', mutate: (ev) => void (ev.tx!.to = OTHER), reason: 'binding-mismatch' },
    { name: 'tx.to is null (contract creation)', mutate: (ev) => void (ev.tx!.to = null), reason: 'binding-mismatch' },
    { name: 'receipt.to is not the router', mutate: (ev) => void (ev.receipt!.to = OTHER), reason: 'binding-mismatch' },
    { name: 'tx.chainId is another chain', mutate: (ev) => void (ev.tx!.chainId = 1), reason: 'binding-mismatch' },
    { name: 'tx carries an extra key (the raw fixture nonce)', mutate: (ev) => void ((ev.tx as unknown as Record<string, unknown>)['nonce'] = 0), reason: 'binding-mismatch' },
    { name: 'tx.value is a number', mutate: (ev) => void ((ev.tx as unknown as Record<string, unknown>)['value'] = 0), reason: 'binding-mismatch' },
    { name: 'tx.type is 3', mutate: (ev) => void (ev.tx!.type = 3), reason: 'binding-mismatch' },
    { name: 'tx.input too large', mutate: (ev) => void (ev.tx!.input = `0x${'00'.repeat(LIMITS.calldataBytes + 1)}`), reason: 'binding-mismatch' },
    { name: 'receipt.status is 2', mutate: (ev) => void ((ev.receipt as unknown as Record<string, unknown>)['status'] = 2), reason: 'binding-mismatch' },
    { name: 'receipt.blockNumber is negative', mutate: (ev) => void (ev.receipt!.blockNumber = -1), reason: 'binding-mismatch' },
    { name: 'status 0 is reverted', mutate: (ev) => void (ev.receipt!.status = 0), reason: 'reverted', checks: { receipt: 'failed', announcement: 'not-run', symbolic: 'not-run', finality: 'not-run' }, payerChecks: { calldata: 'ok' } },
    {
      name: 'status 0 beats broken logs and bad finality',
      mutate: (ev) => {
        ev.receipt!.status = 0;
        at(ev, 0).removed = true;
        ev.chain.canonicalHashAtReceiptHeight = null;
      },
      reason: 'reverted',
    },
    { name: 'identity mismatch beats a reverted status', mutate: (ev) => { ev.receipt!.status = 0; ev.tx!.hash = word(1); }, reason: 'binding-mismatch' },
  ]);
});

describe('calldata binding (payer only; the seller never reads the call)', () => {
  run([
    { name: 'calldata byte flipped', mutate: (ev) => void (ev.tx!.input = flipHex(ev.tx!.input, 300)), reason: { payer: 'binding-mismatch', seller: 'delivered' }, payerChecks: { calldata: 'failed' } },
    { name: 'tx.value differs from the statement', mutate: (ev) => void (ev.tx!.value = '1'), reason: { payer: 'binding-mismatch', seller: 'delivered' } },
    { name: 'proofBytes missing', mutate: (ev) => void delete ev.proofBytes, reason: { payer: 'binding-mismatch', seller: 'delivered' }, payerChecks: { calldata: 'failed' } },
    { name: 'proofBytes differ from the authorized proof', mutate: (ev) => void (ev.proofBytes![5] = ev.proofBytes![5]! ^ 1), reason: { payer: 'binding-mismatch' } },
    { name: 'proofBytes is a plain array', mutate: (ev) => void (ev.proofBytes = [...ev.proofBytes!] as unknown as Uint8Array), reason: { payer: 'binding-mismatch' } },
    { name: 'proofBytes is empty', mutate: (ev) => void (ev.proofBytes = new Uint8Array(0)), reason: { payer: 'binding-mismatch' } },
    { name: 'proofBytes over 4096 bytes', mutate: (ev) => void (ev.proofBytes = new Uint8Array(LIMITS.inputProofBytes + 1)), reason: { payer: 'binding-mismatch' } },
    { name: 'tx.input in upper case', mutate: (ev) => void (ev.tx!.input = `0x${ev.tx!.input.slice(2).toUpperCase()}`), reason: { payer: 'binding-mismatch', seller: 'delivered' } },
  ]);

  it('a Uint8Array subclass cannot lie about its length: the intrinsic length is used', async () => {
    class Liar extends Uint8Array {
      public override get length(): number {
        return 1_000_000_000;
      }
    }
    const c = buildCase(BASE);
    const ev = c.evidence('payer');
    ev.proofBytes = new Liar(ev.proofBytes!);
    expect((await c.payer(ev)).reason).toBe('delivered');
  });
});

describe('input proof boundary (V-IP) with a statement locked over a different proof', () => {
  const customProof = (mutate: (p: Uint8Array) => Uint8Array): { c: Case; ev: Ev } => {
    const base = buildCase(BASE);
    const proof = mutate(hexBytes(base.p.inputProof));
    const c = buildCase(BASE, { proof });
    const ev = c.evidence('payer');
    ev.tx!.input = encodeFunctionData({
      abi: ROUTER_ABI,
      functionName: 'payConfidential',
      args: [c.statement.token as Hex, c.statement.stealth as Hex, c.statement.amountHandle as Hex, `0x${Buffer.from(proof).toString('hex')}`, BigInt(c.statement.deadline), BigInt(c.statement.maxBufferWei), c.statement.ephemeralPubKey as Hex, c.statement.viewTag as Hex],
    });
    edit(ev, one(ev, 'VerifyInput'), (a) => (a['inputProof'] = `0x${Buffer.from(proof).toString('hex')}`));
    return { c, ev };
  };

  it('control: the harness reproduces the recorded proof exactly', async () => {
    const { c, ev } = customProof((p) => p);
    expect((await c.payer(ev)).state).toBe('verified');
  });

  it('a coprocessor signature that no pinned signer made fails V-IP', async () => {
    const { c, ev } = customProof((p) => {
      const q = new Uint8Array(p);
      q[40] = q[40]! ^ 0x01;
      return q;
    });
    const v = await c.payer(ev);
    expect(v).toMatchObject({ state: 'unknown', reason: 'binding-mismatch' });
    expect(v.checks).toMatchObject({ calldata: 'ok', symbolic: 'ok', inputProof: 'failed' });
  });

  it('an input proof that does not parse fails V-IP (not the calldata check)', async () => {
    const { c, ev } = customProof(() => new Uint8Array([1, 2, 3]));
    const v = await c.payer(ev);
    expect(v).toMatchObject({ state: 'unknown', reason: 'binding-mismatch' });
    expect(v.checks).toMatchObject({ calldata: 'ok', inputProof: 'failed' });
  });
});

describe('finality', () => {
  const MIN = 3;
  run([
    { name: 'canonical hash is null', mutate: (ev) => void (ev.chain.canonicalHashAtReceiptHeight = null), reason: 'reorged', checks: { finality: 'failed' } },
    { name: 'canonical hash differs', mutate: (ev) => void (ev.chain.canonicalHashAtReceiptHeight = word(4)), reason: 'reorged' },
    { name: 'head below the receipt block', mutate: (ev) => void (ev.chain.headNumber = ev.receipt!.blockNumber - 1), reason: 'confirmations' },
    { name: 'exactly minConfirmations is enough', mutate: (ev) => void (ev.chain.headNumber = ev.receipt!.blockNumber + MIN - 1), reason: 'delivered' },
    { name: 'one confirmation short', mutate: (ev) => void (ev.chain.headNumber = ev.receipt!.blockNumber + MIN - 2), reason: 'confirmations', checks: { finality: 'failed' } },
    {
      name: 'minConfirmations 1 with head at the receipt block',
      mutate: (ev) => {
        ev.chain.minConfirmations = 1;
        ev.chain.headNumber = ev.receipt!.blockNumber;
      },
      reason: 'delivered',
    },
    { name: 'minConfirmations at the maximum is judged by the head', mutate: (ev) => void (ev.chain.minConfirmations = LIMITS.minConfirmationsMax), reason: 'confirmations' },
    { name: 'minConfirmations 0', mutate: (ev) => void (ev.chain.minConfirmations = 0), reason: 'binding-mismatch', checks: { finality: 'failed' } },
    { name: 'minConfirmations above the maximum', mutate: (ev) => void (ev.chain.minConfirmations = LIMITS.minConfirmationsMax + 1), reason: 'binding-mismatch' },
    { name: 'minConfirmations fractional', mutate: (ev) => void (ev.chain.minConfirmations = 1.5), reason: 'binding-mismatch' },
    { name: 'headNumber negative', mutate: (ev) => void (ev.chain.headNumber = -1), reason: 'binding-mismatch' },
    { name: 'chain view with an extra key', mutate: (ev) => void ((ev.chain as unknown as Record<string, unknown>)['x'] = 1), reason: 'binding-mismatch' },
    { name: 'chain view missing', mutate: (ev) => void ((ev as unknown as Record<string, unknown>)['chain'] = null), reason: 'binding-mismatch' },
  ]);
});

describe('decryption binding and value judgement', () => {
  const OTHER_T = ct1Payment('second-payer').handles.transferred;
  run([
    { name: 'no decryption yet', mutate: (ev) => void (ev.decryptions = []), reason: 'not-decrypted' },
    { name: 'payer t entry for a handle of another transaction', mutate: (ev, c) => void (decFor(ev, c.t).handle = OTHER_T), reason: { payer: 'binding-mismatch' }, checks: { decryption: 'failed' } },
    { name: 'h entry for a handle of another transaction', mutate: (ev, c) => void (decFor(ev, c.h).handle = ct1Payment('second-payer').handles.netSent), reason: 'binding-mismatch' },
    { name: 'entry for the wrong contract', mutate: (ev, c) => void (decFor(ev, c.h).contractAddress = c.pins.router), reason: 'binding-mismatch' },
    { name: 'extra entry', mutate: (ev, c) => void ev.decryptions.push({ handle: c.t, contractAddress: c.pins.token, value: secretOf(5n), source: 'user-decrypt' }), reason: 'binding-mismatch' },
    { name: 'three entries', mutate: (ev, c) => void ev.decryptions.push({ handle: c.h, contractAddress: c.pins.token, value: secretOf(5n), source: 'user-decrypt' }, { handle: c.t, contractAddress: c.pins.token, value: secretOf(5n), source: 'user-decrypt' }), reason: 'binding-mismatch' },
    { name: 'duplicate h', mutate: (ev, c, view) => void (ev.decryptions = view === 'payer' ? ev.decryptions.map((d) => ({ ...d, handle: c.h })) : [ev.decryptions[0]!, { ...ev.decryptions[0]! }]), reason: 'binding-mismatch' },
    { name: 'payer missing the h decryption', mutate: (ev, c) => void (ev.decryptions = ev.decryptions.filter((d) => d.handle !== c.h)), reason: { payer: 'binding-mismatch' } },
    { name: 'payer missing the t decryption', mutate: (ev, c) => void (ev.decryptions = ev.decryptions.filter((d) => d.handle !== c.t)), reason: { payer: 'binding-mismatch' } },
    { name: 'source is not user-decrypt', mutate: (ev) => void (ev.decryptions[0]!.source = 'public-decrypt'), reason: 'binding-mismatch' },
    { name: 'entry with an extra key', mutate: (ev) => void ((ev.decryptions[0] as unknown as Record<string, unknown>)['note'] = 1), reason: 'binding-mismatch' },
    { name: 'value is a bare bigint', mutate: (ev) => void (ev.decryptions[0]!.value = 997500n), reason: 'binding-mismatch' },
    { name: 'value was disposed', mutate: (ev) => (ev.decryptions[0]!.value as SecretAmount).dispose(), reason: 'binding-mismatch' },
    { name: 'decryptions is not an array', mutate: (ev) => void ((ev as unknown as Record<string, unknown>)['decryptions'] = {}), reason: 'binding-mismatch' },
    { name: 'payer h value plus one', mutate: (ev, c) => void (decFor(ev, c.h).value = secretOf(valueOf(decFor(ev, c.h).value) + 1n)), reason: { payer: 'conservation-mismatch', seller: 'delivered' } },
    { name: 'payer t value plus one', mutate: (ev, c) => void (decFor(ev, c.t).value = secretOf(valueOf(decFor(ev, c.t).value) + 1n)), reason: { payer: 'conservation-mismatch' } },
    { name: 'payer t value minus one', mutate: (ev, c) => void (decFor(ev, c.t).value = secretOf(valueOf(decFor(ev, c.t).value) - 1n)), reason: { payer: 'conservation-mismatch' } },
    { name: 'payer h equals t (fee not taken)', mutate: (ev, c) => void (decFor(ev, c.h).value = secretOf(valueOf(decFor(ev, c.t).value))), reason: { payer: 'conservation-mismatch' } },
    {
      name: 'payer t and h values swapped between handles',
      mutate: (ev, c) => {
        const t = decFor(ev, c.t);
        const h = decFor(ev, c.h);
        [t.value, h.value] = [h.value, t.value];
      },
      reason: { payer: 'conservation-mismatch' },
    },
    { name: 'payer t decrypts to zero', mutate: (ev, c) => void (decFor(ev, c.t).value = secretOf(0n)), reason: { payer: 'zero-delivery' } },
    { name: 'seller h decrypts to zero', mutate: (ev, c) => void (decFor(ev, c.h).value = secretOf(0n)), reason: { seller: 'zero-delivery', payer: 'conservation-mismatch' } },
    { name: 'seller h one below the expected net', mutate: (ev, c) => void (decFor(ev, c.h).value = secretOf(c.expectedNet - 1n)), reason: { seller: 'underpaid' } },
    { name: 'seller h above the expected net is still delivered', mutate: (ev, c) => void (decFor(ev, c.h).value = secretOf(c.expectedNet + 5n)), reason: { seller: 'delivered' } },
  ]);

  it('seller expected net one above the decrypted value is underpaid; equal is delivered', async () => {
    const c = buildCase(BASE);
    expect((await c.seller(c.evidence('seller'), secretOf(c.expectedNet))).reason).toBe('delivered');
    expect((await c.seller(c.evidence('seller'), secretOf(c.expectedNet + 1n))).reason).toBe('underpaid');
  });

  it('fee-boundary rows: t=400 gives h=399 and t=399 gives h=399 (floor)', async () => {
    for (const label of ['fee-boundary-400', 'zero-fee-399'] as const) {
      const c = buildCase(label);
      expect((await c.payer(c.evidence('payer'))).reason).toBe('delivered');
      const ev = c.evidence('payer');
      decFor(ev, c.h).value = secretOf(valueOf(decFor(ev, c.h).value) - 1n);
      expect((await c.payer(ev)).reason).toBe('conservation-mismatch');
    }
  });

  it('payer-pays-net: the recorded 1002506 gross conserves to the authorized 1000000 net', async () => {
    const c = buildCase('payer-pays-net-1e6');
    const ev = c.evidence('payer');
    expect((await c.payer(ev)).reason).toBe('delivered');
    const ev2 = c.evidence('payer');
    decFor(ev2, c.t).value = secretOf(1_000_000n);
    expect((await c.payer(ev2)).reason).toBe('conservation-mismatch');
  });
});

describe('hostile evidence objects yield verdicts, never throws', () => {
  const trap = (): never => {
    throw new Error('trap');
  };
  const hostile = async (view: View, make: (ev: Ev) => unknown, reason: SettlementReason): Promise<void> => {
    const c = buildCase(BASE);
    expect((await judge(c, view, c.evidence(view))).reason).toBe('delivered');
    const v = await judge(c, view, make(c.evidence(view)));
    expect(v.reason).toBe(reason);
    expectNoLeak(v);
  };
  const withGetter = <T extends object>(o: T, key: string): T => Object.defineProperty({ ...o }, key, { enumerable: true, get: trap });
  const throwing = <T extends object>(o: T, which: 'ownKeys' | 'getOwnPropertyDescriptor' | 'getPrototypeOf'): T => new Proxy(o, { [which]: trap });

  for (const view of ['payer', 'seller'] as const) {
    it(`[${view}] getters that throw`, async () => {
      await hostile(view, (ev) => withGetter(ev, 'tx'), 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, receipt: withGetter(ev.receipt!, 'status') }), 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, chain: withGetter(ev.chain, 'headNumber') }), 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, receipt: withGetter(ev.receipt!, 'logs') }), 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, logs: ev.receipt!.logs.map((l, i) => (i === 4 ? withGetter(l, 'topics') : l)) } }), 'ambiguous-logs');
      await hostile(view, (ev) => ({ ...ev, decryptions: [withGetter(ev.decryptions[0]!, 'value'), ...ev.decryptions.slice(1)] }), 'binding-mismatch');
    });

    it(`[${view}] proxies with throwing traps`, async () => {
      await hostile(view, (ev) => throwing(ev, 'ownKeys'), 'binding-mismatch');
      await hostile(view, (ev) => throwing(ev, 'getOwnPropertyDescriptor'), 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, tx: throwing(ev.tx!, 'ownKeys') }), 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, receipt: throwing(ev.receipt!, 'getPrototypeOf') }), 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, chain: throwing(ev.chain, 'getOwnPropertyDescriptor') }), 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, logs: throwing(ev.receipt!.logs, 'getOwnPropertyDescriptor') } }), 'ambiguous-logs');
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, logs: ev.receipt!.logs.map((l, i) => (i === 2 ? throwing(l, 'ownKeys') : l)) } }), 'ambiguous-logs');
      await hostile(view, (ev) => ({ ...ev, decryptions: throwing(ev.decryptions, 'getOwnPropertyDescriptor') }), 'binding-mismatch');
    });

    it(`[${view}] a transparent proxy is just data: it behaves like the object it wraps`, async () => {
      await hostile(view, (ev) => new Proxy(ev, {}), 'delivered');
    });

    it(`[${view}] prototype tricks and non-plain objects`, async () => {
      await hostile(view, () => JSON.parse(`{"__proto__":{"x":1},"tx":null,"receipt":null,"chain":null,"decryptions":[]}`) as unknown, 'binding-mismatch');
      await hostile(view, (ev) => Object.create(ev) as unknown, 'binding-mismatch');
      await hostile(view, (ev) => Object.setPrototypeOf({ ...ev }, { tx: ev.tx }) as unknown, 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, extra: 1 }), 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, [Symbol('s')]: 1 }), 'binding-mismatch');
      await hostile(view, (ev) => Object.create(null, Object.getOwnPropertyDescriptors(ev)) as unknown, 'delivered');
      await hostile(view, (ev) => ({ ...ev, receipt: Object.setPrototypeOf({ ...ev.receipt! }, Array.prototype) as unknown }), 'binding-mismatch');
      await hostile(view, () => null, 'binding-mismatch');
      await hostile(view, () => undefined, 'binding-mismatch');
      await hostile(view, () => 'evidence', 'binding-mismatch');
      await hostile(view, () => [], 'binding-mismatch');
    });

    it(`[${view}] inherited Object.prototype values never stand in for missing own fields`, async () => {
      const proto = Object.prototype as unknown as Record<string, unknown>;
      const c = buildCase(BASE);
      const ev = c.evidence(view);
      proto['tx'] = ev.tx;
      try {
        const { tx: _tx, ...rest } = ev;
        void _tx;
        const v = await judge(c, view, rest);
        expect(v.reason).toBe('binding-mismatch');
        const fixed = await judge(c, view, ev);
        expect(fixed.reason).toBe('delivered');
      } finally {
        delete proto['tx'];
      }
    });

    it(`[${view}] receipt and log shape violations`, async () => {
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, logs: 'x' } }), 'ambiguous-logs');
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, logs: [...ev.receipt!.logs, null] } }), 'ambiguous-logs');
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, logs: ev.receipt!.logs.map((l, i) => (i === 1 ? { ...l, extra: 1 } : l)) } }), 'ambiguous-logs');
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, logs: ev.receipt!.logs.map((l, i) => (i === 1 ? { ...l, data: 'zz' } : l)) } }), 'ambiguous-logs');
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, logs: ev.receipt!.logs.map((l, i) => (i === 1 ? { ...l, logIndex: 1.5 } : l)) } }), 'ambiguous-logs');
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, logs: ev.receipt!.logs.map((l, i) => (i === 1 ? { ...l, topics: [1] } : l)) } }), 'ambiguous-logs');
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, status: '1' } }), 'binding-mismatch');
      await hostile(view, (ev) => ({ ...ev, receipt: { ...ev.receipt!, extra: 1 } }), 'binding-mismatch');
    });
  }

  const junk = (ev: Ev, n: number, over: Partial<MLog> = {}): void => {
    const r = ev.receipt!;
    const base = r.logs.length;
    for (let i = 0; i < n; i++) {
      r.logs.push({ address: `0x${'ee'.repeat(20)}`, topics: [], data: '0x', logIndex: 5000 + base + i, transactionHash: r.transactionHash, blockHash: r.blockHash, blockNumber: r.blockNumber, ...over });
    }
  };

  it('resource bounds: exactly the limit is judged, one over is refused (logs, data, topics)', async () => {
    const c = buildCase(BASE);
    const n = ct1Payment(BASE).receipt.logs.length;
    const at1024 = c.evidence('seller');
    junk(at1024, LIMITS.receiptLogs - n);
    expect(at1024.receipt!.logs.length).toBe(LIMITS.receiptLogs);
    expect((await c.seller(at1024)).reason).toBe('delivered');
    const at1025 = c.evidence('seller');
    junk(at1025, LIMITS.receiptLogs + 1 - n);
    const over = await c.seller(at1025);
    expect(over).toMatchObject({ state: 'unknown', reason: 'ambiguous-logs' });
    expectNoLeak(over);

    const dataOk = c.evidence('seller');
    junk(dataOk, 1, { data: `0x${'00'.repeat(LIMITS.logDataBytes)}`, topics: [word(1), word(2), word(3), word(4)] });
    expect((await c.seller(dataOk)).reason).toBe('delivered');
    const dataOver = c.evidence('seller');
    junk(dataOver, 1, { data: `0x${'00'.repeat(LIMITS.logDataBytes + 1)}` });
    expect((await c.seller(dataOver)).reason).toBe('ambiguous-logs');
    const topicsOver = c.evidence('seller');
    junk(topicsOver, 1, { topics: [word(1), word(2), word(3), word(4), word(5)] });
    expect((await c.seller(topicsOver)).reason).toBe('ambiguous-logs');
  });

  it('a huge hostile array is refused cheaply', async () => {
    const c = buildCase(BASE);
    const ev = c.evidence('seller');
    ev.receipt!.logs = { length: 2 ** 31 } as unknown as MLog[];
    expect((await c.seller(ev)).reason).toBe('ambiguous-logs');
    ev.receipt!.logs = new Array<MLog>(5_000_000);
    expect((await c.seller(ev)).reason).toBe('ambiguous-logs');
  });
});

describe('reason coverage', () => {
  /** Exhaustive by construction: adding a SettlementReason without a producer below fails to compile. */
  const PRODUCERS: Record<SettlementReason, readonly [View, (ev: Ev, c: Case) => void]> = {
    delivered: ['payer', () => undefined],
    'no-receipt': [
      'payer',
      (ev) => {
        ev.receipt = null;
        ev.tx = null;
      },
    ],
    confirmations: ['payer', (ev) => void (ev.chain.headNumber = (ev.receipt as NonNullable<Ev['receipt']>).blockNumber)],
    'not-decrypted': ['payer', (ev) => void (ev.decryptions = [])],
    reorged: ['payer', (ev) => void (ev.chain.canonicalHashAtReceiptHeight = null)],
    reverted: ['payer', (ev) => void ((ev.receipt as NonNullable<Ev['receipt']>).status = 0)],
    'binding-mismatch': ['payer', (ev, c) => void ((ev.tx as NonNullable<Ev['tx']>).to = c.pins.token)],
    'ambiguous-logs': ['payer', (ev) => drop(ev, one(ev, 'Announcement'))],
    'unverified-source': ['payer', (ev) => drop(ev, one(ev, 'ConfidentialPayment'))],
    'zero-delivery': ['payer', (ev, c) => void (decFor(ev, c.t).value = secretOf(0n))],
    underpaid: ['seller', (ev, c) => void (decFor(ev, c.h).value = secretOf(c.expectedNet - 1n))],
    'conservation-mismatch': ['payer', (ev, c) => void (decFor(ev, c.t).value = secretOf(valueOf(decFor(ev, c.t).value) + 1n))],
  };

  it('every reason of the verdict table (no-receipt included) has a producing control that runs in this test alone', async () => {
    const produced: Partial<Record<SettlementReason, SettlementReason>> = {};
    for (const [reason, [view, mutate]] of Object.entries(PRODUCERS) as Array<[SettlementReason, readonly [View, (ev: Ev, c: Case) => void]]>) {
      const c = buildCase(BASE);
      const ev = c.evidence(view);
      mutate(ev, c);
      const v = await judge(c, view, ev);
      produced[reason] = v.reason;
    }
    expect(produced).toEqual(Object.fromEntries(Object.keys(PRODUCERS).map((r) => [r, r])));
  });

  it('other fixtures keep working under the same mutation (second-payer and other-router-token)', async () => {
    for (const label of ['second-payer', 'other-router-token', 'fee-boundary-400'] as const) {
      const c = buildCase(label);
      const ev = c.evidence('payer');
      drop(ev, one(ev, 'Announcement'));
      expect((await c.payer(ev)).reason, label).toBe('ambiguous-logs');
    }
  });
});
