/**
 * Re-verification (2026-12-03), WS-5 follow-up: two more ways past the anchor lint.
 *
 * A submit button's `formtarget` overrides its form's `target`, so `<form><button formtarget="_blank">`
 * submits into a new browsing context. The submission takes `rel` from the button's form owner, which
 * a `form` attribute can point anywhere, so every such `formtarget` is reported (`FORM_TARGET`) for a
 * check by hand. A `<meta name="referrer">` sets the whole document's policy; any value but
 * `no-referrer` (or its legacy spelling `never`) lets requests carry the page URL as `Referer`.
 */
import { describe, expect, it } from 'vitest';
import { findUnsafeAnchors } from './web.js';

describe('findUnsafeAnchors: formtarget on button and input', () => {
  it('reports a formtarget that can open a new browsing context, whatever the form rel', () => {
    expect(findUnsafeAnchors('<form rel="noopener noreferrer" action="/f"><button formtarget="_blank">go</button></form>')).toEqual([
      { index: 1, reason: 'FORM_TARGET' },
    ]);
    expect(findUnsafeAnchors('<input type="submit" formtarget="w">')).toEqual([{ index: 0, reason: 'FORM_TARGET' }]);
    expect(findUnsafeAnchors('<INPUT TYPE=image FORMTARGET=_BLANK>')).toEqual([{ index: 0, reason: 'FORM_TARGET' }]);
    expect(findUnsafeAnchors('<button formtarget="&#95;self">')).toEqual([{ index: 0, reason: 'FORM_TARGET' }]);
  });
  it('same-context keywords, a missing formtarget and other elements give no finding', () => {
    for (const t of ['', '_self', '_TOP', '_parent']) expect(findUnsafeAnchors(`<form><button formtarget="${t}">b</button></form>`), t).toEqual([]);
    expect(findUnsafeAnchors('<form><button type="submit">b</button><input type="submit"></form>')).toEqual([]);
    expect(findUnsafeAnchors('<div formtarget="_blank"></div>')).toEqual([]);
  });
});

describe('findUnsafeAnchors: <meta name="referrer">', () => {
  it('reports a document policy other than no-referrer', () => {
    for (const content of ['unsafe-url', 'Origin', 'always', 'strict-origin-when-cross-origin', 'bogus'])
      expect(findUnsafeAnchors(`<meta name="referrer" content="${content}">`), content).toEqual([{ index: 0, reason: 'REFERRER_POLICY' }]);
    expect(findUnsafeAnchors('<META NAME=REFERRER CONTENT=origin><a href="/">x</a>')).toEqual([{ index: 0, reason: 'REFERRER_POLICY' }]);
    expect(findUnsafeAnchors('<meta name="referrer" content="no-referrer"><meta name="referrer" content="unsafe-url">')).toEqual([
      { index: 0, reason: 'REFERRER_POLICY' },
    ]);
  });
  it('no-referrer, never, an empty or missing content and other meta names give no finding', () => {
    for (const html of [
      '<meta name="referrer" content="no-referrer">',
      '<meta name="referrer" content="NEVER">',
      '<meta name="referrer" content="">',
      '<meta name="referrer">',
      '<meta name="description" content="unsafe-url">',
      '<meta name="referrer" content="no-referrer" content="unsafe-url">',
    ])
      expect(findUnsafeAnchors(html), html).toEqual([]);
  });
});

describe('findUnsafeAnchors: a character reference in a meta name fails closed', () => {
  it('the parser decodes the name, so any meta name holding & is treated as referrer', () => {
    for (const name of ['&#114;eferrer', '&#x52;EFERRER', 'refe&#x72;rer', '&amp;'])
      expect(findUnsafeAnchors(`<meta name="${name}" content="unsafe-url">`), name).toEqual([{ index: 0, reason: 'REFERRER_POLICY' }]);
    expect(findUnsafeAnchors('<meta name="&#114;eferrer" content="no-referrer">')).toEqual([]);
    expect(findUnsafeAnchors('<meta name="&#114;eferrer" content="">')).toEqual([]);
  });
});

