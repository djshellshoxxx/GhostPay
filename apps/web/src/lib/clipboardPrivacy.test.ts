import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  cancelClipboardCleanup, clearCopiedRecovery, copiedRecoveryUnverified, copyClipboardText, emptyClipboardOnRequest, type ClipboardPort,
} from './clipboardPrivacy';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

function fakeClipboard(initial = ''): { port: ClipboardPort; value: () => string; overwrite: (next: string) => void; write: Mock<ClipboardPort['writeText']>; read: Mock<ClipboardPort['readText']> } {
  let value = initial;
  const read = vi.fn(() => Promise.resolve(value));
  const write = vi.fn((next: string) => { value = next; return Promise.resolve(); });
  return { port: { readText: read, writeText: write }, value: () => value, overwrite: (next) => { value = next; }, write, read };
}

describe('opt-in clipboard cleanup', () => {
  it('does not read or clear the clipboard when disabled or given an invalid delay', async () => {
    vi.useFakeTimers();
    const c = fakeClipboard('private');
    const delays = [0, -1, NaN, Infinity, 0.5, 5 * 60_000 + 1];
    for (const delay of delays) await copyClipboardText('private', c.port, delay);
    await vi.runAllTimersAsync();
    expect(c.read).not.toHaveBeenCalled();
    expect(c.write.mock.calls).toEqual(delays.map(() => ['private']));
  });

  it('clears matching content only after the configured interval', async () => {
    vi.useFakeTimers();
    const c = fakeClipboard('private');
    await copyClipboardText('private', c.port, 30_000);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(c.read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(c.read).toHaveBeenCalledTimes(2);
    expect(c.write.mock.calls).toEqual([['private'], ['']]);
    expect(c.value()).toBe('');
  });

  it('never overwrites a newer external clipboard value', async () => {
    vi.useFakeTimers();
    const c = fakeClipboard('private');
    await copyClipboardText('private', c.port, 30_000);
    c.overwrite('new text from another app');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(c.read).toHaveBeenCalledOnce();
    expect(c.write).toHaveBeenCalledExactlyOnceWith('private');
    expect(c.value()).toBe('new text from another app');
  });

  it('rechecks after a stale asynchronous read before clearing a newer clipboard value', async () => {
    vi.useFakeTimers();
    let value = 'private';
    let reads = 0;
    const port = {
      readText: vi.fn(() => {
        reads += 1;
        if (reads === 1) { value = 'newer external text'; return Promise.resolve('private'); }
        return Promise.resolve(value);
      }),
      writeText: vi.fn<ClipboardPort['writeText']>().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('Must not overwrite newer clipboard content')),
    } satisfies ClipboardPort;
    await copyClipboardText('private', port, 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reads).toBe(2);
    expect(port.writeText).toHaveBeenCalledExactlyOnceWith('private');
  });

  it('supersedes older timers, even when the user recopies the same text', async () => {
    vi.useFakeTimers();
    const c = fakeClipboard('private');
    await copyClipboardText('private', c.port, 30_000);
    await vi.advanceTimersByTimeAsync(10_000);
    await copyClipboardText('private', c.port, 30_000);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(c.read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(c.write.mock.calls).toEqual([['private'], ['private'], ['']]);
  });

  it('does not clear after a newer copy arrives while clipboard reading is pending', async () => {
    vi.useFakeTimers();
    let resolveRead: ((value: string) => void) | undefined;
    const readText = vi.fn(() => new Promise<string>((resolve) => { resolveRead = resolve; }));
    const writeText = vi.fn(() => Promise.resolve());
    const port: ClipboardPort = { readText, writeText };
    await copyClipboardText('older', port, 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(readText).toHaveBeenCalledOnce();
    await copyClipboardText('newer', port, 30_000);
    if (!resolveRead) throw new Error('Expected pending clipboard read');
    resolveRead('older');
    await Promise.resolve();
    await Promise.resolve();
    expect(writeText.mock.calls).toEqual([['older'], ['newer']]);
  });

  it('fails quietly when clipboard read or clear permissions are denied', async () => {
    vi.useFakeTimers();
    const readDenied = {
      readText: vi.fn(() => Promise.reject(new Error('permission denied'))),
      writeText: vi.fn(() => Promise.resolve()),
    } satisfies ClipboardPort;
    await copyClipboardText('private', readDenied, 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(readDenied.writeText).toHaveBeenCalledExactlyOnceWith('private');

    const writeDenied = {
      readText: vi.fn(() => Promise.resolve('private')),
      writeText: vi.fn<ClipboardPort['writeText']>().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('permission denied')),
    } satisfies ClipboardPort;
    await copyClipboardText('private', writeDenied, 30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(writeDenied.writeText.mock.calls).toEqual([['private'], ['']]);
  });
});

it('preserves a different string that UTF-8 replacement would encode identically', async () => {
  vi.useFakeTimers();
  const c = fakeClipboard();
  await copyClipboardText('\ud800', c.port, 30_000);
  c.overwrite('\ufffd');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(c.value()).toBe('\ufffd');
  expect(c.write).toHaveBeenCalledOnce();
});

it.each([
  { types: [['text/plain']], clears: true },
  { types: [['text/plain', 'text/html']], clears: false },
  { types: [['image/png']], clears: false },
  { types: [['text/plain'], ['text/plain']], clears: false },
  { types: [], clears: false },
])('checks available item formats before clearing $types', async ({ types, clears }) => {
  vi.useFakeTimers();
  const c = fakeClipboard();
  const port = { ...c.port, read: () => Promise.resolve(types.map((formats) => ({ types: formats }))) };
  await copyClipboardText('same text', port, 30_000);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(c.value()).toBe(clears ? '' : 'same text');
});

it('leaves a copy intact when the browser refuses to expose its available formats', async () => {
  vi.useFakeTimers();
  const c = fakeClipboard();
  await copyClipboardText('data', { ...c.port, read: () => Promise.reject(new Error('denied')) }, 30_000);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(c.write).toHaveBeenCalledExactlyOnceWith('data');
});

it('revoking the preference stops an in-flight comparison even if later copies enable cleanup again', async () => {
  vi.useFakeTimers();
  const c = fakeClipboard();
  let finishRead!: (snapshot: string) => void;
  c.read.mockImplementationOnce(() => new Promise<string>((resolve) => { finishRead = resolve; }));
  await copyClipboardText('first', c.port, 30_000);
  await vi.advanceTimersByTimeAsync(30_000);
  cancelClipboardCleanup();
  finishRead('first');
  await vi.advanceTimersByTimeAsync(0);
  expect(c.value()).toBe('first');
  expect(c.read).toHaveBeenCalledOnce();
  await copyClipboardText('second', c.port, 60_000);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(c.value()).toBe('');
});

it('a write settling after preference revocation cannot rearm its timer', async () => {
  vi.useFakeTimers();
  const c = fakeClipboard();
  let finishWrite!: () => void;
  c.write.mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }));
  const copied = copyClipboardText('pending', c.port, 30_000);
  cancelClipboardCleanup();
  finishWrite();
  await copied;
  await vi.advanceTimersByTimeAsync(300_000);
  expect(c.read).not.toHaveBeenCalled();
  expect(c.write).toHaveBeenCalledExactlyOnceWith('pending');
});

it('an older native write that applies at settlement cannot replace a later user copy', async () => {
  vi.useFakeTimers();
  let value = '';
  let finishBackup!: () => void;
  const port = {
    readText: () => Promise.resolve(value),
    writeText: vi.fn((next: string) => {
      if (next === 'older backup') return new Promise<void>((resolve) => {
        finishBackup = () => { value = next; resolve(); };
      });
      value = next;
      return Promise.resolve();
    }),
  };
  const first = copyClipboardText('older backup', port, 30_000);
  const second = copyClipboardText('newer address', port, 60_000);
  finishBackup();
  await Promise.all([first, second]);
  await vi.advanceTimersByTimeAsync(59_999);
  expect(value).toBe('newer address');
  await vi.advanceTimersByTimeAsync(1);
  expect(value).toBe('');
});

describe('confirmed wallet backups', () => {
  afterEach(async () => { await emptyClipboardOnRequest(); });
  const recovery = { recovery: true } as const;

  it('Hide, Lock and leaving empty an unchanged backup with the timer off, and leave newer content alone', async () => {
    const c = fakeClipboard();
    await copyClipboardText('seed', c.port, 0, undefined, recovery);
    await clearCopiedRecovery();
    expect(c.value()).toBe('');
    expect(c.write.mock.calls).toEqual([['seed'], ['']]);
    // Cleared once: a second Hide neither reads nor writes.
    await clearCopiedRecovery();
    expect(c.read).toHaveBeenCalledTimes(2);

    await copyClipboardText('seed', c.port, 0, undefined, recovery);
    c.overwrite('copied later in another app');
    await clearCopiedRecovery();
    expect(c.value()).toBe('copied later in another app');
    expect(c.write.mock.calls).toEqual([['seed'], [''], ['seed']]);
    expect(copiedRecoveryUnverified()).toBe(false);
    // The backup is gone from the clipboard, so nothing stays tracked.
    await clearCopiedRecovery();
    expect(c.read).toHaveBeenCalledTimes(3);
  });

  it.each(['read', 'missing read', 'clear'] as const)('reports a refused %s, changes nothing, and empties only on an explicit request', async (failure) => {
    const c = fakeClipboard();
    const port = failure === 'missing read' ? { writeText: c.write } as unknown as ClipboardPort : c.port;
    await copyClipboardText('seed', port, 0, undefined, recovery);
    if (failure === 'read') c.read.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
    if (failure === 'clear') c.write.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
    await clearCopiedRecovery();
    expect(copiedRecoveryUnverified()).toBe(true);
    expect(c.value()).toBe('seed');
    expect(await emptyClipboardOnRequest()).toBe(true);
    expect(c.value()).toBe('');
    expect(copiedRecoveryUnverified()).toBe(false);
  });

  it('keeps the warning when the explicit request is refused too', async () => {
    const c = fakeClipboard();
    await copyClipboardText('seed', c.port, 0, undefined, recovery);
    c.read.mockRejectedValueOnce(new Error('denied'));
    await clearCopiedRecovery();
    c.write.mockRejectedValueOnce(new Error('denied'));
    expect(await emptyClipboardOnRequest()).toBe(false);
    expect(copiedRecoveryUnverified()).toBe(true);
    expect(c.value()).toBe('seed');
  });

  it('a later successful app copy ends tracking; a failed one keeps the backup tracked', async () => {
    const c = fakeClipboard();
    await copyClipboardText('seed', c.port, 0, undefined, recovery);
    await copyClipboardText('address', c.port, 0);
    await clearCopiedRecovery();
    expect(c.read).not.toHaveBeenCalled();
    expect(c.value()).toBe('address');

    await copyClipboardText('seed', c.port, 0, undefined, recovery);
    c.write.mockRejectedValueOnce(new Error('denied'));
    await expect(copyClipboardText('address', c.port, 0)).rejects.toThrow('denied');
    await clearCopiedRecovery();
    expect(c.value()).toBe('');
  });

  it.each([true, false])('a check that meets a pending newer write waits for it (newer write succeeds: %s)', async (succeeds) => {
    let value = '';
    let settle!: () => void;
    const port: ClipboardPort = {
      readText: () => Promise.resolve(value),
      writeText: (next: string) => {
        if (next !== 'address') { value = next; return Promise.resolve(); }
        // Applied when it settles, as some browsers do.
        return new Promise<void>((resolve, reject) => {
          settle = () => { if (succeeds) { value = next; resolve(); } else reject(new Error('denied')); };
        });
      },
    };
    await copyClipboardText('seed', port, 0, undefined, recovery);
    const later = copyClipboardText('address', port, 0).catch(() => undefined);
    await clearCopiedRecovery();
    expect(value).toBe('seed');
    settle();
    await later;
    await vi.waitFor(() => { expect(value).toBe(succeeds ? 'address' : ''); });
  });

  it('the opt-in delay clears an unchanged backup without Hide as well', async () => {
    vi.useFakeTimers();
    const c = fakeClipboard();
    await copyClipboardText('seed', c.port, 30_000, undefined, recovery);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(c.read).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(c.value()).toBe('');
  });

  it('saving another delay cancels the timer, but Hide still empties an unchanged backup', async () => {
    vi.useFakeTimers();
    const c = fakeClipboard();
    await copyClipboardText('seed', c.port, 30_000, undefined, recovery);
    cancelClipboardCleanup();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(c.read).not.toHaveBeenCalled();
    await clearCopiedRecovery();
    expect(c.value()).toBe('');
  });

  it('never empties a clipboard without a tracked backup', async () => {
    const c = fakeClipboard();
    await copyClipboardText('address', c.port, 0);
    c.overwrite('unrelated');
    await clearCopiedRecovery();
    expect(await emptyClipboardOnRequest()).toBe(true);
    expect(c.value()).toBe('unrelated');
    expect(c.write).toHaveBeenCalledExactlyOnceWith('address');
  });

  it('ignores non-activating keydown keys (Escape, Shift) before retrying on Tab', async () => {
    class BackupWindow extends EventTarget {
      private readonly active = new Set<string>();
      get listeners(): number { return this.active.size; }
      override addEventListener(...a: Parameters<EventTarget['addEventListener']>): void { this.active.add(a[0]); super.addEventListener(...a); }
      override removeEventListener(...a: Parameters<EventTarget['removeEventListener']>): void { this.active.delete(a[0]); super.removeEventListener(...a); }
    }
    const w = new BackupWindow();
    vi.stubGlobal('window', w);
    try {
      const c = fakeClipboard();
      await copyClipboardText('seed', c.port, 0, undefined, recovery);
      c.read.mockRejectedValueOnce(new DOMException('Document is not focused', 'NotAllowedError'));
      await clearCopiedRecovery();
      expect(copiedRecoveryUnverified()).toBe(true);
      const readsBefore = c.read.mock.calls.length;
      w.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Shift' }));
      w.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
      await Promise.resolve();
      expect(c.read).toHaveBeenCalledTimes(readsBefore);
      expect(w.listeners).toBe(2);
      w.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Tab', shiftKey: true }));
      await vi.waitFor(() => { expect(c.value()).toBe(''); });
      expect(copiedRecoveryUnverified()).toBe(false);
      expect(w.listeners).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('timed copy whose check was refused (unfocused tab, denied read)', () => {
  // The unit environment is node: give the module a window that records capture listeners.
  class FakeWindow extends EventTarget {
    private readonly active = new Set<string>();
    get listeners(): number { return this.active.size; }
    override addEventListener(...a: Parameters<EventTarget['addEventListener']>): void { this.active.add(a[0]); super.addEventListener(...a); }
    override removeEventListener(...a: Parameters<EventTarget['removeEventListener']>): void { this.active.delete(a[0]); super.removeEventListener(...a); }
  }
  function setup(): FakeWindow {
    const w = new FakeWindow();
    vi.stubGlobal('window', w);
    vi.useFakeTimers();
    return w;
  }
  afterEach(() => { cancelClipboardCleanup(); vi.unstubAllGlobals(); });
  const refuse = (): DOMException => new DOMException('Document is not focused', 'NotAllowedError');

  it('clears the unchanged copy once, at the next click, and then stops listening', async () => {
    const w = setup();
    const c = fakeClipboard();
    await copyClipboardText('private', c.port, 30_000);
    c.read.mockRejectedValueOnce(refuse());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(c.value()).toBe('private');
    w.dispatchEvent(new Event('click'));
    await vi.advanceTimersByTimeAsync(0);
    expect(c.value()).toBe('');
    expect(w.listeners).toBe(0);
  });

  it('ignores non-activating keydown keys (Escape, modifiers) and retries on the next activating key', async () => {
    const w = setup();
    const c = fakeClipboard();
    await copyClipboardText('private', c.port, 30_000);
    c.read.mockRejectedValueOnce(refuse());
    await vi.advanceTimersByTimeAsync(30_000);
    const readsBefore = c.read.mock.calls.length;
    for (const key of ['Escape', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock']) {
      w.dispatchEvent(Object.assign(new Event('keydown'), { key }));
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(c.read).toHaveBeenCalledTimes(readsBefore);
    expect(c.value()).toBe('private');
    expect(w.listeners).toBe(2);

    w.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Tab', shiftKey: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(c.value()).toBe('');
    expect(w.listeners).toBe(0);
  });

  it('retries only once when the browser refuses again', async () => {
    const w = setup();
    const c = fakeClipboard();
    await copyClipboardText('private', c.port, 30_000);
    c.read.mockRejectedValue(refuse());
    await vi.advanceTimersByTimeAsync(30_000);
    w.dispatchEvent(new Event('keydown'));
    await vi.advanceTimersByTimeAsync(0);
    const reads = c.read.mock.calls.length;
    w.dispatchEvent(new Event('click'));
    await vi.advanceTimersByTimeAsync(0);
    expect(c.read.mock.calls.length).toBe(reads);
    expect(c.value()).toBe('private');
    expect(w.listeners).toBe(0);
  });

  it('never clears content that changed while the check was refused', async () => {
    const w = setup();
    const c = fakeClipboard();
    await copyClipboardText('private', c.port, 30_000);
    c.read.mockRejectedValueOnce(refuse());
    await vi.advanceTimersByTimeAsync(30_000);
    c.overwrite('copied elsewhere');
    w.dispatchEvent(new Event('click'));
    await vi.advanceTimersByTimeAsync(0);
    expect(c.value()).toBe('copied elsewhere');
    expect(c.write.mock.calls).toEqual([['private']]);
    expect(w.listeners).toBe(0);
  });

  it('a newer copy or a saved preference change revokes the pending retry', async () => {
    const w = setup();
    const c = fakeClipboard();
    await copyClipboardText('first', c.port, 30_000);
    c.read.mockRejectedValueOnce(refuse());
    await vi.advanceTimersByTimeAsync(30_000);
    await copyClipboardText('first', c.port, 0);
    w.dispatchEvent(new Event('click'));
    await vi.advanceTimersByTimeAsync(0);
    expect(c.value()).toBe('first');

    await copyClipboardText('second', c.port, 30_000);
    c.read.mockRejectedValueOnce(refuse());
    await vi.advanceTimersByTimeAsync(30_000);
    cancelClipboardCleanup();
    w.dispatchEvent(new Event('click'));
    await vi.advanceTimersByTimeAsync(0);
    expect(c.value()).toBe('second');
    expect(w.listeners).toBe(0);
  });

  it('also retries a clear the browser refused after the text matched', async () => {
    const w = setup();
    const c = fakeClipboard();
    await copyClipboardText('private', c.port, 30_000);
    c.write.mockRejectedValueOnce(refuse());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(c.value()).toBe('private');
    w.dispatchEvent(new Event('click'));
    await vi.advanceTimersByTimeAsync(0);
    expect(c.value()).toBe('');
  });
});
