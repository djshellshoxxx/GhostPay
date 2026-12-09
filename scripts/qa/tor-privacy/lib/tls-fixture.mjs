// Runtime TLS fixture for the HTTPS GitHub Pages origin variant. Generates a SYNTHETIC test CA and leaf certificates with the
// system openssl, serves the artifact under /GhostPay/ (no extra headers) and a deterministic synthetic JSON-RPC endpoint over TLS.
// The CA private key is deleted as soon as the leaves are signed; keys and certs live only in memory and a temp dir that is
// removed before this function returns. The CA is imported ONLY into the throw-away test profile (ENVIRONMENT TRUST
// AUGMENTATION, reported as such): it is not a browser security-level change and production uses GitHub's real certificate.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { syntheticRpc } from './static-server.mjs';

export const PAGES_HOST = 'djshellshoxxx.github.io';
export const RPC_HOST = 'rpc.torqa-synthetic.example';
export const PAGES_MOUNT = '/GhostPay';
const HOST_RE = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

export const pemToDerBase64 = (pem) => String(pem).replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');

const ssl = (args, cwd) => execFileSync('openssl', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });

/** openssl config text for a leaf extension block (exported for tests). */
export const leafExt = (host) => `subjectAltName=DNS:${host}\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n`;

/**
 * Creates the synthetic CA and one leaf per host. Returns {caPem, caDerBase64, leaves: {host: {key, cert}}}.
 * ECDSA P-256, 30 day validity, SAN-only names. Throws on any openssl failure.
 */
export function createTestPki(hosts = [PAGES_HOST, RPC_HOST]) {
  for (const h of hosts) if (!HOST_RE.test(h)) throw new Error(`bad host name ${h}`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'torqa-pki-'));
  try {
    const ec = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'];
    ssl(['req', '-x509', ...ec, '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '30', '-subj', '/CN=GhostPay Torqa SYNTHETIC test CA (not a real authority)',
      '-addext', 'basicConstraints=critical,CA:TRUE,pathlen:0', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'], dir);
    const leaves = {};
    for (const [i, h] of hosts.entries()) {
      fs.writeFileSync(path.join(dir, `ext${i}.cnf`), leafExt(h));
      ssl(['req', '-new', ...ec, '-keyout', `leaf${i}.key`, '-out', `leaf${i}.csr`, '-subj', `/CN=${h}`], dir);
      ssl(['x509', '-req', '-in', `leaf${i}.csr`, '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-out', `leaf${i}.pem`, '-days', '30', '-extfile', `ext${i}.cnf`], dir);
      const cert = fs.readFileSync(path.join(dir, `leaf${i}.pem`), 'utf8');
      leaves[h] = { key: fs.readFileSync(path.join(dir, `leaf${i}.key`), 'utf8'), cert, derBase64: pemToDerBase64(cert) };
    }
    const caPem = fs.readFileSync(path.join(dir, 'ca.pem'), 'utf8');
    return { caPem, caDerBase64: pemToDerBase64(caPem), leaves };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); } // CA private key is gone from disk before anything is served
}

/** Parses a PEM with openssl to confirm issuer/SAN/EKU (used by tests and recorded in the report). */
export function describeCert(pem) {
  const out = execFileSync('openssl', ['x509', '-noout', '-subject', '-issuer', '-ext', 'subjectAltName,extendedKeyUsage,basicConstraints', '-dates'], { input: pem }).toString();
  return out.split('\n').map((l) => l.trim()).filter(Boolean);
}

/**
 * HTTPS synthetic JSON-RPC server (test CA leaf for RPC_HOST). CORS is answered for the app origin only. Records every request:
 * {seq, tMs, method, path, origin, rpcMethod, status}. Deterministic answers from syntheticRpc (Base Sepolia, chainId 84532).
 */
export async function startTlsRpcServer({ tls, allowOrigin, port = 0, maxRecords = 2000 }) {
  const requests = []; let seq = 0; const t0 = Date.now();
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const rec = { seq: seq++, tMs: Date.now() - t0, method: req.method, path: req.url ?? '', origin: req.headers.origin ?? null, rpcMethod: null, status: 0 };
    if (requests.length < maxRecords) requests.push(rec);
    const cors = req.headers.origin === allowOrigin ? { 'access-control-allow-origin': allowOrigin, vary: 'Origin' } : {};
    const done = (status, body, headers = {}) => { rec.status = status; res.writeHead(status, { ...cors, ...headers }); res.end(body); };
    if (req.method === 'OPTIONS') return done(204, '', { 'access-control-allow-methods': 'POST, OPTIONS', 'access-control-allow-headers': req.headers['access-control-request-headers'] ?? 'content-type', 'access-control-max-age': '60' });
    if (req.method !== 'POST') return done(405, 'POST only', { allow: 'POST, OPTIONS' });
    const chunks = []; let n = 0;
    req.on('data', (d) => { n += d.length; if (n < 65536) chunks.push(d); });
    req.on('end', () => {
      let out;
      try { const j = JSON.parse(Buffer.concat(chunks).toString('utf8')); rec.rpcMethod = Array.isArray(j) ? j.map((x) => x?.method).join(',') : j?.method ?? null; out = Array.isArray(j) ? j.map(syntheticRpc) : syntheticRpc(j); } catch { out = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }; }
      done(200, JSON.stringify(out), { 'content-type': 'application/json' });
    });
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', res); });
  return { port: server.address().port, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
