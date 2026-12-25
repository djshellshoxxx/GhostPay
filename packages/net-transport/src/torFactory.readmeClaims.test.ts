import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * TOR-T3: the package README must describe the v3 onion checksum as it is after TOR-WP5 (one shared
 * implementation, rend-spec construction, parity-tested), not as the old private, unverified copy, and must not
 * overclaim what a valid checksum proves.
 */
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');

describe('net-transport README onion checksum claims (TOR-T3)', () => {
  it('no longer says the checksum is confirmed only by two real addresses or not checked against the rend-spec', () => {
    expect(readme).not.toMatch(/confirmed only by two real addresses/i);
    expect(readme).not.toMatch(/not against the rend-spec/i);
    expect(readme).not.toMatch(/checksum tested on 2 real addresses/i);
  });

  it('names the single shared implementation, the rend-spec construction and the parity test', () => {
    expect(readme).toMatch(/isValidV3OnionHost/);
    expect(readme).toMatch(/@ghostpay\/chain-adapters/);
    expect(readme).toMatch(/rend-spec/);
    expect(readme).toMatch(/onion\.parity\.test\.ts/);
  });

  it('keeps the limits: a valid checksum proves well-formedness only, real onion services stay unverified', () => {
    expect(readme).toMatch(/proves? (?:the address is )?well-formed/i);
    expect(readme).toMatch(/not that the service is the (?:one )?(?:you|user) intended|does not prove the service is the intended one/i);
    expect(readme).toMatch(/real onion[^|]{0,20}UNVERIFIED/i);
  });
});
