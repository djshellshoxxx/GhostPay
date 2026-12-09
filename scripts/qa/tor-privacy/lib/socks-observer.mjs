// TEST-ONLY SOCKS5 observer that stands in for the Tor network in the GhostPay Tor Browser qualification harness.
// It records every CONNECT request (host, port, SOCKS username = Tor Browser first-party isolation key), routes an
// explicit allowlist host:port -> local target and refuses everything else with reply 0x02 (connection not allowed).
// It is NOT a Tor client and provides no anonymity. Node builtins only.
import net from 'node:net';

export const MAX_PREREQUEST_BYTES = 1024; // greeting + auth + request never legitimately exceed this before the request completes
const REFUSE = Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0]);
const OK = Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);

/**
 * Incremental SOCKS5 server-side parser (pure, no I/O). push(chunk) returns
 * { replies: Buffer[], request?: {host, port, atyp, isolationKey, rest: Buffer}, close?: bool, error?: string }.
 * Handles fragmented input, no-auth (0) and username/password (2, RFC 1929), ATYP 1/3/4. CONNECT only.
 */
export function createSocksParser() {
  let buf = Buffer.alloc(0);
  let state = 'greeting';
  let user = '';
  const fail = (error, replies = []) => { state = 'dead'; return { replies, close: true, error }; };
  return {
    push(chunk) {
      if (state === 'dead' || state === 'done') return { replies: [], close: state === 'dead' };
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_PREREQUEST_BYTES) return fail('oversize');
      const replies = [];
      for (;;) {
        if (state === 'greeting') {
          if (buf.length < 2) break;
          if (buf[0] !== 5) return fail('bad-version', replies);
          const n = buf[1];
          if (buf.length < 2 + n) break;
          const methods = [...buf.subarray(2, 2 + n)];
          buf = buf.subarray(2 + n);
          const pick = methods.includes(2) ? 2 : methods.includes(0) ? 0 : 255;
          replies.push(Buffer.from([5, pick]));
          if (pick === 255) return fail('no-acceptable-method', replies);
          state = pick === 2 ? 'auth' : 'request';
        } else if (state === 'auth') {
          if (buf.length < 2) break;
          if (buf[0] !== 1) return fail('bad-auth-version', replies);
          const ul = buf[1];
          if (buf.length < 3 + ul) break;
          const pl = buf[2 + ul];
          if (buf.length < 3 + ul + pl) break;
          user = buf.subarray(2, 2 + ul).toString('utf8'); // password is never kept (Tor Browser sends a random per-circuit token)
          buf = buf.subarray(3 + ul + pl);
          replies.push(Buffer.from([1, 0]));
          state = 'request';
        } else if (state === 'request') {
          if (buf.length < 5) break;
          if (buf[0] !== 5) return fail('bad-version', replies);
          if (buf[1] !== 1) return fail('unsupported-command', [...replies, Buffer.from([5, 7, 0, 1, 0, 0, 0, 0, 0, 0])]);
          const atyp = buf[3];
          let host; let end;
          if (atyp === 3) {
            const l = buf[4];
            if (buf.length < 7 + l) break;
            host = buf.subarray(5, 5 + l).toString('utf8'); end = 5 + l;
          } else if (atyp === 1) {
            if (buf.length < 10) break;
            host = [...buf.subarray(4, 8)].join('.'); end = 8;
          } else if (atyp === 4) {
            if (buf.length < 22) break;
            const g = []; for (let i = 0; i < 8; i++) g.push(buf.readUInt16BE(4 + i * 2).toString(16));
            host = g.join(':'); end = 20;
          } else return fail('bad-atyp', replies);
          const port = buf.readUInt16BE(end);
          const rest = Buffer.from(buf.subarray(end + 2));
          buf = Buffer.alloc(0); state = 'done';
          return { replies, request: { host, port, atyp, isolationKey: user, rest } };
        }
      }
      return { replies };
    },
  };
}

/**
 * Starts the observer. allow: Map or object "host:port" -> {host, port} local target.
 * Returns {port, records, close()}; records is bounded (maxRecords) and each is
 * {seq, tMs, host, port, isolationKey, decision: 'routed'|'refused'|'malformed', note?}.
 */
export async function startSocksObserver({ allow = {}, maxRecords = 5000, port = 0 } = {}) {
  const toTable = (a) => {
    const t = a instanceof Map ? new Map(a) : new Map(Object.entries(a));
    for (const [k, v] of t) if (!/^[^:\s]+:\d{1,5}$/.test(k) || !v || !Number.isInteger(v.port)) throw new Error(`bad allow entry ${k}`);
    return t;
  };
  let table = toTable(allow);
  const records = []; const sockets = new Set(); const routed = new Set(); let seq = 0; let dropped = 0; const t0 = Date.now();
  const record = (r) => { if (records.length >= maxRecords) { dropped++; return; } records.push({ seq: seq++, tMs: Date.now() - t0, ...r }); };
  const server = net.createServer((c) => {
    sockets.add(c); c.on('close', () => sockets.delete(c)); c.on('error', () => {});
    const parser = createSocksParser();
    const onData = (d) => {
      const out = parser.push(d);
      for (const r of out.replies) c.write(r);
      if (out.error) { record({ host: '', port: 0, isolationKey: '', decision: 'malformed', note: out.error }); c.end(); return; }
      if (!out.request) return;
      c.removeListener('data', onData); c.pause();
      const { host, port: p, isolationKey, rest } = out.request;
      const target = table.get(`${host.toLowerCase()}:${p}`);
      if (!target) { record({ host, port: p, isolationKey, decision: 'refused' }); c.end(REFUSE); return; }
      record({ host, port: p, isolationKey, decision: 'routed' });
      const u = net.connect(target.port, target.host ?? '127.0.0.1', () => {
        c.write(OK); if (rest.length) u.write(rest); c.pipe(u); u.pipe(c); c.resume();
      });
      sockets.add(u); routed.add(u); routed.add(c); u.on('close', () => { sockets.delete(u); routed.delete(u); routed.delete(c); });
      u.on('error', () => c.destroy()); c.on('close', () => u.destroy());
    };
    c.on('data', onData);
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', res); });
  return {
    port: server.address().port, records, setAllow(a) { table = toTable(a); },
    /** Destroys connections already routed to a local target (e.g. HTTP keep-alive) so a new allowlist takes effect at once. */
    severRouted() { for (const s of routed) s.destroy(); routed.clear(); }, get dropped() { return dropped; },
    async close() { for (const s of sockets) s.destroy(); await new Promise((r) => server.close(r)); },
  };
}
