// Tolerant HTML tokenizer and CSS reference scanner for the static detectors. It is not a conforming HTML parser: it
// extracts tags and attributes the way the audit needs them (quoted, single-quoted, unquoted, any case, entities
// decoded) and treats script and style bodies as raw text. It never throws on any input.

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', colon: ':', sol: '/', newline: '\n', tab: '\t', period: '.', num: '#' };

/** Decodes numeric and a small set of named character references (enough to unmask an obfuscated URL). */
export function decodeEntities(s) {
  return String(s).replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,8}));?/g, (m, dec, hex, name) => {
    try {
      if (dec !== undefined) return String.fromCodePoint(Number(dec));
      if (hex !== undefined) return String.fromCodePoint(parseInt(hex, 16));
    } catch {
      return m;
    }
    return Object.hasOwn(NAMED, name) ? NAMED[name] : m;
  });
}

const TAG_RE = /<!--[\s\S]*?(?:-->|$)|<(\/?)([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^'">])*)>?/g;
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const RAW_TEXT = new Set(['script', 'style']);

function parseAttrs(raw) {
  const attrs = Object.create(null);
  for (const m of raw.matchAll(ATTR_RE)) {
    const name = m[1].toLowerCase();
    if (name in attrs) continue; // the first occurrence wins, like a browser
    attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

/**
 * @param {string} text
 * @returns {{ elements: { tag: string, attrs: Record<string,string>, index: number }[], scripts: { attrs: Record<string,string>, text: string }[],
 *             styles: { text: string }[], comments: string[] }}
 */
export function parseHtml(text) {
  const elements = [];
  const scripts = [];
  const styles = [];
  const comments = [];
  const src = String(text);
  TAG_RE.lastIndex = 0;
  let m;
  while ((m = TAG_RE.exec(src)) !== null) {
    if (m[0].startsWith('<!--')) { comments.push(m[0]); continue; }
    if (m[0].length === 0) { TAG_RE.lastIndex += 1; continue; }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    if (closing) continue;
    const attrs = parseAttrs(m[3] ?? '');
    elements.push({ tag, attrs, index: m.index });
    if (RAW_TEXT.has(tag)) {
      const close = new RegExp(`</${tag}\\s*>`, 'i');
      const rest = src.slice(TAG_RE.lastIndex);
      const found = close.exec(rest);
      const body = found === null ? rest : rest.slice(0, found.index);
      (tag === 'script' ? scripts : styles).push(tag === 'script' ? { attrs, text: body } : { text: body });
      TAG_RE.lastIndex += found === null ? rest.length : found.index + found[0].length;
    }
  }
  return { elements, scripts, styles, comments };
}

/** Every URL a CSS text can make a browser fetch or follow. `fontFaces` and `imports` count the rules. */
export function cssRefs(text) {
  const css = unescapeCss(String(text).replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' '));
  const urls = [];
  for (const m of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)/gi)) urls.push(m[1] ?? m[2] ?? m[3] ?? '');
  let imports = 0;
  for (const m of css.matchAll(/@import\s*(?:url\([^)]*\)|"([^"]*)"|'([^']*)')/gi)) {
    imports += 1;
    const lit = m[1] ?? m[2];
    if (lit !== undefined) urls.push(lit);
  }
  for (const m of css.matchAll(/image-set\(([^)]*)\)/gi)) {
    for (const s of m[1].matchAll(/"([^"]*)"|'([^']*)'/g)) urls.push(s[1] ?? s[2] ?? '');
  }
  const fontFaces = (css.match(/@font-face\b/gi) ?? []).length;
  return { urls: urls.filter((u) => u !== ''), fontFaces, imports };
}

function unescapeCss(s) {
  return s.replace(/\\([0-9a-fA-F]{1,6})\s?|\\([^\n])/g, (_m, hex, ch) => {
    if (hex !== undefined) {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
    }
    return ch;
  });
}

const srcsetUrls = (v) => v.split(',').map((p) => p.trim().split(/\s+/)[0]).filter((u) => u !== undefined && u !== '');

/**
 * Every URL-bearing attribute in a parsed document. `kind`: 'load' (the browser fetches it for the page), 'nav' (a link
 * the user can follow or a form submit target), 'meta' (document-level directive).
 * @returns {{ tag: string, attr: string, value: string, kind: 'load'|'nav'|'meta', rel?: string }[]}
 */
export function htmlRefs(parsed) {
  const out = [];
  const add = (tag, attr, value, kind, rel) => {
    if (typeof value === 'string' && value.trim() !== '') out.push({ tag, attr, value: value.trim(), kind, ...(rel === undefined ? {} : { rel }) });
  };
  for (const { tag, attrs } of parsed.elements) {
    const rel = (attrs['rel'] ?? '').toLowerCase();
    switch (tag) {
      case 'script': add(tag, 'src', attrs['src'], 'load'); break;
      case 'link': add(tag, 'href', attrs['href'], 'load', rel); for (const u of srcsetUrls(attrs['imagesrcset'] ?? '')) add(tag, 'imagesrcset', u, 'load', rel); break;
      case 'img': case 'source': add(tag, 'src', attrs['src'], 'load'); for (const u of srcsetUrls(attrs['srcset'] ?? '')) add(tag, 'srcset', u, 'load'); break;
      case 'video': add(tag, 'src', attrs['src'], 'load'); add(tag, 'poster', attrs['poster'], 'load'); break;
      case 'audio': case 'track': case 'embed': case 'frame': add(tag, 'src', attrs['src'], 'load'); break;
      case 'iframe': add(tag, 'src', attrs['src'], 'load'); add(tag, 'srcdoc', attrs['srcdoc'], 'load'); break;
      case 'object': add(tag, 'data', attrs['data'], 'load'); break;
      case 'input': if ((attrs['type'] ?? '').toLowerCase() === 'image') add(tag, 'src', attrs['src'], 'load'); add(tag, 'formaction', attrs['formaction'], 'nav'); break;
      case 'button': add(tag, 'formaction', attrs['formaction'], 'nav'); break;
      case 'form': add(tag, 'action', attrs['action'], 'nav'); break;
      case 'a': case 'area': add(tag, 'href', attrs['href'], 'nav'); add(tag, 'ping', attrs['ping'], 'load'); break;
      case 'base': add(tag, 'href', attrs['href'], 'meta'); break;
      case 'use': case 'image': add(tag, 'href', attrs['href'] ?? attrs['xlink:href'], 'load'); break;
      case 'meta': {
        if ((attrs['http-equiv'] ?? '').toLowerCase() === 'refresh') {
          const m = /url\s*=\s*['"]?([^'";]+)/i.exec(attrs['content'] ?? '');
          add(tag, 'content', m?.[1], 'meta');
        }
        break;
      }
      default: break;
    }
    if (typeof attrs['background'] === 'string') add(tag, 'background', attrs['background'], 'load');
    if (typeof attrs['style'] === 'string') for (const u of cssRefs(attrs['style']).urls) add(tag, 'style', u, 'load');
  }
  for (const s of parsed.styles) for (const u of cssRefs(s.text).urls) add('style', 'url()', u, 'load');
  return out;
}
