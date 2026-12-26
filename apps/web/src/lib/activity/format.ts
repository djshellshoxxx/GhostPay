/**
 * Display formatting for activity rows. Money is bigint end to end: no Number, parseFloat or Intl touches an amount.
 * Dates are the only place Intl may appear, and only when the caller passes a locale (default: deterministic UTC text).
 * The English strings here are fallbacks; a UI that localises should switch on the structured `kind` / `clock` fields.
 */
import { formatUnits, formatUnix } from '../format';
import { safeText } from '../displayText';
import type { ActivityAmount, ActivityFee, ActivityTime, ExactAmountFields } from './types';

/** Longest symbol (UTF-16 code units) read from a source before sanitising. */
export const MAX_SYMBOL_INPUT = 32;
/** Compact form keeps at most this many fractional digits (truncated, never rounded). */
const COMPACT_FRACTION_DIGITS = 6;
/** Whole parts longer than this many digits are shown in scientific form. */
const COMPACT_MAX_WHOLE_DIGITS = 12;
const TINY = `<0.${'0'.repeat(COMPACT_FRACTION_DIGITS - 1)}1`;
const TINY_SCALE = 10n ** BigInt(COMPACT_FRACTION_DIGITS);

/** The mask shows nothing of the amount: no digits, no symbol, no length. */
export const MASK_TEXT = '••••';
export const MASK_ARIA_LABEL = 'Amount hidden';

export const CLOCK_LABELS = {
  block: 'Block time (UTC)',
  recorded: 'Recorded on this device',
  unknown: 'Time unknown',
} as const satisfies Readonly<Record<ActivityTime['kind'], string>>;

function validAmountArgs(minorUnits: unknown, decimals: unknown): minorUnits is bigint {
  return typeof minorUnits === 'bigint' && minorUnits >= 0n && typeof decimals === 'number' &&
    Number.isInteger(decimals) && decimals >= 0 && decimals <= 36;
}

/**
 * Full-precision decimal string for a non-negative bigint amount. `undefined` (never a guess) for a non-bigint, a
 * negative value or decimals outside 0..36.
 */
export function formatExactUnits(minorUnits: unknown, decimals: unknown): string | undefined {
  return validAmountArgs(minorUnits, decimals) ? formatUnits(minorUnits, decimals as number) : undefined;
}

export interface CompactAmount {
  readonly compact: string;
  /** True when `compact` differs from the exact value (truncated, abbreviated or a `<` bound). */
  readonly isLossy: boolean;
}

/**
 * Short form of an amount, computed with bigint arithmetic only. Truncates toward zero (never rounds up, so it never
 * overstates). Values below 0.000001 show as `<0.000001`; whole parts over 12 digits use `d.dddddde+N`.
 */
export function formatCompactUnits(minorUnits: unknown, decimals: unknown): CompactAmount | undefined {
  if (!validAmountArgs(minorUnits, decimals)) return undefined;
  const d = decimals as number;
  if (minorUnits === 0n) return { compact: '0', isLossy: false };
  const base = 10n ** BigInt(d);
  if (minorUnits * TINY_SCALE < base) return { compact: TINY, isLossy: true };
  const wholeText = (minorUnits / base).toString();
  const fraction = d === 0 ? '' : (minorUnits % base).toString().padStart(d, '0');
  if (wholeText.length <= COMPACT_MAX_WHOLE_DIGITS) {
    const shown = fraction.slice(0, COMPACT_FRACTION_DIGITS).replace(/0+$/, '');
    return {
      compact: shown === '' ? wholeText : `${wholeText}.${shown}`,
      isLossy: /[1-9]/.test(fraction.slice(COMPACT_FRACTION_DIGITS)),
    };
  }
  const mantissa = wholeText.slice(1, 1 + COMPACT_FRACTION_DIGITS).replace(/0+$/, '');
  return {
    compact: `${wholeText.slice(0, 1)}${mantissa === '' ? '' : `.${mantissa}`}e+${String(wholeText.length - 1)}`,
    isLossy: /[1-9]/.test(wholeText.slice(1 + COMPACT_FRACTION_DIGITS)) || fraction.replace(/0+$/, '') !== '',
  };
}

export interface SafeSymbol {
  readonly text: string;
  readonly flagged: boolean;
}

/**
 * Display-safe token symbol: capped, layout characters turned into spaces, hostile characters (bidi, zero-width,
 * control, private-use, tag, mixed script) made visible by `safeText`. `undefined` when nothing displayable remains.
 */
export function sanitizeSymbol(raw: unknown): SafeSymbol | undefined {
  if (typeof raw !== 'string') return undefined;
  let clipped = raw.length > MAX_SYMBOL_INPUT ? raw.slice(0, MAX_SYMBOL_INPUT) : raw;
  if (raw.length > MAX_SYMBOL_INPUT) {
    const last = raw.charCodeAt(MAX_SYMBOL_INPUT - 1);
    const next = raw.charCodeAt(MAX_SYMBOL_INPUT);
    // A cut through a valid pair must not manufacture a lone high surrogate.
    if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) clipped = clipped.slice(0, -1);
  }
  const flat = clipped.replace(/[\n\t]/g, ' ');
  const safe = safeText(flat);
  const text = safe.text.trim();
  if (text === '') return undefined;
  // A compatibility form (fullwidth, ligature, circled letters) can pass for another symbol: shown, but flagged.
  return { text, flagged: safe.flagged || raw.length > MAX_SYMBOL_INPUT || flat !== clipped || clipped.normalize('NFKC') !== clipped };
}

/** Exact amount fields from bigint minor units, decimals and an untrusted symbol; `undefined` if any is unusable. */
export function buildExactAmount(minorUnits: unknown, decimals: unknown, symbol: unknown): ExactAmountFields | undefined {
  const exact = formatExactUnits(minorUnits, decimals);
  const compact = formatCompactUnits(minorUnits, decimals);
  const safe = sanitizeSymbol(symbol);
  if (exact === undefined || compact === undefined || safe === undefined) return undefined;
  return {
    minorUnits: minorUnits as bigint, decimals: decimals as number, symbol: safe.text, symbolFlagged: safe.flagged,
    exact, compact: compact.compact, compactIsLossy: compact.isLossy,
  };
}

/** An amount whose asset is not in the registry: raw base units, no decimals, no symbol. */
export function unknownAssetAmount(minorUnits: bigint): Extract<ActivityAmount, { kind: 'unknown-asset' }> {
  return { kind: 'unknown-asset', minorUnits, raw: minorUnits.toString() };
}

export type AmountDisplay =
  | { readonly masked: true; readonly text: string; readonly ariaLabel: string }
  | {
    readonly masked: false;
    readonly kind: ActivityAmount['kind'] | ActivityFee['kind'];
    /** Short text to show; may be approximate when `isLossy`. */
    readonly text: string;
    /** Full-precision text, or undefined when there is no amount to show. */
    readonly exactText: string | undefined;
    readonly ariaLabel: string;
    readonly isLossy: boolean;
  };

export interface DisplayOptions {
  /** Hide the value. The masked output holds no digit, symbol or length of the amount. */
  readonly masked?: boolean;
}

const MASKED: AmountDisplay = { masked: true, text: MASK_TEXT, ariaLabel: MASK_ARIA_LABEL };

function describeExact(kind: 'exact', fields: ExactAmountFields): AmountDisplay {
  const tiny = fields.compact.startsWith('<');
  const approximate = fields.compactIsLossy && !tiny;
  const label = `${fields.compact} ${fields.symbol}`;
  return {
    masked: false, kind,
    text: approximate ? `≈ ${label}` : label,
    exactText: `${fields.exact} ${fields.symbol}`,
    ariaLabel: tiny ? `less than ${label.slice(1)}` : approximate ? `about ${label}` : label,
    isLossy: fields.compactIsLossy,
  };
}

function plain(kind: Extract<AmountDisplay, { masked: false }>['kind'], text: string, exactText?: string, ariaLabel = text): AmountDisplay {
  return { masked: false, kind, text, exactText, ariaLabel, isLossy: false };
}

/**
 * Fails closed: anything but an explicit `masked: false` (or no options at all) hides the value, so a truthy non-boolean
 * from untyped code ('yes', 1) or a non-object options value never shows an amount the user asked to hide.
 */
function isMasked(options: unknown): boolean {
  return typeof options !== 'object' || options === null || ((options as { masked?: unknown }).masked !== undefined && (options as { masked?: unknown }).masked !== false);
}

export function describeAmount(amount: ActivityAmount, options: DisplayOptions = {}): AmountDisplay {
  if (isMasked(options)) return MASKED;
  switch (amount.kind) {
    case 'exact': return describeExact('exact', amount);
    case 'unknown-asset':
      return plain('unknown-asset', `${amount.raw} base units (asset not recognised)`, amount.raw, `${amount.raw} base units, asset not recognised`);
    case 'unknown': return plain('unknown', 'Amount not recorded');
  }
}

export function describeFee(fee: ActivityFee, options: DisplayOptions = {}): AmountDisplay {
  if (isMasked(options)) return MASKED;
  switch (fee.kind) {
    case 'exact': return describeExact('exact', fee);
    case 'not-recorded': return plain('not-recorded', 'Fee not recorded');
    case 'not-applicable': return plain('not-applicable', 'No fee for this direction');
  }
}

export interface TimeDisplay {
  readonly clock: ActivityTime['kind'];
  readonly clockLabel: string;
  readonly text: string;
}

export interface TimeOptions {
  /** BCP 47 tag. Omitted: deterministic `YYYY-MM-DD HH:mm:ss UTC` text, no Intl. */
  readonly locale?: string;
  /** IANA zone, default `UTC`; only used with a locale. */
  readonly timeZone?: string;
}

function localised(seconds: number, locale: string, timeZone: string): string | undefined {
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      hourCycle: 'h23', timeZone, timeZoneName: 'short',
    }).format(new Date(seconds * 1000));
  } catch {
    return undefined;
  }
}

/** The clock is always part of the result: a block time and a device-recorded time are never shown interchangeably. */
export function formatActivityTime(time: ActivityTime, options: TimeOptions = {}): TimeDisplay {
  if (time.kind === 'unknown') return { clock: 'unknown', clockLabel: CLOCK_LABELS.unknown, text: CLOCK_LABELS.unknown };
  const seconds = time.kind === 'block' ? time.seconds : Math.floor(time.ms / 1000);
  const fallback = formatUnix(seconds);
  const text = options.locale === undefined || fallback === 'invalid time'
    ? fallback
    : localised(seconds, options.locale, options.timeZone ?? 'UTC') ?? fallback;
  return { clock: time.kind, clockLabel: CLOCK_LABELS[time.kind], text };
}
