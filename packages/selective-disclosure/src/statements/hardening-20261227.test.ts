import { describe, expect, it } from 'vitest';
import { SecretBox } from '@ghostpay/secret-box';
import { invoiceDigest } from '@ghostpay/invoice-schema';
import { NOW, pubHex, sampleInvoice, secretBox, seededRng } from '../testutil/invoice.testutil.js';
import { makeStealthFixture } from '../testutil/stealth.testutil.js';
import { SelectiveDisclosureError, type StatementContext } from '../types.js';
import {
  createInvoiceFieldAttestationWithRng,
  invoiceFieldsStatement,
  presentInvoiceFields,
} from './invoiceFields.js';
import { createStealthReceipt } from './stealthReceipt.js';

const ISSUER = secretBox(21);
const HOLDER = secretBox(22);
const ISSUER_PUB = pubHex(21);
const HOLDER_PUB = pubHex(22);
const CTX: StatementContext = {
  audience: 'verifier.example',
  challenge: `0x${'ab'.repeat(32)}`,
  issuedAt: NOW,
  expiresAt: NOW + 600,
};

describe('selective-disclosure hardening regressions (2026-12-27)', () => {
  it('invoiceFields rejects invisible/tag characters and sparse requiredPaths', () => {
    for (const badChar of ['\u200b', '\u00ad', '\ufeff', '\u{e0001}']) {
      expect(() =>
        createInvoiceFieldAttestationWithRng({
          issuerSecret: ISSUER,
          holderPublicKey: HOLDER_PUB,
          invoiceDigest: `0x${'11'.repeat(32)}`,
          leaves: [{ path: 'memo', value: `ok${badChar}` }],
          issuedAt: NOW,
          expiresAt: NOW + 3600,
          rng: seededRng('inv'),
        }),
      ).toThrow(SelectiveDisclosureError);
    }

    const sparse = [] as string[];
    sparse.length = 1;
    expect(invoiceFieldsStatement.check({}, { issuerPublicKey: ISSUER_PUB, requiredPaths: sparse })).toMatchObject({
      ok: false,
      reason: 'BODY_SCHEMA',
    });
  });

  it('createInvoiceFieldAttestationWithRng snapshots params once', () => {
    const invA = sampleInvoice();
    const invB = { ...invA, memo: 'swapped' };
    let invReads = 0;
    const created = createInvoiceFieldAttestationWithRng({
      issuerSecret: ISSUER,
      holderPublicKey: HOLDER_PUB,
      get invoice() {
        invReads++;
        return invReads === 1 ? invA : invB;
      },
      issuedAt: NOW,
      expiresAt: NOW + 3600,
      rng: seededRng('snap'),
    });
    expect(invReads).toBe(1);
    expect(created.invoiceOpening.invoiceDigest).toBe(
      `0x${Buffer.from(invoiceDigest(invA)).toString('hex')}`,
    );
  });

  it('presentInvoiceFields rejects sparse/duplicate openings and snapshots attestation payload', () => {
    const created = createInvoiceFieldAttestationWithRng({
      issuerSecret: ISSUER,
      holderPublicKey: HOLDER_PUB,
      invoice: sampleInvoice(),
      issuedAt: NOW,
      expiresAt: NOW + 3600,
      rng: seededRng('pres'),
    });
    expect(() =>
      presentInvoiceFields({
        attestation: created.attestation,
        openings: [created.openings[0]!, created.openings[0]!],
        select: [created.openings[0]!.path],
        holderSecret: HOLDER,
        context: CTX,
      }),
    ).toThrow(SelectiveDisclosureError);

    let payloadReads = 0;
    const attestation = {
      signature: created.attestation.signature,
      get payload() {
        payloadReads++;
        return created.attestation.payload;
      },
    };
    const out = presentInvoiceFields({
      attestation,
      openings: created.openings,
      select: [created.openings[0]!.path],
      holderSecret: HOLDER,
      context: CTX,
    });
    expect(typeof out).toBe('string');
    expect(payloadReads).toBe(1);
  });

  it('createStealthReceipt snapshots announcement fields once', async () => {
    const fx = makeStealthFixture();
    let txReads = 0;
    const env = await createStealthReceipt({
      acknowledgeSpendKeyExposureRisk: true,
      registry: {
        markIssued: () => Promise.resolve('recorded'),
        markExported: () => Promise.resolve('recorded'),
      },
      chainId: fx.chainId,
      logIndex: fx.logIndex,
      get txHash(): `0x${string}` {
        txReads++;
        return txReads === 1 ? fx.txHash : (`0x${'ff'.repeat(32)}` as const);
      },
      context: fx.context,
      ephemeralPublicKey: fx.ephemeralPublicKey,
      spendingPublicKey: fx.spendingPublicKey,
      viewingPublicKey: fx.viewingPublicKey,
      viewingSecret: SecretBox.copyOf(fx.viewingSecret, { wipeSource: false }),
      stealthSecret: SecretBox.copyOf(fx.stealthSecret, { wipeSource: false }),
    });
    expect(typeof env).toBe('string');
    expect(txReads).toBe(1);
  });
});
