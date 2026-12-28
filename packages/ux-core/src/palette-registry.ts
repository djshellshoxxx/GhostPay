/**
 * Command definitions, shortcut normalization and registration.
 *
 * @security Commands are inert data (`navigate` / `open-*` actions), never functions. Destructive
 * commands cannot be registered, so the palette cannot bypass a confirmation screen (KBDPA-3).
 */

export type CommandAction =
  | { readonly type: 'navigate'; readonly view: string }
  | { readonly type: 'open-palette' }
  | { readonly type: 'open-shortcuts' };

export interface Command {
  /** Lowercase id, `[a-z][a-z0-9.-]{1,39}`. */
  readonly id: string;
  readonly title: string;
  readonly keywords: readonly string[];
  /** Normalised later: "mod+k", "g h", "?". */
  readonly shortcut?: string;
  readonly action: CommandAction;
  /** Must be false/absent; destructive commands are refused by the registry. */
  readonly destructive?: boolean;
}

export type PaletteErrorCode =
  | 'INVALID_COMMAND'
  | 'DESTRUCTIVE_FORBIDDEN'
  | 'DUPLICATE_ID'
  | 'INVALID_SHORTCUT'
  | 'RESERVED_SHORTCUT'
  | 'SHORTCUT_CONFLICT';

export class PaletteError extends Error {
  public readonly code: PaletteErrorCode;
  public constructor(code: PaletteErrorCode) {
    super(code);
    this.name = 'PaletteError';
    this.code = code;
  }
}

const ID_RE = /^[a-z][a-z0-9.-]{1,39}$/;
/** Browser/OS shortcuts a page must not take over. */
const RESERVED = new Set([
  'mod+t',
  'mod+w',
  'mod+n',
  'mod+r',
  'mod+l',
  'mod+q',
  'mod+p',
  'mod+s',
  'mod+f',
  'mod+shift+t',
  'mod+shift+n',
  'alt+f4',
  'f5',
  'f11',
  'f12',
]);
const MODS = ['mod', 'alt', 'shift'] as const;

/**
 * Normalises a shortcut: lower-case, modifier order `mod+alt+shift+key`, chords as "g h".
 * Valid forms: a single key, "mod+k", or a two-key chord of plain letters/digits ("g h").
 * Returns undefined when invalid.
 */
export function normalizeShortcut(s: string): string | undefined {
  if (typeof s !== 'string') return undefined;
  const t = s.trim().toLowerCase().replace(/\s+/g, ' ');
  if (t.length === 0 || t.length > 24) return undefined;
  const parts = t.split(' ');
  if (parts.length > 2) return undefined;
  const norm: string[] = [];
  for (const p of parts) {
    const toks = p.split('+');
    const key = toks[toks.length - 1] ?? '';
    const mods = toks.slice(0, -1);
    if (!/^([a-z0-9?/,.;'[\]\-=]|f([1-9]|1[0-2])|escape|enter|tab)$/.test(key)) return undefined;
    if (new Set(mods).size !== mods.length || !mods.every((m) => (MODS as readonly string[]).includes(m)))
      return undefined;
    norm.push([...MODS.filter((m) => mods.includes(m)), key].join('+'));
  }
  if (norm.length === 2 && !norm.every((n) => /^[a-z0-9]$/.test(n))) return undefined; // chords: plain keys only
  return norm.join(' ');
}

export interface Conflict {
  readonly kind: 'duplicate-id' | 'same-shortcut' | 'prefix';
  readonly a: string;
  readonly b: string;
}

/** Pairwise conflicts: duplicate ids, identical shortcuts, or a single key that is the first key of a chord. */
export function detectConflicts(commands: readonly Command[]): Conflict[] {
  const out: Conflict[] = [];
  for (let i = 0; i < commands.length; i++) {
    for (let j = i + 1; j < commands.length; j++) {
      const a = commands[i] as Command;
      const b = commands[j] as Command;
      if (a.id === b.id) out.push({ kind: 'duplicate-id', a: a.id, b: b.id });
      const sa = a.shortcut === undefined ? undefined : normalizeShortcut(a.shortcut);
      const sb = b.shortcut === undefined ? undefined : normalizeShortcut(b.shortcut);
      if (sa === undefined || sb === undefined) continue;
      if (sa === sb) out.push({ kind: 'same-shortcut', a: a.id, b: b.id });
      else if (sa.startsWith(sb + ' ') || sb.startsWith(sa + ' '))
        out.push({ kind: 'prefix', a: a.id, b: b.id });
    }
  }
  return out;
}

function hasUnsafeChar(t: string): boolean {
  for (const ch of t) {
    const n = ch.codePointAt(0) ?? 0;
    if (n < 32 || n === 127 || ch === '<' || ch === '>') return true;
  }
  return false;
}

function validate(c: Command): string | undefined {
  if (typeof c !== 'object' || c === null || typeof c.id !== 'string' || !ID_RE.test(c.id))
    throw new PaletteError('INVALID_COMMAND');
  if (c.destructive === true) throw new PaletteError('DESTRUCTIVE_FORBIDDEN');
  if (
    typeof c.title !== 'string' ||
    c.title.trim().length === 0 ||
    c.title.length > 60 ||
    hasUnsafeChar(c.title)
  )
    throw new PaletteError('INVALID_COMMAND');
  if (
    !Array.isArray(c.keywords) ||
    c.keywords.length > 12 ||
    c.keywords.some((k) => typeof k !== 'string' || k.length === 0 || k.length > 30)
  )
    throw new PaletteError('INVALID_COMMAND');
  const a = c.action as { type?: unknown; view?: unknown } | undefined;
  if (a === undefined || (a.type !== 'navigate' && a.type !== 'open-palette' && a.type !== 'open-shortcuts'))
    throw new PaletteError('INVALID_COMMAND');
  if (a.type === 'navigate' && (typeof a.view !== 'string' || !/^[a-z][a-z0-9-]{0,23}$/.test(a.view)))
    throw new PaletteError('INVALID_COMMAND');
  if (c.shortcut === undefined) return undefined;
  const n = normalizeShortcut(c.shortcut);
  if (n === undefined) throw new PaletteError('INVALID_SHORTCUT');
  if (RESERVED.has(n)) throw new PaletteError('RESERVED_SHORTCUT');
  return n;
}

export interface Registry {
  register(c: Command): void;
  list(): readonly Command[];
  byId(id: string): Command | undefined;
  /** Resolves a normalised shortcut to a command id. */
  bySequence(seq: string): string | undefined;
  /** True when some chord starts with this first key. */
  isChordPrefix(key: string): boolean;
}

/** Creates a registry that refuses invalid, destructive, reserved and conflicting commands. */
export function createRegistry(initial: readonly Command[] = []): Registry {
  const cmds: Command[] = [];
  const reg: Registry = {
    register(c) {
      const n = validate(c);
      if (cmds.some((x) => x.id === c.id)) throw new PaletteError('DUPLICATE_ID');
      if (n !== undefined && detectConflicts([...cmds, c]).some((k) => k.kind !== 'duplicate-id'))
        throw new PaletteError('SHORTCUT_CONFLICT');
      cmds.push(Object.freeze({
        ...c,
        action: Object.freeze({ ...c.action }),
        keywords: Object.freeze([...c.keywords]),
      }));
    },
    list: () => cmds.slice(),
    byId: (id) => cmds.find((c) => c.id === id),
    bySequence: (seq) =>
      cmds.find((c) => c.shortcut !== undefined && normalizeShortcut(c.shortcut) === seq)?.id,
    isChordPrefix: (key) =>
      cmds.some(
        (c) => c.shortcut !== undefined && (normalizeShortcut(c.shortcut) ?? '').startsWith(key + ' '),
      ),
  };
  for (const c of initial) reg.register(c);
  return reg;
}

function goTo(view: string, title: string, key: string, keywords: readonly string[]): Command {
  return {
    id: `go.${view}`,
    title: `Go to ${title}`,
    keywords,
    shortcut: `g ${key}`,
    action: { type: 'navigate', view },
  };
}

/** Built-in commands in registration order. */
export const COMMANDS: readonly Command[] = Object.freeze([
  {
    id: 'palette.open',
    title: 'Open command palette',
    keywords: ['search', 'commands'],
    shortcut: 'mod+k',
    action: { type: 'open-palette' },
  },
  {
    id: 'help.shortcuts',
    title: 'Show keyboard shortcuts',
    keywords: ['help', 'keys'],
    shortcut: '?',
    action: { type: 'open-shortcuts' },
  },
  goTo('home', 'Home', 'h', ['start', 'dashboard']),
  goTo('seller', 'Seller keys', 's', ['receive', 'meta-address', 'keys']),
  goTo('create', 'Create invoice', 'c', ['request', 'bill', 'new']),
  goTo('pay', 'Pay', 'p', ['send', 'invoice', 'checkout']),
  goTo('scan', 'Scan', 'n', ['payments', 'received', 'find']),
  goTo('sweep', 'Sweep', 'w', ['withdraw', 'collect', 'move funds']),
  goTo('settings', 'Settings', 't', ['rpc', 'relayer', 'theme', 'preferences']),
  goTo('about', 'About', 'a', ['version', 'privacy', 'release']),
]);

/** Creates a fresh registry from the built-ins, checking for conflicts on registration. */
export function defaultRegistry(): Registry {
  return createRegistry(COMMANDS);
}
