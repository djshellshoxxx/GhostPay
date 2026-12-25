import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { startSocks5Server, type Running, type Socks5Server } from '@ghostpay/net-harness';
import { NetTransportError, createTorTransportFactory, parseTorConfig, type TorTransportFactory } from './index.js';

const DDG = 'duckduckgogg42xjoc72x3sjasowoarfbgcmvfimaftt6twagswzczad.onion';
const BODY = '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}';
const LIM = { timeoutMs: 3_000, maxBytes: 4_096 } as const;
/** Fixed refusal text: must never echo the destination. */
const REFUSAL = 'destination is a local or private network address';

const toClose: Running[] = [];
afterEach(async () => {
  while (toClose.length > 0) await toClose.pop()?.close();
});
function track<T extends Running>(r: T): T {
  toClose.push(r);
  return r;
}

/** Stub proxy: refuses every CONNECT with 0x02, so anything that gets past the client-side guard is seen as SOCKS_REPLY. */
async function setup(): Promise<{ proxy: Socks5Server; tor: TorTransportFactory }> {
  const proxy = track(await startSocks5Server({ auth: 'userpass', forceReply: 0x02 }));
  const tor = createTorTransportFactory(
    parseTorConfig({
      enabled: true,
      strict: true,
      proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`,
      connectTimeoutMs: 2_000,
      requestTimeoutMs: 3_000,
    }),
  );
  return { proxy, tor };
}

async function errOf(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected rejection');
}

/** Hostnames, as written by a caller, that must be refused before any SOCKS traffic. */
const REFUSED_NAMES = [
  'https://localhost/',
  'https://localhost./',
  'https://LOCALHOST:8545/rpc',
  'https://foo.localhost/',
  'https://a.b.localhost./',
  'https://printer.local/',
  'https://svc.internal/',
  'https://nas.lan:8443/',
  'https://intranet/',
  'https://rpc/',
  'https://router.home.arpa/',
  'https://box.localdomain/',
  'https://wiki.intranet/',
  'https://erp.corp/',
  'https://nas.home/',
  'https://%6c%6f%63%61%6c%68%6f%73%74/',
];

/** IPv4 literals inside each refused range (first, last, middle), plus metadata and multicast/reserved space. */
const REFUSED_V4 = [
  'https://0.0.0.0/',
  'https://0.1.2.3/',
  'https://0.255.255.255/',
  'https://10.0.0.1/',
  'https://10.255.255.255/',
  'https://100.64.0.1/',
  'https://100.127.255.254/',
  'https://127.0.0.1:8545/',
  'https://127.255.255.254/',
  'https://169.254.0.1/',
  'https://169.254.169.254/latest/meta-data/',
  'https://172.16.0.1/',
  'https://172.20.1.1/',
  'https://172.31.255.255/',
  'https://192.168.0.1/',
  'https://192.168.255.255/',
  'https://192.0.0.8/',
  'https://192.0.2.1/',
  'https://198.18.0.1/',
  'https://198.19.255.255/',
  'https://198.51.100.7/',
  'https://203.0.113.9/',
  'https://224.0.0.1/',
  'https://239.255.255.250/',
  'https://240.0.0.1/',
  'https://255.255.255.255/',
];

const REFUSED_V6 = [
  'https://[::]/',
  'https://[::1]/',
  'https://[0:0:0:0:0:0:0:1]/',
  'https://[::7f00:1]/',
  'https://[fc00::1]/',
  'https://[fd12:3456:789a::1]/',
  'https://[fe80::1]/',
  'https://[febf:ffff::1]/',
  'https://[fec0::1]/',
  'https://[ff02::1]/',
  'https://[2001:db8::1]/',
  'https://[100::1]/',
  // IPv4-mapped forms: the WHATWG URL parser rewrites the dotted tail to hex.
  'https://[::ffff:127.0.0.1]/',
  'https://[::ffff:7f00:1]/',
  'https://[::ffff:192.168.0.1]/',
  'https://[::ffff:a00:1]/',
  'https://[::ffff:a9fe:a9fe]/',
  'https://[::ffff:0.0.0.0]/',
];

/** Alternative IPv4 spellings that the URL parser normalizes to a refused dotted quad. */
const REFUSED_NORMALIZED = [
  'https://2130706433/',
  'https://0x7f.1/',
  'https://0x7f000001/',
  'https://127.1/',
  'https://017700000001/',
  'https://127.0.0.1./',
  'https://0/',
  'https://0xa.1/',
  'https://3232235777/',
  'https://127\u30020\u30020\u30021/',
];

/** Must NOT be refused: reaches the stub proxy and is answered with reply 0x02. */
const ALLOWED = [
  // names: not a final special-use label, more than one label
  'https://rpc.example.test/',
  'https://eth-sepolia.g.alchemy.com/v2/key',
  'https://localhost.example.com/',
  'https://localhostx.com/',
  'https://my.local.example.org/',
  'https://internal.example.com/',
  'https://lan.example.org/',
  'https://rpc.example.test:8545/',
  // public IPv4 literals and the boundaries just outside every refused range
  'https://1.1.1.1/',
  'https://8.8.8.8/',
  'https://9.255.255.255/',
  'https://11.0.0.1/',
  'https://100.63.255.255/',
  'https://100.128.0.1/',
  'https://126.255.255.255/',
  'https://128.0.0.1/',
  'https://169.253.255.255/',
  'https://169.255.0.1/',
  'https://172.15.255.255/',
  'https://172.32.0.1/',
  'https://192.167.255.255/',
  'https://192.169.0.1/',
  'https://198.17.255.255/',
  'https://198.20.0.1/',
  'https://223.255.255.255/',
  'https://93.184.216.34/',
  // public IPv6 and the neighbours of fc00::/7, fe80::/10
  'https://[2606:4700:4700::1111]/',
  'https://[2001:4860:4860::8888]/',
  'https://[fbff:ffff::1]/',
  'https://[fe7f::1]/',
  'https://[::ffff:8.8.8.8]/',
  // valid v3 onion, http and https
  `http://${DDG}/`,
  `https://${DDG}/`,
  `http://${DDG}:8545/rpc`,
];

describe('Tor factory refuses local, private and internal destinations client-side (TOR-WP4)', () => {
  const REFUSED = [...REFUSED_NAMES, ...REFUSED_V4, ...REFUSED_V6, ...REFUSED_NORMALIZED];

  it.each(REFUSED)('rpcTransport refuses %s before any SOCKS traffic', async (url) => {
    const { proxy, tor } = await setup();
    const e = await errOf(tor.rpcTransport('read-address').send(url, BODY, LIM));
    expect(e).toBeInstanceOf(NetTransportError);
    expect((e as NetTransportError).code).toBe('URL_REJECTED');
    expect((e as NetTransportError).message).toBe(REFUSAL);
    expect(proxy.records).toHaveLength(0);
    expect(proxy.greetings).toHaveLength(0);
  });

  it.each(REFUSED)('fetch (GET) refuses %s before any SOCKS traffic', async (url) => {
    const { proxy, tor } = await setup();
    const e = await errOf(tor.fetch('health')(url));
    expect(e).toBeInstanceOf(NetTransportError);
    expect((e as NetTransportError).code).toBe('URL_REJECTED');
    expect((e as NetTransportError).message).toBe(REFUSAL);
    expect(proxy.records).toHaveLength(0);
    expect(proxy.greetings).toHaveLength(0);
  });

  it('fetch (POST) and every purpose refuse the same way, and the error text never echoes the destination', async () => {
    const { proxy, tor } = await setup();
    for (const purpose of ['scan-bulk', 'read-address', 'quote', 'sweep', 'submit', 'health'] as const) {
      const e1 = await errOf(tor.fetch(purpose)('https://192.168.77.42:8545/secret-path?k=v', { method: 'POST', body: BODY }));
      const e2 = await errOf(tor.rpcTransport(purpose).send('https://intranet.lan/secret-path?k=v', BODY, LIM));
      for (const e of [e1, e2]) {
        expect((e as NetTransportError).code).toBe('URL_REJECTED');
        const blob = `${String(e)} ${(e as Error).message} ${(e as Error).stack?.split('\n')[0] ?? ''}`;
        for (const leak of ['192.168', '77.42', 'intranet', 'lan', 'secret-path', '8545']) expect(blob).not.toContain(leak);
      }
    }
    expect(proxy.records).toHaveLength(0);
    expect(proxy.greetings).toHaveLength(0);
  });

  it.each(ALLOWED)('still lets %s through to the proxy', async (url) => {
    const { proxy, tor } = await setup();
    const e1 = await errOf(tor.rpcTransport('read-address').send(url, BODY, LIM));
    expect(e1).toBeInstanceOf(NetTransportError);
    expect((e1 as NetTransportError).code).toBe('SOCKS_REPLY');
    expect((e1 as NetTransportError).socksReply).toBe(0x02);
    expect(proxy.records).toHaveLength(1);
    const e2 = await errOf(tor.fetch('health')(url));
    expect((e2 as NetTransportError).code).toBe('SOCKS_REPLY');
    expect(proxy.records).toHaveLength(2);
  });

  it('keeps the onion path separate: disabled onion and malformed onion hosts keep their own error codes', async () => {
    const proxy = track(await startSocks5Server({ auth: 'userpass', forceReply: 0x02 }));
    const tor = createTorTransportFactory(
      parseTorConfig({ enabled: true, strict: true, proxyUrl: `socks5h://127.0.0.1:${String(proxy.port)}`, allowOnion: false }),
    );
    const e1 = await errOf(tor.rpcTransport('quote').send(`http://${DDG}/`, BODY, LIM));
    expect((e1 as NetTransportError).code).toBe('ONION_URL');
    const { tor: tor2 } = await setup();
    const e2 = await errOf(tor2.rpcTransport('quote').send('https://notaonionaddress.onion/', BODY, LIM));
    expect((e2 as NetTransportError).code).toBe('ONION_URL');
    expect(proxy.records).toHaveLength(0);
  });
});

/**
 * The guard is a string and bit check on the URL-normalized host (no DNS, NP-T-3). It cannot know that a name
 * under a public-looking domain is internal, so those still go to the exit as SOCKS destinations. The operator
 * doc must say exactly that, not "an internal name is never sent": this block pins both the behavior and the claim.
 */
describe('limit of the local-destination guard is pinned and documented (TOR-WP4 review follow-up)', () => {
  const INTERNAL_NAMES_UNDER_PUBLIC_DOMAINS = [
    'https://vault.acme.example/',
    'https://git.company.net/',
    'https://erp.acme-corp.com:8443/',
    'https://rpc.dev.example.org/',
  ];

  it.each(INTERNAL_NAMES_UNDER_PUBLIC_DOMAINS)('cannot detect %s: it is still sent to the proxy as a SOCKS destination', async (url) => {
    const { proxy, tor } = await setup();
    const e = await errOf(tor.rpcTransport('read-address').send(url, BODY, LIM));
    expect((e as NetTransportError).code).toBe('SOCKS_REPLY');
    expect(proxy.records).toHaveLength(1);
  });

  it('docs/operators/tor-compatibility.md states what is enforced and what is not, with no "never sent" overclaim', () => {
    const doc = readFileSync(new URL('../../../docs/operators/tor-compatibility.md', import.meta.url), 'utf8').replace(/\s+/g, ' ');
    // Match objects keep a failure short: the doc is long and must not be dumped into the test log.
    expect(doc.match(/.{0,60}never sent to the tor exit.{0,30}/i)?.[0]).toBeUndefined();
    expect(doc.match(/.{0,60}internal name or address is never.{0,30}/i)?.[0]).toBeUndefined();
    expect(/cannot detect internal hostnames under other domains/i.test(doc)).toBe(true);
    expect(/still sent to the Tor exit as (?:a )?SOCKS destinations?/i.test(doc)).toBe(true);
  });
});
