import { canonicalize, encodeBase64Url } from '@ghostpay/invoice-schema';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseArgs } from './args.js';
import { Ctx } from './ctx.js';
import { KEY_HEX, makeIo, SPEC, stdoutJson } from './fixtures.testutil.js';
import { run } from './run.js';
import { readPassphrase, secretOpts } from './secrets.js';

describe('CLI hint and usage parity', () => {
  it('readPassphrase missing-source hint lists file, env NAME, and stdin for default and custom prefixes', async () => {
    const ctx = new Ctx(makeIo(), true);

    await expect(readPassphrase(ctx, parseArgs([], secretOpts('passphrase')))).rejects.toMatchObject({
      code: 'SECRET_SOURCE_MISSING',
      hint: 'Use --passphrase-file PATH, --passphrase-env NAME or --passphrase-stdin.',
    });

    await expect(readPassphrase(ctx, parseArgs([], secretOpts('new-passphrase')), 'new-passphrase')).rejects.toMatchObject({
      code: 'SECRET_SOURCE_MISSING',
      hint: 'Use --new-passphrase-file PATH, --new-passphrase-env NAME or --new-passphrase-stdin.',
    });
  });

  it.each(['verify', 'status'] as const)('payment %s help output documents --force alongside --out', async (action) => {
    const textIo = makeIo();
    expect(await run(['payment', action, '--help'], textIo)).toBe(0);
    expect(textIo.out.join('')).toContain('[--out report.json] [--force]');

    const jsonIo = makeIo();
    expect(await run(['payment', action, '--help', '--json'], jsonIo)).toBe(0);
    const payload = stdoutJson(jsonIo) as { ok: boolean; usage: string };
    expect(payload.ok).toBe(true);
    expect(payload.usage).toContain('[--out report.json] [--force]');
  });
});

describe('CLI invoice rejection wording', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const commands: readonly (readonly string[])[] = [
    ['invoice', 'verify'],
    ['qr', 'encode', '--kind', 'invoice'],
  ];
  const failureOf = async (command: readonly string[], link: string) => {
    const io = makeIo({ 'link.txt': link });
    expect(await run([...command, '--in', 'link.txt', '--json'], io)).toBe(1);
    expect(io.out).toEqual([]);
    return (JSON.parse(io.err.join('')) as { error: { code: string; message: string; hint?: string } }).error;
  };
  const encryptedLink = async (): Promise<string> => {
    const io = makeIo({ 'spec.json': JSON.stringify(SPEC), 'key.txt': KEY_HEX });
    expect(await run(['invoice', 'create', '--in', 'spec.json', '--key-file', 'key.txt', '--out', 'signed.json'], io)).toBe(0);
    io.out.length = 0;
    expect(await run(['invoice', 'link', '--in', 'signed.json', '--base', 'https://pay.example/p', '--encrypt'], io)).toBe(0);
    return io.out.join('').trim();
  };

  it.each(commands)('does not call the input invalid when local cryptography could not run (%s %s)', async (...command) => {
    const link = await encryptedLink();
    vi.stubGlobal('crypto', { subtle: { importKey: () => Promise.reject(new Error('provider text')) } });
    expect(await failureOf(command, link)).toEqual({
      code: 'VERIFICATION_UNAVAILABLE',
      message: 'local encryption or decryption could not run (VERIFICATION_UNAVAILABLE).',
      hint: 'The input was not judged. Free some memory and try again, or run `ghostpay doctor` to check Web Crypto.',
    });
  });

  it.each(commands)('suggests an update for an invoice from a newer version (%s %s)', async (...command) => {
    const body = canonicalize({ alg: 'none', inv: { v: 3 }, sig: '00' });
    const link = `https://pay.example/p#gpi=v1.${encodeBase64Url(new TextEncoder().encode(body))}`;
    expect(await failureOf(command, link)).toEqual({
      code: 'NEWER_VERSION',
      message: 'invoice rejected (NEWER_VERSION).',
      hint: 'Update GhostPay and try again, or ask the seller for a compatible invoice.',
    });
  });

  it.each(commands)('says the same for a link whose own version is newer (%s %s)', async (...command) => {
    for (const link of ['#gpi=v2.abc', 'https://pay.example/p#gpi=v2.abc']) {
      expect(await failureOf(command, link)).toEqual({
        code: 'NEWER_VERSION',
        message: 'invoice rejected (NEWER_VERSION).',
        hint: 'Update GhostPay and try again, or ask the seller for a compatible invoice.',
      });
    }
  });

  it('still refuses the page of a newer link by the rules for every payment link', async () => {
    for (const page of ['http://pay.example/p', 'https://user@pay.example/p', 'https://pay.example/p?x=1', 'junk'])
      expect((await failureOf(['invoice', 'verify'], `${page}#gpi=v2.abc`)).code).toBe('bad-link');
  });
});
