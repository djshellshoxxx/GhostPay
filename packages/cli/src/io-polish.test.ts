import { describe, expect, it } from 'vitest';
import { allOutput, G2, KEY_HEX, stdoutJson, type TestIo } from './fixtures.testutil.js';
import type { ExtrasIo } from './node-extras.js';
import { paymentWorld, PIN, VERIFY_ARGS } from './payment-fixtures.testutil.js';
import { run } from './run.js';

type CliError = { code: string; message: string; hint?: string };
const errorOf = (io: TestIo): CliError => (JSON.parse(io.err.join('')) as { error: CliError }).error;

/** An adapter whose standard input is an interactive terminal, where typed text is echoed on screen. */
function atTerminal<T extends TestIo>(io: T): T & ExtrasIo {
  return Object.assign(io, { stdinIsTerminal: true });
}

// --- IO-1: SECRET_STDIN_TERMINAL wording must be true for every source that can trigger it -----------------------

const MESSAGE_STDIN_FLAG = 'refusing to read a secret from an interactive terminal; typed text would be echoed on screen.';
const HINT_STDIN_FLAG = 'Pipe the secret in on stdin, or use the matching --...-file PATH or --...-env NAME option.';
const MESSAGE_DASH = 'refusing to read private input from an interactive terminal; typed text would be echoed on screen.';
const HINT_DASH = 'Pipe it in on stdin, or pass the path of a private file instead of "-" (--...-file PATH, or --in/--resume PATH for scan reports). Options with an --...-env NAME form accept that too.';

const RUN_ARGS = ['--chain', '11155111', '--from-block', '100', '--to-block', '199', '--manifest', 'manifest.json', '--manifest-digest', PIN,
  '--online', '--rpc-file', 'rpc.txt', '--view-key-file', 'view.key', '--spend-public-file', 'spend.pub', '--out', 'scan.json'];

function worldAtTerminal() {
  const world = paymentWorld();
  world.io.files.set('view.key', KEY_HEX);
  world.io.files.set('spend.pub', G2);
  world.io.files.set('body.json', '{"a":1}\n');
  world.io.files.set('sec.txt', KEY_HEX);
  return { ...world, io: atTerminal(world.io) };
}

const withRpcDash = (flag: string) => VERIFY_ARGS.map(v => v === 'rpc.txt' ? '-' : v === '--rpc-file' ? flag : v);

interface Source { readonly name: string; readonly argv: readonly string[]; readonly message: string; readonly hint: string }
const SOURCES: readonly Source[] = [
  { name: 'a --...-stdin secret flag', argv: ['webhook', 'sign', '--body-file', 'body.json', '--secret-stdin'], message: MESSAGE_STDIN_FLAG, hint: HINT_STDIN_FLAG },
  { name: 'a secret --...-file -', argv: ['webhook', 'sign', '--body-file', 'body.json', '--secret-file', '-'], message: MESSAGE_DASH, hint: HINT_DASH },
  { name: 'scan inspect --in - (encrypted scan report)', argv: ['scan', 'inspect', '--in', '-'], message: MESSAGE_DASH, hint: HINT_DASH },
  { name: 'scan run --resume - (encrypted scan report)', argv: ['scan', 'run', ...RUN_ARGS, '--resume', '-'], message: MESSAGE_DASH, hint: HINT_DASH },
  { name: 'payment verify --rpc-file - (private endpoint)', argv: ['payment', 'verify', ...withRpcDash('--rpc-file')], message: MESSAGE_DASH, hint: HINT_DASH },
  { name: 'payment verify --secondary-rpc-file - (private endpoint)', argv: ['payment', 'verify', ...VERIFY_ARGS, '--secondary-rpc-file', '-'], message: MESSAGE_DASH, hint: HINT_DASH },
];

describe('SECRET_STDIN_TERMINAL says only what is true for the source that raised it', () => {
  it.each(SOURCES)('$name: exact message and hint, nothing read, nothing written', async ({ argv, message, hint }) => {
    const { io, calls } = worldAtTerminal();
    const files = new Map(io.files);
    expect(await run([...argv, '--json'], io)).toBe(2);
    expect(errorOf(io)).toEqual({ code: 'SECRET_STDIN_TERMINAL', message, hint });
    expect(io.stdinReads).toBe(0);
    expect(calls).toHaveLength(0);
    expect(io.files).toEqual(files);
    expect(io.out).toEqual([]);
    expect(allOutput(io)).not.toContain(KEY_HEX);
  });

  it('every alternative the dash hint names works at a terminal without touching stdin', async () => {
    // Read the hint the CLI itself raises for a dash source, so each alternative exercised below is one it names.
    const hinted = worldAtTerminal();
    expect(await run(['scan', 'inspect', '--in', '-', '--json'], hinted.io)).toBe(2);
    for (const alternative of ['--...-file PATH', '--in/--resume PATH', '--...-env NAME']) expect(errorOf(hinted.io).hint).toContain(alternative);

    // A private scan report to point --in / --resume at, produced by the CLI itself.
    const { io, state } = worldAtTerminal();
    state.head = '0x63'; // the range is ahead of the head, so the saved report is incomplete and can be resumed
    expect(await run(['scan', 'run', ...RUN_ARGS, '--json'], io)).toBe(0);
    expect(io.files.has('scan.json')).toBe(true);
    io.out.length = 0;
    expect(await run(['scan', 'inspect', '--in', 'scan.json', '--json'], io)).toBe(0);
    expect(stdoutJson(io)).toMatchObject({ ok: true, complete: false });
    io.out.length = 0;
    state.head = '0x12c';
    const next = RUN_ARGS.map(v => v === 'scan.json' ? 'next.json' : v);
    expect(await run(['scan', 'run', ...next, '--resume', 'scan.json', '--json'], io)).toBe(0);
    // The environment form named for options that have one (--rpc-env).
    io.env['PRIVATE_RPC_NAME'] = io.files.get('rpc.txt');
    io.out.length = 0;
    expect(await run(['payment', 'verify', ...VERIFY_ARGS.filter(v => v !== '--rpc-file' && v !== 'rpc.txt'), '--rpc-env', 'PRIVATE_RPC_NAME', '--json'], io)).toBe(0);
    // The explicit secret flags named for --...-stdin: a file works as well.
    io.out.length = 0;
    expect(await run(['webhook', 'sign', '--body-file', 'body.json', '--secret-file', 'sec.txt', '--json'], io)).toBe(0);
    expect(io.stdinReads).toBe(0);
  });

  it('keeps piped stdin working for each dash source (the guard is not widened)', async () => {
    const reportWorld = worldAtTerminal();
    expect(await run(['scan', 'run', ...RUN_ARGS, '--json'], reportWorld.io)).toBe(0);
    const report = reportWorld.io.files.get('scan.json')!;

    const piped = (io: TestIo & ExtrasIo, text: string): void => { Object.assign(io, { stdinIsTerminal: false }); io.stdinText = text; };

    const inspect = worldAtTerminal();
    piped(inspect.io, report);
    expect(await run(['scan', 'inspect', '--in', '-', '--json'], inspect.io)).toBe(0);
    expect(inspect.io.stdinReads).toBe(1);

    const rpc = worldAtTerminal();
    piped(rpc.io, rpc.io.files.get('rpc.txt')!);
    expect(await run(['payment', 'verify', ...withRpcDash('--rpc-file'), '--json'], rpc.io)).toBe(0);
    expect(rpc.io.stdinReads).toBe(1);
  });
});
