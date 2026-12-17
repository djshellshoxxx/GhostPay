import { Assembler, encodeMultipart, decodeQrImage, parseChunk } from '../../../../../../packages/qr-exchange/dist/index.js';
const p = Uint8Array.from({ length: 300 }, (_, i) => i & 255);
const f = encodeMultipart(p, { chunkChars: 64 });
// F-clock-nan
let t = NaN; let a = new Assembler({ now: () => t, maxAgeMs: 1000 }); a.add(f[0]); t = 1e15;
let r1; try { r1 = a.add(f[1]).received; } catch (e) { r1 = e.code; }
// F-clock-back
t = 10_000; a = new Assembler({ now: () => t, maxAgeMs: 1000 }); a.add(f[0]); t = 0; let r2; try { r2 = a.add(f[1]).received; } catch (e) { r2 = e.code; }
t = 900; let r2b; try { r2b = a.add(f[2]).received; } catch (e) { r2b = e.code; }
// F-done-conflict: a same-session forged body after completion
a = new Assembler(); for (const x of f) a.add(x);
const c0 = parseChunk(f[0]);
const { crc32Ascii } = await import('../../../../../../packages/qr-exchange/dist/index.js');
const data = 'B' + c0.data.slice(1);
const forged = `GPQ1/${c0.session}/0/${c0.total}/${crc32Ascii(`${c0.session}/0/${c0.total}/${data}`).toString(16).padStart(8,'0')}/${data}`;
let r3; try { const r = a.add(forged); r3 = { complete: r.complete, same: Buffer.compare(Buffer.from(r.payload), Buffer.from(p)) === 0 }; } catch (e) { r3 = e.code; }
// F-maxbytes-nan
let r4; try { r4 = await decodeQrImage({ size: 50 * 1024 * 1024, type: 'image/png' }, { maxBytes: NaN, env: {} }); } catch (e) { r4 = e.code; }
let r5; try { r5 = await decodeQrImage({ size: 50 * 1024 * 1024, type: 'image/png' }, { env: {} }); } catch (e) { r5 = e.code; }
console.log(JSON.stringify({ clockNaN_afterHugeIdle: r1, clockBackward_acceptedReceived: r2, clockBackward_then900: r2b, completedThenForgedSameSession: r3, maxBytesNaN_50MiB: r4, default_50MiB: r5 }));
