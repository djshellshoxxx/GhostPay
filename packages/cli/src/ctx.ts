import { resolve } from 'node:path';
import { type Parsed, parseArgs, type OptSpec } from './args.js';
import { displayPath, ioError, MAX_BINARY_BYTES, MAX_INPUT_CHARS, type Io, usageError } from './io.js';
import { outputProbe, stdinIsTerminal, type OutputState } from './node-extras.js';

/** "file \"name.json\"" for a plain local path; otherwise a generic phrase that does not echo the value. */
function named(noun: string, path: string): string {
  const shown = displayPath(path);
  return shown === undefined ? `the ${noun} (name not shown)` : `${noun} ${shown}`;
}

/** Per-invocation context handed to command handlers. */
export class Ctx {
  public stdinUsed = false;
  private readonly inputPaths = new Set<string>();

  public constructor(
    public readonly io: Io,
    public readonly json: boolean,
  ) {}

  /** Prints a result: JSON object in `--json` mode, otherwise the human text. */
  public out(data: Readonly<Record<string, unknown>>, human: string): void {
    this.io.stdout(this.json ? `${JSON.stringify(data)}\n` : human.endsWith('\n') ? human : `${human}\n`);
  }

  /** Advisory text for humans only; suppressed in `--json` mode so stdout/stderr stay machine-clean. */
  public note(text: string): void {
    if (!this.json) this.io.stderr(`${text}\n`);
  }

  /** Reads stdin once per invocation. */
  public async stdin(): Promise<string> {
    if (this.stdinUsed)
      throw usageError('STDIN_TWICE', 'only one input can be read from stdin.', 'Put the other input in a file.');
    this.stdinUsed = true;
    return this.limit(await this.guard(() => this.io.readStdin(), 'stdin'));
  }

  /**
   * Reads a secret from stdin for an explicit `--...-stdin` option. An interactive terminal is refused before
   * anything is read: typed text would be echoed on screen and kept in the terminal scrollback. Pipes and
   * redirected files are accepted. Every `--<name>-stdin` option is declared through `secretOpts`, so it always
   * has the matching `--<name>-file` and `--<name>-env` siblings that the hint names.
   */
  public async secretStdin(): Promise<string> {
    if (stdinIsTerminal(this.io))
      throw usageError(
        'SECRET_STDIN_TERMINAL',
        'refusing to read a secret from an interactive terminal; typed text would be echoed on screen.',
        'Pipe the secret in on stdin, or use the matching --...-file PATH or --...-env NAME option.',
      );
    return this.stdin();
  }

  /**
   * The same terminal guard for the `-` path form of a private input. That form is not only a secret option:
   * `scan ... --in -` and `--resume -` (an encrypted scan report) and `--rpc-file -` (a private endpoint) reach it
   * too, and the scan options have no `--...-file` or `--...-env` sibling. The wording therefore names only
   * alternatives that exist for every such source.
   */
  private async privateStdin(): Promise<string> {
    if (stdinIsTerminal(this.io))
      throw usageError(
        'SECRET_STDIN_TERMINAL',
        'refusing to read private input from an interactive terminal; typed text would be echoed on screen.',
        'Pipe it in on stdin, or pass the path of a private file instead of "-" (--...-file PATH, or --in/--resume PATH for scan reports). Options with an --...-env NAME form accept that too.',
      );
    return this.stdin();
  }

  /**
   * The terminal guard for `-` as an invoice document or payment link (`invoice inspect|verify --in -`, the
   * `--invoice -` of `receipt verify`, which share `readInvoiceInput`, and `qr encode|decode --kind invoice --in -`,
   * which call this directly). What arrives is not known until it has been
   * read, and a payment link encrypted without a passphrase carries its decryption key in the fragment, so typed or
   * pasted text would echo the key on screen and keep it in the terminal scrollback. A terminal is refused before
   * anything is read and without taking the single stdin slot; files and pipes behave exactly as `read` does.
   * Commands that read a plain JSON document with no key through `read` (`sign`, `create`, `link`) are not guarded.
   */
  public async invoiceInput(path: string): Promise<string> {
    if (path === '-' && stdinIsTerminal(this.io))
      throw usageError(
        'INVOICE_STDIN_TERMINAL',
        'refusing to read an invoice or payment link from an interactive terminal; a link encrypted without a passphrase carries its decryption key, and typed or pasted text would be echoed on screen and kept in the scrollback.',
        'Save the link to a file and pass its path instead of "-", or pipe it in on stdin, e.g. cat link.txt | ghostpay invoice inspect --in - (the same works for receipt verify --invoice - and qr --kind invoice --in -)',
      );
    return this.read(path);
  }

  /** Reads a file path, or stdin when the path is `-`. */
  public async read(path: string): Promise<string> {
    if (path === '-') return this.stdin();
    this.inputPaths.add(path);
    return this.limit(await this.guard(() => this.io.readFile(path), path));
  }

  /** Secret paths use the private descriptor reader; test adapters may use readFile. */
  public async secret(path: string): Promise<string> {
    if (path === '-') return this.privateStdin();
    this.inputPaths.add(path);
    try {
      return this.limit(await (this.io.readSecretFile ?? this.io.readFile)(path));
    } catch {
      throw ioError('SECRET_READ_FAILED', 'cannot read the private secret file.', 'Use an owned regular file with owner-only permissions (0600 on POSIX). On Windows use stdin or a named environment source; this adapter cannot qualify file ACLs.');
    }
  }

  /** Binary input for existing encrypted archives, with the same single-stdin rule. */
  public async readBytes(path: string): Promise<Uint8Array> {
    if (path === '-' && this.stdinUsed) throw usageError('STDIN_TWICE', 'only one input can be read from stdin.');
    if (path === '-') this.stdinUsed = true;
    else this.inputPaths.add(path);
    try {
      const data = path === '-'
        ? this.io.readBinaryStdin === undefined ? new TextEncoder().encode(await this.io.readStdin()) : await this.io.readBinaryStdin()
        : this.io.readBinaryFile === undefined ? new TextEncoder().encode(await this.io.readFile(path)) : await this.io.readBinaryFile(path);
      if (data.byteLength > MAX_BINARY_BYTES) throw new Error('too large');
      return data;
    } catch { throw ioError('READ_FAILED', 'cannot read the bounded archive input.', 'Use a regular file or stdin within the 20 MiB archive limit.'); }
  }

  /** --force may replace a separate output, never an input to the current command. */
  private async outputPath(a: Parsed): Promise<string | undefined> {
    const path = a.values.get('out');
    if (path === undefined || (this.inputPaths.size === 0 && !this.stdinUsed)) return path;
    const target = resolve(path);
    const conflict = () => usageError('OVERWRITE_REFUSED', '--out must be a different file from every input, even with --force.');
    for (const input of this.inputPaths) if (resolve(input) === target) throw conflict();
    if (a.flags.has('force') && this.io.outputMatchesInput !== undefined) {
      let matches: boolean;
      try { matches = await this.io.outputMatchesInput(target, this.inputPaths, this.stdinUsed); }
      catch { throw ioError('WRITE_FAILED', 'cannot confirm that the output is separate from all input files.'); }
      if (matches) throw conflict();
    }
    return path;
  }

  /** Binary files are explicit outputs; bytes are never accidentally printed to a terminal. */
  public async writeBytesOut(a: Parsed, data: Uint8Array): Promise<boolean> {
    const path = await this.outputPath(a);
    if (path === undefined) return false;
    if (data.byteLength > MAX_BINARY_BYTES) throw ioError('OUTPUT_TOO_LARGE', 'archive exceeds the 20 MiB output limit.');
    if (this.io.writeBinaryFile === undefined) throw ioError('BINARY_IO_UNAVAILABLE', 'binary output is unavailable in this adapter.');
    try { await this.io.writeBinaryFile(path, data, { overwrite: a.flags.has('force') }); }
    catch { throw ioError('WRITE_FAILED', 'cannot publish the archive output.', 'The output may already exist; select a new path or explicitly use --force.'); }
    return true;
  }

  private async guard(f: () => Promise<string>, what: string): Promise<string> {
    try {
      return await f();
    } catch {
      throw ioError('READ_FAILED', `cannot read ${what === 'stdin' ? 'stdin' : named('file', what)}.`, 'Check the path and permissions.');
    }
  }

  private limit(text: string): string {
    if (text.length > MAX_INPUT_CHARS)
      throw ioError('INPUT_TOO_LARGE', `input exceeds the ${MAX_INPUT_CHARS} character limit.`);
    return text;
  }

  /**
   * Refuses an unusable `--out` before any RPC, keystore decryption or other expensive work: an existing file
   * without `--force`, a directory or symlink, or a missing or unwritable parent. Advisory (the state can change
   * afterwards) and skipped when the adapter cannot look at paths; `writeOut` stays the authoritative exclusive
   * publish, and the input-alias checks of `outputPath` still run there, with the inputs known by then.
   * `replaceable` says whether the command declares `--force`; only then does the "already exists" hint offer it.
   */
  public async preflightOutput(a: Parsed, { replaceable = false }: { readonly replaceable?: boolean } = {}): Promise<void> {
    const path = a.values.get('out');
    const probe = outputProbe(this.io);
    if (path === undefined || probe === undefined) return;
    let state: OutputState;
    try { state = await probe(path); }
    catch { throw ioError('OUTPUT_NOT_WRITABLE', `cannot inspect ${named('output file', path)}.`, 'Check that its directory exists and is writable.'); }
    if (state.target === 'other' || !state.parentWritable)
      throw ioError('OUTPUT_NOT_WRITABLE', `cannot write ${named('output file', path)}.`, 'The output must be a regular file in an existing, writable directory.');
    if (state.target === 'file' && !a.flags.has('force'))
      throw ioError('OUTPUT_EXISTS', `${named('output file', path)} already exists.`, replaceable ? 'Choose a new path, or pass --force to replace it.' : 'Choose a new path.');
  }

  /** Writes `--out` if requested. @returns whether a file was written. */
  public async writeOut(a: Parsed, data: string): Promise<boolean> {
    const path = await this.outputPath(a);
    if (path === undefined) return false;
    if (data.length > MAX_BINARY_BYTES || (data.length * 3 > MAX_BINARY_BYTES && Buffer.byteLength(data, 'utf8') > MAX_BINARY_BYTES)) {
      throw ioError('OUTPUT_TOO_LARGE', 'output exceeds the 20 MiB output limit.');
    }
    try {
      await this.io.writeFile(path, data, { overwrite: a.flags.has('force') });
    } catch {
      throw ioError('WRITE_FAILED', `cannot write ${named('output file', path)}.`, 'It may already exist (use --force) or the directory is not writable.');
    }
    return true;
  }
}

export const OUT_OPTS = { out: 'value', force: 'flag' } as const satisfies OptSpec;
export { parseArgs };
