import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createChallengeService } from './challenge.js';

function seeded(seed: number): (n: number) => Uint8Array {
  let i = 0;
  return (n) => createHash('sha256').update(`${seed}:${i++}`).digest().subarray(0, n);
}

describe('relayer-guard challenge hardening regressions (2026-12-27)', () => {
  it('rejects non-canonical outer base64url challenge tokens with flipped trailing pad bits', async () => {
    const now = 1_000_000;
    const svc = createChallengeService({
      secrets: [new Uint8Array(32).fill(5)],
      now: () => now,
      randomBytes: seeded(9),
    });
    const issued = svc.issue('1:0xabc');
    const raw = Buffer.from(issued.token, 'base64url');
    const reencoded = raw.toString('base64url');
    expect(reencoded).toBe(issued.token);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const rem = raw.length % 3;
    if (rem > 0) {
      const last = issued.token[issued.token.length - 1]!;
      const idx = alphabet.indexOf(last);
      const mutated = issued.token.slice(0, -1) + alphabet[idx ^ 1]!;
      if (Buffer.from(mutated, 'base64url').equals(raw)) {
        const res = await svc.verify({ token: mutated, answer: 'anything', context: '1:0xabc' });
        expect(res).toMatchObject({ ok: false, reason: 'malformed' });
      }
    }
  });
});
