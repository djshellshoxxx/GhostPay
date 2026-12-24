import { beforeAll, describe, expect, it } from 'vitest';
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
