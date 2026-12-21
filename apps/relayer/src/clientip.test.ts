import { describe, expect, it } from 'vitest';
import { bucketIp, normalizeIp, TrustedProxies } from './clientip.js';
import { ConfigError } from './secrets.js';

describe('client IP normalization and buckets', () => {
  it('normalizes bracketed, zoned, and IPv4-mapped addresses (dotted and hex) and rejects malformed text', () => {
    expect(normalizeIp('  [FE80::1%en0] ')).toBe('fe80::1');
    expect(normalizeIp('::FFFF:192.0.2.4')).toBe('192.0.2.4');
    expect(normalizeIp('::ffff:c000:0204')).toBe('192.0.2.4');
    expect(normalizeIp('0:0:0:0:0:ffff:c000:204')).toBe('192.0.2.4');
    expect(normalizeIp('0000:0000:0000:0000:0000:ffff:192.0.2.4')).toBe('192.0.2.4');
    // SIIT ::ffff:0:0/96 and deprecated IPv4-compatible ::/96 are distinct from IPv4-mapped ::ffff:0:0/96.
    expect(normalizeIp('::ffff:0:192.0.2.4')).toBe('::ffff:0:192.0.2.4');
    expect(normalizeIp('client.invalid')).toBeUndefined();
  });

  it('keeps IPv4 buckets exact and collapses IPv6, including embedded IPv4, to a /64', () => {
    expect(bucketIp('192.0.2.7')).toBe('192.0.2.7');
    expect(bucketIp('::ffff:c000:0207')).toBe('192.0.2.7');
    expect(bucketIp('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(bucketIp('2001:db8::192.0.2.9')).toBe('2001:db8:0:0::/64');
    expect(bucketIp('not-an-ip')).toBe('unknown');
  });
});

describe('legacy app TrustedProxies address resolver', () => {
  it('rejects malformed networks and CIDR masks', () => {
    for (const cidr of ['example.com', '10.0.0.0/33', '2001:db8::/129', '10.0.0.0/not-a-mask', '10.0.0.0/8/extra', '::ffff:10.0.0.0/64']) {
      expect(() => new TrustedProxies([cidr])).toThrow(ConfigError);
    }
  });

  it('honors forwarding only for trusted peers and resolves the first untrusted hop', () => {
    const none = new TrustedProxies([]);
    expect(none.resolve('198.51.100.4', '203.0.113.8')).toBe('198.51.100.4');
    const trusted = new TrustedProxies(['10.0.0.0/8', '2001:db8:ffff::/48']);
    expect(trusted.contains('10.2.3.4')).toBe(true);
    expect(trusted.contains('::ffff:0a02:0304')).toBe(true);
    expect(trusted.contains('bogus')).toBe(false);
    expect(trusted.resolve(undefined, '203.0.113.8')).toBe('unknown');
    expect(trusted.resolve('198.51.100.4', '203.0.113.8')).toBe('198.51.100.4');
    expect(trusted.resolve('10.0.0.1', undefined)).toBe('10.0.0.1');
    expect(trusted.resolve('10.0.0.1', '192.0.2.7, 10.1.0.1, 10.0.0.2')).toBe('192.0.2.7');
    expect(trusted.resolve('10.0.0.1', '::ffff:c000:0207, ::ffff:0a01:0001')).toBe('192.0.2.7');
    expect(trusted.resolve('10.0.0.1', '203.0.113.7, malformed, 10.0.0.2')).toBe('10.0.0.2');
    expect(trusted.resolve('2001:db8:ffff::1', ['2001:db8::7', '2001:db8:ffff::2'])).toBe('2001:db8::7');
    const mappedCidr = new TrustedProxies(['::ffff:10.0.0.0/104']);
    expect(mappedCidr.contains('10.2.3.4')).toBe(true);
    expect(mappedCidr.contains('::ffff:0a02:0304')).toBe(true);
    expect(mappedCidr.contains('11.0.0.1')).toBe(false);
    expect(mappedCidr.contains('::ffff:0b00:0001')).toBe(false);
    expect(mappedCidr.resolve('::ffff:10.0.0.1', '192.0.2.7, ::ffff:0a00:0002')).toBe('192.0.2.7');

    const hexMappedCidr = new TrustedProxies(['::ffff:c000:0200/120', '::ffff:10.0.0.1', '::ffff:0a00:0002', '::ffff:198.51.100.1/128']);
    expect(hexMappedCidr.contains('192.0.2.5')).toBe(true);
    expect(hexMappedCidr.contains('::ffff:c000:0205')).toBe(true);
    expect(hexMappedCidr.contains('192.0.3.5')).toBe(false);
    expect(hexMappedCidr.contains('10.0.0.1')).toBe(true);
    expect(hexMappedCidr.contains('10.0.0.2')).toBe(true);
    expect(hexMappedCidr.contains('10.0.0.3')).toBe(false);
    expect(hexMappedCidr.contains('198.51.100.1')).toBe(true);
    expect(hexMappedCidr.contains('198.51.100.2')).toBe(false);
    const anyMapped = new TrustedProxies(['::ffff:0.0.0.0/96']);
    expect(anyMapped.contains('::ffff:172.16.0.1')).toBe(true);
    expect(anyMapped.contains('2001:db8::1')).toBe(false);
    expect(normalizeIp('::192.0.2.4')).toBe('::192.0.2.4');
    for (const badMapped of ['::ffff:10.0.0.0/95', '::ffff:10.0.0.0/24', '::ffff:10.0.0.0/129', '::ffff:0a00:0000/64']) {
      expect(() => new TrustedProxies([badMapped])).toThrow();
    }

    const long = Array.from({ length: 33 }, (_, i) => `198.51.100.${(i % 254) + 1}`).join(',');
    expect(trusted.resolve('10.0.0.1', long)).toBe('198.51.100.33');
  });
});
