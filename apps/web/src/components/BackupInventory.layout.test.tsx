// @vitest-environment jsdom
import { File as BrowserFile } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import * as inventory from '../lib/backupInventory';
import * as common from './Common';
import { BackupInventory } from './BackupInventory';
import { PortableSeller } from './PortableSeller';

const pass = 'helium yellow grove ocean lavender';

async function openPanel(): Promise<void> {
  render(<BackupInventory />);
  fireEvent.click(screen.getByText('Encrypted backup inventory'));
  await screen.findByLabelText('Saved backup files');
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('places the temporary-session check label and hint as siblings inside .field with aria-describedby', async () => {
  await openPanel();
  const checkbox = screen.getByRole('checkbox', { name: 'Tor or temporary session' });
  const label = checkbox.closest('label');
  expect(label).not.toBeNull();
  expect(label?.classList.contains('check')).toBe(true);
  expect(label?.querySelector('p.hint')).toBeNull();

  const wrapper = label?.parentElement ?? null;
  expect(wrapper).not.toBeNull();
  expect(wrapper?.classList.contains('field')).toBe(true);
  expect(wrapper?.classList.contains('check')).toBe(false);

  const hint = wrapper?.querySelector('p.hint') ?? null;
  expect(hint).not.toBeNull();
  expect(hint?.parentElement).toBe(wrapper);
  expect(hint?.id).toBeTruthy();
  expect(checkbox.getAttribute('aria-describedby')).toBe(hint?.id);
});

it('sets aria-busy on the submit button only while busy', async () => {
  vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  let resolveInventory: ((text: string) => void) | undefined;
  const pending = new Promise<string>((done) => {
    resolveInventory = done;
  });
  vi.spyOn(inventory, 'createSavedInventory').mockReturnValue(pending);

  await openPanel();
  const submitButton = screen.getByRole<HTMLButtonElement>('button', { name: 'Download encrypted inventory' });
  expect(submitButton.getAttribute('aria-busy')).toBeNull();

  fireEvent.change(screen.getByLabelText('Saved backup files'), {
    target: { files: [new BrowserFile(['test'], 'ghostpay-keystore.json')] },
  });
  fireEvent.change(screen.getByLabelText('Inventory passphrase'), { target: { value: pass } });
  fireEvent.change(screen.getByLabelText('Repeat inventory passphrase'), { target: { value: pass } });

  const form = submitButton.closest('form');
  expect(form).not.toBeNull();
  if (form) fireEvent.submit(form);

  expect(submitButton.getAttribute('aria-busy')).toBe('true');
  expect(submitButton.disabled).toBe(true);

  await act(async () => {
    resolveInventory?.('{"format":"ghostpay-backup-inventory-v1"}');
    await pending;
  });

  expect(submitButton.getAttribute('aria-busy')).toBeNull();
});

it('names its group, so its "Clear selection" button differs from the one of the recovery bundle', () => {
  const { container } = render(<><BackupInventory /><PortableSeller importing={false} cancel={() => undefined} /></>);
  for (const details of container.querySelectorAll('details')) { details.open = true; fireEvent(details, new Event('toggle')); }
  const clear = (name: string) => within(screen.getByRole('group', { name })).getAllByRole('button', { name: 'Clear selection' });
  expect(clear('Encrypted backup inventory')).toHaveLength(1);
  expect(clear('Portable seller recovery')).toHaveLength(1);
});
