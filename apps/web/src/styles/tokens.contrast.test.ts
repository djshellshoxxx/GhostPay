import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * WCAG 2.2 contrast for the design-token colour pairs (1.4.3 text >= 4.5:1, 1.4.11 non-text >= 3:1), in both the light
 * and the dark scheme. Values are read from the shipped CSS, so a palette edit that breaks a pair fails here.
 */
const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');
const CSS = `${read('../../public/appearance.css')}\n${read('./tokens.css')}`;

function declarations(css: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const block of css.matchAll(/:root\s*\{([^}]*)\}/g)) {
    for (const m of (block[1] ?? '').matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars.set(m[1] ?? '', (m[2] ?? '').trim());
  }
  return vars;
}
const VARS = declarations(CSS);

type Scheme = 'light' | 'dark';
function resolve(name: string, scheme: Scheme, depth = 0): string {
  if (depth > 8) throw new Error(`variable cycle at ${name}`);
  const value = VARS.get(name);
  if (value === undefined) throw new Error(`undefined token ${name}`);
  const ref = /^var\((--[\w-]+)\)$/.exec(value);
  if (ref !== null) return resolve(ref[1] ?? '', scheme, depth + 1);
  const pair = /^light-dark\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)$/.exec(value);
  const chosen = pair === null ? value : (scheme === 'light' ? pair[1] : pair[2]) ?? '';
  const inner = /^var\((--[\w-]+)\)$/.exec(chosen);
  return inner === null ? chosen : resolve(inner[1] ?? '', scheme, depth + 1);
}

function channel(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? [...h].map((c) => c + c).join('') : h;
  if (!/^[0-9a-f]{6}$/i.test(full)) throw new Error(`not a hex colour: ${hex}`);
  return [0, 2, 4].map((i) => Number.parseInt(full.slice(i, i + 2), 16) / 255) as [number, number, number];
}
function luminance(hex: string): number {
  const [r, g, b] = channel(hex).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT_PAIRS: readonly (readonly [string, string])[] = [
  ['--text', '--bg'], ['--text', '--surface'], ['--text', '--surface-raised'], ['--text', '--surface-sunken'],
  ['--muted', '--bg'], ['--muted', '--surface'],
  ['--accent', '--bg'], ['--accent', '--surface'],
  ['--color-on-action-primary', '--color-action-primary'], ['--color-on-action-primary', '--color-action-primary-hover'],
  ['--text', '--color-action-secondary-hover'],
  ['--color-action-danger', '--surface'], ['--color-action-danger', '--bg'], ['--color-action-danger', '--color-action-danger-hover-bg'],
  ['--text', '--warn-bg'], ['--text', '--error-bg'], ['--text', '--info-bg'], ['--text', '--ok-bg'],
  ['--badge-test-text', '--badge-test-bg'],
  ['--text', '--color-nav-current'], ['--text', '--color-nav-hover'],
];
const NON_TEXT_PAIRS: readonly (readonly [string, string])[] = [
  // Input and outlined-button boundaries, focus rings and the current-page bar.
  ['--border', '--bg'], ['--border', '--surface'],
  ['--focus', '--bg'], ['--focus', '--surface'],
  ['--accent', '--color-nav-current'],
  ['--color-action-primary', '--bg'], ['--color-action-primary', '--surface'],
];

describe('design token contrast (WCAG 2.2 AA)', () => {
  for (const scheme of ['light', 'dark'] as const) {
    it.each(TEXT_PAIRS)(`${scheme}: text %s on %s is at least 4.5:1`, (fg, bg) => {
      expect(contrast(resolve(fg, scheme), resolve(bg, scheme))).toBeGreaterThanOrEqual(4.5);
    });
    it.each(NON_TEXT_PAIRS)(`${scheme}: %s against %s is at least 3:1`, (fg, bg) => {
      expect(contrast(resolve(fg, scheme), resolve(bg, scheme))).toBeGreaterThanOrEqual(3);
    });
  }

  it('computes the WCAG reference values', () => {
    expect(contrast('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrast('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });

  it('resolves every token the components use', () => {
    for (const name of ['--space-4', '--radius-control', '--target-min', '--elevation-1', '--motion-fast', '--font-size-md']) {
      expect(VARS.has(name), name).toBe(true);
    }
    expect(VARS.get('--target-min')).toBe('44px');
    expect(VARS.get('--font-size-md')).toBe('1rem');
  });

  it('keeps a waiting button that can still have focus readable, whatever kind of button it is', () => {
    const rule = /([^{}]*\.btn\[aria-disabled='true'\][^{}]*)\{([^}]*)\}/.exec(read('./app.css').replace(/\/\*[\s\S]*?\*\//g, ''));
    const selectors = (rule?.[1] ?? '').split(',').map((selector) => selector.trim());
    // The second selector outranks the hover fill of a primary or danger button.
    expect(selectors).toEqual([".btn[aria-disabled='true']", ".btn[aria-disabled='true']:hover:not(:disabled)"]);
    // Opacity also fades the focus ring, which fell below 3:1 in the light scheme.
    expect(rule?.[2]).not.toMatch(/opacity/);
    // Text and background belong together: muted text on the primary fill was 1.07:1.
    const token = (property: string): string => new RegExp(`(?:^|[;\\s])${property}:\\s*var\\((--[\\w-]+)\\)`).exec(rule?.[2] ?? '')?.[1] ?? '';
    for (const scheme of ['light', 'dark'] as const) {
      expect(contrast(resolve(token('color'), scheme), resolve(token('background'), scheme)), scheme).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('does not fade the primary fill, so a button that stops waiting is readable at once', () => {
    // The text colour changes immediately; a fill still fading from the waiting background measured 1.10:1.
    const rule = /\n\.btn-primary\s*\{([^}]*)\}/.exec(read('./app.css').replace(/\/\*[\s\S]*?\*\//g, ''));
    expect(/transition:\s*([^;]+)/.exec(rule?.[1] ?? '')?.[1]?.trim()).toBe('border-color var(--motion-fast) var(--ease-standard)');
    expect(rule?.[1]).not.toMatch(/transition-/);
  });

  it('keeps light-dark() out of bundled CSS', () => {
    // The production CSS minifier rewrites light-dark() into a polyfill keyed on a color-scheme declared in the same
    // bundle. The scheme is set by the unbundled public/appearance.css, so a rewritten value resolved to nothing and,
    // for example, a hovered primary button lost its background (axe colour-contrast failure on Scan).
    for (const file of ['./tokens.css', './app.css']) expect(read(file).replace(/\/\*[\s\S]*?\*\//g, ''), file).not.toMatch(/light-dark\(/);
  });
});
