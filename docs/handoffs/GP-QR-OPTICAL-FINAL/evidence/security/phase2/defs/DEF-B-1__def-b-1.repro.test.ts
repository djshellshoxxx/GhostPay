import { expect, it } from 'vitest';
import { Assembler } from './assembler.js';
import { crc32Ascii, encodeMultipart, parseChunk } from './multipart.js';

it('DEF-B-1: a CRC-valid frame with a different body for a held index after completion', () => {
  const payload = Uint8Array.from({ length: 900 }, (_v, i) => i & 255);
  const frames = encodeMultipart(payload, { chunkChars: 200 });
  const a = new Assembler();
  for (const f of frames) a.add(f);
  const p = parseChunk(frames[1]);
  const body = (p.data[0] === 'A' ? 'B' : 'A') + p.data.slice(1);
  const crc = crc32Ascii(`${p.session}/${String(p.index)}/${String(p.total)}/${body}`).toString(16).padStart(8, '0');
  const forged = `GPQ1/${p.session}/${String(p.index)}/${String(p.total)}/${crc}/${body}`;
  expect(() => a.add(forged)).toThrowError(expect.objectContaining({ code: 'CHUNK_CONFLICT' }));
});
