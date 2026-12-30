// Entry of the runtime worker. The guards must be the first import.
import { guards } from './guards-install.mjs';
import { selfCheck } from './guards.mjs';
import { ENGINE_LOCK } from './names.mjs';
import { createDispatcher } from './dispatcher.mjs';
import { RuntimeError } from './protocol.mjs';
import { createArtifactSource } from './artifacts.mjs';
import { deleteStore, openStore } from './store.mjs';
import { createRpc } from './rpc.mjs';
import { checkChain, deriveAddress, startEngine } from './engine.mjs';
import { createEngineOps } from './engine-port.mjs';

/** A worker that is stopped in a proof holds the lock for about 2 s more, for example after a reload of the page. */
const LOCK_WAIT_MS = 6000;

/** Holds the engine lock until the worker ends. The browser frees it when the worker is gone, also after a kill. */
const takeLock = () => new Promise((resolve, reject) => {
  if (navigator.locks === undefined) { reject(new RuntimeError('store-locked', 'no Web Locks')); return; }
  navigator.locks.request(ENGINE_LOCK, { mode: 'exclusive', signal: AbortSignal.timeout(LOCK_WAIT_MS) }, () => {
    resolve();
    return new Promise(() => {});
  }).catch(() => reject(new RuntimeError('store-locked')));
});

function start({ epoch, base, runtime, sdk, artifacts, port }) {
  let engine = null;
  let engineOps = {};
  let store = null;
  let locked = null;
  const lock = () => (locked ??= takeLock());
  const checked = selfCheck(globalThis, guards);
  const later = (op) => (args, emit) => engineOps[op](args, emit);
  const names = ['status', 'walletAddress', 'sync', 'balances', 'estimateGas', 'populateShield', 'proveTransfer', 'proveUnshield', 'artifacts', 'poiNodeStatus', 'activity'];

  const dispatcher = createDispatcher({
    epoch,
    send: (message, transfer) => port.postMessage(message, transfer),
    ops: {
      boot: async ({ proxy, deploymentBlock, rpcPath, storeKey }) => {
        await checked;
        await lock();
        const rpcUrl = `${self.origin}${rpcPath}`;
        const rpc = createRpc(rpcUrl);
        await checkChain(rpc, proxy);
        store = await openStore({ indexedDB, storeKey: new Uint8Array(storeKey), onFailure: (code) => dispatcher.fail(code) });
        const source = createArtifactSource({ base, pins: artifacts, fetch: (u, i) => fetch(u, i), onFailure: (code) => dispatcher.fail(code) });
        engine = await startEngine({ rpcUrl, rpc, deploymentBlock, store, source });
        engineOps = createEngineOps(engine);
        return { runtime, sdk, store: store.state, wallet: engine.hasWallet(), shapes: source.shapes };
      },
      'wallet.create': ({ creationBlock }) => engine.create(creationBlock),
      'wallet.import': async (args) => ({ address: await engine.importSeed(args) }),
      'wallet.load': async ({ expectedAddress }) => ({ address: await engine.load(expectedAddress) }),
      'wallet.derive': async ({ mnemonic }) => ({ address: await deriveAddress(mnemonic) }),
      'wallet.wipe': async () => {
        await checked;
        await lock();
        await engine?.stop();
        await store?.close();
        await deleteStore({ indexedDB });
        return {};
      },
      ...Object.fromEntries([...names.map((n) => `engine.${n}`), 'restore.localState', 'restore.scan', 'prover.verify'].map((op) => [op, later(op)])),
    },
  });
  guards.onRefused(() => dispatcher.fail('egress-refused'));
  checked.catch((e) => dispatcher.fail(e instanceof RuntimeError ? e.code : 'csp-not-enforced'));
  // Nothing of an unexpected error leaves the worker except the code.
  addEventListener('error', (e) => { e.preventDefault(); dispatcher.fail('fatal'); });
  addEventListener('unhandledrejection', (e) => { e.preventDefault(); dispatcher.fail('fatal'); });
  port.onmessage = ({ data }) => dispatcher.receive(data);
}

let started = false;
addEventListener('message', ({ data }) => {
  if (started || data?.t !== 'init') return;
  started = true;
  start(data);
  postMessage({ t: 'ready' });
});
