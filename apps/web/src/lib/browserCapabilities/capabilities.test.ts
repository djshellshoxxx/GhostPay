import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CAPABILITY_IDS,
  INTERACTIVE_PROBES,
  findCapability,
  PASSIVE_PROBES,
  runCapabilityProbes,
  type CapabilityId,
  type CapabilityResult,
} from './index';
import { memoryIndexedDb } from '../../test/memoryIndexedDb';
import { domError, fakeDocument, fakeStorage, healthyGlobals, withThrowingGetter } from './capabilities.testutil';

afterEach(() => { vi.useRealTimers(); });

const run = (g: object, include?: readonly CapabilityId[], timeoutMs?: number): Promise<readonly CapabilityResult[]> =>
  runCapabilityProbes(g, { ...(include !== undefined ? { include } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) });

describe('report shape', () => {
  it('reports every passive capability in canonical order and leaves the interactive one out by default', async () => {
    const report = await run(healthyGlobals());
    expect(report.map((r) => r.id)).toEqual(CAPABILITY_IDS.filter((id) => PASSIVE_PROBES.includes(id)));
    expect(report.some((r) => r.id === 'canvasReadback')).toBe(false);
    expect(INTERACTIVE_PROBES).toEqual(['canvasReadback']);
  });

  it('reports a fully capable browser as available, with presence-only where a probe would prompt or have side effects', async () => {
    const report = await run(healthyGlobals(), [...CAPABILITY_IDS]);
    expect(report.every((r) => r.status === 'available')).toBe(true);
    const reasons = Object.fromEntries(report.map((r) => [r.id, r.reason]));
    expect(reasons).toMatchObject({
      secureContext: 'ok', webCrypto: 'ok', indexedDb: 'ok', localStorage: 'ok', sessionStorage: 'ok', blobDownload: 'ok',
      canvasReadback: 'ok', webAssembly: 'ok',
      storageEstimate: 'presence-only', worker: 'presence-only', clipboardWrite: 'presence-only', clipboardRead: 'presence-only', camera: 'presence-only',
    });
  });

  it('runs only the requested probes, once each, in canonical order', async () => {
    const report = await run(healthyGlobals(), ['worker', 'secureContext', 'worker']);
    expect(report.map((r) => r.id)).toEqual(['secureContext', 'worker']);
  });

  it('never exercises prompting or side-effecting APIs (clipboard, camera, worker, storage estimate)', async () => {
    const globals = healthyGlobals();
    await run(globals, [...CAPABILITY_IDS]);
    const { writeText, readText, getUserMedia, estimate, worker } = globals.spies;
    for (const spy of [writeText, readText, getUserMedia, estimate, worker]) expect(spy).not.toHaveBeenCalled();
  });

  it('does not touch the canvas unless the interactive probe is requested (Tor Browser can prompt on canvas data extraction)', async () => {
    const globals = healthyGlobals();
    await run(globals);
    expect(globals.document.created).not.toContain('canvas');
    await run(globals, ['canvasReadback']);
    expect(globals.document.created).toContain('canvas');
  });
});

describe('secure context', () => {
  it.each([
    [true, 'available', 'ok'],
    [false, 'unavailable', 'insecure-context'],
    [undefined, 'unavailable', 'absent'],
    ['yes', 'unavailable', 'absent'],
  ] as const)('isSecureContext %s -> %s/%s', async (value, status, reason) => {
    const report = await run({ isSecureContext: value }, ['secureContext']);
    expect(report).toEqual([{ id: 'secureContext', status, reason }]);
  });
});

describe('web crypto', () => {
  it('is unavailable when crypto.subtle is absent, and says insecure context when that is the cause', async () => {
    expect(await run({ crypto: {} }, ['webCrypto'])).toEqual([{ id: 'webCrypto', status: 'unavailable', reason: 'absent' }]);
    expect(await run({ crypto: {}, isSecureContext: false }, ['webCrypto'])).toEqual([{ id: 'webCrypto', status: 'unavailable', reason: 'insecure-context' }]);
    expect(await run({}, ['webCrypto'])).toEqual([{ id: 'webCrypto', status: 'unavailable', reason: 'absent' }]);
  });

  it('refuses to trust a SHA-256 that fails the known-answer test', async () => {
    const wrong = { subtle: { digest: () => Promise.resolve(new Uint8Array(32).buffer), importKey: () => Promise.reject(new Error('unused')) } };
    expect(await run({ crypto: wrong }, ['webCrypto'])).toEqual([{ id: 'webCrypto', status: 'unavailable', reason: 'mismatch' }]);
  });

  it('is unavailable (threw) when digest rejects and never leaks the rejection', async () => {
    const rejecting = { subtle: { digest: () => Promise.reject(domError('OperationError')) } };
    const report = await run({ crypto: rejecting }, ['webCrypto']);
    expect(report).toEqual([{ id: 'webCrypto', status: 'unavailable', reason: 'threw' }]);
    expect(JSON.stringify(report)).not.toContain('SYNTHETIC');
  });

  it('is degraded when SHA-256 works but AES-GCM does not', async () => {
    const subtle = globalThis.crypto.subtle;
    const partial = { subtle: { digest: subtle.digest.bind(subtle), importKey: () => Promise.reject(domError('NotSupportedError')) } };
    expect(await run({ crypto: partial }, ['webCrypto'])).toEqual([{ id: 'webCrypto', status: 'degraded', reason: 'partial' }]);
  });

  it('is unavailable (timeout) when digest never settles', async () => {
    vi.useFakeTimers();
    const hanging = { subtle: { digest: () => new Promise<ArrayBuffer>(() => undefined) } };
    const pending = run({ crypto: hanging }, ['webCrypto'], 50);
    await vi.advanceTimersByTimeAsync(60);
    expect(await pending).toEqual([{ id: 'webCrypto', status: 'unavailable', reason: 'timeout' }]);
  });

  it('treats a throwing crypto getter as access denied', async () => {
    const g = withThrowingGetter({}, 'crypto', 'SecurityError');
    expect(await run(g, ['webCrypto'])).toEqual([{ id: 'webCrypto', status: 'unavailable', reason: 'access-denied' }]);
  });
});

describe.each(['localStorage', 'sessionStorage'] as const)('%s', (name) => {
  it('round-trips and leaves no probe data behind', async () => {
    const globals = healthyGlobals();
    const store = globals[name] as ReturnType<typeof fakeStorage>;
    expect(await run(globals, [name])).toEqual([{ id: name, status: 'available', reason: 'ok' }]);
    expect(store.entries.size).toBe(0);
  });

  it('is unavailable (access-denied) when the getter throws SecurityError, as with site data blocked', async () => {
    const g = withThrowingGetter({}, name, 'SecurityError');
    expect(await run(g, [name])).toEqual([{ id: name, status: 'unavailable', reason: 'access-denied' }]);
  });

  it('is unavailable (absent) when the browser returns null or nothing', async () => {
    expect(await run({ [name]: null }, [name])).toEqual([{ id: name, status: 'unavailable', reason: 'absent' }]);
    expect(await run({}, [name])).toEqual([{ id: name, status: 'unavailable', reason: 'absent' }]);
  });

  it('is unavailable (access-denied) when writes throw SecurityError', async () => {
    const g = { crypto: globalThis.crypto, [name]: fakeStorage({ setItem: () => { throw domError('SecurityError'); } }) };
    expect(await run(g, [name])).toEqual([{ id: name, status: 'unavailable', reason: 'access-denied' }]);
  });

  it('reports quota exhaustion separately from denial', async () => {
    const g = { crypto: globalThis.crypto, [name]: fakeStorage({ setItem: () => { throw domError('QuotaExceededError'); } }) };
    expect(await run(g, [name])).toEqual([{ id: name, status: 'unavailable', reason: 'quota-exceeded' }]);
  });

  it('does not trust storage that reads back something else', async () => {
    const g = { crypto: globalThis.crypto, [name]: fakeStorage({ getItem: () => 'other' }) };
    expect(await run(g, [name])).toEqual([{ id: name, status: 'unavailable', reason: 'mismatch' }]);
  });

  it('is degraded (cleanup-failed) when the probe key cannot be removed', async () => {
    const g = { crypto: globalThis.crypto, [name]: fakeStorage({ removeItem: () => { throw domError('SecurityError'); } }) };
    expect(await run(g, [name])).toEqual([{ id: name, status: 'degraded', reason: 'cleanup-failed' }]);
  });

  it('is degraded (cleanup-failed) when removal silently leaves the probe key readable', async () => {
    const entries = new Map<string, string>();
    const g = { crypto: globalThis.crypto, [name]: { setItem: (k: string, v: string) => { entries.set(k, v); }, getItem: (k: string) => entries.get(k) ?? null, removeItem: () => undefined } };
    expect(await run(g, [name])).toEqual([{ id: name, status: 'degraded', reason: 'cleanup-failed' }]);
  });

  it('does not run a named probe without cryptographic randomness (another tab could share the name)', async () => {
    const globals = healthyGlobals();
    globals['crypto'] = {};
    expect(await run(globals, [name])).toEqual([{ id: name, status: 'unavailable', reason: 'no-randomness' }]);
  });

  it('uses a different random key each run', async () => {
    const keys: string[] = [];
    const g = { crypto: globalThis.crypto, [name]: fakeStorage({ setItem: (key) => { keys.push(key); } , getItem: () => 'ghostpay-capability-probe' }) };
    await run(g, [name]);
    await run(g, [name]);
    expect(new Set(keys).size).toBe(2);
  });
});

describe('indexedDb', () => {
  it('round-trips against a working factory and deletes the probe database', async () => {
    const globals = healthyGlobals();
    expect(await run(globals, ['indexedDb'])).toEqual([{ id: 'indexedDb', status: 'available', reason: 'ok' }]);
  });

  it('is unavailable (absent) when the factory is undefined or null, as with IndexedDB disabled', async () => {
    expect(await run({ crypto: globalThis.crypto }, ['indexedDb'])).toEqual([{ id: 'indexedDb', status: 'unavailable', reason: 'absent' }]);
    expect(await run({ crypto: globalThis.crypto, indexedDB: null }, ['indexedDb'])).toEqual([{ id: 'indexedDb', status: 'unavailable', reason: 'absent' }]);
  });

  it('is unavailable (access-denied) when open throws SecurityError synchronously', async () => {
    const indexedDB = { open: () => { throw domError('SecurityError'); }, deleteDatabase: () => ({}) };
    expect(await run({ crypto: globalThis.crypto, indexedDB }, ['indexedDb'])).toEqual([{ id: 'indexedDb', status: 'unavailable', reason: 'access-denied' }]);
  });

  it('is unavailable when the open request errors', async () => {
    const indexedDB = {
      open: () => { const request: { onerror?: () => void } = {}; queueMicrotask(() => { request.onerror?.(); }); return request; },
      deleteDatabase: () => ({}),
    };
    expect(await run({ crypto: globalThis.crypto, indexedDB }, ['indexedDb'])).toEqual([{ id: 'indexedDb', status: 'unavailable', reason: 'threw' }]);
  });

  it('is unavailable (timeout) when the open request never answers', async () => {
    vi.useFakeTimers();
    const indexedDB = { open: () => ({}), deleteDatabase: () => ({}) };
    const pending = run({ crypto: globalThis.crypto, indexedDB }, ['indexedDb'], 50);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toEqual([{ id: 'indexedDb', status: 'unavailable', reason: 'timeout' }]);
  });

  it('closes a connection that arrives after the deadline so the probe database can be deleted', async () => {
    vi.useFakeTimers();
    const close = vi.fn();
    let request: { result?: unknown; onsuccess?: () => void } = {};
    const indexedDB = { open: () => { request = {}; return request; }, deleteDatabase: () => ({}) };
    const pending = run({ crypto: globalThis.crypto, indexedDB }, ['indexedDb'], 50);
    await vi.advanceTimersByTimeAsync(200);
    expect(await pending).toEqual([{ id: 'indexedDb', status: 'unavailable', reason: 'timeout' }]);
    request.result = { close, createObjectStore: () => ({}) };
    request.onsuccess?.();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('is degraded (cleanup-failed) when the working probe database cannot be deleted', async () => {
    const real = memoryIndexedDb();
    const indexedDB = { open: real.open.bind(real), deleteDatabase: () => { const request: { onerror?: () => void } = {}; queueMicrotask(() => { request.onerror?.(); }); return request; } };
    expect(await run({ crypto: globalThis.crypto, indexedDB }, ['indexedDb'])).toEqual([{ id: 'indexedDb', status: 'degraded', reason: 'cleanup-failed' }]);
  });

  it('does not run without cryptographic randomness', async () => {
    const globals = healthyGlobals();
    globals['crypto'] = undefined;
    expect(await run(globals, ['indexedDb'])).toEqual([{ id: 'indexedDb', status: 'unavailable', reason: 'no-randomness' }]);
  });

  it('is unavailable (absent) when the factory cannot delete databases, so a probe could never clean up', async () => {
    const indexedDB = { open: () => ({}) };
    expect(await run({ crypto: globalThis.crypto, indexedDB }, ['indexedDb'])).toEqual([{ id: 'indexedDb', status: 'unavailable', reason: 'absent' }]);
  });
});

describe('storage estimate, worker, camera, webAssembly (presence)', () => {
  it('reports each as unavailable (absent) when the API is missing', async () => {
    const report = await run({ navigator: {} }, ['storageEstimate', 'worker', 'camera', 'webAssembly']);
    expect(report).toEqual([
      { id: 'storageEstimate', status: 'unavailable', reason: 'absent' },
      { id: 'worker', status: 'unavailable', reason: 'absent' },
      { id: 'camera', status: 'unavailable', reason: 'absent' },
      { id: 'webAssembly', status: 'unavailable', reason: 'absent' },
    ]);
  });

  it('says insecure-context for the camera when the page is not a secure context', async () => {
    expect(await run({ isSecureContext: false, navigator: {} }, ['camera'])).toEqual([{ id: 'camera', status: 'unavailable', reason: 'insecure-context' }]);
  });

  it('is unavailable when navigator itself is missing or throws on access', async () => {
    expect(await run({}, ['camera', 'clipboardWrite', 'clipboardRead', 'storageEstimate'])).toEqual([
      { id: 'storageEstimate', status: 'unavailable', reason: 'absent' },
      { id: 'clipboardWrite', status: 'unavailable', reason: 'absent' },
      { id: 'clipboardRead', status: 'unavailable', reason: 'absent' },
      { id: 'camera', status: 'unavailable', reason: 'absent' },
    ]);
    const g = withThrowingGetter({}, 'navigator', 'SecurityError');
    expect((await run(g, ['camera']))[0]).toEqual({ id: 'camera', status: 'unavailable', reason: 'access-denied' });
  });

  it('is degraded when WebAssembly exists but cannot validate the smallest module', async () => {
    expect(await run({ WebAssembly: { validate: () => { throw domError('CompileError'); } } }, ['webAssembly'])).toEqual([{ id: 'webAssembly', status: 'degraded', reason: 'threw' }]);
    expect(await run({ WebAssembly: { validate: () => false } }, ['webAssembly'])).toEqual([{ id: 'webAssembly', status: 'degraded', reason: 'mismatch' }]);
    expect(await run({ WebAssembly: {} }, ['webAssembly'])).toEqual([{ id: 'webAssembly', status: 'unavailable', reason: 'absent' }]);
  });
});

describe('clipboard', () => {
  const clip = (extra: Record<string, unknown>, permissions?: unknown) => ({ navigator: { clipboard: extra, ...(permissions !== undefined ? { permissions } : {}) } });

  it('is unavailable (absent) when the clipboard API or a method is missing', async () => {
    expect(await run(clip({}), ['clipboardWrite', 'clipboardRead'])).toEqual([
      { id: 'clipboardWrite', status: 'unavailable', reason: 'absent' },
      { id: 'clipboardRead', status: 'unavailable', reason: 'absent' },
    ]);
    expect(await run(clip({ writeText: () => undefined }), ['clipboardWrite', 'clipboardRead'])).toEqual([
      { id: 'clipboardWrite', status: 'available', reason: 'presence-only' },
      { id: 'clipboardRead', status: 'unavailable', reason: 'absent' },
    ]);
  });

  it('is unavailable (access-denied) when the permission is already denied, without prompting or touching the clipboard', async () => {
    const writeText = vi.fn();
    const readText = vi.fn();
    const query = vi.fn(({ name }: { name: string }) => Promise.resolve({ state: name === 'clipboard-read' ? 'denied' : 'granted' }));
    const report = await run(clip({ writeText, readText }, { query }), ['clipboardWrite', 'clipboardRead']);
    expect(report).toEqual([
      { id: 'clipboardWrite', status: 'available', reason: 'presence-only' },
      { id: 'clipboardRead', status: 'unavailable', reason: 'access-denied' },
    ]);
    expect(writeText).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
  });

  it('treats an unsupported permission name (Firefox throws TypeError) as unknown, not as denied', async () => {
    const query = () => Promise.reject(new TypeError('not a valid value for enumeration PermissionName'));
    const report = await run(clip({ writeText: () => undefined, readText: () => undefined }, { query }), ['clipboardWrite', 'clipboardRead']);
    expect(report.map((r) => r.status)).toEqual(['available', 'available']);
  });

  it('says insecure-context when the page is insecure and the clipboard is missing', async () => {
    expect(await run({ isSecureContext: false, navigator: {} }, ['clipboardWrite'])).toEqual([{ id: 'clipboardWrite', status: 'unavailable', reason: 'insecure-context' }]);
  });
});

describe('blobDownload', () => {
  it('creates and revokes an object URL without fetching it', async () => {
    const createObjectURL = vi.fn(() => 'blob:fake/1');
    const revokeObjectURL = vi.fn();
    const g = { Blob: globalThis.Blob, URL: { createObjectURL, revokeObjectURL }, document: fakeDocument() };
    expect(await run(g, ['blobDownload'])).toEqual([{ id: 'blobDownload', status: 'available', reason: 'ok' }]);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake/1');
  });

  const urlApi = (over: { createObjectURL?: () => unknown; revokeObjectURL?: () => void } = {}): object => ({ createObjectURL: (): string => 'blob:x', revokeObjectURL: (): void => undefined, ...over });
  const throwing = (): never => { throw domError('SecurityError'); };
  const cases: readonly (readonly [string, object, 'unavailable' | 'degraded', string])[] = [
    ['Blob missing', { URL: urlApi(), document: fakeDocument() }, 'unavailable', 'absent'],
    ['URL.createObjectURL missing', { Blob: globalThis.Blob, URL: {}, document: fakeDocument() }, 'unavailable', 'absent'],
    ['createObjectURL throws', { Blob: globalThis.Blob, URL: urlApi({ createObjectURL: throwing }), document: fakeDocument() }, 'unavailable', 'access-denied'],
    ['createObjectURL returns a non-blob URL', { Blob: globalThis.Blob, URL: urlApi({ createObjectURL: () => 'https://x' }), document: fakeDocument() }, 'unavailable', 'mismatch'],
    ['revoke throws', { Blob: globalThis.Blob, URL: urlApi({ revokeObjectURL: throwing }), document: fakeDocument() }, 'degraded', 'cleanup-failed'],
    ['no document to host the download link', { Blob: globalThis.Blob, URL: urlApi() }, 'degraded', 'partial'],
    ['the link element has no download attribute', { Blob: globalThis.Blob, URL: urlApi(), document: { createElement: (): object => ({}) } }, 'degraded', 'partial'],
  ];
  it.each(cases)('%s', async (_label, globals, status, reason) => {
    expect(await run(globals, ['blobDownload'])).toEqual([{ id: 'blobDownload', status, reason }]);
  });
});

describe('canvasReadback (interactive)', () => {
  it('is available when readback returns exactly what was drawn', async () => {
    expect(await run(healthyGlobals(), ['canvasReadback'])).toEqual([{ id: 'canvasReadback', status: 'available', reason: 'ok' }]);
  });

  it('is degraded (readback-altered) when readback is randomized', async () => {
    expect(await run(healthyGlobals({ canvas: 'randomized' }), ['canvasReadback'])).toEqual([{ id: 'canvasReadback', status: 'degraded', reason: 'readback-altered' }]);
  });

  it('is degraded (readback-blank) when readback returns one uniform colour regardless of the drawing', async () => {
    expect(await run(healthyGlobals({ canvas: 'blank' }), ['canvasReadback'])).toEqual([{ id: 'canvasReadback', status: 'degraded', reason: 'readback-blank' }]);
  });

  it.each([
    ['no 2d context', 'no-context', 'unavailable', 'absent'],
    ['readback throws SecurityError', 'read-throws', 'unavailable', 'access-denied'],
    ['createElement throws', 'create-throws', 'unavailable', 'access-denied'],
  ] as const)('%s', async (_label, canvas, status, reason) => {
    expect(await run(healthyGlobals({ canvas }), ['canvasReadback'])).toEqual([{ id: 'canvasReadback', status, reason }]);
  });

  it('is unavailable (absent) without a document', async () => {
    expect(await run({}, ['canvasReadback'])).toEqual([{ id: 'canvasReadback', status: 'unavailable', reason: 'absent' }]);
  });

  it('leaves the probe canvas emptied', async () => {
    const created: { width: number; height: number }[] = [];
    const base = fakeDocument();
    const g = { document: { createElement: (tag: string) => { const el = base.createElement(tag) as { width: number; height: number }; created.push(el); return el; } } };
    await run(g, ['canvasReadback']);
    expect(created[0]).toMatchObject({ width: 0, height: 0 });
  });
});

describe('Tor Browser-like restrictions together (simulated; not Tor Browser evidence)', () => {
  it('reports each restricted capability individually and keeps the working ones available', async () => {
    const globals = healthyGlobals({ canvas: 'randomized' });
    withThrowingGetter(globals, 'localStorage', 'SecurityError');
    globals['indexedDB'] = undefined;
    (globals['navigator'] as Record<string, unknown>)['mediaDevices'] = undefined;
    (globals['navigator'] as { clipboard: Record<string, unknown> }).clipboard['readText'] = undefined;
    const report = await run(globals, [...CAPABILITY_IDS]);
    const byId = Object.fromEntries(report.map((r) => [r.id, `${r.status}/${r.reason}`]));
    expect(byId).toMatchObject({
      localStorage: 'unavailable/access-denied',
      indexedDb: 'unavailable/absent',
      camera: 'unavailable/absent',
      clipboardRead: 'unavailable/absent',
      canvasReadback: 'degraded/readback-altered',
      sessionStorage: 'available/ok',
      webCrypto: 'available/ok',
      clipboardWrite: 'available/presence-only',
    });
  });
});

describe('cleanup', () => {
  it('does not leave a probe database behind', async () => {
    const globals = healthyGlobals();
    await run(globals, ['indexedDb']);
    const factory = globals['indexedDB'] as IDBFactory;
    const names = typeof factory.databases === 'function' ? (await factory.databases()).map((d) => d.name) : [];
    expect(names).toEqual([]);
  });
});

describe('options are untrusted', () => {
  it('falls back to the passive default for unusable options and a bad timeout', async () => {
    const hostile = {};
    Object.defineProperty(hostile, 'include', { get() { throw domError('SecurityError'); } });
    const defaults = (await run(healthyGlobals())).map((r) => r.id);
    expect((await runCapabilityProbes(healthyGlobals(), hostile as never)).map((r) => r.id)).toEqual(defaults);
    expect((await runCapabilityProbes(healthyGlobals(), null as never)).map((r) => r.id)).toEqual(defaults);
    expect((await runCapabilityProbes(healthyGlobals(), { include: 'worker' as never, timeoutMs: -1 })).map((r) => r.id)).toEqual(defaults);
  });

  it('caps an absurd timeout instead of waiting for it', async () => {
    vi.useFakeTimers();
    const hanging = { subtle: { digest: () => new Promise<ArrayBuffer>(() => undefined) } };
    const pending = runCapabilityProbes({ crypto: hanging }, { include: ['webCrypto'], timeoutMs: 1e12 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await pending).toEqual([{ id: 'webCrypto', status: 'unavailable', reason: 'timeout' }]);
  });

  it('finds one capability in a report', async () => {
    const report = await run(healthyGlobals(), ['worker', 'camera']);
    expect(findCapability(report, 'camera')).toEqual({ id: 'camera', status: 'available', reason: 'presence-only' });
    expect(findCapability(report, 'webAssembly')).toBeUndefined();
  });
});
