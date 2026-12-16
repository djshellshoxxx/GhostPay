import { createHash } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { SettlementError } from './errors.js';
import {
  SETTLEMENT_STATES, TERMINAL_STATES, TRANSITIONS, assertRetryAllowed, canTransition, classifyInterruption, createIntent, encodeIntent,
  intentDigest, isTerminal, newIntentId, startLifecycle, transition, validateIntent, type LifecycleRecord, type SettlementIntent, type SettlementState,
} from './lifecycle.js';

const SEED = 0x11fec7c1e;
const code = async (f: () => unknown): Promise<string> => {
  try {
    await f();
  } catch (e) {
    if (e instanceof SettlementError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};
const seq = (bytes: Uint8Array): Uint8Array => bytes.map((_, i) => i);

const FIELDS = {
  providerId: 'mock-synthetic', operation: 'deposit', submission: 'self-submission', chainId: 31337,
  asset: '0x7e57000000000000000000000000000000000001', amount: 1_000_000n, recipient: '0x7e570000000000000000000000000000000000aa',
  createdAt: 1_800_000_000, expiresAt: 1_800_000_600,
} as const;
const INTENT: SettlementIntent = createIntent(FIELDS, seq);
const VECTOR = '["ghostpay.settlement-intent/v1","000102030405060708090a0b0c0d0e0f","mock-synthetic","deposit","self-submission","31337","0x7e57000000000000000000000000000000000001","1000000","0x7e570000000000000000000000000000000000aa","1800000000","1800000600"]';

describe('intent', () => {
  it('ids are 128-bit lowercase hex from getRandomValues', () => {
    expect(newIntentId(seq)).toBe('000102030405060708090a0b0c0d0e0f');
    const a = newIntentId();
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(newIntentId()).not.toBe(a);
  });

  it('refuses a broken random source (wrong length or all zero) and a missing one', async () => {
    expect(await code(() => newIntentId((b) => b))).toBe('RUNTIME_UNSUPPORTED');
    expect(await code(() => newIntentId(() => new Uint8Array(8).fill(1)))).toBe('RUNTIME_UNSUPPORTED');
    expect(await code(() => newIntentId(() => { throw new Error('no'); }))).toBe('RUNTIME_UNSUPPORTED');
  });

  it('canonical encoding matches the documented vector and SHA-256 matches an independent implementation', async () => {
    expect(new TextDecoder().decode(encodeIntent(INTENT))).toBe(VECTOR);
    const expected = 'sha256:' + createHash('sha256').update(VECTOR).digest('hex');
    expect(expected).toBe('sha256:3ce19744e8d97b3464ea85298746a086b442cabd6784a13e6d2fb96824ca7e29');
    expect(await intentDigest(INTENT)).toBe(expected);
  });

  it('digest needs crypto.subtle (fail closed)', async () => {
    expect(await code(() => intentDigest(INTENT, undefined as never))).toBe('NO_ERROR');
    expect(await code(() => intentDigest(INTENT, null))).toBe('RUNTIME_UNSUPPORTED');
  });

  it('validates every field', async () => {
    const bad: Partial<Record<keyof SettlementIntent, unknown>>[] = [
      { version: 2 }, { id: 'ABC' }, { id: '0'.repeat(31) }, { providerId: 'Mock' }, { operation: 'swap' }, { submission: 'carrier-pigeon' },
      { chainId: 1 }, { chainId: 5 }, { asset: '0xABC' }, { amount: 0n }, { amount: 1 }, { recipient: '' }, { recipient: 'a"b' },
      { recipient: 'x'.repeat(257) }, { createdAt: -1 }, { expiresAt: 1_800_000_000 }, { createdAt: 1.5 },
    ];
    for (const b of bad) expect(await code(() => validateIntent({ ...INTENT, ...b }))).toMatch(/^(INVALID_INPUT|MAINNET_REFUSED|CHAIN_NOT_ALLOWED|ASSET_INVALID|AMOUNT_INVALID|AMOUNT_OUT_OF_BOUNDS)$/);
    expect(await code(() => validateIntent(null))).toBe('INVALID_INPUT');
    expect(Object.isFrozen(validateIntent(INTENT))).toBe(true);
  });

  it('property: digest is injective over the fields that matter (no field collisions)', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.record({ amount: fc.bigInt({ min: 1n, max: 2n ** 120n }), recipient: fc.stringMatching(/^[A-Za-z0-9:._-]{1,40}$/), chainId: fc.constantFrom(31337, 11155111) }),
        fc.record({ amount: fc.bigInt({ min: 1n, max: 2n ** 120n }), recipient: fc.stringMatching(/^[A-Za-z0-9:._-]{1,40}$/), chainId: fc.constantFrom(31337, 11155111) }),
        async (a, b) => {
          const da = await intentDigest({ ...INTENT, ...a });
          const db = await intentDigest({ ...INTENT, ...b });
          const same = a.amount === b.amount && a.recipient === b.recipient && a.chainId === b.chainId;
          return same === (da === db);
        },
      ),
      { seed: SEED, numRuns: 1000 },
    );
  });
});

describe('state machine', () => {
  it('has the documented states, terminals and legal transitions', () => {
    expect(SETTLEMENT_STATES).toEqual(['draft', 'quoted', 'authorized', 'proving', 'proved', 'submitted', 'included', 'confirmed', 'failed', 'expired', 'abandoned']);
    expect(TERMINAL_STATES).toEqual(['confirmed', 'failed', 'expired', 'abandoned']);
    // R1 (W6-04): `abandoned` keeps two evidence-gated exits for an intent abandoned AFTER submission (late inclusion);
    // transition() refuses them otherwise. `submitted -> abandoned` is an edge that needs AbandonEvidence.
    for (const t of TERMINAL_STATES) expect(TRANSITIONS[t]).toEqual(t === 'abandoned' ? ['included', 'failed'] : []);
    expect(canTransition('draft', 'quoted')).toBe(true);
    expect(canTransition('draft', 'submitted')).toBe(false);
    expect(canTransition('submitted', 'expired')).toBe(false);
    expect(canTransition('submitted', 'abandoned')).toBe(true);
    expect(canTransition('bogus' as never, 'draft')).toBe(false);
  });

  it('walks the happy path with chain evidence after submission', () => {
    let r = startLifecycle('sha256:' + 'a'.repeat(64));
    for (const s of ['quoted', 'authorized', 'proving', 'proved', 'submitted'] as const) r = transition(r, s);
    expect(r.everSubmitted).toBe(true);
    r = transition(r, 'included', { reconciled: true });
    r = transition(r, 'confirmed', { reconciled: true });
    expect(isTerminal(r.state)).toBe(true);
    expect(Object.isFrozen(r)).toBe(true);
  });

  it('refuses illegal transitions and changes after submission without reconciliation', async () => {
    const r = startLifecycle('sha256:' + 'a'.repeat(64));
    expect(await code(() => transition(r, 'confirmed'))).toBe('ILLEGAL_TRANSITION');
    const sub = transition(transition(transition(r, 'quoted'), 'authorized'), 'submitted');
    expect(await code(() => transition(sub, 'failed'))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => transition(sub, 'included'))).toBe('RECONCILIATION_REQUIRED');
    expect(transition(sub, 'failed', { reconciled: true }).state).toBe('failed');
    expect(await code(() => startLifecycle('nope'))).toBe('INVALID_INPUT');
    expect(await code(() => transition({ ...r, state: 'weird' } as never, 'quoted'))).toBe('ILLEGAL_TRANSITION');
  });

  it('classifies interrupted operations; submitted-but-unknown MUST reconcile before retry', () => {
    expect(classifyInterruption('draft')).toMatchObject({ action: 'discard', mustReconcileBeforeRetry: false });
    expect(classifyInterruption('proving')).toMatchObject({ action: 'resume-or-abandon', mustReconcileBeforeRetry: false });
    expect(classifyInterruption('submitted')).toMatchObject({ action: 'reconcile-chain', mustReconcileBeforeRetry: true });
    expect(classifyInterruption('included')).toMatchObject({ action: 'reconcile-chain', mustReconcileBeforeRetry: true });
    expect(classifyInterruption('confirmed')).toMatchObject({ action: 'none' });
    expect(classifyInterruption('bogus' as never)).toMatchObject({ action: 'reconcile-chain', mustReconcileBeforeRetry: true });
  });

  it('retry only from failed/expired/abandoned; never from confirmed or in-flight states', async () => {
    const at = (state: SettlementState, everSubmitted = false): LifecycleRecord => ({ intentDigest: 'sha256:' + 'b'.repeat(64), state, everSubmitted });
    for (const s of ['failed', 'expired', 'abandoned'] as const) expect(await code(() => assertRetryAllowed(at(s)))).toBe('NO_ERROR');
    expect(await code(() => assertRetryAllowed(at('submitted', true)))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => assertRetryAllowed(at('included', true)))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => assertRetryAllowed(at('confirmed', true)))).toBe('ILLEGAL_TRANSITION');
    expect(await code(() => assertRetryAllowed(at('proving')))).toBe('ILLEGAL_TRANSITION');
  });

  it('fuzz: random transition sequences never violate the invariants', () => {
    const step = fc.record({ to: fc.constantFrom(...SETTLEMENT_STATES), reconciled: fc.boolean() });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 25 }), (steps) => {
        let r = startLifecycle('sha256:' + 'c'.repeat(64));
        for (const { to, reconciled } of steps) {
          const before = r;
          try {
            r = transition(r, to, { reconciled });
          } catch (e) {
            if (!(e instanceof SettlementError) || !['ILLEGAL_TRANSITION', 'RECONCILIATION_REQUIRED'].includes(e.code)) return false;
            continue;
          }
          if (isTerminal(before.state)) return false;
          if (!TRANSITIONS[before.state].includes(r.state)) return false;
          if ((before.state === 'submitted' || before.state === 'included') && !reconciled) return false;
          if (before.everSubmitted && (r.state === 'expired' || r.state === 'abandoned')) return false;
          if (before.everSubmitted && !r.everSubmitted) return false;
        }
        return true;
      }),
      { seed: SEED, numRuns: 3000 },
    );
  });
});
