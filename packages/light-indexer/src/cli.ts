#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { alignedStart, parseConfig } from './config.js';
import { Indexer } from './ingest.js';
import { JsonRpcChainReader } from './rpc.js';
import { createLogsServer } from './server.js';
import { LogStore } from './store.js';

// Thin process wrapper. It prints fixed status lines only: no request lines, client addresses, query values or RPC URL.
const defaultSay = (line: string): void => {
  process.stderr.write(`light-indexer: ${line}\n`);
};

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

export interface CliHooks {
  readonly signal?: AbortSignal;
  readonly say?: (line: string) => void;
  readonly onListening?: (address: AddressInfo) => void;
}

export async function runCli(
  env: Readonly<Record<string, string | undefined>> = process.env,
  hooks: CliHooks = {},
): Promise<void> {
  const say = hooks.say ?? defaultSay;
  const c = parseConfig(env);
  const store = LogStore.open(c.dbPath, {
    chainId: c.chainId,
    announcer: c.announcer,
    indexedFrom: alignedStart(c.startBlock, c.alignBlocks),
  });
  let serverClosed = true;
  let server: ReturnType<typeof createLogsServer>['server'] | undefined;
  try {
    const reader = new JsonRpcChainReader({ url: c.rpcUrl });
    const indexer = new Indexer({
      store,
      reader,
      chainId: c.chainId,
      announcer: c.announcer,
      confirmations: c.confirmations,
      maxReorgDepth: c.maxReorgDepth,
    });
    await indexer.verifyChain(hooks.signal);
    const created = createLogsServer({
      store,
      chainId: c.chainId,
      announcer: c.announcer,
      alignBlocks: c.alignBlocks,
      maxWindowBlocks: c.maxWindowBlocks,
      maxPageSize: c.maxPageSize,
      maxResponseBytes: c.maxResponseBytes,
      allowedOrigins: c.allowedOrigins,
    });
    server = created.server;
    const ownedStop = hooks.signal === undefined ? new AbortController() : undefined;
    const stopSignal = hooks.signal ?? ownedStop!.signal;
    const onSig = (): void => ownedStop?.abort();
    if (ownedStop) {
      for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, onSig);
    }
    try {
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(c.port, c.host, () => {
          server!.off('error', reject);
          serverClosed = false;
          resolve();
        });
      });
      const addr = server.address();
      if (addr !== null && typeof addr === 'object') {
        hooks.onListening?.(addr);
        say(`serving chain ${String(c.chainId)} on ${c.host}:${String(addr.port)} (testnet reference service, unaudited)`);
      } else {
        say(`serving chain ${String(c.chainId)} on ${c.host}:${String(c.port)} (testnet reference service, unaudited)`);
      }
      await indexer.run({
        intervalMs: c.pollMs,
        signal: stopSignal,
        onError: (e) => say(`sync error: ${e instanceof Error ? e.name : 'unknown'}`),
      });
      if (store.halted) {
        say('halted: reorg deeper than the configured limit; rebuild the store');
        process.exitCode = 1;
        await waitForAbort(stopSignal);
      }
    } finally {
      if (ownedStop) {
        for (const sig of ['SIGINT', 'SIGTERM'] as const) process.off(sig, onSig);
      }
    }
  } finally {
    if (server !== undefined && !serverClosed) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    store.close();
  }
}

function isMainEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  runCli().catch((e: unknown) => {
    defaultSay(`fatal: ${e instanceof Error ? e.message : 'unknown error'}`);
    process.exitCode = 1;
  });
}
