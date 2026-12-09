/**
 * Regression tests for `findUnsafeAnchors` (2026-12-09 recovery qualification of PR #813, lane G): raw-text and
 * `script` start tags that the tree builder ignores in some insertion modes, so the markup after them is read.
 * Each test below failed on `d9dd04289`, the donor-equivalent recovery commit, and passes after its fix. Findings and
 * evidence: "Recovery qualification" in docs/audit-20261203.md.
 */
import { describe, expect, it } from 'vitest';
import { findUnsafeAnchors } from './web.js';

describe('WEB-7: a raw-text start tag inside an open <select> is not trusted as raw text', () => {
  // The HTML tree builder before the 2025 "customizable select" change ignores these start tags inside <select>
  // (reference parser: parse5 8.0.1), so the tokenizer stays in the data state and `</select><a ...>` is a live
  // anchor. Chromium 158, Firefox 157 and WebKit 27.2 now read the same text as raw text. The lint cannot know which
  // reading applies, so it reports it and scans the content as markup (both readings covered).
  const anchor = '<a href="https://x.example/" target="_blank">go</a>';
  for (const tag of ['style', 'title', 'xmp', 'iframe', 'noembed', 'noframes']) {
    it(`<select><${tag}> ... </select><a target=_blank>: UNMODELLED_CONTENT and the anchor itself`, () => {
      const reasons = findUnsafeAnchors(`<select><${tag}></select>${anchor}<${tag}></${tag}>`).map((f) => f.reason);
      expect(reasons).toContain('UNMODELLED_CONTENT');
      expect(reasons).toContain('MISSING_REL');
    });
  }
  it('hides no other finding kind either (base, formtarget, referrerpolicy, meta referrer)', () => {
    for (const hidden of ['<base target="_blank">', '<input formtarget="x">', '<img referrerpolicy="unsafe-url">', '<meta name="referrer" content="always">']) {
      const reasons = findUnsafeAnchors(`<table><select><xmp></select>${hidden}<xmp></xmp>`).map((f) => f.reason);
      expect(reasons, hidden).toContain('UNMODELLED_CONTENT');
      expect(reasons.length, hidden).toBeGreaterThanOrEqual(2);
    }
  });
  it('is scoped to an open select: outside it, or after </select>, the raw-text reading is unchanged', () => {
    expect(findUnsafeAnchors(`<xmp></select>${anchor}</xmp>`)).toEqual([]);
    expect(findUnsafeAnchors(`<select><option>a</option></select><xmp>${anchor}</xmp>`)).toEqual([]);
    expect(findUnsafeAnchors(`<select></SELECT ><style>${anchor}</style>`)).toEqual([]);
  });
  it('script, textarea and noscript inside a select keep their existing handling (both readings agree)', () => {
    expect(findUnsafeAnchors(`<select><script>var a = 1;</script></select>${anchor.replace('_blank', '_self')}`)).toEqual([]);
    expect(findUnsafeAnchors(`<select><textarea>${anchor}</textarea></select>`)).toEqual([]);
    expect(findUnsafeAnchors(`<select><noscript></select>${anchor}<noscript></noscript>`).map((f) => f.reason)).toContain('MISSING_REL');
  });
  it('one report per link ordinal, and a hostile 1 MiB run of them stays fast', () => {
    const hostile = `<select>${'<xmp></xmp><style></style><title></title>'.repeat(25_000)}`;
    const t0 = Date.now();
    const out = findUnsafeAnchors(hostile);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(out.filter((f) => f.reason === 'UNMODELLED_CONTENT')).toHaveLength(1);
  });
});

describe('WEB-8: a raw-text or script start tag right after <col> inside a <template> is ignored by every engine', () => {
  // "In column group" with a <template> as the current node ignores every start tag but <col> and <template>
  // (checked 2026-12-09 with DOMParser in Chromium 158.0.8127.88, Firefox 157.0 and WebKit 27.2, and parse5 8.0.1):
  // <style> or <script> there is not raw text, so `<input formtarget=o</style>` after it is a live element of the
  // template content (inert until the template is cloned). The lint cannot see that, so it reports it and scans the
  // content as markup.
  for (const tag of ['style', 'script', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'textarea']) {
    it(`<template><col><${tag}><template><input formtarget=o</${tag}>: UNMODELLED_CONTENT and FORM_TARGET`, () => {
      const reasons = findUnsafeAnchors(`<template><col><${tag}><template><input formtarget=o</${tag}>`).map((f) => f.reason);
      expect(reasons).toContain('UNMODELLED_CONTENT');
      expect(reasons).toContain('FORM_TARGET');
    });
  }
  it('is scoped to an open template: after </template>, or in a table, the raw-text reading is unchanged', () => {
    expect(findUnsafeAnchors('<template><col></template><style><a target=_blank></style>')).toEqual([]);
    expect(findUnsafeAnchors('<table><colgroup><col><style><a target=_blank></style></colgroup></table>')).toEqual([]);
    expect(findUnsafeAnchors('<template><tr><td><style><a target=_blank></style></td></tr></template>')).toEqual([]);
  });
  it('one report per link ordinal, and a hostile 1 MiB run of them stays fast', () => {
    const hostile = `<template>${'<col><style></style><script></script><xmp></xmp>'.repeat(20_000)}`;
    const t0 = Date.now();
    const out = findUnsafeAnchors(hostile);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(out.filter((f) => f.reason === 'UNMODELLED_CONTENT')).toHaveLength(1);
  });
});
