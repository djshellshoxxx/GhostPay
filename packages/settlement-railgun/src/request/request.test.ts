/** Detached RAILGUN payment request: codec, signature and invoice match (design section 9, RT-Q01 to RT-Q06). */
import { keccak256, stringToBytes } from 'viem';
import { describe, expect, it } from 'vitest';
import { RAILGUN_REQUEST_DOMAIN, decodeRailgunRequest, encodeRailgunRequest, railgunRequestDigest, signRailgunRequest } from './index.js';
import { LOCAL, PAYEE_0ZK, SELLER_KEY, bodyFor, bytesOf, factsOf, forChain, realInvoice, reference, scalar, schema } from './request.testutil.js';

const ORDER = ['v', 'invoiceDigest', 'chainId', 'token', 'amount', 'railgunAddress', 'issuedAt', 'expiresAt', 'signer', 'signature'];

describe('RT-Q01 sign and verify', () => {
  it('RT-Q01 a request signed for a real invoice round-trips and names the invoice signer', async () => {
    const facts = factsOf(realInvoice());
    const signed = await signRailgunRequest(bodyFor(facts), SELLER_KEY);
    expect(signed.signer).toBe(schema.signerPublicKeyHex(SELLER_KEY));
    expect(signed.signer).toBe(facts.signer);
    expect(Object.keys(signed)).toEqual(ORDER);
    const text = encodeRailgunRequest(signed);
    expect(text).toBe(JSON.stringify(signed));
    expect(await decodeRailgunRequest(text)).toEqual(signed);
  });

  it('RT-Q01 the digest is keccak256 over the domain and the body text without the signature', async () => {
    const signed = await signRailgunRequest(bodyFor(factsOf(realInvoice())), SELLER_KEY);
    const { signature, ...body } = signed;
    expect(RAILGUN_REQUEST_DOMAIN).toBe('GhostPay.RailgunRequest.v1\0');
    expect(railgunRequestDigest(signed)).toBe(keccak256(stringToBytes(`GhostPay.RailgunRequest.v1\0${JSON.stringify(body)}`)));
    expect(signature).toMatch(/^[0-9a-f]{128}$/);
  });

  it('RT-Q01 an independent secp256k1 implementation accepts the signature as low-s', async () => {
    for (const n of [1, 7, 8, 200]) {
      const signed = await signRailgunRequest(bodyFor(factsOf(realInvoice())), scalar(n));
      const point = reference.decompress(bytesOf(signed.signer));
      expect(reference.refEcdsaVerify(bytesOf(signed.signature), bytesOf(railgunRequestDigest(signed)), point, true)).toBe(true);
    }
  });

  it('RT-Q01 an address encoded for the same chain is accepted', async () => {
    const railgunAddress = forChain(PAYEE_0ZK, LOCAL);
    const signed = await signRailgunRequest(bodyFor(factsOf(realInvoice()), { railgunAddress }), SELLER_KEY);
    expect((await decodeRailgunRequest(encodeRailgunRequest(signed))).railgunAddress).toBe(railgunAddress);
  });

  it('RT-Q01 the key may be wiped as soon as the call returns (the app wipes it before the promise settles)', async () => {
    const key = Uint8Array.from(SELLER_KEY);
    const pending = signRailgunRequest(bodyFor(factsOf(realInvoice())), key);
    key.fill(0);
    const signed = await pending;
    expect(signed.signer).toBe(schema.signerPublicKeyHex(SELLER_KEY));
    await expect(decodeRailgunRequest(encodeRailgunRequest(signed))).resolves.toEqual(signed);
  });
});
