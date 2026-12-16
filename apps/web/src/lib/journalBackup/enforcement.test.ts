import { afterEach, describe, expect, it, vi } from 'vitest';
import { PAYMENT_GATE_FLAG, isPaymentGateEnforced } from './enforcement';

afterEach(() => { vi.unstubAllEnvs(); });

describe('payment backup gate flag', () => {
  it('is off unless the build asks for it by its exact value', () => {
    for (const value of [undefined, '', '0', '1', 'true', 'on', 'ENFORCE', 'enforce ', 'warn']) {
      expect(isPaymentGateEnforced({ [PAYMENT_GATE_FLAG]: value }), String(value)).toBe(false);
    }
    expect(isPaymentGateEnforced({})).toBe(false);
    expect(isPaymentGateEnforced({ [PAYMENT_GATE_FLAG]: 'enforce' })).toBe(true);
  });

  it('reads the build environment by default, at call time', () => {
    expect(isPaymentGateEnforced()).toBe(false);
    vi.stubEnv(PAYMENT_GATE_FLAG, 'enforce');
    expect(isPaymentGateEnforced()).toBe(true);
  });
});
