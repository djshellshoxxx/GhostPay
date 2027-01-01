import { describe, expect, it, vi } from 'vitest';
import { harness } from '../../../../../../packages/settlement-railgun/src/testkit.testutil';
import { type RawConfig, rawLocalConfig } from './config.testutil';
import { railgunDescriptor } from './descriptor';
import { LocalConfigError, isLoopbackHost, loadLocalConfig, parseLocalConfig, readLocalConfig } from './local-config';

const signal = new AbortController().signal;
const answer = (body: string, init: ResponseInit = {}): Response => new Response(body, { headers: { 'content-type': 'application/json' }, ...init });
const host = (hostname: string, fetch: (path: string) => Promise<Response>) => ({ hostname, fetch: vi.fn(fetch) });
const refused = async (raw: unknown): Promise<string> => {
  try { await parseLocalConfig(raw); } catch (e) { return e instanceof LocalConfigError ? 'refused' : `other: ${String(e)}`; }
  return 'accepted';
};

describe('local config', () => {
  it('RT-A01: a public origin reads no config and makes no request', async () => {
    for (const name of ['ghostpay.example', 'localhost.example', '127.0.0.1.example', '127.0.0.2', '10.0.0.1', '0.0.0.0', '::1', '', 'LOCALHOST.evil']) {
      const h = host(name, () => Promise.reject(new Error('must not be called')));
      expect(await loadLocalConfig(h, signal), name).toBeNull();
      expect(h.fetch, name).not.toHaveBeenCalled();
      expect(isLoopbackHost(name), name).toBe(false);
    }
  });

  it('reads one same-origin file on a loopback origin, without redirects or credentials', async () => {
    const raw = await rawLocalConfig();
    for (const name of ['localhost', '127.0.0.1', '[::1]']) {
      const h = host(name, () => Promise.resolve(answer(JSON.stringify(raw))));
      const c = await loadLocalConfig(h, signal);
      expect(c?.deployment.chainId).toBe(31337);
      expect(h.fetch.mock.calls).toEqual([['./railgun-local.json', { signal, redirect: 'error', credentials: 'omit' }]]);
    }
  });

  it('says that there is no config for a missing file, a web page in its place and a server that does not answer', async () => {
    expect(await loadLocalConfig(host('localhost', () => Promise.resolve(answer('', { status: 404 }))), signal)).toBeNull();
    expect(await loadLocalConfig(host('localhost', () => Promise.resolve(new Response('<!doctype html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }))), signal)).toBeNull();
    expect(await loadLocalConfig(host('localhost', () => Promise.reject(new TypeError('failed'))), signal)).toBeNull();
  });

  it('V3-FLOW-6: tells a file that is not there from one that could not be read', async () => {
    const read = (r: () => Promise<Response>) => readLocalConfig(host('localhost', r), signal);
    for (const status of [404, 403, 410]) expect(await read(() => Promise.resolve(answer('', { status }))), String(status)).toBe('none');
    expect(await read(() => Promise.resolve(new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } })))).toBe('none');
    for (const status of [408, 429, 500, 503]) expect(await read(() => Promise.resolve(answer('', { status }))), String(status)).toBe('unread');
    expect(await read(() => Promise.reject(new TypeError('failed')))).toBe('unread');
    expect(await read(() => Promise.resolve({ ok: true, headers: new Headers(), text: () => Promise.reject(new TypeError('cut off')) } as Response))).toBe('unread');
    await expect(read(() => Promise.resolve(answer('{')))).rejects.toThrow(LocalConfigError);
    expect(await readLocalConfig(host('ghostpay.example', () => Promise.reject(new Error('must not be called'))), signal)).toBe('none');
  });

  it('MRG-1: a checksum that the browser did not finish is no verdict on the file', async () => {
    const text = JSON.stringify(await rawLocalConfig());
    const read = () => readLocalConfig(host('localhost', () => Promise.resolve(answer(text))), signal);
    const digest = vi.spyOn(crypto.subtle, 'digest').mockRejectedValueOnce(new DOMException('stopped', 'AbortError'));
    expect(await read()).toBe('unread');
    digest.mockRestore();
    expect(await read()).toMatchObject({ rpcPath: '/rpc' });
  });

  it('refuses text that is not JSON and a file that is too large', async () => {
    await expect(loadLocalConfig(host('localhost', () => Promise.resolve(answer('{'))), signal)).rejects.toThrow(LocalConfigError);
    await expect(loadLocalConfig(host('localhost', () => Promise.resolve(answer(' '.repeat(70_000)))), signal)).rejects.toThrow(LocalConfigError);
  });

  it('RT-A02: refuses another chain, another status and every unknown or missing key', async () => {
    expect(await refused(await rawLocalConfig())).toBe('accepted');
    const cases: Record<string, (c: RawConfig) => void> = {
      'sepolia at the top': (c) => { c['chainId'] = 11155111; },
      'mainnet at the top': (c) => { c['chainId'] = 1; },
      'sepolia deployment': (c) => { c.deployment['chainId'] = 11155111; },
      'mainnet deployment': (c) => { c.deployment['chainId'] = 1; },
      'candidate status': (c) => { c.deployment['status'] = 'testnet-candidate'; },
      'approved status': (c) => { c.deployment['status'] = 'owner-approved'; },
      'another format': (c) => { c['format'] = 'ghostpay.railgun-local/v2'; },
      'another rpc path': (c) => { c['rpcPath'] = 'https://rpc.example'; },
      'negative block': (c) => { c['deploymentBlock'] = -1; },
      'block as text': (c) => { c['deploymentBlock'] = '3'; },
      'extra top key': (c) => { c['note'] = 'x'; },
      'missing approval': (c) => { delete (c as Record<string, unknown>)['approval']; },
      'extra deployment key': (c) => { c.deployment['owner'] = '0x0'; },
      'extra approval key': (c) => { c.approval['note'] = 'x'; },
      'approval for another chain as well': (c) => { c.approval['chainIds'] = [31337, 11155111]; },
      'no assets': (c) => { c.assets = []; },
      'five assets': (c) => { c.assets = Array.from({ length: 5 }, (_, i) => ({ address: `0x${String(i + 1).padStart(40, '0')}`, symbol: `T${String(i)}`, decimals: 6 })); },
      'extra asset key': (c) => { (c.assets[0] as Record<string, unknown>)['status'] = 'owner-approved'; },
      'asset address': (c) => { (c.assets[0] as Record<string, unknown>)['address'] = 'native'; },
      'the same asset twice': (c) => { c.assets = [...c.assets, ...c.assets]; },
    };
    for (const [name, change] of Object.entries(cases)) {
      const c = await rawLocalConfig();
      change(c);
      expect(await refused(c), name).toBe('refused');
    }
    for (const v of [null, [], 'x', 1]) expect(await refused(v)).toBe('refused');
  });

  it('gives a frozen config whose assets are synthetic and only on the local chain', async () => {
    const c = await parseLocalConfig(await rawLocalConfig());
    expect(Object.isFrozen(c)).toBe(true);
    expect(c.policy.chainIds).toEqual([31337]);
    expect(c.policy.assets.map((a) => [a.chainId, a.status])).toEqual([[31337, 'synthetic']]);
    expect(c.deploymentDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(c.approval.chainIds).toEqual([31337]);
  });

  it('describes the provider before it exists as the provider describes itself, except for the SDK versions', async () => {
    const { provider } = await harness({});
    const { provenance, ...rest } = provider.descriptor;
    const { provenance: own, ...ownRest } = railgunDescriptor(provider.deployment);
    expect(ownRest).toEqual(rest);
    expect(own).toEqual(provenance.slice(0, -1));
    expect(provenance.at(-1)).toMatch(/engine \d/);
  });
});
