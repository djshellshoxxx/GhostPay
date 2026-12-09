import { expect, it } from 'vitest';
import { Assembler, crc32Ascii, sessionIdOf } from './index.js';
// DEF-D-1 behaviour probe: non-last chunks shorter than MIN_CHUNK_CHARS still assemble (comment says limit enforced on decode).
it('DEF-D-1: decode applies MIN_CHUNK_CHARS to non-last chunks', () => {
  const payload = Uint8Array.from({ length: 30 }, (_, i) => i);
  const body = Buffer.from(payload).toString('base64url');
  const session = sessionIdOf(payload);
  const total = 10;
  const a = new Assembler();
  const frame = (i: number) => { const d = body.slice(i * 4, i * 4 + 4); return `GPQ1/${session}/${i}/${total}/${crc32Ascii(`${session}/${i}/${total}/${d}`).toString(16).padStart(8, '0')}/${d}`; };
  expect(() => a.add(frame(0))).toThrow(expect.objectContaining({ code: 'BAD_CHUNK' }));
});
