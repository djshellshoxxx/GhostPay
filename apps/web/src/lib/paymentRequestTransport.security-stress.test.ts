/** Real invoice signatures/AES-GCM and QR assembly composed with request-file import.
 * Synthetic testnet invoices only. This is not physical-camera or wallet acceptance. */
import { describe, expect, it } from 'vitest';
import { Assembler, QrExchangeError, crc32Ascii, encodeMultipart, parseChunk } from '@ghostpay/qr-exchange';
import {
  FRAGMENT_PREFIX, InvoiceError, canonicalize, decodeBase64Url, encodeBase64Url, encodeFragment,
  invoiceDigest, openFragment, parseFragment, parsePaymentRequestFile, serializePaymentRequestFile,
} from '@ghostpay/invoice-schema';
import { META, NOW, OTHER_META, SIGNER, sampleSigned, seededRng } from '../../../../packages/invoice-schema/src/fixtures.testutil';

const encode = new TextEncoder();
const decode = new TextDecoder('utf-8', { fatal: true });
const envelope = (fragment: string): Record<string, unknown> =>
  JSON.parse(decode.decode(decodeBase64Url(fragment.slice(FRAGMENT_PREFIX.length)))) as Record<string, unknown>;
const fragmentOf = (value: unknown): string => FRAGMENT_PREFIX + encodeBase64Url(encode.encode(canonicalize(value)));

function shuffled<T>(items: readonly T[], seed: number): T[] {
  const result = [...items]; let state = seed;
  for (let i = result.length - 1; i > 0; i--) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1); [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

async function cannotAuthenticate(fragment: string): Promise<void> {
  try { expect((await parseFragment(fragment, { pinnedSigners: [SIGNER] })).verification.signatureValid).toBe(false); }
  catch (error) { expect(error).toBeInstanceOf(InvoiceError); }
}

describe('signed/private invoice → request file → multipart QR → import security stress', () => {
  it('preserves 64 exact signed intents across interleaved receiver sessions and duplicate frames (seed 0x51a9)', async () => {
    for (let pair = 0; pair < 32; pair++) {
      const signed = [0, 1].map(side => sampleSigned({ chainId: 11155111,
        metaAddress: side === 0 ? META : OTHER_META,
        amountPolicy: { mode: 'fixed_token', tokenAmount: ((1n << 53n) + BigInt(pair * 97 + side)).toString() },
        feePolicy: side === 0 ? 'payer_pays' : 'seller_pays', expiresAt: NOW + 3600 + pair,
        memo: `Synthetic receiver ${side}, request ${pair}`,
      }, `transport-invoice:${pair}:${side}`));
      const fragments = await Promise.all(signed.map((invoice, side) => encodeFragment(invoice,
        { encrypt: true, rng: seededRng(`transport-encryption:${pair}:${side}`) })));
      const files = fragments.map(serializePaymentRequestFile);
      const frames = files.map(file => shuffled(encodeMultipart(encode.encode(file), { chunkChars: 100 }), 0x51a9 + pair));
      const receivers = [new Assembler(), new Assembler()];
      const restored: (Uint8Array | undefined)[] = [undefined, undefined];
      for (let at = 0; at < Math.max(...frames.map(list => list.length)); at++) {
        for (const side of [0, 1]) {
          const frame = frames[side]![at]; if (frame === undefined) continue;
          const current = receivers[side]!.add(frame);
          expect(receivers[side]!.add(frame)).toEqual(current);
          if (!current.complete) expect(current.payload).toBeUndefined();
          else restored[side] = current.payload;
          // A frame from a different receiver must neither advance nor replace this session.
          expect(() => receivers[side]!.add(frames[1 - side]![0]!)).toThrow(QrExchangeError);
        }
      }
      for (const side of [0, 1]) {
        expect(decode.decode(restored[side])).toBe(files[side]);
        const imported = parsePaymentRequestFile(decode.decode(restored[side]));
        const parsed = await parseFragment(imported.fragment, { pinnedSigners: [SIGNER] });
        expect(parsed.invoice).toEqual(signed[side]!.invoice);
        expect(invoiceDigest(parsed.invoice)).toEqual(invoiceDigest(signed[side]!.invoice));
        expect(parsed.verification).toEqual({ signatureValid: true, signerPinned: true });
        expect(parsed.invoice.metaAddress).not.toBe(signed[1 - side]!.invoice.metaAddress);
      }
    }
  }, 60_000);

  it('refuses 96 cross-invoice encrypted component substitutions after transport import', async () => {
    for (let run = 0; run < 24; run++) {
      const first = sampleSigned({ chainId: 11155111, memo: `private A ${run}` }, `a:${run}`);
      const second = sampleSigned({ chainId: 11155111, metaAddress: OTHER_META, memo: `private B ${run}` }, `b:${run}`);
      const a = envelope(await encodeFragment(first, { encrypt: true, rng: seededRng(`a-key:${run}`) }));
      const b = envelope(await encodeFragment(second, { encrypt: true, rng: seededRng(`b-key:${run}`) }));
      for (const field of ['k', 'n', 'c', 'all']) {
        const changed = structuredClone(a);
        changed['enc'] = field === 'all' ? b['enc'] : { ...(a['enc'] as object),
          [field]: (b['enc'] as Record<string, unknown>)[field] };
        const imported = parsePaymentRequestFile(serializePaymentRequestFile(fragmentOf(changed)));
        await cannotAuthenticate(imported.fragment);
      }
    }
  }, 60_000);

  it('refuses 32 CRC-valid payload substitutions, clears failed assembly and accepts only a fresh complete transfer', async () => {
    for (let run = 0; run < 32; run++) {
      const original = await encodeFragment(sampleSigned({ chainId: 11155111, memo: `signed transport ${run}` }, `crc:${run}`),
        { encrypt: true, rng: seededRng(`crc-key:${run}`) });
      const file = serializePaymentRequestFile(original);
      const frames = encodeMultipart(encode.encode(file), { chunkChars: 100 });
      const chunk = parseChunk(frames[0]!);
      const data = (chunk.data[0] === 'A' ? 'B' : 'A') + chunk.data.slice(1);
      const crc = crc32Ascii(`${chunk.session}/${chunk.index}/${chunk.total}/${data}`).toString(16).padStart(8, '0');
      const forged = `GPQ1/${chunk.session}/${chunk.index}/${chunk.total}/${crc}/${data}`;
      const receiver = new Assembler();
      receiver.add(forged);
      for (const frame of frames.slice(1, -1)) expect(receiver.add(frame).complete).toBe(false);
      expect(() => receiver.add(frames.at(-1)!)).toThrow(QrExchangeError);
      expect(receiver.session).toBeNull();
      let restored;
      for (const frame of shuffled(frames, 0xc0de + run)) restored = receiver.add(frame);
      expect(restored?.complete).toBe(true);
      if (restored?.payload === undefined) throw new Error('Expected complete restored request');
      const imported = parsePaymentRequestFile(decode.decode(restored.payload));
      expect(imported.fragment).toBe(original);
      expect((await parseFragment(imported.fragment)).verification.signatureValid).toBe(true);
    }
  }, 60_000);

  it('preserves the separate-passphrase boundary after QR recovery and never infers a password from the file', async () => {
    const passphrase = 'synthetic cedar linen orbit meadow';
    const signed = sampleSigned({ chainId: 11155111, memo: 'synthetic private transport details' }, 'passphrase-transport');
    const fragment = await encodeFragment(signed, { passphrase, scryptN: 32768, rng: seededRng('passphrase-transport') });
    const file = serializePaymentRequestFile(fragment);
    expect(file).not.toContain(passphrase);
    expect(JSON.stringify(envelope(fragment))).not.toContain(signed.invoice.memo);
    const receiver = new Assembler(); let assembled;
    for (const frame of shuffled(encodeMultipart(encode.encode(file), { chunkChars: 100 }), 0xd05)) assembled = receiver.add(frame);
    expect(assembled?.complete).toBe(true);
    if (assembled?.payload === undefined) throw new Error('Expected complete passphrase request');
    const imported = parsePaymentRequestFile(decode.decode(assembled.payload));
    expect((await openFragment(imported.fragment)).status).toBe('needsPassphrase');
    await expect(parseFragment(imported.fragment, { passphrase: 'incorrect synthetic password' })).rejects.toBeInstanceOf(InvoiceError);
    expect((await parseFragment(imported.fragment, { passphrase, pinnedSigners: [SIGNER] })).invoice).toEqual(signed.invoice);
  }, 30_000);
});
