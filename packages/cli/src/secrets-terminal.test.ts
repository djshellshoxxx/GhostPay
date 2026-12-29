import { describe, expect, it } from 'vitest';
import { parseArgs } from './args.js';
import { Ctx } from './ctx.js';
import { allOutput, G, G2, KEY_HEX, makeIo, SECRET_HEX, SIGNER, SPEC, type TestIo } from './fixtures.testutil.js';
import type { ExtrasIo } from './node-extras.js';
import { readPassphrase, readSecret, secretOpts } from './secrets.js';
import { run } from './run.js';

const PASS = 'birch-velvet-otter-copper-archer-quartz';
const envelope = {
  v: 1, kdf: 'scrypt', kdfParams: { N: 16384, r: 8, p: 1, salt: 'ab'.repeat(16) },
  cipher: 'AES-256-GCM', iv: 'cd'.repeat(12),
  meta: { metaAddress: `st:eth:0x${G}${G2}`, signer: SIGNER }, ciphertext: '11'.repeat(200),
};

/** A test adapter whose standard input is an interactive terminal, where typed text is echoed. */
function terminal(files: Record<string, string> = {}): TestIo & ExtrasIo {
  const io = Object.assign(makeIo(files), { stdinIsTerminal: true });
  io.stdinText = `${KEY_HEX}\n`;
  return io;
}

async function unsignedInvoice(): Promise<string> {
  const io = makeIo({ 'spec.json': JSON.stringify({ ...SPEC, signer: SIGNER }) });
  expect(await run(['invoice', 'create', '--in', 'spec.json', '--out', 'inv.json'], io)).toBe(0);
  return io.files.get('inv.json') as string;
}

const refused = (io: TestIo, before: number): void => {
  expect(io.stdinReads).toBe(0);
  expect(io.files.size).toBe(before);
  expect(io.out).toEqual([]);
};

describe('secret stdin is refused from an interactive terminal', () => {
  const secretStdin: readonly (readonly [string, readonly string[]])[] = [
    ['backup generate --passphrase-stdin', ['backup', 'generate', '--passphrase-stdin', '--out', 'seller.json']],
    ['backup generate --passphrase-file -', ['backup', 'generate', '--passphrase-file', '-', '--out', 'seller.json']],
    ['backup create --spending-key-stdin', ['backup', 'create', '--spending-key-stdin', '--viewing-key-file', 'view', '--signing-key-file', 'sign', '--passphrase-file', 'pass', '--out', 'seller.json']],
    ['backup create --viewing-key-file -', ['backup', 'create', '--spending-key-file', 'spend', '--viewing-key-file', '-', '--signing-key-file', 'sign', '--passphrase-file', 'pass', '--out', 'seller.json']],
    ['backup rekey --passphrase-stdin', ['backup', 'rekey', '--in', 'backup', '--passphrase-stdin', '--new-passphrase-file', 'pass', '--out', 'new']],
    ['backup rekey --new-passphrase-stdin', ['backup', 'rekey', '--in', 'backup', '--passphrase-file', 'pass', '--new-passphrase-stdin', '--out', 'new']],
    ['backup verify --passphrase-stdin', ['backup', 'verify', '--in', 'backup', '--passphrase-stdin']],
    ['backup verify --passphrase-file -', ['backup', 'verify', '--in', 'backup', '--passphrase-file', '-']],
    ['invoice sign --key-stdin', ['invoice', 'sign', '--in', 'inv.json', '--key-stdin', '--out', 'signed.json']],
    ['invoice sign --key-file -', ['invoice', 'sign', '--in', 'inv.json', '--key-file', '-', '--out', 'signed.json']],
    ['webhook sign --secret-stdin', ['webhook', 'sign', '--body-file', 'body.json', '--secret-stdin']],
    ['webhook sign --secret-file -', ['webhook', 'sign', '--body-file', 'body.json', '--secret-file', '-']],
  ];

  it.each(secretStdin)('%s exits 2 with SECRET_STDIN_TERMINAL, reads nothing and writes nothing', async (_name, argv) => {
    const io = terminal({
      backup: JSON.stringify(envelope), pass: PASS, spend: '00'.repeat(31) + '01', view: '00'.repeat(31) + '02', sign: KEY_HEX,
      'inv.json': await unsignedInvoice(), 'body.json': '{"a":1}\n', 'sec.txt': SECRET_HEX,
    });
    const before = io.files.size;
    expect(await run([...argv, '--json'], io)).toBe(2);
    refused(io, before);
    const error = (JSON.parse(io.err.join('')) as { error: { code: string; message: string; hint: string } }).error;
    expect(error.code).toBe('SECRET_STDIN_TERMINAL');
    expect(error.hint).toMatch(/pipe/i);
    expect(error.hint).toMatch(/-file/);
    expect(error.hint).toMatch(/-env/);
    for (const secret of [PASS, KEY_HEX, SECRET_HEX]) expect(allOutput(io)).not.toContain(secret);
  });

  it('reports the refusal in human mode as an ordinary usage error', async () => {
    const io = terminal({ 'inv.json': await unsignedInvoice() });
    expect(await run(['invoice', 'sign', '--in', 'inv.json', '--key-stdin'], io)).toBe(2);
    expect(io.stdinReads).toBe(0);
    expect(io.err.join('')).toContain('ghostpay: error:');
    expect(io.err.join('')).toContain('hint:');
  });

  it('guards the shared Ctx readers rather than each command', async () => {
    const io = terminal();
    await expect(new Ctx(io, true).secret('-')).rejects.toMatchObject({ code: 'SECRET_STDIN_TERMINAL', kind: 'usage' });
    await expect(new Ctx(io, true).secretStdin()).rejects.toMatchObject({ code: 'SECRET_STDIN_TERMINAL' });
    await expect(readSecret(new Ctx(io, true), parseArgs(['--key-stdin'], secretOpts('key')), 'key', { label: 'signing key', minBytes: 32, maxBytes: 32 }, true))
      .rejects.toMatchObject({ code: 'SECRET_STDIN_TERMINAL' });
    await expect(readPassphrase(new Ctx(io, true), parseArgs(['--passphrase-stdin'], secretOpts('passphrase'))))
      .rejects.toMatchObject({ code: 'SECRET_STDIN_TERMINAL' });
    expect(io.stdinReads).toBe(0);
  });

  it('does not consume the single stdin slot, so a later non-secret read still works', async () => {
    const io = terminal();
    const ctx = new Ctx(io, true);
    await expect(ctx.secretStdin()).rejects.toMatchObject({ code: 'SECRET_STDIN_TERMINAL' });
    expect(ctx.stdinUsed).toBe(false);
    expect(await ctx.read('-')).toBe(`${KEY_HEX}\n`);
    expect(io.stdinReads).toBe(1);
  });
});

describe('terminal refusal leaves every other input path unchanged', () => {
  it('a non-secret document may still be read from a terminal with --in -', async () => {
    const io = terminal();
    io.stdinText = JSON.stringify({ ...SPEC, signer: SIGNER });
    expect(await run(['invoice', 'create', '--in', '-', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(1);
  });

  it('a non-secret body may come from a terminal while the secret is a file', async () => {
    const io = terminal({ 'sec.txt': SECRET_HEX });
    io.stdinText = '{"a":1}\n';
    expect(await run(['webhook', 'sign', '--body-file', '-', '--secret-file', 'sec.txt', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(1);
  });

  it.each([
    ['absent stdinIsTerminal', undefined],
    ['stdinIsTerminal false', false],
  ] as const)('%s keeps secrets from piped stdin working', async (_name, flag) => {
    const io = Object.assign(makeIo({ 'inv.json': await unsignedInvoice() }), flag === undefined ? {} : { stdinIsTerminal: flag });
    io.stdinText = `${KEY_HEX}\n`;
    expect(await run(['invoice', 'sign', '--in', 'inv.json', '--key-stdin', '--out', 'signed.json', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(1);
    expect(io.files.has('signed.json')).toBe(true);
  });

  it('piped passphrase and key-file dash forms keep working', async () => {
    const io = Object.assign(makeIo(), { stdinIsTerminal: false });
    io.stdinText = `${PASS}\n`;
    expect(await run(['backup', 'generate', '--passphrase-file', '-', '--out', 'seller.json', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(1);
    expect(io.files.has('seller.json')).toBe(true);
  });

  it('file and environment secret sources are unaffected by a terminal stdin', async () => {
    const io = terminal({ 'inv.json': await unsignedInvoice(), 'key.txt': KEY_HEX });
    io.env['SIGN_KEY'] = KEY_HEX;
    expect(await run(['invoice', 'sign', '--in', 'inv.json', '--key-file', 'key.txt', '--out', 'a.json', '--json'], io)).toBe(0);
    expect(await run(['invoice', 'sign', '--in', 'inv.json', '--key-env', 'SIGN_KEY', '--out', 'b.json', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(0);
  });
});
