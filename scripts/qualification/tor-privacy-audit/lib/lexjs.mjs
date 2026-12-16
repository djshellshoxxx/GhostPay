// Small JavaScript lexer for the static privacy detectors. It does not parse JavaScript. It separates code from
// string, template and regular-expression literals and comments, so a detector can look for `navigator.userAgent` in
// code without matching help text that mentions it, and can look at literals (origins, storage keys) on their own.
//
// `code` has the same length as the input: literal bodies and comments are replaced by spaces (newlines kept), so an
// offset in `code` is an offset in the source. The lexer is deliberately conservative: when brackets in the blanked
// code do not balance, `balanced` is false and callers must fail closed instead of trusting the result.
//
// Known limit: a regular expression is told from a division by the previous token, which is wrong in rare minified
// shapes. The balance check catches most of that. Property reads built at run time (`navigator[a+b]`) are not seen
// here; the browser run records them (runtime.mjs).

const REGEX_AFTER_WORD = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);
const REGEX_AFTER_CHAR = new Set(['', '(', ',', '=', ':', '[', '!', '&', '|', '?', '{', '}', ';', '+', '-', '*', '%', '<', '>', '~', '^']);
const isIdent = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c === '_' || c === '$' || c > '\u007f';
const blank = (s) => s.replace(/[^\n]/g, ' ');

/**
 * @param {string} src
 * @returns {{ code: string, literals: { kind: 'string'|'template'|'regex', start: number, end: number, text: string }[],
 *             comments: string[], balanced: boolean }}
 */
export function lexJs(src) {
  const n = src.length;
  const pieces = [];
  const literals = [];
  const comments = [];
  const tplDepth = []; // brace depth at which each open `${` returns to the template
  let depth = 0;
  let prev = ''; // previous significant token: a word, a punctuation char, or 'lit'
  let i = 0;
  let codeStart = 0;
  const flushCode = (to) => { if (to > codeStart) pieces.push(src.slice(codeStart, to)); };
  const emitLiteral = (kind, bodyStart, bodyEnd) => {
    flushCode(bodyStart);
    pieces.push(blank(src.slice(bodyStart, bodyEnd)));
    literals.push({ kind, start: bodyStart, end: bodyEnd, text: src.slice(bodyStart, bodyEnd) });
    codeStart = bodyEnd;
  };

  // Scans template characters from `from` up to the closing backtick (returns its index) or a `${` (returns -index-1).
  const scanTemplate = (from) => {
    let j = from;
    while (j < n) {
      const c = src[j];
      if (c === '\\') { j += 2; continue; }
      if (c === '`') return j;
      if (c === '$' && src[j + 1] === '{') return -j - 1;
      j += 1;
    }
    return n;
  };
  const continueTemplate = (from) => {
    const r = scanTemplate(from);
    if (r >= 0) {
      emitLiteral('template', from, r);
      i = Math.min(r + 1, n);
      prev = 'lit';
      return;
    }
    const at = -r - 1;
    emitLiteral('template', from, at);
    codeStart = at;
    i = at + 2;
    tplDepth.push(depth);
    prev = '{';
  };

  while (i < n) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i += 1; continue; }
    if (c === '/' && src[i + 1] === '/') {
      let e = src.indexOf('\n', i);
      if (e < 0) e = n;
      flushCode(i);
      comments.push(src.slice(i, e));
      pieces.push(blank(src.slice(i, e)));
      codeStart = e;
      i = e;
      continue;
    }
    if (c === '/' && src[i + 1] === '*') {
      let e = src.indexOf('*/', i + 2);
      e = e < 0 ? n : e + 2;
      flushCode(i);
      comments.push(src.slice(i, e));
      pieces.push(blank(src.slice(i, e)));
      codeStart = e;
      i = e;
      continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      const end = Math.min(j, n);
      emitLiteral('string', i + 1, end);
      i = Math.min(end + 1, n);
      prev = 'lit';
      continue;
    }
    if (c === '`') {
      continueTemplate(i + 1);
      continue;
    }
    if (c === '/') {
      const allowed = prev === '' || REGEX_AFTER_CHAR.has(prev) || REGEX_AFTER_WORD.has(prev);
      if (allowed) {
        let j = i + 1;
        let inClass = false;
        while (j < n && src[j] !== '\n') {
          const d = src[j];
          if (d === '\\') { j += 2; continue; }
          if (d === '[') inClass = true;
          else if (d === ']') inClass = false;
          else if (d === '/' && !inClass) break;
          j += 1;
        }
        if (j < n && src[j] === '/') {
          emitLiteral('regex', i + 1, j);
          i = j + 1;
          codeStart = j;
          while (i < n && /[a-z]/.test(src[i])) i += 1;
          prev = 'lit';
          continue;
        }
      }
      prev = '/';
      i += 1;
      continue;
    }
    if (isIdent(c)) {
      let j = i + 1;
      while (j < n && isIdent(src[j])) j += 1;
      prev = src.slice(i, j);
      i = j;
      continue;
    }
    if (c === '{') depth += 1;
    else if (c === '}') {
      if (tplDepth.length > 0 && tplDepth[tplDepth.length - 1] === depth) {
        tplDepth.pop();
        flushCode(i);
        codeStart = i; // keep the closing brace of the expression in code
        continueTemplate(i + 1);
        continue;
      }
      depth -= 1;
    }
    prev = c;
    i += 1;
  }
  flushCode(n);
  const code = pieces.join('');
  const count = (ch) => { let k = 0; for (let p = 0; p < code.length; p += 1) if (code[p] === ch) k += 1; return k; };
  const balanced = count('{') === count('}') && count('(') === count(')') && count('[') === count(']');
  return { code, literals, comments, balanced };
}
