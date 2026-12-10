/**
 * Regression and differential tests for `findUnsafeAnchors` state that outlives its container (second review of lane G,
 * 2026-12-09). Each named input failed on `d2b15539a` (fix 1: a `<select>` registered inside a `<template>` that has closed;
 * fix 2: `<noscript>` content, which is text when scripting is on, changing the state the continuation runs with).
 * Reference parser: parse5 8.0.1, scripting off AND on; current Chromium, Firefox and WebKit read the `<style>` of these
 * inputs as text and build no anchor, so they are engine-neutral (see the check B rows of scripts/browser-smoke.mjs).
 * Evidence and mutants: "Second review" in docs/audit-20261203.md.
 *
 * The bounded differential at the end runs the structured state-sequence mode of scripts/differential-fuzz.mjs (same
 * oracle, scripts/anchor-oracle.mjs) in a few seconds. parse5 is not a dependency of this package: the workspace install
 * hoists it (it comes with jsdom), and a missing parse5 fails these tests, it never skips them.
 */
import { parse } from 'parse5';
import { describe, expect, it } from 'vitest';
import { findUnsafeAnchors } from './web.js';

interface Oracle {
  compare(html: string, lint: typeof findUnsafeAnchors, parse5Parse: typeof parse): { unmodelled: boolean; missing: string[] };
  treeFindings(root: unknown): Set<string>;
  enumerateExhaustive(maxLen: number, visit: (html: string) => void, states?: string[]): number[];
  enumerateWithSuffix(states: string[], maxPrefix: number, suffix: string, visit: (html: string) => void): void;
  randomSequence(rnd: () => number, minLen: number, maxLen: number): string;
  randomPrefixed(rnd: () => number, minPrefix: number, maxPrefix: number): string;
  mulberry32(seed: number): () => number;
}
const oracle = (await import(new URL('../scripts/anchor-oracle.mjs', import.meta.url).href)) as Oracle;

const reasons = (html: string): string[] => findUnsafeAnchors(html).map((f) => f.reason);
/** What parse5 builds for `html`, scripting off and on, as finding kinds. */
const tree = (html: string): { off: string[]; on: string[] } => ({
  off: [...oracle.treeFindings(parse(html, { scriptingEnabled: false }))].sort(),
  on: [...oracle.treeFindings(parse(html, { scriptingEnabled: true }))].sort(),
});
const anchor = '<a target=_blank href=x>';

describe('WEB-7d: a select registered inside a template that has closed does not decide the next select', () => {
  // `<template><select></template>` leaves the select registered at template depth 1 (the select died with its template).
  // A second `<select>` at depth 0 must lower that depth: otherwise a `</select>` read inside a template opened in the
  // second select (the tree builder ignores it there) ended the select in the lint, and the `<style>` after it was skipped as
  // raw text although parse5 ignores the start tag inside the select and reads the link after it.
  const repro = `<template><select></template><select><template></select></template><style></select>${anchor}</style>`;
  it('verifier repro: the lint reports UNMODELLED_CONTENT and the anchor (parse5 builds a live a[target], both scripting modes)', () => {
    expect(tree(repro)).toEqual({ off: ['MISSING_REL'], on: ['MISSING_REL'] });
    expect(findUnsafeAnchors(repro)).toEqual([
      { index: 0, reason: 'UNMODELLED_CONTENT' },
      { index: 0, reason: 'MISSING_REL' },
    ]);
  });
  it('variant xmp: input formtarget', () => {
    const html = '<template><select></template><select><template></select></template><xmp></select><input formtarget=o></xmp>';
    expect(tree(html)).toEqual({ off: ['FORM_TARGET'], on: ['FORM_TARGET'] });
    expect(reasons(html)).toEqual(['UNMODELLED_CONTENT', 'FORM_TARGET']);
  });
  it('variant doubled template and title: base target', () => {
    const html = '<template><select></template><template><select></template><select><template></select></template><title></select><base target=_blank></title>';
    expect(tree(html)).toEqual({ off: ['BASE_TARGET'], on: ['BASE_TARGET'] });
    expect(reasons(html)).toEqual(['UNMODELLED_CONTENT', 'BASE_TARGET']);
  });
  it('the stale select can sit deeper than the template that ends it, and a second one inside another template', () => {
    // The select is registered at depth 2, both templates close, then a select opens at depth 0.
    const deep = `<template><template><select></template></template><select><template></select></template><style></select>${anchor}</style>`;
    expect(tree(deep).off).toEqual(['MISSING_REL']);
    expect(reasons(deep)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
    // The second select opens inside a template (depth 1) while the first one is registered at depth 2 and a third at 0.
    const nested = `<template><template><select></template></template><template><select></select></template><select><template></select></template><style></select>${anchor}</style>`;
    expect(tree(nested).off).toEqual(['MISSING_REL']);
    expect(reasons(nested)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
  });
  it('a select that is closed at its own depth is still closed: no extra report, no extra noise', () => {
    expect(findUnsafeAnchors(`<template><select></template><select></select><style>${anchor}</style>`)).toEqual([]);
    expect(findUnsafeAnchors(`<template><select></select></template><select></select><style>${anchor}</style>`)).toEqual([]);
    expect(findUnsafeAnchors(`<select></select><template><select></select></template><style>${anchor}</style>`)).toEqual([]);
  });
  it('a select opened while another is open keeps the lower template depth (a </select> deeper than that is ignored)', () => {
    // Outer select at depth 0; the select in the template (depth 1) must not raise the depth: its `</select>` belongs to the
    // inner select, and the outer one is still open after </template>, so the style start tag is ignored in it.
    const html = `<select><template><select></select></template><style></select>${anchor}</style>`;
    expect(tree(html)).toEqual({ off: ['MISSING_REL'], on: ['MISSING_REL'] });
    expect(reasons(html)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
  });
});

describe('WEB-9: <noscript> content changes the state the continuation runs with in only one scripting reading', () => {
  // With scripting on, the noscript content is text up to `</noscript`, so a `</template>` in it does not close the template
  // and a `<select>` in it opens nothing; with scripting off it is markup. The lint scans the content as markup and then
  // continues after `</noscript>`: it must continue with a state that is safe for both readings. The state after the
  // content (reading 1) is merged with the state before it (reading 2): the larger template depth, the select that stays open
  // at the smaller depth, a `<col>` window and an ignored raw-text element if either has one. A merge that changed anything
  // is reported as UNMODELLED_CONTENT; so the findings after it are asserted, not only that report.
  const repro = `<select><template><noscript></template></noscript></select></template><style></select>${anchor}</style>`;
  /** Every finding kind of either parse5 reading is among the lint's reasons (the lint may report more). */
  const covers = (html: string): void => {
    const t = tree(html);
    const got = reasons(html);
    for (const kind of [...t.off, ...t.on]) expect(got, html).toContain(kind);
  };
  it('verifier repro: parse5 builds a live a[target] with scripting on only; the lint reports UNMODELLED_CONTENT and the anchor', () => {
    expect(tree(repro)).toEqual({ off: [], on: ['MISSING_REL'] });
    expect(findUnsafeAnchors(repro)).toEqual([
      { index: 0, reason: 'UNMODELLED_CONTENT' },
      { index: 0, reason: 'MISSING_REL' },
    ]);
  });
  it('the same with the other hidden payloads (xmp and formtarget, title and base target)', () => {
    const xmp = '<select><template><noscript></template></noscript></select></template><xmp></select><input formtarget=o></xmp>';
    expect(tree(xmp)).toEqual({ off: [], on: ['FORM_TARGET'] });
    expect(reasons(xmp)).toEqual(['UNMODELLED_CONTENT', 'FORM_TARGET']);
    const title = '<select><template><noscript></template></noscript></select></template><title></select><base target=_blank></title>';
    expect(tree(title)).toEqual({ off: [], on: ['BASE_TARGET'] });
    expect(reasons(title)).toEqual(['UNMODELLED_CONTENT', 'BASE_TARGET']);
  });
  it('a noscript that leaves the state as it found it is not reported, and nothing else about it changes', () => {
    expect(findUnsafeAnchors('<select><noscript></noscript></select>')).toEqual([]);
    expect(findUnsafeAnchors('<template><noscript><a href=x>t</a></noscript></template>')).toEqual([]);
    expect(findUnsafeAnchors('<select><template><noscript><select></select></noscript></template></select><style><a target=_blank></style>')).toEqual([]);
    expect(findUnsafeAnchors(`<noscript><template></template></noscript><style>${anchor}</style>`)).toEqual([]);
  });
  it('a noscript whose content changes the state is reported even when nothing raw-text follows', () => {
    expect(findUnsafeAnchors('<select><template><noscript></template></noscript></select></template>')).toEqual([{ index: 0, reason: 'UNMODELLED_CONTENT' }]);
  });
  it('a difference in only the select, only an ignored raw-text element or only the <col> window is reported too', () => {
    expect(findUnsafeAnchors('<select><noscript></select></noscript>')).toEqual([{ index: 0, reason: 'UNMODELLED_CONTENT' }]);
    // Only the second UNMODELLED_CONTENT (link ordinal 1) comes from the merge: the xmp itself was reported at ordinal 0.
    expect(findUnsafeAnchors('<select><xmp><a target=_blank></a><noscript></xmp></noscript>')).toEqual([
      { index: 0, reason: 'UNMODELLED_CONTENT' },
      { index: 0, reason: 'MISSING_REL' },
      { index: 1, reason: 'UNMODELLED_CONTENT' },
    ]);
    // The reverse (the content opens a select the state before it did not have) is a difference too.
    expect(findUnsafeAnchors('<noscript><select></noscript>')).toEqual([{ index: 0, reason: 'UNMODELLED_CONTENT' }]);
    expect(findUnsafeAnchors('<template><noscript><col></noscript></template>')).toEqual([{ index: 0, reason: 'UNMODELLED_CONTENT' }]);
  });
  it('a template depth that the content raised is not trusted for a select that opens after it (the noscript is reported)', () => {
    // Scripting on: the noscript content `<template>` is text, so the `</template>` after the select is stray (clamped at 0)
    // and the `</select>` read in the second template is ignored; the scan that kept the content's depth 1 ended the select there.
    const html = `<noscript><template></noscript><select></template><template></select></template><style></select>${anchor}</style>`;
    expect(tree(html)).toEqual({ off: [], on: ['MISSING_REL'] });
    expect(reasons(html)).toContain('UNMODELLED_CONTENT');
  });
  it('WEB-9b: a <noscript> start tag inside noscript content is reported: each one can be raw text or not on its own', () => {
    // The first noscript is ignored inside the select (markup in both readings); the second one, in the template, is raw text
    // when scripting is on, so its `</template>` is text. The two states before and after the first noscript's content agree.
    const html = `<select><noscript><template><noscript></template></noscript></select></template><style></select>${anchor}</style>`;
    expect(tree(html)).toEqual({ off: [], on: ['MISSING_REL'] });
    expect(reasons(html)).toContain('UNMODELLED_CONTENT');
    expect(findUnsafeAnchors('<noscript><noscript></noscript>')).toEqual([{ index: 0, reason: 'UNMODELLED_CONTENT' }]);
  });
  it('template depth: a </template> in the content does not lower the depth for the continuation', () => {
    // After the noscript the </select> is read at template depth 1 (reading 2), so it does not end the select.
    expect(reasons(`<select><template><noscript></template></noscript></select><style></select>${anchor}</style></template>`)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
  });
  it('select: opened in the content only, the select is open for the continuation', () => {
    const html = `<noscript><select></noscript><style></select>${anchor}</style>`;
    expect(tree(html)).toEqual({ off: ['MISSING_REL'], on: [] });
    expect(findUnsafeAnchors(html)).toEqual([
      { index: 0, reason: 'UNMODELLED_CONTENT' },
      { index: 0, reason: 'MISSING_REL' },
    ]);
    covers(html);
  });
  it('select: closed in the content only, the select is still open for the continuation (a </select> in text ends nothing)', () => {
    const html = `<select><noscript></select></noscript><style></select>${anchor}</style>`;
    expect(findUnsafeAnchors(html)).toEqual([
      { index: 0, reason: 'UNMODELLED_CONTENT' },
      { index: 0, reason: 'MISSING_REL' },
    ]);
    covers(html);
  });
  it('select: reopened deeper in the content, the shallower depth of the select before it wins', () => {
    const html = `<select><noscript></select><template><select></noscript></select><style>${anchor}</style>`;
    expect(reasons(html)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
    covers(html);
  });
  it('ignored raw-text element: ended in the content only, it still blocks the </select> of the continuation', () => {
    // Reading 2: the `</xmp>` in the noscript content is text, so the xmp that the select ignored is still open.
    const html = `<select><xmp><noscript></xmp></noscript></select><style>${anchor}</style>`;
    expect(reasons(html)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
    covers(html);
  });
  it('ignored raw-text element: started in the content only, it blocks the </select> of the continuation', () => {
    const html = `<select><noscript><xmp></noscript></select><style>${anchor}</style>`;
    expect(reasons(html)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
    covers(html);
  });
  it('<col> in a template: cleared in the content only, the window is still open for the continuation', () => {
    const html = `<template><col><noscript></template></noscript><style>${anchor}</style>`;
    expect(reasons(html)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
    covers(html);
  });
  it('<col> in a template: set in the content only, the window is open for the continuation', () => {
    const html = `<template><noscript><col></noscript><style>${anchor}</style>`;
    expect(reasons(html)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
    covers(html);
  });
});

describe('structured state sequences against parse5 (scripting off and on): bounded form of scripts/differential-fuzz.mjs --check states', () => {
  const check = (html: string, holes: string[]): void => {
    const r = oracle.compare(html, findUnsafeAnchors, parse);
    if (r.missing.length > 0 && holes.length < 5) holes.push(`${html} -> ${r.missing.join(',')}`);
  };
  it('every sequence of up to 4 tokens over the 21 state tokens and one hidden anchor has no hole', () => {
    const holes: string[] = [];
    const counts = oracle.enumerateExhaustive(4, (html) => check(html, holes));
    expect(counts).toEqual([0, 1, 43, 1387, 39775]);
    expect(holes).toEqual([]);
  });
  it('every sequence of up to 7 select, template and noscript tags before a raw-text opener, </select> and a hidden payload has no hole', () => {
    // The 2026-12-09 holes are 7 container tokens (the repros are exactly 7), then the raw-text opener the tree builder may
    // ignore, a `</select>` that ends the select, and the payload that the opener's text reading would hide.
    const prefixes = ['<select>', '</select>', '<template>', '</template>', '<noscript>', '</noscript>'];
    const holes: string[] = [];
    let n = 0;
    for (const [suffix, maxPrefix] of [[`<style></select>${anchor}</style>`, 7], ['<xmp></select><input formtarget=o></xmp>', 5], ['<title></select><base target=_blank></title>', 5]] as const) {
      oracle.enumerateWithSuffix(prefixes, maxPrefix, suffix, (html) => {
        n++;
        check(html, holes);
      });
    }
    expect(n).toBe(335923 + 2 * 9331);
    expect(holes).toEqual([]);
  });
  it('20 000 seeded random container prefixes of 8 to 12 tags before a raw-text opener, </select> and a hidden payload have no hole', () => {
    const rnd = oracle.mulberry32(11);
    const holes: string[] = [];
    for (let i = 0; i < 20_000; i++) check(oracle.randomPrefixed(rnd, 8, 12), holes);
    expect(holes).toEqual([]);
  });
  it('20 000 seeded random sequences of 7 to 16 tokens have no hole, and the generator is deterministic', () => {
    const run = (): string[] => {
      const rnd = oracle.mulberry32(7);
      return Array.from({ length: 20_000 }, () => oracle.randomSequence(rnd, 7, 16));
    };
    const inputs = run();
    expect(run()).toEqual(inputs);
    expect(new Set(inputs).size).toBeGreaterThan(19_000);
    const holes: string[] = [];
    for (const html of inputs) check(html, holes);
    expect(holes).toEqual([]);
  });
});
