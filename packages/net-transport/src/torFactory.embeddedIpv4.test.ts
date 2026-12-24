import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startSocks5Server, type Running, type Socks5Server } from '@ghostpay/net-harness';
import { NetTransportError, createTorTransportFactory, parseTorConfig, type TorTransportFactory } from './index.js';

/**
 * TOR-T2: IPv6 literals that EMBED an IPv4 address (NAT64 `64:ff9b::/96`, RFC 6052; 6to4 `2002::/16`,
 * RFC 3056) are refused client-side when the embedded IPv4 is loopback, private, link-local, reserved or
 * otherwise non-public, exactly like the plain IPv4 literal and the IPv4-mapped form already are. A Tor exit
 * would refuse them anyway; this keeps the intent from leaking to the exit. Embeddings of a PUBLIC IPv4 stay
 * allowed, in line with public IPv6 and `::ffff:8.8.8.8` being allowed.
 */

const BODY = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';
const LIM = { timeoutMs: 3_000, maxBytes: 4_096 } as const;
const REFUSAL = 'destination is a local or private network address';

let proxy: Socks5Server;
let tor: TorTransportFactory;
const toClose: Running[] = [];

beforeAll(async () => {
  proxy = await startSocks5Server({ auth: 'userpass', forceReply: 0x02 });
  toClose.push(proxy);
  tor = createTorTransportFactory(
    parseTorConfig({
      enabled: true,
      strict: true,
      proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
      connectTimeoutMs: 2_000,
      requestTimeoutMs: 3_000,
    }),
  );
});

afterAll(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});

async function errOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected rejection');
}

/** Independent oracle: the two 16-bit hex groups of a dotted quad. */
function groups(v4: string): [string, string] {
  const [a, b, c, d] = v4.split('.').map(Number) as [number, number, number, number];
  return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
}
const nat64 = (v4: string): string => `https://[64:ff9b::${groups(v4).join(':')}]/`;
const sixToFour = (v4: string): string => `https://[2002:${groups(v4).join(':')}::]/`;

/** A representative inside every refused IPv4 range, including both ends of several. */
const NON_PUBLIC_V4 = [
  '0.0.0.0',
  '0.255.255.255',
  '10.0.0.1',
  '10.255.255.255',
  '100.64.0.1',
  '100.127.255.254',
  '127.0.0.1',
  '127.255.255.254',
  '169.254.0.1',
  '169.254.169.254',
  '172.16.0.1',
  '172.31.255.255',
  '192.0.0.8',
  '192.0.2.1',
  '192.168.0.1',
  '192.168.255.255',
  '198.18.0.1',
  '198.19.255.255',
  '198.51.100.7',
  '203.0.113.9',
  '224.0.0.1',
  '239.255.255.250',
  '240.0.0.1',
  '255.255.255.255',
];

/** Public IPv4 addresses and the boundaries just outside every refused range. */
const PUBLIC_V4 = [
  '1.1.1.1',
  '8.8.8.8',
  '9.255.255.255',
  '11.0.0.1',
  '93.184.216.34',
  '100.63.255.255',
  '100.128.0.1',
  '126.255.255.255',
  '128.0.0.1',
  '169.253.255.255',
  '169.255.0.1',
  '172.15.255.255',
  '172.32.0.1',
  '192.167.255.255',
  '192.169.0.1',
  '198.17.255.255',
  '198.20.0.1',
  '223.255.255.255',
];

/** Spelled out by hand (not through the oracle), including notations the URL parser normalizes. */
const REFUSED_LITERAL = [
  // NAT64 well-known prefix
  'https://[64:ff9b::7f00:1]/',
  'https://[64:ff9b::7f00:1]:8545/rpc',
  'https://[64:ff9b::127.0.0.1]/',
  'https://[64:ff9b::10.1.2.3]/',
  'https://[64:FF9B::7F00:1]/',
  'https://[0064:ff9b:0000:0000:0000:0000:7f00:0001]/',
  'https://[64:ff9b:0:0:0:0:c0a8:1]/',
  'https://[64:ff9b::a9fe:a9fe]/',
  'https://[64:ff9b::]/',
  'https://[64:ff9b::ffff:ffff]/',
  // 6to4
  'https://[2002:7f00:1::]/',
  'https://[2002:7f00:1::1]/',
  'https://[2002:7f00:1:abcd:1:2:3:4]/',
  'https://[2002:7F00:0001:0:0:0:0:0]/',
  'https://[2002:a00:1::]/',
  'https://[2002:c0a8:1::]/',
  'https://[2002:a9fe:a9fe::]/',
  'https://[2002:ac10:1::]/',
  'https://[2002:6440:1::]/',
  'https://[2002::]/',
  'https://[2002:0:0:1::1]/',
  'https://[2002:ffff:ffff::]/',
  // IPv4-translated (SIIT, RFC 2765 / RFC 7915): ::ffff:0:a.b.c.d
  'https://[::ffff:0:7f00:1]/',
  'https://[::ffff:0:127.0.0.1]/',
  'https://[::ffff:0:a00:1]/',
  'https://[::ffff:0:c0a8:1]/',
  'https://[::ffff:0:a9fe:a9fe]/',
  'https://[0:0:0:0:ffff:0:7f00:1]/',
  'https://[::FFFF:0:7F00:1]/',
  // forms that were already refused: must stay refused
  'https://[::ffff:7f00:1]/',
  'https://[::7f00:1]/',
  'https://[64:ff9b:1::1]/',
  'https://[64:ff9b:1:ffff:ffff:ffff:ffff:ffff]/',
];

/** Public embeddings and neighbours that do NOT embed (different prefix, or bits 80-95 of NAT64 set). */
const ALLOWED_LITERAL = [
  'https://[64:ff9b::808:808]/',
  'https://[64:ff9b::8.8.8.8]/',
  'https://[64:ff9b::5db8:d822]/',
  'https://[2002:808:808::]/',
  'https://[2002:808:808::1]/',
  'https://[2002:5db8:d822::1]/',
  'https://[2002:101:101:5:1:2:3:4]/',
  // public IPv4-translated, and neighbours of that prefix (bits 80-95 not zero, or a different prefix)
  'https://[::ffff:0:808:808]/',
  'https://[::ffff:1:7f00:1]/',
  'https://[::fffe:0:7f00:1]/',
  // neighbours of the two prefixes: not NAT64, not 6to4, so plain public IPv6
  'https://[64:ff9a::7f00:1]/',
  'https://[64:ff9c::7f00:1]/',
  'https://[64:ff9b::1:7f00:1]/',
  'https://[2001:7f00:1::]/',
  'https://[2003:7f00:1::]/',
  'https://[2001:fff:7f00:1::]/',
  // already allowed: must stay allowed
  'https://[::ffff:8.8.8.8]/',
  'https://[2606:4700:4700::1111]/',
];

describe('Tor factory refuses IPv6 literals that embed a non-public IPv4 address (TOR-T2)', () => {
  const REFUSED = [
    ...REFUSED_LITERAL,
    ...NON_PUBLIC_V4.map(nat64),
    ...NON_PUBLIC_V4.map(sixToFour),
  ];

  it.each(REFUSED)('rpcTransport refuses %s before any SOCKS traffic', async (url) => {
    const before = proxy.records.length;
    const e = await errOf(tor.rpcTransport('read-address').send(url, BODY, LIM));
    expect(e).toBeInstanceOf(NetTransportError);
    expect((e as NetTransportError).code).toBe('URL_REJECTED');
    expect((e as NetTransportError).message).toBe(REFUSAL);
    expect(proxy.records).toHaveLength(before);
  });

  it.each(REFUSED)('fetch refuses %s before any SOCKS traffic', async (url) => {
    const before = proxy.records.length;
    const e = await errOf(tor.fetch('health')(url));
    expect(e).toBeInstanceOf(NetTransportError);
    expect((e as NetTransportError).code).toBe('URL_REJECTED');
    expect((e as NetTransportError).message).toBe(REFUSAL);
    expect(proxy.records).toHaveLength(before);
  });

  it('the refusal text never echoes the destination', async () => {
    const e = await errOf(tor.rpcTransport('quote').send('https://[64:ff9b::c0a8:4d2a]:8545/secret-path?k=v', BODY, LIM));
    const blob = `${String(e)} ${(e as Error).message}`;
    for (const leak of ['64:ff9b', 'c0a8', '4d2a', '192.168', 'secret-path', '8545']) expect(blob).not.toContain(leak);
  });

  it('refuses embeddings for every isolation purpose and for POST fetches', async () => {
    const before = proxy.records.length;
    for (const purpose of ['scan-bulk', 'read-address', 'quote', 'sweep', 'submit', 'health'] as const) {
      const e1 = await errOf(tor.fetch(purpose)('https://[2002:c0a8:1::]/', { method: 'POST', body: BODY }));
      const e2 = await errOf(tor.rpcTransport(purpose).send('https://[64:ff9b::a00:1]/', BODY, LIM));
      expect((e1 as NetTransportError).code).toBe('URL_REJECTED');
      expect((e2 as NetTransportError).code).toBe('URL_REJECTED');
    }
    expect(proxy.records).toHaveLength(before);
  });
});

describe('Tor factory still allows IPv6 literals that embed a public IPv4 address or embed nothing (TOR-T2)', () => {
  const ALLOWED = [...ALLOWED_LITERAL, ...PUBLIC_V4.map(nat64), ...PUBLIC_V4.map(sixToFour)];

  it.each(ALLOWED)('still lets %s through to the proxy', async (url) => {
    const before = proxy.records.length;
    const e1 = await errOf(tor.rpcTransport('read-address').send(url, BODY, LIM));
    expect(e1).toBeInstanceOf(NetTransportError);
    expect((e1 as NetTransportError).code).toBe('SOCKS_REPLY');
    expect((e1 as NetTransportError).socksReply).toBe(0x02);
    expect(proxy.records).toHaveLength(before + 1);
    const e2 = await errOf(tor.fetch('health')(url));
    expect((e2 as NetTransportError).code).toBe('SOCKS_REPLY');
    expect(proxy.records).toHaveLength(before + 2);
  });
});

describe('operator doc names the embedded-IPv4 refusal and its limit (TOR-T2)', () => {
  it('docs/operators/tor-compatibility.md lists NAT64, 6to4 and IPv4-translated and says Teredo and ISATAP are not decoded', () => {
    const doc = readFileSync(new URL('../../../docs/operators/tor-compatibility.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
    expect(/NAT64 `64:ff9b::\/96`, 6to4 `2002::\/16` and IPv4-translated `::ffff:0:0:0\/96` literals that carry a non-public IPv4 address/.test(doc)).toBe(true);
    expect(/Teredo and ISATAP forms are not decoded/.test(doc)).toBe(true);
  });
});
