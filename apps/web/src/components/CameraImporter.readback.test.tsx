// @vitest-environment jsdom
import { cleanup, configure, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QrExchangeError } from '@ghostpay/qr-exchange';
import { I18nProvider } from '../i18n/context';
import { SOURCE_CATALOG } from '../i18n/catalog';
import es from '../../locales/es.json';

const fakes = vi.hoisted(() => ({ decodeQrImage: vi.fn() }));
// Real errors and chunk parsing; only the image decoder is replaced so the test controls what the browser "returns".
vi.mock('@ghostpay/qr-exchange', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), ...fakes }));

import { CameraImporter } from './CameraImporter';

configure({ asyncUtilTimeout: 5000 });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const KEY = 'camera.file.readbackUnreliable';
const english = (SOURCE_CATALOG.messages as Record<string, string>)[KEY];
const status = (): string => screen.getByRole('status').textContent ?? '';
const png = (): File => new File(['x'], 'qr.png', { type: 'image/png' });

describe('image QR import when the browser alters or blocks pixel reads (simulated; not Tor Browser evidence)', () => {
  it('asks the decoder to verify canvas readback so a no-QR result can be told apart from an altered read', async () => {
    fakes.decodeQrImage.mockResolvedValueOnce(null);
    render(<CameraImporter label="Scan" onText={() => true} />);
    await userEvent.setup().upload(screen.getByLabelText('Read a QR from an image'), png());
    await waitFor(() => { expect(fakes.decodeQrImage).toHaveBeenCalledOnce(); });
    expect(fakes.decodeQrImage.mock.calls[0]?.[1]).toMatchObject({ verifyReadback: true });
  });

  it('keeps the plain "no QR code" message when the browser returned faithful pixels', async () => {
    fakes.decodeQrImage.mockResolvedValueOnce(null);
    render(<CameraImporter label="Scan" onText={() => true} />);
    await userEvent.setup().upload(screen.getByLabelText('Read a QR from an image'), png());
    await waitFor(() => { expect(status()).toBe('No QR code was found in that image. Try a sharper image or paste the QR text. A PNG file may work with your current privacy settings.'); });
  });

  it('says the browser is blocking or altering pixel reads, without asking to weaken any protection', async () => {
    fakes.decodeQrImage.mockRejectedValueOnce(new QrExchangeError('READBACK_UNRELIABLE'));
    const onText = vi.fn(() => true);
    render(<CameraImporter label="Scan" onText={onText} />);
    await userEvent.setup().upload(screen.getByLabelText('Read a QR from an image'), png());
    await waitFor(() => { expect(status()).toBe(english); });
    expect(english).toMatch(/blocking or altering/);
    expect(english).toMatch(/PNG screenshot/);
    expect(english).toMatch(/paste the QR text/);
    // Truthful and non-coercive: no instruction to disable, allow or lower any browser protection, and no anonymity claim.
    expect(english).not.toMatch(/\b(?:disable|allow canvas|lower|turn off the|anonymous|secure)\b/i);
    expect(onText).not.toHaveBeenCalled();
  });

  it('leaves the paste box and the image picker usable after the message', async () => {
    fakes.decodeQrImage.mockRejectedValueOnce(new QrExchangeError('READBACK_UNRELIABLE'));
    render(<CameraImporter label="Scan" onText={() => true} />);
    await userEvent.setup().upload(screen.getByLabelText('Read a QR from an image'), png());
    await waitFor(() => { expect(status()).toBe(english); });
    expect(screen.getByLabelText<HTMLTextAreaElement>('Or paste QR text').disabled).toBe(false);
    expect(screen.getByLabelText<HTMLInputElement>('Read a QR from an image').disabled).toBe(false);
  });

  it('shows the English text in an unreviewed locale because the message is a safety statement', async () => {
    fakes.decodeQrImage.mockRejectedValueOnce(new QrExchangeError('READBACK_UNRELIABLE'));
    render(<I18nProvider initialPreference="es" target={document.documentElement}><CameraImporter label="Scan" onText={() => true} /></I18nProvider>);
    const input = await screen.findByLabelText((es.messages as Record<string, string>)['camera.file.label'] as string, undefined, { timeout: 5000 });
    await userEvent.setup().upload(input, png());
    await waitFor(() => { expect(status()).toBe(english); });
    expect((es.messages as Record<string, string>)[KEY]).toBeTypeOf('string');
    expect((es.messages as Record<string, string>)[KEY]).not.toBe(english);
  });
});
