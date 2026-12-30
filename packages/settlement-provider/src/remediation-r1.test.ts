// R1 regression tests (GP-RAILGUN-01 remediation round 1, work package A). Each test name starts with the finding id.
import { createHash, createHmac, generateKeyPairSync, sign, verify } from 'node:crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MAX_APPROVAL_SECONDS, assertBoundActivation, encodeApprovalRecord, evaluateActivation, evaluateBoundActivation, type ActivationBinding,
  type ApprovalVerifier, type OwnerApprovalRecord,
} from './activation.js';
import { CONFORMANCE_CHECK_IDS, runProviderConformance } from './conformance.js';
import { SETTLEMENT_ERROR_CODES, SettlementError } from './errors.js';
import { assertQuoteUnchanged, encodeFeeDisclosure, feeDisclosureDigest, type FeeDisclosure } from './fees.js';
import { InMemoryIntentJournal, SettlementGuard, type IntentJournalPort, type JournalRecord } from './journal.js';
import {
  MIN_PUBLIC_TESTNET_CONFIRMATIONS, ON_CHAIN_PENDING_STATES, PRE_SUBMISSION_STATES, SETTLEMENT_STATES, TRANSITIONS, assertRetryAllowed, classifyRecord,
  createIntent, digestFields, encodeIntentContent, intentContentKey, lifecycleInvariantViolation, reconciliationPath, sha256Digest, startLifecycle,
  transition, transitionTo, validateAbandonEvidence, type AbandonEvidence, type LifecycleRecord, type SettlementIntent, type SettlementState,
} from './lifecycle.js';
import { SYNTHETIC_FIXTURES, SYNTHETIC_NOW, createMockProvider } from './mock.js';
import { canonicalAddress, canonicalRecipientAddress } from './network.js';
import { validateDescriptor, type PreparedOperation, type ProviderDescriptor, type SettlementProvider } from './provider.js';
import { RUNTIME_FEATURES, RUNTIME_PROFILES, detectRuntime, detectRuntimeAsync, explainMissing, type RuntimeGlobals } from './runtime.js';

const NOW = SYNTHETIC_NOW;
const D1 = 'sha256:' + '1'.repeat(64);
const D2 = 'sha256:' + '2'.repeat(64);
const D3 = 'sha256:' + '3'.repeat(64);
const bytes = (...b: number[]): Uint8Array => new Uint8Array(b);
const code = async (f: () => unknown): Promise<string> => {
  try {
    await f();
  } catch (e) {
    if (e instanceof SettlementError) return e.code;
    throw e;
  }
  return 'NO_ERROR';
};

/** Sufficient evidence for a deposit on the local chain (finality depth 1). */
const EVIDENCE: AbandonEvidence = Object.freeze({
  chainId: 31337, operation: 'deposit', submittedAtBlock: 100, checkedAtBlock: 101, minConfirmations: 1, receiptFound: false, nullifiersUnspent: null, userAcknowledged: true,
});
const SPEND_EVIDENCE: AbandonEvidence = { ...EVIDENCE, operation: 'private-transfer', nullifiersUnspent: true };

async function submitted(g: SettlementGuard, d = D1): Promise<JournalRecord> {
  const r = await g.acquire(d, bytes());
  return g.advance(d, r.version, 'submitted', bytes(1));
}

// ------------------------------------------------------------------------------------------------------------ W6-04

describe('W6-04: evidence-gated exit from submitted', () => {
  it('W6-04: a submitted intent leaves only with sufficient chain evidence (PoC: abandon was ILLEGAL_TRANSITION)', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    expect(await code(() => g.advance(D1, sub.version, 'abandoned', bytes()))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => g.advance(D1, sub.version, 'abandoned', bytes(), { reconciled: true }))).toBe('RECONCILIATION_REQUIRED');
    const ab = await g.advance(D1, sub.version, 'abandoned', bytes(2), { reconciled: true, abandonEvidence: EVIDENCE });
    expect(ab).toMatchObject({ state: 'abandoned', everSubmitted: true, version: sub.version + 1 });
  });

  it('W6-04: insufficient, unacknowledged or malformed evidence is refused', async () => {
    const r = transition(transition(startLifecycle(D1), 'quoted'), 'authorized');
    const sub = transition(r, 'submitted');
    const ab = (e: unknown): Promise<string> => code(() => transition(sub, 'abandoned', { reconciled: true, abandonEvidence: e as AbandonEvidence }));
    expect(await ab(undefined)).toBe('RECONCILIATION_REQUIRED');
    expect(await ab({ ...EVIDENCE, checkedAtBlock: 100 })).toBe('RECONCILIATION_REQUIRED');
    expect(await ab({ ...EVIDENCE, chainId: 11155111, minConfirmations: MIN_PUBLIC_TESTNET_CONFIRMATIONS - 1, checkedAtBlock: 200 })).toBe('RECONCILIATION_REQUIRED');
    expect(await ab({ ...EVIDENCE, receiptFound: true })).toBe('RECONCILIATION_REQUIRED');
    expect(await ab({ ...EVIDENCE, nullifiersUnspent: true })).toBe('RECONCILIATION_REQUIRED');
    expect(await ab({ ...SPEND_EVIDENCE, nullifiersUnspent: null })).toBe('RECONCILIATION_REQUIRED');
    expect(await ab({ ...SPEND_EVIDENCE, nullifiersUnspent: false })).toBe('RECONCILIATION_REQUIRED');
    expect(await ab({ ...EVIDENCE, userAcknowledged: false })).toBe('CONSENT_REQUIRED');
    expect(await ab({ ...EVIDENCE, chainId: 1 })).toBe('MAINNET_REFUSED');
    expect(await ab({ ...EVIDENCE, chainId: 5 })).toBe('CHAIN_NOT_ALLOWED');
    expect(await ab({ ...EVIDENCE, operation: 'swap' })).toBe('INVALID_INPUT');
    expect(await ab({ ...EVIDENCE, submittedAtBlock: -1 })).toBe('INVALID_INPUT');
    expect(await ab({ ...EVIDENCE, minConfirmations: 0 })).toBe('INVALID_INPUT');
    expect(await ab({ ...EVIDENCE, minConfirmations: 1.5 })).toBe('INVALID_INPUT');
    expect(transition(sub, 'abandoned', { reconciled: true, abandonEvidence: SPEND_EVIDENCE }).state).toBe('abandoned');
    const pub = { ...SPEND_EVIDENCE, chainId: 11155111, minConfirmations: 12, submittedAtBlock: 1000, checkedAtBlock: 1012 };
    expect(validateAbandonEvidence(pub)).toEqual(pub);
    expect(Object.isFrozen(validateAbandonEvidence(pub))).toBe(true);
  });

  it('W6-04: after abandoning, retry is allowed and the record no longer counts as possibly on chain', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    const ab = await g.advance(D1, sub.version, 'abandoned', bytes(), { reconciled: true, abandonEvidence: EVIDENCE });
    expect(await code(() => assertRetryAllowed(ab))).toBe('NO_ERROR');
    const [o] = await g.open();
    expect(o?.interruption).toMatchObject({ action: 'watch-late-inclusion', mustReconcileBeforeRetry: false });
    expect(ON_CHAIN_PENDING_STATES.includes(o!.record.state)).toBe(false);
  });

  it('W6-04: late inclusion after abandon is still recorded (abandoned -> included -> confirmed), and abandoned -> failed', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    const ab = await g.advance(D1, sub.version, 'abandoned', bytes(), { reconciled: true, abandonEvidence: EVIDENCE });
    expect(await code(() => g.release(D1, ab.version))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => g.advance(D1, ab.version, 'included', bytes()))).toBe('RECONCILIATION_REQUIRED');
    const late = await g.advanceTo(D1, ab.version, 'confirmed', bytes(), { reconciled: true });
    expect(late).toMatchObject({ state: 'confirmed', everSubmitted: true, version: ab.version + 2 });
    expect((await g.release(D1, late.version)).released).toBe(true);

    await submitted(g, D2);
    const ab2 = await g.advance(D2, 2, 'abandoned', bytes(), { reconciled: true, abandonEvidence: EVIDENCE });
    const failed = await g.advance(D2, ab2.version, 'failed', bytes(), { reconciled: true });
    expect((await g.release(D2, failed.version)).released).toBe(true);
  });

  it('W6-04: an intent abandoned before submission stays final', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    await g.acquire(D1, bytes());
    const ab = await g.advance(D1, 1, 'abandoned', bytes());
    expect(await code(() => g.advance(D1, ab.version, 'included', bytes(), { reconciled: true }))).toBe('ILLEGAL_TRANSITION');
    expect(await code(() => g.advance(D1, ab.version, 'failed', bytes(), { reconciled: true }))).toBe('ILLEGAL_TRANSITION');
    expect((await g.release(D1, ab.version)).released).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------------------ W6-13

function seeded(records: JournalRecord[]): InMemoryIntentJournal {
  const j = new InMemoryIntentJournal();
  for (const r of records) void j.putIfAbsent(r);
  return j;
}

describe('W6-13: journal record invariants', () => {
  it('W6-13: an inconsistent record fails closed instead of hiding (PoC: submitted+released was dropped, proved+everSubmitted abandoned)', async () => {
    const base = { version: 3, payload: bytes() };
    const g = new SettlementGuard(seeded([
      { ...base, intentDigest: D1, state: 'submitted', everSubmitted: true, released: true },
      { ...base, intentDigest: D2, state: 'proved', everSubmitted: true, released: false },
    ]));
    expect(await code(() => g.open())).toBe('INVALID_INPUT');
    expect(await code(() => g.advance(D2, 3, 'abandoned', bytes()))).toBe('INVALID_INPUT');
    expect(await code(() => g.advance(D1, 3, 'included', bytes(), { reconciled: true }))).toBe('INVALID_INPUT');
  });

  it('W6-13: every inconsistent combination is named; consistent ones pass', () => {
    const v = (state: string, everSubmitted: unknown, released?: unknown): string | null => lifecycleInvariantViolation({ state, everSubmitted, ...(released === undefined ? {} : { released }) });
    for (const s of PRE_SUBMISSION_STATES) expect(v(s, true)).toMatch(/contradicts everSubmitted/);
    expect(v('expired', true)).toMatch(/contradicts everSubmitted/);
    for (const s of [...ON_CHAIN_PENDING_STATES, 'confirmed']) expect(v(s, false)).toMatch(/requires everSubmitted/);
    expect(v('submitted', true, true)).toMatch(/released in non-terminal/);
    expect(v('abandoned', true, true)).toMatch(/cannot be released/);
    expect(v('nope', false)).toBe('unknown state');
    expect(v('failed', 'yes')).toBe('everSubmitted is not a boolean');
    expect(v('failed', true, 'yes')).toBe('released is not a boolean');
    expect(lifecycleInvariantViolation(null as never)).toBe('record is not an object');
    for (const [s, e, r] of [['failed', true, true], ['failed', false, true], ['abandoned', false, true], ['confirmed', true, true], ['abandoned', true, false], ['proving', false, false]] as const) {
      expect(v(s, e, r)).toBeNull();
    }
  });

  it('W6-13: classifyRecord and assertRetryAllowed reconcile whenever the record is inconsistent', async () => {
    const at = (state: SettlementState, everSubmitted: boolean): LifecycleRecord => ({ intentDigest: D1, state, everSubmitted });
    expect(classifyRecord(at('proved', true))).toMatchObject({ action: 'reconcile-chain', mustReconcileBeforeRetry: true });
    expect(classifyRecord(at('proved', false))).toMatchObject({ action: 'resume-or-abandon' });
    expect(classifyRecord(null as never)).toMatchObject({ action: 'reconcile-chain' });
    expect(classifyRecord(at('abandoned', false))).toMatchObject({ action: 'none' });
    expect(await code(() => assertRetryAllowed(at('abandoned', true)))).toBe('NO_ERROR');
    expect(await code(() => assertRetryAllowed(at('expired', true)))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => assertRetryAllowed(at('proved', true)))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => transition(at('proved', true), 'abandoned'))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => assertRetryAllowed(at('weird' as never, false)))).toBe('RECONCILIATION_REQUIRED');
  });
});

// ------------------------------------------------------------------------------------------------------------ W6-09

const SECRET = new Uint8Array(32).fill(7);
const PAY = { providerId: 'mock-synthetic', operation: 'deposit', submission: 'self-submission', chainId: 31337, asset: SYNTHETIC_FIXTURES.asset.address, amount: 1_000_000n,
  recipient: SYNTHETIC_FIXTURES.recipient, createdAt: NOW, expiresAt: NOW + 600 } as const;

describe('W6-09: duplicate guard on payment content', () => {
  it('W6-09: two intents for the same payment get different digests but the same keyed content key (HMAC known-answer)', async () => {
    const a = createIntent(PAY);
    const b = createIntent({ ...PAY, createdAt: NOW + 5, expiresAt: NOW + 700 });
    expect(a.id).not.toBe(b.id);
    const ka = await intentContentKey(a, SECRET);
    expect(await intentContentKey(b, SECRET)).toBe(ka);
    // R2 (REG-02): content encoding v2 leaves the submission mode out.
    const content = '["ghostpay.settlement-content/v2","mock-synthetic","deposit","31337","0x7e57000000000000000000000000000000000001","1000000","0x7e570000000000000000000000000000000000aa"]';
    expect(new TextDecoder().decode(encodeIntentContent(a))).toBe(content);
    expect(ka).toBe('hmac-sha256:' + createHmac('sha256', SECRET).update(content).digest('hex'));
    expect(await intentContentKey(createIntent({ ...PAY, amount: 1_000_001n }), SECRET)).not.toBe(ka);
    expect(await intentContentKey(a, new Uint8Array(32).fill(8))).not.toBe(ka);
    expect(await code(() => intentContentKey(a, new Uint8Array(15)))).toBe('INVALID_INPUT');
    expect(await code(() => intentContentKey(a, 'secret' as never))).toBe('INVALID_INPUT');
    expect(await code(() => intentContentKey(a, SECRET, null))).toBe('RUNTIME_UNSUPPORTED');
    const short = { importKey: () => Promise.resolve({}), sign: () => Promise.resolve(new ArrayBuffer(16)) };
    expect(await code(() => intentContentKey(a, SECRET, short))).toBe('RUNTIME_UNSUPPORTED');
  });

  it('W6-09: the same payment cannot be authorized twice while the first is open (PoC: both reached submitted)', async () => {
    const journal = new InMemoryIntentJournal();
    const g = new SettlementGuard(journal);
    const key = await intentContentKey(createIntent(PAY), SECRET);
    const other = await intentContentKey(createIntent({ ...PAY, amount: 2n }), SECRET);
    await g.acquire(D1, bytes(), { contentKey: key });
    expect(await code(() => g.acquire(D2, bytes(), { contentKey: key }))).toBe('DUPLICATE_AUTHORIZATION');
    expect(await journal.get(D2)).toBeUndefined();
    expect((await g.acquire(D3, bytes(), { contentKey: other })).contentKey).toBe(other);
    const sub = await g.advance(D1, 1, 'submitted', bytes());
    expect(await code(() => g.acquire(D2, bytes(), { contentKey: key }))).toBe('DUPLICATE_AUTHORIZATION');
    const conf = await g.advanceTo(D1, sub.version, 'confirmed', bytes(), { reconciled: true });
    expect(await code(() => g.acquire(D2, bytes(), { contentKey: key }))).toBe('DUPLICATE_AUTHORIZATION');
    await g.release(D1, conf.version);
    expect((await g.acquire(D2, bytes(), { contentKey: key })).state).toBe('authorized');
    // Without options the guard is per digest only (unchanged behaviour).
    expect((await g.acquire('sha256:' + '4'.repeat(64), bytes())).contentKey).toBeUndefined();
  });

  it('W6-09: a failed or abandoned earlier attempt does not block a retry of the same payment', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const key = await intentContentKey(createIntent(PAY), SECRET);
    await g.acquire(D1, bytes(), { contentKey: key });
    await g.advance(D1, 1, 'failed', bytes());
    expect((await g.acquire(D2, bytes(), { contentKey: key })).state).toBe('authorized');
    const sub = await g.advance(D2, 1, 'submitted', bytes());
    await g.advance(D2, sub.version, 'abandoned', bytes(), { reconciled: true, abandonEvidence: EVIDENCE });
    expect((await g.acquire(D3, bytes(), { contentKey: key })).state).toBe('authorized');
  });

  it('W6-09: exclusive mode refuses while any intent is in progress or may be on chain (deposits included)', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    await g.acquire(D1, bytes());
    expect(await code(() => g.acquire(D2, bytes(), { exclusive: true }))).toBe('DUPLICATE_AUTHORIZATION');
    const sub = await g.advance(D1, 1, 'submitted', bytes());
    expect(await code(() => g.acquire(D2, bytes(), { exclusive: true }))).toBe('RECONCILIATION_REQUIRED');
    const inc = await g.advance(D1, sub.version, 'included', bytes(), { reconciled: true });
    expect(await code(() => g.acquire(D2, bytes(), { exclusive: true }))).toBe('RECONCILIATION_REQUIRED');
    await g.advance(D1, inc.version, 'confirmed', bytes(), { reconciled: true });
    expect((await g.acquire(D2, bytes(), { exclusive: true, contentKey: 'hmac-sha256:' + 'a'.repeat(64) })).state).toBe('authorized');
    expect(await code(() => g.acquire(D3, bytes(), { exclusive: false }))).toBe('NO_ERROR');
  });

  it('W6-09: racing tabs with the same payment: at most one authorization proceeds, losers are abandoned', async () => {
    for (let round = 0; round < 20; round++) {
      const journal = new InMemoryIntentJournal();
      const g = new SettlementGuard(journal);
      const key = 'hmac-sha256:' + 'b'.repeat(64);
      const digests = Array.from({ length: 6 }, (_, i) => 'sha256:' + String(i + 1).repeat(64));
      const results = await Promise.all(digests.map((d) => code(() => g.acquire(d, bytes(), { contentKey: key }))));
      expect(results.filter((c) => c === 'NO_ERROR').length).toBeLessThanOrEqual(1);
      expect(results.every((c) => c === 'NO_ERROR' || c === 'DUPLICATE_AUTHORIZATION')).toBe(true);
      const live = (await journal.list()).filter((r) => r.state === 'authorized');
      expect(live.length).toBe(results.filter((c) => c === 'NO_ERROR').length);
    }
  });

  it('W6-09: the post-insert check catches a conflicting record that appears after the pre-check', async () => {
    const inner = new InMemoryIntentJournal();
    let lists = 0;
    const racing: IntentJournalPort = {
      get: (d) => inner.get(d), putIfAbsent: (r) => inner.putIfAbsent(r), compareAndSet: (d, v, n) => inner.compareAndSet(d, v, n),
      list: async () => {
        lists++;
        // Another tab inserts the same payment between our pre-check (list 1) and post-check (list 2).
        if (lists === 2) await inner.putIfAbsent({ intentDigest: D2, version: 1, state: 'authorized', everSubmitted: false, released: false, payload: bytes(), contentKey: 'hmac-sha256:' + 'c'.repeat(64) });
        return inner.list();
      },
    };
    const g = new SettlementGuard(racing);
    expect(await code(() => g.acquire(D1, bytes(), { contentKey: 'hmac-sha256:' + 'c'.repeat(64) }))).toBe('DUPLICATE_AUTHORIZATION');
    expect((await inner.get(D1))?.state).toBe('abandoned');
    const broken = new SettlementGuard({ ...racing, list: () => (lists++ === 3 ? Promise.resolve(inner.list()) : Promise.reject(new Error('quota'))) });
    expect(await code(() => broken.acquire(D3, bytes(), { exclusive: true }))).toBe('JOURNAL_UNAVAILABLE');
  });

  it('W6-09: malformed options and malformed stored content keys fail closed', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    expect(await code(() => g.acquire(D1, bytes(), null as never))).toBe('INVALID_INPUT');
    expect(await code(() => g.acquire(D1, bytes(), { contentKey: 'amount=5;to=bob' }))).toBe('INVALID_INPUT');
    expect(await code(() => g.acquire(D1, bytes(), { exclusive: 'yes' as never }))).toBe('INVALID_INPUT');
    const bad = new SettlementGuard(seeded([{ intentDigest: D1, version: 1, state: 'authorized', everSubmitted: false, released: false, payload: bytes(), contentKey: 'plain:text' }]));
    expect(await code(() => bad.open())).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------------- W6-07 / W6S-10

const DESC: ProviderDescriptor = validateDescriptor({
  id: 'example-provider', family: 'mock', version: '0.1.0', interfaceVersion: 1, maturity: 'research', enabledByDefault: false,
  chainIds: [31337, 11155111], maxAmount: 10n ** 30n, eligibilityNotRequiredOn: [], runtime: ['bigint'],
  requiredFeeKinds: { deposit: [], 'private-transfer': [], withdrawal: [], 'exit-to-origin': [] }, provenance: ['synthetic'],
});
const DEPLOYMENT = 'sha256:' + 'd'.repeat(64);
const BOUND: OwnerApprovalRecord = {
  approvalId: 'owner-2026-12-16-r1', scope: 'example-provider', chainIds: [11155111], issuedAt: NOW - 60, expiresAt: NOW + 3600, deploymentDigest: DEPLOYMENT, providerVersion: '0.1.0',
};
const keys = generateKeyPairSync('ed25519');
const signed = (a: OwnerApprovalRecord): OwnerApprovalRecord => ({ ...a, signature: sign(null, encodeApprovalRecord(a), keys.privateKey).toString('base64') });
/** Example verifier: Ed25519 over the canonical bytes under a pinned public key (the real scheme is an owner decision). */
const ed25519: ApprovalVerifier = (canonical, record) => record.signature !== undefined && verify(null, canonical, keys.publicKey, Buffer.from(record.signature, 'base64'));
const sepolia = (verifier?: ApprovalVerifier): ActivationBinding => ({ deploymentDigest: DEPLOYMENT, deploymentStatus: 'owner-approved', ...(verifier === undefined ? {} : { verifier }) });

describe('W6-07: approval validity from issuedAt and deployment binding', () => {
  it('W6-07: a far-future approval with issuedAt never self-activates (PoC: refused today, enabled 300 days later)', () => {
    const far = { approvalId: 'owner-approval-far', scope: 'example-provider', chainIds: [31337], expiresAt: NOW + 365 * 86400 };
    expect(evaluateActivation(DESC, 31337, far, NOW).enabled).toBe(false);
    expect(evaluateActivation(DESC, 31337, { ...far, issuedAt: NOW }, NOW + 300 * 86400).enabled).toBe(false);
    // Residual of the legacy (unbound) form: without issuedAt the old behaviour remains; the bound form refuses it.
    expect(evaluateActivation(DESC, 31337, far, NOW + 300 * 86400).enabled).toBe(true);
    expect(evaluateActivation(DESC, 31337, { ...far, issuedAt: NOW + 10 }, NOW).enabled).toBe(false);
    expect(evaluateActivation(DESC, 31337, { ...far, expiresAt: NOW + 3600, issuedAt: NOW - MAX_APPROVAL_SECONDS }, NOW).enabled).toBe(false);
    expect(evaluateActivation(DESC, 31337, { ...far, expiresAt: NOW + 3600, issuedAt: NOW }, NOW).enabled).toBe(true);
    expect(evaluateActivation(DESC, 31337, { ...far, issuedAt: 'today' } as never, NOW).enabled).toBe(false);
    expect(evaluateActivation(DESC, 31337, { ...far, expiresAt: NOW + 60, deploymentDigest: 'sha1:x' }, NOW).enabled).toBe(false);
  });

  it('W6-07: the bound form needs issuedAt, the exact deployment digest, the provider version and an owner-approved status off 31337', async () => {
    const ok = signed(BOUND);
    expect((await evaluateBoundActivation(DESC, 11155111, ok, NOW, sepolia(ed25519))).enabled).toBe(true);
    const refusedFor = async (a: unknown, b: unknown = sepolia(ed25519), chainId = 11155111): Promise<string> => {
      const r = await evaluateBoundActivation(DESC, chainId, a as OwnerApprovalRecord, NOW, b as ActivationBinding);
      return r.enabled ? 'ENABLED' : r.reason;
    };
    const { issuedAt: _i, ...noIssued } = BOUND;
    void _i;
    expect(await refusedFor(noIssued)).toMatch(/not bound/);
    expect(await refusedFor(signed({ ...BOUND, providerVersion: '0.2.0' }))).toMatch(/provider version/);
    expect(await refusedFor(signed({ ...BOUND, deploymentDigest: 'sha256:' + 'e'.repeat(64) }))).toMatch(/another deployment/);
    expect(await refusedFor(ok, { ...sepolia(ed25519), deploymentStatus: 'testnet-candidate' })).toMatch(/not owner-approved/);
    expect(await refusedFor(ok, { ...sepolia(ed25519), deploymentDigest: 'nope' })).toMatch(/binding malformed/);
    expect(await refusedFor(ok, { ...sepolia(ed25519), deploymentStatus: 'live' })).toMatch(/binding malformed/);
    expect(await refusedFor(ok, { ...sepolia(), verifier: 'trust-me' })).toMatch(/binding malformed/);
    expect(await refusedFor(ok, null)).toMatch(/binding missing/);
    expect(await refusedFor(signed({ ...BOUND, issuedAt: NOW + 1 }))).toMatch(/issued in the future/);
    expect(await refusedFor(ok, sepolia(ed25519), 1)).toMatch(/mainnet/);
    expect(await evaluateBoundActivation(DESC, 11155111, undefined, NOW, sepolia(ed25519))).toMatchObject({ enabled: false, code: 'PROVIDER_DISABLED' });
    // Local chain: synthetic deployments activate without a verifier; the decision says it is not authenticated.
    const local = { ...BOUND, chainIds: [31337] };
    expect(await evaluateBoundActivation(DESC, 31337, local, NOW, { deploymentDigest: DEPLOYMENT, deploymentStatus: 'synthetic' })).toMatchObject({ enabled: true, authenticated: false });
    expect(await evaluateBoundActivation(DESC, 31337, signed(local), NOW, { deploymentDigest: DEPLOYMENT, deploymentStatus: 'synthetic', verifier: ed25519 })).toMatchObject({ enabled: true, authenticated: true });
  });
});

describe('W6S-10: approval records must be authenticated off the local chain', () => {
  it('W6S-10: a runtime-supplied (unsigned or tampered) record is refused; a record verified by the injected verifier is accepted', async () => {
    expect(await code(() => assertBoundActivation(DESC, 11155111, BOUND, NOW, sepolia()))).toBe('ACTIVATION_REFUSED');
    expect((await evaluateBoundActivation(DESC, 11155111, BOUND, NOW, sepolia())).reason).toMatch(/verifier is required/);
    expect(await code(() => assertBoundActivation(DESC, 11155111, BOUND, NOW, sepolia(ed25519)))).toBe('ACTIVATION_REFUSED');
    const ok = signed(BOUND);
    const tampered = { ...ok, expiresAt: ok.expiresAt + 60 };
    expect(await code(() => assertBoundActivation(DESC, 11155111, tampered, NOW, sepolia(ed25519)))).toBe('ACTIVATION_REFUSED');
    expect(await code(() => assertBoundActivation(DESC, 11155111, ok, NOW, sepolia(() => { throw new Error('hsm offline'); })))).toBe('ACTIVATION_REFUSED');
    expect(await code(() => assertBoundActivation(DESC, 11155111, ok, NOW, sepolia(() => 'yes' as never)))).toBe('ACTIVATION_REFUSED');
    expect(await code(() => assertBoundActivation(DESC, 11155111, ok, NOW, sepolia(() => Promise.resolve(false))))).toBe('ACTIVATION_REFUSED');
    expect(await assertBoundActivation(DESC, 11155111, ok, NOW, sepolia(ed25519))).toMatchObject({ enabled: true, authenticated: true, approvalId: ok.approvalId });
    expect(await code(() => assertBoundActivation(DESC, 11155111, undefined, NOW, sepolia(ed25519)))).toBe('PROVIDER_DISABLED');
  });

  it('W6S-10: canonical approval encoding (the signed bytes) is fixed and excludes the signature', async () => {
    const text = '["ghostpay.owner-approval/v1","owner-2026-12-16-r1","example-provider","11155111","1799999940","1800003600","' + DEPLOYMENT + '","0.1.0"]';
    expect(new TextDecoder().decode(encodeApprovalRecord(BOUND))).toBe(text);
    expect(encodeApprovalRecord(signed(BOUND))).toEqual(encodeApprovalRecord(BOUND));
    expect(await code(() => encodeApprovalRecord({ ...BOUND, scope: 'Has Spaces' }))).toBe('INVALID_INPUT');
    expect(await code(() => encodeApprovalRecord({ ...BOUND, chainIds: [0] }))).toBe('INVALID_INPUT');
    expect(await code(() => encodeApprovalRecord({ ...BOUND, signature: 'a b' }))).toBe('INVALID_INPUT');
    expect(await code(() => encodeApprovalRecord(null as never))).toBe('INVALID_INPUT');
  });

  it('W6S-10: a record whose getters change between reads cannot pass one check and fail another', async () => {
    let reads = 0;
    const shifty = { ...signed(BOUND) } as Record<string, unknown>;
    Object.defineProperty(shifty, 'scope', { enumerable: true, get: () => (++reads === 1 ? 'example-provider' : 'other') });
    const r = await evaluateBoundActivation(DESC, 11155111, shifty as never, NOW, sepolia(ed25519));
    expect(reads).toBe(1);
    expect(r.enabled).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------------------ RG-REC-05

describe('RG-REC-05: recovery recommendedState can be applied through the guard', () => {
  it('RG-REC-05: submitted -> confirmed is not a direct edge (PoC: ILLEGAL_TRANSITION), advanceTo steps through included', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    expect(await code(() => g.advance(D1, sub.version, 'confirmed', bytes(), { reconciled: true }))).toBe('ILLEGAL_TRANSITION');
    expect(reconciliationPath(sub, 'confirmed')).toEqual(['included', 'confirmed']);
    const done = await g.advanceTo(D1, sub.version, 'confirmed', bytes(), { reconciled: true });
    expect(done).toMatchObject({ state: 'confirmed', version: sub.version + 2 });
    const open = await g.open();
    expect(open.map((o) => o.interruption.action)).toEqual(['none']);
  });

  it('RG-REC-05: every recommendedState the restore can return applies to a real InMemoryIntentJournal', async () => {
    // Recovery outcomes (settlement-railgun restore.ts): confirmed | included | failed for intents that left the device,
    // abandoned for write-ahead records that never did, null (no move) otherwise.
    const cases: [SettlementState, SettlementState, number][] = [
      ['submitted', 'confirmed', 2], ['submitted', 'included', 1], ['submitted', 'failed', 1], ['included', 'confirmed', 1], ['included', 'failed', 1],
      ['included', 'included', 0], ['authorized', 'abandoned', 1], ['proving', 'abandoned', 1], ['proved', 'abandoned', 1], ['confirmed', 'confirmed', 0], ['failed', 'failed', 0],
    ];
    for (const [from, to, steps] of cases) {
      const g = new SettlementGuard(new InMemoryIntentJournal());
      let r = await g.acquire(D1, bytes());
      const walk: Record<string, SettlementState[]> = {
        authorized: [], proving: ['proving'], proved: ['proving', 'proved'], submitted: ['submitted'], included: ['submitted', 'included'], confirmed: ['submitted', 'included', 'confirmed'],
        failed: ['submitted', 'failed'],
      };
      for (const s of walk[from]!) r = await g.advance(D1, r.version, s, bytes(), { reconciled: true });
      const after = await g.advanceTo(D1, r.version, to, bytes(9), { reconciled: true });
      expect([from, to, after.state, after.version - r.version]).toEqual([from, to, to, steps]);
    }
  });

  it('RG-REC-05: impossible targets are refused without any write; the pure form matches', async () => {
    const g = new SettlementGuard(new InMemoryIntentJournal());
    const sub = await submitted(g);
    expect(await code(() => g.advanceTo(D1, sub.version, 'expired', bytes(), { reconciled: true }))).toBe('ILLEGAL_TRANSITION');
    expect(await code(() => g.advanceTo(D1, sub.version, 'confirmed', bytes()))).toBe('RECONCILIATION_REQUIRED');
    expect(await code(() => g.advanceTo(D1, sub.version + 5, 'confirmed', bytes(), { reconciled: true }))).toBe('JOURNAL_CONFLICT');
    expect(await code(() => g.advanceTo(D1, sub.version, 'confirmed', 'x' as never))).toBe('INVALID_INPUT');
    expect((await g.advanceTo(D1, sub.version, 'submitted', bytes())).version).toBe(sub.version);
    expect(reconciliationPath({ state: 'proved', everSubmitted: false }, 'failed')).toBeNull();
    expect(reconciliationPath({ state: 'abandoned', everSubmitted: false }, 'confirmed')).toBeNull();
    expect(reconciliationPath({ state: 'abandoned', everSubmitted: true }, 'confirmed')).toEqual(['included', 'confirmed']);
    expect(reconciliationPath({ state: 'proved', everSubmitted: true }, 'abandoned')).toBeNull();
    expect(reconciliationPath({ state: 'submitted', everSubmitted: true }, 'bogus' as never)).toBeNull();
    expect(reconciliationPath(null as never, 'failed')).toBeNull();
    const pure = transitionTo({ intentDigest: D1, state: 'submitted', everSubmitted: true }, 'confirmed', { reconciled: true });
    expect(pure).toEqual({ intentDigest: D1, state: 'confirmed', everSubmitted: true });
    expect(await code(() => transitionTo(pure, 'failed', { reconciled: true }))).toBe('ILLEGAL_TRANSITION');
    const rel = await g.advanceTo(D1, sub.version, 'failed', bytes(), { reconciled: true });
    await g.release(D1, rel.version);
    expect(await code(() => g.advanceTo(D1, rel.version + 1, 'failed', bytes()))).toBe('ILLEGAL_TRANSITION');
  });

  it('RG-REC-05: a lost race in the middle of a path leaves a legal intermediate state', async () => {
    const inner = new InMemoryIntentJournal();
    let cas = 0;
    const flaky: IntentJournalPort = { get: (d) => inner.get(d), putIfAbsent: (r) => inner.putIfAbsent(r), list: () => inner.list(),
      compareAndSet: (d, v, n) => (++cas === 3 ? Promise.resolve(false) : inner.compareAndSet(d, v, n)) };
    const g = new SettlementGuard(flaky);
    const sub = await submitted(g);
    expect(await code(() => g.advanceTo(D1, sub.version, 'confirmed', bytes(), { reconciled: true }))).toBe('JOURNAL_CONFLICT');
    expect((await inner.get(D1))?.state).toBe('included');
  });
});

// ------------------------------------------------------------------------------------------------------------ W6-08

const FEE_ASSET = { id: SYNTHETIC_FIXTURES.asset.address, symbol: 'tUSD', decimals: 6 };
const ETH = { id: 'native', symbol: 'tETH', decimals: 18 };
const QUOTE: FeeDisclosure = {
  asset: FEE_ASSET, grossAmount: 1_000_000n, netAmount: 997_500n, expiresAt: NOW + 300,
  components: [
    { kind: 'protocol-shield', payer: 'sender', asset: FEE_ASSET, amount: { kind: 'exact', value: 2_500n }, bps: 25, deductedFromAmount: true, source: 'on-chain-read' },
    { kind: 'network-gas', payer: 'sender', asset: ETH, amount: { kind: 'bounded', min: 0n, max: 10n ** 15n }, deductedFromAmount: false, source: 'estimate' },
    { kind: 'ghostpay-service', payer: 'sender', asset: FEE_ASSET, amount: { kind: 'exact', value: 0n }, deductedFromAmount: true, source: 'quote' },
  ],
};
const withComp = (i: number, over: object): FeeDisclosure => ({ ...QUOTE, components: QUOTE.components.map((c, k) => (k === i ? { ...c, ...over } : c)) });

describe('W6-08: quote binding (QUOTE_CHANGED)', () => {
  it('W6-08: authorize-time terms must be covered by the reviewed terms', async () => {
    expect(assertQuoteUnchanged(QUOTE, QUOTE, NOW)).toEqual(QUOTE);
    expect(assertQuoteUnchanged(QUOTE, { ...QUOTE, expiresAt: NOW + 100 }, NOW).expiresAt).toBe(NOW + 100);
    expect(() => assertQuoteUnchanged(QUOTE, withComp(1, { amount: { kind: 'bounded', min: 5n, max: 10n ** 14n } }), NOW)).not.toThrow();
    expect(() => assertQuoteUnchanged(QUOTE, withComp(1, { amount: { kind: 'exact', value: 10n ** 15n } }), NOW)).not.toThrow();
    const changed = async (cur: FeeDisclosure): Promise<string> => code(() => assertQuoteUnchanged(QUOTE, cur, NOW));
    expect(await changed({ ...withComp(0, { amount: { kind: 'exact', value: 2_600n } }), netAmount: 997_400n })).toBe('QUOTE_CHANGED');
    expect(await changed(withComp(0, { bps: 26 }))).toBe('QUOTE_CHANGED');
    expect(await changed(withComp(0, { payer: 'recipient' }))).toBe('QUOTE_CHANGED');
    expect(await changed(withComp(0, { source: 'quote' }))).toBe('QUOTE_CHANGED');
    expect(await changed(withComp(0, { asset: { ...FEE_ASSET, symbol: 'tUSX' } }))).toBe('QUOTE_CHANGED');
    expect(await changed(withComp(1, { amount: { kind: 'bounded', min: 0n, max: 10n ** 15n + 1n } }))).toBe('QUOTE_CHANGED');
    expect(await changed(withComp(1, { amount: { kind: 'exact', value: 10n ** 15n + 1n } }))).toBe('QUOTE_CHANGED');
    expect(await changed(withComp(1, { amount: { kind: 'unknown' } }))).toBe('QUOTE_CHANGED');
    expect(await changed({ ...QUOTE, expiresAt: NOW + 301 })).toBe('QUOTE_CHANGED');
    expect(await changed({ ...QUOTE, netAmount: 997_000n })).toBe('QUOTE_CHANGED');
    expect(await changed({ ...QUOTE, components: QUOTE.components.slice(0, 2) })).toBe('QUOTE_CHANGED');
    const swapped = { ...QUOTE, components: [QUOTE.components[0]!, QUOTE.components[1]!, { ...QUOTE.components[2]!, kind: 'broadcaster' as const }] };
    expect(await changed(swapped)).toBe('QUOTE_CHANGED');
    expect(await code(() => assertQuoteUnchanged(withComp(1, { amount: { kind: 'unknown' } }), QUOTE, NOW))).toBe('QUOTE_CHANGED');
    expect(await code(() => assertQuoteUnchanged(QUOTE, QUOTE, NOW + 300))).toBe('QUOTE_EXPIRED');
    expect(await code(() => assertQuoteUnchanged(QUOTE, QUOTE, Number.NaN))).toBe('INVALID_INPUT');
    expect(await code(() => assertQuoteUnchanged(null as never, QUOTE, NOW))).toBe('INVALID_INPUT');
  });

  it('W6-08: the fee-disclosure digest is canonical (component order does not matter, any term does)', async () => {
    const d = await feeDisclosureDigest(QUOTE);
    const text = new TextDecoder().decode(encodeFeeDisclosure(QUOTE));
    expect(d).toBe('sha256:' + createHash('sha256').update(text).digest('hex'));
    expect(text.startsWith('["ghostpay.fee-disclosure/v1",["0x7e57000000000000000000000000000000000001","tUSD","6"],"1000000","997500","1800000300",[["protocol-shield"')).toBe(true);
    expect(await feeDisclosureDigest({ ...QUOTE, components: [...QUOTE.components].reverse() })).toBe(d);
    expect(await feeDisclosureDigest(withComp(1, { amount: { kind: 'bounded', min: 0n, max: 10n ** 15n - 1n } }))).not.toBe(d);
    expect(await feeDisclosureDigest(withComp(1, { amount: { kind: 'unknown' } }))).not.toBe(d);
    expect(await code(() => feeDisclosureDigest(QUOTE, null))).toBe('RUNTIME_UNSUPPORTED');
  });
});

// ------------------------------------------------------------------------------------------------------------ W3 items

describe('W3: contract gaps found by the RAILGUN adapter', () => {
  it('W3-D3: conformance uses per-operation recipients (a provider needing 0zk for transfers and 0x for withdrawals passes)', async () => {
    const mock = createMockProvider();
    // Like the RAILGUN adapter: chain, asset and amount checks first, then the provider-specific recipient format.
    const needs = (prefix: string, f: (i: SettlementIntent) => Promise<PreparedOperation>) => async (i: SettlementIntent): Promise<PreparedOperation> => {
      const p = await f(i);
      if (!i.recipient.startsWith(prefix)) throw new SettlementError('INVALID_INPUT', `needs ${prefix}`);
      return p;
    };
    const strict: SettlementProvider = {
      ...mock, prepareDeposit: needs('0zk', mock.prepareDeposit!), preparePrivateTransfer: needs('0zk', mock.preparePrivateTransfer!), prepareWithdrawal: needs('0x', mock.prepareWithdrawal!),
    };
    const single = await runProviderConformance(strict, SYNTHETIC_FIXTURES);
    expect(single.checks.filter((c) => c.status === 'fail').map((c) => c.id)).toEqual(['prepare.binding']);
    const zk = '0zk1synthetic';
    const per = await runProviderConformance(strict, { ...SYNTHETIC_FIXTURES, recipients: { deposit: zk, 'private-transfer': zk } });
    expect(per.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(per.checks.map((c) => c.id)).toEqual(CONFORMANCE_CHECK_IDS);
  });

  it('W3-D2: guarantees() takes an optional chain id; conformance passes the fixture chain', async () => {
    const mock = createMockProvider();
    expect(mock.guarantees('deposit', 'self-submission', 31337).operation).toBe('deposit');
    expect(await code(() => mock.guarantees('deposit', 'self-submission', 11155111))).toBe('PROVIDER_CHAIN_UNSUPPORTED');
    expect(await code(() => mock.guarantees('deposit', 'self-submission', 1))).toBe('MAINNET_REFUSED');
    const seen: (number | undefined)[] = [];
    const spy: SettlementProvider = { ...mock, guarantees: (op, s, chainId) => (seen.push(chainId), mock.guarantees(op, s, chainId)) };
    expect((await runProviderConformance(spy, SYNTHETIC_FIXTURES)).passed).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((c) => c === SYNTHETIC_FIXTURES.chainId)).toBe(true);
  });

  it('W3-D7: the closed enum has a dependency-unavailable code and the quote-binding code (additive, appended)', () => {
    expect(SETTLEMENT_ERROR_CODES.slice(-3)).toEqual(['QUOTE_CHANGED', 'DEPENDENCY_UNAVAILABLE', 'RECIPIENT_INVALID']);
    expect(new SettlementError('DEPENDENCY_UNAVAILABLE', 'RPC unreachable').code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('W3-D10: a recipient check refuses the zero address with RECIPIENT_INVALID (canonicalAddress keeps ASSET_INVALID)', async () => {
    const zero = '0x' + '0'.repeat(40);
    expect(await code(() => canonicalAddress(zero))).toBe('ASSET_INVALID');
    expect(await code(() => canonicalRecipientAddress(zero))).toBe('RECIPIENT_INVALID');
    expect(await code(() => canonicalRecipientAddress('native'))).toBe('RECIPIENT_INVALID');
    expect(await code(() => canonicalRecipientAddress('0x123'))).toBe('RECIPIENT_INVALID');
    expect(await code(() => canonicalRecipientAddress(42))).toBe('RECIPIENT_INVALID');
    const mixed = '0x7E570000000000000000000000000000000000aA';
    expect(await code(() => canonicalRecipientAddress(mixed))).toBe('RECIPIENT_INVALID');
    expect(canonicalRecipientAddress(mixed, () => true)).toBe(mixed.toLowerCase());
    expect(canonicalRecipientAddress(SYNTHETIC_FIXTURES.recipient)).toBe(SYNTHETIC_FIXTURES.recipient);
  });
});

// ------------------------------------------------------------------------------------------------------------ W5

interface FakeWorker { onmessage: ((e: { data: unknown }) => void) | null; onerror: ((e: unknown) => void) | null; terminate(): void }
function workerGlobals(behaviour: 'reply' | 'wrong' | 'error' | 'silent' | 'throw', log: string[]): RuntimeGlobals {
  class W implements FakeWorker {
    public onmessage: ((e: { data: unknown }) => void) | null = null;
    public onerror: ((e: unknown) => void) | null = null;
    public constructor(url: string) {
      log.push(`new ${url}`);
      if (behaviour === 'throw') throw new Error('SecurityError');
      setTimeout(() => {
        if (behaviour === 'reply') this.onmessage?.({ data: 1 });
        if (behaviour === 'wrong') this.onmessage?.({ data: 'x' });
        if (behaviour === 'error') this.onerror?.(new Error('blocked'));
      }, 1);
    }
    public terminate(): void {
      log.push('terminate');
    }
  }
  return {
    ...RUNTIME_PROFILES['static-hosting-like'], Worker: W, Blob: globalThis.Blob,
    URL: { createObjectURL: () => (log.push('create'), 'blob:probe'), revokeObjectURL: (u: string) => log.push(`revoke ${u}`) },
  };
}

describe('W5: runtime detection under a Content-Security-Policy', () => {
  it('W5: the sync probe reports WebAssembly under a strict CSP (false positive, pinned); the async probe does not', async () => {
    const csp = RUNTIME_PROFILES['strict-csp-like'];
    const sync = detectRuntime(csp);
    expect(sync.webassembly && sync['web-worker']).toBe(true);
    const r = await detectRuntimeAsync(csp, { blobWorker: true, timeoutMs: 200 });
    expect(r.webassembly).toBe(false);
    expect(r['web-worker']).toBe(false);
    expect(explainMissing(['webassembly', 'web-worker'], r).join(' ')).toMatch(/wasm-unsafe-eval.*worker-src/);
    expect(Object.isFrozen(r)).toBe(true);
    expect(Object.keys(r)).toEqual([...RUNTIME_FEATURES]);
  });

  it('W5: a working page passes both active probes; without blobWorker the worker probe is not run', async () => {
    const ok = await detectRuntimeAsync(RUNTIME_PROFILES['static-hosting-like'], { blobWorker: true, timeoutMs: 500 });
    expect(ok.webassembly && ok['web-worker']).toBe(true);
    const log: string[] = [];
    expect((await detectRuntimeAsync(workerGlobals('throw', log)))['web-worker']).toBe(true);
    expect(log).toEqual([]);
    const tor = await detectRuntimeAsync(RUNTIME_PROFILES['tor-browser-safer-like'], { blobWorker: true });
    expect(tor.webassembly).toBe(false);
    expect(tor['web-worker']).toBe(true);
  });

  it('W5: the real Node runtime compiles and instantiates WebAssembly', async () => {
    const r = await detectRuntimeAsync();
    expect(r.webassembly).toBe(true);
    expect(r.bigint && r['crypto-subtle']).toBe(true);
  });

  it('W5: worker errors, wrong replies, refusals and silence all read as false, and the probe always cleans up', async () => {
    for (const b of ['wrong', 'error', 'silent', 'throw'] as const) {
      const log: string[] = [];
      const r = await detectRuntimeAsync(workerGlobals(b, log), { blobWorker: true, timeoutMs: 30 });
      expect([b, r['web-worker']]).toEqual([b, false]);
      expect(log).toContain('revoke blob:probe');
    }
    const log: string[] = [];
    expect((await detectRuntimeAsync(workerGlobals('reply', log), { blobWorker: true, timeoutMs: 500 }))['web-worker']).toBe(true);
    expect(log).toEqual(['create', 'new blob:probe', 'terminate', 'revoke blob:probe']);
    const noBlob = { ...workerGlobals('reply', []), Blob: undefined };
    expect((await detectRuntimeAsync(noBlob, { blobWorker: true }))['web-worker']).toBe(false);
    const noUrl = { ...workerGlobals('reply', []), URL: null };
    expect((await detectRuntimeAsync(noUrl, { blobWorker: true }))['web-worker']).toBe(false);
  });

  it('W5: WebAssembly that hangs, throws, resolves oddly or lacks instantiate reads as false within the timeout', async () => {
    const base = RUNTIME_PROFILES['static-hosting-like'];
    const wasm = (instantiate: unknown): RuntimeGlobals => ({ ...base, WebAssembly: { validate: () => true, instantiate } });
    const t0 = Date.now();
    expect((await detectRuntimeAsync(wasm(() => new Promise(() => undefined)), { timeoutMs: 25 })).webassembly).toBe(false);
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect((await detectRuntimeAsync(wasm(() => { throw new Error('CompileError'); }))).webassembly).toBe(false);
    expect((await detectRuntimeAsync(wasm(() => Promise.resolve({ instance: null })))).webassembly).toBe(false);
    expect((await detectRuntimeAsync(wasm(() => Promise.resolve(7)))).webassembly).toBe(false);
    expect((await detectRuntimeAsync(wasm(undefined))).webassembly).toBe(false);
    const hostileTimer = { ...wasm(() => Promise.resolve({ instance: {} })), setTimeout: () => { throw new Error('no timers'); } };
    expect((await detectRuntimeAsync(hostileTimer)).webassembly).toBe(false);
    const noClear = { ...wasm(() => Promise.resolve({ instance: {} })), clearTimeout: () => { throw new Error('x'); } };
    expect((await detectRuntimeAsync(noClear)).webassembly).toBe(true);
  });

  it('W5: options are validated', async () => {
    expect(await code(() => detectRuntimeAsync(globalThis, { timeoutMs: 0 }))).toBe('INVALID_INPUT');
    expect(await code(() => detectRuntimeAsync(globalThis, { timeoutMs: 60_001 }))).toBe('INVALID_INPUT');
    expect(await code(() => detectRuntimeAsync(globalThis, { blobWorker: 'yes' as never }))).toBe('INVALID_INPUT');
    expect(await code(() => detectRuntimeAsync(globalThis, null as never))).toBe('INVALID_INPUT');
  });
});

// ------------------------------------------------------------------------------------------------------------ helpers

describe('R1 digest helpers', () => {
  it('digestFields is SHA-256 over the JSON array and refuses malformed input', async () => {
    const d = await digestFields('ghostpay.railgun-deployment/v1', ['31337', '0xabc']);
    expect(d).toBe('sha256:' + createHash('sha256').update('["ghostpay.railgun-deployment/v1","31337","0xabc"]').digest('hex'));
    expect(await digestFields('ghostpay.railgun-deployment/v1', ['31337', '0xabd'])).not.toBe(d);
    expect(await code(() => digestFields('Bad Tag', []))).toBe('INVALID_INPUT');
    expect(await code(() => digestFields('ok/v1', 'x' as never))).toBe('INVALID_INPUT');
    // eslint-disable-next-line no-sparse-arrays
    expect(await code(() => digestFields('ok/v1', [, 'x'] as never))).toBe('INVALID_INPUT');
    expect(await code(() => digestFields('ok/v1', [1] as never))).toBe('INVALID_INPUT');
    expect(await code(() => digestFields('ok/v1', ['x'.repeat(4097)]))).toBe('INVALID_INPUT');
    expect(await code(() => digestFields('ok/v1', [], null))).toBe('RUNTIME_UNSUPPORTED');
    expect(await code(() => sha256Digest(bytes(1), { digest: () => Promise.resolve(new ArrayBuffer(31)) }))).toBe('RUNTIME_UNSUPPORTED');
  });
});

// ------------------------------------------------------------------------------------------------------------ properties

describe('R1 lifecycle properties', () => {
  it('property: with or without evidence, every reachable record is consistent and only watched abandoned records leave abandoned', () => {
    const evidence = fc.option(fc.record({ ok: fc.boolean() }), { nil: undefined });
    const step = fc.record({ to: fc.constantFrom(...SETTLEMENT_STATES), reconciled: fc.boolean(), evidence });
    fc.assert(
      fc.property(fc.array(step, { maxLength: 30 }), (steps) => {
        let r = startLifecycle('sha256:' + 'c'.repeat(64));
        for (const { to, reconciled, evidence: e } of steps) {
          const before = r;
          const abandonEvidence = e === undefined ? undefined : e.ok ? EVIDENCE : { ...EVIDENCE, receiptFound: true as never };
          try {
            r = transition(r, to, { reconciled, ...(abandonEvidence === undefined ? {} : { abandonEvidence }) });
          } catch (err) {
            if (!(err instanceof SettlementError) || !['ILLEGAL_TRANSITION', 'RECONCILIATION_REQUIRED'].includes(err.code)) return false;
            continue;
          }
          if (lifecycleInvariantViolation(r) !== null) return false;
          if (!TRANSITIONS[before.state].includes(r.state)) return false;
          if ((ON_CHAIN_PENDING_STATES.includes(before.state) || before.state === 'abandoned') && !reconciled) return false;
          if (before.state === 'abandoned' && !before.everSubmitted) return false;
          if (before.state === 'submitted' && r.state === 'abandoned' && abandonEvidence !== EVIDENCE) return false;
          if (before.everSubmitted && (r.state === 'expired' || !r.everSubmitted)) return false;
          if (['confirmed', 'failed', 'expired'].includes(before.state)) return false;
        }
        return true;
      }),
      { seed: 0x5e1f, numRuns: 3000 },
    );
  });

  it('property: reconciliationPath always yields a sequence transition() accepts with reconciled evidence', () => {
    const rec = fc.record({ state: fc.constantFrom(...SETTLEMENT_STATES), everSubmitted: fc.boolean() }).filter((r) => lifecycleInvariantViolation(r) === null);
    fc.assert(
      fc.property(rec, fc.constantFrom(...SETTLEMENT_STATES), (from, to) => {
        const path = reconciliationPath(from, to);
        if (path === null) return true;
        let r: LifecycleRecord = { intentDigest: D1, ...from };
        for (const s of path) r = transition(r, s, { reconciled: true, abandonEvidence: EVIDENCE });
        return r.state === to && path.every((s, k) => k === path.length - 1 || s === 'included');
      }),
      { seed: 0x9a7d, numRuns: 2000 },
    );
  });
});
