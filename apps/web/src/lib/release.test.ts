import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeReleaseHash, computeReleaseHashOnce, entryScriptUrl } from './release';

describe('release hash', () => {
  it('hashes the same-origin entry script', async () => {
    const body = new TextEncoder().encode('abc');
    const r = await computeReleaseHash('./assets/index-1.js', () => Promise.resolve(new Response(body)), 'https://app.test');
    expect(r.file).toBe('index-1.js');
    expect(r.sha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  it('refuses cross-origin scripts and failed fetches', async () => {
    await expect(computeReleaseHash('https://evil.test/a.js', () => Promise.resolve(new Response('x')), 'https://app.test')).rejects.toThrow(/cross-origin/);
    await expect(computeReleaseHash('/a.js', () => Promise.resolve(new Response('x', { status: 404 })), 'https://app.test')).rejects.toThrow(/fetch failed/);
  });
  it('resolves the entry script against the document URL, so it stays inside a project sub-path', async () => {
    const urls: string[] = [];
    const fetchFn = (url: string): Promise<Response> => { urls.push(url); return Promise.resolve(new Response('abc')); };
    const r = await computeReleaseHash('./assets/index-1.js', fetchFn, 'https://owner.github.io/GhostPay/');
    expect(urls).toEqual(['https://owner.github.io/GhostPay/assets/index-1.js']);
    expect(r.file).toBe('index-1.js');
    // A document URL with a fragment or a file name resolves the same way.
    await computeReleaseHash('./assets/index-1.js', fetchFn, 'https://owner.github.io/GhostPay/index.html#gpi=v1.x');
    expect(urls[1]).toBe('https://owner.github.io/GhostPay/assets/index-1.js');
    // Another origin is still refused, whatever the path.
    await expect(computeReleaseHash('https://owner2.github.io/GhostPay/assets/a.js', fetchFn, 'https://owner.github.io/GhostPay/')).rejects.toThrow(/cross-origin/);
  });
  it('finds the entry script in a document', () => {
    const doc = { querySelectorAll: () => [{ getAttribute: () => './assets/index-1.js' }, { getAttribute: () => null }] } as unknown as Document;
    expect(entryScriptUrl(doc)).toBe('./assets/index-1.js');
    expect(entryScriptUrl({ querySelectorAll: () => [] } as unknown as Document)).toBeUndefined();
  });
});

describe('release hash network isolation', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('forbids redirects and browser credentials on the automatic startup fetch', async () => {
    const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() => Promise.resolve(new Response('abc')));
    await computeReleaseHash('/assets/entry.js', fetchFn, 'https://app.test/');
    expect(fetchFn).toHaveBeenCalledWith('https://app.test/assets/entry.js', expect.objectContaining({
      mode: 'same-origin', redirect: 'error', credentials: 'omit', cache: 'no-store',
      referrerPolicy: 'no-referrer',
    }));
    expect(fetchFn.mock.calls[0]?.[1].signal).toBeInstanceOf(AbortSignal);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it.each([
    'https://user:secret@app.test/assets/entry.js',
    '/assets/entry.js#private-identifier',
    'data:text/javascript,private-identifier',
    'file:///private-identifier.js',
  ])('rejects an unsafe script URL before dispatch: %s', async (url) => {
    const fetchFn = vi.fn(() => Promise.resolve(new Response('abc')));
    await expect(computeReleaseHash(url, fetchFn, 'https://app.test/')).rejects.toThrow();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('never exposes an invalid base URL or a transport exception in errors', async () => {
    const secret = 'private-identifier-0x123';
    const fetchFn = vi.fn(() => Promise.reject(new Error(secret)));
    for (const base of ['https://app.test/', secret]) {
      const error: unknown = await computeReleaseHash('/entry.js', fetchFn, base).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain(secret);
    }
  });

  it('rejects a redirected response even if an injected fetch ignores redirect policy', async () => {
    const res = new Response('abc');
    Object.defineProperty(res, 'redirected', { value: true });
    await expect(computeReleaseHash('/entry.js', () => Promise.resolve(res), 'https://app.test/')).rejects.toThrow();
  });

  it('refuses a foreign final response URL without hashing it', async () => {
    const res = new Response('abc');
    Object.defineProperty(res, 'url', { value: 'https://foreign.test/private-identifier' });
    await expect(computeReleaseHash('/entry.js', () => Promise.resolve(res), 'https://app.test/')).rejects.toThrow();
  });

  it('rejects declared oversized assets before reading their body', async () => {
    const res = new Response('abc', { headers: { 'content-length': String(8 * 1024 * 1024 + 1) } });
    await expect(computeReleaseHash('/entry.js', () => Promise.resolve(res), 'https://app.test/')).rejects.toThrow();
    expect(res.body?.locked).toBe(false);
  });

  it('settles on deadline when fetch ignores abort, without retrying', async () => {
    vi.useFakeTimers();
    const fetchFn = vi.fn(() => new Promise<Response>(() => undefined));
    const settled = vi.fn();
    void computeReleaseHash('/entry.js', fetchFn, 'https://app.test/').then(settled, settled);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(settled).toHaveBeenCalledWith(expect.any(Error));
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('settles on stalled-body timeout even when cancellation never resolves', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const res = new Response(new ReadableStream<Uint8Array>({ cancel }));
    const settled = vi.fn();
    void computeReleaseHash('/entry.js', () => Promise.resolve(res), 'https://app.test/').then(settled, settled);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(settled).toHaveBeenCalledWith(expect.any(Error));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(res.body?.locked).toBe(false);
  });

  it('rejects streamed overflow immediately despite a stalled cancel promise', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => undefined));
    const res = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(8 * 1024 * 1024 + 1)); },
      cancel,
    }));
    const settled = vi.fn();
    void computeReleaseHash('/entry.js', () => Promise.resolve(res), 'https://app.test/').then(settled, settled);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(expect.any(Error));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(res.body?.locked).toBe(false);
  });

  it('does not expose a custom reader cleanup error or lose an otherwise valid hash', async () => {
    const res = new Response('abc');
    const stream = res.body as ReadableStream<Uint8Array>;
    const reader = stream.getReader();
    const release = reader.releaseLock.bind(reader);
    vi.spyOn(stream, 'getReader').mockReturnValue(reader);
    vi.spyOn(reader, 'releaseLock').mockImplementation(() => { release(); throw new Error('private-cleanup-identifier'); });
    await expect(computeReleaseHash('/entry.js', () => Promise.resolve(res), 'https://app.test/'))
      .resolves.toMatchObject({ sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' });
  });

  it('cancels a response arriving after the deadline without reading it', async () => {
    vi.useFakeTimers();
    let complete: ((res: Response) => void) | undefined;
    const settled = vi.fn();
    void computeReleaseHash('/entry.js', () => new Promise<Response>((resolve) => { complete = resolve; }), 'https://app.test/')
      .then(settled, settled);
    await vi.advanceTimersByTimeAsync(15_001);
    expect(settled).toHaveBeenCalledWith(expect.any(Error));
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel });
    const getReader = vi.spyOn(stream, 'getReader');
    complete?.(new Response(stream));
    await vi.advanceTimersByTimeAsync(0);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(getReader).not.toHaveBeenCalled();
  });
});

// W4 / B4.5: Home asks for the entry script hash on every mount. Over Tor that is seconds of latency per visit to
// Home; the running release cannot change during one page load, so computeReleaseHashOnce reads it once per fetchFn,
// cache mode and resolved script URL.
describe('release hash is read once per page load', () => {
  const ok = (): Promise<Response> => Promise.resolve(new Response('abc'));
  const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

  it('downloads the script once and hands every caller the same answer', async () => {
    const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(ok);
    const first = await computeReleaseHashOnce('./assets/index-1.js', fetchFn, 'https://app.test/');
    const second = await computeReleaseHashOnce('./assets/index-1.js', fetchFn, 'https://app.test/');
    expect(first.sha256).toBe(ABC);
    expect(second).toEqual(first);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('shares one download between callers that start before it finishes', async () => {
    const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(ok);
    const all = await Promise.all([1, 2, 3].map(() => computeReleaseHashOnce('./assets/index-1.js', fetchFn, 'https://app.test/')));
    expect(new Set(all.map((r) => r.sha256))).toEqual(new Set([ABC]));
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('never remembers a failure: the next caller tries again', async () => {
    let calls = 0;
    const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() => {
      calls++;
      return Promise.resolve(calls === 1 ? new Response('no', { status: 503 }) : new Response('abc'));
    });
    await expect(computeReleaseHashOnce('./assets/index-1.js', fetchFn, 'https://app.test/')).rejects.toThrow(/fetch failed/);
    expect((await computeReleaseHashOnce('./assets/index-1.js', fetchFn, 'https://app.test/')).sha256).toBe(ABC);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('keeps separate answers for another script, another base URL and another fetch function', async () => {
    const fetchA = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(ok);
    const fetchB = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(ok);
    await computeReleaseHashOnce('./assets/index-1.js', fetchA, 'https://app.test/');
    await computeReleaseHashOnce('./assets/index-2.js', fetchA, 'https://app.test/');
    await computeReleaseHashOnce('./assets/index-1.js', fetchA, 'https://app.test/sub/');
    await computeReleaseHashOnce('./assets/index-1.js', fetchB, 'https://app.test/');
    expect(fetchA).toHaveBeenCalledTimes(3);
    expect(fetchB).toHaveBeenCalledTimes(1);
  });

  it('does not split the cache on the document fragment, and never keeps it', async () => {
    const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(ok);
    await computeReleaseHashOnce('./assets/index-1.js', fetchFn, 'https://app.test/#gpi=v1.SECRET');
    await computeReleaseHashOnce('./assets/index-1.js', fetchFn, 'https://app.test/');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fetchFn.mock.calls[0]?.[0]).toBe('https://app.test/assets/index-1.js');
    expect(JSON.stringify(fetchFn.mock.calls)).not.toContain('SECRET');
  });

  it('rejects a malformed base URL without fetching', async () => {
    const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(ok);
    await expect(computeReleaseHashOnce('./a.js', fetchFn, 'not a url')).rejects.toThrow(/script URL rejected/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('still checks the document origin after caching an absolute entry URL', async () => {
    const fetchFn = vi.fn(ok);
    const script = 'https://app.test/assets/entry.js';
    await expect(computeReleaseHashOnce(script, fetchFn, 'https://app.test/')).resolves.toMatchObject({ sha256: ABC });
    await expect(computeReleaseHashOnce(script, fetchFn, 'https://other.test/')).rejects.toThrow(/cross-origin/);
    await expect(computeReleaseHashOnce(script, fetchFn, 'https://app.test/path/')).resolves.toMatchObject({ sha256: ABC });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('does not share a pending refusal with a same-origin document', async () => {
    const fetchFn = vi.fn(ok);
    const script = 'https://app.test/assets/entry.js';
    const refused = computeReleaseHashOnce(script, fetchFn, 'https://other.test/');
    const allowed = computeReleaseHashOnce(script, fetchFn, 'https://app.test/');
    await Promise.all([
      expect(refused).rejects.toThrow(/cross-origin/),
      expect(allowed).resolves.toMatchObject({ sha256: ABC }),
    ]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('still refuses what the uncached read refuses, every time', async () => {
    const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(ok);
    for (let i = 0; i < 2; i++) await expect(computeReleaseHashOnce('https://evil.test/a.js', fetchFn, 'https://app.test/')).rejects.toThrow(/cross-origin/);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('forwards cache mode and keeps distinct cache entries per mode', async () => {
    const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(ok);
    await computeReleaseHashOnce('./assets/index-1.js', fetchFn, 'https://app.test/');
    await computeReleaseHashOnce('./assets/index-1.js', fetchFn, 'https://app.test/', { cache: 'no-cache' });
    await computeReleaseHashOnce('./assets/index-1.js', fetchFn, 'https://app.test/', { cache: 'no-cache' });
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(fetchFn.mock.calls[0]?.[1]).toMatchObject({ cache: 'no-store' });
    expect(fetchFn.mock.calls[1]?.[1]).toMatchObject({ cache: 'no-cache' });
  });
});
