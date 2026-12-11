// Local, synthetic qualification. Each iteration counts once after all its assertions succeed.
// Setting P13_CAMPAIGN_SEED to a different nonzero uint32 selects another deterministic campaign.
import assert from 'node:assert/strict';
import { it } from 'vitest';
import { P13Error } from '../../errors.js';
import { seededBytes } from '../../fixtures.testutil.js';
import { guarded } from '../../lifecycle.js';
import { buildCase } from '../evidence.testutil.js';
import { grossForAmount, protocolFixedTerms, splitTransferred } from '../fee-terms.js';
import { parseInputProof } from '../input-proof.js';
import type { FeeTermsV1 } from '../model.js';
import { assertSameStatement, checkCalldataBinding, decodePayerStatement } from '../statement.js';

const rawSeed = process.env['P13_CAMPAIGN_SEED'] ?? '131210';
const seed = Number(rawSeed);
assert(/^[1-9]\d*$/.test(rawSeed) && Number.isSafeInteger(seed) && seed <= 0xffff_ffff, 'expected a nonzero uint32 seed');
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const errorCode = (code: string) => (err: unknown) => err instanceof P13Error && err.code === code;
const maxU64 = (1n << 64n) - 1n;

function report(lane: string, completed: number, startMs: number, measurements: Record<string, number>): void {
  const wallMs = performance.now() - startMs;
  console.log(JSON.stringify({ lane, seed, completed, wallMs: +wallMs.toFixed(1),
    processPeakRssKiB: process.resourceUsage().maxRSS, ...measurements }));
}

it('checks 100,000 distinct CT-1 parser inputs', () => {
  const rng = seededBytes(seed);
  const start = performance.now();
  let completed = 0;
  let accepted = 0;
  for (; completed < 100_000; completed++) {
    // Vary the opaque handle prefix and canonical signature scalars. The prefix also includes a unique case index.
    const signers = 1 + (rng(1)[0]! % 8);
    let bytes = rng(2 + 32 + 65 * signers + 1);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    bytes[0] = 1;
    bytes[1] = signers;
    view.setUint32(2, completed);
    bytes[23] = 0;
    view.setBigUint64(24, 31337n);
    bytes[32] = 5;
    bytes[33] = 0;
    for (let offset = 34; offset < bytes.length - 1; offset += 65) {
      bytes[offset] = 1;
      bytes[offset + 32] = 1;
      bytes[offset + 64] = 27 + (bytes[offset + 64]! % 2);
    }
    bytes[bytes.length - 1] = 0;
    const kind = completed % 9;
    switch (kind) {
      case 2: bytes[0] = 0; break;
      case 3: bytes[1] = signers + 1; break;
      case 4: bytes[32] = 4; break;
      case 5: bytes[98] = 0; break;
      case 6: bytes.fill(0, 66, 98); break;
      case 7: bytes[bytes.length - 1] = 1; break;
      case 8: bytes = bytes.subarray(0, bytes.length - 1); break;
    }
    const expected = { chainId: 31337, amountHandle: '0x' + hex(bytes.subarray(2, 34)) };
    if (kind < 2) {
      const parsed = parseInputProof(bytes, expected);
      assert.deepEqual(parsed.handles, [expected.amountHandle]);
      assert.equal(parsed.signatures.length, signers);
      accepted++;
    } else {
      assert.throws(() => parseInputProof(bytes, expected), errorCode('P13_RECORD_INVALID'), `parser case ${completed}`);
    }
  }
  report('parser', completed, start, { accepted, refused: completed - accepted });
});

it('checks 50,000 fee equations with both fee bearers', () => {
  const rng = seededBytes(seed);
  const start = performance.now();
  let completed = 0;
  let overflows = 0;
  const rates = new Set<number>();
  for (; completed < 50_000; completed++) {
    const rate = 900 + (completed % 2300);
    const senderPays = Math.floor(completed / 2300) % 2 === 0;
    const terms: FeeTermsV1 = { ...protocolFixedTerms(senderPays ? 'payer_pays' : 'seller_pays'), ratePpm: rate, rateSource: 'sampled' };
    rates.add(rate);
    // Insert a distinct 16-bit case index into 48 seeded bits, keeping ordinary amounts outside sampled-fee dust.
    const upper = BigInt('0x' + hex(rng(6)));
    const amount = ((upper === 0n ? 1n : upper) << 16n) + BigInt(completed);
    const oracleFee = (gross: bigint) => (gross / 1_000_000n) * BigInt(rate) + ((gross % 1_000_000n) * BigInt(rate)) / 1_000_000n;
    if (senderPays && amount > maxU64 - oracleFee(maxU64)) {
      assert.throws(() => grossForAmount(amount, terms), errorCode('P13_AMOUNT_RANGE'));
      overflows++;
      continue;
    }
    const gross = grossForAmount(amount, terms);
    const { net, fee } = splitTransferred(gross, terms);
    assert.equal(fee, oracleFee(gross));
    assert.equal(gross, net + fee);
    if (senderPays) {
      assert.equal(net, amount);
      assert(gross - 1n - oracleFee(gross - 1n) < amount, 'sender debit must be minimal');
    } else {
      assert.equal(gross, amount);
    }
  }
  // Deliberately exercise exact boundaries regardless of random draws. These controls do not increment the count.
  for (const rate of [900, 2500, 3199]) {
    const terms = { ...protocolFixedTerms('payer_pays'), ratePpm: rate, rateSource: 'sampled' as const };
    assert.equal(splitTransferred(0n, terms).fee, 0n);
    assert.equal(splitTransferred(maxU64, terms).fee, maxU64 * BigInt(rate) / 1_000_000n);
    assert.throws(() => grossForAmount(maxU64, terms), errorCode('P13_AMOUNT_RANGE'));
  }
  assert.equal(rates.size, 2300);
  report('arithmetic', completed, start, { rates: rates.size, overflows });
});

it('refuses 10,000 changes to transaction and authorization fields', () => {
  const rng = seededBytes(seed);
  const fx = buildCase('seller-pays-1e6');
  const proof = Uint8Array.from(Buffer.from(fx.p.inputProof.slice(2), 'hex'));
  const tx = fx.evidence('payer').tx!;
  const start = performance.now();
  let completed = 0;
  let transactionMutations = 0;
  for (; completed < 10_000; completed++) {
    const hexWord = completed.toString(16).padStart(8, '0') + hex(rng(28));
    const word = '0x' + hexWord;
    const digest = 'sha256:' + hexWord;
    const address = '0x' + hexWord.slice(0, 40);
    const original = decodePayerStatement({ ...fx.statement, recordId: hexWord.slice(0, 32) });
    const lane = completed % 12;
    if (lane < 4) {
      checkCalldataBinding(original, tx, proof);
      if (lane === 0) assert.throws(() => checkCalldataBinding(original, { ...tx, from: address }, proof), errorCode('P13_RECORD_INVALID'));
      if (lane === 1) assert.throws(() => checkCalldataBinding(original, { ...tx, to: address }, proof), errorCode('P13_MANIFEST_MISMATCH'));
      if (lane === 2) assert.throws(() => checkCalldataBinding(original, { ...tx, chainId: tx.chainId + completed + 1 }, proof), errorCode('P13_MANIFEST_MISMATCH'));
      if (lane === 3) assert.throws(() => checkCalldataBinding(original, { ...tx, value: (BigInt(tx.value) + BigInt(completed) + 1n).toString() }, proof), errorCode('P13_RECORD_INVALID'));
      transactionMutations++;
    } else {
      const changes = [
        { assetDigest: digest }, { invoiceDigest: 'keccak256:' + hexWord }, { intentNonce: word }, { inputProofDigest: digest },
        { planDigest: digest }, { disclosureDigest: digest }, { commitments: { ...original.commitments, fee: digest } },
        { feeTerms: { ...original.feeTerms, responsibility: 'sender' } },
      ];
      const changed = decodePayerStatement({ ...original, ...changes[lane - 4] });
      assertSameStatement(original, decodePayerStatement({ ...original }));
      assert.throws(() => assertSameStatement(original, changed), errorCode('P13_RECORD_CONFLICT'));
    }
  }
  report('binding', completed, start, { transactionMutations, statementMutations: completed - transactionMutations });
});

it('checks 10,000 concurrent verifier completions against cancellation, session and deadline', async () => {
  const rng = seededBytes(seed);
  const fx = buildCase('seller-pays-1e6');
  const evidence = fx.evidence('seller');
  const start = performance.now();
  const cancelDelaysMs: number[] = [];
  const verifierLatencyMs: number[] = [];
  let completed = 0;
  let stale = 0;
  let cancelled = 0;
  let delivered = 0;
  const batchSize = 8;
  while (completed < 10_000) {
    const epochAtStart = completed + 1;
    let epoch = epochAtStart;
    let now = completed;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const operations = Array.from({ length: batchSize }, (_, lane) => {
      const controller = new AbortController();
      const byte = rng(1)[0]!;
      const isCancelled = (byte & 1) === 1;
      const deadline = now + ((byte >> 1) % 4);
      const ctx = { operationId: String(completed + lane), sessionEpoch: epochAtStart, deadlineMs: deadline, signal: controller.signal };
      const pending = guarded(ctx, { current: () => epoch }, () => now, async () => {
        // All eight operations suspend together before delivering results. Each runs the actual receipt verifier.
        const verifyStart = performance.now();
        const verdict = await fx.seller(evidence);
        verifierLatencyMs.push(performance.now() - verifyStart);
        assert.equal(verdict.state, 'verified');
        await barrier;
        return verdict;
      });
      return { controller, isCancelled, deadline, pending };
    });
    // Exercise a relock of the shared session, individual cancellation, expiration and still-current operations in one group.
    const elapsed = rng(1)[0]! % 4;
    now += elapsed;
    if (rng(1)[0]! % 4 === 0) epoch++;
    const abortStarted = performance.now();
    for (const op of operations) if (op.isCancelled) op.controller.abort();
    release();
    const results = await Promise.allSettled(operations.map((op) => op.pending));
    for (const [lane, outcome] of results.entries()) {
      const op = operations[lane]!;
      if (op.isCancelled || epoch !== epochAtStart || now > op.deadline) {
        assert.equal(outcome.status, 'rejected');
        const code = op.isCancelled ? 'P13_CANCELLED' : 'P13_STALE';
        assert(errorCode(code)(outcome.reason), `lifecycle case ${completed + lane}`);
        if (op.isCancelled) { cancelled++; cancelDelaysMs.push(performance.now() - abortStarted); } else { stale++; }
      } else {
        assert.equal(outcome.status, 'fulfilled');
        assert.equal(outcome.value.reason, 'delivered');
        delivered++;
      }
    }
    completed += results.length;
  }
  assert(delivered > 0 && stale > 0 && cancelled > 0);
  assert.equal(verifierLatencyMs.length, completed);
  verifierLatencyMs.sort((a, b) => a - b);
  cancelDelaysMs.sort((a, b) => a - b);
  report('lifecycle', completed, start, { batchSize, delivered, stale, cancelled,
    sellerVerifierP50Ms: +verifierLatencyMs[Math.floor(completed * 0.50)]!.toFixed(3),
    sellerVerifierP95Ms: +verifierLatencyMs[Math.floor(completed * 0.95)]!.toFixed(3),
    abortToBatchObservationP95Ms: +cancelDelaysMs[Math.floor(cancelDelaysMs.length * 0.95)]!.toFixed(3) });
});
