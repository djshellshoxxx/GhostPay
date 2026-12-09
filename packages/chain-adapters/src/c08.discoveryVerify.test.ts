import { secp256k1 } from '@noble/curves/secp256k1.js';
import { getAddress, keccak256 } from 'viem/utils';
import { describe, expect, it } from 'vitest';
import { parseCompressedPoint, secretScalarFromBytes, type CompressedPoint, type PublicAnnouncement, type SecretScalar } from '@ghostpay/core-crypto';
import { checkAnnouncementDeep } from './deepscan.js';
import { validateManifest, type DeploymentManifest } from './deployments.js';
import { ChainAdapterError } from './errors.js';
import { FAKE, SEPOLIA, manifestJson } from './fixtures.testutil.js';
import { createClient } from './rpc.js';
import { fakeTransport, noSleep } from './rpc.testutil.js';
import { CANONICAL_ANNOUNCER, canonicalAnnouncer, canonicalManifestJson, verifyDeployment, verifyManifestSignature } from './verify.js';
import type { Hex } from './types.js';

const ROUTER_CODE = '0x600160005260206000f3aa' as Hex;
const RELAYER_CODE = '0x600260005260206000f3bb' as Hex;
const ANNOUNCER_CODE = '0x600460005260206000f3dd' as Hex;
const FEE_RECIPIENT = getAddress('0x00000000000000000000000000000000000d0d44');

function validManifest(): DeploymentManifest {
  const m = manifestJson(11155111);
  m['announcer'] = CANONICAL_ANNOUNCER;
  m['feeRecipient'] = FEE_RECIPIENT;
  m['bytecodeHashes'] = { router: keccak256(ROUTER_CODE), sweepRelayer: keccak256(RELAYER_CODE) };
  return validateManifest(m, 11155111);
}

describe('C08 deep scan & deployment verification hardening', () => {
  it('returns { matches: false } without throwing on malformed announcement objects in checkAnnouncementDeep', () => {
    const viewSecret = secretScalarFromBytes(new Uint8Array(32).fill(7));
    const spendPub = parseCompressedPoint(secp256k1.getPublicKey(new Uint8Array(32).fill(8), true));

    const malformedInputs: readonly unknown[] = [
      null,
      undefined,
      'not-an-object',
      42,
      {},
      { ephemeralPublicKey: null, stealthAddress: FAKE.router, metadata: '0x00' },
      { ephemeralPublicKey: `0x${'11'.repeat(33)}`, stealthAddress: null, metadata: '0x00' },
      { ephemeralPublicKey: `0x${'11'.repeat(33)}`, stealthAddress: FAKE.router, metadata: 123 },
      { ephemeralPublicKey: '0xdeadbeef', stealthAddress: 'not-addr', metadata: '0x' },
    ];

    for (const bad of malformedInputs) {
      expect(checkAnnouncementDeep(bad as PublicAnnouncement, viewSecret, spendPub)).toEqual({ matches: false });
    }
  });

  it('still fails closed when viewingSecret or spendingPublicKey are invalid in checkAnnouncementDeep', () => {
    const validAnn = {
      ephemeralPublicKey: `0x${Buffer.from(secp256k1.getPublicKey(new Uint8Array(32).fill(9), true)).toString('hex')}`,
      stealthAddress: FAKE.router,
      metadata: '0x00',
    } as unknown as PublicAnnouncement;
    expect(() =>
      checkAnnouncementDeep(validAnn, new Uint8Array(16) as unknown as SecretScalar, parseCompressedPoint(secp256k1.getPublicKey(new Uint8Array(32).fill(8), true))),
    ).toThrow();
    expect(() =>
      checkAnnouncementDeep(validAnn, secretScalarFromBytes(new Uint8Array(32).fill(7)), new Uint8Array(16) as unknown as CompressedPoint),
    ).toThrow();
  });

  it('rejects non-finite, negative, zero, and fractional chain IDs in canonicalAnnouncer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '11155111' as unknown as number]) {
      expect(canonicalAnnouncer(bad)).toBeUndefined();
    }
    expect(canonicalAnnouncer(11155111)).toBe(CANONICAL_ANNOUNCER);
  });

  it('rejects malformed manifests cleanly with ChainAdapterError(INVALID_INPUT) in canonicalManifestJson', () => {
    for (const bad of [null, undefined, 'str', {}, { deployTx: {}, bytecodeHashes: null }, { deployTx: null, bytecodeHashes: {} }]) {
      expect(() => canonicalManifestJson(bad as unknown as DeploymentManifest)).toThrow(ChainAdapterError);
    }
  });

  it('rejects non-array keys, off-curve 66-hex release keys, and malformed manifests in verifyManifestSignature', () => {
    const m = validManifest();
    expect(() => verifyManifestSignature(null as unknown as DeploymentManifest, [])).toThrow(/INVALID_INPUT/);
    expect(() => verifyManifestSignature(m, 'not-an-array' as unknown as string[])).toThrow(/INVALID_INPUT/);
    expect(() => verifyManifestSignature(m, [123 as unknown as string])).toThrow(/INVALID_INPUT/);
    // Syntactically 02 + 64 hex chars, yet mathematically off-curve (x^3 + 7 is non-residue or out of field >= p):
    const offCurveCompressedKey = `02${'ff'.repeat(32)}`;
    expect(() => verifyManifestSignature(m, [offCurveCompressedKey])).toThrow(/INVALID_INPUT/);
  });

  it('refuses aliased primary and secondary RpcClient instances in verifyDeployment so providers cannot double-count', async () => {
    const sel = (sig: string): string => keccak256(new TextEncoder().encode(sig)).slice(0, 10);
    const word = (a: string): Hex => `0x${'0'.repeat(24)}${a.slice(2).toLowerCase()}`;
    const rpc = await createClient(SEPOLIA, 'https://rpc.example.test', {
      sleep: noSleep,
      retries: 0,
      chainRecheckMs: 0,
      transport: fakeTransport((method, params) => {
        if (method === 'eth_chainId') return '0xaa36a7';
        if (method === 'eth_getCode') {
          const addr = (params[0] as string).toLowerCase();
          if (addr === FAKE.router.toLowerCase()) return ROUTER_CODE;
          if (addr === FAKE.relayer.toLowerCase()) return RELAYER_CODE;
          if (addr === CANONICAL_ANNOUNCER.toLowerCase()) return ANNOUNCER_CODE;
          return '0x';
        }
        if (method === 'eth_call') {
          const data = (params[0] as { data: string }).data;
          if (data === sel('FEE_BPS()')) return `0x${(25n).toString(16).padStart(64, '0')}`;
          if (data === sel('FEE_RECIPIENT()')) return word(FEE_RECIPIENT);
          if (data === sel('ANNOUNCER()')) return word(CANONICAL_ANNOUNCER);
        }
        return '0x';
      }),
    });

    await expect(verifyDeployment(validManifest(), rpc, { secondary: rpc })).rejects.toMatchObject({
      code: 'DEPLOYMENT_UNVERIFIED',
    });
    await expect(verifyDeployment(validManifest(), rpc, { secondary: rpc, requireSecondary: true })).rejects.toMatchObject({
      code: 'DEPLOYMENT_UNVERIFIED',
    });
    await expect(verifyDeployment(null as unknown as DeploymentManifest, rpc)).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });
});
