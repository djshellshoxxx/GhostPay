// @vitest-environment jsdom
import { FRAGMENT_PREFIX, MAX_DECODED_BYTES, MAX_PAYMENT_REQUEST_FILE_BYTES, encodeBase64Url, serializePaymentRequestFile } from '@ghostpay/invoice-schema';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession } from '../lib/session';
import { PaymentRequestFileInput } from './PaymentRequestFileInput';

const FRAGMENT = '#gpi=v1.e30';
const NEXT_FRAGMENT = '#gpi=v1.W10';
const INVALID = 'Cannot read this request file. Choose a valid GhostPay request file.';
const READY = 'Request file is ready for review.';
const TOO_LARGE = 'Request file exceeds the 24 KiB size limit.';
const ENVELOPE_TOO_LARGE = 'The invoice link is larger than the 16 KiB limit and was rejected.';
const bytes = (text: string): ArrayBuffer => new TextEncoder().encode(text).buffer;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fileFor(text: string, read?: () => Promise<ArrayBuffer>): File {
  const data = bytes(text);
  // Browser File.arrayBuffer is absent in this DOM runtime; inject only the native read boundary.
  const file = new File([data], 'not-a-trusted-label.bin', { type: 'application/octet-stream' });
  Object.defineProperty(file, 'arrayBuffer', { configurable: true, value: read ?? vi.fn(() => Promise.resolve(data)) });
  return file;
}
function select(file?: File): HTMLInputElement {
  const input = screen.getByLabelText<HTMLInputElement>('Payment request file');
  fireEvent.change(input, { target: { files: file === undefined ? [] : [file] } });
  return input;
}

beforeEach(() => { clearSession(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('local payment request file intake', () => {
  it('reads only an explicitly selected file and passes its exact fragment, independent of MIME and filename', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    const changed = vi.fn();
    render(<PaymentRequestFileInput onText={onText} onInputChange={changed} />);
    expect(onText).not.toHaveBeenCalled();
    const input = select(fileFor(serializePaymentRequestFile(FRAGMENT)));
    expect(input.value).toBe('');
    expect(await screen.findByText(READY)).toBeTruthy();
    expect(onText).toHaveBeenCalledOnce();
    expect(onText.mock.calls[0]?.[0]).toBe(FRAGMENT);
    expect(changed).toHaveBeenCalledOnce();
    expect(document.body.textContent).not.toContain('not-a-trusted-label.bin');
  });

  it('allows the same file to be selected again without retaining native input state', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    render(<PaymentRequestFileInput onText={onText} />);
    const file = fileFor(serializePaymentRequestFile(FRAGMENT));
    select(file);
    await screen.findByText(READY);
    select(file);
    await waitFor(() => { expect(onText).toHaveBeenCalledTimes(2); });
    expect(screen.getByLabelText<HTMLInputElement>('Payment request file').value).toBe('');
  });

  it('rejects declared overflow before calling the file reader and invalidates the preceding preview first', async () => {
    const read = vi.fn(() => Promise.resolve(new ArrayBuffer(0)));
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    const changed = vi.fn();
    render(<PaymentRequestFileInput onText={onText} onInputChange={changed} />);
    select(fileFor(serializePaymentRequestFile(FRAGMENT)));
    await screen.findByText(READY);
    select(fileFor('x'.repeat(MAX_PAYMENT_REQUEST_FILE_BYTES + 1), read));
    expect(screen.getByText(TOO_LARGE)).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(onText).toHaveBeenCalledOnce();
    expect(screen.queryByText(READY)).toBeNull();
  });

  it.each(['', '{}', '{"format":"secret-name","version":1,"fragment":"secret-fragment"}', '\ufeff' + serializePaymentRequestFile(FRAGMENT)])('rejects an empty or invalid wrapper without exposing contents', async (text) => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    render(<PaymentRequestFileInput onText={onText} />);
    select(fileFor(text));
    expect(await screen.findByText(INVALID)).toBeTruthy();
    expect(onText).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('secret-name');
    expect(document.body.textContent).not.toContain('secret-fragment');
  });

  it('says that a file holds an invoice from a newer version, without passing it on', async () => {
    const onText = vi.fn(() => true);
    render(<PaymentRequestFileInput onText={onText} />);
    select(fileFor(serializePaymentRequestFile(FRAGMENT).replace('#gpi=v1.', '#gpi=v2.')));
    expect(await screen.findByText(/uses a newer version than this copy of GhostPay can read/)).toBeTruthy();
    expect(screen.queryByText(INVALID)).toBeNull();
    expect(onText).not.toHaveBeenCalled();
  });

  it('checks actual bytes after a declared-small read', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    render(<PaymentRequestFileInput onText={onText} />);
    select(fileFor('x', () => Promise.resolve(new ArrayBuffer(MAX_PAYMENT_REQUEST_FILE_BYTES + 1))));
    expect(await screen.findByText(TOO_LARGE)).toBeTruthy();
    expect(onText).not.toHaveBeenCalled();
  });

  it('refuses truncated reads and malformed UTF-8 instead of repairing them', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    render(<PaymentRequestFileInput onText={onText} />);
    select(fileFor('xx', () => Promise.resolve(bytes('x'))));
    await screen.findByText(INVALID);
    select(fileFor('xx', () => Promise.resolve(new Uint8Array([0xc3, 0x28]).buffer)));
    await screen.findByText(INVALID);
    expect(onText).not.toHaveBeenCalled();
  });

  it('does not expose reader or consumer exception details', async () => {
    const onText = vi.fn((): boolean => { throw new Error('secret from consumer'); });
    render(<PaymentRequestFileInput onText={onText} />);
    select(fileFor('xx', () => Promise.reject(new Error('secret from reader'))));
    await screen.findByText(INVALID);
    expect(onText).not.toHaveBeenCalled();
    select(fileFor(serializePaymentRequestFile(FRAGMENT)));
    await waitFor(() => { expect(onText).toHaveBeenCalledOnce(); });
    await screen.findByText(INVALID);
    expect(document.body.textContent).not.toContain('secret from');
  });

  it('keeps the latest selected request when an older read resolves later', async () => {
    const first = deferred<ArrayBuffer>();
    const firstText = serializePaymentRequestFile(FRAGMENT);
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    render(<PaymentRequestFileInput onText={onText} />);
    select(fileFor(firstText, () => first.promise));
    select(fileFor(serializePaymentRequestFile(NEXT_FRAGMENT)));
    await screen.findByText(READY);
    await act(async () => { first.resolve(bytes(firstText)); await first.promise; });
    expect(onText).toHaveBeenCalledOnce();
    expect(onText.mock.calls[0]?.[0]).toBe(NEXT_FRAGMENT);
  });

  it('an invalid replacement discards an older pending read', async () => {
    const read = deferred<ArrayBuffer>();
    const text = serializePaymentRequestFile(FRAGMENT);
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    render(<PaymentRequestFileInput onText={onText} />);
    select(fileFor(text, () => read.promise));
    select(fileFor('{}'));
    await screen.findByText(INVALID);
    await act(async () => { read.resolve(bytes(text)); await read.promise; });
    expect(onText).not.toHaveBeenCalled();
    expect(screen.queryByText(READY)).toBeNull();
  });

  it('honors a parent revision changed by a newer QR input', async () => {
    const read = deferred<ArrayBuffer>();
    const text = serializePaymentRequestFile(FRAGMENT);
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    let revision = 0;
    const begin = (): (() => boolean) => { const ownRevision = ++revision; return () => revision === ownRevision; };
    render(<PaymentRequestFileInput onText={onText} onInputChange={begin} />);
    select(fileFor(text, () => read.promise));
    revision += 1;
    await act(async () => { read.resolve(bytes(text)); await read.promise; });
    expect(onText).not.toHaveBeenCalled();
    expect(screen.queryByText(READY)).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('invalidates a read when the parent scope changes and when the seller session locks without a render', async () => {
    const first = deferred<ArrayBuffer>();
    const second = deferred<ArrayBuffer>();
    const text = serializePaymentRequestFile(FRAGMENT);
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    const { rerender } = render(<PaymentRequestFileInput scopeKey="first" onText={onText} />);
    select(fileFor(text, () => first.promise));
    rerender(<PaymentRequestFileInput scopeKey="second" onText={onText} />);
    await act(async () => { first.resolve(bytes(text)); await first.promise; });
    select(fileFor(text, () => second.promise));
    clearSession();
    await act(async () => { second.resolve(bytes(text)); await second.promise; });
    expect(onText).not.toHaveBeenCalled();
    expect(screen.queryByText(READY)).toBeNull();
  });

  it('invalidates a close/reopen cycle even when native toggle events coalesce', async () => {
    const read = deferred<ArrayBuffer>();
    const text = serializePaymentRequestFile(FRAGMENT);
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    const changed = vi.fn();
    const { container } = render(<details open><summary>Import</summary><PaymentRequestFileInput onText={onText} onInputChange={changed} /></details>);
    select(fileFor(text, () => read.promise));
    const details = container.querySelector('details')!;
    await act(async () => {
      details.open = false;
      details.open = true;
      read.resolve(bytes(text));
      await read.promise;
    });
    expect(onText).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(READY)).toBeNull();
  });

  it('aborts an active consumer and clears its preview on hide', async () => {
    const open = deferred<boolean>();
    let signal: AbortSignal | undefined;
    const changed = vi.fn();
    const onText = vi.fn((_fragment: string, currentSignal: AbortSignal) => { signal = currentSignal; return open.promise; });
    render(<PaymentRequestFileInput onText={onText} onInputChange={changed} />);
    select(fileFor(serializePaymentRequestFile(FRAGMENT)));
    await waitFor(() => { expect(onText).toHaveBeenCalledOnce(); });
    expect(signal?.aborted).toBe(false);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(signal?.aborted).toBe(true);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(changed).toHaveBeenNthCalledWith(1, 'select');
    expect(changed).toHaveBeenNthCalledWith(2, 'invalidate');
    await act(async () => { open.resolve(true); await open.promise; });
    expect(screen.queryByText(READY)).toBeNull();
  });

  it('does not start reads in a hidden document or closed disclosure', () => {
    const reader = vi.fn(() => Promise.resolve(bytes(serializePaymentRequestFile(FRAGMENT))));
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    const { container } = render(<details><summary>Import</summary><PaymentRequestFileInput onText={onText} /></details>);
    select(fileFor(serializePaymentRequestFile(FRAGMENT), reader));
    expect(reader).not.toHaveBeenCalled();
    act(() => { container.querySelector('details')!.open = true; });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    select(fileFor(serializePaymentRequestFile(FRAGMENT), reader));
    expect(reader).not.toHaveBeenCalled();
  });

  it('aborts a pending consumer on unmount and honors explicit consumer refusal', async () => {
    const open = deferred<boolean>();
    let signal: AbortSignal | undefined;
    const onText = vi.fn((_fragment: string, currentSignal: AbortSignal) => { signal = currentSignal; return open.promise; });
    const { unmount } = render(<PaymentRequestFileInput onText={onText} />);
    select(fileFor(serializePaymentRequestFile(FRAGMENT)));
    await waitFor(() => { expect(onText).toHaveBeenCalledOnce(); });
    unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => { open.resolve(true); await open.promise; });
    render(<PaymentRequestFileInput onText={() => false} />);
    select(fileFor(serializePaymentRequestFile(FRAGMENT)));
    expect(await screen.findByText('Request file was not accepted.')).toBeTruthy();
    expect(screen.queryByText(READY)).toBeNull();
  });

  it('preserves a staged preview and active read when file selection is cancelled with empty files', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    const changed = vi.fn();
    render(<PaymentRequestFileInput onText={onText} onInputChange={changed} />);
    select(fileFor(serializePaymentRequestFile(FRAGMENT)));
    await screen.findByText(READY);
    select(undefined);
    expect(screen.getByText(READY)).toBeTruthy();
    expect(changed).toHaveBeenCalledOnce();

    const read = deferred<ArrayBuffer>();
    const pendingText = serializePaymentRequestFile(NEXT_FRAGMENT);
    select(fileFor(pendingText, () => read.promise));
    expect(changed).toHaveBeenCalledTimes(2);
    select(undefined);
    expect(changed).toHaveBeenCalledTimes(2);
    await act(async () => { read.resolve(bytes(pendingText)); await read.promise; });
    expect(onText).toHaveBeenCalledTimes(2);
    expect(onText.mock.calls[1]?.[0]).toBe(NEXT_FRAGMENT);
  });

  it('does not notify parent or read when invoked in a hidden document or closed disclosure', () => {
    const reader = vi.fn(() => Promise.resolve(bytes(serializePaymentRequestFile(FRAGMENT))));
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    const changed = vi.fn();
    const { container } = render(<details><summary>Import</summary><PaymentRequestFileInput onText={onText} onInputChange={changed} /></details>);
    select(fileFor(serializePaymentRequestFile(FRAGMENT), reader));
    expect(changed).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
    act(() => { container.querySelector('details')!.open = true; });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    select(fileFor(serializePaymentRequestFile(FRAGMENT), reader));
    expect(changed).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();
  });

  it('fails closed without reading when multiple files are selected at once', async () => {
    const firstReader = vi.fn(() => Promise.resolve(bytes(serializePaymentRequestFile(FRAGMENT))));
    const secondReader = vi.fn(() => Promise.resolve(bytes(serializePaymentRequestFile(NEXT_FRAGMENT))));
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    const changed = vi.fn();
    render(<PaymentRequestFileInput onText={onText} onInputChange={changed} />);
    select(fileFor(serializePaymentRequestFile(FRAGMENT)));
    await screen.findByText(READY);
    const input = screen.getByLabelText<HTMLInputElement>('Payment request file');
    fireEvent.change(input, {
      target: {
        files: [
          fileFor(serializePaymentRequestFile(FRAGMENT), firstReader),
          fileFor(serializePaymentRequestFile(NEXT_FRAGMENT), secondReader),
        ],
      },
    });
    expect(await screen.findByText(INVALID)).toBeTruthy();
    expect(screen.queryByText(READY)).toBeNull();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(firstReader).not.toHaveBeenCalled();
    expect(secondReader).not.toHaveBeenCalled();
    expect(onText).toHaveBeenCalledOnce();
  });

  it('reports the 16 KiB envelope limit when a <=24 KiB file carries an oversized fragment, while keeping non-fragments invalid', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    render(<PaymentRequestFileInput onText={onText} />);
    const oversizedFragment = FRAGMENT_PREFIX + encodeBase64Url(new Uint8Array(MAX_DECODED_BYTES + 1));
    const oversizedWrapper = JSON.stringify({
      format: 'ghostpay-payment-request',
      version: 1,
      fragment: oversizedFragment,
    });
    expect(oversizedWrapper.length).toBeLessThanOrEqual(MAX_PAYMENT_REQUEST_FILE_BYTES);
    select(fileFor(oversizedWrapper));
    expect(await screen.findByText(ENVELOPE_TOO_LARGE)).toBeTruthy();

    const oversizedNonFragment = JSON.stringify({
      format: 'ghostpay-payment-request',
      version: 1,
      fragment: `https://example.test/${'a'.repeat(22_000)}`,
    });
    expect(oversizedNonFragment.length).toBeLessThanOrEqual(MAX_PAYMENT_REQUEST_FILE_BYTES);
    select(fileFor(oversizedNonFragment));
    expect(await screen.findByText(INVALID)).toBeTruthy();
    expect(onText).not.toHaveBeenCalled();
  });

  it('accepts a valid selection after a pre-selection coalesced close/reopen cycle', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    const { container } = render(<details open><summary>Import</summary><PaymentRequestFileInput onText={onText} /></details>);
    const details = container.querySelector('details')!;
    details.open = false;
    details.open = true;
    select(fileFor(serializePaymentRequestFile(FRAGMENT)));
    expect(await screen.findByText(READY)).toBeTruthy();
    expect(onText).toHaveBeenCalledOnce();
    expect(onText.mock.calls[0]?.[0]).toBe(FRAGMENT);
  });

  it('bounds reads with file.slice(0, MAX + 1) when slice supports arrayBuffer and ignores mutating size getters', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    render(<PaymentRequestFileInput onText={onText} />);

    // 1. Oversized backing data masked by small declared size uses bounded slice instead of unsliced arrayBuffer.
    const validText = serializePaymentRequestFile(FRAGMENT);
    const validData = bytes(validText);
    const unboundedRead = vi.fn(() => Promise.reject(new Error('unbounded read')));
    const overflowSliceRead = vi.fn(() => Promise.resolve(new ArrayBuffer(MAX_PAYMENT_REQUEST_FILE_BYTES + 1)));
    const spoofedFile = new File(['x'], 'spoofed.gpr.json', { type: 'application/json' });
    Object.defineProperty(spoofedFile, 'size', { configurable: true, value: 16 });
    Object.defineProperty(spoofedFile, 'arrayBuffer', { configurable: true, value: unboundedRead });
    const sliceSpy = vi.fn(() => {
      const sliced = new Blob([]);
      Object.defineProperty(sliced, 'arrayBuffer', { configurable: true, value: overflowSliceRead });
      return sliced;
    });
    Object.defineProperty(spoofedFile, 'slice', { configurable: true, value: sliceSpy });

    select(spoofedFile);
    expect(await screen.findByText(TOO_LARGE)).toBeTruthy();
    expect(sliceSpy).toHaveBeenCalledWith(0, MAX_PAYMENT_REQUEST_FILE_BYTES + 1);
    expect(overflowSliceRead).toHaveBeenCalledOnce();
    expect(unboundedRead).not.toHaveBeenCalled();

    // 2. Prototype-inherited File slice/arrayBuffer (!Object.hasOwn) uses bounded slice without touching unsliced arrayBuffer.
    const validSliceRead = vi.fn(() => Promise.resolve(validData));
    const protoSliceSpy = vi.fn((start?: number, end?: number) => {
      void start;
      void end;
      const sliced = new Blob([]);
      Object.defineProperty(sliced, 'arrayBuffer', { configurable: true, value: validSliceRead });
      return sliced;
    });
    class InheritedSliceFile extends File {
      override slice(start?: number, end?: number): Blob {
        return protoSliceSpy(start, end);
      }
      override arrayBuffer(): Promise<ArrayBuffer> {
        return unboundedRead();
      }
    }
    const inheritedFile = new InheritedSliceFile([validData], 'inherited-sliced.gpr.json', { type: 'application/json' });
    expect(Object.hasOwn(inheritedFile, 'arrayBuffer')).toBe(false);
    expect(Object.hasOwn(inheritedFile, 'slice')).toBe(false);
    select(inheritedFile);
    expect(await screen.findByText(READY)).toBeTruthy();
    expect(protoSliceSpy).toHaveBeenCalledWith(0, MAX_PAYMENT_REQUEST_FILE_BYTES + 1);
    expect(validSliceRead).toHaveBeenCalledOnce();
    expect(onText).toHaveBeenCalledOnce();
    expect(unboundedRead).not.toHaveBeenCalled();

    // 3. Mutating file.size getter cannot bypass size consistency check across initial gate and async verification.
    let sizeReads = 0;
    const toctouFile = fileFor(validText);
    Object.defineProperty(toctouFile, 'size', {
      configurable: true,
      get: () => {
        sizeReads += 1;
        return sizeReads <= 2 ? 16 : validData.byteLength;
      },
    });
    select(toctouFile);
    expect(await screen.findByText(INVALID)).toBeTruthy();
    expect(onText).toHaveBeenCalledOnce();
  });

  it('rejects non-integer file sizes without reading and rejects small declared files that grew within 24 KiB', async () => {
    const onText = vi.fn<(fragment: string, signal: AbortSignal) => boolean>(() => true);
    render(<PaymentRequestFileInput onText={onText} />);

    for (const badSize of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const read = vi.fn(() => Promise.resolve(new ArrayBuffer(0)));
      const file = fileFor('x', read);
      Object.defineProperty(file, 'size', { configurable: true, value: badSize });
      select(file);
      expect(screen.getByText(INVALID)).toBeTruthy();
      expect(read).not.toHaveBeenCalled();
    }

    const validData = bytes(serializePaymentRequestFile(FRAGMENT));
    const grewWithinLimit = fileFor('x', () => Promise.resolve(validData));
    Object.defineProperty(grewWithinLimit, 'size', { configurable: true, value: 12 });
    select(grewWithinLimit);
    expect(await screen.findByText(INVALID)).toBeTruthy();
    expect(onText).not.toHaveBeenCalled();
  });
});
