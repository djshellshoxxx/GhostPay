// Lane B spec probes: behaviors the README leaves open, measured on the built package (packages/qr-exchange/dist,
// built from origin/main 1366f40c). Run: npm run build -w @ghostpay/qr-exchange && node spec-probes.mjs
import { sha256 } from '@noble/hashes/sha2.js';
import { Assembler, encodeMultipart, parseChunk, crc32Ascii } from '../../../../../packages/qr-exchange/dist/index.js';

const hex8 = (n) => n.toString(16).padStart(8, '0');
const mk = (s, i, n, d) => `GPQ1/${s}/${i}/${n}/${hex8(crc32Ascii(`${s}/${i}/${n}/${d}`))}/${d}`;
const b64 = (u) => Buffer.from(u).toString('base64url');
const sess = (u) => Buffer.from(sha256(u).subarray(0, 8)).toString('hex');
const code = (f) => { try { const r = f(); return `ok(received=${r.received}/${r.total},complete=${r.complete})`; } catch (e) { return e.code ?? String(e); } };
const out = [];
const log = (id, text) => { out.push(`${id}: ${text}`); };

// P1: non-last chunks shorter than 32 chars (README "32..700 base64url chars per chunk")
{
  const payload = Uint8Array.from({ length: 12 }, (_, i) => i + 1);
  const body = b64(payload); const s = sess(payload);
  const a = new Assembler(); let r;
  for (let i = 0; i < 4; i++) r = a.add(mk(s, i, 4, body.slice(i * 4, i * 4 + 4)));
  log('P1', `4 chunks of 4 chars (non-last chunks < 32): complete=${r.complete}, payload bytes=${r.payload?.length}`);
}
// P2: completed transfer + CRC-valid conflicting body (README: CHUNK_CONFLICT)
{
  const enc = encodeMultipart(Uint8Array.from({ length: 900 }, (_, i) => i & 255), { chunkChars: 200 });
  const a = new Assembler(); for (const f of enc) a.add(f);
  const p = parseChunk(enc[1]);
  log('P2', `conflicting body after completion -> ${code(() => a.add(mk(p.session, p.index, p.total, (p.data[0] === 'A' ? 'B' : 'A') + p.data.slice(1))))} (before completion it is CHUNK_CONFLICT)`);
}
// P3/P4: lazy expiry
{
  let t = 0; const a = new Assembler({ now: () => t, maxAgeMs: 100 });
  const enc = encodeMultipart(Uint8Array.from({ length: 900 }, (_, i) => i & 255), { chunkChars: 200 });
  a.add(enc[0]); t = 500;
  log('P3', `500 ms after the last frame (maxAge 100): session=${a.session}, missing()=[${a.missing()}] (still reported until the next valid frame)`);
  log('P4', `next valid frame -> ${code(() => a.add(enc[1]))}; the frame is NOT added: after it session=${a.session}; the same frame again -> ${code(() => a.add(enc[1]))}`);
}
// P5: explicit chunkChars overflow vs default growth
{
  const big = Uint8Array.from({ length: 32768 }, (_, i) => i & 255);
  let c = 'ok'; try { encodeMultipart(big, { chunkChars: 400 }); } catch (e) { c = e.code; }
  log('P5', `32768 bytes, explicit chunkChars=400 -> ${c}; default -> ${encodeMultipart(big).length} chunks`);
}
// P6: uneven chunk lengths only detected at completion
{
  const payload = Uint8Array.from({ length: 300 }, (_, i) => i & 255);
  const body = b64(payload); const s = sess(payload);
  const parts = [body.slice(0, 100), body.slice(100, 250), body.slice(250)];
  const a = new Assembler(); const res = [];
  parts.forEach((d, i) => res.push(code(() => a.add(mk(s, i, 3, d)))));
  log('P6', `uneven lengths 100/150/150: ${res.join(' | ')}`);
}
// P7: first-writer-wins poisoning of a missing index
{
  const payload = Uint8Array.from({ length: 900 }, (_, i) => i & 255);
  const enc = encodeMultipart(payload, { chunkChars: 200 });
  const p2 = parseChunk(enc[2]);
  const forged = mk(p2.session, 2, p2.total, (p2.data[0] === 'A' ? 'B' : 'A') + p2.data.slice(1));
  const a = new Assembler(); const res = [];
  res.push(code(() => a.add(forged)));
  for (let i = 0; i < enc.length; i++) res.push(`g${i}:${code(() => a.add(enc[i]))}`);
  log('P7', `forged frame for a missing index first, then the genuine transfer: ${res.join(' ')}; session after=${a.session}`);
}
// P8: a valid frame of another transfer is accepted when the assembler is empty (first frame wins)
{
  const enc1 = encodeMultipart(Uint8Array.from({ length: 900 }, (_, i) => i & 255), { chunkChars: 200 });
  const enc2 = encodeMultipart(Uint8Array.from({ length: 901 }, (_, i) => i & 255), { chunkChars: 200 });
  const a = new Assembler();
  log('P8', `empty assembler: first foreign frame -> ${code(() => a.add(enc2[0]))}; then genuine frame -> ${code(() => a.add(enc1[0]))}`);
}
console.log(out.join('\n'));
