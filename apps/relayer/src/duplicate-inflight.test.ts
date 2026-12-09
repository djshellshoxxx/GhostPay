import { afterEach, describe, expect, it } from 'vitest';
import { call, CHAIN_ID, errCode, prepare, startHarness, type Harness } from './harness.testutil.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
});
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

describe('duplicate broadcast of an order whose first transaction is still unmined (R2-6)', () => {
  it('does not sign or broadcast a second transaction for an (owner, nonce) held by a timed-out, unmined send', async () => {
    const s = await startHarness();
    h = s;
    // First sweep S: broadcast with hot-key nonce 7, its receipt wait times out (congestion), the lane is freed.
    s.fake.receipt = { status: 'timeout', gasUsed: 0n };
    const { body } = await prepare(s, { nonce: 77n });
    const first = await call(s, 'POST', '/v1/sweep', body);
    expect(first.status).toBe(200);
    await settle();
    expect(s.fake.sent).toHaveLength(1);
    expect(s.logs.join('\n')).toContain('receipt_timeout');

    // Production reads order state and simulates at `latest` (viem readContract/simulateContract default). S is in
    // the mempool, not mined: on-chain `nonceUsed(owner, 77)` is still false and a simulation still passes.
    // FakeChain marks the nonce used at send time (a pending-state view); clear it to model `latest`.
    s.fake.used.clear();
    s.fake.lookup = null; // S has no receipt yet
    s.fake.pendingNonce = 8; // the node's pending count includes S (hot-key nonce 7)
    s.fake.receipt = { status: 'success', gasUsed: 100_000n };

    // The exact same signed order is posted again (retry or deliberate replay; the quote is still valid).
    const again = await call(s, 'POST', '/v1/sweep', body);
    await settle();

    const detail = {
      status: again.status,
      code: again.status === 200 ? 'none' : errCode(again),
      sends: s.fake.sent.length,
      orderNoncesSent: s.fake.sent.map((x) => x.call.sweep.nonce.toString()),
      hotNoncesSent: s.fake.sent.map((x) => x.opts.nonce),
    };
    // Correct behaviour: the relayer refuses (it already has a transaction for this order in flight) and signs nothing.
    expect(detail.sends, JSON.stringify(detail)).toBe(1);
    expect(detail.status, JSON.stringify(detail)).not.toBe(200);
  });

  it('refuses the same order while a send reconciled as broadcast (pending nonce above its nonce) is unmined', async () => {
    const s = await startHarness();
    h = s;
    s.fake.sendUnknown = { accepted: true, withHash: true };
    const { body } = await prepare(s, { nonce: 78n });
    const first = await call(s, 'POST', '/v1/sweep', body);
    expect(first.status).toBe(503);
    await settle();
    s.fake.sendUnknown = undefined;
    s.fake.used.clear();
    s.fake.lookup = null; // still unmined
    s.fake.pendingNonce = 8;
    const again = await call(s, 'POST', '/v1/sweep', body);
    await settle();
    const detail = { status: again.status, sends: s.fake.sent.length };
    expect(detail.sends, JSON.stringify(detail)).toBe(1);
    expect(detail.status, JSON.stringify(detail)).not.toBe(200);
  });

  it('still relays a different nonce for the same owner while the first is unmined', async () => {
    const s = await startHarness();
    h = s;
    s.fake.receipt = { status: 'timeout', gasUsed: 0n };
    const a = await prepare(s, { nonce: 80n });
    expect((await call(s, 'POST', '/v1/sweep', a.body)).status).toBe(200);
    await settle();
    s.fake.used.clear();
    s.fake.lookup = null;
    s.fake.pendingNonce = 8;
    const b = await prepare(s, { nonce: 81n });
    expect((await call(s, 'POST', '/v1/sweep', b.body)).status).toBe(200);
    expect(s.fake.sent).toHaveLength(2);
  });

  it('keeps refusing an order evicted from the receipt lookups (more than 8 timed-out sends) while it may still be mined', async () => {
    const s = await startHarness({ config: { breaker: { windowSize: 50, minSamples: 50, failureRatio: 0.9, cooldownSeconds: 60, probeTimeoutSeconds: 60 } } });
    h = s;
    s.fake.receipt = { status: 'timeout', gasUsed: 0n };
    const bodies: Record<string, unknown>[] = [];
    for (let i = 0; i < 9; i += 1) {
      const { body } = await prepare(s, { nonce: BigInt(200 + i) });
      bodies.push(body);
      expect((await call(s, 'POST', '/v1/sweep', body)).status).toBe(200);
      await settle();
    }
    expect(s.fake.sent).toHaveLength(9);
    // The first order has left the receipt lookups (the cap is 8). The node still reads `latest`: not mined, unused.
    s.fake.used.clear();
    s.fake.lookup = null;
    s.fake.pendingNonce = 40;
    s.fake.receipt = { status: 'success', gasUsed: 100_000n };
    const again = await call(s, 'POST', '/v1/sweep', bodies[0]);
    await settle();
    expect({ status: again.status, code: again.status === 200 ? 'none' : errCode(again), sends: s.fake.sent.length }).toEqual({
      status: 409, code: 'nonce_used', sends: 9,
    });
  });

  it('once the evicted order is mined the ordinary nonce-used handling applies and nothing is broadcast', async () => {
    const s = await startHarness({ config: { breaker: { windowSize: 50, minSamples: 50, failureRatio: 0.9, cooldownSeconds: 60, probeTimeoutSeconds: 60 } } });
    h = s;
    s.fake.receipt = { status: 'timeout', gasUsed: 0n };
    const bodies: Record<string, unknown>[] = [];
    for (let i = 0; i < 9; i += 1) {
      const { body } = await prepare(s, { nonce: BigInt(300 + i) });
      bodies.push(body);
      expect((await call(s, 'POST', '/v1/sweep', body)).status).toBe(200);
      await settle();
    }
    s.fake.lookup = null;
    s.fake.pendingNonce = 40;
    // The first order is now mined: on-chain nonceUsed is true (FakeChain kept it in `used`).
    const again = await call(s, 'POST', '/v1/sweep', bodies[0]);
    await settle();
    expect({ status: again.status, code: again.status === 200 ? 'none' : errCode(again), sends: s.fake.sent.length }).toEqual({ status: 409, code: 'nonce_used', sends: 9 });
  });
});

describe('the in-flight guard follows the order, not the receipt lookups (verification #3, #5, #6, #8)', () => {
  const noBreaker = { breaker: { windowSize: 50, minSamples: 50, failureRatio: 0.9, cooldownSeconds: 60, probeTimeoutSeconds: 60 } };
  const inflightSize = (s: Harness): number =>
    ((s.relayer.service as unknown as { chains: Map<number, { inflightOrders: Map<string, number> }> }).chains.get(CHAIN_ID) as { inflightOrders: Map<string, number> }).inflightOrders.size;

  it('#3 accepts a re-signed order with a fresh deadline once a dropped, never-mined send is past its deadline', async () => {
    const s = await startHarness({ config: noBreaker });
    h = s;
    s.fake.receipt = { status: 'timeout', gasUsed: 0n };
    const first = await prepare(s, { nonce: 400n });
    expect((await call(s, 'POST', '/v1/sweep', first.body)).status).toBe(200);
    await settle();
    // The transaction was dropped from the mempool: no receipt, the nonce is unused on chain.
    s.fake.used.clear();
    s.fake.lookup = null;
    s.clock.ms += 800_000; // past the first order's 600 s deadline
    s.fake.receipt = { status: 'success', gasUsed: 100_000n };
    const second = await prepare(s, { nonce: 400n });
    const r = await call(s, 'POST', '/v1/sweep', second.body);
    await settle();
    expect({ status: r.status, sends: s.fake.sent.length }).toEqual({ status: 200, sends: 2 });
  });

  it('#5 a mined revert settles the order: the same body is relayed again when the contract nonce is still unused', async () => {
    const s = await startHarness({ config: noBreaker });
    h = s;
    s.fake.receipt = { status: 'timeout', gasUsed: 0n };
    const { body } = await prepare(s, { nonce: 410n });
    expect((await call(s, 'POST', '/v1/sweep', body)).status).toBe(200);
    await settle();
    s.fake.lookup = { status: 'reverted', gasUsed: 100_000n }; // mined and reverted
    s.fake.used.clear(); // the contract nonce stays unused
    s.fake.receipt = { status: 'success', gasUsed: 100_000n };
    const again = await call(s, 'POST', '/v1/sweep', body);
    await settle();
    expect({ status: again.status, sends: s.fake.sent.length }).toEqual({ status: 200, sends: 2 });
    expect(inflightSize(s)).toBe(0);
  });

  it('#6 prunes an order past its deadline after the receipt lookups evicted it', async () => {
    const s = await startHarness({ config: noBreaker });
    h = s;
    s.fake.receipt = { status: 'timeout', gasUsed: 0n };
    const first = await prepare(s, { nonce: 500n });
    expect((await call(s, 'POST', '/v1/sweep', first.body)).status).toBe(200);
    await settle();
    for (let i = 1; i < 9; i += 1) {
      expect((await call(s, 'POST', '/v1/sweep', (await prepare(s, { nonce: BigInt(500 + i) })).body)).status).toBe(200);
      await settle();
    }
    expect(inflightSize(s)).toBe(9);
    s.fake.used.clear();
    s.fake.lookup = null;
    s.clock.ms += 800_000;
    s.fake.receipt = { status: 'success', gasUsed: 100_000n };
    const resigned = await prepare(s, { nonce: 500n });
    const r = await call(s, 'POST', '/v1/sweep', resigned.body);
    await settle();
    expect({ status: r.status, sends: s.fake.sent.length }).toEqual({ status: 200, sends: 10 });
    expect(inflightSize(s)).toBeLessThanOrEqual(1);
  });

  it('#8 an order that entered the lookups through the unknown-send reconcile is still refused after eviction', async () => {
    const s = await startHarness({ config: noBreaker });
    h = s;
    s.fake.sendUnknown = { accepted: true, withHash: true };
    const first = await prepare(s, { nonce: 600n });
    expect((await call(s, 'POST', '/v1/sweep', first.body)).status).toBe(503);
    await settle();
    s.fake.sendUnknown = undefined;
    s.fake.used.clear();
    s.fake.lookup = null;
    s.fake.pendingNonce = 8; // the node holds it: reconciled as broadcast, unmined
    s.fake.receipt = { status: 'timeout', gasUsed: 0n };
    // The next job reconciles it into the lookups; eight more timeouts then push it out.
    for (let i = 1; i <= 9; i += 1) {
      expect((await call(s, 'POST', '/v1/sweep', (await prepare(s, { nonce: BigInt(600 + i) })).body)).status).toBe(200);
      await settle();
    }
    s.fake.used.clear();
    s.fake.lookup = null;
    const sent = s.fake.sent.length;
    const again = await call(s, 'POST', '/v1/sweep', first.body);
    await settle();
    expect({ status: again.status, code: again.status === 200 ? 'none' : errCode(again), sends: s.fake.sent.length }).toEqual({ status: 409, code: 'nonce_used', sends: sent });
  });

  it('a late receipt of the first, dropped send does not release the guard of the re-signed order that replaced it', async () => {
    const s = await startHarness({ config: noBreaker });
    h = s;
    s.fake.receipt = { status: 'timeout', gasUsed: 0n };
    const first = await prepare(s, { nonce: 700n });
    const firstReply = await call(s, 'POST', '/v1/sweep', first.body);
    expect(firstReply.status).toBe(200);
    const tx1 = (firstReply.json as { txHash: `0x${string}` }).txHash;
    await settle();
    // The first send was dropped; its deadline and grace pass; the order is re-signed with a fresh deadline.
    s.fake.used.clear();
    s.fake.lookup = null;
    s.clock.ms += 800_000;
    const second = await prepare(s, { nonce: 700n });
    const secondReply = await call(s, 'POST', '/v1/sweep', second.body);
    expect(secondReply.status).toBe(200);
    const tx2 = (secondReply.json as { txHash: `0x${string}` }).txHash;
    await settle();
    expect(inflightSize(s)).toBe(1);
    // Now a LATE receipt for tx1 appears (reverted); tx2 is still unmined. The next job reconciles before its guard.
    s.fake.lookupByHash.set(tx1, { status: 'reverted', gasUsed: 100_000n });
    s.fake.lookupByHash.set(tx2, null);
    s.fake.used.clear();
    const again = await call(s, 'POST', '/v1/sweep', second.body);
    await settle();
    expect({ status: again.status, code: again.status === 200 ? 'none' : errCode(again), sends: s.fake.sent.length }).toEqual({ status: 409, code: 'nonce_used', sends: 2 });
    expect(inflightSize(s)).toBe(1);
  });

  it('keeps the guard for a 120 s grace after the order deadline, then releases it', async () => {
    const s = await startHarness({ config: noBreaker });
    h = s;
    s.fake.receipt = { status: 'timeout', gasUsed: 0n };
    expect((await call(s, 'POST', '/v1/sweep', (await prepare(s, { nonce: 800n })).body)).status).toBe(200);
    await settle();
    s.fake.used.clear();
    s.fake.lookup = null;
    s.clock.ms += 660_000; // 60 s past the 600 s deadline, inside the grace
    const duringGrace = await call(s, 'POST', '/v1/sweep', (await prepare(s, { nonce: 800n })).body);
    expect({ status: duringGrace.status, code: duringGrace.status === 200 ? 'none' : errCode(duringGrace) }).toEqual({ status: 409, code: 'nonce_used' });
    s.clock.ms += 60_000; // exactly the deadline plus 120 s: the entry is still kept
    const atBoundary = await call(s, 'POST', '/v1/sweep', (await prepare(s, { nonce: 800n })).body);
    expect({ status: atBoundary.status, code: atBoundary.status === 200 ? 'none' : errCode(atBoundary) }).toEqual({ status: 409, code: 'nonce_used' });
    s.clock.ms += 1; // one millisecond later it is released
    s.fake.receipt = { status: 'success', gasUsed: 100_000n };
    const afterGrace = await call(s, 'POST', '/v1/sweep', (await prepare(s, { nonce: 800n })).body);
    expect(afterGrace.status).toBe(200);
  });
});
