// Starts and stops the local fork. Nothing outside this machine ever receives a transaction: anvil only reads from the
// fork RPC.
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:net';

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function ready(url, child) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (child.exitCode !== null) throw new Error(`anvil stopped with code ${String(child.exitCode)}`);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }),
      });
      if (res.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('anvil did not answer in time (is the fork block still served by the RPC?)');
}

function isOnionUrl(raw) {
  const text = String(raw ?? '').trim();
  const norm = (host) => host.replace(/\.+$/, '').toLowerCase();
  let host = '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) {
    try {
      host = new URL(text).hostname;
    } catch {
      const auth = text.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '').split(/[/?#\\]/)[0] ?? '';
      host = auth.split('@').pop().replace(/:\d*$/, '');
    }
  } else {
    const auth = text.split(/[/?#\\]/)[0] ?? '';
    host = auth.split('@').pop().replace(/:\d*$/, '');
  }
  return norm(host).endsWith('.onion');
}

export async function startFork({ bin, forkUrl, forkBlock }) {
  if (isOnionUrl(forkUrl)) {
    throw new Error('fork RPC URL must not use a .onion host');
  }
  const version = execFileSync(bin, ['--version'], { encoding: 'utf8' }).split('\n')[0].trim();
  const port = await freePort();
  const args = ['--fork-url', forkUrl, '--fork-block-number', String(forkBlock), '--host', '127.0.0.1'];
  const child = spawn(bin, [...args, '--port', String(port), '--silent'], { stdio: 'ignore' });
  const url = `http://127.0.0.1:${String(port)}`;
  const stop = () => child.kill();
  try {
    await ready(url, child);
  } catch (error) {
    stop();
    throw error;
  }
  return { url, stop, version };
}
