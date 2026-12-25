/**
 * Command ranking, chord parsing, typing-target detection and accessible palette views.
 *
 * @security Single-key shortcuts never fire in form fields or while a modal is open (KBDPA-1).
 * Nothing about command usage is recorded.
 */
import { normalizeShortcut, type Command, type Registry } from './palette-registry.js';

export * from './palette-registry.js';

// ---------------------------------------------------------------------------------------------
// Fuzzy matching

const MAX_QUERY = 64;

function fold(s: string): string {
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/**
 * Subsequence match of `q` in `text` (both already folded). Returns score and matched indices, or
 * undefined. Higher is better: consecutive runs, word starts and an early first hit score more.
 */
function subsequence(q: string, text: string): { score: number; indices: number[] } | undefined {
  const indices: number[] = [];
  let score = 0;
  let ti = 0;
  let run = 0;
  for (const ch of q) {
    const at = text.indexOf(ch, ti);
    if (at < 0) return undefined;
    const wordStart = at === 0 || /[^a-z0-9]/.test(text.charAt(at - 1));
    run = at === ti && indices.length > 0 ? run + 1 : 0;
    score += 1 + run * 2 + (wordStart ? 3 : 0);
    indices.push(at);
    ti = at + 1;
  }
  score += text.startsWith(q) ? 20 : 0;
  score += text.includes(q) ? 10 : 0;
  score -= Math.min(5, indices[0] ?? 0);
  score -= Math.floor((text.length - q.length) / 10);
  return { score, indices };
}

export interface RankedCommand {
  readonly command: Command;
  readonly score: number;
  /** Matched character indices in `command.title` for highlighting (empty if matched via keyword). */
  readonly titleMatch: readonly number[];
}

/**
 * Ranks commands for a query. Empty query returns all in original order. Titles outrank keywords.
 * Ties keep registration order, so output is deterministic.
 * @security Query is length-capped and only used as data; never evaluated or put in a RegExp.
 */
export function rankDetailed(commands: readonly Command[], query: string): RankedCommand[] {
  const q = fold(typeof query === 'string' ? query : '')
    .replace(/\s+/g, ' ')
    .trim();
  if (q.length === 0) return commands.map((command) => ({ command, score: 0, titleMatch: [] }));
  if (q.length > MAX_QUERY) return [];
  const out: RankedCommand[] = [];
  commands.forEach((command) => {
    const title = subsequence(q, fold(command.title));
    let best: RankedCommand | undefined =
      title === undefined ? undefined : { command, score: title.score + 10, titleMatch: title.indices };
    for (const keyword of command.keywords) {
      const match = subsequence(q, fold(keyword));
      if (match !== undefined && (best === undefined || match.score > best.score))
        best = { command, score: match.score, titleMatch: [] };
    }
    if (best !== undefined) out.push(best);
  });
  // Stable sort preserves registration order for equal scores.
  return out.sort((a, b) => b.score - a.score);
}

/** Convenience: `rankDetailed(...).map(r => r.command)`. */
export function rank(commands: readonly Command[], query: string): Command[] {
  return rankDetailed(commands, query).map((r) => r.command);
}

// ---------------------------------------------------------------------------------------------
// Chords

export const CHORD_TIMEOUT_MS = 1000;

export interface KeyEventLike {
  readonly key: string;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
}

export interface ChordContext {
  /** Result of `isTypingTarget(event.target)`. */
  readonly typing: boolean;
  /** Any modal/dialog (including the palette itself) is open. */
  readonly modalOpen: boolean;
}

export interface ChordState {
  readonly pending: string | undefined;
  readonly startedAtMs: number;
}

export type ChordResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'pending'; readonly prefix: string }
  | { readonly kind: 'command'; readonly commandId: string }
  /** Chord started but did not match or timed out; the UI may ignore it. */
  | { readonly kind: 'cancelled' };

export const INITIAL_CHORD: ChordState = Object.freeze({ pending: undefined, startedAtMs: 0 });

/**
 * Pure chord step. `mod+k` (and any registered modifier shortcut) is allowed while typing but not
 * with other modifiers on single keys; plain-key shortcuts and chords are suppressed while typing,
 * in modals, during IME composition and on key repeat. A chord expires after 1000 ms.
 */
export function parseChord(
  registry: Registry,
  state: ChordState,
  ev: KeyEventLike,
  nowMs: number,
  ctx: ChordContext,
): { state: ChordState; result: ChordResult } {
  const none = { state: INITIAL_CHORD, result: { kind: 'none' } as ChordResult };
  if (ev.isComposing === true || ev.repeat === true || typeof ev.key !== 'string' || ev.key.length === 0)
    return { state, result: { kind: 'none' } };
  if (ev.key === 'Shift' || ev.key === 'Control' || ev.key === 'Alt' || ev.key === 'Meta')
    return { state, result: { kind: 'none' } };
  const expired = state.pending !== undefined && nowMs - state.startedAtMs > CHORD_TIMEOUT_MS;
  const wasPending = state.pending !== undefined && !expired;
  const key = ev.key.toLowerCase();
  const modified = ev.ctrlKey === true || ev.metaKey === true;

  if (modified) {
    const seq = ['mod', ev.altKey === true ? 'alt' : '', ev.shiftKey === true ? 'shift' : '', key]
      .filter((x) => x !== '')
      .join('+');
    const id = registry.bySequence(seq);
    if (id !== undefined && ev.ctrlKey !== ev.metaKey)
      return { state: INITIAL_CHORD, result: { kind: 'command', commandId: id } };
    return none;
  }
  if (ev.altKey === true) return none;
  if (ctx.typing || ctx.modalOpen) return none;

  if (wasPending) {
    const seq = `${state.pending} ${key}`;
    const id = registry.bySequence(seq);
    if (id !== undefined) return { state: INITIAL_CHORD, result: { kind: 'command', commandId: id } };
    return { state: INITIAL_CHORD, result: { kind: 'cancelled' } };
  }
  const seq = key; // shifted symbols like "?" arrive as key "?" already
  const single = registry.bySequence(seq);
  if (single !== undefined) return { state: INITIAL_CHORD, result: { kind: 'command', commandId: single } };
  if (registry.isChordPrefix(seq))
    return { state: { pending: seq, startedAtMs: nowMs }, result: { kind: 'pending', prefix: seq } };
  return none;
}

// ---------------------------------------------------------------------------------------------
// Typing targets

export interface ElementLike {
  readonly tagName?: string;
  readonly isContentEditable?: boolean;
  getAttribute?(name: string): string | null;
}

const TYPING_ROLES = new Set(['textbox', 'combobox', 'searchbox', 'spinbutton', 'listbox']);

/** True when keystrokes belong to the element (inputs, selects, editable regions, ARIA text roles). */
export function isTypingTarget(el: ElementLike | null | undefined): boolean {
  if (el === null || el === undefined) return false;
  try {
    const tag = (el.tagName ?? '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (el.isContentEditable === true) return true;
    const ce = el.getAttribute?.('contenteditable');
    if (ce !== null && ce !== undefined && ce !== 'false') return true;
    const role = el.getAttribute?.('role');
    return role !== null && role !== undefined && TYPING_ROLES.has(role.toLowerCase());
  } catch {
    return true; // fail closed: treat unreadable targets as typing
  }
}

// ---------------------------------------------------------------------------------------------
// Accessibility

export type Platform = 'mac' | 'other';

const KEY_NAMES: Readonly<Record<string, string>> = { escape: 'Esc', enter: 'Enter', tab: 'Tab' };

/** Visible hint, e.g. "Ctrl+K", "⌘K", "G then H". */
export function shortcutLabel(shortcut: string, platform: Platform): string {
  const n = normalizeShortcut(shortcut);
  if (n === undefined) return '';
  if (n.includes(' '))
    return n
      .split(' ')
      .map((k) => k.toUpperCase())
      .join(' then ');
  const toks = n.split('+');
  const key = toks.pop() as string;
  const k = KEY_NAMES[key] ?? key.toUpperCase();
  if (platform === 'mac') {
    return (
      (toks.includes('alt') ? '⌥' : '') +
      (toks.includes('shift') ? '⇧' : '') +
      (toks.includes('mod') ? '⌘' : '') +
      k
    );
  }
  return [
    ...(toks.includes('mod') ? ['Ctrl'] : []),
    ...(toks.includes('alt') ? ['Alt'] : []),
    ...(toks.includes('shift') ? ['Shift'] : []),
    k,
  ].join('+');
}

/** Value for `aria-keyshortcuts` (single combos only; chords are not expressible, returns ""). */
export function ariaKeyShortcuts(shortcut: string, platform: Platform): string {
  const n = normalizeShortcut(shortcut);
  if (n === undefined || n.includes(' ')) return '';
  const toks = n.split('+');
  const key = toks.pop() as string;
  const mods = toks.map((m) =>
    m === 'mod' ? (platform === 'mac' ? 'Meta' : 'Control') : m === 'alt' ? 'Alt' : 'Shift',
  );
  return [...mods, key.length === 1 ? key.toUpperCase() : (KEY_NAMES[key] ?? key)].join('+');
}

function commandLabels(c: Command, platform: Platform) {
  const { shortcut } = c;
  const shortcutHint = shortcut === undefined ? '' : shortcutLabel(shortcut, platform);
  const label = shortcutHint === '' ? c.title : `${c.title}, shortcut ${shortcutHint.replace(/\+/g, ' plus ')}`;
  return { label, shortcutHint };
}

/** Screen-reader label: "Go to Scan, shortcut G then N". */
export function a11yLabel(c: Command, platform: Platform): string {
  return commandLabels(c, platform).label;
}

export interface PaletteOption {
  readonly id: string;
  /** DOM id for `aria-activedescendant`. */
  readonly domId: string;
  readonly title: string;
  readonly label: string;
  readonly shortcutHint: string;
  readonly selected: boolean;
  readonly titleMatch: readonly number[];
}

export interface PaletteView {
  readonly options: readonly PaletteOption[];
  readonly activeIndex: number;
  /** Live-region text: "3 commands" / "No commands match". */
  readonly announcement: string;
  readonly activeDescendant: string | undefined;
}

/** Builds the listbox model for the palette dialog (combobox + listbox pattern). */
export function paletteView(
  commands: readonly Command[],
  query: string,
  activeIndex: number,
  platform: Platform,
): PaletteView {
  const ranked = rankDetailed(commands, query);
  const idx =
    ranked.length === 0 ? -1 : Math.min(Math.max(0, Math.trunc(activeIndex) || 0), ranked.length - 1);
  const options = ranked.map((r, i) => ({
    id: r.command.id,
    domId: `palette-opt-${r.command.id}`,
    title: r.command.title,
    ...commandLabels(r.command, platform),
    selected: i === idx,
    titleMatch: r.titleMatch,
  }));
  return {
    options,
    activeIndex: idx,
    announcement:
      options.length === 0
        ? 'No commands match'
        : options.length === 1
          ? '1 command'
          : `${options.length} commands`,
    activeDescendant: idx < 0 ? undefined : (options[idx] as PaletteOption).domId,
  };
}

/** Arrow-key movement with wrap-around; Home/End jump. */
export function moveActive(index: number, length: number, dir: 'up' | 'down' | 'home' | 'end'): number {
  if (length <= 0) return -1;
  if (dir === 'home') return 0;
  if (dir === 'end') return length - 1;
  const i = Number.isFinite(index) ? Math.trunc(index) : 0;
  return dir === 'down' ? (i + 1 + length) % length : (i - 1 + length) % length;
}

/** The grouped list for a "?" help dialog, in registration order. */
export function shortcutHelp(
  commands: readonly Command[],
  platform: Platform,
): { id: string; title: string; hint: string }[] {
  return commands
    .filter((c) => c.shortcut !== undefined)
    .map((c) => ({ id: c.id, title: c.title, hint: shortcutLabel(c.shortcut as string, platform) }));
}
