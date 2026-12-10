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
  // reading applies, so it reports it and scans the content as markup (the reading in which it is markup is covered; a specific
  // finding after UNMODELLED_CONTENT is not guaranteed under the text reading).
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
  // Review finding 2026-12-09: inside a <template> opened in a <select> the tree builder ignores `</select>` ("in
  // template" mode), so the select is still open after `</template>`. A `</select>` read while such a template is open
  // must not end the select.
  for (const tag of ['style', 'title', 'xmp', 'iframe', 'noembed', 'noframes']) {
    it(`<select><template></select></template><${tag}>: a </select> inside the template does not close the select`, () => {
      const reasons = findUnsafeAnchors(`<select><template></select></template><${tag}></select>${anchor}</${tag}>`).map((f) => f.reason);
      expect(reasons).toContain('UNMODELLED_CONTENT');
      expect(reasons).toContain('MISSING_REL');
    });
  }
  it('a select inside the template does not end the outer select', () => {
    // Inner select opened and closed inside the template: the outer one is still open after </template>.
    expect(findUnsafeAnchors(`<select><template><select></select></template><style></select>${anchor}</style>`).map((f) => f.reason)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
    // Two templates deep, each with a stray </select>.
    expect(findUnsafeAnchors(`<select><template></select><template></select></template></select></template><title></select>${anchor}</title>`).map((f) => f.reason)).toEqual(['UNMODELLED_CONTENT', 'MISSING_REL']);
    // A template left open inside the select: raw text there is real in every reading, so the report is only noise.
    expect(findUnsafeAnchors(`<select><template></select><style></select>${anchor}</style>`).map((f) => f.reason)).toContain('UNMODELLED_CONTENT');
  });
  it('a </select> at the template depth of its <select> still closes it (no extra noise)', () => {
    expect(findUnsafeAnchors(`<select><template></template></select><style>${anchor}</style>`)).toEqual([]);
    expect(findUnsafeAnchors(`<select><template><select></select></template></select><title>${anchor}</title>`)).toEqual([]);
    expect(findUnsafeAnchors(`<template><select></select><style>${anchor}</style></template>`)).toEqual([]);
    expect(findUnsafeAnchors(`<template></select></template><style>${anchor}</style>`)).toEqual([]);
  });
  // Review finding 2026-12-09: under the reading where <style> is raw text, `</select>` inside it is text, so the select
  // is still open and the following <title> is ignored too. The lint reports UNMODELLED_CONTENT either way; ending the
  // select at a `</select>` read inside the ignored element hid the anchor from the specific findings.
  it('a </select> inside an ignored raw-text start tag does not end the select for the next raw-text tag', () => {
    const reasons = findUnsafeAnchors('<select><style></select><title></style><a target=_blank></title>').map((f) => f.reason);
    expect(reasons).toContain('UNMODELLED_CONTENT');
    expect(reasons).toContain('MISSING_REL');
    // Once the ignored element's own end tag is read the select can end again.
    expect(findUnsafeAnchors(`<select><style></style></select><title>${anchor}</title>`)).toEqual([{ index: 0, reason: 'UNMODELLED_CONTENT' }]);
    expect(findUnsafeAnchors(`<select><style></style></select><title></style>${anchor}</title>`)).toEqual([{ index: 0, reason: 'UNMODELLED_CONTENT' }]);
  });
  it('the outermost ignored raw-text element decides: a nested one ending first does not end the select', () => {
    const reasons = findUnsafeAnchors('<select><style><title></title></select><xmp></style><a target=_blank></xmp>').map((f) => f.reason);
    expect(reasons).toContain('UNMODELLED_CONTENT');
    expect(reasons).toContain('MISSING_REL');
  });
  it('the ignored raw-text region is only for the select reading, not for a <col> in a template', () => {
    // Every engine ignores the <style> after <col> in a template, and its select and </select> too: nothing is live.
    // The <style> is not a second reading, so a </select> read after it still ends the select (the </template> then
    // ends the flag and the <title> is raw text).
    expect(findUnsafeAnchors(`<template><col><style><select></select></template><title>${anchor}</title>`)).toEqual([{ index: 0, reason: 'UNMODELLED_CONTENT' }]);
  });
  it('a second <select> start tag in a select does not open another level: one </select> ends it', () => {
    // The tree builder treats the second start tag as an end tag, so the raw-text reading below is the only one.
    expect(findUnsafeAnchors(`<select><select></select><style>${anchor}</style>`)).toEqual([]);
    expect(findUnsafeAnchors(`${'<select>'.repeat(100_000)}</select><style>${anchor}</style>`)).toEqual([]);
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
  // The flag follows the open-template count, so an inner template that closes must not clear it, and a stray </template>
  // must not leave a negative count behind. Both inputs give a live input[formtarget] in Chromium 158 (DOMParser,
  // checked 2026-12-09; the second one in the template content of the second template).
  it('an inner </template> does not clear the flag while the outer template is open', () => {
    const reasons = findUnsafeAnchors('<template><col><template></template><style><template><input formtarget=o</style>').map((f) => f.reason);
    expect(reasons).toContain('UNMODELLED_CONTENT');
    expect(reasons).toContain('FORM_TARGET');
  });
  it('a stray </template> before the first template does not make the open-template count negative', () => {
    const reasons = findUnsafeAnchors('</template><template><col><style><template><input formtarget=o</style>').map((f) => f.reason);
    expect(reasons).toContain('UNMODELLED_CONTENT');
    expect(reasons).toContain('FORM_TARGET');
    // Several stray end tags: the count stays at zero, so the template that follows is still counted as open.
    const many = findUnsafeAnchors(`${'</template>'.repeat(5)}<template><col><style><template><input formtarget=o</style>`).map((f) => f.reason);
    expect(many).toContain('UNMODELLED_CONTENT');
    expect(many).toContain('FORM_TARGET');
  });
  it('one report per link ordinal, and a hostile 1 MiB run of them stays fast', () => {
    const hostile = `<template>${'<col><style></style><script></script><xmp></xmp>'.repeat(20_000)}`;
    const t0 = Date.now();
    const out = findUnsafeAnchors(hostile);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(out.filter((f) => f.reason === 'UNMODELLED_CONTENT')).toHaveLength(1);
  });
});
