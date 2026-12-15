import { fail } from './errors.js';

/** Exit-timing advice (EP-UX-2). Advice only: never blocks an emergency exit. */
export interface TimingAdvice {
  readonly ready: boolean;
  readonly missingDeposits: number;
  readonly remainingSec: number;
  readonly text: string;
}

export interface TimingConfig {
  /** Default 20. */
  readonly minDeposits?: number;
  /** Default 86 400 (24 h). */
  readonly minElapsedSec?: number;
}

const normZero = (n: number): number => (n === 0 ? 0 : n);

/**
 * @param observedDepositsSince Same-asset deposits seen in the pool since the note's deposit.
 * @param elapsedSec Seconds since the deposit.
 * @param cfg Thresholds.
 * @returns Advice. The text reports only the observed count; it never states an anonymity score (EP-UX-3).
 * @throws ExternalPoolError INVALID_INPUT on non-finite numbers or negative/invalid thresholds.
 */
export function adviseExit(observedDepositsSince: number, elapsedSec: number, cfg: TimingConfig = {}): TimingAdvice {
  if (typeof observedDepositsSince !== 'number' || !Number.isFinite(observedDepositsSince)) {
    fail('INVALID_INPUT', 'observedDepositsSince must be a finite number');
  }
  if (typeof elapsedSec !== 'number' || !Number.isFinite(elapsedSec)) {
    fail('INVALID_INPUT', 'elapsedSec must be a finite number');
  }
  if (typeof cfg !== 'object' || cfg === null) fail('INVALID_INPUT', 'timing config must be an object');
  const minDeposits = cfg.minDeposits ?? 20;
  const minElapsed = cfg.minElapsedSec ?? 86_400;
  if (typeof minDeposits !== 'number' || !Number.isInteger(minDeposits) || minDeposits < 0) {
    fail('INVALID_INPUT', 'minDeposits must be a non-negative integer');
  }
  if (typeof minElapsed !== 'number' || !Number.isFinite(minElapsed) || minElapsed < 0) {
    fail('INVALID_INPUT', 'minElapsedSec must be a non-negative finite number');
  }
  const dep = normZero(Math.max(0, Math.floor(observedDepositsSince)));
  const el = normZero(Math.max(0, elapsedSec));
  const missingDeposits = normZero(Math.max(0, minDeposits - dep));
  const remainingSec = normZero(Math.max(0, minElapsed - el));
  const ready = missingDeposits === 0 && remainingSec === 0;
  const text = ready
    ? `Observed same-asset deposits since yours: ${String(dep)}. This is advice, not a guarantee.`
    : `Observed same-asset deposits since yours: ${String(dep)} (advice: wait for ${String(minDeposits)} deposits and ${String(Math.ceil(minElapsed / 3600))} hours). The emergency exit is never blocked.`;
  return { ready, missingDeposits, remainingSec, text };
}
