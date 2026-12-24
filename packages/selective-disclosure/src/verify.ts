/**
 * Verifier dispatcher (DESIGN.md section 2). No I/O except the caller-supplied evidence port and replay store.
 */
import { hasExactKeys, isPlainObject, isSafeUint, parseHex, MAX_VALIDITY_SEC } from './encoding.js';
import { parseEnvelope } from './envelope.js';
import { replayKey } from './replay.js';
import { STATEMENT_IDS } from './types.js';
import type {
  Claim,
  DisclosedValues,
  EvidenceOutcome,
  HexString,
  NonClaim,
  ReasonCode,
  StatementId,
  StatementModule,
  VerificationContext,
  VerificationResult,
  VerificationStatus,
} from './types.js';

const AUDIENCE_RE = /^[\x20-\x7e]{1,80}$/;
const DEFAULT_SKEW = 300;
const DEFAULT_EVIDENCE_TIMEOUT_MS = 10_000;

type Verifier = (text: unknown, ctx: VerificationContext) => Promise<VerificationResult>;

function result(
  status: Exclude<VerificationStatus, 'valid'>,
  reason: ReasonCode,
  module: StatementModule | undefined,
  statement?: StatementId,
): VerificationResult {
  return {
    status,
    ...(statement !== undefined ? { statement } : {}),
    reason,
    established: [],
    notEstablished: module?.notEstablished ?? [],
  };
}

const DEFAULT_REPLAY_TIMEOUT_MS = 5_000;
const MAX_REPLAY_TIMEOUT_MS = 60_000;
const MAX_SNAPSHOT_DEPTH = 6;

type Consume = (key: HexString, expiresAtSec: number) => Promise<'consumed' | 'already-consumed' | 'unavailable'>;

/** Immutable copy of the caller's context. Every later step reads only this; caller objects are never touched again. */
interface ContextSnapshot {
  readonly module: StatementModule;
  readonly statement: StatementId;
  readonly audience: string;
  readonly challenge: HexString;
  readonly challengeIssuedAtSec: number;
  readonly nowSec: number;
  readonly maxAgeSec: number;
  readonly clockSkewSec: number | undefined;
  readonly replayTimeoutMs: number;
  readonly consume: Consume | undefined;
  readonly expectations: unknown;
}

/**
 * Deep-copies expectations into plain frozen objects/arrays, reading each property exactly once. Capability ports
 * (`port`) are captured as a frozen `{ lookup, countAnnouncements? }` whose functions are read once. Anything else non-plain throws.
 */
function snapshotValue(v: unknown, key: string, depth: number): unknown {
  if (depth > MAX_SNAPSHOT_DEPTH) throw new TypeError('too deep');
  if (typeof v !== 'object' || v === null) {
    if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') throw new TypeError('bad value');
    return v;
  }
  if (key === 'port') {
    const port = v as { lookup?: unknown; countAnnouncements?: unknown };
    const lookup = port.lookup;
    if (typeof lookup !== 'function') throw new TypeError('bad port');
    const countAnnouncements = port.countAnnouncements;
    if (countAnnouncements !== undefined && typeof countAnnouncements !== 'function') throw new TypeError('bad port');
    const fn = (q: unknown, signal: unknown): unknown => Reflect.apply(lookup, port, [q, signal]) as unknown;
    if (countAnnouncements === undefined) return Object.freeze({ lookup: fn });
    const countFn = (q: unknown, signal: unknown): unknown => Reflect.apply(countAnnouncements, port, [q, signal]) as unknown;
    return Object.freeze({ lookup: fn, countAnnouncements: countFn });
  }
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    const len = v.length;
    if (len > 1024) throw new TypeError('too long');
    for (let i = 0; i < len; i++) out.push(snapshotValue((v as unknown[])[i], '', depth + 1));
    return Object.freeze(out);
  }
  if (!isPlainObject(v)) throw new TypeError('not plain');
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v)) {
    Object.defineProperty(out, k, {
      value: snapshotValue(v[k], k, depth + 1),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(out);
}

/**
 * Step 0. Reads each caller property exactly once into a frozen snapshot; any throw (hostile getter, Proxy trap)
 * is BAD_CONTEXT. Returns the registered module (when the statement is known) even on failure, for result shaping.
 */
function snapshotContext(
  ctx: unknown,
  modules: ReadonlyMap<StatementId, StatementModule>,
): { snap?: ContextSnapshot; module?: StatementModule } {
  let known: StatementModule | undefined;
  try {
    if (!isPlainObject(ctx)) return {};
    const statement = ctx['statement'];
    if (typeof statement !== 'string' || !(STATEMENT_IDS as readonly string[]).includes(statement)) return {};
    const module = modules.get(statement as StatementId);
    if (module === undefined) return {};
    known = module;
    const audience = ctx['audience'];
    const challenge = ctx['challenge'];
    const challengeIssuedAtSec = ctx['challengeIssuedAtSec'];
    const nowSec = ctx['nowSec'];
    const maxAgeSec = ctx['maxAgeSec'];
    const clockSkewSec = ctx['clockSkewSec'];
    const replayTimeoutIn = ctx['replayTimeoutMs'];
    const replay = ctx['replay'];
    const hasExpectations = 'expectations' in ctx;
    const expectationsIn = ctx['expectations'];
    if (typeof audience !== 'string' || !AUDIENCE_RE.test(audience) || audience.trim() !== audience) return { module };
    if (typeof challenge !== 'string' || parseHex(challenge, 32) === undefined) return { module };
    if (!isSafeUint(nowSec)) return { module };
    if (!isSafeUint(maxAgeSec) || maxAgeSec < 1 || maxAgeSec > MAX_VALIDITY_SEC) return { module };
    if (clockSkewSec !== undefined && (!isSafeUint(clockSkewSec) || clockSkewSec > 3600)) return { module };
    if (!isSafeUint(challengeIssuedAtSec) || challengeIssuedAtSec > nowSec + (clockSkewSec ?? DEFAULT_SKEW)) {
      return { module };
    }
    let replayTimeoutMs = DEFAULT_REPLAY_TIMEOUT_MS;
    if (replayTimeoutIn !== undefined) {
      if (!isSafeUint(replayTimeoutIn) || replayTimeoutIn < 1 || replayTimeoutIn > MAX_REPLAY_TIMEOUT_MS) {
        return { module };
      }
      replayTimeoutMs = replayTimeoutIn;
    }
    let consume: Consume | undefined;
    if (isPlainObject(replay) && replay['policy'] === 'reusable-evidence') {
      if (!hasExactKeys(replay, ['policy'])) return { module };
    } else if (isPlainObject(replay) && replay['policy'] === 'single-use') {
      if (!hasExactKeys(replay, ['policy', 'store'])) return { module };
      const store = replay['store'] as { consume?: unknown } | null | undefined;
      if (typeof store !== 'object' || store === null) return { module };
      const fn = store.consume;
      if (typeof fn !== 'function') return { module };
      consume = (k, e) => Reflect.apply(fn, store, [k, e]) as ReturnType<Consume>;
    } else {
      return { module };
    }
    if (!hasExpectations) return { module };
    const expectations = snapshotValue(expectationsIn, '', 0);
    if (!module.validateExpectations(expectations)) return { module };
    const snap: ContextSnapshot = Object.freeze({
      module,
      statement: statement as StatementId,
      audience,
      challenge: challenge as HexString,
      challengeIssuedAtSec,
      nowSec,
      maxAgeSec,
      clockSkewSec,
      replayTimeoutMs,
      consume,
      expectations,
    });
    return { snap, module };
  } catch {
    return known === undefined ? {} : { module: known };
  }
}

async function runEvidence(
  evidence: (signal: AbortSignal) => Promise<EvidenceOutcome>,
  timeoutMs: number,
): Promise<EvidenceOutcome> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unavailable: EvidenceOutcome = { ok: false, status: 'indeterminate', reason: 'EVIDENCE_UNAVAILABLE' };
  const timeout = new Promise<EvidenceOutcome>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(unavailable);
    }, timeoutMs);
  });
  try {
    const call = (async (): Promise<EvidenceOutcome> => evidence(controller.signal))().catch(() => unavailable);
    return await Promise.race([call, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** Rejects after `ms`; always clears its timer. A late settlement of `fn` is ignored (and its rejection swallowed). */
async function withTimeout<T>(fn: () => Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  const call = fn();
  call.catch(() => undefined);
  try {
    return await Promise.race([call, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createVerifier(modules: readonly StatementModule[]): Verifier {
  const registry = new Map<StatementId, StatementModule>();
  for (const m of modules) registry.set(m.id, m);

  return async (text, ctxIn) => {
    const { snap: ctx, module: known } = snapshotContext(ctxIn, registry);
    if (ctx === undefined) return result('invalid', 'BAD_CONTEXT', known);
    const ctxModule = ctx.module;

    // 1. envelope
    const parsed = parseEnvelope(text, registry);
    if (!parsed.ok) {
      return result(parsed.status, parsed.reason, parsed.reason === 'UNKNOWN_STATEMENT' ? undefined : ctxModule);
    }
    const { env, module } = parsed;
    if (env.statement !== ctx.statement) return result('invalid', 'STATEMENT_MISMATCH', module, env.statement);
    const fail = (status: Exclude<VerificationStatus, 'valid'>, reason: ReasonCode): VerificationResult =>
      result(status, reason, module, env.statement);

    // 2-4. body schema, crypto, pins
    let check: ReturnType<StatementModule['check']>;
    try {
      check = (module.check as (b: unknown, e: unknown) => ReturnType<StatementModule['check']>)(
        env.body,
        ctx.expectations,
      );
    } catch {
      return fail('invalid', 'BODY_SCHEMA');
    }
    if (!check.ok) return fail(check.status, check.reason);

    // 5. context
    const c = check.context;
    if (c.audience !== ctx.audience) return fail('invalid', 'AUDIENCE_MISMATCH');
    if (c.challenge !== ctx.challenge) return fail('invalid', 'CHALLENGE_MISMATCH');
    const now = ctx.nowSec;
    const skew = ctx.clockSkewSec ?? DEFAULT_SKEW;
    if (c.issuedAt > now + skew) return fail('invalid', 'FUTURE_ISSUED');
    if (c.issuedAt < ctx.challengeIssuedAtSec - skew) return fail('invalid', 'ISSUED_BEFORE_CHALLENGE');
    if (now >= c.expiresAt) return fail('stale', 'EXPIRED');
    if (now - ctx.challengeIssuedAtSec > ctx.maxAgeSec || now - c.issuedAt > ctx.maxAgeSec) {
      return fail('stale', 'TOO_OLD');
    }
    if (check.notBeforeSec !== undefined && check.notBeforeSec > now + skew) {
      return fail('invalid', 'ATTESTATION_NOT_YET_VALID');
    }
    if (check.notAfterSec !== undefined && now >= check.notAfterSec) return fail('stale', 'ATTESTATION_EXPIRED');

    // 6. evidence
    let established: Claim[] = [...check.established];
    let extras: readonly NonClaim[] = check.notEstablished ?? [];
    if (check.evidence !== undefined) {
      const outcome = await runEvidence(check.evidence, check.evidenceTimeoutMs ?? DEFAULT_EVIDENCE_TIMEOUT_MS);
      if (!outcome.ok) return fail(outcome.status, outcome.reason);
      established = [...new Set([...established, ...outcome.established])];
      extras = [...extras, ...(outcome.notEstablished ?? [])];
    }

    // 7. replay, last
    if (ctx.consume !== undefined) {
      // Keep the key while ANY proof for this (statement, challenge, audience) could still verify. Step 5 accepts
      // only while now - challengeIssuedAtSec <= maxAgeSec, so the retention is derived from verifier-owned values
      // alone. The prover-chosen expiresAt is deliberately NOT used: a short one would free the key early, and a
      // long one would let the second proof store a later key when the store clock leads nowSec (fail open) and
      // pin store capacity for up to MAX_VALIDITY_SEC. Every proof for one challenge therefore gets the same
      // retention, and a store whose clock has passed it refuses ('unavailable' -> indeterminate, fail closed).
      // Callers must keep challengeIssuedAtSec, maxAgeSec and clockSkewSec fixed per challenge.
      const retainUntilSec = ctx.challengeIssuedAtSec + ctx.maxAgeSec + skew + 1;
      if (!Number.isSafeInteger(retainUntilSec)) return fail('indeterminate', 'REPLAY_STORE_UNAVAILABLE');
      let outcome: unknown;
      try {
        outcome = await withTimeout(
          async () => ctx.consume?.(replayKey(env.statement, ctx.challenge, ctx.audience), retainUntilSec),
          ctx.replayTimeoutMs,
        );
      } catch {
        return fail('indeterminate', 'REPLAY_STORE_UNAVAILABLE');
      }
      if (outcome === 'already-consumed') return fail('invalid', 'REPLAYED');
      if (outcome !== 'consumed') return fail('indeterminate', 'REPLAY_STORE_UNAVAILABLE');
    }

    const disclosed: DisclosedValues = check.disclosed;
    return {
      status: 'valid',
      statement: env.statement,
      established,
      notEstablished: [...new Set<NonClaim>([...module.notEstablished, ...extras])],
      disclosed,
    };
  };
}
