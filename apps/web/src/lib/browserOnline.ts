import { useSyncExternalStore } from 'react';

/** Treat a denied read as offline. A positive signal does not establish network reachability. */
export function browserOnline(): boolean {
  try { return navigator.onLine !== false; }
  catch { return false; }
}

// A suspended page may have missed the network event. Re-read the local signal on return.
const windowEvents = ['online', 'offline', 'pageshow', 'focus'];
const documentEvents = ['visibilitychange', 'resume'];

export function subscribeBrowserOnline(listener: (event: Event) => void): () => void {
  for (const event of windowEvents) window.addEventListener(event, listener);
  for (const event of documentEvents) document.addEventListener(event, listener);
  return () => {
    for (const event of windowEvents) window.removeEventListener(event, listener);
    for (const event of documentEvents) document.removeEventListener(event, listener);
  };
}

export const useBrowserOnline = (): boolean => useSyncExternalStore(subscribeBrowserOnline, browserOnline);
