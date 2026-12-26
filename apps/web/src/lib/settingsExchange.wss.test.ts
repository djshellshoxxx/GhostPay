import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, sanitizeSettings, type Settings } from './settings';
import {
  buildSettingsExport,
  exportSectionAvailable,
  exportSettingsExchange,
  withheldFromExport,
} from './settingsExchange';

const CHAINS = [84532, 11155111];
const PREFS = {
  delayMinSec: DEFAULT_SETTINGS.delayMinSec,
  delayMaxSec: DEFAULT_SETTINGS.delayMaxSec,
  lockTimeoutMin: DEFAULT_SETTINGS.lockTimeoutMin,
  theme: DEFAULT_SETTINGS.theme,
  autoClearFragment: DEFAULT_SETTINGS.autoClearFragment,
};

describe('settings exchange: legacy wss:// RPC withholding', () => {
  it('withholds a legacy wss:// secondary RPC retained on load instead of failing exportSettingsExchange()', () => {
    const loaded = sanitizeSettings({ rpcUrlsSecondary: { '84532': 'wss://legacy-secondary.example/ws' } });
    expect(loaded.rpcUrlsSecondary).toEqual({ '84532': 'wss://legacy-secondary.example/ws' });
    expect(withheldFromExport(loaded, 'rpcUrlsSecondary', CHAINS)).toEqual(['84532']);
    expect(exportSectionAvailable(loaded, 'rpcUrlsSecondary', CHAINS)).toBe(false);
    expect(buildSettingsExport(loaded, ['preferences', 'rpcUrlsSecondary'], CHAINS)).toEqual({ preferences: PREFS });
    expect(() => exportSettingsExchange(loaded, ['preferences', 'rpcUrlsSecondary'], CHAINS)).not.toThrow();
  });

  it('withholds only wss:// entries when mixed with valid https:// secondary RPC entries', () => {
    const mixed: Settings = {
      ...DEFAULT_SETTINGS,
      rpcUrlsSecondary: {
        '84532': 'wss://legacy-secondary.example/ws',
        '11155111': 'https://sep-secondary.example/',
      },
    };
    expect(withheldFromExport(mixed, 'rpcUrlsSecondary', CHAINS)).toEqual(['84532']);
    expect(exportSectionAvailable(mixed, 'rpcUrlsSecondary', CHAINS)).toBe(true);
    expect(buildSettingsExport(mixed, ['rpcUrlsSecondary'], CHAINS)).toEqual({
      rpcUrlsSecondary: { '11155111': 'https://sep-secondary.example/' },
    });
    const text = exportSettingsExchange(mixed, ['rpcUrlsSecondary'], CHAINS);
    expect(JSON.parse(text)).toMatchObject({
      v: 2,
      settings: { rpcUrlsSecondary: { '11155111': 'https://sep-secondary.example/' } },
    });
  });
});
