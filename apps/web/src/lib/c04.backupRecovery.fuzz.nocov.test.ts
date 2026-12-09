import { deriveStealthPayment, encodeMetaAddress, parseCompressedPoint } from '@ghostpay/core-crypto';
import { createKeystoreApi, createTagArchiveApi, PortableVaultError } from '@ghostpay/ux-vault/portable';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import fc from 'fast-check';
import { privateKeyToAddress } from 'viem/accounts';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { UserFacingError } from './errors';
import { exportArchive, previewArchiveImport } from './tagArchive';
import { MemoryTagStore, TagVault } from './tags';

interface CliBackupDataModule {
  readonly inspectBackup: (bytes: Uint8Array) => {
    readonly format: string;
    readonly authenticated: false;
    readonly recordCount?: number;
  };
}

interface RecoveryFuzzModule {
  readonly detectFormat: (text: string) => string;
  readonly inspectSellerKeystore: (text: string) => { readonly header: { readonly metaAddress: string; readonly signer: string } };
  readonly inspectKeypairFile: (text: string) => { readonly header: { readonly chainId: number; readonly count: number } };
  readonly inspectMasterFile: (text: string) => { readonly header: { readonly metaAddress: string } };
  readonly parseRawPrivateKeyText: (text: string) => { readonly chainId: number; readonly stealthAddress: string; readonly privateKey: Uint8Array };
  readonly deriveFromAnnouncement: (
    pair: { readonly spendingKey: Uint8Array; readonly viewingKey: Uint8Array },
    announcement: unknown,
  ) => { readonly owned: boolean; readonly stealthAddress: string; readonly privateKey?: Uint8Array };
  readonly wipe: (...buffers: (Uint8Array | undefined)[]) => void;
}

const PASS = 'violet comet maple lantern harbor';
const SPEND_1 = new Uint8Array(32).fill(1);
const VIEW_1 = new Uint8Array(32).fill(2);
const SIGN_1 = new Uint8Array(32).fill(3);
const SPEND_2 = new Uint8Array(32).fill(4);
const VIEW_2 = new Uint8Array(32).fill(5);

const keystoreApi = createKeystoreApi();
const tagArchiveApi = createTagArchiveApi();

function buildMeta(spend: Uint8Array, view: Uint8Array, sign: Uint8Array): { metaAddress: string; signer: string } {
  return {
    metaAddress: encodeMetaAddress({
      spendingPublicKey: parseCompressedPoint(secp256k1.getPublicKey(spend)),
      viewingPublicKey: parseCompressedPoint(secp256k1.getPublicKey(view)),
    }),
    signer: bytesToHex(secp256k1.getPublicKey(sign)),
  };
}

function isErrorWithSafeShape(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error instanceof PortableVaultError
    || error.name === 'CliError'
    || error.name === 'PortableVaultError'
    || error.name === 'VaultError'
  );
}

describe('C04 fuzz campaign (110,000 cases across keystore, tag archive, CLI inspect, standalone recovery)', () => {
  let validKeystore = '';
  let validArchive = new Uint8Array();
  let cliModule: CliBackupDataModule;
  let recoveryModule: RecoveryFuzzModule;
  let meta1 = { metaAddress: '', signer: '' };
  let validAnnouncement: { ephemeralPublicKey: string; stealthAddress: string; metadata: string };
  let unlockedVault: TagVault;

  beforeAll(async () => {
    meta1 = buildMeta(SPEND_1, VIEW_1, SIGN_1);
    validKeystore = await keystoreApi.encryptKeystore(
      { spendingKey: SPEND_1, viewingKey: VIEW_1, signingKey: SIGN_1 },
      meta1,
      PASS,
      { N: 1 << 14 },
    );
    validArchive = await tagArchiveApi.encodeArchive(
      { createdAt: 1_700_000_000_000, keyVersion: 1, records: [], history: {} },
      PASS,
      { N: 1 << 14 },
    );
    cliModule = (await import(new URL('../../../../packages/cli/dist/backup-data.js', import.meta.url).href)) as CliBackupDataModule;
    recoveryModule = (await import(new URL('../../../../scripts/recovery/stealth-export-recover.mjs', import.meta.url).href)) as RecoveryFuzzModule;
    const payment = deriveStealthPayment(meta1.metaAddress);
    validAnnouncement = {
      ephemeralPublicKey: `0x${bytesToHex(payment.ephemeralPublicKey)}`,
      stealthAddress: payment.stealthAddress,
      metadata: `0x${bytesToHex(payment.metadataPrefix)}`,
    };
    unlockedVault = new TagVault(new MemoryTagStore());
    await unlockedVault.unlock(new Uint8Array(32).fill(7));
  });

  // Campaign 1 (25,000 cases, seed 2026120860)
  it('25k: keystore envelope validation and passphrase checks never throw raw exceptions', () => {
    const validObj = JSON.parse(validKeystore) as Record<string, unknown>;
    const spendPubHex = bytesToHex(secp256k1.getPublicKey(SPEND_1));
    const nonStrings: unknown[] = [null, undefined, 0, 42, true, {}, []];

    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ minLength: 0, maxLength: 512 }),
          fc.record({
            mutateMode: fc.constantFrom<'valid' | 'flipCt' | 'badVer' | 'sameSpendView' | 'extraKey' | 'nonString'>(
              'valid',
              'flipCt',
              'badVer',
              'sameSpendView',
              'extraKey',
              'nonString',
            ),
            extra: fc.integer({ min: 2, max: 99 }),
          }),
        ),
        fc.oneof(fc.string({ minLength: 0, maxLength: 96 }), fc.constantFrom(...nonStrings)),
        (envelopeCase, passCandidate) => {
          const strength = keystoreApi.passphraseStrength(passCandidate as string);
          expect(typeof strength.score).toBe('number');
          expect(typeof strength.label).toBe('string');
          expect(typeof strength.bits).toBe('number');
          const problem = keystoreApi.passphraseProblemMessage(passCandidate as string);
          if (problem !== undefined) expect(typeof problem.key).toBe('string');

          if (typeof envelopeCase === 'string') {
            try {
              keystoreApi.validateKeystoreEnvelope(envelopeCase);
            } catch (error) {
              expect(error).toBeInstanceOf(PortableVaultError);
            }
            return;
          }

          if (envelopeCase.mutateMode === 'nonString') {
            expect(() => keystoreApi.validateKeystoreEnvelope(passCandidate as string)).toThrow(PortableVaultError);
            return;
          }
          if (envelopeCase.mutateMode === 'valid') {
            const parsed = keystoreApi.validateKeystoreEnvelope(validKeystore);
            expect(parsed.meta.metaAddress).toBe(meta1.metaAddress);
            return;
          }
          const copy: Record<string, unknown> = structuredClone(validObj);
          if (envelopeCase.mutateMode === 'flipCt') {
            const ct = String(copy['ciphertext']);
            copy['ciphertext'] = (ct[0] === '0' ? '1' : '0') + ct.slice(1);
            // Ciphertext flip retains valid hex envelope length; decrypt catches auth tag mismatch.
            expect(() => keystoreApi.validateKeystoreEnvelope(JSON.stringify(copy))).not.toThrow();
          } else if (envelopeCase.mutateMode === 'badVer') {
            copy['v'] = envelopeCase.extra;
            expect(() => keystoreApi.validateKeystoreEnvelope(JSON.stringify(copy))).toThrow(PortableVaultError);
          } else if (envelopeCase.mutateMode === 'sameSpendView') {
            copy['meta'] = { metaAddress: `st:eth:0x${spendPubHex}${spendPubHex}`, signer: meta1.signer };
            expect(() => keystoreApi.validateKeystoreEnvelope(JSON.stringify(copy))).toThrow(PortableVaultError);
          } else {
            copy['evilExtra'] = envelopeCase.extra;
            expect(() => keystoreApi.validateKeystoreEnvelope(JSON.stringify(copy))).toThrow(PortableVaultError);
          }
        },
      ),
      { seed: 2026120860, numRuns: 25_000 },
    );
  }, 60_000);

  // Campaign 2 (25,000 cases, seed 2026120861)
  it('25k: tag archive inspectArchive, pre-KDF/aborted decodeArchive, and previewArchiveImport fail closed', async () => {
    const aborted = new AbortController();
    aborted.abort();
    const badModes = ['overwrite', 'drop', '', 'MERGE', null, 123] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.uint8Array({ minLength: 0, maxLength: 128 }),
          fc.record({
            headerCorrupt: fc.integer({ min: 0, max: 43 }),
            xorMask: fc.integer({ min: 1, max: 255 }),
          }),
          fc.constant<null>(null),
        ),
        fc.constantFrom(...badModes),
        async (bytesCase, badMode) => {
          if (bytesCase === null) {
            expect(() => tagArchiveApi.inspectArchive(bytesCase as unknown as Uint8Array)).toThrow(PortableVaultError);
            await expect(tagArchiveApi.decodeArchive(bytesCase as unknown as Uint8Array, PASS)).rejects.toMatchObject({
              code: 'error.tagArchive.invalidFile',
            });
            return;
          }

          const rawBytes =
            bytesCase instanceof Uint8Array
              ? bytesCase
              : (() => {
                  const buf = validArchive.slice();
                  buf[bytesCase.headerCorrupt] = (buf[bytesCase.headerCorrupt] ?? 0) ^ bytesCase.xorMask;
                  return buf;
                })();

          let headerValid = false;
          try {
            const info = tagArchiveApi.inspectArchive(rawBytes);
            expect(info.version).toBe(1);
            headerValid = true;
          } catch (error) {
            expect(error).toBeInstanceOf(PortableVaultError);
          }

          if (!headerValid) {
            // Invalid header fails before scrypt derivation
            await expect(tagArchiveApi.decodeArchive(rawBytes, PASS)).rejects.toBeInstanceOf(PortableVaultError);
          } else {
            // Valid header + aborted signal fails cleanly before KDF
            await expect(tagArchiveApi.decodeArchive(rawBytes, PASS, aborted.signal)).rejects.toMatchObject({
              code: 'error.tagArchive.importCancelled',
            });
          }

          // Invalid mode or pre-aborted signal in web wrapper always refuses pre-KDF
          await expect(previewArchiveImport(unlockedVault, rawBytes, PASS, badMode as 'merge')).rejects.toMatchObject({
            name: 'UserFacingError',
            translation: { key: 'error.tagArchive.invalidFile' },
          });
          await expect(previewArchiveImport(unlockedVault, rawBytes, PASS, 'merge', aborted.signal)).rejects.toMatchObject({
            name: 'UserFacingError',
            translation: { key: 'error.tagArchive.importCancelled' },
          });
        },
      ),
      { seed: 2026120861, numRuns: 25_000 },
    );
  }, 60_000);

  // Campaign 3 (20,000 cases, seed 2026120862)
  it('20k: CLI inspectBackup handles arbitrary bytes, non-Uint8Arrays, and future keystore versions safely', () => {
    const nonUint8Inputs: unknown[] = [null, undefined, 'string-not-bytes', 123, {}];
    fc.assert(
      fc.property(
        fc.oneof(
          fc.uint8Array({ minLength: 0, maxLength: 256 }),
          fc.record({ futureVer: fc.integer({ min: 2, max: 500 }), nonceLen: fc.integer({ min: 0, max: 32 }) }),
          fc.record({ badIdx: fc.integer({ min: 0, max: nonUint8Inputs.length - 1 }) }),
        ),
        (inputCase) => {
          if (!(inputCase instanceof Uint8Array) && 'futureVer' in inputCase) {
            const futureBytes = new TextEncoder().encode(
              JSON.stringify({ v: inputCase.futureVer, kdf: 'argon2id', kdfParams: { m: inputCase.nonceLen } }),
            );
            expect(() => cliModule.inspectBackup(futureBytes)).toThrow(/unsupported encrypted backup version/i);
            return;
          }
          const rawInput = inputCase instanceof Uint8Array ? inputCase : (nonUint8Inputs[inputCase.badIdx] as Uint8Array);
          try {
            const inspected = cliModule.inspectBackup(rawInput);
            expect(inspected.authenticated).toBe(false);
            expect(typeof inspected.format).toBe('string');
          } catch (error) {
            expect(isErrorWithSafeShape(error)).toBe(true);
            expect(error).not.toBeInstanceOf(SyntaxError);
          }
        },
      ),
      { seed: 2026120862, numRuns: 20_000 },
    );
  }, 60_000);

  // Campaign 4 (20,000 cases, seed 2026120863)
  it('20k: standalone recovery format detectors and keystore structural parity fail closed without raw throws', () => {
    const validObj = JSON.parse(validKeystore) as Record<string, unknown>;
    const spendPubHex = bytesToHex(secp256k1.getPublicKey(SPEND_1));
    const nonStringSamples: unknown[] = [null, undefined, 42, {}, []];

    const expectRecoveryError = (fn: () => unknown): void => {
      try {
        fn();
        throw new Error('expected RecoveryError');
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).name).toBe('RecoveryError');
      }
    };

    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ minLength: 0, maxLength: 400 }),
          fc.record({ nonStrIdx: fc.integer({ min: 0, max: nonStringSamples.length - 1 }) }),
          fc.record({
            op: fc.constantFrom<'badVersion' | 'badKdfN' | 'badIv' | 'badCiphertextLen' | 'sameSpendView' | 'extraField'>(
              'badVersion',
              'badKdfN',
              'badIv',
              'badCiphertextLen',
              'sameSpendView',
              'extraField',
            ),
            val: fc.integer({ min: 0, max: 31 }),
          }),
        ),
        (sample) => {
          if (typeof sample === 'string' || 'nonStrIdx' in sample) {
            const rawText = typeof sample === 'string' ? sample : (nonStringSamples[sample.nonStrIdx] as string);
            const detected = recoveryModule.detectFormat(rawText);
            expect([undefined, 'public', 'keypair', 'master', 'sellerKeystore', 'rawPrivateKey', 'unsupported']).toContain(
              detected,
            );
            for (const fn of [
              recoveryModule.inspectSellerKeystore,
              recoveryModule.inspectKeypairFile,
              recoveryModule.inspectMasterFile,
              recoveryModule.parseRawPrivateKeyText,
            ]) {
              expectRecoveryError(() => fn(rawText));
            }
            return;
          }

          const copy: Record<string, unknown> = structuredClone(validObj);
          if (sample.op === 'badVersion') copy['v'] = sample.val === 1 ? 2 : sample.val;
          else if (sample.op === 'badKdfN') (copy['kdfParams'] as Record<string, unknown>)['N'] = 1000 + sample.val;
          else if (sample.op === 'badIv') copy['iv'] = 'ab'.repeat(sample.val === 12 ? 11 : sample.val);
          else if (sample.op === 'badCiphertextLen') copy['ciphertext'] = 'cd'.repeat(sample.val % 16);
          else if (sample.op === 'sameSpendView') copy['meta'] = { metaAddress: `st:eth:0x${spendPubHex}${spendPubHex}`, signer: meta1.signer };
          else copy['injected'] = sample.val;

          const mutatedText = JSON.stringify(copy);
          expect(() => keystoreApi.validateKeystoreEnvelope(mutatedText)).toThrow(PortableVaultError);
          expectRecoveryError(() => recoveryModule.inspectSellerKeystore(mutatedText));
          if (sample.op === 'badCiphertextLen') {
            const subExact = JSON.stringify({ ...validObj, ciphertext: 'cd'.repeat(16 + (sample.val % 16)) });
            expectRecoveryError(() => recoveryModule.inspectSellerKeystore(subExact));
          }
        },
      ),
      { seed: 2026120863, numRuns: 20_000 },
    );
  }, 60_000);

  // Campaign 5 (10,000 cases, seed 2026120864)
  it('10k: deriveFromAnnouncement rejects invalid scalars/inputs and proves scheme-1 ownership invariant', () => {
    const expectRecoveryError = (fn: () => unknown): void => {
      try {
        fn();
        throw new Error('expected RecoveryError');
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).name).toBe('RecoveryError');
      }
    };

    fc.assert(
      fc.property(
        fc.oneof(
          fc.record({ mode: fc.constant<'owned'>('owned') }),
          fc.record({ mode: fc.constant<'foreignKey'>('foreignKey') }),
          fc.record({ mode: fc.constant<'flippedAddress'>('flippedAddress'), nibbleIdx: fc.integer({ min: 2, max: 41 }) }),
          fc.record({ mode: fc.constant<'badScalar'>('badScalar'), zeroSpend: fc.boolean() }),
          fc.record({ mode: fc.constant<'badAnnouncement'>('badAnnouncement'), scheme: fc.integer({ min: 2, max: 20 }) }),
        ),
        (variant) => {
          if (variant.mode === 'badScalar') {
            const bad = variant.zeroSpend ? new Uint8Array(32) : new Uint8Array(16).fill(1);
            expectRecoveryError(() => recoveryModule.deriveFromAnnouncement(null as unknown as { spendingKey: Uint8Array; viewingKey: Uint8Array }, validAnnouncement));
            expectRecoveryError(() => recoveryModule.deriveFromAnnouncement({ spendingKey: bad, viewingKey: VIEW_1 }, validAnnouncement));
            expectRecoveryError(() => recoveryModule.deriveFromAnnouncement({ spendingKey: SPEND_1, viewingKey: bad }, validAnnouncement));
            return;
          }
          if (variant.mode === 'badAnnouncement') {
            expectRecoveryError(() => recoveryModule.deriveFromAnnouncement({ spendingKey: SPEND_1, viewingKey: VIEW_1 }, null));
            expectRecoveryError(() =>
              recoveryModule.deriveFromAnnouncement(
                { spendingKey: SPEND_1, viewingKey: VIEW_1 },
                { ...validAnnouncement, schemeId: variant.scheme },
              ),
            );
            return;
          }
          if (variant.mode === 'owned') {
            const res = recoveryModule.deriveFromAnnouncement({ spendingKey: SPEND_1, viewingKey: VIEW_1 }, validAnnouncement);
            try {
              expect(res.owned).toBe(true);
              expect(res.stealthAddress).toBe(validAnnouncement.stealthAddress);
              expect(res.privateKey).toBeInstanceOf(Uint8Array);
              expect(privateKeyToAddress(`0x${bytesToHex(res.privateKey!)}`).toLowerCase()).toBe(
                validAnnouncement.stealthAddress.toLowerCase(),
              );
            } finally {
              recoveryModule.wipe(res.privateKey);
            }
            return;
          }
          if (variant.mode === 'foreignKey') {
            const res = recoveryModule.deriveFromAnnouncement({ spendingKey: SPEND_2, viewingKey: VIEW_2 }, validAnnouncement);
            expect(res.owned).toBe(false);
            expect(res.privateKey).toBeUndefined();
            return;
          }
          const addr = validAnnouncement.stealthAddress;
          const idx = variant.nibbleIdx;
          const swapped = addr.slice(0, idx) + (addr[idx] === '0' ? '1' : '0') + addr.slice(idx + 1);
          const res = recoveryModule.deriveFromAnnouncement(
            { spendingKey: SPEND_1, viewingKey: VIEW_1 },
            { ...validAnnouncement, stealthAddress: swapped },
          );
          expect(res.owned).toBe(false);
          expect(res.privateKey).toBeUndefined();
        },
      ),
      { seed: 2026120864, numRuns: 10_000 },
    );
  }, 120_000);

  // Campaign 6 (10,000 cases, seed 2026120865)
  it('10k: exportArchive zeroizes caller viewingKey and internal slice across malformed inputs and verify failures', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.uint8Array({ minLength: 0, maxLength: 64 }).filter((u) => u.byteLength !== 32),
          fc.uint8Array({ minLength: 32, maxLength: 32 }),
          fc.constant<null>(null),
        ),
        fc.constantFrom<'reject' | 'false' | 'badPass'>('reject', 'false', 'badPass'),
        async (keyInput, mode) => {
          let capturedSlice: Uint8Array | undefined;
          const mockVault = {
            unlocked: true,
            verifyKey: vi.fn((k: Uint8Array) => {
              capturedSlice = k;
              if (mode === 'false') return Promise.resolve(false);
              return Promise.reject(new Error('synthetic verify fail'));
            }),
          } as unknown as TagVault;

          const callerBuf = keyInput instanceof Uint8Array ? keyInput.slice() : null;
          const passArg = mode === 'badPass' ? 'short' : PASS;
          const promise = exportArchive(mockVault, (callerBuf ?? keyInput) as unknown as Uint8Array, passArg, { N: 1 << 14 });
          if (callerBuf === null || callerBuf.byteLength !== 32 || mode !== 'reject') {
            await expect(promise).rejects.toBeInstanceOf(UserFacingError);
          } else {
            await expect(promise).rejects.toThrow('synthetic verify fail');
          }

          if (callerBuf !== null) {
            expect(callerBuf.every((b) => b === 0)).toBe(true);
          }
          if (capturedSlice !== undefined) {
            expect(capturedSlice.every((b) => b === 0)).toBe(true);
          }
        },
      ),
      { seed: 2026120865, numRuns: 10_000 },
    );
  }, 60_000);
});
