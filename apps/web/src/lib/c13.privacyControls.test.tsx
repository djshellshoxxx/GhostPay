// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifyAppLock } from './appLock';
import { checkDestinationReuse, isOwnOneTimeAddress } from './destinationReuse';
import { neutralDownloadName } from './downloadNames';
import {
  RETENTION_POLICIES,
  RETENTION_REGISTRIES,
  readRetentionDelay,
  writeRetentionDelay,
} from './metadataRetention';
import { useInvoicePreviewRetention, usePresentationRetention } from './useInvoicePreviewRetention';
import { usePrintTarget } from './usePrintTarget';

const REUSE_KEY = 'ghostpay.destination-review.v1';
const DEST_A = '0x1111111111111111111111111111111111111111';
const PAYER_A = '0x2222222222222222222222222222222222222222';
const DIGEST_A = 'a'.repeat(64);

afterEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  document.documentElement.removeAttribute('data-print-target');
  vi.restoreAllMocks();
});

describe('C13 hardening regressions: destinationReuse', () => {
  it('rejects __proto__ and extra properties via strict JSON parsing', () => {
    const salt = 'b'.repeat(32);
    window.sessionStorage.setItem(REUSE_KEY, `{"salt":"${salt}","entries":[],"__proto__":{"polluted":1}}`);
    expect(
      checkDestinationReuse({ kind: 'invoice', payer: PAYER_A, invoiceDigest: DIGEST_A }, 11155111, DEST_A, true),
    ).toBe('unavailable');

    window.sessionStorage.setItem(REUSE_KEY, JSON.stringify({ salt, entries: [], extra: 'unexpected' }));
    expect(
      checkDestinationReuse({ kind: 'invoice', payer: PAYER_A, invoiceDigest: DIGEST_A }, 11155111, DEST_A, true),
    ).toBe('unavailable');
  });

  it('rejects duplicate entries and oversized UTF-8 payloads fail-closed', () => {
    const salt = 'c'.repeat(32);
    const entry = `${'1'.repeat(64)}.${'2'.repeat(64)}`;
    window.sessionStorage.setItem(REUSE_KEY, JSON.stringify({ salt, entries: [entry, entry] }));
    expect(
      checkDestinationReuse({ kind: 'invoice', payer: PAYER_A, invoiceDigest: DIGEST_A }, 11155111, DEST_A, false),
    ).toBe('unavailable');

    const pad = 'é'.repeat(9500);
    window.sessionStorage.setItem(REUSE_KEY, `{"salt":"${salt}","entries":[],"note":"${pad}"}`);
    expect(
      checkDestinationReuse({ kind: 'invoice', payer: PAYER_A, invoiceDigest: DIGEST_A }, 11155111, DEST_A, true),
    ).toBe('unavailable');
  });

  it('detects silent write drop and truncation via storage read-back while preserving matched reuse notice (LOW-5)', () => {
    const droppedStore = new Map<string, string>();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key) => droppedStore.get(key) ?? null);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      // Simulate silent drop when storing first history entry.
    });
    expect(
      checkDestinationReuse({ kind: 'invoice', payer: PAYER_A, invoiceDigest: DIGEST_A }, 11155111, DEST_A, true),
    ).toBe('unavailable');

    vi.restoreAllMocks();
    window.sessionStorage.clear();
    const truncatedStore = new Map<string, string>();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key) => truncatedStore.get(key) ?? null);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation((key, value) => {
      truncatedStore.set(key, value.slice(0, -4));
    });
    expect(
      checkDestinationReuse({ kind: 'invoice', payer: PAYER_A, invoiceDigest: DIGEST_A }, 11155111, DEST_A, true),
    ).toBe('unavailable');

    // Now seed valid single history so second distinct invoice notice is still preserved even on bad writeback.
    const realStore = new Map<string, string>();
    vi.restoreAllMocks();
    checkDestinationReuse({ kind: 'invoice', payer: PAYER_A, invoiceDigest: DIGEST_A }, 11155111, DEST_A, true);
    const seeded = window.sessionStorage.getItem(REUSE_KEY)!;
    realStore.set(REUSE_KEY, seeded);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation((key) => realStore.get(key) ?? null);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      // Silent drop on write
    });

    expect(
      checkDestinationReuse(
        { kind: 'invoice', payer: PAYER_A, invoiceDigest: 'f'.repeat(64) },
        11155111,
        DEST_A,
        true,
      ),
    ).toBe('different-invoice');
  });

  it('returns undefined rather than unavailable for non-string runtime destination inputs (LOW-4)', () => {
    expect(checkDestinationReuse({ kind: 'sweep', metaAddress: 'p' }, 84532, null as unknown as string, false)).toBeUndefined();
    expect(checkDestinationReuse({ kind: 'sweep', metaAddress: 'p' }, 84532, undefined as unknown as string, true)).toBeUndefined();
  });

  it('guards non-array ownAddresses in isOwnOneTimeAddress', () => {
    expect(isOwnOneTimeAddress(DEST_A, null as unknown as string[])).toBe(false);
    expect(isOwnOneTimeAddress(DEST_A, undefined as unknown as string[])).toBe(false);
  });
});

describe('C13 hardening regressions: metadataRetention & hooks', () => {
  it('rejects prototype-inherited scopes safely in readRetentionDelay and writeRetentionDelay', () => {
    const mockStorage = {
      getItem: vi.fn(() => JSON.stringify({ delay: 300_000 })),
      setItem: vi.fn(),
    };
    expect(writeRetentionDelay(300_000, mockStorage, 'toString' as unknown as 'invoice')).toBe(false);
    expect(mockStorage.setItem).not.toHaveBeenCalled();
    expect(readRetentionDelay(mockStorage, 'constructor' as unknown as 'invoice')).toBe(0);
    expect(mockStorage.getItem).not.toHaveBeenCalled();
  });

  it('rejects non-callable listeners and suppresses no-op observer notifications when clear fails', () => {
    const registry = RETENTION_REGISTRIES.invoice;
    const badUnsub = registry.subscribe(null as unknown as () => void);
    expect(() => badUnsub()).not.toThrow();

    const observer = vi.fn();
    const unsubObserver = registry.subscribe(observer);
    const unreg = registry.register(() => {
      throw new Error('clear failed');
    });
    observer.mockClear();

    const preview = registry.preview();
    expect(preview.count).toBe(1);
    const result = registry.confirm(preview);
    expect(result).toEqual({ kind: 'cleared', count: 0, failed: 1 });
    expect(observer).not.toHaveBeenCalled();

    unreg();
    unsubObserver();
  });

  it('caps re-entrant changed() cascades cleanly without throwing or infinite recursion', () => {
    const registry = RETENTION_REGISTRIES.proof;
    const cleanups: Array<() => void> = [];
    let callbacks = 0;
    let depth = 0;
    let maxDepth = 0;
    const stop = registry.subscribe(() => {
      callbacks++;
      depth++;
      maxDepth = Math.max(maxDepth, depth);
      try {
        if (callbacks < 20) {
          cleanups.push(registry.register(() => {}));
        }
      } finally {
        depth--;
      }
    });

    cleanups.push(registry.register(() => {}));
    expect(maxDepth).toBe(8);
    expect(callbacks).toBe(8);
    stop();
    for (const unreg of cleanups) unreg();
  });

  it('enforces UTF-8 byte cap before parsing retention storage payloads', () => {
    const bloated = `{"delay":300000,"p":"${'é'.repeat(60)}"}`;
    expect(bloated.length).toBeLessThanOrEqual(128);
    expect(new TextEncoder().encode(bloated).byteLength).toBeGreaterThan(128);
    const mockStorage = { getItem: () => bloated };
    expect(readRetentionDelay(mockStorage, 'invoice')).toBe(0);
    expect(RETENTION_POLICIES.invoice.key).toBe('ghostpay.invoice-preview-retention.v1');
  });

  it('guards invalid scope and non-function clear in retention hooks and handles matching storage events', () => {
    const before = RETENTION_REGISTRIES.invoice.preview().count;
    expect(() => {
      renderHook(() => usePresentationRetention({}, () => {}, 'toString' as unknown as 'invoice'));
    }).not.toThrow();

    const { unmount } = renderHook(() => useInvoicePreviewRetention({}, null as unknown as () => void));
    expect(RETENTION_REGISTRIES.invoice.preview().count).toBe(before);
    unmount();

    const cleared = vi.fn();
    const identity = {};
    const toggledHook = renderHook(
      (props: { cb: (() => void) | null }) => {
        usePresentationRetention(identity, props.cb as unknown as () => void, 'invoice');
      },
      { initialProps: { cb: null as (() => void) | null } },
    );
    expect(RETENTION_REGISTRIES.invoice.preview().count).toBe(before);
    toggledHook.rerender({ cb: cleared });
    expect(RETENTION_REGISTRIES.invoice.preview().count).toBe(before + 1);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: RETENTION_POLICIES.invoice.key }));
    });
    expect(cleared).not.toHaveBeenCalled();
    toggledHook.rerender({ cb: null });
    expect(RETENTION_REGISTRIES.invoice.preview().count).toBe(before);
    toggledHook.unmount();

    const nonObjectHook = renderHook(() => usePresentationRetention(null as unknown as object, () => {}, 'invoice'));
    expect(RETENTION_REGISTRIES.invoice.preview().count).toBe(before);
    nonObjectHook.unmount();
  });

  it('verifies retention storage write read-back and suppresses change event on silent drop/truncation (LOW-1)', () => {
    const onPolicyEvent = vi.fn();
    window.addEventListener(RETENTION_POLICIES.invoice.event, onPolicyEvent);
    try {
      const dropStorage = {
        getItem: (): string | null => null,
        setItem: (): void => {},
      };
      expect(writeRetentionDelay(300_000, dropStorage, 'invoice')).toBe(false);
      expect(onPolicyEvent).not.toHaveBeenCalled();

      const truncMap = new Map<string, string>();
      const truncStorage = {
        getItem: (k: string): string | null => truncMap.get(k) ?? null,
        setItem: (k: string, v: string): void => {
          truncMap.set(k, v.slice(0, -3));
        },
      };
      expect(writeRetentionDelay(900_000, truncStorage, 'invoice')).toBe(false);
      expect(onPolicyEvent).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(RETENTION_POLICIES.invoice.event, onPolicyEvent);
    }
  });

  it('notifies observers and invalidates intermediate previews when failing clear re-entrantly registers (LOW-2)', () => {
    const registry = RETENTION_REGISTRIES.proof;
    const cleanups: Array<() => void> = [];
    const counts: number[] = [];
    let intermediatePreview: ReturnType<typeof registry.preview> | undefined;

    const stop = registry.subscribe(() => {
      const p = registry.preview();
      counts.push(p.count);
      if (intermediatePreview === undefined && p.count === 1) {
        intermediatePreview = p;
      }
    });

    try {
      let didReentrant = false;
      cleanups.push(
        registry.register(() => {
          if (!didReentrant) {
            didReentrant = true;
            cleanups.push(registry.register(() => {}));
          }
          throw new Error('clear boom');
        }),
      );
      intermediatePreview = undefined;
      counts.length = 0;

      const p1 = registry.preview();
      const res = registry.confirm(p1);
      expect(res).toEqual({ kind: 'cleared', count: 0, failed: 1 });
      expect(intermediatePreview).toBeDefined();
      expect(counts).toEqual([1, 2]);
      expect(registry.confirm(intermediatePreview!)).toEqual({ kind: 'stale' });
    } finally {
      stop();
      for (const unreg of cleanups) unreg();
    }
  });
});

describe('C13 hardening regressions: usePrintTarget', () => {
  it('throws TypeError synchronously for non-callable onFinished without activating print target', () => {
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
    const { result } = renderHook(() => usePrintTarget());
    const target = document.createElement('div');
    document.body.appendChild(target);
    result.current.printRef(target);

    try {
      expect(() => {
        act(() => {
          result.current.print('not-a-function' as unknown as () => void);
        });
      }).toThrow(TypeError);
      expect(target.hasAttribute('data-print-target')).toBe(false);
      expect(printSpy).not.toHaveBeenCalled();
    } finally {
      target.remove();
    }
  });

  it('cleans up cleanly when window.print is unavailable or not callable', () => {
    const printDescriptor = Object.getOwnPropertyDescriptor(window, 'print');
    Object.defineProperty(window, 'print', { configurable: true, writable: true, value: undefined });
    const done = vi.fn();
    const target = document.createElement('div');
    document.body.appendChild(target);
    try {
      const { result } = renderHook(() => usePrintTarget());
      result.current.printRef(target);

      act(() => {
        result.current.print(done);
      });

      expect(done).toHaveBeenCalledOnce();
      expect(target.hasAttribute('data-print-target')).toBe(false);
    } finally {
      target.remove();
      if (printDescriptor) {
        Object.defineProperty(window, 'print', printDescriptor);
      } else {
        delete (window as unknown as { print?: unknown }).print;
      }
    }
  });

  it('revokes active print target on pagehide and app lock and isolates throwing onFinished', () => {
    vi.spyOn(window, 'print').mockImplementation(() => {});
    const { result, unmount } = renderHook(() => usePrintTarget());
    const target = document.createElement('div');
    document.body.appendChild(target);
    result.current.printRef(target);

    const boom = vi.fn(() => {
      throw new Error('after cleanup failure');
    });

    try {
      act(() => {
        result.current.print(boom);
      });
      expect(target.hasAttribute('data-print-target')).toBe(true);

      expect(() => {
        act(() => {
          window.dispatchEvent(new Event('pagehide'));
        });
      }).not.toThrow();
      expect(boom).toHaveBeenCalledOnce();
      expect(target.hasAttribute('data-print-target')).toBe(false);

      const lockedDone = vi.fn();
      act(() => {
        result.current.print(lockedDone);
      });
      expect(target.hasAttribute('data-print-target')).toBe(true);

      act(() => {
        notifyAppLock('manual');
      });
      expect(lockedDone).toHaveBeenCalledOnce();
      expect(target.hasAttribute('data-print-target')).toBe(false);
    } finally {
      unmount();
      target.remove();
    }
  });

  it('prevents outer print() from clobbering a new job started inside the previous onFinished callback (LOW-3)', () => {
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
    const targetA = document.createElement('div');
    const targetB = document.createElement('div');
    document.body.append(targetA, targetB);
    const hookA = renderHook(() => usePrintTarget());
    const hookB = renderHook(() => usePrintTarget());
    hookA.result.current.printRef(targetA);
    hookB.result.current.printRef(targetB);

    const bInnerDone = vi.fn();
    const bOuterDone = vi.fn();
    try {
      act(() => {
        hookA.result.current.print(() => {
          hookB.result.current.print(bInnerDone);
        });
        hookB.result.current.print(bOuterDone);
      });

      expect(printSpy).toHaveBeenCalledTimes(2);
      expect(document.querySelectorAll('[data-print-target]')).toHaveLength(1);
      expect(targetA.hasAttribute('data-print-target')).toBe(false);
      expect(targetB.hasAttribute('data-print-target')).toBe(true);

      act(() => {
        window.dispatchEvent(new Event('afterprint'));
      });
      expect(bInnerDone).toHaveBeenCalledOnce();
      expect(bOuterDone).not.toHaveBeenCalled();
      expect(document.querySelectorAll('[data-print-target]')).toHaveLength(0);
    } finally {
      hookA.unmount();
      hookB.unmount();
      targetA.remove();
      targetB.remove();
    }
  });
});

describe('C13 hardening regressions: downloadNames', () => {
  it('handles huge dotted filenames deterministically in bounded suffix mode', () => {
    expect(neutralDownloadName(`${'a.'.repeat(100_000)}json`)).toBe('export.json');
    expect(neutralDownloadName(`${'a.'.repeat(100_000)}exe`)).toBe('export.bin');
    expect(neutralDownloadName('ghostpay-keystore.json.exe')).toBe('export.bin');
  });
});
