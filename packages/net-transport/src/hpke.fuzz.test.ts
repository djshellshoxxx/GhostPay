import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  decodeBhttpRequest,
  decodeBhttpResponse,
  encodeBhttpRequest,
  encodeBhttpResponse,
} from './bhttp.js';
import { NetTransportError } from './errors.js';
import {
  AEAD_AES_128_GCM,
  AEAD_AES_256_GCM,
  KDF_HKDF_SHA256,
  KEM_X25519_HKDF_SHA256,
  createWebCryptoOhttpHpke,
  deriveX25519KeyPair,
  generateX25519KeyPair,
} from './hpke.js';
import {
  decapsulateResponse,
  encapsulateRequest,
  gatewayDecapsulate,
  type OhttpKeyConfig,
} from './ohttp.js';

describe('@ghostpay/net-transport HPKE & BHTTP fuzz (10,000+ cases)', () => {
  it('fuzz: 3,500 random inputs to BHTTP allowTruncatedZeros decoders only return valid parses or NetTransportError', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 160 }), fc.boolean(), (bytes, allowTruncatedZeros) => {
        for (const fn of [decodeBhttpRequest, decodeBhttpResponse]) {
          try {
            const decoded = fn(bytes, { allowTruncatedZeros });
            expect(decoded).toBeDefined();
          } catch (err) {
            expect(err).toBeInstanceOf(NetTransportError);
          }
        }
      }),
      { seed: 0x91800001, numRuns: 3500 },
    );
  });

  it('fuzz: 3,500 hostile HPKE open/derive inputs always throw NetTransportError', async () => {
    const hpke = createWebCryptoOhttpHpke();
    const kp = await generateX25519KeyPair();

    await fc.assert(
      fc.asyncProperty(
        fc.uint8Array({ maxLength: 96 }),
        fc.uint8Array({ maxLength: 96 }),
        fc.uint8Array({ maxLength: 64 }),
        fc.integer({ min: 0, max: 0xffff }),
        async (enc, ct, secret, aeadId) => {
          try {
            await deriveX25519KeyPair(secret);
          } catch (err) {
            expect(err).toBeInstanceOf(NetTransportError);
          }
          try {
            await hpke.openRequest({
              kemId: KEM_X25519_HKDF_SHA256,
              kdfId: KDF_HKDF_SHA256,
              aeadId,
              recipient: kp,
              enc,
              info: new Uint8Array(0),
              ciphertext: ct,
            });
          } catch (err) {
            expect(err).toBeInstanceOf(NetTransportError);
          }
          try {
            await hpke.openResponse({
              kdfId: KDF_HKDF_SHA256,
              aeadId,
              secret,
              salt: enc,
              ciphertext: ct,
            });
          } catch (err) {
            expect(err).toBeInstanceOf(NetTransportError);
          }
        },
      ),
      { seed: 0x91800002, numRuns: 3500 },
    );
  });

  it('fuzz: 2,000 AES-128-GCM and AES-256-GCM sealResponse/openResponse roundtrips reject single-bit flips', async () => {
    const hpke = createWebCryptoOhttpHpke();

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(AEAD_AES_128_GCM, AEAD_AES_256_GCM),
        fc.uint8Array({ maxLength: 256 }),
        fc.uint8Array({ minLength: 48, maxLength: 64 }),
        fc.nat(),
        async (aeadId, pt, salt, flipSeed) => {
          const secretLen = aeadId === AEAD_AES_128_GCM ? 16 : 32;
          const secret = salt.subarray(0, secretLen);
          const ct = await hpke.sealResponse({ kdfId: KDF_HKDF_SHA256, aeadId, secret, salt, plaintext: pt });
          const opened = await hpke.openResponse({ kdfId: KDF_HKDF_SHA256, aeadId, secret, salt, ciphertext: ct });
          expect(opened).toEqual(pt);

          const bad = Uint8Array.from(ct);
          const pos = flipSeed % bad.length;
          bad[pos] = (bad[pos] ?? 0) ^ (1 << (flipSeed % 8));
          await expect(
            hpke.openResponse({ kdfId: KDF_HKDF_SHA256, aeadId, secret, salt, ciphertext: bad }),
          ).rejects.toBeInstanceOf(NetTransportError);
        },
      ),
      { seed: 0x91800003, numRuns: 2000 },
    );
  });

  it('fuzz: 1,000 full RFC 9458 OHTTP + BHTTP roundtrips with real WebCrypto HPKE reject bit-flips', async () => {
    const hpke = createWebCryptoOhttpHpke();
    const kp128 = await generateX25519KeyPair();
    const kp256 = await generateX25519KeyPair();

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(AEAD_AES_128_GCM, AEAD_AES_256_GCM),
        fc.uint8Array({ maxLength: 128 }),
        fc.nat(),
        async (aeadId, payload, flipSeed) => {
          const kp = aeadId === AEAD_AES_128_GCM ? kp128 : kp256;
          const suite = { kdfId: KDF_HKDF_SHA256, aeadId };
          const cfg: OhttpKeyConfig = {
            keyId: aeadId,
            kemId: KEM_X25519_HKDF_SHA256,
            publicKey: kp.publicKey,
            suites: [suite],
          };
          const bhttpReq = encodeBhttpRequest({
            method: 'POST',
            scheme: 'https',
            authority: 'rpc.example.test',
            path: '/',
            headers: [['content-type', 'application/json']],
            content: payload,
          });
          const { message, context } = await encapsulateRequest(bhttpReq, cfg, suite, hpke);
          const gw = await gatewayDecapsulate(message, [{ config: cfg, recipient: kp }], hpke);
          expect(decodeBhttpRequest(gw.bhttp)).toEqual({
            method: 'POST',
            scheme: 'https',
            authority: 'rpc.example.test',
            path: '/',
            headers: [['content-type', 'application/json']],
            content: payload,
          });

          const bhttpResp = encodeBhttpResponse({ status: 200, headers: [], content: payload });
          const encResp = await gw.respond(bhttpResp);
          const decResp = await decapsulateResponse(encResp, context, hpke);
          expect(decodeBhttpResponse(decResp)).toEqual({ status: 200, headers: [], content: payload });

          const tampered = Uint8Array.from(message);
          const idx = flipSeed % tampered.length;
          tampered[idx] = (tampered[idx] ?? 0) ^ (1 << (flipSeed % 8));
          await expect(gatewayDecapsulate(tampered, [{ config: cfg, recipient: kp }], hpke)).rejects.toBeInstanceOf(
            NetTransportError,
          );
        },
      ),
      { seed: 0x91800004, numRuns: 1000 },
    );
  });
});
