// @vitest-environment jsdom
/** The invoice label comes from the real local ledger of the loaded seller keys, not a stand-in. */
import { routerNet } from '@ghostpay/chain-adapters';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registrationFromInvoice } from '../../lib/reconciliationMatch';
import { NOW, testInvoice } from '../../lib/reconciliationMatch.testutil';
import { createCurrentReconciliationVault } from '../../lib/reconciliationVault';
import { getSessionPublic } from '../../lib/session';
import { checkpointKeyId } from '../../lib/scanClient';
import { shortHex } from '../../lib/format';
import { poolPayments, withLedgerInvoices } from './invoices';
import { SEPOLIA } from './review';
import { setup } from './view.testutil';
import { deposit, find, installBrowser, removeBrowser } from './viewSteps.testutil';

beforeEach(installBrowser);
afterEach(removeBrowser);

const evidence = { netAmount: routerNet(1_000_000n), blockTimestamp: String(NOW + 60) };

/** Registers one invoice with the ledger of the keys `setup` loaded. */
async function registerInvoice(): Promise<`0x${string}`> {
  const session = getSessionPublic()!;
  const vault = await createCurrentReconciliationVault(SEPOLIA, checkpointKeyId(session.spendingPublicKey, session.viewingPublicKey));
  const registration = registrationFromInvoice(testInvoice({ chainId: SEPOLIA }), 1);
  await vault.registerInvoice(registration);
  vault.lock();
  return registration.invoiceDigest as `0x${string}`;
}

describe('invoice lookup in the local ledger', () => {
  it('adds the invoice a router payment matches, and nothing to a direct transfer', async () => {
    const s = setup({ ledger: evidence });
    const digest = await registerInvoice();
    const [payment] = poolPayments(s.app.matches, 'native');
    await expect(withLedgerInvoices([payment!])).resolves.toEqual([{ ...payment, invoice: digest }]);
    const direct = { ...payment!, match: { ...payment!.match, viaRouter: false } };
    await expect(withLedgerInvoices([direct])).resolves.toEqual([direct]);
  });

  it('keeps the invoice with the note and its status in the view', async () => {
    const user = userEvent.setup();
    const s = setup({ ledger: evidence });
    const label = `Invoice ${shortHex(await registerInvoice())}`;
    await deposit(user, s);
    await find(`${label}: In the pool`);
  }, 60_000);
});
