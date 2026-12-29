import { constants } from 'node:fs';
import { access, lstat, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { EXIT_IO, type Io } from './io.js';

/** What `--out` currently names and whether it could be published, as a read-only look taken before any work. */
export interface OutputState {
  /** `file` is a regular file; `other` is anything the exclusive publish refuses to replace (directory, symlink, device). */
  readonly target: 'absent' | 'file' | 'other';
  /** True when the parent is an existing directory this process may create entries in. */
  readonly parentWritable: boolean;
}

/**
 * Host facts that only the real process adapter knows. They are optional so that the shared `Io` contract (and
 * every test adapter built on it) stays unchanged; an absent capability must behave as the safe default.
 */
export type ExtrasIo = Io & {
  /** True when standard input is an interactive terminal, where typed text is echoed back on screen. */
  readonly stdinIsTerminal?: boolean;
  /**
   * Advisory look at a `--out` path, used to refuse an unusable destination before any RPC or decryption work.
   * Absent in test adapters, where the check is skipped. The exclusive publish in `writeFile` stays authoritative.
   */
  readonly outputState?: (path: string) => Promise<OutputState>;
};

/** True only when the adapter positively reported an interactive terminal on stdin. */
export function stdinIsTerminal(io: Io): boolean {
  return (io as ExtrasIo).stdinIsTerminal === true;
}

/** The adapter's output probe, or undefined when it has none. */
export function outputProbe(io: Io): ((path: string) => Promise<OutputState>) | undefined {
  return (io as ExtrasIo).outputState;
}

/** Adds the optional host facts to an adapter without changing the adapter itself. */
export function withExtras(io: Io, extras: { readonly stdinIsTerminal?: boolean; readonly outputState?: ExtrasIo['outputState'] }): ExtrasIo {
  const added: { stdinIsTerminal?: boolean; outputState?: NonNullable<ExtrasIo['outputState']> } = {};
  if (extras.stdinIsTerminal !== undefined) added.stdinIsTerminal = extras.stdinIsTerminal;
  if (extras.outputState !== undefined) added.outputState = extras.outputState;
  return Object.keys(added).length === 0 ? io : { ...io, ...added };
}

/**
 * Looks at `path` the way the exclusive publish will: the final component is not followed, and a regular file is the
 * only existing thing that `--force` may replace. The parent must be an existing directory the process can write to.
 * Advisory only: the answer can change before the publish.
 */
export async function nodeOutputState(path: string): Promise<OutputState> {
  const target = resolve(path);
  const parent = dirname(target);
  let parentWritable = false;
  try {
    if ((await stat(parent)).isDirectory()) {
      await access(parent, constants.W_OK | constants.X_OK);
      parentWritable = true;
    }
  } catch { /* a missing, inaccessible or read-only parent is reported as not writable */ }
  try {
    const existing = await lstat(target);
    return { target: existing.isFile() ? 'file' : 'other', parentWritable };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { target: 'absent', parentWritable };
    throw error;
  }
}

/**
 * Remembers that stdout or stderr broke (for example a closed pipe) so a run that otherwise reported success is
 * not reported as success: its output was lost. A nonzero command code keeps its own meaning.
 */
export class PipeGuard {
  private failed = false;

  /** Records that an output stream failed. */
  public fail(): void {
    this.failed = true;
  }

  /** @returns the exit code to use for a run that finished with `code`. */
  public settle(code: number): number {
    return code === 0 && this.failed ? EXIT_IO : code;
  }
}
