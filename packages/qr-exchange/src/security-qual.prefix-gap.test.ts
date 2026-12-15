// Gap-closing tests from the lane D phase 2 review: the session id and the final integrity check must compare all 64 bits,
// not a prefix (kills mutants PB03/PB04, which survived every other test). Public API only.
import { expect, it } from 'vitest';
import { Assembler, crc32Ascii, encodeMultipart, parseChunk, sessionIdOf } from './index.js';

const frame = (session: string, i: number, n: number, data: string): string =>
  `GPQ1/${session}/${i}/${n}/${crc32Ascii(`${session}/${i}/${n}/${data}`).toString(16).padStart(8, '0')}/${data}`;

it('a frame whose session shares only the first 32 bits with the transfer is SESSION_MISMATCH', () => {
  const frames = encodeMultipart(Uint8Array.from({ length: 300 }, (_, i) => i & 255), { chunkChars: 64 });
  const a = new Assembler();
  a.add(frames[0]!);
  const c = parseChunk(frames[1]!);
  const near = c.session.slice(0, 8) + (c.session.slice(8) === 'ffffffff' ? '00000000' : 'ffffffff');
  expect(() => a.add(frame(near, c.index, c.total, c.data))).toThrow(expect.objectContaining({ code: 'SESSION_MISMATCH' }));
});

it('a payload whose SHA-256 matches the session id only in the first 32 bits fails INTEGRITY_FAILED', () => {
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
    code = (e as { code?: string }).code;
  }
  expect(code).toBe('INTEGRITY_FAILED');
});
