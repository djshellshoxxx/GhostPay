// @vitest-environment jsdom
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RpcClient } from '@ghostpay/chain-adapters';
import { checkpointKeyId } from '../lib/scanClient';
import { clearSession, generateSession, revealViewingKey } from '../lib/session';
import { SETTINGS_KEY } from '../lib/settings';
import type { Services } from '../lib/services';
import { InlineWorker } from '../test/inlineWorker';
import { installTestLocks, type TestLockManager } from '../test/locks';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, memoryCheckpoints, renderApp } from '../test/render';
import { memoryIndexedDb } from '../test/memoryIndexedDb';

// LATE-M1: a scan page that cannot open IndexedDB blocks the checkpoint only where a reconciliation vault may exist, and
// only while the per-scope lock that every first vault write also takes is held from the presence check to the save.
const CHAIN_ID = 84532;
const PERSISTENCE = /Payment observations could not be saved/;
const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' });

/** The blinded slot hash beside the scan checkpoints, derived here independently so the stored format is pinned. */
function presenceHash(keyId: string): string {
  const viewingKey = revealViewingKey();
  try {
    const info = utf8ToBytes(`GhostPay/reconciliation-presence/v1/slot|${String(CHAIN_ID)}|${keyId}`);
    return bytesToHex(hkdf(sha256, viewingKey, undefined, info, 32));
  } finally { viewingKey.fill(0); }
}

/** IndexedDB that never opens: every reconciliation read fails before anything about the stored vault is known. */
function failIndexedDb(): void {
  vi.stubGlobal('indexedDB', {
    open: () => {
      const request: { onerror?: () => void } = {};
      queueMicrotask(() => { request.onerror?.(); });
      return request;
    },
  });
}

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanup();
  clearSession();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, 'locks');
});

interface Setup {
  readonly presence?: 'absent' | 'present' | 'garbage';
  readonly locks?: boolean;
  /** Runs once the scope is known, before the scan starts (e.g. another tab holding the scope lock). */
  readonly before?: (slot: string, lockName: string, locks: TestLockManager | undefined) => void;
  /** Wraps the scan RPC (e.g. to pause it while a checkpoint grant is held). */
  readonly wrapRpc?: (rpc: RpcClient, lockName: string, locks: TestLockManager | undefined) => RpcClient;
  /** Replaces the always-failing IndexedDB (e.g. one that recovers after the first page). */
  readonly indexedDb?: () => void;
  readonly head?: number;
}

async function scanWithBrokenStorage(setup: Setup): Promise<{ readonly saved: unknown; readonly slot: string }> {
  const pub = generateSession();
  const keyId = checkpointKeyId(pub.spendingPublicKey, pub.viewingPublicKey);
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { [CHAIN_ID]: 'https://rpc.test' } }));
  const hash = presenceHash(keyId);
  const slot = `ghostpay.reconciliation.presence.v1.${hash}`;
  if (setup.presence !== undefined) window.localStorage.setItem(slot, setup.presence);
  let locks: TestLockManager | undefined;
  if (setup.locks !== false) locks = installTestLocks();
  else Reflect.deleteProperty(navigator, 'locks');
  const lockName = `ghostpay:reconciliation-presence:v1:${hash}`;
  setup.before?.(slot, lockName, locks);
  if (setup.indexedDb === undefined) failIndexedDb(); else setup.indexedDb();
  const checkpoints = memoryCheckpoints();
  const rpc = chainWithLogs(CHAIN_ID, setup.head ?? 500, []);
  const user = userEvent.setup();
  renderApp(makeServices({ loadManifest: loaded, checkpoints, createScanWorker: () => new InlineWorker(), createRpc: () => Promise.resolve(setup.wrapRpc === undefined ? withManifestChain(rpc) : setup.wrapRpc(withManifestChain(rpc), lockName, locks)) }));
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
  await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
  await user.type(screen.getByLabelText('Start block'), '100');
  await user.click(screen.getByRole('button', { name: 'Start scan' }));
  await waitFor(() => { expect(screen.getByText(/Finished\./)).toBeTruthy(); }, { timeout: 5_000 });
  return { saved: checkpoints.load(CHAIN_ID, keyId), slot };
}

describe('scan checkpoints when encrypted reconciliation storage cannot open (LATE-M1)', () => {
  it('saves the checkpoint when this seller scope is recorded as having no reconciliation vault', async () => {
    const { saved, slot } = await scanWithBrokenStorage({ presence: 'absent' });
    expect(saved).toBeDefined();
    expect(screen.queryByText(PERSISTENCE)).toBeNull();
    // A failed open never rewrites the marker.
    expect(window.localStorage.getItem(slot)).toBe('absent');
  });

  it.each([
    ['a vault may exist', 'present'],
    ['nothing was recorded (a vault from an older build, or cleared site data)', undefined],
    ['the marker is not one this build wrote', 'garbage'],
  ] as const)('withholds the checkpoint and says so when %s', async (_label, presence) => {
    const { saved, slot } = await scanWithBrokenStorage(presence === undefined ? {} : { presence });
    expect(saved).toBeUndefined();
    expect(screen.getByText(PERSISTENCE)).toBeTruthy();
    expect(window.localStorage.getItem(slot)).toBe(presence ?? null);
  });

  it('withholds the checkpoint without Web Locks, since a first vault write in another tab cannot be excluded', async () => {
    const { saved } = await scanWithBrokenStorage({ presence: 'absent', locks: false });
    expect(saved).toBeUndefined();
    expect(screen.getByText(PERSISTENCE)).toBeTruthy();
  });

  it('waits for another tab registering the first invoice and then withholds the checkpoint', async () => {
    // Another tab holds the scope lock for its first vault write: it records `present` before committing the vault, and
    // finishes only once this tab's scan is waiting for that lock.
    let scanWaited = false;
    const { saved } = await scanWithBrokenStorage({
      presence: 'absent',
      before: (slot, lockName, locks) => {
        let finishRegistration = (): void => undefined;
        void locks!.request(lockName, () => new Promise<void>((resolve) => {
          finishRegistration = () => { window.localStorage.setItem(slot, 'present'); resolve(); };
        }));
        const request = locks!.request.bind(locks);
        locks!.request = ((name: string, ...args: readonly [object, () => Promise<unknown>]) => {
          const pending = request(name, ...args);
          if (name === lockName && !scanWaited) { scanWaited = true; setTimeout(finishRegistration, 0); }
          return pending;
        }) as TestLockManager['request'];
      },
    });
    expect(scanWaited).toBe(true);
    expect(saved).toBeUndefined();
    expect(screen.getByText(PERSISTENCE)).toBeTruthy();
  });

  it('a granted page whose grant is revoked by vault activity before its save keeps the checkpoint withheld and says so', async () => {
    // Review 7336568520 on #822: activity announced while runScan awaits the anchor checks (after onPageMatches granted the
    // page, before the save) must not turn the save into an ordinary one.
    let revokedDuringPage = false;
    const { saved } = await scanWithBrokenStorage({
      presence: 'absent',
      wrapRpc: (inner, lockName, locks) => {
        const paused = async (): Promise<void> => {
          if (revokedDuringPage || locks?.isHeld(lockName) !== true) return;
          revokedDuringPage = true; // the page's grant is held: another tab announces a vault write now
          const otherTab = new BroadcastChannel('ghostpay:reconciliation-invalidation');
          otherTab.postMessage('changed');
          otherTab.close();
          await new Promise((resolve) => { setTimeout(resolve, 30); });
        };
        return Object.fromEntries(Object.entries(inner).map(([key, value]) => [key, typeof value === 'function'
          ? async (...args: unknown[]) => { await paused(); return (value as (...a: unknown[]) => unknown).apply(inner, args); }
          : value])) as unknown as RpcClient;
      },
    });
    expect(revokedDuringPage).toBe(true);
    expect(saved).toBeUndefined();
    expect(screen.getByText(PERSISTENCE)).toBeTruthy();
  });

  it('after a dropped granted save, a later page with readable storage never saves a checkpoint past it in the same run', async () => {
    // Review 7337662680 on #822: page 1 is granted without a vault and its grant is revoked before its save; storage then
    // recovers, so page 2 is observed normally. Its ordinary save would move the cursor past page 1's unrecorded matches.
    let opens = 0;
    let revoked = false;
    const { saved } = await scanWithBrokenStorage({
      presence: 'absent',
      head: 50_150,
      indexedDb: () => {
        const real = memoryIndexedDb();
        vi.stubGlobal('indexedDB', {
          ...real,
          open: (...args: Parameters<IDBFactory['open']>) => {
            opens += 1;
            if (!revoked) {
              const request: { onerror?: () => void } = {};
              queueMicrotask(() => { request.onerror?.(); });
              return request;
            }
            return real.open(...args);
          },
          databases: () => real.databases(),
          deleteDatabase: (name: string) => real.deleteDatabase(name),
        });
      },
      wrapRpc: (inner, lockName, locks) => {
        const paused = async (): Promise<void> => {
          if (revoked || locks?.isHeld(lockName) !== true) return;
          revoked = true;
          const otherTab = new BroadcastChannel('ghostpay:reconciliation-invalidation');
          otherTab.postMessage('changed');
          otherTab.close();
          await new Promise((resolve) => { setTimeout(resolve, 30); });
        };
        return Object.fromEntries(Object.entries(inner).map(([key, value]) => [key, typeof value === 'function'
          ? async (...args: unknown[]) => { await paused(); return (value as (...a: unknown[]) => unknown).apply(inner, args); }
          : value])) as unknown as RpcClient;
      },
    });
    expect(revoked).toBe(true);
    expect(opens).toBeGreaterThan(1); // a later page opened storage again after page 1's grant was revoked
    expect(saved).toBeUndefined();
    expect(screen.getByText(PERSISTENCE)).toBeTruthy();
  });
});
