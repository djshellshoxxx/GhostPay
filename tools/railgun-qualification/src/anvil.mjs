// Local anvil (chain 31337) lifecycle for the RAILGUN qualification harness.
// Starts only processes it owns, on a random free loopback port, and kills them on stop(). Every anvil still running
// when the owning process exits (normal exit, process.exit, uncaught error, SIGINT/SIGTERM) is killed by an exit hook
// (R1, W6S-05: a crashed runner leaked its anvil). A SIGKILL of the owner cannot be intercepted.
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolveBin } from './paths.mjs';

/** anvil from ANVIL_BIN or PATH (null when missing). */
export const anvilBin = (env = process.env) => resolveBin('ANVIL_BIN', 'anvil', env);
export const LOCAL_CHAIN_ID = 31337;

const live = new Set();
let hooked = false;
function killLive() {
  for (const c of live) {
    try {
      c.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
  live.clear();
}
function installExitHook() {
  if (hooked) return;
  hooked = true;
  process.on('exit', killLive);
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      killLive();
      process.exit(128 + (sig === 'SIGINT' ? 2 : 15));
    });
  }
}
/** pids of anvil children this process started and has not seen exit. */
export const liveAnvilPids = () => [...live].map((c) => c.pid);

export const freePort = () =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const rpc = async (url, method, params = []) => {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
};

/**
 * Start anvil on 127.0.0.1:<random port>, chain id 31337. No code-size override: the upstream RAILGUN build
 * (solc 0.8.17, 200 runs) fits EIP-170, so the default limit is kept.
 * @returns {Promise<{url: string, port: number, pid: number, version: string, stop: () => Promise<void>}>}
 */
export async function startAnvil({ bin = anvilBin(), extraArgs = [] } = {}) {
  if (bin === null || bin === undefined) throw new Error('anvil binary not found (set ANVIL_BIN or put anvil on PATH)');
  const port = await freePort();
  const args = ['--host', '127.0.0.1', '--port', String(port), '--chain-id', String(LOCAL_CHAIN_ID), '--silent', ...extraArgs];
  installExitHook();
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  live.add(child);
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });
  const url = `http://127.0.0.1:${port}`;
  let exited = false;
  child.on('exit', () => {
    exited = true;
    live.delete(child);
  });
  child.on('error', (e) => {
    exited = true;
    live.delete(child);
    stderr += String(e?.message ?? e);
  });
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (exited) throw new Error(`anvil exited early: ${stderr.slice(0, 400)}`);
    try {
      const id = await rpc(url, 'eth_chainId');
      if (Number(id) !== LOCAL_CHAIN_ID) throw new Error(`unexpected chain id ${id}`);
      break;
    } catch (err) {
      if (Date.now() > deadline) {
        child.kill('SIGKILL');
        throw new Error(`anvil did not become ready: ${String(err)}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  const version = await rpc(url, 'web3_clientVersion');
  const stop = () =>
    new Promise((resolve) => {
      if (exited) return resolve();
      const killTimer = setTimeout(() => {
        if (!exited) child.kill('SIGKILL');
      }, 3000);
      killTimer.unref();
      child.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  return { url, port, pid: child.pid, version, stop, exited: () => exited, rpc: (m, p) => rpc(url, m, p) };
}
