import fs from 'node:fs';
import path from 'node:path';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { describe, expect, it } from 'vitest';
import { decodeBhttpRequest, decodeBhttpResponse } from './bhttp.js';
import { NetTransportError } from './errors.js';
import {
  AEAD_AES_128_GCM,
  AEAD_AES_256_GCM,
  KDF_HKDF_SHA256,
  KEM_X25519_HKDF_SHA256,
  createWebCryptoOhttpHpke,
  deriveX25519KeyPair,
  generateX25519KeyPair,
  sealBaseWithEphemeral,
  x25519PublicFromPrivate,
} from './hpke.js';
import {
  decapsulateResponse,
  encapsulateRequest,
  gatewayDecapsulate,
  parseKeyConfig,
  requestHeader,
  requestInfo,
  selectSuite,
} from './ohttp.js';
import * as ohttpBrowser from './ohttp-browser.js';

function bigIntToLe32(v: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let x = v;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

const P25519 = (1n << 255n) - 19n;
const LOW_ORDER_X25519_POINTS: readonly Uint8Array[] = [
  bigIntToLe32(0n),
  bigIntToLe32(1n),
  bigIntToLe32(325606250916557431795983626356110631294008115727848805560023387167927233504n),
  bigIntToLe32(39382357235489614581723060781553021112529911719440698176882885853963445705823n),
  bigIntToLe32(P25519 - 1n),
  bigIntToLe32(P25519),
  bigIntToLe32(P25519 + 1n),
];

function errCode(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(NetTransportError);
    return (e as NetTransportError).code;
  }
  throw new Error('expected throw');
}

async function errCodeAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (e) {
    expect(e).toBeInstanceOf(NetTransportError);
    return (e as NetTransportError).code;
  }
  throw new Error('expected async throw');
}

describe('RFC 9180 HPKE DHKEM(X25519, HKDF-SHA256) Base mode official test vectors', () => {
  it('matches RFC 9180 A.1.1 (AES-128-GCM) byte-for-byte', async () => {
    const ikmE = hexToBytes('7268600d403fce431561aef583ee1613527cff655c1343f29812e66706df3234');
    const ikmR = hexToBytes('6db9df30aa07dd42ee5e8181afdb977e538f5e1fec8a06223f33f7013e525037');
    const kpE = await deriveX25519KeyPair(ikmE);
    const kpR = await deriveX25519KeyPair(ikmR);

    expect(bytesToHex(kpE.privateKey)).toBe('52c4a758a802cd8b936eceea314432798d5baf2d7e9235dc084ab1b9cfa2f736');
    expect(bytesToHex(kpE.publicKey)).toBe('37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431');
    expect(bytesToHex(kpR.privateKey)).toBe('4612c550263fc8ad58375df3f557aac531d26850903e55a9f23f21d8534e8ac8');
    expect(bytesToHex(kpR.publicKey)).toBe('3948cfe0ad1ddb695d780e59077195da6c56506b027329794ab02bca80815c4d');

    const info = hexToBytes('4f6465206f6e2061204772656369616e2055726e');
    const aad0 = hexToBytes('436f756e742d30');
    const pt0 = hexToBytes('4265617574792069732074727574682c20747275746820626561757479');

    const sealed = await sealBaseWithEphemeral({
      aeadId: AEAD_AES_128_GCM,
      recipientPublicKey: kpR.publicKey,
      ephemeralPrivateKey: kpE.privateKey,
      info,
      plaintext: pt0,
      aad: aad0,
    });
    expect(bytesToHex(sealed.enc)).toBe('37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431');
    expect(bytesToHex(sealed.ciphertext)).toBe('f938558b5d72f1a23810b4be2ab4f84331acc02fc97babc53a52ae8218a355a96d8770ac83d07bea87e13c512a');
    expect(bytesToHex(await sealed.exportSecret(new Uint8Array(0), 32))).toBe('3853fe2b4035195a573ffc53856e77058e15d9ea064de3e59f4961d0095250ee');
  });

  it('matches RFC 9180 A.1.2 (AES-256-GCM) byte-for-byte', async () => {
    const ikmE = hexToBytes('2cd7c601cefb3d42a62b04b7a9041494c06c7843818e0ce28a8f704ae7ab20f9');
    const ikmR = hexToBytes('dac33b0e9db1b59dbbea58d59a14e7b5896e9bdf98fad6891e99d1686492b9ee');
    const kpE = await deriveX25519KeyPair(ikmE);
    const kpR = await deriveX25519KeyPair(ikmR);

    expect(bytesToHex(kpE.privateKey)).toBe('179d4b53b6365c45b600c4163b61d95cbc2f4d9e36f1695558dce265ab8bab11');
    expect(bytesToHex(kpE.publicKey)).toBe('6c93e09869df3402d7bf231bf540fadd35cd56be14f97178f0954db94b7fc256');
    expect(bytesToHex(kpR.privateKey)).toBe('497b4502664cfea5d5af0b39934dac72242a74f8480451e1aee7d6a53320333d');
    expect(bytesToHex(kpR.publicKey)).toBe('430f4b9859665145a6b1ba274024487bd66f03a2dd577d7753c68d7d7d00c00c');

    const info = hexToBytes('4f6465206f6e2061204772656369616e2055726e');
    const aad0 = hexToBytes('436f756e742d30');
    const pt0 = hexToBytes('4265617574792069732074727574682c20747275746820626561757479');

    const sealed = await sealBaseWithEphemeral({
      aeadId: AEAD_AES_256_GCM,
      recipientPublicKey: kpR.publicKey,
      ephemeralPrivateKey: kpE.privateKey,
      info,
      plaintext: pt0,
      aad: aad0,
    });
    expect(bytesToHex(sealed.enc)).toBe('6c93e09869df3402d7bf231bf540fadd35cd56be14f97178f0954db94b7fc256');
    expect(bytesToHex(sealed.ciphertext)).toBe('e5d84cd531cfb583096e7cfa9641bd3079cf3a91cda813c52deb5f512be9931980a41de125a925cdad859d5b7a');
    expect(bytesToHex(await sealed.exportSecret(new Uint8Array(0), 32))).toBe('ded6cffafaea6b812cbf3e241e88332adbc077aca81512914213810ee291770a');
  });
});

describe('RFC 9458 Appendix A OHTTP + RFC 9292 §3.6 truncated BHTTP vectors', () => {
  it('reproduces RFC 9458 Appendix A request & response byte-for-byte and opens via createWebCryptoOhttpHpke', async () => {
    const skR = hexToBytes('3c168975674b2fa8e465970b79c8dcf09f1c741626480bd4c6162fc5b6a98e1a');
    const keyCfgBytes = hexToBytes('01002031e1f05a740102115220e9af918f738674aec95f54db6e04eb705aae8e79815500080001000100010003');
    const cfg = parseKeyConfig(keyCfgBytes);
    expect(bytesToHex(await x25519PublicFromPrivate(skR))).toBe(bytesToHex(cfg.publicKey));

    const bhttpReq = hexToBytes('00034745540568747470730b6578616d706c652e636f6d012f');
    const decodedReq = decodeBhttpRequest(bhttpReq, { allowTruncatedZeros: true });
    expect(decodedReq).toEqual({
      method: 'GET',
      scheme: 'https',
      authority: 'example.com',
      path: '/',
      headers: [],
      content: new Uint8Array(0),
    });
    expect(errCode(() => decodeBhttpRequest(bhttpReq))).toBe('OHTTP_FRAMING');

    const hdr = requestHeader(cfg.keyId, cfg.kemId, { kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES_128_GCM });
    const info = requestInfo(hdr);
    expect(bytesToHex(info)).toBe('6d6573736167652f626874747020726571756573740001002000010001');

    const skE = hexToBytes('bc51d5e930bda26589890ac7032f70ad12e4ecb37abb1b65b1256c9c48999c73');
    const sealed = await sealBaseWithEphemeral({
      aeadId: AEAD_AES_128_GCM,
      recipientPublicKey: cfg.publicKey,
      ephemeralPrivateKey: skE,
      info,
      plaintext: bhttpReq,
    });
    const encReq = concatBytes(hdr, sealed.enc, sealed.ciphertext);
    expect(bytesToHex(encReq)).toBe(
      '010020000100014b28f881333e7c164ffc499ad9796f877f4e1051ee6d31bad19dec96c208b4726374e469135906992e1268c594d2a10c695d858c40a026e7965e7d86b83dd440b2c0185204b4d63525',
    );

    const hpke = createWebCryptoOhttpHpke();
    const opened = await hpke.openRequest({
      kemId: cfg.kemId,
      kdfId: KDF_HKDF_SHA256,
      aeadId: AEAD_AES_128_GCM,
      recipient: { privateKey: skR, publicKey: cfg.publicKey },
      enc: sealed.enc,
      info,
      ciphertext: sealed.ciphertext,
    });
    expect(opened.plaintext).toEqual(bhttpReq);

    const responseContext = new TextEncoder().encode('message/bhttp response');
    const respSecretS = await sealed.exportSecret(responseContext, 16);
    const respSecretR = await opened.exportSecret(responseContext, 16);
    expect(bytesToHex(respSecretS)).toBe('62d87a6ba569ee81014c2641f52bea36');
    expect(respSecretR).toEqual(respSecretS);

    const bhttpResp = hexToBytes('0140c8');
    expect(decodeBhttpResponse(bhttpResp, { allowTruncatedZeros: true })).toEqual({
      status: 200,
      headers: [],
      content: new Uint8Array(0),
    });
    expect(errCode(() => decodeBhttpResponse(bhttpResp))).toBe('OHTTP_FRAMING');

    const respNonce = hexToBytes('c789e7151fcba46158ca84b04464910d');
    const respCt = await hpke.sealResponse({
      kdfId: KDF_HKDF_SHA256,
      aeadId: AEAD_AES_128_GCM,
      secret: respSecretR,
      salt: concatBytes(sealed.enc, respNonce),
      plaintext: bhttpResp,
    });
    const encResp = concatBytes(respNonce, respCt);
    expect(bytesToHex(encResp)).toBe('c789e7151fcba46158ca84b04464910d86f9013e404feea014e7be4a441f234f857fbd');

    const openedResp = await decapsulateResponse(
      encResp,
      { enc: sealed.enc, suite: { kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES_128_GCM }, exportSecret: sealed.exportSecret },
      hpke,
    );
    expect(openedResp).toEqual(bhttpResp);
  });

  it('rejects malformed truncated BHTTP mid-field or non-zero trailing bytes even with allowTruncatedZeros', () => {
    expect(errCode(() => decodeBhttpRequest(Uint8Array.of(0, 3, 0x47, 0x45), { allowTruncatedZeros: true }))).toBe('OHTTP_FRAMING');
    expect(errCode(() => decodeBhttpRequest(hexToBytes('00034745540568747470730b6578616d706c652e636f6d012f0101'), { allowTruncatedZeros: true }))).toBe('OHTTP_FRAMING');
    expect(errCode(() => decodeBhttpResponse(Uint8Array.of(1, 0x40, 0xc8, 0x01, 0x02), { allowTruncatedZeros: true }))).toBe('OHTTP_FRAMING');
  });
});

describe('Security boundaries & error handling (real HPKE)', () => {
  it('rejects all 7 RFC 7748 low-order X25519 points in both sealRequest and openRequest', async () => {
    const hpke = createWebCryptoOhttpHpke();
    const kp = await generateX25519KeyPair();
    const cfg = {
      keyId: 7,
      kemId: KEM_X25519_HKDF_SHA256,
      publicKey: kp.publicKey,
      suites: [{ kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES_256_GCM }],
    };
    const hdr = requestHeader(cfg.keyId, cfg.kemId, cfg.suites[0]!);
    const info = requestInfo(hdr);

    for (const badPt of LOW_ORDER_X25519_POINTS) {
      expect(await errCodeAsync(() => hpke.sealRequest({
        kemId: KEM_X25519_HKDF_SHA256,
        kdfId: KDF_HKDF_SHA256,
        aeadId: AEAD_AES_256_GCM,
        recipientPublicKey: badPt,
        info,
        plaintext: Uint8Array.of(1, 2, 3),
      }))).toBe('OHTTP_DECAP');

      expect(await errCodeAsync(() => hpke.openRequest({
        kemId: KEM_X25519_HKDF_SHA256,
        kdfId: KDF_HKDF_SHA256,
        aeadId: AEAD_AES_256_GCM,
        recipient: kp,
        enc: badPt,
        info,
        ciphertext: new Uint8Array(24),
      }))).toBe('OHTTP_DECAP');
    }
  });

  it('supports AEAD_AES_128_GCM and AEAD_AES_256_GCM roundtrip and rejects wrong key, suite, tampered header/ct/nonce', async () => {
    const hpke = createWebCryptoOhttpHpke();
    expect(hpke.supports(KEM_X25519_HKDF_SHA256, KDF_HKDF_SHA256, AEAD_AES_128_GCM)).toBe(true);
    expect(hpke.supports(KEM_X25519_HKDF_SHA256, KDF_HKDF_SHA256, AEAD_AES_256_GCM)).toBe(true);
    expect(hpke.supports(0x0021, KDF_HKDF_SHA256, AEAD_AES_128_GCM)).toBe(false);
    expect(hpke.supports(KEM_X25519_HKDF_SHA256, 0x0002, AEAD_AES_128_GCM)).toBe(false);
    expect(hpke.supports(KEM_X25519_HKDF_SHA256, KDF_HKDF_SHA256, 0x0003)).toBe(false);
    expect(hpke.randomBytes(16)).toHaveLength(16);

    const kp1 = await generateX25519KeyPair();
    const kp2 = await generateX25519KeyPair();
    const cfg = {
      keyId: 9,
      kemId: KEM_X25519_HKDF_SHA256,
      publicKey: kp1.publicKey,
      suites: [{ kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES_256_GCM }],
    };
    const { config, suite } = selectSuite([cfg], hpke);
    const pt = new TextEncoder().encode('ghostpay-real-hpke-roundtrip');
    const { message, context } = await encapsulateRequest(pt, config, suite, hpke);

    const gw = await gatewayDecapsulate(message, [{ config: cfg, recipient: kp1 }], hpke);
    expect(gw.bhttp).toEqual(pt);
    const resp = await gw.respond(Uint8Array.of(99, 100));
    expect(await decapsulateResponse(resp, context, hpke)).toEqual(Uint8Array.of(99, 100));

    // Wrong recipient key
    expect(await errCodeAsync(() => gatewayDecapsulate(message, [{ config: cfg, recipient: kp2 }], hpke))).toBe('OHTTP_DECAP');
    // Tampered request byte
    const badReq = Uint8Array.from(message);
    badReq[badReq.length - 1]! ^= 1;
    expect(await errCodeAsync(() => gatewayDecapsulate(badReq, [{ config: cfg, recipient: kp1 }], hpke))).toBe('OHTTP_DECAP');
    // Tampered response byte
    const badResp = Uint8Array.from(resp);
    badResp[badResp.length - 1]! ^= 1;
    expect(await errCodeAsync(() => decapsulateResponse(badResp, context, hpke))).toBe('OHTTP_DECAP');
    // Invalid lengths / unsupported suite
    expect(await errCodeAsync(() => deriveX25519KeyPair(new Uint8Array(16)))).toBe('OHTTP_KEYCONFIG');
    expect(await errCodeAsync(() => x25519PublicFromPrivate(new Uint8Array(31)))).toBe('OHTTP_KEYCONFIG');
    expect(await errCodeAsync(() => hpke.sealRequest({
      kemId: 0x0010, kdfId: 1, aeadId: 1, recipientPublicKey: kp1.publicKey, info: new Uint8Array(0), plaintext: pt,
    }))).toBe('OHTTP_DECAP');
    expect(await errCodeAsync(() => hpke.openRequest({
      kemId: KEM_X25519_HKDF_SHA256, kdfId: 1, aeadId: 1, recipient: {}, enc: kp2.publicKey, info: new Uint8Array(0), ciphertext: pt,
    }))).toBe('OHTTP_DECAP');
    expect(await errCodeAsync(() => hpke.sealResponse({
      kdfId: 1, aeadId: 3, secret: new Uint8Array(16), salt: new Uint8Array(48), plaintext: pt,
    }))).toBe('OHTTP_DECAP');
    expect(await errCodeAsync(() => hpke.openResponse({
      kdfId: 1, aeadId: 1, secret: new Uint8Array(8), salt: new Uint8Array(48), ciphertext: new Uint8Array(24),
    }))).toBe('OHTTP_DECAP');
  });

  it('ohttp-browser subpath is exposed and contains zero node: imports', () => {
    expect(typeof ohttpBrowser.createWebCryptoOhttpHpke).toBe('function');
    expect(typeof ohttpBrowser.encapsulateRequest).toBe('function');
    expect(typeof ohttpBrowser.decodeBhttpRequest).toBe('function');
    const srcPath = path.resolve(import.meta.dirname, 'ohttp-browser.ts');
    const hpkeSrcPath = path.resolve(import.meta.dirname, 'hpke.ts');
    expect(fs.readFileSync(srcPath, 'utf8')).not.toMatch(/['"]node:/);
    expect(fs.readFileSync(hpkeSrcPath, 'utf8')).not.toMatch(/['"]node:/);
  });
});

describe('Edge cases & cleanup coverage', () => {
  it('supports recipient handle without cached publicKey and validates randomBytes / exportSecret bounds', async () => {
    const hpke = createWebCryptoOhttpHpke();
    expect(hpke.randomBytes(0)).toEqual(new Uint8Array(0));
    expect(errCode(() => hpke.randomBytes(-1))).toBe('OHTTP_DECAP');
    expect(errCode(() => hpke.randomBytes(70_000))).toBe('OHTTP_DECAP');

    const kp = await generateX25519KeyPair();
    const cfg = {
      keyId: 3,
      kemId: KEM_X25519_HKDF_SHA256,
      publicKey: kp.publicKey,
      suites: [{ kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES_128_GCM }],
    };
    const pt = Uint8Array.of(42, 43);
    const { message, context } = await encapsulateRequest(pt, cfg, cfg.suites[0]!, hpke);
    expect(await context.exportSecret(new Uint8Array(0), 0)).toEqual(new Uint8Array(0));
    expect(await errCodeAsync(() => context.exportSecret(new Uint8Array(0), 9000))).toBe('OHTTP_DECAP');

    // Recipient handle with only privateKey (publicKey omitted)
    const gw = await gatewayDecapsulate(message, [{ config: cfg, recipient: { privateKey: kp.privateKey } }], hpke);
    expect(gw.bhttp).toEqual(pt);
    const encResp = await gw.respond(Uint8Array.of(9));
    expect(await decapsulateResponse(encResp, context, hpke)).toEqual(Uint8Array.of(9));

    // Malformed recipient handle missing privateKey or wrong publicKey type
    expect(await errCodeAsync(() => hpke.openRequest({
      kemId: KEM_X25519_HKDF_SHA256,
      kdfId: KDF_HKDF_SHA256,
      aeadId: AEAD_AES_128_GCM,
      recipient: { privateKey: kp.privateKey, publicKey: new Uint8Array(10) },
      enc: context.enc,
      info: new Uint8Array(0),
      ciphertext: new Uint8Array(24),
    }))).toBe('OHTTP_DECAP');
  });

  it('throws UNSUPPORTED_ENV when globalThis.crypto.subtle is unavailable', async () => {
    const { vi } = await import('vitest');
    vi.stubGlobal('crypto', undefined);
    try {
      const hpke = createWebCryptoOhttpHpke();
      expect(() => hpke.randomBytes(16)).toThrow(NetTransportError);
      await expect(generateX25519KeyPair()).rejects.toMatchObject({ code: 'UNSUPPORTED_ENV' });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
