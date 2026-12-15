import { describe, expect, it } from 'vitest';
import { NetTransportError } from './errors.js';
import {
  AEAD_AES_128_GCM,
  AEAD_AES_256_GCM,
  KDF_HKDF_SHA256,
  KEM_X25519_HKDF_SHA256,
  createWebCryptoOhttpHpke,
  generateX25519KeyPair,
} from './hpke.js';
import {
  decapsulateResponse,
  encapsulateRequest,
  gatewayDecapsulate,
  type GatewayKey,
  type OhttpKeyConfig,
} from './ohttp.js';

describe('@ghostpay/net-transport HPKE concurrent session stress', () => {
  it('handles 260 concurrent OHTTP sessions across AES-128-GCM and AES-256-GCM without cross-session bleed', async () => {
    const hpke = createWebCryptoOhttpHpke();
    const keys = await Promise.all([generateX25519KeyPair(), generateX25519KeyPair(), generateX25519KeyPair()]);
    const gwKeys: GatewayKey[] = keys.map((kp, i) => {
      const config: OhttpKeyConfig = {
        keyId: i + 1,
        kemId: KEM_X25519_HKDF_SHA256,
        publicKey: kp.publicKey,
        suites: [
          { kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES_128_GCM },
          { kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES_256_GCM },
        ],
      };
      return { config, recipient: kp };
    });

    const sessionCount = 260;
    const te = new TextEncoder();
    const sessions = await Promise.all(
      Array.from({ length: sessionCount }, async (_, i) => {
        const keyIdx = i % gwKeys.length;
        const gk = gwKeys[keyIdx]!;
        const suite = gk.config.suites[i % 2]!;
        const reqBytes = te.encode(`session-req-${String(i)}`);
        const respBytes = te.encode(`session-resp-${String(i)}`);
        const { message, context } = await encapsulateRequest(reqBytes, gk.config, suite, hpke);
        const opened = await gatewayDecapsulate(message, gwKeys, hpke);
        expect(opened.bhttp).toEqual(reqBytes);
        const encResp = await opened.respond(respBytes);
        const decResp = await decapsulateResponse(encResp, context, hpke);
        expect(decResp).toEqual(respBytes);
        return { context, encResp };
      }),
    );

    // Cross-session response isolation: session i response must fail decapsulation under session (i+1) context
    for (let i = 0; i < 32; i++) {
      const cur = sessions[i]!;
      const next = sessions[(i + 1) % sessions.length]!;
      await expect(decapsulateResponse(next.encResp, cur.context, hpke)).rejects.toBeInstanceOf(NetTransportError);
    }
  });
});
