// @vitest-environment jsdom
import {
  FRAGMENT_PREFIX,
  MAX_DECODED_BYTES,
  MAX_PAYMENT_REQUEST_FILE_BYTES,
  encodeBase64Url,
  serializePaymentRequestFile,
} from '@ghostpay/invoice-schema';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { notifyAppLock } from '../lib/appLock';
import { clearSession } from '../lib/session';
import { PaymentRequestFileInput } from './PaymentRequestFileInput';

const VALID_A = '#gpi=v1.e30';
const VALID_B = '#gpi=v1.W10';
const READY = 'Request file is ready for review.';
const INVALID = 'Cannot read this request file. Choose a valid GhostPay request file.';
const TOO_LARGE = 'Request file exceeds the 24 KiB size limit.';
const ENVELOPE_TOO_LARGE = 'The invoice link is larger than the 16 KiB limit and was rejected.';

const encodeUtf8 = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer;

/** Deterministic PRNG (mulberry32) so tests stay reproducible without Math.random. */
function makePrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function makeFile(
  raw: ArrayBuffer | string,
  opts: { name?: string; type?: string; read?: () => Promise<ArrayBuffer>; declaredSize?: number } = {},
): File {
  const buf = typeof raw === 'string' ? encodeUtf8(raw) : raw;
  const file = new File([buf], opts.name ?? 'stress.gpr.json', { type: opts.type ?? 'application/json' });
  if (opts.declaredSize !== undefined) {
    Object.defineProperty(file, 'size', { configurable: true, value: opts.declaredSize });
  }
  Object.defineProperty(file, 'arrayBuffer', {
    configurable: true,
    value: opts.read ?? (() => Promise.resolve(buf)),
  });
  return file;
}

function selectFiles(input: HTMLInputElement, files: readonly File[]): void {
  fireEvent.change(input, { target: { files: [...files] } });
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  clearSession();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PaymentRequestFileInput bounded local stress suite (1,000+ attempts)', () => {
  it('handles 400 alternating valid and invalid requests without stale state or invalid acceptance', async () => {
    const acceptedFragments: string[] = [];
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>((fragment) => {
      acceptedFragments.push(fragment);
      return true;
    });
    render(<PaymentRequestFileInput onText={onText} />);
    const input = screen.getByLabelText<HTMLInputElement>('Payment request file');

    const oversizedFragmentPayload = JSON.stringify({
      format: 'ghostpay-payment-request',
      version: 1,
      fragment: FRAGMENT_PREFIX + encodeBase64Url(new Uint8Array(MAX_DECODED_BYTES + 1)),
    });
    const invalidBodies: readonly { readonly file: () => File; readonly message: string }[] = [
      { file: () => makeFile(''), message: INVALID },
      { file: () => makeFile('{truncated'), message: INVALID },
      { file: () => makeFile('{"format":"ghostpay-payment-request","version":2,"fragment":"#gpi=v1.e30"}'), message: INVALID },
      { file: () => makeFile(new Uint8Array([0x7b, 0xc3, 0x28, 0x7d]).buffer), message: INVALID },
      { file: () => makeFile(oversizedFragmentPayload), message: ENVELOPE_TOO_LARGE },
    ];

    let validCount = 0;
    for (let i = 0; i < 400; i++) {
      if (i % 2 === 0) {
        const frag = i % 4 === 0 ? VALID_A : VALID_B;
        selectFiles(input, [makeFile(serializePaymentRequestFile(frag))]);
        await flushAsync();
        validCount++;
        expect(screen.getByText(READY)).toBeTruthy();
        expect(acceptedFragments.at(-1)).toBe(frag);
      } else {
        const bad = invalidBodies[Math.floor(i / 2) % invalidBodies.length]!;
        selectFiles(input, [bad.file()]);
        await flushAsync();
        expect(screen.getByText(bad.message)).toBeTruthy();
        expect(screen.queryByText(READY)).toBeNull();
      }
      expect(input.value).toBe('');
    }
    expect(onText).toHaveBeenCalledTimes(validCount);
    expect(acceptedFragments).toHaveLength(200);
  });

  it('rejects 200 repeated oversized files without invoking arrayBuffer for declared overflow', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    render(<PaymentRequestFileInput onText={onText} />);
    const input = screen.getByLabelText<HTMLInputElement>('Payment request file');
    const declaredReader = vi.fn(() => Promise.resolve(new ArrayBuffer(0)));

    for (let i = 0; i < 200; i++) {
      if (i % 2 === 0) {
        const oversizedDeclared = makeFile('x', {
          declaredSize: MAX_PAYMENT_REQUEST_FILE_BYTES + 1 + (i % 1024),
          read: declaredReader,
        });
        selectFiles(input, [oversizedDeclared]);
        expect(screen.getByText(TOO_LARGE)).toBeTruthy();
      } else {
        const oversizedActual = makeFile('x', {
          declaredSize: 16,
          read: () => Promise.resolve(new ArrayBuffer(MAX_PAYMENT_REQUEST_FILE_BYTES + 1)),
        });
        selectFiles(input, [oversizedActual]);
        await flushAsync();
        expect(screen.getByText(TOO_LARGE)).toBeTruthy();
      }
    }
    expect(declaredReader).not.toHaveBeenCalled();
    expect(onText).not.toHaveBeenCalled();
  });

  it('resolves 200 rapid sequential and out-of-order concurrent reads to the newest selection only', async () => {
    const prng = makePrng(20_261_208);
    const committed: string[] = [];
    const signals: AbortSignal[] = [];
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>((fragment, signal) => {
      signals.push(signal);
      committed.push(fragment);
      return true;
    });
    render(<PaymentRequestFileInput onText={onText} />);
    const input = screen.getByLabelText<HTMLInputElement>('Payment request file');

    const pending: { readonly resolve: () => void; readonly index: number }[] = [];
    for (let i = 0; i < 200; i++) {
      const frag = i === 199 ? VALID_B : VALID_A;
      const text = serializePaymentRequestFile(frag);
      const read = deferred<ArrayBuffer>();
      pending.push({
        index: i,
        resolve: () => read.resolve(encodeUtf8(text)),
      });
      selectFiles(input, [makeFile(text, { read: () => read.promise })]);
    }

    // Shuffle all 199 superseded reads and resolve them before the final (index 199) read.
    const superseded = pending.slice(0, 199);
    for (let i = superseded.length - 1; i > 0; i--) {
      const j = Math.floor(prng() * (i + 1));
      const tmp = superseded[i]!;
      superseded[i] = superseded[j]!;
      superseded[j] = tmp;
    }
    for (const item of superseded) {
      item.resolve();
    }
    await flushAsync();
    expect(committed).toEqual([]);
    expect(screen.queryByText(READY)).toBeNull();

    pending[199]!.resolve();
    await waitFor(() => {
      expect(committed).toEqual([VALID_B]);
    });
    expect(screen.getByText(READY)).toBeTruthy();
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
  });

  it('preserves staged valid previews across 100 repeated cancelled file selections', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    const changed = vi.fn();
    render(<PaymentRequestFileInput onText={onText} onInputChange={changed} />);
    const input = screen.getByLabelText<HTMLInputElement>('Payment request file');

    selectFiles(input, [makeFile(serializePaymentRequestFile(VALID_A))]);
    await flushAsync();
    expect(screen.getByText(READY)).toBeTruthy();

    for (let i = 0; i < 100; i++) {
      selectFiles(input, []);
      expect(screen.getByText(READY)).toBeTruthy();
    }
    expect(onText).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledOnce();
  });

  it('cleans up 100 repeated invalidation, cancellation, lock, visibility and unmount cycles with bounded heap', async () => {
    const startHeap = process.memoryUsage().heapUsed;
    const signals: AbortSignal[] = [];
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);

    for (let i = 0; i < 100; i++) {
      const read = deferred<ArrayBuffer>();
      const text = serializePaymentRequestFile(VALID_A);
      const { rerender, unmount, container } = render(
        <details open>
          <summary>Import</summary>
          <PaymentRequestFileInput scopeKey={i} supersededEpoch={0} onText={onText} />
        </details>,
      );
      const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
      selectFiles(input, [makeFile(text, { read: () => read.promise })]);

      const mode = i % 5;
      if (mode === 0) {
        rerender(
          <details open>
            <summary>Import</summary>
            <PaymentRequestFileInput scopeKey={i + 1000} supersededEpoch={0} onText={onText} />
          </details>,
        );
      } else if (mode === 1) {
        rerender(
          <details open>
            <summary>Import</summary>
            <PaymentRequestFileInput scopeKey={i} supersededEpoch={1} onText={onText} />
          </details>,
        );
      } else if (mode === 2) {
        act(() => {
          notifyAppLock('idle');
        });
      } else if (mode === 3) {
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
        act(() => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
        vi.restoreAllMocks();
      } else {
        unmount();
      }

      read.resolve(encodeUtf8(text));
      await flushAsync();
      if (mode !== 4) unmount();
    }

    // Verify a subsequent consumer-abort cycle still cleans up cleanly.
    const consumerHold = deferred<boolean>();
    const consumerFn = vi.fn((_frag: string, sig: AbortSignal) => {
      signals.push(sig);
      return consumerHold.promise;
    });
    const last = render(<PaymentRequestFileInput onText={consumerFn} />);
    selectFiles(last.container.querySelector<HTMLInputElement>('input[type="file"]')!, [
      makeFile(serializePaymentRequestFile(VALID_A)),
    ]);
    await waitFor(() => {
      expect(consumerFn).toHaveBeenCalledOnce();
    });
    last.unmount();
    expect(signals[0]?.aborted).toBe(true);
    consumerHold.resolve(true);
    await flushAsync();

    expect(onText).not.toHaveBeenCalled();
    const heapDeltaMb = (process.memoryUsage().heapUsed - startHeap) / (1024 * 1024);
    expect(heapDeltaMb).toBeLessThan(64);
  });
});
