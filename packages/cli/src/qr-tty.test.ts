import { signReceipt } from '@ghostpay/invoice-schema';
import { beforeAll, describe, expect, it } from 'vitest';
import { KEY_BYTES, KEY_HEX, SPEC, allOutput, makeIo, stdoutJson, type TestIo } from './fixtures.testutil.js';
import type { ExtrasIo } from './node-extras.js';
import { run } from './run.js';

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

const docs = { signed: '', plain: '', encrypted: '', frames: [] as string[] };

beforeAll(async () => {
  const io = makeIo({ 'spec.json': JSON.stringify(SPEC), 'key.txt': `${KEY_HEX}\n` });
  expect(await run(['invoice', 'create', '--in', 'spec.json', '--key-file', 'key.txt', '--out', 'signed.json'], io)).toBe(0);
  docs.signed = io.files.get('signed.json') as string;
  const link = async (...extra: string[]): Promise<string> => {
    io.out.length = 0;
    expect(await run(['invoice', 'link', '--in', 'signed.json', '--base', BASE, ...extra], io)).toBe(0);
    return io.out.join('').trim();
  };
  docs.plain = await link();
  docs.encrypted = await link('--encrypt');
  io.files.set('enc.txt', docs.encrypted);
  io.out.length = 0;
  expect(await run(['qr', 'encode', '--kind', 'invoice', '--in', 'enc.txt', '--format', 'multipart', '--chunk-chars', '200', '--json'], io)).toBe(0);
  docs.frames = (JSON.parse((stdoutJson(io) as { result: string }).result) as { chunks: string[] }).chunks;
  expect(docs.frames.length).toBeGreaterThan(2);
}, 60_000);

const files = (): Record<string, string> => ({
  'signed.json': docs.signed, 'plain.txt': docs.plain, 'enc.txt': docs.encrypted,
  'first.txt': docs.frames[0] as string, 'rest.txt': docs.frames.slice(1).join('\n'),
});

/** The key sits in the fragment of the link that is encrypted without a passphrase; it must never reach a screen. */
const fragmentOf = (link: string): string => link.slice(link.indexOf('#') + 1);

const refused = (io: TestIo): void => {
  expect(io.stdinReads).toBe(0);
  expect(io.out).toEqual([]);
  const error = errorOf(io);
  expect(error.code).toBe('INVOICE_STDIN_TERMINAL');
  expect(error.message).toMatch(/interactive terminal/);
  expect(error.message).toMatch(/decryption key/);
  expect(error.hint).toMatch(/file/i);
  expect(allOutput(io)).not.toContain(fragmentOf(docs.encrypted));
};

describe('TTY-4: qr --kind invoice may not read an invoice or link from an interactive terminal', () => {
  const verbs = ['encode', 'decode'] as const;

  it.each(verbs)('qr %s --kind invoice --in - exits 2 with INVOICE_STDIN_TERMINAL, reads nothing and prints nothing', async (verb) => {
    for (const text of [docs.signed, docs.plain, docs.encrypted]) {
      const io = terminal(files());
      io.stdinText = `${text}\n`;
      const before = io.files.size;
      expect(await run(['qr', verb, '--kind', 'invoice', '--in', '-', '--json'], io)).toBe(2);
      refused(io);
      expect(io.files.size).toBe(before);
    }
  });

  it.each(verbs)('qr %s --kind invoice --in - reports the refusal in human mode as an ordinary usage error', async (verb) => {
    const io = terminal(files());
    io.stdinText = `${docs.encrypted}\n`;
    expect(await run(['qr', verb, '--kind', 'invoice', '--in', '-'], io)).toBe(2);
    expect(io.stdinReads).toBe(0);
    expect(io.err.join('')).toContain('ghostpay: error:');
    expect(io.err.join('')).toContain('hint:');
    expect(allOutput(io)).not.toContain(fragmentOf(docs.encrypted));
  });

  it('qr decode --kind invoice refuses a multipart frame file "-" on a terminal, whatever --in holds', async () => {
    const io = terminal(files());
    io.stdinText = `${docs.frames.slice(1).join('\n')}\n`;
    expect(await run(['qr', 'decode', '--kind', 'invoice', '--in', 'first.txt', '--frame-file', '-', '--json'], io)).toBe(2);
    refused(io);
  });

  it('a frame file cannot be "-" twice: the terminal refuses the first "-" before anything is read', async () => {
    const io = terminal(files());
    io.stdinText = `${docs.frames.join('\n')}\n`;
    expect(await run(['qr', 'decode', '--kind', 'invoice', '--in', '-', '--frame-file', '-', '--json'], io)).toBe(2);
    refused(io);
  });

  it.each([
    ['encode', ['--format', 'text']],
    ['decode', []],
  ] as const)('qr %s --kind invoice accepts an invoice or link from a file while stdin is a terminal', async (verb, extra) => {
    for (const file of ['signed.json', 'plain.txt', 'enc.txt']) {
      const io = terminal(files());
      expect(await run(['qr', verb, '--kind', 'invoice', '--in', file, ...extra, '--json'], io)).toBe(0);
      expect(io.stdinReads).toBe(0);
    }
  });

  it('qr decode --kind invoice accepts a multipart transfer from files while stdin is a terminal', async () => {
    const io = terminal(files());
    expect(await run(['qr', 'decode', '--kind', 'invoice', '--in', 'first.txt', '--frame-file', 'rest.txt', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(0);
    expect(stdoutJson(io)['payload']).toBe(docs.encrypted);
  });

  it.each([
    ['stdinIsTerminal false', false],
    ['absent stdinIsTerminal', undefined],
  ] as const)('%s: a piped invoice or link still works for encode and decode', async (_name, flag) => {
    for (const text of [docs.signed, docs.plain, docs.encrypted]) {
      for (const [verb, extra] of [['encode', ['--format', 'text']], ['decode', []]] as const) {
        const io = flag === undefined ? makeIo(files()) : Object.assign(makeIo(files()), { stdinIsTerminal: flag });
        io.stdinText = `${text}\n`;
        expect(await run(['qr', verb, '--kind', 'invoice', '--in', '-', ...extra, '--json'], io)).toBe(0);
        expect(io.stdinReads).toBe(1);
        expect(stdoutJson(io)['ok']).toBe(true);
      }
    }
  });

  it('piped stdin still carries the frame file of a multipart transfer', async () => {
    const io = piped(files());
    io.stdinText = `${docs.frames.slice(1).join('\n')}\n`;
    expect(await run(['qr', 'decode', '--kind', 'invoice', '--in', 'first.txt', '--frame-file', '-', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(1);
    expect(stdoutJson(io)['payload']).toBe(docs.encrypted);
  });

  it('piped stdin: "-" twice is still the ordinary STDIN_TWICE usage error', async () => {
    const io = piped(files());
    io.stdinText = `${docs.frames.join('\n')}\n`;
    expect(await run(['qr', 'decode', '--kind', 'invoice', '--in', '-', '--frame-file', '-', '--json'], io)).toBe(2);
    expect(errorOf(io).code).toBe('STDIN_TWICE');
    expect(io.stdinReads).toBe(1);
  });

  it('refuses --in - or --frame-file - combined with stdin passphrase upfront with STDIN_TWICE', async () => {
    for (const make of [terminal, piped] as const) {
      for (const args of [
        ['qr', 'encode', '--kind', 'invoice', '--in', '-', '--passphrase-stdin', '--format', 'text', '--json'],
        ['qr', 'encode', '--kind', 'invoice', '--in', '-', '--passphrase-file', '-', '--format', 'text', '--json'],
        ['qr', 'decode', '--kind', 'invoice', '--in', '-', '--passphrase-stdin', '--json'],
        ['qr', 'decode', '--kind', 'invoice', '--in', 'first.txt', '--frame-file', '-', '--passphrase-file', '-', '--json'],
      ]) {
        const io = make(files());
        io.stdinText = `${docs.encrypted}\n`;
        expect(await run(args, io)).toBe(2);
        expect(errorOf(io).code).toBe('STDIN_TWICE');
        expect(io.stdinReads).toBe(0);
      }
    }
  });
});

describe('TTY-4: kinds that cannot carry an invoice link keep reading stdin exactly as before', () => {
  const receipt = JSON.stringify(signReceipt({
    invoiceDigest: `0x${'a'.repeat(64)}`, chainId: 84532, txHash: `0x${'b'.repeat(64)}`, stealthAddress: `0x${'c'.repeat(40)}`,
    asset: 'native', amountMinorUnits: '1000', issuedAt: 1_800_000_000,
  }, KEY_BYTES));
  const kinds = ['receipt', 'seller', 'meta', 'keystore', 'settings'] as const;

  it.each(kinds)('qr encode and decode --kind %s --in - on a terminal are not refused as an invoice read: stdin is read once', async (kind) => {
    for (const verb of ['encode', 'decode'] as const) {
      const io = terminal(files());
      io.stdinText = 'not an exchange payload\n';
      const code = await run(['qr', verb, '--kind', kind, '--in', '-', '--json'], io);
      expect(io.stdinReads).toBe(1);
      expect(code).toBe(1);
      expect(errorOf(io).code).toBe('INVALID_QR_PAYLOAD');
    }
  });

  it.each([
    ['meta', SPEC.metaAddress],
    ['receipt', receipt],
  ] as const)('qr encode and decode --kind %s --in - on a terminal accept a valid payload', async (kind, text) => {
    for (const verb of ['encode', 'decode'] as const) {
      const io = terminal(files());
      io.stdinText = `${text}\n`;
      expect(await run(['qr', verb, '--kind', kind, '--in', '-', '--json'], io)).toBe(0);
      expect(io.stdinReads).toBe(1);
    }
  });

  it('qr decode --kind meta still takes a frame file "-" on a terminal', async () => {
    const made = makeIo({ meta: SPEC.metaAddress });
    expect(await run(['qr', 'encode', '--kind', 'meta', '--in', 'meta', '--format', 'multipart', '--chunk-chars', '32', '--json'], made)).toBe(0);
    const { chunks } = JSON.parse((stdoutJson(made) as { result: string }).result) as { chunks: string[] };
    expect(chunks.length).toBeGreaterThan(1);
    const io = terminal({ first: chunks[0] as string });
    io.stdinText = `${chunks.slice(1).join('\n')}\n`;
    expect(await run(['qr', 'decode', '--kind', 'meta', '--in', 'first', '--frame-file', '-', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(1);
    expect(stdoutJson(io)['payload']).toBe(SPEC.metaAddress);
  });
});

describe('qr usage text', () => {
  it.each([['encode'], ['decode']] as const)('qr %s usage says that "-" is refused from a terminal for --kind invoice', async (verb) => {
    const io = makeIo();
    expect(await run(['qr', verb, '--help', '--json'], io)).toBe(0);
    const usage = (stdoutJson(io) as { usage: string }).usage;
    expect(usage).toContain('With --kind invoice, give a file path from a terminal: "-" is refused because a link may carry its key.');
    expect(usage).toContain(`ghostpay qr ${verb}`);
  });
});
