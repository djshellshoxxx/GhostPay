// @vitest-environment jsdom
// Flood regressions for the private scan journal and the view's observation cap (lead review of #818). CPU-heavy:
// thousands of matches render in jsdom, so these run in the no-coverage pass (vitest.nocov.config.ts).
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession, importSession } from '../lib/session';
import type { ReconciliationVaultStore } from '../lib/reconciliationVault';
import type { Services } from '../lib/services';
import { SETTINGS_KEY } from '../lib/settings';
import { FAKE_ANNOUNCER } from '../test/fakeManifest';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { makeLog } from '../test/announcements';
import { chainWithLogs, MOCK_HEAD } from '../test/mockChain';
import { makeServices, renderApp } from '../test/render';
import type { RpcLog } from '@ghostpay/chain-adapters';
import type { FromWorker, ToWorker } from '../lib/scannerCore';
import type { ScanWorkerLike } from '../lib/scanClient';

/** Worker that reports every announcement as a match: models a flood of public claims for this seller's address. */
class MatchAllWorker implements ScanWorkerLike {
  public onmessage: ((e: { readonly data: FromWorker }) => void) | null = null;
  public onerror: ((e: unknown) => void) | null = null;
  private scanned = 0;
  public postMessage(m: ToWorker): void {
    queueMicrotask(() => {
      if (m.type === 'start') this.onmessage?.({ data: { type: 'ready' } });
      else if (m.type === 'batch') {
        this.scanned += m.logs.length;
        this.onmessage?.({ data: { type: 'matches', batchId: m.batchId, scanned: this.scanned, matches: m.logs.map((log) => ({ id: log.id, stealthAddress: log.stealthAddress, tagMatches: true })) } });
      } else if (m.type === 'end') this.onmessage?.({ data: { type: 'ended' } });
    });
  }
  public terminate(): void { /* nothing to release */ }
}

/** Distinct public claims (one-time address differs per log) cloned from one valid announcement. */
function flood(template: RpcLog, blocks: readonly number[], perBlock: number): RpcLog[] {
  return blocks.flatMap((block) => Array.from({ length: perBlock }, (_, index) => {
    const n = block * 100_000 + index;
    const topics = [...template.topics];
    topics[2] = `0x${n.toString(16).padStart(64, '0')}`;
    return { ...template, topics, blockNumber: `0x${block.toString(16)}`, blockHash: `0x${block.toString(16).padStart(64, '0')}`, logIndex: `0x${index.toString(16)}`, transactionHash: `0x${n.toString(16).padStart(64, 'f')}` };
  }));
}

const scalar = (value: number): string => value.toString(16).padStart(64, '0');
const KEYS = { spendingKeyHex: scalar(11), viewingKeyHex: scalar(12), signingKeyHex: scalar(13) };
const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' });

function memoryStore() {
  const data = new Map<string, string>();
  const store: ReconciliationVaultStore = {
    read: (key) => Promise.resolve(data.get(key) ?? null),
    compareAndSwap: (key, expected, next, guard) => {
      guard();
      if ((data.get(key) ?? null) !== expected) return Promise.resolve(false);
      data.set(key, next);
      return Promise.resolve(true);
    },
  };
  return { store, data };
}

async function open(services: Services) {
  const user = userEvent.setup();
  const view = renderApp(services);
  await user.click(within(screen.getByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
  await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
  await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' }).disabled).toBe(false));
  return { user, view };
}

async function waitForScanCompletion(): Promise<void> {
  // Start scan stays focusable while running. A click during that interval cannot resume the scan.
  const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' });
  await waitFor(() => {
    expect(start.isConnected).toBe(true);
    expect(start.disabled).toBe(false);
    expect(start.getAttribute('aria-disabled')).toBeNull();
  }, { timeout: 240_000 });
}

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
});
afterEach(() => { cleanup(); clearSession(); vi.restoreAllMocks(); });

describe('private scan under a flood of public claims', () => {
  it('resumes past a page of 10,000 public claims after saved history and lists a later payment', async () => {
    const pub = importSession(KEYS);
    const saved1 = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 120, index: 0, caller: `0x${'8'.repeat(40)}` });
    const claims = flood(saved1.log, [1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009], 1000);
    const payment = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 2000, index: 0, caller: `0x${'8'.repeat(40)}`, amount: 2_500_000n });
    let rpc = chainWithLogs(84532, MOCK_HEAD - 100, [saved1.log]);
    const store = memoryStore();
    const legacy = { load: vi.fn(() => undefined), save: vi.fn(), clear: vi.fn() };
    const services = makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => new MatchAllWorker(), checkpoints: legacy, privateScanStore: store.store });
    const { user } = await open(services);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await screen.findByText(/Finished\./);
    rpc = chainWithLogs(84532, MOCK_HEAD + 2000, [saved1.log, ...claims, payment.log]);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitForScanCompletion();
    // The 10,000-claim page commits: the durable cursor moves past it (a clean per-run limit stop may follow).
    expect(screen.queryByText(/observation safety limit/)).toBeNull();
    // The following paragraph starts with a count. Reading the whole panel joins those digits to the block.
    const advanced = within(screen.getByTestId('private-scan-state'))
      .getByText(/^Last durably completed block:/, { selector: 'p' }).textContent?.match(/: (\d+)$/);
    expect(Number(advanced?.[1])).toBeGreaterThan(1009);
    if (screen.queryAllByText(payment.stealthAddress).length === 0) {
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
      await screen.findByText(/Finished\./, undefined, { timeout: 240_000 });
    }
    expect(screen.queryByText(/observation safety limit/)).toBeNull();
    expect(screen.getAllByText(payment.stealthAddress).length).toBeGreaterThan(0);
  }, 600_000);

  it('a fresh scan through about 20,000 public claims keeps advancing across resumes and lists a later payment', async () => {
    const pub = importSession(KEYS);
    const template = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 100, index: 0, caller: `0x${'8'.repeat(40)}` });
    const claims = flood(template.log, Array.from({ length: 20 }, (_, i) => 1000 + i * 50), 1000);
    const payment = makeLog({ announcer: FAKE_ANNOUNCER, metaAddress: pub.metaAddress, block: 3000, index: 0, caller: `0x${'8'.repeat(40)}`, amount: 2_500_000n });
    const rpc = chainWithLogs(84532, MOCK_HEAD + 3000, [...claims, payment.log]);
    const store = memoryStore();
    const legacy = { load: vi.fn(() => undefined), save: vi.fn(), clear: vi.fn() };
    const services = makeServices({ loadManifest: loaded, createRpc: () => Promise.resolve(withManifestChain(rpc)), createScanWorker: () => new MatchAllWorker(), checkpoints: legacy, privateScanStore: store.store });
    const { user } = await open(services);
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    // Each run stops cleanly at the per-run match limit and saves; resuming continues until the later payment is listed.
    for (let run = 0; run < 6 && screen.queryAllByText(payment.stealthAddress).length === 0; run++) {
      await waitForScanCompletion();
      expect(screen.queryByText(/observation safety limit/)).toBeNull();
      if (screen.queryAllByText(payment.stealthAddress).length > 0) break;
      await user.click(screen.getByRole('button', { name: 'Start scan' }));
    }
    await waitFor(() => expect(screen.getAllByText(payment.stealthAddress).length).toBeGreaterThan(0), { timeout: 240_000 });
  }, 1_200_000);

});
