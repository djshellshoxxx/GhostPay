// Re-verification (2026-12-03): hostIdentity did not fold IPv4-mapped IPv6, so `[::ffff:8.8.8.8]`
// and `8.8.8.8` counted as two hosts, and `[::ffff:0.0.0.0]` was not loopback.
import { describe, expect, it } from 'vitest';
import { MetadataHardeningError } from './guard.js';
import { validateRelayerUrls } from './release.js';
import { validateRpcRoles } from './scan.js';
import { hostIdentity } from './validate.js';

const codeOf = (f: () => unknown): string | undefined => {
  try {
    f();
  } catch (e) {
    return e instanceof MetadataHardeningError ? e.code : 'other';
  }
  return undefined;
};

describe('hostIdentity folds IPv4-mapped IPv6 into the IPv4 host', () => {
  it.each([
    ['https://[::ffff:8.8.8.8]/a', 'https://8.8.8.8/b'],
    ['https://[0:0:0:0:0:ffff:808:808]', 'https://8.8.8.8'],
    ['https://[::ffff:0.0.0.0]', 'http://localhost:8545'],
    ['https://[::ffff:127.0.0.2]', 'http://127.0.0.1:8545'],
  ])('%s and %s are one host', (a, b) => {
    expect(hostIdentity(a)).toBe(hostIdentity(b));
    expect(validateRpcRoles(31337, { scan: a, query: b }).separated).toBe(false);
    expect(codeOf(() => validateRelayerUrls([a, b]))).toBe('INVALID_INPUT');
  });
  it('other addresses stay apart', () => {
    expect(hostIdentity('https://[::ffff:8.8.8.8]')).toBe('8.8.8.8');
    expect(hostIdentity('https://[::ffff:8.8.8.8]')).not.toBe(hostIdentity('https://8.8.4.4'));
    expect(hostIdentity('https://[2001:db8::808:808]')).not.toBe(hostIdentity('https://8.8.8.8'));
    expect(validateRpcRoles(31337, { scan: 'https://[::ffff:8.8.8.8]', query: 'https://8.8.4.4' }).separated).toBe(true);
  });
});
