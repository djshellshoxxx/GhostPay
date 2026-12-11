import http from 'node:http';
import type net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeBhttpRequest, decodeBhttpResponse, encodeBhttpRequest, encodeBhttpResponse } from './bhttp.js';
import { NetTransportError } from './errors.js';
import {
  AEAD_AES_128_GCM,
  AEAD_AES_256_GCM,
  KDF_HKDF_SHA256,
  KEM_X25519_HKDF_SHA256,
  createWebCryptoOhttpHpke,
  generateX25519KeyPair,
} from './hpke.js';
import {
  decapsulateResponse,
  encapsulateRequest,
  encodeKeyConfigs,
  gatewayDecapsulate,
  parseKeyConfigs,
  selectSuite,
  type GatewayKey,
  type OhttpKeyConfig,
} from './ohttp.js';
import { createOhttpProfile, type RelayPost } from './profiles.js';

function readAll(req: http.IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function listen(srv: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as net.AddressInfo;
      resolve(addr.port);
    });
  });
}

describe('OHTTP E2E loopback Relay + Gateway + Target with real WebCrypto HPKE', () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((res) => s.close(() => res()))));
  });

  it('delivers encrypted JSON-RPC over loopback Relay -> Gateway -> Target, keeps relay blind, supports key rotation, and fails closed on relay tamper', async () => {
    const hpke = createWebCryptoOhttpHpke();
    const te = new TextEncoder();
    const td = new TextDecoder();

    const kpOld = await generateX25519KeyPair();
    const kpNew = await generateX25519KeyPair();
    const cfgOld: OhttpKeyConfig = {
      keyId: 1,
      kemId: KEM_X25519_HKDF_SHA256,
      publicKey: kpOld.publicKey,
      suites: [{ kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES_128_GCM }],
    };
    const cfgNew: OhttpKeyConfig = {
      keyId: 2,
      kemId: KEM_X25519_HKDF_SHA256,
      publicKey: kpNew.publicKey,
      suites: [{ kdfId: KDF_HKDF_SHA256, aeadId: AEAD_AES_256_GCM }],
    };

    let activeConfigs: OhttpKeyConfig[] = [cfgOld];
    const gatewayKeys: GatewayKey[] = [
      { config: cfgOld, recipient: kpOld },
      { config: cfgNew, recipient: kpNew },
    ];
    const relayObservedBodies: Uint8Array[] = [];
    let flipNextResponse = false;

    const targetSrv = http.createServer((req, res) => {
      void (async () => {
        const body = await readAll(req);
        const parsed = JSON.parse(td.decode(body)) as { method: string; id: number };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: `ok:${parsed.method}` }));
      })();
    });
    servers.push(targetSrv);
    const targetPort = await listen(targetSrv);

    const gatewaySrv = http.createServer((req, res) => {
      void (async () => {
        if (req.method === 'GET' && req.url === '/ohttp-keys') {
          res.writeHead(200, { 'content-type': 'application/ohttp-keys' });
          res.end(Buffer.from(encodeKeyConfigs(activeConfigs)));
          return;
        }
        if (req.method === 'POST' && req.url === '/ohttp-gateway') {
          const encReq = await readAll(req);
          try {
            const opened = await gatewayDecapsulate(encReq, gatewayKeys, hpke);
            const innerReq = decodeBhttpRequest(opened.bhttp);
            const upstream = await fetch(`http://127.0.0.1:${String(targetPort)}${innerReq.path}`, {
              method: innerReq.method,
              headers: Object.fromEntries(innerReq.headers),
              body: Buffer.from(innerReq.content),
            });
            const upstreamBytes = new Uint8Array(await upstream.arrayBuffer());
            const innerResp = encodeBhttpResponse(
              {
                status: upstream.status,
                headers: [['content-type', 'application/json']],
                content: upstreamBytes,
              },
              64,
            );
            const encResp = await opened.respond(innerResp);
            res.writeHead(200, { 'content-type': 'message/ohttp-res' });
            res.end(Buffer.from(encResp));
          } catch {
            res.writeHead(400);
            res.end();
          }
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
    servers.push(gatewaySrv);
    const gatewayPort = await listen(gatewaySrv);

    const relaySrv = http.createServer((req, res) => {
      void (async () => {
        if (req.method === 'POST' && req.url === '/relay') {
          const body = await readAll(req);
          relayObservedBodies.push(body);
          const gwRes = await fetch(`http://127.0.0.1:${String(gatewayPort)}/ohttp-gateway`, {
            method: 'POST',
            headers: { 'content-type': 'message/ohttp-req' },
            body: Buffer.from(body),
          });
          const gwBytes = new Uint8Array(await gwRes.arrayBuffer());
          if (flipNextResponse && gwBytes.length > 0) {
            flipNextResponse = false;
            gwBytes[gwBytes.length - 1] = (gwBytes[gwBytes.length - 1] ?? 0) ^ 0xff;
          }
          res.writeHead(gwRes.status, { 'content-type': 'message/ohttp-res' });
          res.end(Buffer.from(gwBytes));
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
    servers.push(relaySrv);
    const relayPort = await listen(relaySrv);

    // 1. Direct loopback Relay -> Gateway -> Target exchange using cfgOld (AES-128-GCM)
    const keysRes = await fetch(`http://127.0.0.1:${String(gatewayPort)}/ohttp-keys`);
    const configs1 = parseKeyConfigs(new Uint8Array(await keysRes.arrayBuffer()));
    const sel1 = selectSuite(configs1, hpke);
    const rpcBody = te.encode('{"jsonrpc":"2.0","id":42,"method":"eth_getLogs","params":[{"secretFilter":"alpha"}]}');
    const bhttpReq = encodeBhttpRequest(
      { method: 'POST', scheme: 'https', authority: 'target.example', path: '/rpc', headers: [['content-type', 'application/json']], content: rpcBody },
      64,
    );
    const { message: encMsg1, context: ctx1 } = await encapsulateRequest(bhttpReq, sel1.config, sel1.suite, hpke);
    const relayHttp1 = await fetch(`http://127.0.0.1:${String(relayPort)}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'message/ohttp-req' },
      body: Buffer.from(encMsg1),
    });
    expect(relayHttp1.status).toBe(200);
    const encResp1 = new Uint8Array(await relayHttp1.arrayBuffer());
    const plainResp1 = decodeBhttpResponse(await decapsulateResponse(encResp1, ctx1, hpke));
    expect(plainResp1.status).toBe(200);
    expect(JSON.parse(td.decode(plainResp1.content))).toEqual({ jsonrpc: '2.0', id: 42, result: 'ok:eth_getLogs' });

    // Relay never saw plaintext RPC method or filter
    expect(td.decode(relayObservedBodies[0])).not.toContain('eth_getLogs');
    expect(td.decode(relayObservedBodies[0])).not.toContain('alpha');

    // 2. Rotate key config on gateway -> client switches seamlessly to AES-256-GCM keyId=2 via createOhttpProfile
    activeConfigs = [cfgNew];
    const keysRes2 = await fetch(`http://127.0.0.1:${String(gatewayPort)}/ohttp-keys`);
    const keyConfigsBytes2 = new Uint8Array(await keysRes2.arrayBuffer());
    const relayPost: RelayPost = async (url, body, o) => {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'message/ohttp-req' },
        body: Buffer.from(body),
        signal: o.signal,
      });
      return {
        status: r.status,
        contentType: r.headers.get('content-type') ?? undefined,
        body: new Uint8Array(await r.arrayBuffer()),
      };
    };
    const profile = createOhttpProfile({
      id: 'ohttp',
      network: { kind: 'evm', chainId: 31337 },
      relayUrl: `http://127.0.0.1:${String(relayPort)}/relay`,
      gatewayOrigin: `http://127.0.0.1:${String(gatewayPort)}`,
      keyConfig: keyConfigsBytes2,
      targetBase: `http://127.0.0.1:${String(targetPort)}`,
      hpke,
      experimentalAck: true,
      allowPlainHttp: true,
      relayPost,
    });
    const transport = profile.transport('scan-bulk');
    const out = await transport.send(
      `http://127.0.0.1:${String(targetPort)}/rpc`,
      '{"jsonrpc":"2.0","id":7,"method":"eth_chainId","params":[]}',
      { timeoutMs: 5000, maxBytes: 1 << 16 },
    );
    expect(JSON.parse(out)).toEqual({ jsonrpc: '2.0', id: 7, result: 'ok:eth_chainId' });

    // 3. Relay tampering response fails closed with OHTTP_DECAP
    flipNextResponse = true;
    await expect(
      transport.send(
        `http://127.0.0.1:${String(targetPort)}/rpc`,
        '{"jsonrpc":"2.0","id":8,"method":"eth_blockNumber","params":[]}',
        { timeoutMs: 5000, maxBytes: 1 << 16 },
      ),
    ).rejects.toMatchObject({ name: 'NetTransportError', code: 'OHTTP_DECAP' } satisfies Partial<NetTransportError>);
  });
});
