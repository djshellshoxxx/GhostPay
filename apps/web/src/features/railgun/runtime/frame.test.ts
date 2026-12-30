// @vitest-environment jsdom
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RuntimeHostError, checkRuntimeFiles, createRuntimeStarter } from './frame';

const HOST = 'ghostpay.railgun-runtime.host';
const hash = (s: string): string => bytesToHex(sha256(new TextEncoder().encode(s)));
const INDEX = '<!doctype html><title>runtime</title>';
const HOST_JS = 'export {};';
const manifest = (over: Record<string, unknown> = {}): string => JSON.stringify({ format: 'ghostpay.railgun-runtime-manifest/v1', host: { sha256: hash(HOST_JS) }, index: { sha256: hash(INDEX) }, protocol: 1, ...over });
type Files = Record<string, string | Response>;
const files = (over: Files = {}): Files => ({ './railgun-runtime/manifest.json': manifest(), './railgun-runtime/index.html': INDEX, './railgun-runtime/host.js': HOST_JS, ...over });
const fetchOf = (f: Files) => vi.fn((path: string) => {
  const v = f[path];
  return v === undefined ? Promise.resolve(new Response('', { status: 404 })) : Promise.resolve(typeof v === 'string' ? new Response(v) : v);
});
const signal = new AbortController().signal;

describe('runtime files', () => {
  it('T1: passes only when the manifest has the pinned hash and names the page and the host script', async () => {
    const f = files();
    const fetch = fetchOf(f);
    expect(await checkRuntimeFiles(fetch, hash(manifest()), signal)).toBe('ok');
    expect(fetch.mock.calls.map((c) => c[0]).sort()).toEqual(Object.keys(f).sort());
    expect(fetch.mock.calls.every((c) => JSON.stringify(Object.keys((c as unknown[])[1] as object).sort()) === '["credentials","redirect","signal"]')).toBe(true);
  });
  it('T1: reports a missing runtime and a changed one', async () => {
    const pin = hash(manifest());
    expect(await checkRuntimeFiles(fetchOf({}), pin, signal)).toBe('no-runtime');
    expect(await checkRuntimeFiles(vi.fn(() => Promise.reject(new TypeError('x'))), pin, signal)).toBe('no-runtime');
    expect(await checkRuntimeFiles(fetchOf(files({ './railgun-runtime/manifest.json': new Response(INDEX, { headers: { 'content-type': 'text/html' } }) })), pin, signal)).toBe('no-runtime');
    const one = fetchOf(files());
    expect(await checkRuntimeFiles(one, 'ab'.repeat(32), signal)).toBe('runtime-mismatch');
    expect(one).toHaveBeenCalledTimes(1); // nothing else is read from a runtime with another hash
    expect(await checkRuntimeFiles(fetchOf(files({ './railgun-runtime/index.html': `${INDEX} ` })), pin, signal)).toBe('runtime-mismatch');
    expect(await checkRuntimeFiles(fetchOf(files({ './railgun-runtime/host.js': 'alert(1)' })), pin, signal)).toBe('runtime-mismatch');
    for (const bad of ['not json', '{}', manifest({ host: { sha256: 'x' } }), manifest({ index: null })]) {
      expect(await checkRuntimeFiles(fetchOf(files({ './railgun-runtime/manifest.json': bad })), hash(bad), signal), bad).toBe('runtime-mismatch');
    }
  });
});

describe('runtime frame', () => {
  let held = false;
  const locks = { request: vi.fn((name: string, o: LockOptions, run: (l: unknown) => unknown) => Promise.resolve(run(held || name !== 'ghostpay.railgun.v1.engine' || o.ifAvailable !== true ? null : { name }))) };
  const pin = hash(manifest());
  const starter = (over: Partial<Parameters<typeof createRuntimeStarter>[0]> = {}) => createRuntimeStarter({ window, fetch: fetchOf(files()), pin, locks: () => locks as unknown as LockManager, ...over });
  const frames = (): HTMLIFrameElement[] => [...document.querySelectorAll('iframe')];
  const say = (data: unknown, over: { source?: unknown; origin?: string } = {}): void => {
    const source = 'source' in over ? over.source : frames()[0]?.contentWindow;
    window.dispatchEvent(new MessageEvent('message', { data, origin: over.origin ?? location.origin, source: source as Window }));
  };
  const ready = { p: HOST, v: 1, t: 'host-ready' };
  /** Starts, waits for the frame and lets its page say that it is ready. */
  const open = async (go = starter()) => {
    const done = go();
    done.catch(() => undefined);
    await vi.waitFor(() => { expect(frames()).toHaveLength(1); });
    const post = vi.spyOn(frames()[0]?.contentWindow as Window, 'postMessage').mockImplementation(() => undefined);
    say(ready);
    await vi.waitFor(() => { expect(post).toHaveBeenCalled(); });
    const [message, origin, ports] = post.mock.calls[0] as unknown as [{ epoch: string }, string, MessagePort[]];
    return { done, post, message, origin, ports };
  };
  const failure = async (p: Promise<unknown>): Promise<string> => p.then(() => 'started', (e: unknown) => (e instanceof RuntimeHostError ? e.code : `other: ${String(e)}`));

  beforeEach(() => { held = false; vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 5 }); });
  afterEach(() => { vi.useRealTimers(); document.body.replaceChildren(); vi.restoreAllMocks(); });

  it('T1: makes one hidden frame of this origin and hands one port over, bound to a new epoch and the pinned manifest', async () => {
    const s = await open();
    const frame = frames()[0] as HTMLIFrameElement;
    expect([frame.getAttribute('src'), frame.hidden, frame.getAttribute('aria-hidden'), frame.tabIndex, frame.title !== '']).toEqual(['./railgun-runtime/index.html', true, 'true', -1, true]);
    expect(s.message).toEqual({ p: HOST, v: 1, t: 'start', epoch: expect.stringMatching(/^[0-9a-f]{32}$/) as string, manifestSha256: pin });
    expect(s.origin).toBe(location.origin);
    expect(s.ports).toHaveLength(1);
    say({ p: HOST, v: 1, t: 'started', epoch: s.message.epoch });
    const i = await s.done;
    expect(i.epoch).toBe(s.message.epoch);
    expect(s.post).toHaveBeenCalledTimes(1);
    say(ready); // a page that loads again does not get a second start
    expect(s.post).toHaveBeenCalledTimes(1);
  });

  it('T1: makes no frame when a file does not match', async () => {
    expect(await failure(starter({ pin: 'ab'.repeat(32) })())).toBe('runtime-mismatch');
    expect(await failure(starter({ fetch: fetchOf({}) })())).toBe('no-runtime');
    expect(frames()).toEqual([]);
  });

  it('T1: ignores messages from another window, another origin, with other keys or for another epoch', async () => {
    const s = await open();
    const started = { p: HOST, v: 1, t: 'started', epoch: s.message.epoch };
    let done = false;
    void s.done.then(() => { done = true; });
    say(started, { source: window });
    say(started, { source: null });
    say(started, { origin: 'https://evil.example' });
    say({ ...started, extra: 1 });
    say({ ...started, v: 2 });
    say({ ...started, p: 'x' });
    say({ ...started, epoch: 'f'.repeat(32) });
    say('started');
    say(null);
    await vi.advanceTimersByTimeAsync(50);
    expect(done).toBe(false);
    say(started);
    await s.done;
    expect(done).toBe(true);
  });

  it('removes the frame and names the reason when the host refuses', async () => {
    for (const code of ['manifest', 'worker', 'csp']) {
      const s = await open();
      say({ p: HOST, v: 1, t: 'refused', epoch: s.message.epoch, code });
      expect(await failure(s.done)).toBe(code);
      expect(frames()).toEqual([]);
    }
  });

  it('start settles within its own limits when the page or the worker never answers', async () => {
    const quiet = starter()();
    const first = failure(quiet);
    await vi.waitFor(() => { expect(frames()).toHaveLength(1); });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toBe('timeout');
    expect(frames()).toEqual([]);

    const s = await open();
    const second = failure(s.done);
    await vi.advanceTimersByTimeAsync(35_000);
    expect(await second).toBe('timeout');
    expect(frames()).toEqual([]);

    const files = failure(starter({ fetch: vi.fn((_p: string, o: { signal: AbortSignal }) => new Promise<Response>((_, no) => { o.signal.addEventListener('abort', () => { no(new Error('aborted')); }); })) })());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await files).toBe('no-runtime');
  });

  const started = async () => {
    const s = await open();
    say({ p: HOST, v: 1, t: 'started', epoch: s.message.epoch });
    return { ...s, instance: await s.done };
  };

  it('terminate asks the host, removes the frame and waits until the engine lock is free', async () => {
    const s = await started();
    held = true;
    let over = false;
    const end = s.instance.terminate().then(() => { over = true; });
    expect(s.post.mock.calls[1]).toEqual([{ p: HOST, v: 1, t: 'terminate', epoch: s.message.epoch }, location.origin]);
    say({ p: HOST, v: 1, t: 'terminated', epoch: s.message.epoch });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(frames()).toEqual([]);
    expect(over).toBe(false);
    held = false;
    await vi.advanceTimersByTimeAsync(200);
    await end;
    expect(over).toBe(true);
  });

  it('terminate removes the frame also when the host does not answer, and rejects when the lock stays', async () => {
    const s = await started();
    held = true;
    const end = failure(s.instance.terminate());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(frames()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_500);
    expect(await end).toBe('timeout');
  });

  it('terminate runs once', async () => {
    const s = await started();
    const [a, b] = [s.instance.terminate(), s.instance.terminate()];
    say({ p: HOST, v: 1, t: 'terminated', epoch: s.message.epoch });
    await vi.advanceTimersByTimeAsync(200);
    await Promise.all([a, b]);
    expect(s.post).toHaveBeenCalledTimes(2);
  });

  it('rejects the end of a runtime when the browser has no lock manager to prove it', async () => {
    const s = await open(starter({ locks: () => undefined }));
    say({ p: HOST, v: 1, t: 'started', epoch: s.message.epoch });
    const end = failure((await s.done).terminate());
    say({ p: HOST, v: 1, t: 'terminated', epoch: s.message.epoch });
    await vi.advanceTimersByTimeAsync(11_000);
    expect(await end).toBe('timeout');
  });
});
