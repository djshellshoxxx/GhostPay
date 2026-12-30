import { encodeMetaAddress, parseCompressedPoint, secretScalarFromBytes, zeroize } from '@ghostpay/core-crypto';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { describe, expect, it } from 'vitest';
import { createKeystoreApi } from './keystore-portable.js';
import { PortableVaultError } from './portable-errors.js';
import { createTagArchiveApi } from './tag-archive-portable.js';

const keystoreApi = createKeystoreApi();
const tagArchiveApi = createTagArchiveApi();

const SPEND = new Uint8Array(32).fill(1);
const VIEW = new Uint8Array(32).fill(2);
const SIGN = new Uint8Array(32).fill(3);
const PASS = 'violet comet maple lantern harbor';

function buildValidMeta() {
  return {
    metaAddress: encodeMetaAddress({
      spendingPublicKey: parseCompressedPoint(secp256k1.getPublicKey(SPEND)),
      viewingPublicKey: parseCompressedPoint(secp256k1.getPublicKey(VIEW)),
    }),
    signer: Buffer.from(secp256k1.getPublicKey(SIGN)).toString('hex'),
  };
}

describe('C04 hardening regressions: keystore-portable', () => {
  it('fails closed on non-string passphrase inputs in strength check, problem check, and decrypt', async () => {
    expect(keystoreApi.passphraseStrength(null as unknown as string)).toEqual({
      score: 0,
      label: 'too short',
      bits: 0,
    });
    expect(keystoreApi.passphraseProblemMessage(123 as unknown as string)?.key).toBe(
      'error.keystore.passphraseShort',
    );

    const encoded = await keystoreApi.encryptKeystore(
      { spendingKey: SPEND, viewingKey: VIEW, signingKey: SIGN },
      buildValidMeta(),
      PASS,
      { N: 1 << 14 },
    );
    await expect(
      keystoreApi.decryptKeystore(encoded, undefined as unknown as string),
    ).rejects.toMatchObject({ code: 'error.keystore.wrongPassphraseOrTheKeystoreWasModified' });
  });

  it('rejects non-Uint8Array key materials in encryptKeystore with structured error.keystore.invalidKeys', async () => {
    await expect(
      keystoreApi.encryptKeystore(
        { spendingKey: 'bad' as unknown as Uint8Array, viewingKey: VIEW, signingKey: SIGN },
        buildValidMeta(),
        PASS,
        { N: 1 << 14 },
      ),
    ).rejects.toMatchObject({ code: 'error.keystore.invalidKeys' });

    await expect(
      keystoreApi.encryptKeystore(null as unknown as never, buildValidMeta(), PASS, { N: 1 << 14 }),
    ).rejects.toMatchObject({ code: 'error.keystore.invalidKeys' });
  });

  it('rejects non-object meta and options before KDF in encryptKeystore and same spend/view in validateKeystoreEnvelope', async () => {
    await expect(
      keystoreApi.encryptKeystore(
        { spendingKey: SPEND, viewingKey: VIEW, signingKey: SIGN },
        null as unknown as never,
        PASS,
        { N: 1 << 14 },
      ),
    ).rejects.toMatchObject({ name: 'PortableVaultError', code: 'error.keystore.invalidFile' });

    await expect(
      keystoreApi.encryptKeystore(
        { spendingKey: SPEND, viewingKey: VIEW, signingKey: SIGN },
        buildValidMeta(),
        PASS,
        null as unknown as never,
      ),
    ).rejects.toMatchObject({ name: 'PortableVaultError', code: 'error.keystore.invalidScryptCost' });

    const encoded = await keystoreApi.encryptKeystore(
      { spendingKey: SPEND, viewingKey: VIEW, signingKey: SIGN },
      buildValidMeta(),
      PASS,
      { N: 1 << 14 },
    );
    const parsed = JSON.parse(encoded) as {
      meta: { metaAddress: string; signer: string };
    };
    const spendPubHex = Buffer.from(secp256k1.getPublicKey(SPEND)).toString('hex');
    parsed.meta.metaAddress = `st:eth:0x${spendPubHex}${spendPubHex}`;

    expect(() => keystoreApi.validateKeystoreEnvelope(JSON.stringify(parsed))).toThrowError(PortableVaultError);
  });
});

describe('C04 hardening regressions: tag-archive-portable', () => {
  it('rejects non-Uint8Array archive bytes in inspectArchive and decodeArchive', async () => {
    expect(() => tagArchiveApi.inspectArchive('not-bytes' as unknown as Uint8Array)).toThrowError(
      new PortableVaultError({ key: 'error.tagArchive.invalidFile' }),
    );
    await expect(
      tagArchiveApi.decodeArchive(null as unknown as Uint8Array, PASS),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
  });

  it('rejects pre-aborted AbortSignal before header parsing/KDF and rejects non-string passphrases', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(tagArchiveApi.decodeArchive(new Uint8Array(10), PASS, ac.signal)).rejects.toMatchObject({
      code: 'error.tagArchive.importCancelled',
    });

    const encoded = await tagArchiveApi.encodeArchive(
      { createdAt: 1, keyVersion: 1, records: [], history: {} },
      PASS,
      { N: 1 << 14 },
    );
    await expect(
      tagArchiveApi.decodeArchive(encoded, 42 as unknown as string),
    ).rejects.toMatchObject({ code: 'error.tagArchive.authentication' });
  });

  it('rejects non-object contents, arrays, null record items, and null options in encodeArchive', async () => {
    await expect(
      tagArchiveApi.encodeArchive(null as unknown as never, PASS, { N: 1 << 14 }),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      tagArchiveApi.encodeArchive([] as unknown as never, PASS, { N: 1 << 14 }),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      tagArchiveApi.encodeArchive({ createdAt: 1, keyVersion: 1, records: null as unknown as [], history: {} }, PASS, {
        N: 1 << 14,
      }),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      tagArchiveApi.encodeArchive({ createdAt: 1, keyVersion: 1, records: [null as unknown as never], history: {} }, PASS, {
        N: 1 << 14,
      }),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    await expect(
      tagArchiveApi.encodeArchive({ createdAt: 1, keyVersion: 1, records: [], history: {} }, PASS, null as unknown as never),
    ).rejects.toMatchObject({ code: 'error.tagArchive.invalidScryptCost' });
  });

  it('rejects invalid chainId, payload, and history in encodeArchive while normalizing clock rollback', async () => {
    const validPayload = {
      stealthAddress: `0x${'ab'.repeat(20)}`,
      announcementId: `0x${'cd'.repeat(32)}:0`,
      logIndex: 0,
      clientLabel: 'Client',
    };
    for (const bad of [
      { createdAt: 1, keyVersion: 1, records: [{ chainId: 0, createdAt: 1, updatedAt: 1, payload: validPayload }], history: {} },
      { createdAt: 1, keyVersion: 1, records: [{ chainId: 8453, createdAt: 1, updatedAt: 1, payload: { ...validPayload, extra: true } }], history: {} },
      { createdAt: 1, keyVersion: 1, records: [{ chainId: 8453, createdAt: 1, updatedAt: 1, payload: { ...validPayload, clientLabel: '   ' } }], history: {} },
      { createdAt: 1, keyVersion: 1, records: [{ chainId: 8453, createdAt: 1, updatedAt: 1, payload: null }], history: {} },
      { createdAt: 1, keyVersion: 1, records: [], history: undefined },
      { createdAt: 1, keyVersion: 1, records: [], history: [] },
      { createdAt: 1, keyVersion: 1, records: [], history: { '01': 'opaque' } },
      { createdAt: 1, keyVersion: 1, records: [], history: { '8453': 42 } },
    ]) {
      await expect(
        tagArchiveApi.encodeArchive(bad as unknown as Parameters<typeof tagArchiveApi.encodeArchive>[0], PASS, { N: 1 << 14 }),
      ).rejects.toMatchObject({ code: 'error.tagArchive.invalidFile' });
    }

    const encoded = await tagArchiveApi.encodeArchive(
      {
        createdAt: 1,
        keyVersion: 1,
        records: [{ chainId: 8453, createdAt: 20, updatedAt: 10, payload: validPayload }],
        history: { '8453': 'opaque' },
      },
      PASS,
      { N: 1 << 14 },
    );
    await expect(tagArchiveApi.decodeArchive(encoded, PASS)).resolves.toEqual({
      createdAt: 1,
      keyVersion: 1,
      records: [{ chainId: 8453, createdAt: 20, updatedAt: 20, payload: validPayload }],
      history: { '8453': 'opaque' },
    });
  });

  it('rejects invalid scalars, reused keys, and mismatched metadata in encryptKeystore before running scrypt', async () => {
    const validMeta = buildValidMeta();
    await expect(
      keystoreApi.encryptKeystore(
        { spendingKey: new Uint8Array(32), viewingKey: VIEW, signingKey: SIGN },
        validMeta,
        PASS,
        { N: 1 << 14 },
      ),
    ).rejects.toMatchObject({ code: 'error.keystore.invalidKeys' });

    await expect(
      keystoreApi.encryptKeystore(
        { spendingKey: new Uint8Array(31).fill(1), viewingKey: VIEW, signingKey: SIGN },
        validMeta,
        PASS,
        { N: 1 << 14 },
      ),
    ).rejects.toMatchObject({ code: 'error.keystore.invalidKeys' });

    const spendPubHex = Buffer.from(secp256k1.getPublicKey(SPEND)).toString('hex');
    await expect(
      keystoreApi.encryptKeystore(
        { spendingKey: SPEND, viewingKey: SPEND, signingKey: SIGN },
        { metaAddress: `st:eth:0x${spendPubHex}${spendPubHex}`, signer: validMeta.signer },
        PASS,
        { N: 1 << 14 },
      ),
    ).rejects.toMatchObject({ code: 'error.keystore.theKeystoreMetadataDoesNotMatchItsIndependentSellerKeys' });

    await expect(
      keystoreApi.encryptKeystore(
        { spendingKey: SPEND, viewingKey: VIEW, signingKey: SPEND },
        { metaAddress: validMeta.metaAddress, signer: spendPubHex },
        PASS,
        { N: 1 << 14 },
      ),
    ).rejects.toMatchObject({ code: 'error.keystore.theKeystoreMetadataDoesNotMatchItsIndependentSellerKeys' });

    await expect(
      keystoreApi.encryptKeystore(
        { spendingKey: SPEND, viewingKey: VIEW, signingKey: SIGN },
        { metaAddress: validMeta.metaAddress.toUpperCase(), signer: validMeta.signer },
        PASS,
        { N: 1 << 14 },
      ),
    ).rejects.toMatchObject({ code: 'error.keystore.theKeystoreMetadataDoesNotMatchItsIndependentSellerKeys' });

    const spendingScalar = secretScalarFromBytes(SPEND);
    const viewingScalar = secretScalarFromBytes(VIEW);
    const signingScalar = secretScalarFromBytes(SIGN);
    try {
      const encoded = await keystoreApi.encryptKeystore(
        { spendingKey: spendingScalar, viewingKey: viewingScalar, signingKey: signingScalar },
        validMeta,
        PASS,
        { N: 1 << 14 },
      );
      expect(() => keystoreApi.validateKeystoreEnvelope(encoded)).not.toThrow();
    } finally {
      zeroize(spendingScalar, viewingScalar, signingScalar);
    }
  });
});
