import { afterEach, describe, expect, it } from 'vitest';
import { call, errCode, prepare, startHarness, type Harness } from './harness.testutil.js';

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
    expect({ status: again.status, code: errCode(again), sends: s.fake.sent.length }).toEqual({ status: 409, code: 'nonce_used', sends: 9 });
  });
});
