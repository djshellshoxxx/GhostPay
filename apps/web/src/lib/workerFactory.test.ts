import { afterEach, describe, expect, it, vi } from 'vitest';
import { SOURCE_CATALOG } from '../i18n/catalog';
import { captureUserMessage, userMessage, UserFacingError } from './errors';
import { createBrowserScanWorker } from './workerFactory';

// Node environment: no real Worker exists, so these tests drive the factory with a stub constructor. They show how
// GhostPay reacts when a browser refuses a worker. They are not Tor Browser evidence.
const MESSAGE = (SOURCE_CATALOG.messages as Record<string, string>)['torCompat.worker.unavailable'];

afterEach(() => { vi.unstubAllGlobals(); });

describe('createBrowserScanWorker', () => {
  it('starts a same-origin module worker from the bundled scanner file', () => {
    const calls: { readonly url: unknown; readonly options: unknown }[] = [];
    class FakeWorker {
      constructor(url: unknown, options: unknown) { calls.push({ url, options }); }
    }
    vi.stubGlobal('Worker', FakeWorker);
    const worker = createBrowserScanWorker();
    expect(worker).toBeInstanceOf(FakeWorker);
    expect(calls).toHaveLength(1);
    const { url, options } = calls[0]!;
    expect(url).toBeInstanceOf(URL);
    expect((url as URL).pathname.endsWith('/scanner.worker.ts')).toBe(true);
    expect((url as URL).protocol).not.toBe('blob:');
    expect(options).toEqual({ type: 'module' });
  });

  it('fails with a localized message when the browser has no Worker at all', () => {
    vi.stubGlobal('Worker', undefined);
    let caught: unknown;
    try { createBrowserScanWorker(); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(UserFacingError);
    expect(captureUserMessage(caught)).toEqual({ key: 'torCompat.worker.unavailable' });
    expect(userMessage(caught)).toBe(MESSAGE);
  });

  it.each([
    ['SecurityError', 'blocked by a content policy'],
    ['NotSupportedError', 'module workers are not supported'],
    ['Error', 'a plain failure'],
  ])('turns a %s from the constructor into the same message without keeping its text', (name, detail) => {
    class RefusingWorker {
      constructor() { throw Object.assign(new Error(detail), { name }); }
    }
    vi.stubGlobal('Worker', RefusingWorker);
    let caught: unknown;
    try { createBrowserScanWorker(); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(UserFacingError);
    expect(userMessage(caught)).toBe(MESSAGE);
    expect(JSON.stringify([String(caught), (caught as Error).message, userMessage(caught)])).not.toContain(detail);
  });

  it('says what happened, with no security claim and no advice to weaken a protection', () => {
    expect(MESSAGE).toMatch(/background worker/i);
    expect(MESSAGE).toMatch(/scan did not run/i);
    expect(MESSAGE).not.toMatch(/\b(?:secure|anonymous|safe)\b/i);
    expect(MESSAGE).not.toMatch(/\b(?:turn off|disable|lower)\b/i);
  });
});
