/**
 * WS-5: two more ways a page can hand its URL or `window.opener` to another site.
 *
 * Chromium 158 (probed): a form submitted to a named target opens a new window whose `opener` is
 * set, and `rel="noopener"` / `rel="noreferrer"` on the form remove the opener and the `Referer`
 * exactly as on `<a>`. A `referrerpolicy` attribute overrides the document policy for that request:
 * on a page with `<meta name="referrer" content="no-referrer">`, `<img referrerpolicy="unsafe-url">`
 * (also `<script>`, `<link>`, `<iframe>`, `<a>`) still sends the full URL, path and query included,
 * as `Referer`. The keyword is ASCII case-insensitive (`NO-REFERRER` is honoured); a value with a
 * stray space is invalid and falls back to the document policy.
 */
import { describe, expect, it } from 'vitest';
import { findUnsafeAnchors } from './web.js';

describe('WS-5 findUnsafeAnchors: <form target> follows the <a> rules', () => {
  it('a form whose target can open a new browsing context needs rel noreferrer and noopener', () => {
    expect(findUnsafeAnchors('<form target="_blank" action="/x"></form>')).toEqual([{ index: 0, reason: 'MISSING_REL' }]);
    expect(findUnsafeAnchors('<form target="w" rel="noopener" action="/x"></form>')).toEqual([{ index: 0, reason: 'MISSING_NOREFERRER' }]);
    expect(findUnsafeAnchors('<FORM TARGET=_BLANK REL=noreferrer></FORM>')).toEqual([{ index: 0, reason: 'MISSING_NOOPENER' }]);
    expect(findUnsafeAnchors('<form target="&#95;self"></form>')).toEqual([{ index: 0, reason: 'MISSING_REL' }]);
    expect(findUnsafeAnchors('<form target="_blank" rel="noreferrer noopener"></form>')).toEqual([]);
  });

  it('same-context targets and forms without a target give no finding', () => {
    for (const t of ['', '_self', '_TOP', '_parent']) expect(findUnsafeAnchors(`<form target="${t}"></form>`), t).toEqual([]);
    expect(findUnsafeAnchors('<form action="/x"><input name="a"></form>')).toEqual([]);
  });

  it('a form takes a place in the link ordinal, in source order with <a> and <area>', () => {
    expect(findUnsafeAnchors('<a href="/1">1</a><form target="_blank"></form><map><area href="/2" target="_blank"></map>')).toEqual([
      { index: 1, reason: 'MISSING_REL' },
      { index: 2, reason: 'MISSING_REL' },
    ]);
  });
});

describe('WS-5 findUnsafeAnchors: a referrerpolicy other than no-referrer', () => {
  it('flags any element whose referrerpolicy is not exactly no-referrer', () => {
    for (const el of [
      '<img src="/i" referrerpolicy="unsafe-url">',
      '<script src="/s" referrerpolicy="origin"></script>',
      '<link rel="stylesheet" href="/c" referrerpolicy="same-origin">',
      '<iframe src="/f" referrerpolicy=""></iframe>',
      '<img referrerpolicy>',
      '<img referrerpolicy="no-referrer ">',
      '<img referrerpolicy="no-referrer-when-downgrade">',
      '<img referrerpolicy="no&#45;referrer">',
      '<video referrerpolicy="strict-origin"></video>',
    ]) {
      expect(findUnsafeAnchors(el), el).toEqual([{ index: 0, reason: 'REFERRER_POLICY' }]);
    }
  });

  it('accepts no-referrer in any ASCII case, and elements without the attribute', () => {
    expect(findUnsafeAnchors('<img src="/i" referrerpolicy="NO-REFERRER"><a href="/" referrerpolicy=no-referrer>x</a><img src="/j">')).toEqual([]);
  });

  it('on a link the finding carries its own ordinal, elsewhere the next one, and it precedes the rel finding', () => {
    expect(findUnsafeAnchors('<a href="/1">1</a><img referrerpolicy="origin"><a href="/2" target="_blank" referrerpolicy="unsafe-url">2</a>')).toEqual([
      { index: 1, reason: 'REFERRER_POLICY' },
      { index: 1, reason: 'REFERRER_POLICY' },
      { index: 1, reason: 'MISSING_REL' },
    ]);
  });

  it('the first duplicate attribute wins; end tags, comments and raw text hold no element', () => {
    expect(findUnsafeAnchors('<img referrerpolicy="no-referrer" referrerpolicy="unsafe-url">')).toEqual([]);
    expect(findUnsafeAnchors('<img referrerpolicy="unsafe-url" referrerpolicy="no-referrer">')).toEqual([{ index: 0, reason: 'REFERRER_POLICY' }]);
    expect(findUnsafeAnchors('</img referrerpolicy="unsafe-url"><!-- <img referrerpolicy="unsafe-url"> --><script>"<img referrerpolicy=unsafe-url>"</script>')).toEqual([]);
  });

  it('a srcdoc iframe in foreign content with a referrerpolicy gives one UNMODELLED_CONTENT, not two', () => {
    expect(findUnsafeAnchors('<svg><iframe srcdoc="x" referrerpolicy="origin"></iframe></svg>')).toEqual([
      { index: 0, reason: 'UNMODELLED_CONTENT' },
      { index: 0, reason: 'REFERRER_POLICY' },
    ]);
  });
});
