import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkAsync, expectDetected } from '../test/torqaKit';
import { cancelClipboardCleanup, copyClipboardText, MAX_CLIPBOARD_CLEAR_MS, type ClipboardPort } from './clipboardPrivacy';

// Milestone G (fuzz): clipboard cleanup scheduling with fake timers, preference changes (cancel) and foreign clipboard writes.
const AREA = 'clipboardPrivacy';
afterEach(() => { cancelClipboardCleanup(); vi.useRealTimers(); });

type Op =
  | { readonly t: 'copy'; readonly clearMs: number; readonly v: number }
  | { readonly t: 'copy2'; readonly clearMs: number; readonly v: number }
  | { readonly t: 'cancel' }
  | { readonly t: 'copyThenCancel'; readonly clearMs: number; readonly v: number }
  | { readonly t: 'advance'; readonly ms: number }
  | { readonly t: 'external'; readonly v: number };
const clearMsArb = fc.oneof(fc.constantFrom(0, 999, 1000, 1001, 30_000, MAX_CLIPBOARD_CLEAR_MS, MAX_CLIPBOARD_CLEAR_MS + 1, -1, Number.NaN, 1500.5), fc.integer({ min: 1000, max: MAX_CLIPBOARD_CLEAR_MS }));
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ t: fc.constant('copy' as const), clearMs: clearMsArb, v: fc.nat(3) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant('copy2' as const), clearMs: clearMsArb, v: fc.nat(3) }) },
  { weight: 2, arbitrary: fc.constant({ t: 'cancel' as const }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('copyThenCancel' as const), clearMs: clearMsArb, v: fc.nat(3) }) },
  { weight: 4, arbitrary: fc.record({ t: fc.constant('advance' as const), ms: fc.integer({ min: 0, max: 200_000 }) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant('external' as const), v: fc.nat(3) }) },
);

interface CopyRec { readonly epoch: number; readonly value: string; readonly clearMs: number; readonly at: number }

async function runClipboard(ops: readonly Op[], opts: { readonly ignoreCancel?: boolean } = {}): Promise<string[]> {
  vi.useFakeTimers();
  cancelClipboardCleanup();
  const violations: string[] = [];
  let content = '';
  let cancels = 0;
  let now = 0;
  let last: CopyRec | undefined;
  let externalSince = false;
  let seq = 0;
  const port: ClipboardPort = {
    readText: () => Promise.resolve(content),
    writeText: (text) => {
      if (text === '') {
        // A clear: only for a copy made after the latest preference change, only after its delay, only over its own text.
        if (last === undefined) violations.push('clear without a copy');
        else {
          if (last.epoch !== cancels) violations.push('clear for a copy made before a cancel');
          if (content !== last.value) violations.push('clear overwrote content that is not the copied text');
          if (!(Number.isSafeInteger(last.clearMs) && last.clearMs >= 1000 && last.clearMs <= MAX_CLIPBOARD_CLEAR_MS)) violations.push('clear scheduled for an invalid delay');
          if (now - last.at < last.clearMs) violations.push('clear before its delay elapsed');
        }
      }
      content = text;
      return Promise.resolve();
    },
  };
  const values = ['alpha', 'bravo', 'charlie', 'delta'];
  const startCopy = (clearMs: number, v: number): Promise<void> => {
    const value = `${values[v]!}-${seq++}`;
    const rec: CopyRec = { epoch: cancels, value, clearMs, at: now };
    // The write happens synchronously inside copyClipboardText's first turn, so `last` tracks the newest write.
    last = rec; externalSince = false;
    return copyClipboardText(value, port, clearMs).catch(() => undefined);
  };
  for (const op of ops) {
    if (op.t === 'copy') await startCopy(op.clearMs, op.v);
    else if (op.t === 'copy2') await Promise.all([startCopy(op.clearMs, op.v), startCopy(op.clearMs, (op.v + 1) % 4)]);
    else if (op.t === 'copyThenCancel') {
      // A preference change while the write is still in flight: the copy must not schedule a cleanup the user has just cancelled.
      const pending = startCopy(op.clearMs, op.v);
      if (opts.ignoreCancel !== true) cancelClipboardCleanup();
      cancels++;
      await pending;
    }
    else if (op.t === 'cancel') { if (opts.ignoreCancel !== true) cancelClipboardCleanup(); cancels++; }
    else if (op.t === 'advance') { now += op.ms; await vi.advanceTimersByTimeAsync(op.ms); }
    else { content = `external-${op.v}`; externalSince = true; }
  }
  // Drain: past every possible deadline.
  const before = content;
  now += MAX_CLIPBOARD_CLEAR_MS + 1000;
  await vi.advanceTimersByTimeAsync(MAX_CLIPBOARD_CLEAR_MS + 1000);
  // Liveness: an uncancelled, valid, undisturbed copy is cleared once its delay has passed.
  if (last !== undefined && last.epoch === cancels && !externalSince && before === last.value && Number.isSafeInteger(last.clearMs) && last.clearMs >= 1000 && last.clearMs <= MAX_CLIPBOARD_CLEAR_MS && content !== '') violations.push('valid undisturbed copy was never cleared');
  if (vi.getTimerCount() !== 0) violations.push(`${vi.getTimerCount()} timers left`);
  return violations;
}

describe('clipboard cleanup scheduling', () => {
  it('never clears after a cancel, before its delay, or over foreign content; clears undisturbed valid copies; leaves no timers', async () => {
    await checkAsync({ area: AREA, property: 'clipboard-cleanup', campaign: 'consent', baseRuns: 60, seedOffset: 80 }, fc.array(opArb, { minLength: 1, maxLength: 16 }), async (ops) => {
      expect(await runClipboard(ops)).toEqual([]);
    });
  });

  it('control: the oracle flags a cleanup that ignores cancellation', async () => {
    await expectDetected(fc.array(opArb, { minLength: 1, maxLength: 16 }), async (ops) => {
      const v = await runClipboard(ops, { ignoreCancel: true });
      if (v.length > 0) throw new Error(v.join());
    }, 20261209, 400);
  });
});
