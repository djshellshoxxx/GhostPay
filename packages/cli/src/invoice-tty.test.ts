import { signReceipt } from '@ghostpay/invoice-schema';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseArgs } from './args.js';
import { invoiceCommands, readInvoiceInput, PASSPHRASE_OPTS } from './commands/invoice.js';
import { Ctx } from './ctx.js';
import { invoke } from './exchange.testutil.js';
import { allOutput, KEY_BYTES, KEY_HEX, makeIo, SIGNER, SPEC, stdoutJson, type TestIo } from './fixtures.testutil.js';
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
  // The passphrase-protected link derives its key with scrypt; on a loaded CI runner (hosted Windows needs
  // tens of seconds for it) the setup can pass the 10 s default.
}, 180_000);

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

  it('the shared reader refuses a stdin document plus a stdin passphrase before any read, on a pipe and on a terminal', async () => {
    for (const make of [piped, terminal]) {
      for (const argv of [['--in', '-', '--passphrase-stdin'], ['--in', '-', '--passphrase-file', '-']]) {
        const io = make(files());
        io.stdinText = `${docs.encrypted}\n`;
        const ctx = new Ctx(io, true);
        await expect(readInvoiceInput(ctx, parseArgs(argv, { in: 'value', ...PASSPHRASE_OPTS }), '-')).rejects.toMatchObject({ code: 'STDIN_TWICE', kind: 'usage' });
        expect(io.stdinReads).toBe(0);
        expect(ctx.stdinUsed).toBe(false);
      }
    }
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
    expect(await run(['invoice', 'link', '--in', '-', '--base', BASE, '--json'], link)).toBe(1);
    expect(errorOf(link).code).toBe('JSON');
    expect(link.out).toEqual([]);
    expect(allOutput(link)).not.toContain(fragmentOf(docs.encrypted));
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
    it.each(sources)('--in - %s on a terminal is refused at once as STDIN_TWICE and waits for nothing', async (_name, flag) => {
      const io = terminal(files());
      io.stdinText = `${PASS}\n`;
      expect(await run([...base, '--in', '-', ...flag, '--json'], io)).toBe(2);
      expect(io.stdinReads).toBe(0);
      expect(errorOf(io).code).toBe('STDIN_TWICE');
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

    it.each(sources)('--in - with %s from a pipe is an explicit STDIN_TWICE usage error before any read', async (_name, flag) => {
      const io = piped(files());
      io.stdinText = `${PASS}\n`;
      expect(await run([...base, '--in', '-', ...flag, '--json'], io)).toBe(2);
      expect(errorOf(io).code).toBe('STDIN_TWICE');
      expect(io.stdinReads).toBe(0);
      expect(io.out).toEqual([]);
      expect(allOutput(io)).not.toContain(PASS);
    });

    it.each(sources)('--in - with %s from a pipe that carries a real document (over 1024 bytes) is STDIN_TWICE, never BAD_PASSPHRASE', async (_name, flag) => {
      for (const text of [docs.encrypted, docs.signed, docs.protectedLink]) {
        // A document is far longer than the 1024-byte passphrase limit: if it were read as the passphrase it would fail as BAD_PASSPHRASE.
        expect(text.length).toBeGreaterThan(1024);
        const io = piped(files());
        io.stdinText = `${text}\n`;
        expect(await run([...base, '--in', '-', ...flag, '--json'], io)).toBe(2);
        const error = errorOf(io);
        expect(error.code).toBe('STDIN_TWICE');
        expect(error.message).toMatch(/only one input can be read from stdin/);
        expect(error.hint).toMatch(/file/i);
        expect(io.stdinReads).toBe(0);
        expect(io.out).toEqual([]);
        expect(allOutput(io)).not.toContain(fragmentOf(text));
      }
    });

    it('an ambiguous passphrase source still reports SECRET_SOURCE_AMBIGUOUS, before any read', async () => {
      const io = piped(files());
      io.env['LINK_PASSPHRASE'] = PASS;
      io.stdinText = `${docs.encrypted}\n`;
      expect(await run([...base, '--in', '-', '--passphrase-stdin', '--passphrase-env', 'LINK_PASSPHRASE', '--json'], io)).toBe(2);
      expect(errorOf(io).code).toBe('SECRET_SOURCE_AMBIGUOUS');
      expect(io.stdinReads).toBe(0);
    });
  });
});

describe('TTY-3: invoice link resolves the passphrase before it reads the signed invoice', () => {
  const sources: readonly (readonly [string, readonly string[]])[] = [
    ['--passphrase-stdin', ['--passphrase-stdin']],
    ['--passphrase-file -', ['--passphrase-file', '-']],
  ];
  const linkArgv = (...rest: string[]): string[] => ['invoice', 'link', '--base', BASE, ...rest, '--json'];

  it.each(sources)('--in - %s on a terminal is refused at once as STDIN_TWICE and waits for nothing', async (_name, flag) => {
    const io = terminal(files());
    io.stdinText = docs.signed;
    expect(await run(linkArgv('--in', '-', ...flag), io)).toBe(2);
    expect(io.stdinReads).toBe(0);
    expect(errorOf(io).code).toBe('STDIN_TWICE');
    expect(io.out).toEqual([]);
    expect(allOutput(io)).not.toContain(PASS);
  });

  it.each(sources)('--in - %s from a pipe is an explicit STDIN_TWICE usage error before any read', async (_name, flag) => {
    // The signed invoice is far longer than the 1024-byte passphrase limit, so it must never be taken for a passphrase.
    expect(docs.signed.length).toBeGreaterThan(1024);
    const io = piped(files());
    io.stdinText = docs.signed;
    await expect(invoke(invoiceCommands, 'invoice link', ['--in', '-', '--base', BASE, ...flag], io)).rejects.toMatchObject({ code: 'STDIN_TWICE', kind: 'usage' });
    expect(io.stdinReads).toBe(0);
    expect(io.out).toEqual([]);
  });

  it('the STDIN_TWICE refusal reads exactly like the one of the shared invoice reader', async () => {
    const shared = await readInvoiceInput(new Ctx(piped(files()), true), parseArgs(['--in', '-', '--passphrase-stdin'], { in: 'value', ...PASSPHRASE_OPTS }), '-').catch((e: unknown) => e) as CliError;
    const io = piped(files());
    expect(await run(linkArgv('--in', '-', '--passphrase-stdin'), io)).toBe(2);
    expect(errorOf(io)).toEqual({ code: shared.code, message: shared.message, hint: shared.hint });
  });

  it.each(sources)('with a document from a file, %s on a terminal is refused as SECRET_STDIN_TERMINAL even when the document is unreadable', async (_name, flag) => {
    const io = terminal(files());
    expect(await run(linkArgv('--in', 'missing.json', ...flag), io)).toBe(2);
    expect(errorOf(io).code).toBe('SECRET_STDIN_TERMINAL');
    expect(io.stdinReads).toBe(0);
    expect(io.out).toEqual([]);
  });

  it('a document that is not a signed invoice does not hide a passphrase source that cannot work', async () => {
    const io = terminal({ ...files(), 'plain.json': '{}' });
    expect(await run(linkArgv('--in', 'plain.json', '--passphrase-stdin'), io)).toBe(2);
    expect(errorOf(io).code).toBe('SECRET_STDIN_TERMINAL');
    expect(io.stdinReads).toBe(0);
  });

  it('an ambiguous passphrase source is reported as SECRET_SOURCE_AMBIGUOUS before any read', async () => {
    const io = piped(files());
    io.env['LINK_PASSPHRASE'] = PASS;
    io.stdinText = docs.signed;
    expect(await run(linkArgv('--in', '-', '--passphrase-stdin', '--passphrase-env', 'LINK_PASSPHRASE'), io)).toBe(2);
    expect(errorOf(io).code).toBe('SECRET_SOURCE_AMBIGUOUS');
    expect(io.stdinReads).toBe(0);
  });

  it('with a passphrase from a file, a signed invoice typed or piped on stdin is still read: it is a plain document with no key', async () => {
    for (const make of [terminal, piped]) {
      const io = make(files());
      io.stdinText = docs.signed;
      expect(await run(linkArgv('--in', '-', '--passphrase-file', 'pass.txt'), io)).toBe(0);
      expect(io.stdinReads).toBe(1);
      expect(stdoutJson(io)['passphraseProtected']).toBe(true);
    }
  });

  it('piped stdin behaves as before: the passphrase on stdin protects a link made from a document file', async () => {
    const io = piped(files());
    io.stdinText = `${PASS}\n`;
    expect(await run(linkArgv('--in', 'signed.json', '--passphrase-stdin'), io)).toBe(0);
    expect(io.stdinReads).toBe(1);
    expect(stdoutJson(io)['passphraseProtected']).toBe(true);
  });

  it('piped stdin behaves as before: a signed invoice on stdin with the passphrase from an env variable, or none', async () => {
    const withEnv = piped(files());
    withEnv.env['LINK_PASSPHRASE'] = PASS;
    withEnv.stdinText = docs.signed;
    expect(await run(linkArgv('--in', '-', '--passphrase-env', 'LINK_PASSPHRASE'), withEnv)).toBe(0);
    expect(withEnv.stdinReads).toBe(1);
    expect(stdoutJson(withEnv)['passphraseProtected']).toBe(true);

    const without = piped(files());
    without.stdinText = docs.signed;
    expect(await run(linkArgv('--in', '-', '--encrypt'), without)).toBe(0);
    expect(without.stdinReads).toBe(1);
    expect(stdoutJson(without)['encrypted']).toBe(true);
  });
});

describe('TTY-5: guard coverage and usage text', () => {
  const receiptFiles = (): Record<string, string> => ({
    ...files(),
    'receipt.json': JSON.stringify(signReceipt({
      invoiceDigest: `0x${'a'.repeat(64)}`, chainId: 84532, txHash: `0x${'b'.repeat(64)}`, stealthAddress: `0x${'c'.repeat(40)}`,
      asset: 'native', amountMinorUnits: '1000', issuedAt: 1_800_000_000,
    }, KEY_BYTES)),
  });

  it('receipt verify --invoice - on a terminal is refused as INVOICE_STDIN_TERMINAL and reads nothing', async () => {
    const io = terminal(receiptFiles());
    io.stdinText = `${docs.encrypted}\n`;
    expect(await run(['receipt', 'verify', '--in', 'receipt.json', '--invoice', '-', '--json'], io)).toBe(2);
    expect(io.stdinReads).toBe(0);
    expect(errorOf(io).code).toBe('INVOICE_STDIN_TERMINAL');
    expect(io.out).toEqual([]);
    expect(allOutput(io)).not.toContain(fragmentOf(docs.encrypted));
  });

  it('receipt verify --invoice - from a pipe still reads the document (the receipt itself comes from a file)', async () => {
    const io = piped(receiptFiles());
    io.stdinText = `${docs.signed}\n`;
    // The invoice is a fiat quote, so the seller-net amount must be given; reaching that check proves the document was read.
    expect(await run(['receipt', 'verify', '--in', 'receipt.json', '--invoice', '-', '--json'], io)).toBe(2);
    expect(errorOf(io).code).toBe('EXPECTED_AMOUNT_REQUIRED');
    expect(io.stdinReads).toBe(1);
  });

  it.each([['inspect'], ['verify']] as const)('invoice %s usage says that "-" is refused from a terminal', async (name) => {
    const io = makeIo();
    expect(await run(['invoice', name, '--help', '--json'], io)).toBe(0);
    const usage = (stdoutJson(io) as { usage: string }).usage;
    expect(usage).toBe(invoiceCommands.find((c) => c.path.join(' ') === `invoice ${name}`)!.usage);
    expect(usage).toContain('From a terminal, give a file path: "-" is refused because a link may carry its key.');
    expect(usage).toContain('ghostpay invoice');
  });
});
