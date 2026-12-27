import type { MessageDescriptor } from './errors';
import { scanWindowRange, type ScanPrivacySettings, type ScanWindowChain } from './scanPrivacy';
import type { ScanLaneSettings } from './scanSpam';
import type { RpcSlot, Settings } from './settings';

/**
 * Shared-core "qualified privacy settings with no silent downgrades": the changes a direct Settings save would make that
 * lower an existing protection. Each entry says what changes, in words the confirmation shows before anything is saved.
 * Pure: the caller decides when to ask and what Cancel puts back. Stronger and cosmetic changes are never listed.
 *
 * The import path keeps its own check (settingsExchange.weakensPreferences); preferenceDowngrades covers the same
 * preference conditions so a direct edit is never easier than an import (pinned in privacyDowngrade.test.ts).
 */
export type Downgrade =
  | { readonly kind: 'sessionOnly'; readonly slot: RpcSlot; readonly chainId: string; readonly message: MessageDescriptor }
  | { readonly kind: 'lock' | 'autoClear' | 'delays' | 'clipboard'; readonly message: MessageDescriptor }
  | { readonly kind: 'transport' | 'requireProxy' | 'windows' | 'jitter' | 'matchCover'; readonly message: MessageDescriptor };

type Prefs = Pick<Settings, 'lockTimeoutMin' | 'autoClearFragment' | 'delayMinSec' | 'delayMaxSec'>;

/** Idle lock, invoice-key clearing and submission delays: the preferences whose weakening an import also confirms. */
export function preferenceDowngrades(before: Prefs, after: Prefs): Downgrade[] {
  const out: Downgrade[] = [];
  if (after.lockTimeoutMin > before.lockTimeoutMin) {
    out.push({ kind: 'lock', message: { key: 'settings.downgrade.lock', values: { from: String(before.lockTimeoutMin), to: String(after.lockTimeoutMin) } } });
  }
  if (before.autoClearFragment && !after.autoClearFragment) out.push({ kind: 'autoClear', message: { key: 'settings.downgrade.autoClear' } });
  if (after.delayMinSec < before.delayMinSec || after.delayMaxSec < before.delayMaxSec) {
    out.push({
      kind: 'delays',
      message: { key: 'settings.downgrade.delays', values: { fromMin: String(before.delayMinSec), fromMax: String(before.delayMaxSec), toMin: String(after.delayMinSec), toMax: String(after.delayMaxSec) } },
    });
  }
  return out;
}

/**
 * Clearing of copied invoice links and other sensitive copies: turning it off, or waiting longer before clearing, leaves
 * the copy in the system clipboard longer. Direct edits only: the settings exchange never carries this preference.
 */
export function clipboardDowngrades(
  before: Pick<Settings, 'invoiceLinkClipboardDelaySec'>,
  after: Pick<Settings, 'invoiceLinkClipboardDelaySec'>,
): Downgrade[] {
  const from = before.invoiceLinkClipboardDelaySec;
  const to = after.invoiceLinkClipboardDelaySec;
  if (from === 0 || (to !== 0 && to <= from)) return [];
  return [{
    kind: 'clipboard',
    message: to === 0
      ? { key: 'settings.downgrade.clipboardOff', values: { from: String(from) } }
      : { key: 'settings.downgrade.clipboard', values: { from: String(from), to: String(to) } },
  }];
}

/**
 * Endpoints kept for this tab session only (TM4) that the save would store in this browser instead: the chain had a
 * session-only endpoint and the save keeps an endpoint for it without the session-only tick. Removing the endpoint is
 * not a downgrade (nothing is stored).
 */
export function sessionOnlyDowngrades(
  before: { readonly primary: Readonly<Record<string, boolean>>; readonly secondary: Readonly<Record<string, boolean>> },
  after: { readonly rpcUrls: Readonly<Record<string, string>>; readonly rpcUrlsSecondary: Readonly<Record<string, string>> },
  ticked: (slot: RpcSlot, chainId: string) => boolean,
  chainName: (chainId: string) => string,
): Downgrade[] {
  const out: Downgrade[] = [];
  for (const slot of ['primary', 'secondary'] as const) {
    const was = before[slot];
    const now = slot === 'primary' ? after.rpcUrls : after.rpcUrlsSecondary;
    for (const chainId of Object.keys(was).sort()) {
      if (was[chainId] !== true) continue;
      const url = now[chainId];
      if (url === undefined || url === '' || ticked(slot, chainId)) continue;
      out.push({
        kind: 'sessionOnly', slot, chainId,
        message: { key: slot === 'primary' ? 'settings.downgrade.sessionOnly' : 'settings.downgrade.sessionOnlySecondary', values: { chain: chainName(chainId) } },
      });
    }
  }
  return out;
}

const PRIVATE_TRANSPORT_LABEL: Record<Exclude<ScanPrivacySettings['transport'], 'direct'>, MessageDescriptor> = {
  'tor-browser': { key: 'settings.scanPrivacy.transportTor' },
  'local-proxy': { key: 'settings.scanPrivacy.transportProxy' },
};

/**
 * Scan privacy and cover options the scan-privacy save would lower: a private transport to Direct, the private-path
 * requirement off, finer announcement windows, shorter request delays, cover lookups off. Turning the privacy-set
 * transfer estimate off is not listed: it only removes requests.
 * Unreadable saved settings count as the strict fallback the scan uses for them (private path required).
 */
export function scanPrivacyDowngrades(
  before: ScanPrivacySettings,
  after: ScanPrivacySettings,
  lanesBefore: Pick<ScanLaneSettings, 'matchCover' | 'unreadable'>,
  lanesAfter: Pick<ScanLaneSettings, 'matchCover'>,
  chains?: readonly ScanWindowChain[],
): Downgrade[] {
  const out: Downgrade[] = [];
  if (before.transport !== 'direct' && after.transport === 'direct') {
    out.push({ kind: 'transport', message: { key: 'settings.scanPrivacy.downgrade.transport', values: { from: PRIVATE_TRANSPORT_LABEL[before.transport] } } });
  }
  if ((before.requireProxy || before.unreadable === true) && !after.requireProxy) {
    out.push({ kind: 'requireProxy', message: { key: 'settings.scanPrivacy.downgrade.requireProxy' } });
  }
  // A smaller preference matters only if at least one chain actually requests smaller windows.
  const from = scanWindowRange(before.windowBlocks, chains);
  const to = scanWindowRange(after.windowBlocks, chains);
  if (to.max < from.max) {
    // i18n-use: settings.scanPrivacy.downgrade.windowsIndexer settings.scanPrivacy.downgrade.windowsExact settings.scanPrivacy.downgrade.windows
    const off = after.source === 'indexer' ? 'settings.scanPrivacy.downgrade.windowsIndexer' : 'settings.scanPrivacy.downgrade.windowsExact';
    out.push({
      kind: 'windows',
      message: to.max === 0
        ? { key: off, values: { from: from.label } }
        : { key: 'settings.scanPrivacy.downgrade.windows', values: { from: from.label, to: to.label } },
    });
  }
  if (after.jitterMinMs < before.jitterMinMs || after.jitterMaxMs < before.jitterMaxMs) {
    out.push({
      kind: 'jitter',
      message: { key: 'settings.scanPrivacy.downgrade.jitter', values: { fromMin: String(before.jitterMinMs), fromMax: String(before.jitterMaxMs), toMin: String(after.jitterMinMs), toMax: String(after.jitterMaxMs) } },
    });
  }
  // Unreadable lane settings may hold a cover opt-in; the scan blocks on them, so a save that leaves cover off is asked.
  if ((lanesBefore.matchCover || lanesBefore.unreadable === true) && !lanesAfter.matchCover) {
    out.push({ kind: 'matchCover', message: { key: 'settings.scanLanes.downgrade.matchCover' } });
  }
  return out;
}

/** A stable identity for a list of downgrades, so a confirmation only covers exactly the changes it showed. */
export function downgradeIdentity(list: readonly Downgrade[]): string {
  return JSON.stringify(list.map((d) => d.message));
}
