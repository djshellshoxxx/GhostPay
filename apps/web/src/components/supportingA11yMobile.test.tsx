// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CopyButton } from './Common';
import { QrFrame } from './QrFrame';
import { ReconciliationLedger } from './ReconciliationLedger';
import { WalletAttemptsBackup } from './WalletAttemptsBackup';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('supporting UX, accessibility, and mobile regressions (2026-12-28)', () => {
  it('public/help.css restores open/closed summary disclosure chevrons for LTR and RTL', () => {
    const css = readFileSync(resolve(process.cwd(), 'public/help.css'), 'utf8');
    expect(css).toMatch(/summary\s*\{[^}]*gap:/);
    expect(css).toMatch(/summary::before\s*\{[^}]*border-right:/);
    expect(css).toMatch(/\[dir='rtl'\]\s*summary::before/);
    expect(css).toMatch(/details\[open\]\s*>\s*summary::before/);
  });

  it('CopyButton announces copied and failed states in a polite live region without adding role=status', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn<() => Promise<void>>().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });

    const { container } = render(<CopyButton text="0xabc123" label="Copy hash" autoClearAfterMs={0} />);
    const live = container.querySelector('.sr-only[aria-live="polite"][aria-atomic="true"]');
    expect(live).not.toBeNull();
    expect(live?.getAttribute('role')).toBeNull();
    expect(live?.textContent).toBe('');

    await user.click(screen.getByRole('button', { name: 'Copy hash' }));
    await waitFor(() => {
      expect(live?.textContent).toBe('Copied');
    });

    await user.click(screen.getByRole('button', { name: 'Copied' }));
    await waitFor(() => {
      expect(live?.textContent).toMatch(/Copy failed/);
    });
  });

  it('WalletAttemptsBackup wraps file and passphrase inputs in .field containers', async () => {
    const user = userEvent.setup();
    const capture = () => ({
      signal: new AbortController().signal,
      assertCurrent: () => undefined,
    });
    const wallet = {
      wallet: { id: 'w', name: 'Wallet', kind: 'eip6963' as const, provider: {} as never },
      account: '0x1111111111111111111111111111111111111111' as `0x${string}`,
      chainId: 84532,
    };

    render(<WalletAttemptsBackup wallet={wallet} capture={capture} />);

    await user.click(screen.getByRole('button', { name: 'Back up wallet attempts' }));
    const passInput = screen.getByLabelText('Wallet attempts passphrase');
    const confirmInput = screen.getByLabelText('Repeat wallet attempts passphrase');
    expect(passInput.closest('.field')).not.toBeNull();
    expect(confirmInput.closest('.field')).not.toBeNull();

    await user.click(screen.getByRole('button', { name: 'Restore wallet attempts' }));
    const fileInput = screen.getByLabelText('Encrypted wallet attempts file');
    const restorePass = screen.getByLabelText('Wallet attempts passphrase');
    expect(fileInput.closest('.field')).not.toBeNull();
    expect(restorePass.closest('.field')).not.toBeNull();
  });

  it('QrFrame applies .check to multipart auto-advance checkbox and role=status inside the large modal', async () => {
    vi.stubGlobal('matchMedia', (q: string) => ({ matches: false, media: q }));
    const user = userEvent.setup();
    const { container } = render(
      <QrFrame kind="proof" text="all" chunks={['p1', 'p2', 'p3']} caption="Large shareable payload" />,
    );

    const autoCheckbox = screen.getByRole('checkbox');
    expect(autoCheckbox.closest('label')?.classList.contains('check')).toBe(true);

    await user.click(screen.getByRole('button', { name: /Show larger/i }));
    const dialog = screen.getByRole('dialog');
    const modalPartStatus = within(dialog).getByRole('status');
    expect(modalPartStatus.classList.contains('qr-part-status')).toBe(true);
    expect(modalPartStatus.textContent).toBe('Part 1 of 3');
    expect(container.querySelectorAll('.qr-part-status[role="status"]').length).toBeGreaterThanOrEqual(2);
    vi.unstubAllGlobals();
  });

  it('ReconciliationLedger groups legacy plaintext Read, Export, and Delete buttons inside .actions', () => {
    render(<ReconciliationLedger chainId={84532} sellerKeyId={undefined} matches={[]} scanMatchesCurrentScope={false} />);
    const readBtn = screen.getByRole('button', { name: /Read untrusted legacy records/i });
    const exportBtn = screen.getByRole('button', { name: /Export untrusted legacy plaintext/i });
    const deleteBtn = screen.getByRole('button', { name: /Delete legacy plaintext records/i });
    const group = readBtn.closest('.actions');
    expect(group).not.toBeNull();
    expect(exportBtn.closest('.actions')).toBe(group);
    expect(deleteBtn.closest('.actions')).toBe(group);
  });
});
