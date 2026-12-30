import { describe, expect, it } from 'vitest';
import { parseArgs } from './args.js';
import { Ctx } from './ctx.js';
import { makeIo, stdoutJson } from './fixtures.testutil.js';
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
