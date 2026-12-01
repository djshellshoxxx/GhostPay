/**
 * MH-BTC-5 with BIP-352 silent payments, using the real sender and receiver of `@ghostpay/btc-silent-payments`
 * (dev dependency): ordering is applied AFTER output derivation, as the README tells callers to.
 *
 * BIP-352 "Overview": "the order in which these outputs appear in the transaction does not affect the outcome";
 * "Creating outputs": "All generated outputs MUST be present in the final transaction". The sender numbers
 * `k` per B_scan group in recipient order; the receiver tests every taproot output for P_k, so a permutation of
 * whole (amount, script) outputs keeps every k and label findable, while dropping one is not allowed.
 * The official vectors (bitcoin/bips 130b8e0f, sha256 below) list every valid output SET for a sending
 * vector, and the reference code compares sets: `any(set(sending_outputs) == set(lst) ...)`.
 */
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import fc from 'fast-check';
import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import {
  changeAddress,
  computeTransactionTweak,
  createLabelTable,
  createSilentPaymentOutputs,
  extractInputPublicKey,
  labeledAddress,
  publicKeyOf,
  scanTransaction,
  secretScalarFromBytes,
  silentPaymentAddress,
  silentPaymentKeysFromSecrets,
  spendPrivateKey,
  taprootScriptPubKey,
  txInputFromHex,
  unsafeRevealSecret,
  type FoundOutput,
  type SenderKey,
  type SilentPaymentKeys,
  type TxInput,
} from '@ghostpay/btc-silent-payments';
import { describe, expect, it } from 'vitest';
import { orderInputs, orderOutputs, type OrderStrategy } from './btc.js';
import { seededRng } from './testutil.testutil.js';

const NET = 'regtest';
const SP_NET = 'testnet' as const; // tsp addresses for testnet, signet and regtest

const secret = (b: number): ReturnType<typeof secretScalarFromBytes> => secretScalarFromBytes(new Uint8Array(32).fill(b));
const hash160 = (b: Uint8Array): Uint8Array => ripemd160(sha256(b));

// ---- a synthetic transaction: three sender inputs (P2WPKH, P2TR key path, P2WPKH), three SP receivers, one plain output ----

const DUMMY_ECDSA_SIG = new Uint8Array(71).fill(0x30); // the scanner reads keys, never signatures
const SENDER = [
  { txid: 'f0'.repeat(32), vout: 1, key: secret(0x11), taproot: false },
  { txid: '0e'.repeat(32), vout: 0, key: secret(0x12), taproot: true },
  { txid: '7c'.repeat(32), vout: 3, key: secret(0x13), taproot: false },
] as const;
const TX_INPUTS: TxInput[] = SENDER.map(({ txid, vout, key, taproot }) => {
  const pub = publicKeyOf(key);
  return taproot
    ? { txid, vout, scriptSig: new Uint8Array(0), witness: [new Uint8Array(64).fill(1)], prevoutScriptPubKey: concatBytes(Uint8Array.of(0x51, 0x20), pub.slice(1)) }
    : { txid, vout, scriptSig: new Uint8Array(0), witness: [DUMMY_ECDSA_SIG, pub], prevoutScriptPubKey: concatBytes(Uint8Array.of(0x00, 0x14), hash160(pub)) };
});
const SENDER_KEYS: SenderKey[] = SENDER.map((s) => ({ privateKey: s.key, isTaproot: s.taproot }));

const RECEIVERS = {
  bob: { keys: silentPaymentKeysFromSecrets(secret(0x31), secret(0x32)), labels: [1, 2] },
  carol: { keys: silentPaymentKeysFromSecrets(secret(0x41), secret(0x42)), labels: [] },
  alice: { keys: silentPaymentKeysFromSecrets(secret(0x21), secret(0x22)), labels: [] }, // the sender's own change (label 0)
} as const;
type Who = keyof typeof RECEIVERS | 'dave';
const { bob, carol, alice } = RECEIVERS;
/** Recipient list in caller order; groups interleave so that k is not the list position. */
const PLAN: readonly { to: string; who: Who; label: number | null; k: number; amount: bigint }[] = [
  { to: labeledAddress(bob.keys, SP_NET, 1), who: 'bob', label: 1, k: 0, amount: 30_000n },
  { to: silentPaymentAddress(carol.keys, SP_NET), who: 'carol', label: null, k: 0, amount: 30_000n },
  { to: silentPaymentAddress(bob.keys, SP_NET), who: 'bob', label: null, k: 1, amount: 12_000n },
  { to: changeAddress(alice.keys, SP_NET), who: 'alice', label: 0, k: 0, amount: 45_678n },
  { to: labeledAddress(bob.keys, SP_NET, 2), who: 'bob', label: 2, k: 2, amount: 30_000n },
  { to: silentPaymentAddress(bob.keys, SP_NET), who: 'bob', label: null, k: 3, amount: 7_000n },
];
const DAVE_SCRIPT = bytesToHex(concatBytes(Uint8Array.of(0x00, 0x14), hash160(publicKeyOf(secret(0x51)))));

interface Out {
  readonly amountSats: bigint;
  readonly scriptPubKey: string;
  readonly who: Who;
  readonly label: number | null;
  readonly k: number;
}

/** Derives the SP outputs FIRST (sender), then appends the plain output; returns outputs in derivation order. */
function deriveOutputs(): Out[] {
  const sp = createSilentPaymentOutputs({
    inputs: SENDER_KEYS,
    outpoints: SENDER.map(({ txid, vout }) => ({ txid, vout })),
    recipients: PLAN.map((p) => p.to),
    network: SP_NET,
  });
  expect(sp.map((o) => o.k)).toEqual(PLAN.map((p) => p.k)); // k counts per B_scan group, in recipient order
  const outs: Out[] = sp.map((o, i) => {
    const p = PLAN[i];
    if (p === undefined || o.recipientIndex !== i) throw new Error('recipient mapping');
    return { amountSats: p.amount, scriptPubKey: bytesToHex(taprootScriptPubKey(o.xOnlyPublicKey)), who: p.who, label: p.label, k: o.k };
  });
  return [...outs, { amountSats: 25_000n, scriptPubKey: DAVE_SCRIPT, who: 'dave', label: null, k: -1 }];
}

const view = (f: FoundOutput): { x: string; k: number; label: number | null } => ({ x: bytesToHex(f.xOnlyPublicKey), k: f.k, label: f.label });

function scan(who: keyof typeof RECEIVERS, inputs: readonly TxInput[], outputs: readonly Out[]): FoundOutput[] {
  const { keys, labels } = RECEIVERS[who];
  return scanTransaction(
    { scanSecret: keys.scanSecret, spendPublicKey: keys.spendPublicKey, labels: createLabelTable(keys.scanSecret, labels) },
    inputs,
    outputs.map((o) => hexToBytes(o.scriptPubKey)),
  );
}

/** Every receiver finds exactly its outputs, with the sender's k and label, and can spend each one; `order` maps back. */
function expectAllFound(inputs: readonly TxInput[], derived: readonly Out[], ordered: { items: Out[]; order: number[] }): void {
  expect([...ordered.order].sort((a, b) => a - b)).toEqual(derived.map((_, i) => i)); // a permutation: nothing dropped
  for (const who of ['bob', 'carol', 'alice'] as const) {
    const found = scan(who, inputs, ordered.items);
    const expected = derived
      .filter((o) => o.who === who)
      .sort((a, b) => a.k - b.k)
      .map((o) => ({ x: o.scriptPubKey.slice(4), k: o.k, label: o.label }));
    expect(found.map(view)).toEqual(expected);
    const keys: SilentPaymentKeys = RECEIVERS[who].keys;
    for (const f of found) {
      expect(bytesToHex(spendPrivateKey(keys.spendSecret, f.spendTweak).xOnlyPublicKey)).toBe(bytesToHex(f.xOnlyPublicKey));
      // README: "map payment-output metadata back by `order`"
      const pos = ordered.items.findIndex((o) => o.scriptPubKey === `5120${bytesToHex(f.xOnlyPublicKey)}`);
      const original = derived[ordered.order[pos] as number];
      expect({ who: original?.who, k: original?.k, label: original?.label }).toEqual({ who, k: f.k, label: f.label });
    }
  }
}

const orderedInputs = (strategy: OrderStrategy, seed: number): TxInput[] => orderInputs(NET, TX_INPUTS, strategy, seededRng(seed)).items;

describe('MH-BTC-5 orderOutputs after BIP-352 derivation: the real receiver still finds every output with its k and label', () => {
  const derived = deriveOutputs();

  it('bip69 and none (inputs ordered the same way)', () => {
    for (const strategy of ['bip69', 'none'] as const) {
      const ordered = orderOutputs(NET, derived, strategy);
      expectAllFound(orderedInputs(strategy, 1), derived, ordered);
    }
    // BIP-69 really moved the outputs (amount ascending), so the test is not the identity
    expect(orderOutputs(NET, derived, 'bip69').order).not.toEqual(derived.map((_, i) => i));
  });

  it('shuffle: 150 seeded permutations of outputs and inputs (property)', () => {
    const seen = new Set<string>();
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 0x7fff_ffff }), (seed) => {
        const ordered = orderOutputs(NET, derived, 'shuffle', seededRng(seed));
        seen.add(ordered.order.join(','));
        expectAllFound(orderedInputs('shuffle', seed ^ 0x5a5a), derived, ordered);
      }),
      { seed: 0x352, numRuns: 150 },
    );
    expect(seen.size).toBeGreaterThan(100);
  });

  it('shuffle with the platform CSPRNG', () => {
    for (let i = 0; i < 5; i++) expectAllFound(orderInputs(NET, TX_INPUTS, 'shuffle').items, derived, orderOutputs(NET, derived, 'shuffle'));
  });

  it('the scan is sensitive to a MISSING output, so being a permutation is what makes ordering safe (not vacuous)', () => {
    const withoutBobK1 = derived.filter((o) => !(o.who === 'bob' && o.k === 1));
    // BIP-352: "If an output P_i with i < k is omitted, the receiver will not be able to find outputs P_j where i < j <= k."
    expect(scan('bob', TX_INPUTS, orderOutputs(NET, withoutBobK1, 'bip69').items).map((f) => f.k)).toEqual([0]);
    expect(scan('carol', TX_INPUTS, withoutBobK1)).toHaveLength(1);
  });
});

// ---- the official BIP-352 vectors (as pinned in btc-silent-payments/test-vectors) ----

interface VinJson {
  txid: string;
  vout: number;
  scriptSig: string;
  txinwitness: string;
  prevout: { scriptPubKey: { hex: string } };
  private_key?: string;
}
interface CaseJson {
  comment: string;
  sending: { given: { vin: VinJson[]; recipients: { address: string; count?: number }[] }; expected: { outputs: string[][] } }[];
  receiving: {
    given: { vin: VinJson[]; outputs: string[]; key_material: { spend_priv_key: string; scan_priv_key: string }; labels: number[] };
    expected: { outputs?: { pub_key: string; priv_key_tweak: string }[]; n_outputs?: number };
  }[];
}

const vectorFile = join(dirname(createRequire(import.meta.url).resolve('@ghostpay/btc-silent-payments')), '..', 'test-vectors', 'send_and_receive_test_vectors.json');
const vectorBytes = readFileSync(vectorFile);
const CASES = JSON.parse(vectorBytes.toString('utf8')) as CaseJson[];
const txInputs = (vin: readonly VinJson[]): TxInput[] =>
  vin.map((v) => txInputFromHex({ txid: v.txid, vout: v.vout, scriptSig: v.scriptSig, txinwitness: v.txinwitness, prevoutScriptPubKey: v.prevout.scriptPubKey.hex }));

describe('MH-BTC-5 R2 with the official BIP-352 vectors: ordering after derivation keeps every vector passing', () => {
  it('is the pinned file (bitcoin/bips 130b8e0f) with 28 sending and 29 receiving vectors', () => {
    expect(bytesToHex(sha256(vectorBytes))).toBe('f5f9ed4afd76a1b76f3c70b1cbe67532f89abbe559f8e02d7fc3d8ecb93af4a1');
    expect(CASES.flatMap((c) => c.sending)).toHaveLength(28);
    expect(CASES.flatMap((c) => c.receiving)).toHaveLength(29);
  });

  it('sending: all 28 vectors, outputs ordered by bip69 and 20 shuffles, still equal one expected output SET', () => {
    let ordered = 0;
    let mustFail = 0;
    let orderChanged = 0;
    for (const s of CASES.flatMap((c) => c.sending)) {
      const inputs = txInputs(s.given.vin);
      const keys: SenderKey[] = [];
      s.given.vin.forEach((v, i) => {
        const eligible = extractInputPublicKey(inputs[i] as TxInput);
        if (eligible !== null && v.private_key !== undefined) keys.push({ privateKey: secretScalarFromBytes(hexToBytes(v.private_key)), isTaproot: eligible.isTaproot });
      });
      const recipients = s.given.recipients.flatMap((r) => Array<string>(r.count ?? 1).fill(r.address));
      const expectedSets = s.expected.outputs.map((set) => [...set].sort());
      if (expectedSets.length === 1 && expectedSets[0]?.length === 0) {
        mustFail++; // no eligible input, zero key sum or K_max exceeded: nothing to order
        continue;
      }
      const derived = createSilentPaymentOutputs({ inputs: keys, outpoints: inputs.map(({ txid, vout }) => ({ txid, vout })), recipients, network: 'mainnet' });
      const outs = derived.map((o, i) => ({ amountSats: BigInt(1000 + ((i * 7) % 3)), scriptPubKey: bytesToHex(taprootScriptPubKey(o.xOnlyPublicKey)) }));
      const runs = [orderOutputs(NET, outs, 'bip69'), ...Array.from({ length: 20 }, (_, seed) => orderOutputs(NET, outs, 'shuffle', seededRng(seed + 1)))];
      for (const r of runs) {
        const keysInTxOrder = r.items.map((o) => o.scriptPubKey.slice(4));
        expect(expectedSets).toContainEqual([...keysInTxOrder].sort());
        if (keysInTxOrder.join() !== outs.map((o) => o.scriptPubKey.slice(4)).join()) orderChanged++;
      }
      ordered++;
    }
    expect({ ordered, mustFail }).toEqual({ ordered: 25, mustFail: 3 });
    expect(orderChanged).toBeGreaterThan(0); // the comparison is a set comparison, and it was needed
  });

  it('receiving: all 29 vectors find the same outputs, k and tweaks with the outputs shuffled', () => {
    let scanned = 0;
    for (const r of CASES.flatMap((c) => c.receiving)) {
      const inputs = txInputs(r.given.vin);
      if (computeTransactionTweak(inputs) === null) {
        expect(r.expected.outputs ?? []).toEqual([]);
        continue;
      }
      const scanSecret = secretScalarFromBytes(hexToBytes(r.given.key_material.scan_priv_key));
      const keys = {
        scanSecret,
        spendPublicKey: publicKeyOf(secretScalarFromBytes(hexToBytes(r.given.key_material.spend_priv_key))),
        labels: createLabelTable(scanSecret, r.given.labels),
      };
      const outs = r.given.outputs.map((x) => ({ amountSats: 0n, scriptPubKey: bytesToHex(taprootScriptPubKey(hexToBytes(x))) }));
      const summary = (found: FoundOutput[]): string[] => found.map((f) => `${f.k}:${String(f.label)}:${bytesToHex(f.xOnlyPublicKey)}:${bytesToHex(unsafeRevealSecret(f.spendTweak))}`);
      const reference = summary(scanTransaction(keys, inputs, outs.map((o) => hexToBytes(o.scriptPubKey))));
      if (r.expected.n_outputs !== undefined) expect(reference).toHaveLength(r.expected.n_outputs);
      else expect(reference.map((s) => s.split(':')[2]).sort()).toEqual((r.expected.outputs ?? []).map((o) => o.pub_key).sort());
      for (const seed of [1, 2, 3]) {
        const shuffled = orderOutputs(NET, outs, 'shuffle', seededRng(seed)).items.map((o) => hexToBytes(o.scriptPubKey));
        const shuffledInputs = orderInputs(NET, inputs, 'shuffle', seededRng(seed + 10)).items;
        expect(summary(scanTransaction(keys, shuffledInputs, shuffled))).toEqual(reference);
      }
      scanned++;
    }
    expect(scanned).toBeGreaterThan(20);
  });
});
