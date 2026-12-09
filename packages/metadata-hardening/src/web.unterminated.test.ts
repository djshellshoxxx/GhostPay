/**
 * WS-4: when the input ends inside a comment, declaration, raw-text or RCDATA element, or after
 * `<plaintext>`, the lint stops reading markup. It must say so (`UNMODELLED_CONTENT`, fail closed)
 * instead of returning "no findings" for a page it did not finish reading.
 */
import { describe, expect, it } from 'vitest';
import { findUnsafeAnchors } from './web.js';

const SENTINEL0 = [{ index: 0, reason: 'UNMODELLED_CONTENT' }];

describe('WS-4 findUnsafeAnchors: an unterminated construct is reported, never "no findings"', () => {
  it('input that ends inside raw text, RCDATA, a comment or after <plaintext> gives UNMODELLED_CONTENT', () => {
    for (const open of ['<script>', '<style>', '<textarea>', '<title>', '<xmp>', '<iframe>', '<noembed>', '<noframes>', '<!--', '<plaintext>', '<SCRIPT type="module">', '<noscript><!--']) {
      expect(findUnsafeAnchors(`${open}x<a target=_blank href=x>`), open).toEqual(SENTINEL0);
    }
    expect(findUnsafeAnchors('<plaintext>')).toEqual(SENTINEL0);
  });

  it('the sentinel comes last and carries the ordinal of the next link', () => {
    expect(findUnsafeAnchors('<a target=_blank href=/1>1</a><a href=/2>2</a><style>x<a target=_blank>')).toEqual([
      { index: 0, reason: 'MISSING_REL' },
      { index: 2, reason: 'UNMODELLED_CONTENT' },
    ]);
  });

  it('a raw-text end tag that never closes leaves the element unterminated', () => {
    expect(findUnsafeAnchors('<script>x</script')).toEqual(SENTINEL0);
    expect(findUnsafeAnchors('<title>x</title id="<a target=_blank>')).toEqual(SENTINEL0);
  });

  it('an unterminated declaration, processing instruction or bogus comment is reported', () => {
    for (const s of ['<!doctype html', '<?xml x', '</ x', '<![CDATA[ x']) expect(findUnsafeAnchors(s), s).toEqual(SENTINEL0);
  });

  it('unterminated CDATA in foreign content is reported once', () => {
    expect(findUnsafeAnchors('<svg><![CDATA[ x<a target=_blank href=x>')).toEqual(SENTINEL0);
  });

  it('end of input inside a tag still drops that tag silently, as an HTML parser does', () => {
    expect(findUnsafeAnchors('<a target="_blank"')).toEqual([]);
    expect(findUnsafeAnchors('<p title="x<a target=_blank href=x>')).toEqual([]);
  });

  it('a page whose constructs all close, with an inline SVG icon and nothing risky after it, gives no sentinel', () => {
    const page = [
      '<!doctype html><html><head><title>t</title><style>a{}</style><script>var a = 1 < 2;</script></head><body>',
      '<!-- c --><textarea>x</textarea><noscript><p>n</p></noscript>',
      '<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>',
      '<a href="/" target="_blank" rel="noopener noreferrer">x</a></body></html>',
    ].join('');
    expect(findUnsafeAnchors(page)).toEqual([]);
  });
});
