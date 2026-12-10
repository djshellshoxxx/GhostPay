import { describe, expect, it } from 'vitest';
import {
  advancePendingWait,
  createPendingWait,
  pollPolicy,
  resolvePendingProposal,
} from './compat.js';

const SAFE_HASH = '0x' + '11'.repeat(32);
const TX_HASH_A = '0x' + 'aa'.repeat(32);
const TX_HASH_B = '0x' + 'bb'.repeat(32);

describe('PendingRef proposal resolution lifecycle (SMART-2 / SMART-3)', () => {
  it('txHash starts directly verifiable and confirms on success receipt', () => {
    const start = createPendingWait({
      kind: 'txHash',
      hash: TX_HASH_A.toUpperCase().replace('0X', '0x'),
      policy: pollPolicy(false, 60_000),
      createdAtMs: 1_000,
    });
    expect(start.ok).toBe(true);
    if (!start.ok) return;
    expect(start.value.verifiableTxHash).toBe(TX_HASH_A);
    expect(start.value.status).toBe('waiting');

    const done = advancePendingWait(start.value, { receipt: 'success' }, 2_000);
    expect(done.ok && done.value.status).toBe('confirmed');
  });

  it('SMART-3: refuses finalizing an unresolved safeTxHash or userOpHash before resolution to txHash', () => {
    for (const kind of ['safeTxHash', 'userOpHash'] as const) {
      const start = createPendingWait({
        kind,
        hash: SAFE_HASH,
        policy: pollPolicy(true),
        createdAtMs: 10_000,
      });
      expect(start.ok).toBe(true);
      if (!start.ok) continue;
      expect(start.value.verifiableTxHash).toBeNull();
      expect(start.value.status).toBe('awaiting-signers');

      // Cannot confirm or revert without first resolving to a verifiable on-chain txHash.
      expect(advancePendingWait(start.value, { receipt: 'success' }, 20_000).ok).toBe(false);
      expect(advancePendingWait(start.value, { receipt: 'reverted' }, 20_000).ok).toBe(false);

      // Waiting days without timeout still stays awaiting-signers (SMART-2).
      const later = advancePendingWait(start.value, { receipt: 'none' }, 10_000 + 7 * 24 * 3600 * 1000);
      expect(later.ok && later.value.status).toBe('awaiting-signers');
    }
  });

  it('resolves safeTxHash to a single txHash, rejects equivocation, and allows confirmation', () => {
    const start = createPendingWait({
      kind: 'safeTxHash',
      hash: SAFE_HASH,
      policy: pollPolicy(true),
      createdAtMs: 10_000,
    });
    if (!start.ok) throw new Error(start.error);

    // Invalid txHash or rolled-back clock rejected.
    expect(resolvePendingProposal(start.value, '0x1234', 15_000).ok).toBe(false);
    expect(resolvePendingProposal(start.value, TX_HASH_A, 9_999).ok).toBe(false);

    const resolved = resolvePendingProposal(
      start.value,
      TX_HASH_A.toUpperCase().replace('0X', '0x'),
      15_000,
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.value.verifiableTxHash).toBe(TX_HASH_A);
    expect(resolved.value.resolvedAtMs).toBe(15_000);

    // Idempotent same-hash resolution succeeds.
    expect(resolvePendingProposal(resolved.value, TX_HASH_A, 16_000)).toEqual({
      ok: true,
      value: resolved.value,
    });

    // Equivocation (resolving to a different txHash) fails closed.
    expect(resolvePendingProposal(resolved.value, TX_HASH_B, 16_000).ok).toBe(false);

    // Once resolved, receipt confirmation works and terminal state becomes sticky.
    const confirmed = advancePendingWait(resolved.value, { receipt: 'success' }, 20_000);
    expect(confirmed.ok && confirmed.value.status).toBe('confirmed');
    if (!confirmed.ok) return;
    expect(advancePendingWait(confirmed.value, { receipt: 'reverted' }, 25_000)).toEqual({
      ok: true,
      value: confirmed.value,
    });
    expect(resolvePendingProposal(confirmed.value, TX_HASH_B, 25_000).ok).toBe(false);
  });

  it('supports user cancellation, proposal drop, EOA timeout, and rejects bad inputs', () => {
    expect(
      createPendingWait({
        kind: 'bad',
        hash: SAFE_HASH,
        policy: pollPolicy(true),
        createdAtMs: 0,
      }).ok,
    ).toBe(false);
    expect(
      createPendingWait({
        kind: 'txHash',
        hash: TX_HASH_A,
        policy: pollPolicy(false),
        createdAtMs: -1,
      }).ok,
    ).toBe(false);

    const contract = createPendingWait({
      kind: 'safeTxHash',
      hash: SAFE_HASH,
      policy: pollPolicy(true),
      createdAtMs: 1_000,
    });
    if (!contract.ok) throw new Error(contract.error);
    const stopped = advancePendingWait(contract.value, { receipt: 'none', userStopped: true }, 2_000);
    expect(stopped.ok && stopped.value.status).toBe('stopped');
    if (stopped.ok) {
      expect(resolvePendingProposal(stopped.value, TX_HASH_A, 3_000).ok).toBe(false);
    }

    const dropped = advancePendingWait(contract.value, { receipt: 'none', dropped: true }, 2_000);
    expect(dropped.ok && dropped.value.status).toBe('dropped');

    const eoa = createPendingWait({
      kind: 'txHash',
      hash: TX_HASH_A,
      policy: pollPolicy(false, 5_000),
      createdAtMs: 1_000,
    });
    if (!eoa.ok) throw new Error(eoa.error);
    const timedOut = advancePendingWait(eoa.value, { receipt: 'none' }, 6_000);
    expect(timedOut.ok && timedOut.value.status).toBe('timed-out');
    const rollbackTimeout = advancePendingWait(eoa.value, { receipt: 'none' }, 500);
    expect(rollbackTimeout.ok && rollbackTimeout.value.status).toBe('timed-out');
    expect(advancePendingWait(eoa.value, { receipt: 'success' }, NaN).ok).toBe(false);
    expect(createPendingWait(null as unknown as Parameters<typeof createPendingWait>[0]).ok).toBe(false);
    expect(
      createPendingWait({
        kind: 'txHash',
        hash: TX_HASH_A,
        policy: { timeoutMs: -1, intervalMs: 1000, label: 'confirming', cancellable: true },
        createdAtMs: 0,
      }).ok,
    ).toBe(false);
    expect(
      createPendingWait({
        kind: 'txHash',
        hash: TX_HASH_A,
        policy: { timeoutMs: null, intervalMs: 0, label: 'awaiting-signers', cancellable: true },
        createdAtMs: 0,
      }).ok,
    ).toBe(false);
    expect(
      createPendingWait({
        kind: 'txHash',
        hash: TX_HASH_A,
        policy: { timeoutMs: null, intervalMs: 1000, label: 'bad' as 'confirming', cancellable: true },
        createdAtMs: 0,
      }).ok,
    ).toBe(false);
    expect(advancePendingWait(eoa.value, { receipt: 'bad' as 'none' }, 2_000).ok).toBe(false);
  });
});
