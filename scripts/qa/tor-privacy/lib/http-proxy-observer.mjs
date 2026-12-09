// TEST-ONLY HTTP proxy observer that stands in for a user's own I2P router HTTP proxy (127.0.0.1:4444) in the GhostPay I2P
// compatibility assessment. It is NOT an I2P router, has no network access of any kind, and provides no anonymity.
// It records every request the browser sends to its proxy (absolute-form `GET http://host/path` and `CONNECT host:port`),
// routes an explicit allowlist host:port -> local target (the static artifact server) and refuses everything else with 403.
// Node builtins only.
import http from 'node:http';
import net from 'node:net';

const HOP = new Set(['connection', 'proxy-connection', 'proxy-authorization', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const REFUSED_BODY = 'refused by the GhostPay test-only HTTP proxy observer (host not in the allowlist)\n';

/** Parses a CONNECT authority ("host:port" or "[v6]:port"); returns {host, port} or null. */
export function parseAuthority(s) {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^:\s/@?#\[\]]+)):(\d{1,5})$/.exec(String(s ?? ''));
  if (!m) return null;
  const port = Number(m[3]); if (port < 1 || port > 65535) return null;
  return { host: (m[1] ?? m[2]).toLowerCase(), port };
}

/** Parses the request target of a proxied plain-HTTP request. Absolute-form only: origin-form means the browser talked TO the proxy. */
export function parseProxyTarget(url) {
  const s = String(url ?? '');
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) return { form: 'not-absolute' };
  let u; try { u = new URL(s); } catch { return { form: 'unparseable' }; }
  if (u.username || u.password) return { form: 'userinfo', scheme: u.protocol.slice(0, -1), host: u.hostname.toLowerCase() };
  const scheme = u.protocol.slice(0, -1);
  const port = u.port ? Number(u.port) : scheme === 'http' ? 80 : scheme === 'https' ? 443 : 0;
  return { form: 'absolute', scheme, host: u.hostname.toLowerCase(), port, path: `${u.pathname}${u.search}` };
}

/**
 * allow: object or Map "host:port" -> {host, port} local target. Returns {port, records, setAllow, severRouted, close, dropped}.
 * records: {seq, tMs, method, scheme, host, port, path, decision: 'routed'|'refused'|'malformed', status, note?}; bounded.
 * `path` is recorded without any query string beyond 200 chars; request bodies are never recorded.
 */
export async function startHttpProxyObserver({ allow = {}, maxRecords = 5000, port = 0 } = {}) {
  const toTable = (a) => {
    const t = a instanceof Map ? new Map(a) : new Map(Object.entries(a));
    for (const [k, v] of t) if (!/^[^:\s]+:\d{1,5}$/.test(k) || !v || !Number.isInteger(v.port)) throw new Error(`bad allow entry ${k}`);
    return t;
  };
  let table = toTable(allow);
  const records = []; const sockets = new Set(); const routed = new Set(); let seq = 0; let dropped = 0; const t0 = Date.now();
  const record = (r) => { if (records.length >= maxRecords) { dropped++; return r; } const rec = { seq: seq++, tMs: Date.now() - t0, ...r }; records.push(rec); return rec; };
  const server = http.createServer((req, res) => {
    const t = parseProxyTarget(req.url);
    const base = { method: req.method, scheme: t.scheme ?? '', host: t.host ?? '', port: t.port ?? 0, path: (t.path ?? String(req.url ?? '')).slice(0, 200) };
    if (t.form !== 'absolute') {
      record({ ...base, decision: 'malformed', status: 400, note: `request to the proxy itself or not absolute-form (${t.form})` });
      res.writeHead(400, { 'content-type': 'text/plain', connection: 'close' }); res.end('bad request to proxy\n'); return;
    }
    const target = t.scheme === 'http' ? table.get(`${t.host}:${t.port}`) : undefined;
    if (!target) {
      record({ ...base, decision: 'refused', status: 403 });
      res.writeHead(403, { 'content-type': 'text/plain', connection: 'close' }); res.end(REFUSED_BODY); return;
    }
    const headers = {}; for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v;
    headers.host = `${t.host}${t.port === 80 ? '' : `:${t.port}`}`; // what an I2P HTTP server tunnel would see
    const rec = record({ ...base, decision: 'routed', status: 0 });
    const up = http.request({ host: target.host ?? '127.0.0.1', port: target.port, method: req.method, path: base.path || '/', headers, agent: false }, (ur) => {
      rec.status = ur.statusCode ?? 0;
      const out = {}; for (const [k, v] of Object.entries(ur.headers)) if (!HOP.has(k)) out[k] = v;
      res.writeHead(ur.statusCode ?? 502, out); ur.pipe(res);
    });
    routed.add(up); up.on('close', () => routed.delete(up));
    up.on('error', () => { rec.status = rec.status || 502; if (!res.headersSent) res.writeHead(502, { connection: 'close' }); res.end(); });
    req.on('aborted', () => up.destroy()); req.pipe(up);
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); s.on('error', () => {}); });
  server.on('connect', (req, c, head) => {
    c.on('error', () => {});
    const a = parseAuthority(req.url);
    if (!a) { record({ method: 'CONNECT', scheme: '', host: '', port: 0, path: String(req.url ?? '').slice(0, 200), decision: 'malformed', status: 400, note: 'bad CONNECT authority' }); c.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n'); return; }
    const target = table.get(`${a.host}:${a.port}`);
    if (!target) { record({ method: 'CONNECT', scheme: '', host: a.host, port: a.port, path: '', decision: 'refused', status: 403 }); c.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n'); return; }
    record({ method: 'CONNECT', scheme: '', host: a.host, port: a.port, path: '', decision: 'routed', status: 200 });
    {
      const u = net.connect(target.port, target.host ?? '127.0.0.1', () => { c.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head?.length) u.write(head); c.pipe(u); u.pipe(c); });
      routed.add(u); routed.add(c); u.on('close', () => { routed.delete(u); routed.delete(c); c.destroy(); }); u.on('error', () => c.destroy()); c.on('close', () => u.destroy());
    }
  });
  server.keepAliveTimeout = 5000;
  await new Promise((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', res); });
  return {
    port: server.address().port, records, setAllow(a) { table = toTable(a); },
    /** Destroys upstream/tunnel connections already routed so a new allowlist takes effect at once. */
    severRouted() { for (const s of routed) s.destroy(); routed.clear(); }, get dropped() { return dropped; },
    async close() { for (const s of sockets) s.destroy(); for (const s of routed) s.destroy(); await new Promise((r) => server.close(r)); },
  };
}
