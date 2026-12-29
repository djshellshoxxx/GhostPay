import { describe, expect, it } from 'vitest';
import { displayMessage } from './errors';
import { DEFAULT_SCAN_PRIVACY, describeScanDisclosure, describeScanDisclosureMessages } from './scanPrivacy';

describe('optional scan provider disclosures', () => {
  const privacy = { ...DEFAULT_SCAN_PRIVACY, source: 'indexer' as const };

  it.each([
    { hasSecondary: false, hasIndexer: false },
    { hasSecondary: false, hasIndexer: true },
    { hasSecondary: true, hasIndexer: true },
  ])('keeps message data and source English aligned for %o', (options) => {
    const messages = describeScanDisclosureMessages(privacy, options)
      .map((row) => ({ party: displayMessage(row.party), learns: displayMessage(row.learns) }));
    const english = describeScanDisclosure(privacy, options);
    expect(messages).toEqual(english);
    const roles = messages.map((row) => row.party);
    expect(roles.includes('Second RPC')).toBe(options.hasSecondary);
    expect(roles.includes('Indexer operator')).toBe(options.hasIndexer);
    expect(roles).toEqual(expect.arrayContaining(['Scan RPC', 'Settings RPC (Sweep)', 'Your wallet (extension or app)', 'Everyone']));
    expect(messages.find((row) => row.party === 'Scan RPC')?.learns).toContain('your IP address');
  });

  it('keeps the general indexer warning by default without inventing one for RPC scans', () => {
    const options = { hasSecondary: false, hasIndexer: true };
    expect(describeScanDisclosure(privacy, { hasSecondary: false }).map((row) => row.party)).toContain('Indexer operator');
    expect(describeScanDisclosure(DEFAULT_SCAN_PRIVACY, options).map((row) => row.party)).not.toContain('Indexer operator');
  });
});
