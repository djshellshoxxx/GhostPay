import { EXIT_IO, type Io } from './io.js';

/**
 * Host facts that only the real process adapter knows. They are optional so that the shared `Io` contract (and
 * every test adapter built on it) stays unchanged; an absent capability must behave as the safe default.
 */
export type ExtrasIo = Io & {
  /** True when standard input is an interactive terminal, where typed text is echoed back on screen. */
  readonly stdinIsTerminal?: boolean;
};

/** True only when the adapter positively reported an interactive terminal on stdin. */
export function stdinIsTerminal(io: Io): boolean {
  return (io as ExtrasIo).stdinIsTerminal === true;
}

/** Adds the optional host facts to an adapter without changing the adapter itself. */
export function withExtras(io: Io, extras: { readonly stdinIsTerminal?: boolean }): ExtrasIo {
  return extras.stdinIsTerminal === undefined ? io : { ...io, stdinIsTerminal: extras.stdinIsTerminal };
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
