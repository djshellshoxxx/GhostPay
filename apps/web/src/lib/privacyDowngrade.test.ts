import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { clipboardDowngrades, downgradeIdentity, preferenceDowngrades, scanPrivacyDowngrades, sessionOnlyDowngrades } from './privacyDowngrade';
import { DEFAULT_SCAN_PRIVACY, UNREADABLE_SCAN_PRIVACY, type ScanPrivacySettings } from './scanPrivacy';
import { DEFAULT_SETTINGS } from './settings';
import { weakensPreferences } from './settingsExchange';

const kinds = (list: readonly { kind: string }[]): string[] => list.map((d) => d.kind);
const PRIVATE: ScanPrivacySettings = { ...DEFAULT_SCAN_PRIVACY, transport: 'local-proxy', requireProxy: true, windowBlocks: 1000, jitterMinMs: 200, jitterMaxMs: 800, endpoints: { '84532': 'http://127.0.0.1:8545' } };
const COVER = { matchCover: true };
const NO_COVER = { matchCover: false };

describe('preferenceDowngrades (shared core: no silent downgrades)', () => {
  it('lists a longer idle lock, invoice keys left in the address bar and shorter payment delays, saying what changes', () => {
    const list = preferenceDowngrades(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, lockTimeoutMin: 60, autoClearFragment: false, delayMinSec: 10, delayMaxSec: 900 });
    expect(kinds(list)).toEqual(['lock', 'autoClear', 'delays']);
    expect(list[0]?.message).toEqual({ key: 'settings.downgrade.lock', values: { from: '15', to: '60' } });
    expect(list[2]?.message).toEqual({ key: 'settings.downgrade.delays', values: { fromMin: '120', fromMax: '900', toMin: '10', toMax: '900' } });
  });

  it('lists nothing for stronger or cosmetic changes', () => {
    expect(preferenceDowngrades(DEFAULT_SETTINGS, { ...DEFAULT_SETTINGS, lockTimeoutMin: 5, delayMinSec: 300, delayMaxSec: 1200 })).toEqual([]);
    expect(preferenceDowngrades({ ...DEFAULT_SETTINGS, autoClearFragment: false }, { ...DEFAULT_SETTINGS, autoClearFragment: true })).toEqual([]);
  });

  it('asks for a direct edit exactly when an import of the same preferences is confirmed (weakensPreferences parity)', () => {
    const prefs = fc.record({ lockTimeoutMin: fc.integer({ min: 1, max: 240 }), autoClearFragment: fc.boolean(), delayMinSec: fc.integer({ min: 0, max: 86_400 }), delayMaxSec: fc.integer({ min: 0, max: 86_400 }) });
    fc.assert(fc.property(prefs, prefs, (a, b) => {
      const current = { ...DEFAULT_SETTINGS, ...a };
      const incoming = { ...DEFAULT_SETTINGS, ...b };
      const changed = JSON.stringify(a) !== JSON.stringify(b);
      expect(preferenceDowngrades(current, incoming).length > 0).toBe(weakensPreferences({ current, incoming, changed }));
    }), { seed: 820, numRuns: 500 });
  });
});

describe('clipboardDowngrades (copied invoice links cleared from the clipboard)', () => {
  const at = (invoiceLinkClipboardDelaySec: 0 | 30 | 60) => ({ invoiceLinkClipboardDelaySec });
  it('lists clearing turned off, and a longer wait before clearing, saying what changes', () => {
    expect(clipboardDowngrades(at(30), at(0))).toEqual([{ kind: 'clipboard', message: { key: 'settings.downgrade.clipboardOff', values: { from: '30' } } }]);
    expect(clipboardDowngrades(at(60), at(0))).toEqual([{ kind: 'clipboard', message: { key: 'settings.downgrade.clipboardOff', values: { from: '60' } } }]);
    expect(clipboardDowngrades(at(30), at(60))).toEqual([{ kind: 'clipboard', message: { key: 'settings.downgrade.clipboard', values: { from: '30', to: '60' } } }]);
  });

  it('lists nothing when clearing was off, stays the same or gets sooner', () => {
    for (const [from, to] of [[0, 0], [0, 30], [0, 60], [30, 30], [60, 60], [60, 30]] as const) {
      expect(clipboardDowngrades(at(from), at(to)), `${String(from)} -> ${String(to)}`).toEqual([]);
    }
  });
});

describe('sessionOnlyDowngrades (TM4 session-only endpoint stored in the browser)', () => {
  const before = { primary: { '84532': true }, secondary: { '84532': true } };
  const name = (id: string): string => (id === '84532' ? 'Base Sepolia' : id);
  it('lists a session-only endpoint the save would store, per slot, and says which chain', () => {
    const list = sessionOnlyDowngrades(before, { rpcUrls: { '84532': 'https://a.example' }, rpcUrlsSecondary: { '84532': 'https://b.example' } }, () => false, name);
    expect(list.map((d) => d.message)).toEqual([
      { key: 'settings.downgrade.sessionOnly', values: { chain: 'Base Sepolia' } },
      { key: 'settings.downgrade.sessionOnlySecondary', values: { chain: 'Base Sepolia' } },
    ]);
  });

  it('lists nothing while the tick stays, when the endpoint is removed, or for an endpoint that was never session-only', () => {
    expect(sessionOnlyDowngrades(before, { rpcUrls: { '84532': 'https://a.example' }, rpcUrlsSecondary: {} }, () => true, name)).toEqual([]);
    expect(sessionOnlyDowngrades(before, { rpcUrls: {}, rpcUrlsSecondary: { '84532': '' } }, () => false, name)).toEqual([]);
    expect(sessionOnlyDowngrades({ primary: {}, secondary: {} }, { rpcUrls: { '84532': 'https://a.example' }, rpcUrlsSecondary: {} }, () => false, name)).toEqual([]);
  });
});

describe('scanPrivacyDowngrades', () => {
  it('lists a private transport to Direct, the private-path requirement off, finer windows, shorter delays and cover off', () => {
    const after: ScanPrivacySettings = { ...PRIVATE, transport: 'direct', requireProxy: false, windowBlocks: 100, jitterMinMs: 0, jitterMaxMs: 800, endpoints: {} };
    const list = scanPrivacyDowngrades(PRIVATE, after, COVER, NO_COVER);
    expect(kinds(list)).toEqual(['transport', 'requireProxy', 'windows', 'jitter', 'matchCover']);
    expect(list[0]?.message).toEqual({ key: 'settings.scanPrivacy.downgrade.transport', values: { from: { key: 'settings.scanPrivacy.transportProxy' } } });
    expect(list[2]?.message).toEqual({ key: 'settings.scanPrivacy.downgrade.windows', values: { from: '1000', to: '100' } });
  });

  it('asks if any chain loses protection and names the range across selected chains', () => {
    const chains = [{ getLogsMaxRange: 500 }, { getLogsMaxRange: 1500 }];
    const before = { ...PRIVATE, windowBlocks: 5000 };
    expect(scanPrivacyDowngrades(before, { ...before, windowBlocks: 1500 }, COVER, COVER, chains)).toEqual([]);
    const list = scanPrivacyDowngrades(before, { ...before, windowBlocks: 800 }, COVER, COVER, chains);
    expect(list.map((d) => d.message)).toEqual([
      { key: 'settings.scanPrivacy.downgrade.windows', values: { from: '500–1500', to: '500–800' } },
    ]);
  });

  it('keeps the warning about exact RPC ranges without claiming that the indexer sees them', () => {
    const list = scanPrivacyDowngrades(PRIVATE, { ...PRIVATE, source: 'indexer', windowBlocks: 0 }, COVER, COVER);
    expect(list.map((d) => d.message)).toEqual([
      { key: 'settings.scanPrivacy.downgrade.windowsIndexer', values: { from: '1000' } },
    ]);
  });

  it('names Tor Browser as the transport given up and says when windows are turned off', () => {
    const tor: ScanPrivacySettings = { ...PRIVATE, transport: 'tor-browser', requireProxy: false };
    const list = scanPrivacyDowngrades(tor, { ...tor, transport: 'direct', windowBlocks: 0 }, NO_COVER, NO_COVER);
    expect(list.map((d) => d.message)).toEqual([
      { key: 'settings.scanPrivacy.downgrade.transport', values: { from: { key: 'settings.scanPrivacy.transportTor' } } },
      { key: 'settings.scanPrivacy.downgrade.windowsExact', values: { from: '1000' } },
    ]);
  });

  it('treats unreadable saved options as the strict fallback the scan uses', () => {
    expect(kinds(scanPrivacyDowngrades(UNREADABLE_SCAN_PRIVACY, { ...DEFAULT_SCAN_PRIVACY, requireProxy: false }, { matchCover: false, unreadable: true }, NO_COVER))).toEqual(['requireProxy', 'matchCover']);
  });

  it('lists nothing for stronger choices or the paranoid direction', () => {
    expect(scanPrivacyDowngrades({ ...DEFAULT_SCAN_PRIVACY, transport: 'direct', requireProxy: false, windowBlocks: 0 }, PRIVATE, NO_COVER, COVER)).toEqual([]);
    expect(scanPrivacyDowngrades(PRIVATE, { ...PRIVATE, windowBlocks: 2000, jitterMaxMs: 1000 }, COVER, COVER)).toEqual([]);
  });

  it('gives the same identity only to the same list of changes', () => {
    const a = scanPrivacyDowngrades(PRIVATE, { ...PRIVATE, requireProxy: false }, COVER, COVER);
    const b = scanPrivacyDowngrades(PRIVATE, { ...PRIVATE, requireProxy: false, windowBlocks: 10 }, COVER, COVER);
    expect(downgradeIdentity(a)).toBe(downgradeIdentity(scanPrivacyDowngrades(PRIVATE, { ...PRIVATE, requireProxy: false }, COVER, COVER)));
    expect(downgradeIdentity(a)).not.toBe(downgradeIdentity(b));
  });
});
