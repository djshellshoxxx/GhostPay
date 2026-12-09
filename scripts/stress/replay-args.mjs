/** Largest worker and repeat counts a replay may request; both bound memory and run time, not just correctness. */
export const MAX_WORKERS = 16;
export const MAX_REPEAT_EACH = 100;
const MAX_RETRIES = 100;
const DEFAULT_WORKERS = 2;
const MAX_ARGS = 200;
const MAX_ARG_LENGTH = 4_096;
const MAX_JOURNAL_ROUNDS = 10;
const JOURNAL_ENGINES = ['chromium', 'firefox', 'webkit'];
/** A plain decimal count: no sign, space, exponent, radix prefix, leading zero or more than nine digits. */
const COUNT = /^(?:0|[1-9][0-9]{0,8})$/;

/** A rejected replay argument. The message names the flag and rule only: the value may be user text and is never echoed. */
export class ReplayArgsError extends Error {
  constructor(flag, reason) {
    super(`Invalid replay argument ${flag}: ${reason}.`);
    this.name = 'ReplayArgsError';
    this.code = 'REPLAY_ARGS_INVALID';
    this.flag = flag;
    this.reason = reason;
  }
}

export function disableRetries(args) {
  const output = [];
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--retries') {
      if (args[index + 1] && !args[index + 1].startsWith('--')) index += 1;
      continue;
    }
    if (argument.startsWith('--retries=')) continue;
    output.push(argument);
  }
  return [...output, '--retries=0'];
}

function parseCount(text, flag, min, max) {
  if (typeof text !== 'string' || !COUNT.test(text)) throw new ReplayArgsError(flag, 'expected a plain decimal integer');
  const count = Number(text);
  if (count < min || count > max) throw new ReplayArgsError(flag, `expected ${min} to ${max}`);
  return count;
}

/** `GHOSTPAY_STRESS_WORKERS` for the replay configuration: unset or empty means the default, anything else must be valid. */
export function parseWorkerCount(value, fallback = DEFAULT_WORKERS) {
  if (value === undefined || value === '') return fallback;
  return parseCount(value, 'GHOSTPAY_STRESS_WORKERS', 1, MAX_WORKERS);
}

// Flags that would redirect or drop the evidence (result directory, reporter, configuration) or block on a person.
const REFUSED = new Map([
  ['--config', '--config'], ['-c', '--config'], ['--reporter', '--reporter'], ['--output', '--output'],
  ['--pass-with-no-tests', '--pass-with-no-tests'], ['--ui', '--ui'], ['--ui-host', '--ui-host'], ['--ui-port', '--ui-port'],
  ['--debug', '--debug'],
]);
const COUNTED = new Map([
  ['--workers', { flag: '--workers', min: 1, max: MAX_WORKERS }],
  ['-j', { flag: '--workers', min: 1, max: MAX_WORKERS }],
  ['--repeat-each', { flag: '--repeat-each', min: 1, max: MAX_REPEAT_EACH }],
  ['--retries', { flag: '--retries', min: 0, max: MAX_RETRIES, dropped: true }],
]);

function splitToken(token) {
  if (token.startsWith('--')) {
    const equals = token.indexOf('=');
    return equals < 0 ? { name: token } : { name: token.slice(0, equals), inline: token.slice(equals + 1) };
  }
  if (/^-j./.test(token)) return { name: '-j', inline: token.slice(2) };
  if (/^-c./.test(token)) return { name: '-c', inline: token.slice(2) };
  return { name: token };
}

/**
 * Validate the arguments forwarded to Playwright. Counts must be plain bounded integers, flags that would move or drop the
 * evidence are refused, retries are forced to zero. Throws `ReplayArgsError`; returns the arguments to pass on.
 */
export function validateReplayArgs(args, { env = process.env } = {}) {
  if (!Array.isArray(args) || args.length > MAX_ARGS) throw new ReplayArgsError('argument', 'expected a bounded list of strings');
  parseWorkerCount(env?.GHOSTPAY_STRESS_WORKERS);
  const output = [];
  const seen = new Set();
  let ended = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (typeof token !== 'string' || token.length > MAX_ARG_LENGTH || token.includes('\u0000')) {
      throw new ReplayArgsError('argument', 'expected a bounded string without NUL');
    }
    if (ended) { output.push(token); continue; }
    if (token === '--') { ended = true; output.push(token); continue; }
    const { name, inline } = splitToken(token);
    const refused = REFUSED.get(name);
    if (refused) throw new ReplayArgsError(refused, 'not allowed in a stress replay');
    const counted = COUNTED.get(name);
    if (!counted) { output.push(token); continue; }
    let value = inline;
    let consumed = false;
    if (value === undefined) {
      const next = args[index + 1];
      if (typeof next !== 'string' || next.startsWith('-')) throw new ReplayArgsError(counted.flag, 'a value is required');
      value = next;
      consumed = true;
    }
    parseCount(value, counted.flag, counted.min, counted.max);
    if (seen.has(counted.flag)) throw new ReplayArgsError(counted.flag, 'given more than once');
    seen.add(counted.flag);
    if (consumed) index += 1;
    if (counted.dropped) continue;
    output.push(token);
    if (consumed) output.push(value);
  }
  output.push('--retries=0');
  return output;
}

/** Arguments of `journal-tabs.mjs`: `[root] [--engines=a,b] [--rounds=N]`. */
export function parseJournalTabsArgs(argv) {
  let root;
  let engines = [...JOURNAL_ENGINES];
  let rounds = 3;
  for (const token of argv) {
    if (typeof token !== 'string' || token.length > MAX_ARG_LENGTH || token.includes('\u0000')) {
      throw new ReplayArgsError('argument', 'expected a bounded string without NUL');
    }
    if (token.startsWith('--engines=')) {
      const names = token.slice('--engines='.length).split(',');
      if (names.some((name) => !JOURNAL_ENGINES.includes(name)) || new Set(names).size !== names.length) {
        throw new ReplayArgsError('--engines', 'expected distinct names from chromium, firefox, webkit');
      }
      engines = names;
    } else if (token.startsWith('--rounds=')) {
      rounds = parseCount(token.slice('--rounds='.length), '--rounds', 1, MAX_JOURNAL_ROUNDS);
    } else if (token.startsWith('-')) {
      throw new ReplayArgsError('argument', 'unknown option');
    } else if (root !== undefined) {
      throw new ReplayArgsError('argument', 'only one repository root is accepted');
    } else {
      root = token;
    }
  }
  return { root: root ?? '.', engines, rounds };
}
