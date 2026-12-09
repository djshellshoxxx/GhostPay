import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js';
import { MetadataHardeningError } from './errors.js';
import { asciiLower, fail, isLoopbackHost, requireArray, requireBytes } from './validate.js';

/** Result of an anchor audit. */
export interface UnsafeAnchor {
  readonly index: number;
  /**
   * `UNMODELLED_CONTENT`: after an `<svg>`/`<math>` the markup holds a comment, CDATA section,
   * `noscript` or raw-text element, where the HTML and foreign-content readings differ and an
   * anchor could be hidden from this lint; or the input ends inside a comment, declaration,
   * raw-text or RCDATA element, or after `<plaintext>`, so the rest was not read as markup; or a
   * `style`, `title`, `xmp`, `iframe`, `noembed` or `noframes` start tag stands between `<select>` and
   * `</select>`, where older tree builders ignore it and read its content as markup but current browsers
   * read it as text; or a raw-text or `script` start tag follows a `<col>` inside an open `<template>`, where
   * every engine ignores it and reads its content as markup (inert until the template is cloned). Treat it
   * as a failure to review by hand (fail closed).
   *
   * `BASE_TARGET`: a `<base>` with a `target` other than empty, `_self`, `_top` or `_parent`: it
   * makes every link without its own `target` open a new browsing context, without `rel`.
   *
   * `REFERRER_POLICY`: an element whose `referrerpolicy` is anything but `no-referrer` (ASCII
   * case-insensitive). It overrides the document policy for that request, so even a page with
   * `<meta name="referrer" content="no-referrer">` can send its full URL (path and query) as `Referer`.
   * Also a `<meta name="referrer">` whose non-empty `content` is anything but `no-referrer` or its
   * legacy spelling `never`: it sets the policy of the whole document (the last such tag wins).
   *
   * `FORM_TARGET`: a `<button>` or `<input>` whose `formtarget` can open a new browsing context. It
   * overrides its form's `target`; the submission takes `rel` from the button's form owner, which a
   * `form` attribute can point at any form, so check that form's `rel` by hand.
   */
  readonly reason:
    | 'MISSING_REL'
    | 'MISSING_NOREFERRER'
    | 'MISSING_NOOPENER'
    | 'UNMODELLED_CONTENT'
    | 'BASE_TARGET'
    | 'REFERRER_POLICY'
    | 'FORM_TARGET';
}

/** Largest markup string {@link findUnsafeAnchors} accepts (UTF-16 units): a built page, not a crawl. */
export const MAX_MARKUP_LENGTH = 4 * 1024 * 1024;

/** HTML "ASCII whitespace": TAB, LF, FF, CR, SPACE. */
function isHtmlSpace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

interface AnchorAttrs {
  target?: string;
  rel?: string;
  /** Any tag: overrides the document referrer policy for the request that tag makes. */
  referrerpolicy?: string;
  /** `<button>`/`<input>`: overrides the form's `target` for a submission. */
  formtarget?: string;
  /** `<meta>`: `name="referrer"` with a `content` sets the document referrer policy. */
  name?: string;
  content?: string;
  /** Any tag: an `iframe` `srcdoc` holds a whole (entity-encoded) document this lint cannot read. */
  srcdoc?: boolean;
}

/**
 * Reads the attributes of one start tag whose name ended at `pos`, following the HTML tokeniser
 * rules that matter here: quoted values may contain `>`, unquoted values end at whitespace or `>`,
 * the first duplicate attribute wins. Single forward pass.
 *
 * @returns Index just after the closing `>`, or -1 when the input ends inside the tag (an HTML
 * parser drops such a tag, so nothing after it is a tag either).
 */
function readAnchorAttrs(s: string, start: number, out: AnchorAttrs): number {
  const n = s.length;
  let pos = start;
  for (;;) {
    while (pos < n && (isHtmlSpace(s.charCodeAt(pos)) || s.charCodeAt(pos) === 0x2f)) pos++;
    if (pos >= n) return -1;
    if (s.charCodeAt(pos) === 0x3e) return pos + 1;
    const nameStart = pos++; // a leading "=" is part of the name, as in HTML
    while (pos < n) {
      const c = s.charCodeAt(pos);
      if (isHtmlSpace(c) || c === 0x2f || c === 0x3e || c === 0x3d) break;
      pos++;
    }
    const name = asciiLower(s.slice(nameStart, pos));
    while (pos < n && isHtmlSpace(s.charCodeAt(pos))) pos++;
    let value = '';
    if (pos < n && s.charCodeAt(pos) === 0x3d) {
      pos++;
      while (pos < n && isHtmlSpace(s.charCodeAt(pos))) pos++;
      if (pos >= n) return -1;
      const q = s[pos];
      if (q === '"' || q === "'") {
        const close = s.indexOf(q, pos + 1);
        if (close === -1) return -1;
        value = s.slice(pos + 1, close);
        pos = close + 1;
      } else if (s.charCodeAt(pos) !== 0x3e) {
        const vs = pos;
        while (pos < n && !isHtmlSpace(s.charCodeAt(pos)) && s.charCodeAt(pos) !== 0x3e) pos++;
        value = s.slice(vs, pos);
      }
    }
    if (name === 'target' && out.target === undefined) out.target = value;
    else if (name === 'rel' && out.rel === undefined) out.rel = value;
    else if (name === 'referrerpolicy' && out.referrerpolicy === undefined) out.referrerpolicy = value;
    else if (name === 'formtarget' && out.formtarget === undefined) out.formtarget = value;
    else if (name === 'name' && out.name === undefined) out.name = value;
    else if (name === 'content' && out.content === undefined) out.content = value;
    else if (name === 'srcdoc') out.srcdoc = true;
  }
}

/** Elements whose content is text, not markup: nothing inside them is a tag. */
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);

function isAsciiLetter(c: number): boolean {
  return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

/** Index just after the end of a comment, declaration or bogus comment starting at `lt` (`<!` or `<?`); -1 when unterminated. */
function skipNonTag(s: string, lt: number): number {
  if (s.startsWith('<!--', lt)) {
    const body = lt + 4;
    if (s.charCodeAt(body) === 0x3e) return body + 1; // "<!-->"
    if (s.startsWith('->', body)) return body + 2; // "<!--->"
    for (let i = s.indexOf('--', body); i !== -1; i = s.indexOf('--', i + 1)) {
      if (s.charCodeAt(i + 2) === 0x3e) return i + 3; // "-->"
      if (s.charCodeAt(i + 2) === 0x21 && s.charCodeAt(i + 3) === 0x3e) return i + 4; // "--!>"
    }
    return -1;
  }
  const gt = s.indexOf('>', lt + 2);
  return gt === -1 ? -1 : gt + 1;
}

/** Index just after the end tag `</name` of a raw-text element, searching from `from` (ASCII case-insensitive); -1 when absent. */
function skipRawText(s: string, from: number, name: string): number {
  const at = findEndTag(s, from, name);
  return at === -1 ? -1 : readAnchorAttrs(s, at + 2 + name.length, {}); // end index of the end tag, -1 when unterminated
}

/** Index of the `<` of the first appropriate end tag `</name` at or after `from` (ASCII case-insensitive); -1 when absent. */
function findEndTag(s: string, from: number, name: string): number {
  for (let i = s.indexOf('</', from); i !== -1; i = s.indexOf('</', i + 2)) {
    const nameEnd = i + 2 + name.length;
    if (asciiLower(s.slice(i + 2, nameEnd)) !== name) continue;
    const after = s.charCodeAt(nameEnd);
    if (isHtmlSpace(after) || after === 0x2f || after === 0x3e) return i;
  }
  return -1;
}

/**
 * MH-WEB-1 R3: finds `<a>`, `<area>` and `<form>` tags whose `target` can open a new browsing
 * context (`_blank` or any name; only empty, `_self`, `_top` and `_parent` are exempt) without `rel`
 * containing `noreferrer` and `noopener`, `<base target>` that would give every link a new browsing
 * context, a `<button>`/`<input>` `formtarget` that can open one, any element with a
 * `referrerpolicy` other than `no-referrer`, and a `<meta name="referrer">` that sets another policy.
 *
 * @remarks A forward tokeniser over HTML text, linear in its length: a lint aid, not an HTML
 * parser. It follows the HTML tokeniser where that decides what is a tag: comments, declarations
 * and bogus comments are skipped, the content of `script`, `style`, `textarea`, `title`, `xmp`,
 * `iframe`, `noembed` and `noframes` is text, `plaintext` ends the scan, and every other tag's
 * attributes are read (so `<div title="<a target=_blank>">` holds no anchor). Input that ends
 * inside a comment, declaration, bogus comment, raw-text or RCDATA element, or after `<plaintext>`
 * gives a final `UNMODELLED_CONTENT` (the rest was not read as markup: fail closed, never "no
 * findings"); input that ends inside a tag drops that tag silently, as an HTML parser does. `index` is the
 * ordinal of the link among `<a>`, `<area>` and `<form>` start tags in SOURCE order (a `BASE_TARGET`,
 * `UNMODELLED_CONTENT`, `FORM_TARGET` or `REFERRER_POLICY` finding carries the ordinal of the next link, which for a
 * `referrerpolicy` on a link is that link itself, listed before its `rel` finding); it can differ from
 * `querySelectorAll('a, area, form')` order where the tree builder moves, clones or drops tags (table
 * foster parenting, the adoption agency, a nested `<form>`), so use it to locate a tag in the source,
 * not in the DOM.
 * `<noscript>` content is scanned as markup (scripting off) and the text after its end tag as
 * well (scripting on); the text after it is scanned with the state before the content (the scripting-on reading, where the
 * content is text) merged into the state after it: the larger template depth, a select that is open in either, a `<col>`
 * window or an ignored raw-text element of either. When the two states differ the result holds `UNMODELLED_CONTENT`.
 * Once any `<svg>`/`<math>` start tag has been seen (including inside
 * `<noscript>`), every later comment, CDATA section, `noscript` or raw-text element is reported as
 * `UNMODELLED_CONTENT` instead of being trusted (fail closed): foreign content, breakout and HTML
 * integration points are not modelled, so a page with an inline SVG and a later `<script>` or
 * comment needs a manual check. Also `UNMODELLED_CONTENT`: a `style`, `title`, `xmp`, `iframe`, `noembed` or `noframes`
 * start tag between `<select>` and `</select>` (older tree builders ignore it there and read its content as markup,
 * current browsers as text; the content is scanned as markup; a `</select>` read inside a `<template>` opened in the select
 * does not end it, and a select that died with its template does not change that for the next `<select>`), a raw-text or `script` start tag after a `<col>` inside
 * an open `<template>` (every engine ignores it there), any `srcdoc` attribute (a nested
 * document), a `<script>` whose content holds `<!--` (script double-escape is not modelled), and a
 * `<noscript>` whose content stops the scan early (the scripting-off continuation is not followed), a `<noscript>` whose
 * content changes the template depth, the open select, an ignored raw-text element or the `<col>` window, and a `<noscript>`
 * start tag inside noscript content (each one can be raw text or not on its own: the readings mix). Every `target`
 * except exactly empty, `_self`, `_top` or `_parent` (ASCII case-insensitive, not
 * entity-decoded, so a character reference counts as a new context) is checked. `rel` splits on HTML whitespace only (a no-break space is not a
 * separator) and is not entity-decoded. It does not understand JSX: run it over rendered HTML.
 *
 * @throws {MetadataHardeningError} `INVALID_INPUT` for a non-string (never "no findings"),
 * `LIMIT_EXCEEDED` above {@link MAX_MARKUP_LENGTH}.
 */
export function findUnsafeAnchors(markup: string): UnsafeAnchor[] {
  if (typeof markup !== 'string') fail('markup must be a string');
  if (markup.length > MAX_MARKUP_LENGTH) throw new MetadataHardeningError('LIMIT_EXCEEDED', 'markup is too large');
  const state: ScanState = { index: 0, out: [], foreign: false, noscriptFrom: -1, noscriptAt: -1, unmodelledAt: -1, selectDepth: -1, ignoredRaw: '', templateDepth: 0, colInTemplate: false };
  scanMarkup(markup, state, true);
  return state.out;
}

interface ScanState {
  index: number;
  readonly out: UnsafeAnchor[];
  /**
   * Sticky: set at the first `<svg>`/`<math>` start tag and never cleared. End tags are not trusted
   * to leave foreign content (a mismatched `</math>` does not, and an HTML integration point can
   * return to it), so every later comment, CDATA or raw-text element is UNMODELLED_CONTENT.
   */
  foreign: boolean;
  /** Last `</noscript` search on the top-level markup: a later search from at or after `from` that is not past `at` has the same answer. */
  noscriptFrom: number;
  noscriptAt: number;
  /** Link ordinal of the last UNMODELLED_CONTENT pushed: at most one per ordinal (ordinals never decrease). */
  unmodelledAt: number;
  /**
   * The lowest {@link ScanState.templateDepth} at any `<select>` start tag since the last `</select>` that ended the select,
   * or -1 when none is open. A later `<select>` start tag can only lower it: a select that was opened inside a `<template>`
   * that has closed is gone (the tree builder popped it with the template) but stays registered, and the real select that
   * follows must not inherit its deeper depth. From a `<select>` start tag raw-text start tags are read two ways (see
   * {@link SELECT_IGNORES_RAW_TEXT}). A `</select>` ends the select only at that template depth or shallower: inside a
   * `<template>` opened in the select the tree builder ignores it, so a select or `</select>` in there changes nothing.
   */
  selectDepth: number;
  /**
   * Name of the raw-text start tag that was reported as ignored inside a select and whose end tag has not been read.
   * In the reading where it is raw text, a `</select>` before that end tag is text and the select stays open, so such
   * an end tag does not end the select here. Empty when there is none.
   */
  ignoredRaw: string;
  /** Start tags of `<template>` minus end tags (never below zero): `<col>` in a template makes the next raw-text start tags markup. */
  templateDepth: number;
  /** True from a `<col>` start tag inside an open template until the open-template count returns to zero. */
  colInTemplate: boolean;
}

const FOREIGN_ROOTS: ReadonlySet<string> = new Set(['svg', 'math']);

/**
 * Raw-text start tags that the HTML tree builder ignores inside `<select>` before the 2025 "customizable select"
 * change (reference parser: parse5 8.0.1; browsers older than that change): the tokenizer then stays in the data
 * state, so their content is markup and a link after `</select>` is live. Current Chromium, Firefox and WebKit
 * read the same text as raw text. `script` and `template` are processed inside `<select>` by both readings, and
 * `textarea` closes it, so they do not differ.
 */
const SELECT_IGNORES_RAW_TEXT: ReadonlySet<string> = new Set(['style', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);

/*
 * The other known case is "in column group" with a `<template>` as the current node, entered by a `<col>` that is a
 * direct child of a template: every start tag but `<col>` and `<template>` is ignored there, in every engine (Chromium
 * 158, Firefox 157, WebKit 27.2 and parse5 8.0.1, 2026-12-09), so a `style`, `script` and the other raw-text start tags
 * are not raw text and the markup after them is read. The scan keeps a conservative flag: set by a `<col>` start tag
 * while any template is open, cleared when the open-template count returns to zero. Over-reporting (a `<col>` that sits
 * in a `<colgroup>` of a template) is accepted; under-reporting is not.
 */

/** Targets that stay in an existing browsing context (HTML "valid navigable target name or keyword"). */
const SAME_CONTEXT_TARGETS: ReadonlySet<string> = new Set(['', '_self', '_top', '_parent']);

/**
 * True unless the raw `target` value is one of the same-context keywords (ASCII case-insensitive,
 * compared exactly: `_self ` is a name). `_blank` and any other name can open a new browsing
 * context, a named one with `window.opener`. A character reference is not decoded, so
 * `&#95;self` counts as a new context (conservative).
 */
function opensNewContext(target: string): boolean {
  return !SAME_CONTEXT_TARGETS.has(asciiLower(target));
}

/**
 * Tokenises one markup string into `state`. `splitNoscript` is true only at the top level, so
 * total work stays linear (each character is scanned at most twice, plus one cached end-tag search).
 */
function scanMarkup(markup: string, state: ScanState, splitNoscript: boolean): boolean {
  const out = state.out;
  let from = 0;
  const unmodelled = (): void => {
    if (state.unmodelledAt === state.index) return;
    state.unmodelledAt = state.index;
    out.push({ index: state.index, reason: 'UNMODELLED_CONTENT' });
  };
  /** The input ends inside a comment, declaration, raw text or `<plaintext>`: the rest is not read, so say so. */
  const unterminated = (): false => {
    unmodelled();
    return false;
  };
  for (;;) {
    const lt = markup.indexOf('<', from);
    if (lt === -1) return true;
    from = lt + 1;
    const c1 = markup.charCodeAt(lt + 1);
    if (c1 === 0x21 || c1 === 0x3f) {
      if (state.foreign) unmodelled(); // CDATA ends at "]]>" in foreign content, at ">" in HTML
      const next = skipNonTag(markup, lt);
      if (next === -1) return unterminated();
      from = next;
      continue;
    }
    const isEnd = c1 === 0x2f;
    const nameStart = lt + (isEnd ? 2 : 1);
    if (!isAsciiLetter(markup.charCodeAt(nameStart))) {
      if (isEnd) {
        // "</>" is ignored; any other "</" + non-letter is a bogus comment.
        const next = markup.charCodeAt(nameStart) === 0x3e ? nameStart + 1 : skipNonTag(markup, lt);
        if (next === -1) return unterminated();
        from = next;
      }
      continue;
    }
    let nameEnd = nameStart + 1;
    for (let c = markup.charCodeAt(nameEnd); nameEnd < markup.length && !isHtmlSpace(c) && c !== 0x2f && c !== 0x3e; c = markup.charCodeAt(nameEnd)) nameEnd++;
    const name = asciiLower(markup.slice(nameStart, nameEnd));
    const attrs: AnchorAttrs = {};
    const end = readAnchorAttrs(markup, nameEnd, attrs);
    if (end === -1) return false; // end of input inside a tag: an HTML parser drops the tag, nothing follows
    from = end;
    if (name === 'select') {
      // Lowest depth wins: a select that was opened inside a template that has closed is gone (the tree builder popped it
      // with the template) but stays registered here, and a later select must not inherit its deeper depth.
      if (!isEnd) state.selectDepth = state.selectDepth < 0 ? state.templateDepth : Math.min(state.selectDepth, state.templateDepth);
      else if (state.ignoredRaw === '' && state.selectDepth >= state.templateDepth) state.selectDepth = -1;
    } else if (name === 'template') {
      state.templateDepth = isEnd ? Math.max(0, state.templateDepth - 1) : state.templateDepth + 1;
      if (state.templateDepth === 0) state.colInTemplate = false;
    } else if (name === 'col' && !isEnd && state.templateDepth > 0) state.colInTemplate = true;
    if (isEnd) {
      if (name === state.ignoredRaw) state.ignoredRaw = '';
      continue;
    }
    if (attrs.srcdoc === true) unmodelled(); // a nested document, entity-encoded
    if (attrs.referrerpolicy !== undefined && asciiLower(attrs.referrerpolicy) !== 'no-referrer') out.push({ index: state.index, reason: 'REFERRER_POLICY' });
    if (name === 'meta' && attrs.name !== undefined && attrs.content !== undefined && attrs.content !== '') {
      // The parser decodes character references in the name and this lint does not, so a name
      // holding `&` counts as `referrer` (fail closed).
      const metaName = asciiLower(attrs.name);
      const policy = asciiLower(attrs.content);
      if ((metaName === 'referrer' || metaName.includes('&')) && policy !== 'no-referrer' && policy !== 'never') out.push({ index: state.index, reason: 'REFERRER_POLICY' });
    }
    if ((name === 'button' || name === 'input') && attrs.formtarget !== undefined && opensNewContext(attrs.formtarget)) {
      out.push({ index: state.index, reason: 'FORM_TARGET' });
    }
    if (FOREIGN_ROOTS.has(name)) state.foreign = true;
    if (state.foreign && (name === 'plaintext' || name === 'noscript' || RAW_TEXT_ELEMENTS.has(name))) {
      unmodelled(); // a raw-text element in HTML is ordinary markup in foreign content
    }
    if (name === 'plaintext') return unterminated();
    // A `<noscript>` start tag in noscript content: each noscript is raw text or not on its own (an enclosing select or table
    // context ignores one and not the next), so the two readings above are not the only ones. Not modelled: reported.
    if (name === 'noscript' && !splitNoscript) unmodelled();
    if (name === 'noscript' && splitNoscript) {
      // Scripting on: the content is text up to "</noscript". Scripting off: it is markup. Scan the
      // content as markup, then continue after the end tag, so both readings are covered.
      // Cached: every later search starts after this one, so all searches together stay linear.
      let close: number;
      if (state.noscriptFrom !== -1 && end >= state.noscriptFrom && (state.noscriptAt === -1 || end <= state.noscriptAt)) close = state.noscriptAt;
      else {
        close = findEndTag(markup, end, 'noscript');
        state.noscriptFrom = end;
        state.noscriptAt = close;
      }
      if (close !== -1) {
        // The content is markup in the scripting-off reading and text in the scripting-on reading, so the state after it
        // can differ between them: the continuation runs with the merged state and a difference is reported (see
        // mergeNoscriptState).
        const before = { selectDepth: state.selectDepth, ignoredRaw: state.ignoredRaw, templateDepth: state.templateDepth, colInTemplate: state.colInTemplate };
        // An early stop inside the content (unterminated comment, raw text or tag) means the
        // scripting-off reading continues past "</noscript>" in a state this scan does not follow.
        if (!scanMarkup(markup.slice(end, close), state, false)) unmodelled();
        if (mergeNoscriptState(state, before)) unmodelled();
        const after = readAnchorAttrs(markup, close + 2 + 'noscript'.length, {});
        if (after === -1) return false;
        from = after;
        continue;
      }
    }
    if (RAW_TEXT_ELEMENTS.has(name)) {
      const inSelect = state.selectDepth >= 0 && SELECT_IGNORES_RAW_TEXT.has(name);
      if (inSelect || state.colInTemplate) {
        // Two readings (see SELECT_IGNORES_RAW_TEXT), or ignored by every engine (template and col): report it and scan
        // the content as markup, which is the reading of the engines that ignore the start tag. The reading in which it
        // is text is only approximated (a `</select>` in it does not end the select, see ignoredRaw): UNMODELLED_CONTENT
        // means the markup needs a manual review, and a specific finding after it is not guaranteed under either reading.
        unmodelled();
        if (inSelect && state.ignoredRaw === '') state.ignoredRaw = name;
        continue;
      }
      // Script data with "<!--" can enter the double-escaped state, where "</script>" does not end
      // the element: not modelled, so reported.
      if (name === 'script') {
        const close = findEndTag(markup, end, 'script');
        if (markup.slice(end, close === -1 ? markup.length : close).includes('<!--')) unmodelled();
      }
      const after = skipRawText(markup, end, name);
      if (after === -1) return unterminated();
      from = after;
      continue;
    }
    if (name === 'base') {
      if (attrs.target !== undefined && opensNewContext(attrs.target)) out.push({ index: state.index, reason: 'BASE_TARGET' });
      continue;
    }
    if (name !== 'a' && name !== 'area' && name !== 'form') continue;
    const idx = state.index++;
    if (attrs.target === undefined || !opensNewContext(attrs.target)) continue;
    if (attrs.rel === undefined) {
      out.push({ index: idx, reason: 'MISSING_REL' });
      continue;
    }
    const tokens = asciiLower(attrs.rel).split(/[ \t\n\f\r]+/);
    if (!tokens.includes('noreferrer')) out.push({ index: idx, reason: 'MISSING_NOREFERRER' });
    else if (!tokens.includes('noopener')) out.push({ index: idx, reason: 'MISSING_NOOPENER' });
  }
}

/**
 * After `<noscript>` content that was scanned as markup (state `state`), merges in the state from before it, which is the
 * state of the scripting-on reading (the content is text there): the larger template depth, the select that stays open at
 * the smaller depth, `colInTemplate` if either, and a non-empty `ignoredRaw` (the scan's own one first). Each of those only
 * keeps a select or a `<col>` window open longer, so more raw text is reported and read as markup, so the findings after the
 * noscript are kept as far as that goes. It is not a join of two readings (a template depth that is too high is wrong for a
 * select that opens after it), so the safety is in the return value: true when the two states differ in any field, the
 * readings then disagree about the state, which is not modelled further, and the caller reports it.
 */
function mergeNoscriptState(state: ScanState, before: Pick<ScanState, 'selectDepth' | 'ignoredRaw' | 'templateDepth' | 'colInTemplate'>): boolean {
  const changed = state.selectDepth !== before.selectDepth || state.ignoredRaw !== before.ignoredRaw || state.templateDepth !== before.templateDepth || state.colInTemplate !== before.colInTemplate;
  state.selectDepth = state.selectDepth < 0 ? before.selectDepth : before.selectDepth < 0 ? state.selectDepth : Math.min(state.selectDepth, before.selectDepth);
  if (state.ignoredRaw === '') state.ignoredRaw = before.ignoredRaw;
  state.templateDepth = Math.max(state.templateDepth, before.templateDepth);
  state.colInTemplate = state.colInTemplate || before.colInTemplate;
  return changed;
}

const MAX_ORIGINS = 32;
const MAX_ORIGIN_LENGTH = 512;
/**
 * CSP3 host-source grammar: `host-char` is ALPHA / DIGIT / "-" (punycode for IDN). An IPv6
 * literal is not expressible: Chromium ignores `http://[::1]` with a console warning, so it is
 * refused here (use `127.0.0.1` for a local node).
 */
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function isCspHost(hostname: string): boolean {
  return hostname.length <= 253 && hostname.split('.').every((label) => DNS_LABEL.test(label));
}

/**
 * MH-WEB-2b: normalises configured RPC/relayer origins to `connect-src` sources.
 *
 * @remarks Accepts `https:`/`wss:` origins, and `http:`/`ws:` for loopback only. Paths, queries,
 * credentials and wildcards are rejected, and so is any host that is not plain CSP host-source
 * grammar, so an entry can never add a directive or a second policy (`;`, `,`, quotes). Entries
 * must be strings (no coercion). Duplicates collapse. A meta CSP cannot be tightened after load,
 * so a changed list needs a reload.
 *
 * @throws {MetadataHardeningError} `INVALID_INPUT` (also for more than 32 origins); the
 * message never contains an origin.
 */
export function buildConnectSources(origins: readonly string[]): string[] {
  requireArray(origins, 'origins', MAX_ORIGINS, 'INVALID_INPUT');
  const set = new Set<string>();
  for (const o of origins) {
    if (typeof o !== 'string' || o.length > MAX_ORIGIN_LENGTH) fail('origin is not a valid URL');
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused here
    if (/[\u0000- \u007f?#\\]/.test(o)) fail('origin must be a bare https/wss origin');
    let u: URL;
    try {
      u = new URL(o);
    } catch {
      throw new MetadataHardeningError('INVALID_INPUT', 'origin is not a valid URL');
    }
    const loop = isLoopbackHost(u.hostname);
    const ok = u.protocol === 'https:' || u.protocol === 'wss:' || ((u.protocol === 'http:' || u.protocol === 'ws:') && loop);
    if (!ok || u.username !== '' || u.password !== '' || (u.pathname !== '' && u.pathname !== '/') || !isCspHost(u.hostname)) {
      throw new MetadataHardeningError('INVALID_INPUT', 'origin must be a bare https/wss origin');
    }
    set.add(u.origin);
  }
  return [...set].sort();
}

/**
 * MH-WEB-2b R1/R3: the full CSP string for a deployment: same-origin everything plus the listed
 * connect origins; never `unsafe-inline`/`unsafe-eval`. The `index.html` meta CSP is this string
 * alone; `_headers` is this string plus `; frame-ancestors 'none'`, so a test can assert both.
 * Never relax `form-action`.
 *
 * @remarks Exactly ten directives, whatever the list: the app's shipped policy
 * (`apps/web/public/_headers`) minus `frame-ancestors`, which a `<meta>` CSP ignores and which
 * therefore belongs in the HTTP header only. `object-src`, `base-uri`, `form-action` and
 * `worker-src` are always present: `base-uri` and `form-action` do not fall back to `default-src`.
 */
export function buildCsp(connectOrigins: readonly string[]): string {
  const connect = ["'self'", ...buildConnectSources(connectOrigins)].join(' ');
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connect}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "worker-src 'self'",
  ].join('; ');
}

type SriAlgo = 'sha256' | 'sha384' | 'sha512';
const STRENGTH: Readonly<Record<SriAlgo, number>> = { sha256: 1, sha384: 2, sha512: 3 };
/** Longest `integrity` attribute value considered; longer is treated as malformed (fail closed). */
const MAX_INTEGRITY_LENGTH = 4096;

function digestBase64(algo: SriAlgo, bytes: Uint8Array): string {
  const raw = algo === 'sha256' ? sha256(bytes) : algo === 'sha384' ? sha384(bytes) : sha512(bytes);
  let s = '';
  for (const b of raw) s += String.fromCharCode(b);
  return btoa(s);
}

function isSriAlgo(v: unknown): v is SriAlgo {
  return v === 'sha256' || v === 'sha384' || v === 'sha512';
}

/**
 * A SHA-2 algorithm name in any spelling (case, `sha-384`, `sha_384`). Engines disagree on every
 * spelling but the exact lowercase one: Chromium ignores `SHA384` (nothing is pinned) and honours
 * `sha-384`; the SRI spec reads names ASCII case-insensitively and has no dashed alias.
 */
const SHA2_SPELLING = /^sha[-_]?(?:256|384|512)(?:-|$)/i;
const CANONICAL_SHA2 = /^sha(?:256|384|512)(?:-|$)/;
/** Signature-based integrity (`ed25519-<public key>`): Chromium then demands a response signature, which is not checked here. */
const SIGNATURE_TOKEN = /^ed25519(?:-|$)/i;

/**
 * MH-WEB-3: SRI string `sha384-<base64>` (default) for a file.
 *
 * @remarks Does NOT protect against a tampered `index.html`. Not a metadata hide: it stops a host
 * silently swapping a script that could leak metadata.
 * @throws {MetadataHardeningError} `INVALID_INPUT` for non-bytes or an unknown algorithm.
 */
export function sriDigest(bytes: Uint8Array, algo: SriAlgo = 'sha384'): string {
  requireBytes(bytes, 'bytes', 0, Number.MAX_SAFE_INTEGER);
  if (!isSriAlgo(algo)) fail('unknown SRI algorithm');
  return `${algo}-${digestBase64(algo, bytes)}`;
}

/**
 * MH-WEB-3 R2/R3: checks bytes against an `integrity` attribute value, following W3C SRI
 * "parse metadata" and "match": tokens split on HTML whitespace, options after `?` ignored,
 * unknown algorithms skipped. Only the strongest algorithm present is considered, and a token of
 * that algorithm with a malformed value still counts (it can never match), so a weaker valid hash
 * cannot rescue it. Any one hash of the strongest algorithm may match; the base64 comparison is
 * case-sensitive.
 *
 * @remarks Stricter than the spec, so a `true` is never a pin the browser may not enforce:
 * only the exact lowercase names `sha256`, `sha384` and `sha512` count, and any other spelling of
 * them (`SHA384`, `Sha384`, `sha-384`, `sha_384`) or an `ed25519` signature token anywhere in the
 * value makes it `false` (Chromium ignores the uppercase name, so any file loads, and honours
 * `sha-384` and `ed25519`, which the spec reading here would skip). Empty or all-unknown metadata
 * returns `false` (the spec treats it as "no integrity required"); a non-string or over-long value
 * is `false`. So is a value holding any character outside printable ASCII and the five HTML
 * whitespace characters, because browsers split tokens differently (Chromium also splits on U+000B).
 * @throws {MetadataHardeningError} `INVALID_INPUT` when `bytes` is not a `Uint8Array`.
 */
export function verifySri(bytes: Uint8Array, integrity: string): boolean {
  requireBytes(bytes, 'bytes', 0, Number.MAX_SAFE_INTEGER);
  if (typeof integrity !== 'string' || integrity.length > MAX_INTEGRITY_LENGTH) return false;
  // Browsers disagree on separators (Chromium also splits on U+000B), so any character outside
  // printable ASCII and the five HTML whitespace characters makes the result false.
  if (/[^\x21-\x7e \t\n\f\r]/.test(integrity)) return false;
  const entries: { algo: SriAlgo; value: string }[] = [];
  for (const token of integrity.split(/[ \t\n\f\r]+/)) {
    const bare = token.split('?')[0] ?? '';
    if (SIGNATURE_TOKEN.test(bare) || (SHA2_SPELLING.test(bare) && !CANONICAL_SHA2.test(bare))) return false;
    const dash = bare.indexOf('-');
    const algo = dash < 0 ? bare : bare.slice(0, dash);
    // Everything after the first "-" is the value, so trailing text after the hash can never match
    // (the spec reads only the segment up to the next "-").
    if (isSriAlgo(algo)) entries.push({ algo, value: dash < 0 ? '' : bare.slice(dash + 1) });
  }
  if (entries.length === 0) return false;
  const best = Math.max(...entries.map((e) => STRENGTH[e.algo]));
  const strongest = entries.filter((e) => STRENGTH[e.algo] === best);
  const actual = digestBase64(strongest[0]?.algo as SriAlgo, bytes);
  return strongest.some((e) => e.value === actual);
}
