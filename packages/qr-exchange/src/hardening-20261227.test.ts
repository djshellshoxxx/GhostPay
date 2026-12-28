import { afterEach, describe, expect, it } from 'vitest';
import { decodeQrImage, type ImageFileLike } from './readers.js';
import { exportSellerPairing, parseSellerPairing } from './seller.js';
import { exportDeviceSettingsExchange, SettingsExchangeError } from './settings-exchange.js';

const SPEND = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const VIEW = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
const SIGNER = '025cbdf0646e5db4eaa398f365f2ea7a0e3d419b7e0330e39ce92bddedcac4f9bc';
const META = `st:eth:0x${SPEND}${VIEW}`;
const SOURCE = { metaAddress: META, signerPublicKey: SIGNER };
const ALLOWED = [97, 84532, 11155111];

afterEach(() => {
  delete (Object.prototype as Record<string, unknown>)['relayerUrl'];
});

describe('qr-exchange hardening regressions (2026-12-27)', () => {
  it('decodeQrImage snapshots source.type and source.slice once', async () => {
    let typeReads = 0;
    let sliceReads = 0;
    const file: ImageFileLike = {
      get type(): string {
        typeReads++;
        return typeReads === 1 ? 'image/png' : 'image/svg+xml';
      },
      size: 8,
      get slice(): NonNullable<ImageFileLike['slice']> {
        sliceReads++;
        return function (this: unknown) {
          expect(Object.is(this, file)).toBe(true);
          return {
            arrayBuffer: () => Promise.resolve(new Uint8Array(8).buffer),
          };
        };
      },
    };
    await expect(decodeQrImage(file, { env: {} })).rejects.toMatchObject({ code: 'SCAN_FAILED' });
    expect(typeReads).toBe(1);
    expect(sliceReads).toBe(1);
  });

  it('exportSellerPairing snapshots validated chain IDs from getter-backed arrays', () => {
    let reads = 0;
    const ids: number[] = [];
    Object.defineProperty(ids, 'length', { value: 1 });
    Object.defineProperty(ids, '0', {
      enumerable: true,
      get(): number {
        reads++;
        return reads === 1 ? 84532 : 999_999;
      },
    });
    const text = exportSellerPairing(SOURCE, ids, ALLOWED);
    expect(reads).toBe(1);
    expect(parseSellerPairing(text, ALLOWED).chainIds).toEqual([84532]);
  });

  it('exportDeviceSettingsExchange ignores inherited prototype section properties', () => {
    (Object.prototype as Record<string, unknown>)['relayerUrl'] = 'https://evil.example';
    expect(() =>
      exportDeviceSettingsExchange(
        {},
        {
          allowedChainIds: ALLOWED,
          validateRpcUrl: (u) => u,
          validateRelayerUrl: (u) => u,
        },
      ),
    ).toThrow(SettingsExchangeError);
  });
});
