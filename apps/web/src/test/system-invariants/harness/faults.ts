/**
 * Deterministic storage, IndexedDB, vault, wallet, and RPC fault injectors.
 * Never touches real networks, real RPCs, or production code.
 */

import type { Hex, RpcClient } from '@ghostpay/chain-adapters';
import type { AttemptStorage, LegacyAttemptStorage } from '../../../lib/duplicateAttemptJournal';
import type { KeyVaultStore } from '../../../lib/keyVault';
import { VaultChangedError } from '../../../lib/keyVault';
import type { Eip1193Provider } from '../../../lib/wallet';
import { createDeferred, type Deferred } from './scheduler';

export type SyntheticBlock = NonNullable<Awaited<ReturnType<RpcClient['getBlock']>>>;

export type StorageFaultMode =
  | 'none'
  | 'throw_on_read'
  | 'throw_on_write'
  | 'quota_exceeded'
  | 'readback_mismatch'
  | 'corrupt_json'
  | 'non_string_return';

export interface FaultableStorage extends LegacyAttemptStorage {
  readonly backing: Map<string, string>;
  setFault(mode: StorageFaultMode, failOnCall?: number): void;
  readonly readCount: () => number;
  readonly writeCount: () => number;
}

export function createFaultableStorage(initial?: ReadonlyMap<string, string>): FaultableStorage {
  const backing = new Map<string, string>(initial);
  let mode: StorageFaultMode = 'none';
  let targetCall: number | undefined;
  let reads = 0;
  let writes = 0;

  const shouldFail = (callNum: number): boolean => targetCall === undefined || callNum === targetCall;

  return {
    backing,
    setFault: (nextMode: StorageFaultMode, failOnCall?: number) => {
      mode = nextMode;
      targetCall = failOnCall;
    },
    readCount: () => reads,
    writeCount: () => writes,
    getItem: (key: string): string | null => {
      reads++;
      if (shouldFail(reads)) {
        if (mode === 'throw_on_read') throw new DOMException('storage read blocked', 'SecurityError');
        if (mode === 'corrupt_json') return '{corrupt-json';
        if (mode === 'non_string_return') return 12345 as unknown as string;
      }
      return backing.get(key) ?? null;
    },
    setItem: (key: string, value: string): void => {
      writes++;
      if (shouldFail(writes)) {
        if (mode === 'throw_on_write') throw new DOMException('storage write blocked', 'SecurityError');
        if (mode === 'quota_exceeded') throw new DOMException('quota exceeded', 'QuotaExceededError');
        if (mode === 'readback_mismatch') {
          backing.set(key, `${value} `);
          return;
        }
      }
      backing.set(key, value);
    },
    removeItem: (key: string): void => {
      writes++;
      if (shouldFail(writes) && (mode === 'throw_on_write' || mode === 'quota_exceeded')) {
        throw new DOMException('storage remove blocked', 'SecurityError');
      }
      backing.delete(key);
    },
  };
}

/**
 * Controllable async KeyVaultStore allowing deferred reads/writes/deletes so
 * tests can interleave session locks, tab switches, or cross-tab deletions at
 * exact await points.
 */
export interface DeferredKeyVaultStore extends KeyVaultStore {
  ciphertext: string | undefined;
  failNextGet?: Error | undefined;
  failNextPut?: Error | undefined;
  failNextDelete?: Error | undefined;
  holdNextGet(): Deferred<void>;
  holdNextPut(): Deferred<void>;
  holdNextDelete(): Deferred<void>;
}

export function createDeferredKeyVaultStore(initial?: string): DeferredKeyVaultStore {
  let getGate: Deferred<void> | undefined;
  let putGate: Deferred<void> | undefined;
  let deleteGate: Deferred<void> | undefined;

  const store: DeferredKeyVaultStore = {
    ciphertext: initial,
    holdNextGet: () => {
      getGate = createDeferred<void>();
      return getGate;
    },
    holdNextPut: () => {
      putGate = createDeferred<void>();
      return putGate;
    },
    holdNextDelete: () => {
      deleteGate = createDeferred<void>();
      return deleteGate;
    },
    async get(): Promise<string | undefined> {
      const gate = getGate;
      getGate = undefined;
      if (gate !== undefined) await gate.promise;
      if (store.failNextGet !== undefined) {
        const err = store.failNextGet;
        store.failNextGet = undefined;
        throw err;
      }
      return store.ciphertext;
    },
    async putIfEmpty(ciphertext: string, stillCurrent: () => void): Promise<void> {
      stillCurrent();
      const gate = putGate;
      putGate = undefined;
      if (gate !== undefined) await gate.promise;
      if (store.failNextPut !== undefined) {
        const err = store.failNextPut;
        store.failNextPut = undefined;
        throw err;
      }
      stillCurrent();
      if (store.ciphertext !== undefined) throw new Error('ConstraintError: vault already exists');
      store.ciphertext = ciphertext;
    },
    async delete(expected: string, stillCurrent: () => void): Promise<void> {
      stillCurrent();
      const gate = deleteGate;
      deleteGate = undefined;
      if (gate !== undefined) await gate.promise;
      if (store.failNextDelete !== undefined) {
        const err = store.failNextDelete;
        store.failNextDelete = undefined;
        throw err;
      }
      stillCurrent();
      if (store.ciphertext !== expected) throw new VaultChangedError();
      store.ciphertext = undefined;
    },
  };
  return store;
}

export interface ControllableWalletProvider extends Eip1193Provider {
  readonly calls: { readonly method: string; readonly params: unknown }[];
  account: string;
  chainId: number;
  lieAboutAccounts: boolean;
  lieAboutChain: boolean;
  emitEvent(event: 'accountsChanged' | 'chainChanged' | 'disconnect', payload: unknown): void;
  deferNextSend(): Deferred<string>;
  deferNextSignTypedData(): Deferred<string>;
  setNextSendError(err: unknown): void;
  readonly sendCount: () => number;
}

export function createControllableWallet(
  account = '0x5555555555555555555555555555555555555555',
  chainId = 84532,
): ControllableWalletProvider {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let nextSendDeferred: Deferred<string> | undefined;
  let nextSignDeferred: Deferred<string> | undefined;
  let nextSendError: unknown;
  let sends = 0;

  const provider: ControllableWalletProvider = {
    calls: [],
    account,
    chainId,
    lieAboutAccounts: false,
    lieAboutChain: false,
    sendCount: () => sends,
    deferNextSend: () => {
      nextSendDeferred = createDeferred<string>();
      return nextSendDeferred;
    },
    deferNextSignTypedData: () => {
      nextSignDeferred = createDeferred<string>();
      return nextSignDeferred;
    },
    setNextSendError: (err: unknown) => {
      nextSendError = err;
    },
    on(event: string, listener: (...args: unknown[]) => void): void {
      const set = listeners.get(event) ?? new Set();
      set.add(listener);
      listeners.set(event, set);
    },
    removeListener(event: string, listener: (...args: unknown[]) => void): void {
      listeners.get(event)?.delete(listener);
    },
    emitEvent(event, payload): void {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(payload);
    },
    request(args: { readonly method: string; readonly params?: readonly unknown[] | object }): Promise<unknown> {
      provider.calls.push({ method: args.method, params: args.params });
      switch (args.method) {
        case 'eth_requestAccounts':
          return Promise.resolve([provider.account]);
        case 'eth_accounts':
          return Promise.resolve([
            provider.lieAboutAccounts ? '0x6666666666666666666666666666666666666666' : provider.account,
          ]);
        case 'eth_chainId':
          return Promise.resolve(`0x${provider.chainId.toString(16)}`);
        case 'net_version':
          return Promise.resolve(provider.lieAboutChain ? '1' : String(provider.chainId));
        case 'eth_sendTransaction': {
          sends++;
          if (nextSendError !== undefined) {
            const err = nextSendError;
            nextSendError = undefined;
            return Promise.reject(err instanceof Error ? err : new Error(typeof err === 'string' ? err : 'wallet send error'));
          }
          if (nextSendDeferred !== undefined) {
            const d = nextSendDeferred;
            nextSendDeferred = undefined;
            return d.promise;
          }
          const hexCounter = sends.toString(16).padStart(64, '0');
          return Promise.resolve(`0x${hexCounter}`);
        }
        case 'eth_signTypedData_v4': {
          if (nextSignDeferred !== undefined) {
            const d = nextSignDeferred;
            nextSignDeferred = undefined;
            return d.promise;
          }
          return Promise.resolve(`0x${'1'.repeat(130)}`);
        }
        default:
          return Promise.reject(new Error(`Unexpected wallet method: ${args.method}`));
      }
    },
  };
  return provider;
}

export interface SyntheticChainState {
  chainId: number;
  headBlock: bigint;
  blocks: Map<bigint, SyntheticBlock>;
  txs: Map<string, Record<string, unknown>>;
  receipts: Map<string, Record<string, unknown>>;
  nonces: Map<string, bigint>;
  code: Map<string, Hex>;
  gasPriceWei: bigint;
  failMethods: Set<string>;
  timeoutMethods: Set<string>;
}

const strParam = (value: unknown): string => (typeof value === 'string' ? value.toLowerCase() : '');

export function createSyntheticRpc(initial?: Partial<SyntheticChainState>): {
  readonly rpc: RpcClient;
  readonly state: SyntheticChainState;
  readonly calls: { readonly method: string; readonly params: readonly unknown[] }[];
  reorgBlock(height: bigint, newHash: Hex): void;
} {
  const defaultHash = (n: bigint): Hex => `0x${n.toString(16).padStart(64, '0')}`;
  const state: SyntheticChainState = {
    chainId: initial?.chainId ?? 84532,
    headBlock: initial?.headBlock ?? 500n,
    blocks: initial?.blocks ?? new Map<bigint, SyntheticBlock>(),
    txs: initial?.txs ?? new Map<string, Record<string, unknown>>(),
    receipts: initial?.receipts ?? new Map<string, Record<string, unknown>>(),
    nonces: initial?.nonces ?? new Map<string, bigint>(),
    code: initial?.code ?? new Map<string, Hex>(),
    gasPriceWei: initial?.gasPriceWei ?? 1_000_000_000n,
    failMethods: initial?.failMethods ?? new Set<string>(),
    timeoutMethods: initial?.timeoutMethods ?? new Set<string>(),
  };
  const calls: { readonly method: string; readonly params: readonly unknown[] }[] = [];

  const blockAt = (n: bigint): SyntheticBlock | null => {
    if (n > state.headBlock || n < 0n) return null;
    const explicit = state.blocks.get(n);
    if (explicit !== undefined) return explicit;
    return {
      number: n,
      hash: defaultHash(n),
      parentHash: n > 0n ? defaultHash(n - 1n) : defaultHash(0n),
      timestamp: 1_750_000_000n + n * 2n,
    };
  };

  const rpc: RpcClient = {
    get chainId(): number {
      return state.chainId;
    },
    async blockNumber(): Promise<bigint> {
      calls.push({ method: 'eth_blockNumber', params: [] });
      if (state.failMethods.has('eth_blockNumber')) throw new Error('RPC network error');
      if (state.timeoutMethods.has('eth_blockNumber')) throw new DOMException('timeout', 'TimeoutError');
      return Promise.resolve(state.headBlock);
    },
    async getBlock(n: bigint): Promise<SyntheticBlock | null> {
      calls.push({ method: 'eth_getBlockByNumber', params: [n] });
      if (state.failMethods.has('eth_getBlockByNumber')) throw new Error('RPC network error');
      return Promise.resolve(blockAt(n));
    },
    getLogs(): Promise<never[]> {
      calls.push({ method: 'eth_getLogs', params: [] });
      if (state.failMethods.has('eth_getLogs')) return Promise.reject(new Error('RPC getLogs failed'));
      return Promise.resolve([]);
    },
    async request(method: string, params: readonly unknown[] = []): Promise<unknown> {
      calls.push({ method, params });
      if (state.failMethods.has(method)) throw new Error(`RPC ${method} failed`);
      if (state.timeoutMethods.has(method)) throw new DOMException(`RPC ${method} timed out`, 'TimeoutError');
      switch (method) {
        case 'eth_chainId':
          return Promise.resolve(`0x${state.chainId.toString(16)}`);
        case 'eth_gasPrice':
          return Promise.resolve(`0x${state.gasPriceWei.toString(16)}`);
        case 'eth_getTransactionByHash': {
          const hash = strParam(params[0]);
          return Promise.resolve(state.txs.get(hash) ?? null);
        }
        case 'eth_getTransactionReceipt': {
          const hash = strParam(params[0]);
          return Promise.resolve(state.receipts.get(hash) ?? null);
        }
        case 'eth_getTransactionCount': {
          const addr = strParam(params[0]);
          const nonce = state.nonces.get(addr) ?? 0n;
          return Promise.resolve(`0x${nonce.toString(16)}`);
        }
        case 'eth_getCode': {
          const addr = strParam(params[0]);
          return Promise.resolve(state.code.get(addr) ?? '0x');
        }
        case 'eth_call':
          return Promise.resolve(`0x${'0'.repeat(62)}10`);
        default:
          return Promise.resolve(null);
      }
    },
  };

  return {
    rpc,
    state,
    calls,
    reorgBlock: (height: bigint, newHash: Hex) => {
      const prev = blockAt(height);
      state.blocks.set(height, {
        number: height,
        hash: newHash,
        parentHash: prev?.parentHash ?? defaultHash(height > 0n ? height - 1n : 0n),
        timestamp: prev?.timestamp ?? 1_750_000_000n + height * 2n,
      });
    },
  };
}

/** Convenience wrapper creating a minimal AttemptStorage backed by a plain Map. */
export function mapAttemptStorage(backing = new Map<string, string>()): AttemptStorage & { readonly backing: Map<string, string> } {
  return {
    backing,
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => {
      backing.set(k, v);
    },
  };
}
