import { expect, it } from 'vitest';
import { Assembler, decodeQrImage, encodeMultipart } from './index.js';
const frames = encodeMultipart(Uint8Array.from({ length: 300 }, (_, i) => i & 255), { chunkChars: 64 });
it('F-D-01a: a NaN clock must not disable expiry', () => {
  let t = Number.NaN;
  const a = new Assembler({ now: () => t, maxAgeMs: 1000 });
  let first: unknown; try { a.add(frames[0]!); } catch (e) { first = e; }
  t = 1e15;
  let code: string | undefined; try { a.add(frames[1]!); } catch (e) { code = (e as { code?: string }).code; }
  expect(code ?? (first as { code?: string } | undefined)?.code).toMatch(/^(SESSION_EXPIRED|BAD_INPUT)$/);
});
it('F-D-01b: a backward clock jump must not extend a transfer', () => {
  let t = 10_000;
  const a = new Assembler({ now: () => t, maxAgeMs: 1000 });
  a.add(frames[0]!);
  t = 0;
  expect(() => a.add(frames[1]!)).toThrow(expect.objectContaining({ code: 'SESSION_EXPIRED' }));
});
it('F-D-03: maxBytes NaN must not disable the byte cap', async () => {
  const code = await decodeQrImage({ size: 50 * 1024 * 1024, type: 'image/png' }, { maxBytes: Number.NaN, env: {} }).then(() => 'ok', (e: { code?: string }) => e.code);
  expect(code).toMatch(/^(TOO_LARGE|BAD_INPUT)$/);
});
