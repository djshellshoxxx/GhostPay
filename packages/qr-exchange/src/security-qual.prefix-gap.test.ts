// Gap-closing tests from the PR #943 lane D phase 2 review: the session id and final integrity check
// must compare all 64 bits, not a 32-bit prefix (kills mutants PB03/PB04). Public API only.
import { describe, expect, it } from 'vitest';
import { Assembler, QrExchangeError, crc32Ascii, encodeMultipart, parseChunk, sessionIdOf, type AddResult } from './index.js';

const frame = (session: string, i: number, n: number, data: string): string =>
  `GPQ1/${session}/${String(i)}/${String(n)}/${crc32Ascii(`${session}/${String(i)}/${String(n)}/${data}`).toString(16).padStart(8, '0')}/${data}`;

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof QrExchangeError) return err.code;
    throw err;
  }
  return 'NO_THROW';
};

describe('64-bit session id comparison', () => {
  it('rejects a frame whose session shares only the first 32 bits with SESSION_MISMATCH and preserves state', () => {
    const payload = Uint8Array.from({ length: 300 }, (_, i) => i & 255);
    const frames = encodeMultipart(payload, { chunkChars: 64 });
    const a = new Assembler();
    a.add(frames[0]!);
    const c = parseChunk(frames[1]!);
    const near = c.session.slice(0, 8) + (c.session.slice(8) === 'ffffffff' ? '00000000' : 'ffffffff');
    expect(codeOf(() => a.add(frame(near, c.index, c.total, c.data)))).toBe('SESSION_MISMATCH');
    expect(a.session).toBe(c.session);
    expect(a.missing()).toEqual(Array.from({ length: frames.length - 1 }, (_, i) => i + 1));

    let finalResult: AddResult | undefined;
    for (const f of frames.slice(1)) finalResult = a.add(f);
    expect(finalResult?.complete).toBe(true);
    expect(finalResult?.payload).toEqual(payload);
  });

  it('fails INTEGRITY_FAILED and resets when SHA-256 matches the session id only in the first 32 bits', () => {
    const payload = Uint8Array.from({ length: 300 }, (_, i) => (i * 7) & 255);
    const real = sessionIdOf(payload);
    const near = real.slice(0, 8) + (real.slice(8) === 'ffffffff' ? '00000000' : 'ffffffff');
    const body = Buffer.from(payload).toString('base64url');
    const n = Math.ceil(body.length / 64);
    const a = new Assembler();
    let code: string | undefined;
    try {
      for (let i = 0; i < n; i++) a.add(frame(near, i, n, body.slice(i * 64, (i + 1) * 64)));
    } catch (e) {
      if (e instanceof QrExchangeError) code = e.code;
      else throw e;
    }
    expect(code).toBe('INTEGRITY_FAILED');
    expect(a.session).toBeNull();
    expect(a.missing()).toEqual([]);
  });
});
