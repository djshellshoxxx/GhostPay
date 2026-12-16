/**
 * Payments wait for a checked backup (or an informed acknowledgement) only when the build sets
 * `VITE_GHOSTPAY_PAYMENT_BACKUP_GATE=enforce`. Off by default: turning it on is an owner decision.
 * Read at call time so tests can stub the environment.
 */
export const PAYMENT_GATE_FLAG = 'VITE_GHOSTPAY_PAYMENT_BACKUP_GATE';

/** The default reads only the one named variable, so Vite does not inline every `VITE_*` value into the bundle. */
export function isPaymentGateEnforced(
  env: Readonly<Record<string, unknown>> = { [PAYMENT_GATE_FLAG]: (import.meta.env.VITE_GHOSTPAY_PAYMENT_BACKUP_GATE as unknown) },
): boolean {
  return env[PAYMENT_GATE_FLAG] === 'enforce';
}
