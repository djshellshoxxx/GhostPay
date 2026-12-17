// DEF-D-1 repro: decode side accepts non-last chunks shorter than MIN_CHUNK_CHARS (32).
import { Assembler, MIN_CHUNK_CHARS, crc32Ascii, sessionIdOf, encodeMultipart } from '../../../../../../packages/qr-exchange/dist/index.js';
const payload = Uint8Array.from({ length: 30 }, (_, i) => i);
const body = Buffer.from(payload).toString('base64url'); // 40 chars
const session = sessionIdOf(payload);
const size = 4, total = Math.ceil(body.length / size);
const a = new Assembler();
let r;
for (let i = 0; i < total; i++) {
  const data = body.slice(i * size, (i + 1) * size);
  const crc = crc32Ascii(`${session}/${i}/${total}/${data}`).toString(16).padStart(8, '0');
  r = a.add(`GPQ1/${session}/${i}/${total}/${crc}/${data}`);
}
console.log({ MIN_CHUNK_CHARS, chunkChars: size, total, complete: r.complete, equal: Buffer.compare(Buffer.from(r.payload), Buffer.from(payload)) === 0 });
try { encodeMultipart(payload, { chunkChars: size }); console.log('encode accepted'); } catch (e) { console.log('encode refuses chunkChars=4:', e.code); }
