import { requireConfig } from './errors.js';
import { W4_CONDITION, W4_CONDITIONS, type Finding, type ProbeId, type Severity, type WebhookPayload } from './types.js';

const RANK: Readonly<Record<Severity, number>> = { info: 0, warn: 1, page: 2 };
const VALID_PROBES = new Set<ProbeId>(['W1', 'W2', 'W3', 'W4', 'W5', 'W6']);
const CONTROL_EXCEPT_NL = /[\x00-\x09\x0b-\x1f\x7f]/g; // eslint-disable-line no-control-regex

/** Maximum entries retained in alert dedupe state. */
export const MAX_DEDUPE_ENTRIES = 4096;
/** Maximum backward wall-clock skew tolerated before pruning future-dated dedupe entries (5 minutes). */
const MAX_CLOCK_SKEW_MS = 300_000;

/** Escapes a Prometheus label value (strips control chars/CR; escapes backslash, double quote, newline). */
function esc(v: string): string {
  return v.replace(CONTROL_EXCEPT_NL, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function severityRank(s: unknown): number {
  if (typeof s === 'string' && Object.hasOwn(RANK, s)) return RANK[s as Severity];
  return RANK.warn; // fail closed if an untrusted finding carries an unknown severity
}

/**
 * Renders findings in the Prometheus text exposition format (version 0.0.4).
 *
 * @remarks Emits `ghostpay_ops_finding_severity{check,chain_id,subject}` (0 info, 1 warn, 2 page; the
 * worst severity wins when label sets repeat) and `ghostpay_ops_check_severity{check}` (worst per check).
 * Label values are escaped; `detail` is deliberately not exported as a label.
 *
 * @param findings Findings from {@link runOnce}.
 * @returns Text ending in a newline.
 */
export function toPrometheus(findings: readonly Finding[]): string {
  const series = new Map<string, number>();
  const checks = new Map<string, number>();
  for (const f of findings) {
    const checkId = VALID_PROBES.has(f.id) ? f.id : 'W1';
    const labels = [`check="${esc(checkId)}"`];
    if (f.chainId !== undefined && Number.isSafeInteger(f.chainId) && f.chainId >= 0) {
      labels.push(`chain_id="${String(f.chainId)}"`);
    }
    labels.push(`subject="${esc(String(f.subject))}"`);
    const key = labels.join(',');
    const r = severityRank(f.severity);
    series.set(key, Math.max(series.get(key) ?? 0, r));
    checks.set(checkId, Math.max(checks.get(checkId) ?? 0, r));
  }
  const lines = [
    '# HELP ghostpay_ops_finding_severity Severity of a finding (0 info, 1 warn, 2 page).',
    '# TYPE ghostpay_ops_finding_severity gauge',
    ...[...series].map(([k, v]) => `ghostpay_ops_finding_severity{${k}} ${String(v)}`),
    '# HELP ghostpay_ops_check_severity Worst severity per check (0 info, 1 warn, 2 page).',
    '# TYPE ghostpay_ops_check_severity gauge',
    ...[...checks].map(([k, v]) => `ghostpay_ops_check_severity{check="${esc(k)}"} ${String(v)}`),
  ];
  return `${lines.join('\n')}\n`;
}

/** Last-sent times (ms) per alert key; keep one per webhook destination. */
export type DedupeState = Map<string, number>;

/** @returns A fresh empty {@link DedupeState}. */
export function createDedupeState(): DedupeState {
  return new Map();
}

/**
 * Builds a webhook payload from `warn`/`page` findings not already sent within the window.
 *
 * @remarks Keys include check, chain, subject, severity and the built-in W4 condition when present.
 * Escalation re-alerts. Changes to counters and details do not. Sent keys are recorded in `state`.
 * Expired, invalid, and far-future skewed keys are pruned,
 * and `state` capacity is bounded at {@link MAX_DEDUPE_ENTRIES}. Mutates `state` only.
 * @security Alerts must not be the sole trigger of any user-facing kill switch (spec section 4).
 *
 * @param findings Findings from {@link runOnce}.
 * @param dedupeWindowMs Suppression window, finite and >= 0.
 * @param state Dedupe memory.
 * @param now Current time in ms, finite and >= 0.
 * @returns Payload, or `null` when there is nothing new to send.
 * @throws {MonitorError} `INVALID_CONFIG` for a bad window or timestamp.
 */
export function toWebhook(
  findings: readonly Finding[],
  dedupeWindowMs: number,
  state: DedupeState,
  now: number,
): WebhookPayload | null {
  requireConfig(Number.isFinite(dedupeWindowMs) && dedupeWindowMs >= 0, 'dedupeWindowMs');
  requireConfig(Number.isFinite(now) && now >= 0, 'now');

  if (dedupeWindowMs === 0) {
    state.clear();
  } else {
    const maxFutureSkew = Math.min(dedupeWindowMs, MAX_CLOCK_SKEW_MS);
    for (const [k, t] of state) {
      if (!Number.isFinite(t) || t < 0 || now - t >= dedupeWindowMs || t - now > maxFutureSkew) {
        state.delete(k);
      }
    }
  }

  const fresh: Finding[] = [];
  const batchSeen = new Set<string>();
  for (const f of findings) {
    if (f.severity !== 'warn' && f.severity !== 'page') continue;
    const parts = [f.id, f.chainId ?? null, f.subject, f.severity];
    const condition = f.id === 'W4' ? f[W4_CONDITION] : undefined;
    if (condition !== undefined && W4_CONDITIONS.includes(condition)) parts.push(condition);
    const key = JSON.stringify(parts);
    if (batchSeen.has(key) || (dedupeWindowMs > 0 && state.has(key))) continue;
    batchSeen.add(key);
    if (dedupeWindowMs > 0) {
      while (state.size >= MAX_DEDUPE_ENTRIES) {
        const oldest = state.keys().next();
        if (oldest.done === true) break;
        state.delete(oldest.value);
      }
      state.set(key, now);
    }
    fresh.push(f);
  }
  return fresh.length === 0 ? null : { version: 1, generatedAt: now, findings: fresh };
}
