// Local anvil (chain 31337) lifecycle for the RAILGUN qualification harness.
// Starts only processes it owns, on a random free loopback port, and kills them on stop().
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';

export const DEFAULT_ANVIL_BIN = process.env.ANVIL_BIN ?? '/home/user/tools/anvil';
export const LOCAL_CHAIN_ID = 31337;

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
export async function startAnvil({ bin = DEFAULT_ANVIL_BIN, extraArgs = [] } = {}) {
  if (!existsSync(bin)) throw new Error(`anvil binary not found at ${bin} (set ANVIL_BIN)`);
  const port = await freePort();
  const args = ['--host', '127.0.0.1', '--port', String(port), '--chain-id', String(LOCAL_CHAIN_ID), '--silent', ...extraArgs];
  const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });
  const url = `http://127.0.0.1:${port}`;
  let exited = false;
  child.on('exit', () => {
    exited = true;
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
