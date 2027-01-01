// One scan to the head, and the proof that it is complete. The SDK reports a failed scan only as an event, and it takes
// a log answer that is too short for a complete one. So a scan counts only when every rule of `attempt` holds.
import { RuntimeError } from './protocol.mjs';

export const SCAN_ATTEMPTS = 3;
/** Longer than the 250 ms for which ethers shares the result of an identical request, also a failed one. */
const RETRY_MS = 300;
const CHECKPOINT_MS = 25;
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });

/**
 * @typedef {object} ScanSdk What a scan needs from the SDK.
 * @property {() => Promise<void>} refresh reads new blocks and decrypts them for the wallet
 * @property {() => Promise<void>} rescan forgets all blocks and notes, then reads them again
 * @property {() => Promise<void>} idle resolves when no scan runs
 * @property {(h: null | {onProgress: (fraction: number) => void, onIncomplete: () => void}) => void} listen
 * @property {() => Promise<number|null>} lastSyncedBlock
 * @property {() => Promise<void>} forgetCursor the next refresh starts at the last stored leaf, not at the last block
 * @property {() => Promise<boolean>} caughtUp whether the wallet has read every stored leaf
 * @property {(block: number) => Promise<'equal'|'leaves'|'spent'>} compare stored data against the contract at a block
 */

/**
 * On success `store` keeps `{scannedTo, scannedAt}`. Only this record says that a scan was complete. The block of the SDK
 * does not: it also moves on after a short log answer. `{rescan: true}` stands there from the start of a rescan to its end.
 * @param {{headBlock: () => Promise<number>, sdk: ScanSdk, store: {flush: () => Promise<void>, failed: () => string|null, getMeta: () => object, setMeta: (m: object) => Promise<void>}, retryMs?: number, checkpointMs?: number}} o
 * @returns {(o?: {onProgress?: (fraction: number) => void, onBlock?: (block: number) => void}) => Promise<number>}
 */
export function createScan({ headBlock, sdk, store, retryMs = RETRY_MS, checkpointMs = CHECKPOINT_MS }) {
  return async function scan({ onProgress, onBlock } = {}) {
    const head = await headBlock();
    /** Highest block that was reported. The result must not be below it. */
    let reported = -1;
    let rescan = store.getMeta().rescan === true;

    async function attempt() {
      let incomplete = false;
      let running = true;
      sdk.listen({ onProgress: (f) => onProgress?.(f), onIncomplete: () => { incomplete = true; } });
      const watch = (async () => {
        while (running && onBlock !== undefined) {
          const b = await sdk.lastSyncedBlock();
          if (b !== null && b > reported) {
            await store.flush(); // report only what is on disk
            if (store.failed() !== null) return;
            reported = b;
            onBlock(b);
          }
          await pause(checkpointMs);
        }
      })();
      watch.catch(() => {}); // an error is heard below, when the SDK call has ended
      try {
        await (rescan ? sdk.rescan() : sdk.refresh());
        await sdk.idle();
      } finally {
        running = false;
        sdk.listen(null);
        await watch;
      }
      await store.flush();
      if (incomplete || store.failed() !== null) return null;
      const last = await sdk.lastSyncedBlock();
      if (last === null || last < head || last < reported || !await sdk.caughtUp()) return null;
      const verdict = await sdk.compare(last);
      if (verdict === 'equal') return last;
      rescan ||= verdict === 'spent';
      return null;
    }

    for (let i = 0; i < SCAN_ATTEMPTS; i++) {
      if (i > 0) await pause(retryMs);
      await sdk.idle();
      if (rescan) await store.setMeta({ rescan: true }); // it deletes what the record stands for
      const last = await attempt().catch(() => null);
      if (last !== null) {
        await store.setMeta({ scannedTo: last, scannedAt: Math.floor(Date.now() / 1000) });
        onProgress?.(1);
        onBlock?.(last);
        return last;
      }
      // A missing log can be in a block that the SDK takes for done. It would never ask for that block again.
      if (!rescan) await sdk.forgetCursor().catch(() => {});
    }
    throw new RuntimeError('sync-incomplete');
  };
}
