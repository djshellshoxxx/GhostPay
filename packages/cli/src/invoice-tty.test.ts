import { beforeAll, describe, expect, it } from 'vitest';
import { parseArgs } from './args.js';
import { readInvoiceInput, PASSPHRASE_OPTS } from './commands/invoice.js';
import { Ctx } from './ctx.js';
import { allOutput, KEY_HEX, makeIo, SIGNER, SPEC, stdoutJson, type TestIo } from './fixtures.testutil.js';
import type { ExtrasIo } from './node-extras.js';
import { run } from './run.js';

const PASS = 'birch-velvet-otter-copper-archer-quartz';
const BASE = 'https://pay.example/p';

type CliError = { code: string; message: string; hint: string };
const errorOf = (io: TestIo): CliError => (JSON.parse(io.err.join('')) as { error: CliError }).error;

/** A test adapter whose standard input is an interactive terminal, where typed or pasted text is echoed. */
function terminal(files: Record<string, string> = {}): TestIo & ExtrasIo {
  return Object.assign(makeIo(files), { stdinIsTerminal: true });
}

/** A test adapter whose standard input is a pipe or a redirected file. */
function piped(files: Record<string, string> = {}): TestIo & ExtrasIo {
  return Object.assign(makeIo(files), { stdinIsTerminal: false });
}

const docs = { signed: '', plain: '', encrypted: '', protectedLink: '' };

beforeAll(async () => {
  const io = makeIo({ 'spec.json': JSON.stringify(SPEC), 'key.txt': `${KEY_HEX}\n`, 'pass.txt': `${PASS}\n` });
  expect(await run(['invoice', 'create', '--in', 'spec.json', '--key-file', 'key.txt', '--out', 'signed.json'], io)).toBe(0);
  docs.signed = io.files.get('signed.json') as string;
  const link = async (...extra: string[]): Promise<string> => {
    io.out.length = 0;
    expect(await run(['invoice', 'link', '--in', 'signed.json', '--base', BASE, ...extra], io)).toBe(0);
    return io.out.join('').trim();
  };
  docs.plain = await link();
  docs.encrypted = await link('--encrypt');
  docs.protectedLink = await link('--passphrase-file', 'pass.txt');
});

const files = (): Record<string, string> => ({
  'signed.json': docs.signed, 'plain.txt': docs.plain, 'enc.txt': docs.encrypted, 'prot.txt': docs.protectedLink, 'pass.txt': `${PASS}\n`,
});

/** The key sits in the fragment of the link that is encrypted without a passphrase; it must never reach a screen. */
const fragmentOf = (link: string): string => link.slice(link.indexOf('#') + 1);

describe('TTY-2: an invoice or link may not be read from an interactive terminal', () => {
  const commands: readonly (readonly [string, readonly string[]])[] = [
    ['invoice inspect --in -', ['invoice', 'inspect', '--in', '-']],
    ['invoice verify --in -', ['invoice', 'verify', '--in', '-', '--pin', SIGNER]],
  ];

  it.each(commands)('%s exits 2 with INVOICE_STDIN_TERMINAL, reads nothing and prints nothing', async (_name, argv) => {
    const io = terminal(files());
    io.stdinText = `${docs.encrypted}\n`;
    const before = io.files.size;
    expect(await run([...argv, '--json'], io)).toBe(2);
    expect(io.stdinReads).toBe(0);
    expect(io.files.size).toBe(before);
    expect(io.out).toEqual([]);
    const error = errorOf(io);
    expect(error.code).toBe('INVOICE_STDIN_TERMINAL');
    expect(error.message).toMatch(/interactive terminal/);
    expect(error.message).toMatch(/decryption key/);
    expect(error.hint).toMatch(/file/i);
    expect(error.hint).toContain('cat link.txt | ghostpay invoice inspect --in -');
    expect(allOutput(io)).not.toContain(fragmentOf(docs.encrypted));
  });

  it('refuses every form of invoice input, not only a link: the document kind is unknown before it is read', async () => {
    for (const text of [docs.signed, docs.plain, docs.encrypted, docs.protectedLink]) {
      const io = terminal(files());
      io.stdinText = `${text}\n`;
      expect(await run(['invoice', 'inspect', '--in', '-', '--json'], io)).toBe(2);
      expect(errorOf(io).code).toBe('INVOICE_STDIN_TERMINAL');
      expect(io.stdinReads).toBe(0);
    }
  });

  it('reports the refusal in human mode as an ordinary usage error', async () => {
    const io = terminal(files());
    expect(await run(['invoice', 'inspect', '--in', '-'], io)).toBe(2);
    expect(io.stdinReads).toBe(0);
    expect(io.err.join('')).toContain('ghostpay: error:');
    expect(io.err.join('')).toContain('hint:');
  });

  it('guards the shared reader, so a command that passes a path to readInvoiceInput is covered too', async () => {
    const io = terminal(files());
    const args = parseArgs(['--in', '-'], { in: 'value', ...PASSPHRASE_OPTS });
    await expect(readInvoiceInput(new Ctx(io, true), args, '-')).rejects.toMatchObject({ code: 'INVOICE_STDIN_TERMINAL', kind: 'usage' });
    expect(io.stdinReads).toBe(0);
  });

  it('does not consume the single stdin slot when it refuses', async () => {
    const io = terminal(files());
    const ctx = new Ctx(io, true);
    await expect(readInvoiceInput(ctx, parseArgs(['--in', '-'], { in: 'value', ...PASSPHRASE_OPTS }))).rejects.toMatchObject({ code: 'INVOICE_STDIN_TERMINAL' });
    expect(ctx.stdinUsed).toBe(false);
  });

  it.each([
    ['inspect', ['invoice', 'inspect']],
    ['verify', ['invoice', 'verify', '--pin', SIGNER]],
  ] as const)('%s accepts a link from a file while stdin is a terminal', async (_name, argv) => {
    for (const file of ['plain.txt', 'enc.txt']) {
      const io = terminal(files());
      expect(await run([...argv, '--in', file, '--json'], io)).toBe(0);
      expect(io.stdinReads).toBe(0);
    }
  });

  it.each([
    ['stdinIsTerminal false', false],
    ['absent stdinIsTerminal', undefined],
  ] as const)('%s: a piped link or document still works for inspect and verify', async (_name, flag) => {
    for (const [text, encrypted] of [[docs.signed, false], [docs.plain, false], [docs.encrypted, true]] as const) {
      for (const argv of [['invoice', 'inspect'], ['invoice', 'verify', '--pin', SIGNER]]) {
        const io = flag === undefined ? makeIo(files()) : Object.assign(makeIo(files()), { stdinIsTerminal: flag });
        io.stdinText = `${text}\n`;
        expect(await run([...argv, '--in', '-', '--json'], io)).toBe(0);
        expect(io.stdinReads).toBe(1);
        expect(stdoutJson(io)['encrypted']).toBe(encrypted);
      }
    }
  });

  it('invoice link --in - reads a signed invoice JSON, never a link, so a terminal stays allowed there', async () => {
    const io = terminal(files());
    io.stdinText = docs.signed;
    expect(await run(['invoice', 'link', '--in', '-', '--base', BASE, '--encrypt', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(1);
    // The same command cannot be fed a link, so no decryption key can arrive through this input.
    const link = terminal(files());
    link.stdinText = docs.encrypted;
    expect(await run(['invoice', 'link', '--in', '-', '--base', BASE, '--json'], link)).not.toBe(0);
  });

  it('invoice sign --in - stays readable from a terminal: an unsigned invoice is a plain document with no key', async () => {
    const made = makeIo({ 'spec.json': JSON.stringify({ ...SPEC, signer: SIGNER }) });
    expect(await run(['invoice', 'create', '--in', 'spec.json', '--out', 'inv.json'], made)).toBe(0);
    const io = terminal({ 'key.txt': `${KEY_HEX}\n` });
    io.stdinText = made.files.get('inv.json') as string;
    expect(await run(['invoice', 'sign', '--in', '-', '--key-file', 'key.txt', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(1);
  });
});

describe('TTY-1: the passphrase is resolved before the document is read', () => {
  const argvs: readonly (readonly [string, readonly string[]])[] = [
    ['invoice inspect', ['invoice', 'inspect']],
    ['invoice verify', ['invoice', 'verify', '--pin', SIGNER]],
  ];
  const sources: readonly (readonly [string, readonly string[]])[] = [
    ['--passphrase-stdin', ['--passphrase-stdin']],
    ['--passphrase-file -', ['--passphrase-file', '-']],
  ];

  describe.each(argvs)('%s', (_command, base) => {
    it.each(sources)('--in - %s on a terminal refuses at once with SECRET_STDIN_TERMINAL and waits for nothing', async (_name, flag) => {
      const io = terminal(files());
      io.stdinText = `${PASS}\n`;
      expect(await run([...base, '--in', '-', ...flag, '--json'], io)).toBe(2);
      expect(io.stdinReads).toBe(0);
      expect(errorOf(io).code).toBe('SECRET_STDIN_TERMINAL');
      expect(io.out).toEqual([]);
      expect(allOutput(io)).not.toContain(PASS);
    });

    it('a terminal passphrase refusal wins over an unreadable document file (the passphrase is resolved first)', async () => {
      const io = terminal(files());
      expect(await run([...base, '--in', 'missing.txt', '--passphrase-stdin', '--json'], io)).toBe(2);
      expect(errorOf(io).code).toBe('SECRET_STDIN_TERMINAL');
      expect(io.stdinReads).toBe(0);
    });

    it('a file document plus a terminal passphrase source is refused without any stdin read', async () => {
      const io = terminal(files());
      expect(await run([...base, '--in', 'prot.txt', '--passphrase-stdin', '--json'], io)).toBe(2);
      expect(errorOf(io).code).toBe('SECRET_STDIN_TERMINAL');
      expect(io.stdinReads).toBe(0);
    });

    it('with a passphrase from a file, a terminal still refuses the dash document and reads nothing', async () => {
      const io = terminal(files());
      expect(await run([...base, '--in', '-', '--passphrase-file', 'pass.txt', '--json'], io)).toBe(2);
      expect(errorOf(io).code).toBe('INVOICE_STDIN_TERMINAL');
      expect(io.stdinReads).toBe(0);
    });

    it('piped stdin behaves as before: a passphrase on stdin unlocks a document from a file', async () => {
      const io = piped(files());
      io.stdinText = `${PASS}\n`;
      expect(await run([...base, '--in', 'prot.txt', '--passphrase-stdin', '--json'], io)).toBe(0);
      expect(io.stdinReads).toBe(1);
      expect(stdoutJson(io)['passphraseProtected']).toBe(true);
    });

    it('piped stdin behaves as before: a document on stdin with the passphrase from a file, an env variable or neither', async () => {
      const withFile = piped(files());
      withFile.stdinText = `${docs.protectedLink}\n`;
      expect(await run([...base, '--in', '-', '--passphrase-file', 'pass.txt', '--json'], withFile)).toBe(0);
      expect(withFile.stdinReads).toBe(1);
      expect(stdoutJson(withFile)['passphraseProtected']).toBe(true);

      const withEnv = piped(files());
      withEnv.env['LINK_PASSPHRASE'] = PASS;
      withEnv.stdinText = `${docs.protectedLink}\n`;
      expect(await run([...base, '--in', '-', '--passphrase-env', 'LINK_PASSPHRASE', '--json'], withEnv)).toBe(0);
      expect(withEnv.stdinReads).toBe(1);

      const without = piped(files());
      without.stdinText = `${docs.plain}\n`;
      expect(await run([...base, '--in', '-', '--json'], without)).toBe(0);
      expect(without.stdinReads).toBe(1);
    });

    it.each(sources)('--in - with %s from a pipe is an explicit STDIN_TWICE usage error (stdin is read once)', async (_name, flag) => {
      const io = piped(files());
      io.stdinText = `${PASS}\n`;
      expect(await run([...base, '--in', '-', ...flag, '--json'], io)).toBe(2);
      expect(errorOf(io).code).toBe('STDIN_TWICE');
      expect(io.stdinReads).toBe(1);
      expect(io.out).toEqual([]);
      expect(allOutput(io)).not.toContain(PASS);
    });
  });
});
