// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { recognizeRecoveryFile } from './recoveryFile';
import { STEALTH_EXPORT_LIMITS } from './stealthExport';
import { VECTORS } from './paymentKeyExport.testutil';

describe('recovery envelope recognition', () => {
  it.each([
    ['public', VECTORS.files.public.text],
    ['master', VECTORS.files.master.text],
    ['keypair', VECTORS.files.single.text],
    ['keypair', VECTORS.files.archive.text],
  ])('validates a %s envelope without relying on its name', async (kind, text) => {
    await expect(recognizeRecoveryFile(new File([text], 'wrong-name'))).resolves.toEqual({ kind, text });
  });

  it.each(['public', 'keypair', 'master'])('reports a future %s export version during file selection', async (family) => {
    const text = JSON.stringify({ format: `ghostpay-stealth-${family}-v2`, version: 2 });
    await expect(recognizeRecoveryFile(new File([text], 'renamed.json'))).rejects.toMatchObject({
      translation: { key: 'error.stealthExport.unsupportedVersion' },
    });
  });

  it.each([
    '{"format":"ghostpay-stealth-wallet-v2"}',
    '{"format":"ghostpay-stealth-keypair-v2x"}',
    '{"format":"ghostpay-stealth-master-v2"',
    '{"format":"ghostpay-stealth-public-v2","format":"ghostpay-stealth-public-v2"}',
  ])('keeps unknown or malformed future-format claims unrecognized', async (text) => {
    await expect(recognizeRecoveryFile(new File([text], 'renamed.json'))).rejects.toMatchObject({
      translation: { key: 'recoveryFile.unrecognized' },
    });
  });

  it.each([
    '{}',
    '{"format":"ghostpay-stealth-master"}',
    // Each fixture adds one root member. Keep the duplicate version in the raw JSON.
    `{"kdfParams": {},${VECTORS.files.master.text.slice(1)}`,
    `{"version": 1,${VECTORS.files.public.text.slice(1)}`,
  ])('rejects unsupported, mixed and duplicate envelopes', async (text) => {
    await expect(recognizeRecoveryFile(new File([text], 'ghostpay-keystore.json'))).rejects.toThrow();
  });

  it('reports unsupported keystore versions before requesting credentials', async () => {
    await expect(recognizeRecoveryFile(new File(['{"v":2}'], 'future.json'))).rejects.toMatchObject({
      translation: { key: 'error.keystore.unsupportedVersion' },
    });
  });

  it('does not read an abandoned selection', async () => {
    const file = new File([VECTORS.files.master.text], 'master.json');
    const read = vi.spyOn(file, 'text');
    const controller = new AbortController();
    controller.abort();
    await expect(recognizeRecoveryFile(file, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses oversized files before reading their contents', async () => {
    const file = new File([], 'large.json');
    const read = vi.spyOn(file, 'text');
    Object.defineProperty(file, 'size', { value: STEALTH_EXPORT_LIMITS.keypairFileBytes + 1 });
    await expect(recognizeRecoveryFile(file)).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
});
