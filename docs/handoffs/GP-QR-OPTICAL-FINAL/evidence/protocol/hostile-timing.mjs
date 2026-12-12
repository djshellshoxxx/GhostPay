// Time to reject hostile oversized strings (built package from origin/main 1366f40c). Run after npm run build -w @ghostpay/qr-exchange.
import { Assembler, encodeMultipart } from '../../../../../packages/qr-exchange/dist/index.js';
const a = new Assembler();
a.add(encodeMultipart(new Uint8Array(900).fill(7), { chunkChars: 200 })[0]);
const cases = {
  '1 MiB "A"': () => 'A'.repeat(1 << 20),
  '10 MiB "A"': () => 'A'.repeat(10 << 20),
  '16 MiB "A"': () => 'A'.repeat(16 << 20),
  '10^6 slashes': () => '/'.repeat(1_000_000),
  '200k x "GPQ1/"': () => 'GPQ1/'.repeat(200_000),
  '100k-digit index': () => `GPQ1/${'a'.repeat(16)}/${'9'.repeat(100_000)}/5/00000000/QQ`,
  '100k astral chars': () => '\u{1F600}'.repeat(100_000),
};
const out = [];
for (const [name, make] of Object.entries(cases)) {
  const text = make();
  const times = [];
  let code = 'ok';
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    try { a.add(text); } catch (e) { code = e.code; }
    times.push(performance.now() - t0);
  }
  out.push(`${name.padEnd(20)} -> ${code}, ${times.map((t) => t.toFixed(3)).join(' / ')} ms (5 runs), session intact: ${a.session !== null}, missing=${a.missing().length}`);
}
console.log(out.join('\n'));
