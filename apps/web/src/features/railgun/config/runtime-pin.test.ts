import { describe, expect, it } from 'vitest';
import { runtimePin } from './runtime-pin';

describe('runtime pin', () => {
  it('takes exactly 64 lowercase hex characters', () => {
    const pin = 'ab'.repeat(32);
    expect(runtimePin(pin)).toBe(pin);
    for (const v of [undefined, '', 'ab', pin.toUpperCase(), `0x${pin}`, `${pin} `, `${pin}ab`, `sha256:${pin}`]) expect(runtimePin(v), String(v)).toBeNull();
  });
});
