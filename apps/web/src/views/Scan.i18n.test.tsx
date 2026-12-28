// @vitest-environment jsdom
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App';
import { I18nProvider, useI18n } from '../i18n/context';
import { SOURCE_CATALOG, type MessageKey } from '../i18n/catalog';
import { NEUTRAL_KEYS, SECURITY_KEYS } from '../i18n/securityKeys';
import es from '../../locales/es.json';
import { IdbReconciliationVaultStore } from '../lib/reconciliationVault';
import { clearSession, generateSession } from '../lib/session';
import type { Services } from '../lib/services';
import { SETTINGS_KEY } from '../lib/settings';
import { backedManifest, withManifestChain } from '../test/manifestChain';
import { chainWithLogs } from '../test/mockChain';
import { makeServices, renderWith } from '../test/render';

const draft = (key: string): string => (es.messages as Record<string, string>)[key] ?? `MISSING ${key}`;

beforeEach(() => {
  clearSession();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

async function openScanIn(locale: string): Promise<void> {
  const user = userEvent.setup();
  renderWith(<I18nProvider initialPreference={locale} target={document.documentElement}><App /></I18nProvider>, makeServices());
  await user.click(await within(await screen.findByRole('navigation', { name: 'Main' })).findByRole('button', { name: locale === 'es' ? es.messages['app.nav.scan'] : 'Scan and receive' }));
}

describe('Scan localization (neutral vs critical)', () => {
  it('classifies every scan.* key, and critical scan text is never marked neutral', () => {
    const keys = Object.keys(SOURCE_CATALOG.messages).filter((k) => k.startsWith('scan.'));
    expect(keys.length).toBeGreaterThan(30);
    for (const k of keys) expect(NEUTRAL_KEYS.has(k as MessageKey) !== SECURITY_KEYS.has(k as MessageKey), k).toBe(true);
    for (const k of ['scan.rpcPrivacy.body', 'scan.intro', 'scan.error.backlog', 'scan.match.claimedRouter', 'scan.tags.deleteConfirm']) expect(SECURITY_KEYS.has(k as MessageKey), k).toBe(true);
  });

  it('shows the Spanish draft for neutral labels when no keys are loaded', async () => {
    await openScanIn('es');
    expect(await screen.findByRole('heading', { level: 2, name: draft('scan.title') })).toBeTruthy();
    expect(screen.getByText(draft('scan.needKeys'))).toBeTruthy();
    expect(screen.getByRole('button', { name: draft('scan.goSeller') })).toBeTruthy();
  });

  it('keeps critical privacy text in English in a draft locale while neutral controls translate', async () => {
    generateSession();
    await openScanIn('es');
    expect(await screen.findByRole('button', { name: draft('scan.start') })).toBeTruthy();
    expect(screen.getByLabelText(draft('scan.startBlock'))).toBeTruthy();
    expect(screen.getByText('RPC privacy')).toBeTruthy();
    expect(screen.getByText(/Your RPC provider sees your IP address/)).toBeTruthy();
    expect(screen.getByText(/The worker gets public logs and your viewing key/)).toBeTruthy();
  });

  it('renders a scan error that settles after a language change in the current language, not the one at start', async () => {
    generateSession();
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ rpcUrls: { '84532': 'https://rpc.test' } }));
    const privateScanStore = new IdbReconciliationVaultStore();
    let releaseHistory: (() => void) | undefined;
    let historyRequested = false;
    let rpcRequested = false;
    const rpc = withManifestChain(chainWithLogs(84532, 10, []));
    const historyReady = new Promise<void>((resolve) => { releaseHistory = resolve; });
    const loaded: Services['loadManifest'] = (id) => Promise.resolve({ status: 'loaded', manifest: backedManifest(id), trust: 'unsigned-dev', warning: 'UNSIGNED DEV MANIFEST: test.' });
    function LocaleSwitch(): React.ReactNode {
      const { setPreference } = useI18n();
      return (
        <>
          <button type="button" onClick={() => { setPreference('es'); }}>Switch to es</button>
          <button type="button" onClick={() => { setPreference('en'); }}>Switch to en</button>
        </>
      );
    }
    const user = userEvent.setup();
    renderWith(
      <I18nProvider initialPreference="en" target={null}><LocaleSwitch /><App /></I18nProvider>,
      makeServices({ loadManifest: loaded, privateScanStore, createRpc: () => { rpcRequested = true; return Promise.resolve(rpc); } }),
    );
    await user.click(within(await screen.findByRole('navigation', { name: 'Main' })).getByRole('button', { name: 'Scan and receive' }));
    await user.selectOptions(screen.getByLabelText('Chain'), screen.getByRole('option', { name: 'Base Sepolia' }));
    // Give the live locale time to change while the scan reopens the encrypted checkpoint. An invalid
    // draft with no checkpoint must fail before contacting even the explicitly configured provider.
    await waitFor(() => {
      const start = screen.getByRole<HTMLButtonElement>('button', { name: 'Start scan' });
      expect(start.disabled).toBe(false);
      expect(start.getAttribute('aria-disabled')).toBeNull();
    });
    const read = privateScanStore.read.bind(privateScanStore);
    privateScanStore.read = async (key) => { historyRequested = true; await historyReady; return read(key); };
    await user.clear(screen.getByLabelText('Start block'));
    await user.type(screen.getByLabelText('Start block'), 'x');
    await user.click(screen.getByRole('button', { name: 'Start scan' }));
    await waitFor(() => { expect(historyRequested).toBe(true); });
    expect(rpcRequested).toBe(false);
    expect(screen.queryByRole('alert')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Switch to es' }));
    expect(await screen.findByRole('heading', { level: 2, name: draft('scan.title') })).toBeTruthy();
    await act(async () => { releaseHistory?.(); await historyReady; });
    expect((await screen.findByRole('alert')).textContent).toContain(draft('scan.error.startBlock'));
    expect(rpcRequested).toBe(false);
    expect(screen.queryByText(SOURCE_CATALOG.messages['scan.error.startBlock'] ?? 'MISSING')).toBeNull();
    // The stored descriptor follows any later change too.
    await user.click(screen.getByRole('button', { name: 'Switch to en' }));
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toContain(SOURCE_CATALOG.messages['scan.error.startBlock']); });
  });
});
