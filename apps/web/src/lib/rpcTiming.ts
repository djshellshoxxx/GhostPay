import { ChainAdapterError, fetchTransport, type RpcTransport } from '@ghostpay/chain-adapters';
import { browserStorage, loadScanPrivacy, privatePathForbidsDirect, TOR_RPC_BASE_DELAY_MS, TOR_RPC_RETRIES, TOR_RPC_TIMEOUT_MS } from './scanPrivacy';
import { settingsFromText, storedSettingsText, type Settings } from './settings';

const TOR_TIMING = Object.freeze({
  timeoutMs: TOR_RPC_TIMEOUT_MS,
  retries: TOR_RPC_RETRIES,
  baseDelayMs: TOR_RPC_BASE_DELAY_MS,
});

/** The same saved privacy choices checked by checkout, including any private-path requirement. */
export function savedRpcSelection() {
  const privacy = loadScanPrivacy(browserStorage());
  const settings = storedSettingsText();
  return {
    settings,
    readable: settings !== undefined && privacy.unreadable !== true,
    consent: JSON.stringify(privacy),
    secondaryBlocked: privatePathForbidsDirect(privacy),
    tor: privacy.unreadable !== true && privacy.transport === 'tor-browser',
  };
}

type Selection = ReturnType<typeof savedRpcSelection>;

export function sameRpcEndpoints(before: Settings, after: Settings): boolean {
  return JSON.stringify(before.rpcUrls) === JSON.stringify(after.rpcUrls) &&
    JSON.stringify(before.rpcUrlsSecondary) === JSON.stringify(after.rpcUrlsSecondary);
}

export function sameRpcSelection(before: Selection, after = savedRpcSelection()): boolean {
  if (before.consent !== after.consent) return false;
  if (before.settings === after.settings) return true;
  // Theme and other unrelated preferences can change without revoking a provider.
  if (before.settings === undefined || after.settings === undefined) return false;
  return sameRpcEndpoints(settingsFromText(before.settings), settingsFromText(after.settings));
}

/** Recheck before every adapter retry, even while another tab's storage event is still queued. */
export function settingsRpcOptions(selection: Selection, openSignal: AbortSignal) {
  const current = (): boolean => !openSignal.aborted && sameRpcSelection(selection);
  const transport: RpcTransport = {
    async send(url, body, init) {
      if (!current()) throw new ChainAdapterError('RPC_URL_REJECTED', 'Settings changed');
      const reply = await fetchTransport.send(url, body, init);
      if (!current()) {
        // Read results from the old route are obsolete. Retain the answer to a transaction that already left.
        // Match the non-retryable submission methods in chain-adapters/rpc.ts. The adapter wrote this body.
        const { method } = JSON.parse(body) as { method: string };
        if (!/^(?:eth|personal|wallet)_send/i.test(method)) throw new ChainAdapterError('RPC_URL_REJECTED', 'Settings changed');
      }
      return reply;
    },
  };
  // The scan proxy, endpoints and HTTP permissions never transfer to a Settings client.
  return { transport, openSignal, ...(selection.tor ? TOR_TIMING : {}) };
}
