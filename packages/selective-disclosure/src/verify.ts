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

function validContext(ctx: unknown, modules: ReadonlyMap<StatementId, StatementModule>): StatementModule | undefined {
  if (!isPlainObject(ctx)) return undefined;
  const statement = ctx['statement'];
  if (typeof statement !== 'string' || !(STATEMENT_IDS as readonly string[]).includes(statement)) return undefined;
  const module = modules.get(statement as StatementId);
  if (module === undefined) return undefined;
  const { audience, challenge, challengeIssuedAtSec, nowSec, maxAgeSec, clockSkewSec, replay } = ctx;
  if (typeof audience !== 'string' || !AUDIENCE_RE.test(audience) || audience.trim() !== audience) return undefined;
  if (parseHex(challenge, 32) === undefined) return undefined;
  if (!isSafeUint(nowSec)) return undefined;
  if (!isSafeUint(maxAgeSec) || maxAgeSec < 1 || maxAgeSec > MAX_VALIDITY_SEC) return undefined;
  if (clockSkewSec !== undefined && (!isSafeUint(clockSkewSec) || clockSkewSec > 3600)) return undefined;
  if (!isSafeUint(challengeIssuedAtSec) || challengeIssuedAtSec > nowSec + (clockSkewSec ?? DEFAULT_SKEW)) {
    return undefined;
  }
  if (isPlainObject(replay) && replay['policy'] === 'reusable-evidence') {
    if (!hasExactKeys(replay, ['policy'])) return undefined;
  } else if (isPlainObject(replay) && replay['policy'] === 'single-use') {
    if (!hasExactKeys(replay, ['policy', 'store'])) return undefined;
    const store = replay['store'] as { consume?: unknown } | null | undefined;
    if (typeof store !== 'object' || store === null || typeof store.consume !== 'function') return undefined;
  } else {
    return undefined;
  }
  if (!('expectations' in ctx)) return undefined;
  try {
    return module.validateExpectations(ctx['expectations']) ? module : undefined;
  } catch {
    return undefined;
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

export function createVerifier(modules: readonly StatementModule[]): Verifier {
  const registry = new Map<StatementId, StatementModule>();
  for (const m of modules) registry.set(m.id, m);

  return async (text, ctxIn) => {
    const ctx = ctxIn;
    const ctxModule = validContext(ctxIn, registry);
    if (ctxModule === undefined) {
      const known = isPlainObject(ctxIn) ? registry.get((ctxIn as { statement?: StatementId }).statement as StatementId) : undefined;
      return result('invalid', 'BAD_CONTEXT', known);
    }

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
    if (ctx.replay.policy === 'single-use') {
      let outcome: 'consumed' | 'already-consumed' | 'unavailable';
      try {
        outcome = await ctx.replay.store.consume(
          replayKey(env.statement, ctx.challenge, ctx.audience),
          c.expiresAt,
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
