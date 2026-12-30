// @vitest-environment jsdom
import { File as BrowserFile } from 'node:buffer';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  buildInventoryEntry, createBackupInventory, sealBackupInventory, type VerifiedRecoveryBundle,
} from '@ghostpay/ux-vault/portable';
import { utf8ToBytes } from '@noble/hashes/utils.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import keys from '../../../../test-vectors/seller-keystore-v1.json';
import { notifyAppLock } from '../lib/appLock';
import { emptyClipboardOnRequest } from '../lib/clipboardPrivacy';
import * as portable from '../lib/portableSeller';
import * as coordinator from '../lib/recoveryCoordinator';
import * as common from './Common';
import { PortableSeller } from './PortableSeller';
import { BACKUP_VISIBLE_MS, CopiedBackupNotice, englishBackupText, SecretBackup } from './SecretBackup';

const SECRET = 'ab'.repeat(32);
const PASSPHRASE = 'cobalt harbor maple velvet grove';
const DEPLOYMENTS = [{
  chainId: 84532,
  announcer: '0x55649e01b5df198d18d95b5cc5051630cfd45564',
  router: '0x1111111111111111111111111111111111111111',
  deploymentBlock: 0,
}];

async function settle(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

describe('SecretBackup and CopiedBackupNotice UX polish', () => {
  let clipboardText = '';
  const writeText = vi.fn<(text: string) => Promise<void>>();
  const readText = vi.fn<() => Promise<string>>();
  let visibility: DocumentVisibilityState = 'visible';

  beforeEach(() => {
    clipboardText = '';
    writeText.mockReset();
    writeText.mockImplementation((text) => { clipboardText = text; return Promise.resolve(); });
    readText.mockReset();
    readText.mockImplementation(() => Promise.resolve(clipboardText));
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, readText } });
    visibility = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  });

  afterEach(async () => {
    cleanup();
    vi.useRealTimers();
    writeText.mockImplementation(() => Promise.resolve());
    await emptyClipboardOnRequest();
  });

  it('wraps adjacent action buttons in div.actions for SecretBackup and CopiedBackupNotice', async () => {
    render(<><CopiedBackupNotice /><SecretBackup reveal={() => SECRET} text={englishBackupText('seed')} /></>);
    fireEvent.click(screen.getByRole('button', { name: 'Show backup seed' }));

    const copyBtn = screen.getByRole('button', { name: 'Copy seed' });
    const hideBtn = screen.getByRole('button', { name: 'Hide seed' });
    expect(copyBtn.parentElement?.tagName).toBe('DIV');
    expect(copyBtn.parentElement?.classList.contains('actions')).toBe(true);
    expect(hideBtn.parentElement).toBe(copyBtn.parentElement);

    fireEvent.click(copyBtn);
    const confirmBtn = screen.getByRole('button', { name: 'Copy anyway' });
    const cancelBtn = screen.getByRole('button', { name: 'Do not copy' });
    expect(confirmBtn.parentElement?.tagName).toBe('DIV');
    expect(confirmBtn.parentElement?.classList.contains('actions')).toBe(true);
    expect(cancelBtn.parentElement).toBe(confirmBtn.parentElement);
    expect(screen.getByRole('button', { name: 'Hide seed' }).parentElement).toBe(confirmBtn.parentElement);

    // Trigger CopiedBackupNotice by refusing clipboard read on Hide.
    fireEvent.click(confirmBtn);
    await settle();
    readText.mockRejectedValueOnce(new DOMException('Document is not focused.', 'NotAllowedError'));
    fireEvent.click(screen.getByRole('button', { name: 'Hide seed' }));
    await settle();

    const retryBtn = screen.getByRole('button', { name: 'Check clipboard again' });
    const emptyBtn = screen.getByRole('button', { name: 'Empty clipboard' });
    expect(retryBtn.parentElement?.tagName).toBe('DIV');
    expect(retryBtn.parentElement?.classList.contains('actions')).toBe(true);
    expect(emptyBtn.parentElement).toBe(retryBtn.parentElement);
  });

  it('sets aria-busy on copy confirm and cancel buttons only while copyPending is true', async () => {
    let finishCopy!: () => void;
    writeText.mockImplementationOnce((text) => new Promise<void>((resolve) => {
      finishCopy = () => { clipboardText = text; resolve(); };
    }));
    render(<SecretBackup reveal={() => SECRET} text={englishBackupText('seed')} />);
    fireEvent.click(screen.getByRole('button', { name: 'Show backup seed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copy seed' }));

    const confirmBtn = screen.getByRole('button', { name: 'Copy anyway' });
    const cancelBtn = screen.getByRole('button', { name: 'Do not copy' });
    const hideBtn = screen.getByRole('button', { name: 'Hide seed' });
    expect(confirmBtn.getAttribute('aria-busy')).toBeNull();
    expect(cancelBtn.getAttribute('aria-busy')).toBeNull();
    expect(hideBtn.getAttribute('aria-busy')).toBeNull();

    fireEvent.click(confirmBtn);
    expect(confirmBtn.getAttribute('aria-busy')).toBe('true');
    expect(cancelBtn.getAttribute('aria-busy')).toBe('true');
    expect(hideBtn.getAttribute('aria-busy')).toBeNull();

    finishCopy();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Copy seed' }));
    expect(screen.getByRole('button', { name: 'Copy anyway' }).getAttribute('aria-busy')).toBeNull();
    expect(screen.getByRole('button', { name: 'Do not copy' }).getAttribute('aria-busy')).toBeNull();
  });

  it('preserves keyboard focus across user-triggered button transitions without stealing focus on mount or prop updates', () => {
    const outside = document.createElement('button');
    outside.textContent = 'Outside control';
    document.body.appendChild(outside);
    try {
      outside.focus();
      const { rerender } = render(<SecretBackup reveal={() => SECRET} text={englishBackupText('seed')} />);
      expect(document.activeElement).toBe(outside);

      // Unrelated prop update must not steal focus.
      rerender(<SecretBackup reveal={() => SECRET} text={{ ...englishBackupText('seed') }} />);
      expect(document.activeElement).toBe(outside);

      // Show -> Hide
      const showBtn = screen.getByRole('button', { name: 'Show backup seed' });
      showBtn.focus();
      fireEvent.click(showBtn);
      const hideBtn = screen.getByRole('button', { name: 'Hide seed' });
      expect(document.activeElement).toBe(hideBtn);

      // Copy -> Copy cancel
      const copyBtn = screen.getByRole('button', { name: 'Copy seed' });
      copyBtn.focus();
      fireEvent.click(copyBtn);
      const cancelBtn = screen.getByRole('button', { name: 'Do not copy' });
      expect(document.activeElement).toBe(cancelBtn);

      // Copy cancel -> Copy
      fireEvent.click(cancelBtn);
      const copyBtnAgain = screen.getByRole('button', { name: 'Copy seed' });
      expect(document.activeElement).toBe(copyBtnAgain);

      // Unrelated prop update while revealed must not steal focus.
      outside.focus();
      rerender(<SecretBackup reveal={() => SECRET} text={{ ...englishBackupText('seed') }} />);
      expect(document.activeElement).toBe(outside);

      // Hide -> Show
      const hideBtnAgain = screen.getByRole('button', { name: 'Hide seed' });
      hideBtnAgain.focus();
      fireEvent.click(hideBtnAgain);
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Show backup seed' }));
    } finally {
      outside.remove();
    }
  });

  it('does not steal focus when hiding via timer, visibilitychange, or app lock', () => {
    vi.useFakeTimers();
    const outside = document.createElement('button');
    outside.textContent = 'Outside control';
    document.body.appendChild(outside);
    try {
      render(<SecretBackup reveal={() => SECRET} text={englishBackupText('seed')} />);

      // Timer expiry
      fireEvent.click(screen.getByRole('button', { name: 'Show backup seed' }));
      outside.focus();
      act(() => { vi.advanceTimersByTime(BACKUP_VISIBLE_MS); });
      expect(document.activeElement).toBe(outside);

      // Tab hidden
      fireEvent.click(screen.getByRole('button', { name: 'Show backup seed' }));
      outside.focus();
      visibility = 'hidden';
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(document.activeElement).toBe(outside);
      visibility = 'visible';

      // App lock
      fireEvent.click(screen.getByRole('button', { name: 'Show backup seed' }));
      outside.focus();
      act(() => { notifyAppLock('idle'); });
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });
});

describe('PortableSeller UX polish', () => {
  let verifiedFixture: VerifiedRecoveryBundle;
  let bundleJson: string;

  beforeAll(async () => {
    const entry = buildInventoryEntry({
      id: '001',
      kind: 'seller-keystore-v1',
      filename: 'ghostpay-keystore.json',
      bytes: utf8ToBytes(keys.files.valid.text),
      metaAddress: keys.seller.metaAddress,
    });
    const inventory = createBackupInventory({
      sessionProfile: 'standard',
      createdAt: new Date(),
      entries: [entry],
    });
    const backupInventoryText = await sealBackupInventory(inventory, { passphrase: PASSPHRASE, N: 1 << 14 });
    bundleJson = coordinator.exportPortableRecoveryBundle({
      keystoreText: keys.files.valid.text,
      deployments: DEPLOYMENTS,
      backupInventoryText,
    }).bundleJson;
    verifiedFixture = await coordinator.inspectRecoveryBundle(bundleJson, {
      inventoryPassphrase: PASSPHRASE,
      forceFullRescan: true,
    });
  }, 60_000);

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('applies className="check" on the temporary session checkbox label', async () => {
    vi.spyOn(portable, 'recoveryDeployments').mockReturnValue(DEPLOYMENTS);
    render(<PortableSeller importing={false} cancel={vi.fn()} />);
    fireEvent.click(screen.getByText('Portable seller recovery'));
    fireEvent.click(await screen.findByRole('button', { name: 'Create bundle' }));

    const checkbox = screen.getByLabelText<HTMLInputElement>('Tor or temporary session');
    const label = checkbox.closest('label');
    expect(label).not.toBeNull();
    expect(label?.classList.contains('check')).toBe(true);
  });

  it('exposes aria-busy on the pack submit button while packaging is active', async () => {
    vi.spyOn(portable, 'recoveryDeployments').mockReturnValue(DEPLOYMENTS);
    vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
    let resolvePack!: (value: string) => void;
    vi.spyOn(portable, 'packageSellerFiles').mockImplementationOnce(
      () => new Promise<string>((resolve) => { resolvePack = resolve; }),
    );

    render(<PortableSeller importing={false} cancel={vi.fn()} />);
    fireEvent.click(screen.getByText('Portable seller recovery'));
    fireEvent.click(await screen.findByRole('button', { name: 'Create bundle' }));
    const file = new BrowserFile([keys.files.valid.text], 'ghostpay-keystore.json');
    fireEvent.change(screen.getByLabelText(/Add original downloads/), { target: { files: [file] } });
    fireEvent.change(screen.getByLabelText('Inventory passphrase'), { target: { value: PASSPHRASE } });
    fireEvent.change(screen.getByLabelText('Repeat inventory passphrase'), { target: { value: PASSPHRASE } });

    const submitBtn = screen.getByRole('button', { name: 'Download recovery bundle' });
    expect(submitBtn.getAttribute('aria-busy')).toBeNull();

    fireEvent.click(submitBtn);
    expect(submitBtn.getAttribute('aria-busy')).toBe('true');

    await act(async () => {
      resolvePack(bundleJson);
      await Promise.resolve();
    });
    // The panel also reads the sweep journal before it settles.
    await waitFor(() => { expect(submitBtn.getAttribute('aria-busy')).toBeNull(); });
  });

  it('sets aria-busy during preview and load submits, and moves focus to preview region after user Preview submit', async () => {
    vi.spyOn(portable, 'readSellerBundle').mockResolvedValue(bundleJson);
    let resolvePreview!: (value: VerifiedRecoveryBundle) => void;
    vi.spyOn(portable, 'previewSellerBundle').mockImplementationOnce(
      () => new Promise<VerifiedRecoveryBundle>((resolve) => { resolvePreview = resolve; }),
    );

    const outside = document.createElement('button');
    outside.textContent = 'Outside control';
    document.body.appendChild(outside);
    try {
      outside.focus();
      const load = vi.fn();
      const cancel = vi.fn();
      const { rerender } = render(<PortableSeller importing={false} load={load} cancel={cancel} />);
      expect(document.activeElement).toBe(outside);

      fireEvent.click(screen.getByText('Portable seller recovery'));
      const fileInput = await screen.findByLabelText('Recovery bundle file');
      fireEvent.change(fileInput, { target: { files: [new BrowserFile([bundleJson], 'bundle.json')] } });

      const passInput = await screen.findByLabelText('Inventory passphrase');
      fireEvent.change(passInput, { target: { value: PASSPHRASE } });

      const previewBtn = screen.getByRole('button', { name: 'Verify inventory and preview' });
      expect(previewBtn.getAttribute('aria-busy')).toBeNull();

      previewBtn.focus();
      fireEvent.click(previewBtn);
      expect(previewBtn.getAttribute('aria-busy')).toBe('true');

      await act(async () => {
        resolvePreview(verifiedFixture);
        await Promise.resolve();
      });

      const previewRegion = await screen.findByRole('region');
      expect(previewRegion.getAttribute('tabindex')).toBe('-1');
      expect(document.activeElement).toBe(previewRegion);
      expect(document.activeElement).not.toBe(document.body);

      // Load submit button reflects aria-busy when importing toggles without stealing focus back to preview container.
      const loadBtn = screen.getByRole('button', { name: 'Load seller keys into this tab' });
      expect(loadBtn.getAttribute('aria-busy')).toBeNull();

      outside.focus();
      rerender(<PortableSeller importing={true} load={load} cancel={cancel} />);
      expect(screen.getByRole('button', { name: 'Load seller keys into this tab' }).getAttribute('aria-busy')).toBe('true');
      expect(document.activeElement).toBe(outside);

      rerender(<PortableSeller importing={false} load={load} cancel={cancel} />);
      expect(screen.getByRole('button', { name: 'Load seller keys into this tab' }).getAttribute('aria-busy')).toBeNull();
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });
});
