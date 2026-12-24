import { describe, expect, it } from 'vitest';
import { signReceipt } from '@ghostpay/invoice-schema';
import { Ctx } from './ctx.js';
import { KEY_BYTES, NOW } from './fixtures.testutil.js';
import { reconciliationWorld } from './reconciliation-fixtures.testutil.js';
import { operatorVault } from './reconcile-session.js';

const foreignSigningKey = new Uint8Array(32).fill(11);

describe('CLI operatorVault signer binding', () => {
  it('binds vault opened via --keystore to seller.signer and rejects foreign-signed receipts', async () => {
    const world = await reconciliationWorld();
    const ctx = new Ctx(world.io, false);
    const op = await operatorVault(
      ctx,
      {
        values: new Map([
          ['in', 'history.json'],
          ['keystore', 'seller.json'],
          ['passphrase-file', 'pass.txt'],
        ]),
        multi: new Map(),
        flags: new Set(),
        positionals: [],
      },
      true,
    );
    try {
      const base = {
        invoiceDigest: world.signed.invoice.nonce ? `0x${'a'.repeat(64)}` : `0x${'b'.repeat(64)}`,
        chainId: op.input.scope.chainId,
        txHash: `0x${'1'.repeat(64)}`,
        stealthAddress: world.recipient,
        asset: 'native',
        amountMinorUnits: '100',
        issuedAt: NOW,
      };
      const foreign = signReceipt(base, foreignSigningKey);
      const seller = signReceipt(base, KEY_BYTES);

      await expect(op.vault.archiveReceipt(foreign, NOW * 1000)).rejects.toThrow(/archivedReceiptHasAnotherScope/);
      await expect(op.vault.archiveReceipt(seller, NOW * 1000)).resolves.toBeUndefined();
      expect((await op.vault.readState()).receipts).toEqual([{ receipt: seller, archivedAt: NOW * 1000 }]);
    } finally {
      op.close();
    }
  });
});
