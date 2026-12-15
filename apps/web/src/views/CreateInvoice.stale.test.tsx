// @vitest-environment jsdom
import { parseFragment } from '@ghostpay/invoice-schema';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as invoiceCreate from '../lib/invoiceCreate';
import { clearSession } from '../lib/session';
import { BASE_FORM, NOW } from '../test/invoiceFixtures';
import { generateWaivedSession } from '../test/keys';
import { makeServices, renderApp } from '../test/render';

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

afterEach(() => {
  cleanup();
  clearSession();
  vi.restoreAllMocks();
});

async function openAndCreate() {
  generateWaivedSession();
  const user = userEvent.setup();
  renderApp(makeServices());
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Create invoice' }));
  await user.type(screen.getByLabelText('Token amount'), '12.5');
  await user.type(screen.getByLabelText('Item 1 description'), 'Consulting');
  await user.type(screen.getByLabelText('Item 1 unit price'), '12.50');
  await user.click(screen.getByRole('button', { name: 'Create invoice link' }));
  await screen.findByLabelText<HTMLTextAreaElement>('Link');
  expect(screen.getByRole('button', { name: 'Download invoice link (.txt)' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Download payment request' })).toBeTruthy();
  expect(screen.getByRole('img', { name: 'QR code containing the invoice link' })).toBeTruthy();
  return user;
}

function assertResultCleared(): void {
  expect(screen.queryByLabelText('Link')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Download invoice link (.txt)' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Download payment request' })).toBeNull();
  expect(screen.queryByRole('img', { name: 'QR code containing the invoice link' })).toBeNull();
}

describe('CreateInvoice stale signed-invoice invalidation (G03-D1)', () => {
  it.each([
    ['token amount', (user: ReturnType<typeof userEvent.setup>) => user.type(screen.getByLabelText('Token amount'), '0')],
    ['chain', (user: ReturnType<typeof userEvent.setup>) => user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'OP Sepolia' }))],
    ['token', (user: ReturnType<typeof userEvent.setup>) => user.selectOptions(screen.getByLabelText('Token'), screen.getByRole('option', { name: 'USDC' }))],
    ['fee policy', (user: ReturnType<typeof userEvent.setup>) => user.selectOptions(screen.getByLabelText('Who pays the 0.25 % checkout fee'), 'payer_pays')],
    ['unit price', (user: ReturnType<typeof userEvent.setup>) => user.type(screen.getByLabelText('Item 1 unit price'), '9')],
    ['tax rate', (user: ReturnType<typeof userEvent.setup>) => user.type(screen.getByLabelText('Tax rate (%)'), '5')],
    ['memo', (user: ReturnType<typeof userEvent.setup>) => user.type(screen.getByLabelText(/Memo/), 'updated')],
    ['encrypt toggle', (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByLabelText('Encrypt line items and memo with a key included in the link'))],
    ['passphrase toggle', (user: ReturnType<typeof userEvent.setup>) => user.click(screen.getByLabelText('Protect the entire invoice with a passphrase'))],
  ] as const)('clears the signed link, QR and downloads when %s changes after creation', async (_label, mutate) => {
    const user = await openAndCreate();
    await mutate(user);
    assertResultCleared();
  });

  it('clears the stale result when passphrase inputs or generator change after creation', async () => {
    generateWaivedSession();
    const user = userEvent.setup();
    renderApp(makeServices());
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Create invoice' }));
    await user.type(screen.getByLabelText('Token amount'), '1');
    await user.type(screen.getByLabelText('Item 1 description'), 'Item');
    await user.type(screen.getByLabelText('Item 1 unit price'), '1.00');
    await user.click(screen.getByLabelText('Protect the entire invoice with a passphrase'));
    const pass = 'cedar orbit velvet lantern meadow';
    const field = screen.getByLabelText<HTMLInputElement>('Invoice passphrase (at least 14 characters)');
    await user.clear(field);
    await user.type(field, pass);
    await user.type(screen.getByLabelText('Repeat invoice passphrase'), pass);
    await user.click(screen.getByRole('button', { name: 'Create invoice link' }));
    await screen.findByLabelText('Link', {}, { timeout: 120_000 });
    await user.click(screen.getByRole('button', { name: 'Suggest another invoice passphrase' }));
    assertResultCleared();
  }, 180_000);

  it('discards an in-flight build completion if the seller edits the form before it resolves or rejects', async () => {
    generateWaivedSession();
    const ready = await invoiceCreate.buildInvoiceLink({ ...BASE_FORM, tokenAmount: '12.5' }, 'https://app.test/', NOW);
    for (const outcome of ['resolve', 'reject'] as const) {
      let finish!: () => void;
      const pending = new Promise<invoiceCreate.CreatedInvoice>((resolve, reject) => {
        finish = () => { if (outcome === 'resolve') resolve(ready); else reject(new Error('stale build failure')); };
      });
      vi.spyOn(invoiceCreate, 'buildInvoiceLink').mockReturnValueOnce(pending);
      const user = userEvent.setup();
      renderApp(makeServices());
      await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Create invoice' }));
      await user.type(screen.getByLabelText('Token amount'), '12.5');
      await user.type(screen.getByLabelText('Item 1 description'), 'Work');
      await user.type(screen.getByLabelText('Item 1 unit price'), '12.50');
      await user.click(screen.getByRole('button', { name: 'Create invoice link' }));
      fireEvent.change(screen.getByLabelText('Token amount'), { target: { value: '99' } });
      await act(async () => { finish(); await pending.catch(() => undefined); });
      assertResultCleared();
      expect(screen.queryByRole('alert')).toBeNull();
      cleanup();
    }
  });

  it('rapid edit/submit stress cycle never renders a link whose terms disagree with the latest submitted form', async () => {
    generateWaivedSession();
    const user = userEvent.setup();
    renderApp(makeServices());
    await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Create invoice' }));
    await user.type(screen.getByLabelText('Item 1 description'), 'Stress item');
    await user.type(screen.getByLabelText('Item 1 unit price'), '1.00');
    const amount = screen.getByLabelText<HTMLInputElement>('Token amount');
    const policy = screen.getByLabelText<HTMLSelectElement>('Who pays the 0.25 % checkout fee');
    for (let i = 1; i <= 25; i++) {
      const nextAmt = `${i}.25`;
      const nextPol = i % 2 === 0 ? 'payer_pays' : 'seller_pays';
      fireEvent.change(amount, { target: { value: nextAmt } });
      fireEvent.change(policy, { target: { value: nextPol } });
      assertResultCleared();
      await user.click(screen.getByRole('button', { name: 'Create invoice link' }));
      const link = await screen.findByLabelText<HTMLTextAreaElement>('Link');
      const parsed = await parseFragment(link.value.slice('https://app.test/'.length));
      expect(parsed.invoice.feePolicy).toBe(nextPol);
      expect(parsed.invoice.amountPolicy).toEqual({
        mode: 'fixed_token',
        tokenAmount: `${BigInt(i) * 10n ** 18n + 25n * 10n ** 16n}`,
      });
    }
  });
});
