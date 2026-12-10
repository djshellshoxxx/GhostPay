import { generateKeySet } from '@ghostpay/core-crypto';
import { bytesToHex } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import {
  Assembler,
  PublicSellerError,
  QrExchangeError,
  SettingsExchangeError,
  crc32Ascii,
  encodeMultipart,
  exportDeviceSettingsExchange,
  exportSellerPairing,
  imageHeaderDimensions,
  parseChunk,
  parseDeviceSettingsExchange,
  parsePublicMetaQr,
  parseSellerPairing,
  parseSettingsExchange,
  type DeviceSettingsOptions,
} from './index.js';

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

const SPEND = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const VIEW = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const SIGNER = '025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc';
const META = `st:eth:0x${SPEND}${VIEW}`;
const ALLOWED = [1, 84532, 11155111];
const OPTS: DeviceSettingsOptions = {
  allowedChainIds: [1, 84532],
  validateRpcUrl: (u) => new URL(u).toString(),
  validateRelayerUrl: (u) => new URL(u).toString(),
};

describe('GP-INPUT-QA CI seeded fuzz (@ghostpay/qr-exchange)', () => {
  it('seed 0x47505111: 1,500 QR payload mutations never crash untyped or leak secrets', () => {
    const r = mulberry32(0x47505111);
    const sentinel = 'SENTINEL_QR_SECRET_77';
    const chunk = encodeMultipart(Uint8Array.from({ length: 120 }, (_, i) => i))[0]!;
    const pairing = exportSellerPairing({ metaAddress: META, signerPublicKey: SIGNER }, [84532], ALLOWED);
    const v2 = exportDeviceSettingsExchange(
      { rpcUrls: { '1': 'https://rpc.example/' }, pinnedSigners: [bytesToHex(generateKeySet().spendingPublicKey)] },
      OPTS,
    );
    const seeds = [chunk, pairing, META, v2];
    const muts = ['\u0000', '\uFEFF', '\u00A0', '\uD800', '\\', '@', '?', '=', '/', 'A', sentinel];

    for (let i = 0; i < 1500; i++) {
      const base = pick(r, seeds);
      const pos = Math.floor(r() * (base.length + 1));
      const mutated = base.slice(0, pos) + pick(r, muts) + base.slice(pos + Math.floor(r() * 4));
      for (const fn of [
        () => parseChunk(mutated),
        () => parsePublicMetaQr(mutated),
        () => parseSellerPairing(mutated, ALLOWED),
        () => parseSettingsExchange(mutated),
        () => parseDeviceSettingsExchange(mutated, OPTS),
      ]) {
        try {
          fn();
        } catch (err) {
          expect(err instanceof QrExchangeError || err instanceof PublicSellerError || err instanceof SettingsExchangeError).toBe(true);
          expect((err as Error).message).not.toContain(sentinel);
        }
      }
    }
  });

  it('seed 0x47504d11: 400 malformed multipart sequences & cross-session contamination preserve Assembler isolation', () => {
    const r = mulberry32(0x47504d11);
    const payloadA = Uint8Array.from({ length: 900 }, (_, i) => (i * 13 + 5) & 0xff);
    const payloadB = Uint8Array.from({ length: 900 }, (_, i) => (i * 29 + 11) & 0xff);
    const chunksA = encodeMultipart(payloadA, { chunkChars: 200 });
    const chunksB = encodeMultipart(payloadB, { chunkChars: 200 });
    const conflictsA = chunksA.map((c) => {
      const p = parseChunk(c);
      const body = `${p.data[0] === 'A' ? 'B' : 'A'}${p.data.slice(1)}`;
      const crc = crc32Ascii(`${p.session}/${String(p.index)}/${String(p.total)}/${body}`).toString(16).padStart(8, '0');
      return `GPQ1/${p.session}/${String(p.index)}/${String(p.total)}/${crc}/${body}`;
    });

    for (let run = 0; run < 400; run++) {
      let t = 1000;
      const a = new Assembler({ now: () => t, maxAgeMs: 250 });
      const b = new Assembler({ now: () => t, maxAgeMs: 100_000 });
      a.add(chunksA[0]!);
      b.add(chunksB[0]!);
      for (let step = 0; step < 12; step++) {
        const op = Math.floor(r() * 5);
        const idx = Math.floor(r() * chunksA.length);
        try {
          if (op === 0) a.add(chunksB[idx]!);
          else if (op === 1) a.add(conflictsA[idx]!);
          else if (op === 2) a.add('GPQ1/deadbeef01234567/0/1/00000000/AAAA');
          else if (op === 3) t += Math.floor(r() * 80);
          else a.add(chunksA[idx]!);
        } catch (err) {
          expect(err).toBeInstanceOf(QrExchangeError);
        }
        expect(b.session).toBe(parseChunk(chunksB[0]!).session);
      }
      if (a.session === parseChunk(chunksA[0]!).session) {
        for (const c of chunksA) {
          try {
            a.add(c);
          } catch (err) {
            expect(err).toBeInstanceOf(QrExchangeError);
          }
        }
      }
      for (const c of chunksB) {
        const res = b.add(c);
        if (res.complete) expect(res.payload).toEqual(payloadB);
      }
    }
  });

  it('seed 0x47504811: 1,000 fuzzed PNG/GIF/JPEG/WebP header probes never crash or exceed bounds', () => {
    const r = mulberry32(0x47504811);
    const prefixes = [
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
      [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
      [0xff, 0xd8, 0xff, 0xc0],
      [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50],
    ];
    for (let i = 0; i < 1000; i++) {
      const prefix = pick(r, prefixes);
      const buf = new Uint8Array(prefix.length + Math.floor(r() * 40));
      buf.set(prefix);
      for (let j = prefix.length; j < buf.length; j++) buf[j] = Math.floor(r() * 256);
      const dims = imageHeaderDimensions(buf);
      if (dims !== null && dims !== undefined) {
        expect(dims.width > 0 && dims.height > 0).toBe(true);
      }
    }
  });
});
