#!/usr/bin/env node
import { alignedStart, parseConfig } from './config.js';
import { Indexer } from './ingest.js';
import { JsonRpcChainReader, createTorChainReader } from './rpc.js';
import { createLogsServer, listenLogsServer } from './server.js';
import { LogStore } from './store.js';

// Thin process wrapper. It prints fixed status lines only: no request lines, client addresses, query values or RPC URL.
const say = (line: string): void => {
  process.stderr.write(`light-indexer: ${line}\n`);
};

async function main(): Promise<void> {
  const c = parseConfig(process.env);
  const store = LogStore.open(c.dbPath, { chainId: c.chainId, announcer: c.announcer, indexedFrom: alignedStart(c.startBlock, c.alignBlocks) });
  const reader = c.tor?.enabled === true ? await createTorChainReader(c.rpcUrl, c.tor) : new JsonRpcChainReader({ url: c.rpcUrl });
  const indexer = new Indexer({ store, reader, chainId: c.chainId, announcer: c.announcer, confirmations: c.confirmations, maxReorgDepth: c.maxReorgDepth });
  await indexer.verifyChain();
  const torInbound = c.listenUnix !== undefined || c.allowedOrigins.some((o) => o.toLowerCase().includes('.onion'));
  const { server } = createLogsServer({
    store,
    chainId: c.chainId,
    announcer: c.announcer,
    alignBlocks: c.alignBlocks,
    maxWindowBlocks: c.maxWindowBlocks,
    maxPageSize: c.maxPageSize,
    maxResponseBytes: c.maxResponseBytes,
    allowedOrigins: c.allowedOrigins,
    torInbound,
  });
  const stop = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => stop.abort());
  const bound = await listenLogsServer(server, c.listenUnix === undefined ? { host: c.host, port: c.port } : { unix: c.listenUnix });
  const listenLabel = c.listenUnix === undefined ? `${c.host}:${String(c.port)}` : `unix:${c.listenUnix}`;
  say(`serving chain ${String(c.chainId)} on ${listenLabel} (testnet reference service, unaudited)`);
  await indexer.run({ intervalMs: c.pollMs, signal: stop.signal, onError: (e) => say(`sync error: ${e instanceof Error ? e.name : 'unknown'}`) });
  if (store.halted) say('halted: reorg deeper than the configured limit; rebuild the store');
  await bound.close();
  store.close();
}

main().catch((e: unknown) => {
  say(`fatal: ${e instanceof Error ? e.message : 'unknown error'}`);
  process.exitCode = 1;
});
