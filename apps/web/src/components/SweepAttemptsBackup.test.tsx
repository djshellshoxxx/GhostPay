// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearSession, generateSession } from '../lib/session';
import type { SweepLock } from '../lib/sweep';
import { getSweepAttempt, recordSweepAttempt, resetSweepAttemptsForTests } from '../state';
import { installTestLocks } from '../test/locks';
import { memoryIndexedDb } from '../test/memoryIndexedDb';
import * as common from './Common';
import { SweepAttemptsBackup } from './SweepAttemptsBackup';

// Synthetic fixtures only: generated test keys, no real addresses or funds.
const chainId = 84532;
const pass = 'violet comet maple lantern';
const lock: SweepLock = { chainId, owner: `0x${'1'.repeat(40)}`, nonce: 2, expectedHash: `0x${'a'.repeat(64)}`, status: 'unknown-after-handoff' };
const click = (name: string): void => { fireEvent.click(screen.getByRole('button', { name })); };
const fill = (name: string, value: string): void => { fireEvent.change(screen.getByLabelText(name), { target: { value } }); };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  installTestLocks();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  resetSweepAttemptsForTests();
  generateSession();
});
afterEach(() => { cleanup(); clearSession(false); resetSweepAttemptsForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('downloads the pending sweep records and restores them in a fresh profile with the same seller keys', async () => {
  const save = vi.spyOn(common, 'downloadText').mockImplementation(() => undefined);
  await recordSweepAttempt(lock);
  const view = render(<SweepAttemptsBackup chainId={chainId} />);
  click('Back up pending sweep records');
  fill('Sweep records passphrase', pass);
  fill('Repeat sweep records passphrase', pass);
  click('Download encrypted sweep records');
  await screen.findByText(/Download started/, {}, { timeout: 60_000 });
  expect(save).toHaveBeenCalledOnce();
  const [name, encrypted] = save.mock.calls[0]!;
  expect(name).toBe('ghostpay-sweep-attempts.txt');
  for (const privateValue of [lock.owner.slice(2), lock.expectedHash!.slice(2), pass]) expect(encrypted).not.toContain(privateValue);
  view.unmount();

  localStorage.clear();
  vi.stubGlobal('indexedDB', memoryIndexedDb());
  resetSweepAttemptsForTests();
  expect(getSweepAttempt(chainId, lock.owner)).toBeUndefined();
  render(<SweepAttemptsBackup chainId={chainId} />);
  click('Restore sweep records');
  fireEvent.change(screen.getByLabelText('Encrypted sweep records file'), { target: { files: [new File([encrypted], name)] } });
  fill('Sweep records passphrase', pass);
  // jsdom does not populate the native FileList's required constraint from a synthetic change.
  fireEvent.submit(screen.getByRole('button', { name: 'Restore and merge sweep records' }).closest('form')!);
  await screen.findByText(/Sweep records restored/, {}, { timeout: 60_000 });
  expect(getSweepAttempt(chainId, lock.owner)).toEqual(lock);
}, 120_000);
