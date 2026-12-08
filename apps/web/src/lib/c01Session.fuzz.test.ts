import {
  buildPaymentTx,
  erc20Abi,
  findChain,
  grossForNet,
  routerSplit,
  tokensForChain,
  type Address,
  type Hex,
} from '@ghostpay/chain-adapters';
import {
  CURVE_ORDER,
  buildErc20Metadata,
  buildNativeMetadata,
  deriveStealthPayment,
  parseMetadata,
  secretScalarFromBytes,
  unsafeRevealSecret,
  zeroize,
  type SecretScalar,
} from '@ghostpay/core-crypto';
import { parseFragment } from '@ghostpay/invoice-schema';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { encodeFunctionData, getAddress } from 'viem/utils';
import { afterEach, describe, expect, it } from 'vitest';
import { fakeManifest } from '../test/fakeManifest';
import { BASE_FORM, NOW, makeParsed } from '../test/invoiceFixtures';
import { LocalizedTypeError, UserFacingError } from './errors';
import { buildInvoiceLink } from './invoiceCreate';
import { receiptBindingForInvoice } from './receipts';
import type { ScanMatch } from './scanClient';
import {
  clearSession,
  getSessionBackup,
  getSessionPublic,
  hasSession,
  importSessionBytes,
  withSessionSecrets,
} from './session';
import { checkDestination } from './sweep';
import {
  MAX_REVIEW_DEADLINE_SECONDS,
  guardApprove,
  guardRouterPayment,
  guardTx,
  reviewPolicy,
} from './txGuard';

const RUNS = Math.max(100, Number(process.env['GHOSTPAY_C01_FUZZ_RUNS'] ?? 200) || 200);
const TEST_TIMEOUT_MS = RUNS > 500 ? 600_000 : 60_000;

afterEach(() => {
  clearSession();
});

const scalarBytes = (k: bigint): Uint8Array => hexToBytes(k.toString(16).padStart(64, '0'));
const arbScalar = fc.bigInt({ min: 1n, max: CURVE_ORDER - 1n });
const arbOffset = fc.bigInt({ min: 1n, max: CURVE_ORDER - 2n });
const MAX_U256 = (1n << 256n) - 1n;

function distinctScalar(base: bigint, offset: bigint): bigint {
  return ((base - 1n + offset) % (CURVE_ORDER - 1n)) + 1n;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let acc = 0n;
  for (const b of bytes) acc = (acc << 8n) | BigInt(b);
  return acc;
}

function scriptedRng(scalar: bigint): { getRandomValues<T extends ArrayBufferView | null>(arr: T): T } {
  const bytes = scalarBytes(scalar);
  return {
    getRandomValues<T extends ArrayBufferView | null>(arr: T): T {
      if (arr !== null) {
        new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength).set(bytes);
      }
      return arr;
    },
  };
}

function assertNoSecretLeak(error: unknown, secrets: readonly Uint8Array[]): void {
  expect(error).toBeInstanceOf(UserFacingError);
  const uf = error as UserFacingError;
  const serialized = `${uf.message} ${JSON.stringify(uf.translation ?? null)}`.toLowerCase();
  for (const s of secrets) {
    const hex = bytesToHex(s);
    if (hex.length >= 16) {
      expect(serialized).not.toContain(hex);
      expect(serialized).not.toContain(hex.slice(0, 16));
    }
  }
}

function flipOneHexAlphaCase(addr: string): string | undefined {
  for (let i = 2; i < addr.length; i += 1) {
    const ch = addr[i];
    if (ch !== undefined && /[a-fA-F]/.test(ch)) {
      const toggled = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
      return `${addr.slice(0, i)}${toggled}${addr.slice(i + 1)}`;
    }
  }
  return undefined;
}

describe('c01Session property fuzz tests', () => {
  it('(P11) importSessionBytes validates canonical scalar and pairwise distinctness bounds across 31/32/33-byte arrays without leaking secrets', () => {
    const arbInvalidScalarBytes = fc.oneof(
      fc.uint8Array({ minLength: 31, maxLength: 31 }),
      fc.uint8Array({ minLength: 33, maxLength: 33 }),
      fc.constant(new Uint8Array(32)),
      fc.bigInt({ min: CURVE_ORDER, max: MAX_U256 }).map(scalarBytes),
    );
    const arbAny31To33 = fc.oneof(
      fc.uint8Array({ minLength: 31, maxLength: 31 }),
      fc.uint8Array({ minLength: 32, maxLength: 32 }),
      fc.uint8Array({ minLength: 33, maxLength: 33 }),
    );
    const arbPosition = fc.constantFrom<'spend' | 'view' | 'sign' | 'spendEqView' | 'signEqSpend' | 'signEqView'>(
      'spend',
      'view',
      'sign',
      'spendEqView',
      'signEqSpend',
      'signEqView',
    );

    fc.assert(
      fc.property(
        arbScalar,
        arbOffset,
        arbOffset,
        arbInvalidScalarBytes,
        arbAny31To33,
        arbPosition,
        (spendInt, viewOff, signOff, badBytes, probeBytes, badPos) => {
          const viewInt = distinctScalar(spendInt, viewOff);
          let signInt = distinctScalar(spendInt, signOff);
          if (signInt === viewInt) signInt = distinctScalar(viewInt, 1n);

          const spend = scalarBytes(spendInt);
          const view = scalarBytes(viewInt);
          const sign = scalarBytes(signInt);

          // 1. Valid distinct 32-byte scalars install cleanly and match unboxed session secrets.
          const pub = importSessionBytes({ spendingKey: spend, viewingKey: view, signingKey: sign });
          expect(hasSession()).toBe(true);
          expect(getSessionPublic()).toEqual(pub);
          expect(getSessionBackup()).toMatchObject({ backedUp: true, verified: true, signerOnly: false });
          withSessionSecrets((s) => {
            const rs = unsafeRevealSecret(s.keys.spendingSecret);
            const rv = unsafeRevealSecret(s.keys.viewingSecret);
            const rk = unsafeRevealSecret(s.signingKey);
            try {
              expect(rs).toEqual(spend);
              expect(rv).toEqual(view);
              expect(rk).toEqual(sign);
            } finally {
              zeroize(rs, rv, rk);
            }
          });

          // 2. Guaranteed-invalid bytes or colliding keys fail closed, keep existing session intact, and leak no secret bytes.
          const beforePub = getSessionPublic();
          const badInput = (() => {
            switch (badPos) {
              case 'spend':
                return { spendingKey: badBytes, viewingKey: view, signingKey: sign };
              case 'view':
                return { spendingKey: spend, viewingKey: badBytes, signingKey: sign };
              case 'sign':
                return { spendingKey: spend, viewingKey: view, signingKey: badBytes };
              case 'spendEqView':
                return { spendingKey: spend, viewingKey: spend, signingKey: sign };
              case 'signEqSpend':
                return { spendingKey: spend, viewingKey: view, signingKey: spend };
              case 'signEqView':
                return { spendingKey: spend, viewingKey: view, signingKey: view };
            }
          })();

          let caught: unknown;
          try {
            importSessionBytes(badInput);
          } catch (err) {
            caught = err;
          }
          expect(caught).toBeDefined();
          assertNoSecretLeak(caught, [badBytes, spend, view, sign]);
          expect(getSessionPublic()).toBe(beforePub);

          // 3. Unconstrained 31/32/33-byte fuzz probe matches exact scalar/distinctness contract.
          const probeBig = probeBytes.length === 32 ? bytesToBigInt(probeBytes) : 0n;
          const probeValid =
            probeBytes.length === 32 &&
            probeBig >= 1n &&
            probeBig < CURVE_ORDER &&
            probeBig !== viewInt &&
            probeBig !== signInt;
          if (probeValid) {
            const nextPub = importSessionBytes({ spendingKey: probeBytes, viewingKey: view, signingKey: sign });
            expect(nextPub.metaAddress).toMatch(/^st:eth:0x[0-9a-f]{132}$/);
          } else {
            const beforeProbe = getSessionPublic();
            let probeErr: unknown;
            try {
              importSessionBytes({ spendingKey: probeBytes, viewingKey: view, signingKey: sign });
            } catch (err) {
              probeErr = err;
            }
            expect(probeErr).toBeDefined();
            assertNoSecretLeak(probeErr, [probeBytes, view, sign]);
            expect(getSessionPublic()).toBe(beforeProbe);
          }

          clearSession();
        },
      ),
      { numRuns: RUNS, seed: 0xc01000d },
    );
  }, TEST_TIMEOUT_MS);

  it(
    '(P12a) receiptBindingForInvoice validates chain, asset, amount, expiry, signature, signer, and recipient bounds fail-closed',
    async () => {
      const { parsed: ercParsed } = await makeParsed({ feePolicy: 'payer_pays' });
      const nativeCreated = await buildInvoiceLink(
        { ...BASE_FORM, token: 'native', tokenAmount: '0.5', feePolicy: 'seller_pays' },
        'https://app.test/',
        NOW,
      );
      const nativeParsed = await parseFragment(nativeCreated.fragment, { pinnedSigners: [] });
      const sellerPub = getSessionPublic()!;
      const rawViewing = withSessionSecrets((s) => unsafeRevealSecret(s.keys.viewingSecret));
      let keysCopy!: {
        viewingSecret: SecretScalar;
        spendingPublicKey: Uint8Array;
        viewingPublicKey: Uint8Array;
      };
      try {
        const pubKeys = withSessionSecrets((s) => ({
          spendingPublicKey: s.keys.spendingPublicKey,
          viewingPublicKey: s.keys.viewingPublicKey,
        }));
        keysCopy = {
          viewingSecret: secretScalarFromBytes(rawViewing),
          spendingPublicKey: pubKeys.spendingPublicKey,
          viewingPublicKey: pubKeys.viewingPublicKey,
        };
      } finally {
        zeroize(rawViewing);
        clearSession();
      }

      const typedKeys = keysCopy as Parameters<typeof receiptBindingForInvoice>[3];
      const txHash: Hex = `0x${'ab'.repeat(32)}`;
      const altToken: Address = `0x${'de'.repeat(20)}`;

      const payPool = Array.from({ length: 16 }, (_, idx) =>
        deriveStealthPayment(ercParsed.invoice.metaAddress, scriptedRng(BigInt(idx + 1) * 0x13579bdfn)),
      );

      const arbMutation = fc.constantFrom(
        'wrongChain',
        'wrongAsset',
        'wrongAmount',
        'notRouter',
        'receiptClaimed',
        'receiptPending',
        'missingTxHash',
        'expiredWallClock',
        'expiredBlockTimestamp',
        'badBlockTimestamp',
        'tamperedInvoiceChain',
        'sigInvalidFlag',
        'wrongSigner',
        'wrongStealth',
        'wrongEphemeral',
      );

      try {
        fc.assert(
          fc.property(
            fc.boolean(),
            fc.integer({ min: 0, max: payPool.length - 1 }),
            fc.bigInt({ min: 1n, max: 1_000_000n }),
            fc.integer({ min: 0, max: 100_000 }),
            arbMutation,
            (useNative, poolIdx, amountDelta, timeOffset, mutation) => {
              const parsed = useNative ? nativeParsed : ercParsed;
              const invoice = parsed.invoice;
              const pay = payPool[poolIdx]!;
              const otherPay = payPool[(poolIdx + 1) % payPool.length]!;
              const wanted = BigInt(invoice.amountPolicy.mode === 'fixed_token' ? invoice.amountPolicy.tokenAmount : '0');
              const net = routerSplit(invoice.feePolicy === 'payer_pays' ? grossForNet(wanted) : wanted).net;
              const viewTag = pay.viewTag[0] ?? 0;
            const mdBytes =
              invoice.token === 'native'
                ? buildNativeMetadata(viewTag, net)
                : buildErc20Metadata(viewTag, invoice.token, net);
            const mdHex: Hex = `0x${bytesToHex(mdBytes)}`;

            const validMatch = {
              chainId: invoice.chainId,
              stealthAddress: pay.stealthAddress,
              viaRouter: true,
              receipt: 'verified',
              tagMatches: true,
              announcement: {
                schemeId: 1n,
                stealthAddress: pay.stealthAddress,
                ephemeralPublicKey: `0x${bytesToHex(pay.ephemeralPublicKey)}`,
                metadata: mdHex,
                transactionHash: txHash,
                blockTimestamp: String(invoice.expiresAt - 1),
              },
              metadata: parseMetadata(mdBytes),
            } as unknown as ScanMatch;

            // Valid match succeeds identically.
            const binding = receiptBindingForInvoice(
              parsed,
              validMatch,
              sellerPub.signerPublicKey,
              typedKeys,
              NOW,
            );
            expect(binding.chainId).toBe(invoice.chainId);
            expect(binding.asset).toBe(invoice.token.toLowerCase());
            expect(binding.amountMinorUnits).toBe(net.toString());
            expect(binding.stealthAddress).toBe(pay.stealthAddress.toLowerCase());
            expect(binding.invoiceSignatureValid).toBe(true);

            // Every adversarial mutation fails closed with LocalizedTypeError.
            const badRun = (): unknown => {
              switch (mutation) {
                case 'wrongChain':
                  return receiptBindingForInvoice(
                    parsed,
                    { ...validMatch, chainId: invoice.chainId + 1 },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                case 'wrongAsset': {
                  const wrongMd =
                    invoice.token === 'native'
                      ? buildErc20Metadata(viewTag, altToken, net)
                      : buildNativeMetadata(viewTag, net);
                  return receiptBindingForInvoice(
                    parsed,
                    {
                      ...validMatch,
                      metadata: parseMetadata(wrongMd),
                      announcement: { ...validMatch.announcement, metadata: `0x${bytesToHex(wrongMd)}` },
                    },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                }
                case 'wrongAmount': {
                  const badAmt = net + amountDelta;
                  const wrongMd =
                    invoice.token === 'native'
                      ? buildNativeMetadata(viewTag, badAmt)
                      : buildErc20Metadata(viewTag, invoice.token, badAmt);
                  return receiptBindingForInvoice(
                    parsed,
                    { ...validMatch, metadata: parseMetadata(wrongMd) },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                }
                case 'notRouter':
                  return receiptBindingForInvoice(
                    parsed,
                    { ...validMatch, viaRouter: false },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                case 'receiptClaimed':
                  return receiptBindingForInvoice(
                    parsed,
                    { ...validMatch, receipt: 'claimed' },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                case 'receiptPending':
                  return receiptBindingForInvoice(
                    parsed,
                    { ...validMatch, receipt: 'pending' },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                case 'missingTxHash': {
                  const annWithoutTx = {
                    schemeId: 1n,
                    stealthAddress: pay.stealthAddress,
                    ephemeralPublicKey: `0x${bytesToHex(pay.ephemeralPublicKey)}`,
                    metadata: mdHex,
                  } as unknown as ScanMatch['announcement'];
                  return receiptBindingForInvoice(
                    parsed,
                    { ...validMatch, announcement: annWithoutTx },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                }
                case 'expiredWallClock': {
                  const noBlockTimeAnn = {
                    schemeId: 1n,
                    stealthAddress: pay.stealthAddress,
                    ephemeralPublicKey: `0x${bytesToHex(pay.ephemeralPublicKey)}`,
                    metadata: mdHex,
                    transactionHash: txHash,
                  } as unknown as ScanMatch['announcement'];
                  return receiptBindingForInvoice(
                    parsed,
                    { ...validMatch, announcement: noBlockTimeAnn },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    invoice.expiresAt + timeOffset,
                  );
                }
                case 'expiredBlockTimestamp':
                  return receiptBindingForInvoice(
                    parsed,
                    {
                      ...validMatch,
                      announcement: {
                        ...validMatch.announcement,
                        blockTimestamp: String(invoice.expiresAt + timeOffset),
                      },
                    },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                case 'badBlockTimestamp':
                  return receiptBindingForInvoice(
                    parsed,
                    {
                      ...validMatch,
                      announcement: { ...validMatch.announcement, blockTimestamp: 'not-a-number' },
                    },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                case 'tamperedInvoiceChain':
                  return receiptBindingForInvoice(
                    { ...parsed, invoice: { ...invoice, chainId: invoice.chainId + 1 } },
                    validMatch,
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                case 'sigInvalidFlag':
                  return receiptBindingForInvoice(
                    { ...parsed, verification: { ...parsed.verification, signatureValid: false } },
                    validMatch,
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                case 'wrongSigner':
                  return receiptBindingForInvoice(
                    parsed,
                    validMatch,
                    `02${'00'.repeat(32)}`,
                    typedKeys,
                    NOW,
                  );
                case 'wrongStealth':
                  return receiptBindingForInvoice(
                    parsed,
                    { ...validMatch, stealthAddress: altToken },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
                case 'wrongEphemeral':
                  return receiptBindingForInvoice(
                    parsed,
                    {
                      ...validMatch,
                      announcement: {
                        ...validMatch.announcement,
                        ephemeralPublicKey: `0x${bytesToHex(otherPay.ephemeralPublicKey)}`,
                      },
                    },
                    sellerPub.signerPublicKey,
                    typedKeys,
                    NOW,
                  );
              }
            };
            expect(badRun).toThrow(LocalizedTypeError);
          },
        ),
        { numRuns: RUNS, seed: 0xc01000e },
      );
      } finally {
        zeroize(keysCopy.viewingSecret);
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    '(P12b) checkDestination and txGuard fail closed across address, chain, asset, amount, deadline, and fee-cap mutations',
    () => {
      const chainId = 84532;
      const chain = findChain(chainId);
      if (chain === undefined) throw new Error('missing Base Sepolia chain config');
      const manifest = fakeManifest(chainId);
      const tokens = tokensForChain(chainId);
      const usdc = tokens[0]!.address;
      const unallowlistedToken = getAddress(`0x${'99'.repeat(20)}`);
      const policy = reviewPolicy(manifest, chainId);
      const routerPayPool = Array.from({ length: 16 }, (_, idx) =>
        deriveStealthPayment(
          'st:eth:0x0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f8179802c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5',
          scriptedRng(BigInt(idx + 1) * 0x2468ace1n),
        ),
      );

      const isProtocolOrToken = (addr: Address): boolean => {
        const low = addr.toLowerCase();
        return (
          low === manifest.router.toLowerCase() ||
          low === manifest.sweepRelayer.toLowerCase() ||
          low === manifest.announcer.toLowerCase() ||
          low === manifest.feeRecipient.toLowerCase() ||
          tokens.some((t) => t.address.toLowerCase() === low)
        );
      };

      const sharesEdgeNibbles = (a: Address, b: Address): boolean => {
        const al = a.toLowerCase();
        const bl = b.toLowerCase();
        return al.slice(2, 6) === bl.slice(2, 6) && al.slice(-4) === bl.slice(-4);
      };

      const arbAddr = fc
        .uint8Array({ minLength: 20, maxLength: 20 })
        .filter((b) => b.some((x) => x !== 0))
        .map((b) => getAddress(`0x${bytesToHex(b)}`));

      const arbTxMutation = fc.constantFrom(
        'wrongTo',
        'shortValue',
        'tamperedCalldata',
        'wrongChainPreview',
        'wrongMinNet',
        'expiredDeadline',
        'beyondPolicyDeadline',
        'feeShareAboveCap',
        'approveExceedsGross',
        'approveWrongSpender',
        'approveUnallowlistedToken',
        'unknownSelector',
      );

      fc.assert(
        fc.property(
          arbAddr,
          arbAddr,
          arbAddr,
          fc.integer({ min: 0, max: routerPayPool.length - 1 }),
          fc.bigInt({ min: 1_000n, max: 10n ** 18n }),
          fc.integer({ min: 60, max: MAX_REVIEW_DEADLINE_SECONDS }),
          arbTxMutation,
          (owner, rawDest, knownAddr, poolIdx, gross, ttlSec, txMutation) => {
            // 1. checkDestination: accept clean destination, reject checksum errors, all-uppercase, self, protocol/token contracts, and lookalikes.
            const protectedSet = [
              owner,
              manifest.router,
              manifest.sweepRelayer,
              manifest.announcer,
              manifest.feeRecipient,
              knownAddr,
            ];
            const destDistinct =
              !isProtocolOrToken(rawDest) &&
              !protectedSet.some((p) => p.toLowerCase() === rawDest.toLowerCase() || sharesEdgeNibbles(p, rawDest));

            if (destDistinct) {
              expect(checkDestination(rawDest.toLowerCase(), owner, manifest, [knownAddr])).toBe(rawDest);
              const destBody = rawDest.slice(2);
              if (destBody !== destBody.toUpperCase() || destBody === destBody.toLowerCase()) {
                expect(checkDestination(rawDest, owner, manifest, [knownAddr])).toBe(rawDest);
              } else {
                expect(() => checkDestination(rawDest, owner, manifest, [knownAddr])).toThrow(UserFacingError);
              }

              const flipped = flipOneHexAlphaCase(rawDest);
              if (flipped !== undefined && flipped !== rawDest.toLowerCase()) {
                expect(() => checkDestination(flipped, owner, manifest, [knownAddr])).toThrow(UserFacingError);
              }
            }

            expect(() => checkDestination(owner.toLowerCase(), owner, manifest, [knownAddr])).toThrow(UserFacingError);
            expect(() => checkDestination(manifest.router, owner, manifest, [knownAddr])).toThrow(UserFacingError);
            expect(() => checkDestination(usdc, owner, manifest, [knownAddr])).toThrow(UserFacingError);
            expect(() => checkDestination('0x1234', owner, manifest, [knownAddr])).toThrow(UserFacingError);

            // Poisoned lookalike sharing first 4 and last 4 nibbles of `knownAddr` (differing in middle) is blocked.
            const knownLow = knownAddr.toLowerCase();
            const midChar = knownLow[6] === 'a' ? 'b' : 'a';
            const lookalike = `${knownLow.slice(0, 6)}${midChar}${knownLow.slice(7)}`;
            expect(() => checkDestination(lookalike, owner, manifest, [knownAddr])).toThrow(UserFacingError);

            // 2. reviewPolicy refuses mismatched chainId.
            expect(() => reviewPolicy(manifest, chainId + 1)).toThrow(UserFacingError);

            // 3. guardRouterPayment & guardApprove succeed on valid inputs and refuse fuzz mutations.
            const stealth = isProtocolOrToken(owner) ? getAddress(`0x${'77'.repeat(20)}`) : owner;
            const realPay = routerPayPool[poolIdx]!;
            const deadline = BigInt(NOW + ttlSec);
            const built = buildPaymentTx({
              chain,
              deployment: manifest,
              invoice: { chainId, token: 'native' },
              payment: {
                ...realPay,
                stealthAddress: stealth,
              },
              grossAmount: gross,
              deadline,
              now: BigInt(NOW),
            });
            expect(guardRouterPayment(built.tx, built.preview, manifest, NOW)).toBe('reviewed');

            const approveData = encodeFunctionData({
              abi: erc20Abi,
              functionName: 'approve',
              args: [manifest.router, gross],
            });
            expect(() =>
              guardApprove(
                { to: usdc, data: approveData, value: 0n },
                chainId,
                { token: usdc, spender: manifest.router, amount: gross },
                manifest,
                NOW,
              ),
            ).not.toThrow();

            const badTxRun = (): unknown => {
              switch (txMutation) {
                case 'wrongTo':
                  return guardRouterPayment(
                    { ...built.tx, to: manifest.announcer },
                    built.preview,
                    manifest,
                    NOW,
                  );
                case 'shortValue':
                  return guardRouterPayment(
                    { ...built.tx, value: built.tx.value - 1n },
                    built.preview,
                    manifest,
                    NOW,
                  );
                case 'tamperedCalldata':
                  return guardRouterPayment(
                    { ...built.tx, data: `${built.tx.data.slice(0, -2)}ff` as Hex },
                    built.preview,
                    manifest,
                    NOW,
                  );
                case 'wrongChainPreview':
                  return guardRouterPayment(
                    built.tx,
                    { ...built.preview, chainId: 11155111 },
                    manifest,
                    NOW,
                  );
                case 'wrongMinNet':
                  return guardRouterPayment(
                    built.tx,
                    { ...built.preview, minNet: built.preview.minNet + 1n },
                    manifest,
                    NOW,
                  );
                case 'expiredDeadline':
                  return guardRouterPayment(
                    built.tx,
                    built.preview,
                    manifest,
                    Number(deadline),
                  );
                case 'beyondPolicyDeadline': {
                  const tooFar = BigInt(NOW + MAX_REVIEW_DEADLINE_SECONDS + 1);
                  const farBuilt = buildPaymentTx({
                    chain,
                    deployment: manifest,
                    invoice: { chainId, token: 'native' },
                    payment: { ...realPay, stealthAddress: stealth },
                    grossAmount: gross,
                    deadline: tooFar,
                    now: BigInt(NOW),
                  });
                  return guardRouterPayment(farBuilt.tx, farBuilt.preview, manifest, NOW);
                }
                case 'feeShareAboveCap':
                  return guardTx(
                    { chainId, ...built.tx },
                    {
                      kind: 'router_payment',
                      method: 'payNative',
                      chainId,
                      router: built.preview.router,
                      token: built.preview.token,
                      stealth: built.preview.stealth,
                      gross: built.preview.gross,
                      minNet: built.preview.minNet,
                      fee: built.preview.fee,
                      deadline: built.preview.deadline,
                      metadata: built.preview.metadata,
                      ephemeralKey: built.preview.ephemeralPublicKey,
                    },
                    reviewPolicy(manifest, chainId, { maxFeeShareBps: 10 }),
                    NOW,
                  );
                case 'approveExceedsGross': {
                  const larger = encodeFunctionData({
                    abi: erc20Abi,
                    functionName: 'approve',
                    args: [manifest.router, gross + 1n],
                  });
                  return guardApprove(
                    { to: usdc, data: larger, value: 0n },
                    chainId,
                    { token: usdc, spender: manifest.router, amount: gross },
                    manifest,
                    NOW,
                  );
                }
                case 'approveWrongSpender': {
                  const wrongSpender = encodeFunctionData({
                    abi: erc20Abi,
                    functionName: 'approve',
                    args: [unallowlistedToken, gross],
                  });
                  return guardApprove(
                    { to: usdc, data: wrongSpender, value: 0n },
                    chainId,
                    { token: usdc, spender: manifest.router, amount: gross },
                    manifest,
                    NOW,
                  );
                }
                case 'approveUnallowlistedToken': {
                  const badTokData = encodeFunctionData({
                    abi: erc20Abi,
                    functionName: 'approve',
                    args: [manifest.router, gross],
                  });
                  return guardApprove(
                    { to: unallowlistedToken, data: badTokData, value: 0n },
                    chainId,
                    { token: unallowlistedToken, spender: manifest.router, amount: gross },
                    manifest,
                    NOW,
                  );
                }
                case 'unknownSelector':
                  return guardTx(
                    { chainId, to: usdc, data: '0xdeadbeef', value: 0n },
                    { kind: 'erc20_approve', chainId, token: usdc, spender: manifest.router, amount: gross },
                    policy,
                    NOW,
                    { paymentGross: gross },
                  );
              }
            };
            expect(badTxRun).toThrow(UserFacingError);
          },
        ),
        { numRuns: RUNS, seed: 0xc01000f },
      );
    },
    TEST_TIMEOUT_MS,
  );
});
