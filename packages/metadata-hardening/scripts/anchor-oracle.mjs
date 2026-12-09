/**
 * Shared oracle and token generators for the `findUnsafeAnchors` differential tests (scripts/differential-fuzz.mjs and
 * src/web.state-sequences.test.ts). No side effects at import, no dependencies, no I/O, no `Math.random`: everything is
 * a pure function of its arguments, and the parser (parse5) and the lint are passed in by the caller.
 *
 * A "hole" is an input for which the tree parse5 builds holds a finding kind (live `a`/`area`/`form` `target`, `input` or
 * `button` `formtarget`, `base target`, `referrerpolicy`, `meta name=referrer`) that the lint neither reports nor excuses
 * with `UNMODELLED_CONTENT`. parse5 8.0.1 is the reference for the older tree builder (before the 2025 "customizable
 * select" change); current Chromium, Firefox and WebKit read some of these inputs as text, so a hole here is a hole in the
 * older reading that the lint documents as covered, not necessarily a hole in today's engines.
 */

/**
 * Tokens that change the tree builder's mode or the tokenizer state (state sequences are built from these). The raw-text
 * end tags are in: without one, a hidden payload sits in an unterminated element and the lint reports
 * `UNMODELLED_CONTENT` for that alone, so no stale-state hole could show.
 */
export const STATE_TOKENS = [
  '<select>', '</select>', '<template>', '</template>', '<noscript>', '</noscript>', '<style>', '</style>', '<xmp>', '</xmp>',
  '<title>', '</title>', '<textarea>', '</textarea>', '<col>', '<table>', '</table>', '<svg>', '</svg>', '<math>', '<foreignObject>',
];
/** The container tokens whose state the 2026-12-09 holes outlived (a select inside a template, noscript content). */
export const CONTAINER_TOKENS = ['<select>', '</select>', '<template>', '</template>', '<noscript>', '</noscript>'];
/** Each suffix: a raw-text opener that an older tree builder ignores inside a select, a `</select>`, a hidden payload, the opener's end tag. */
export const SUFFIXES = [
  '<style></select><a target=_blank href=x></style>',
  '<xmp></select><input formtarget=o></xmp>',
  '<title></select><base target=_blank></title>',
];
/** What a hidden payload looks like: the first is the one every exhaustive sequence uses. */
export const PAYLOADS = ['<a target=_blank href=x>', '<input formtarget=o>', '<base target=_blank>'];

export function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sameContext = (t) => ['', '_self', '_top', '_parent'].includes(t.toLowerCase());

/** The finding kinds a parse5 tree implies (template content included), as the lint's reason names. */
export function treeFindings(root) {
  const out = new Set();
  const walk = (node) => {
    if (node.tagName) {
      const a = {};
      for (const { name, value } of node.attrs ?? []) if (!(name in a)) a[name] = value;
      const tag = node.tagName;
      if ('referrerpolicy' in a && a.referrerpolicy.toLowerCase() !== 'no-referrer') out.add('REFERRER_POLICY');
      if (tag === 'meta' && 'name' in a && a.content) {
        const policy = a.content.toLowerCase();
        if (a.name.toLowerCase() === 'referrer' && policy !== 'no-referrer' && policy !== 'never') out.add('REFERRER_POLICY');
      }
      if ((tag === 'button' || tag === 'input') && 'formtarget' in a && !sameContext(a.formtarget)) out.add('FORM_TARGET');
      if (tag === 'base' && 'target' in a && !sameContext(a.target)) out.add('BASE_TARGET');
      if ((tag === 'a' || tag === 'area' || tag === 'form') && 'target' in a && !sameContext(a.target)) {
        if (!('rel' in a)) out.add('MISSING_REL');
        else {
          const rel = a.rel.toLowerCase().split(/[ \t\n\f\r]+/);
          if (!rel.includes('noreferrer')) out.add('MISSING_NOREFERRER');
          else if (!rel.includes('noopener')) out.add('MISSING_NOOPENER');
        }
      }
    }
    for (const child of node.childNodes ?? []) walk(child);
    if (node.content) walk(node.content);
  };
  walk(root);
  return out;
}

/**
 * Compares one input: `lint` is `findUnsafeAnchors`, `parse` is `parse5.parse`. Returns `{ unmodelled, missing }`:
 * `unmodelled` is true when the lint reports `UNMODELLED_CONTENT` (the input is excused, nothing is compared, `missing`
 * is empty); otherwise `missing` lists `scripting=on|off:KIND` for every finding kind of either tree the lint lacks.
 * parse5 is skipped, for speed only, when the lint reports `MISSING_REL` and the input holds nothing but plain
 * `<a target=_blank href=x>` links (a tree of them can only give `MISSING_REL`).
 */
export function compare(html, lint, parse) {
  const reasons = new Set(lint(html).map((f) => f.reason));
  if (reasons.has('UNMODELLED_CONTENT')) return { unmodelled: true, missing: [] };
  const missing = [];
  // Speed only: when the one live `a` the tokens above can build is already reported, parse5 cannot add a kind.
  if (reasons.has('MISSING_REL') && !/rel|formtarget|<base|referrerpolicy|<meta|<form|<area|<button|<input/i.test(html)) return { unmodelled: false, missing };
  for (const scriptingEnabled of [false, true]) {
    for (const kind of treeFindings(parse(html, { scriptingEnabled }))) if (!reasons.has(kind)) missing.push(`scripting=${scriptingEnabled ? 'on' : 'off'}:${kind}`);
  }
  return { unmodelled: false, missing };
}

/**
 * Every sequence of `STATE_TOKENS` plus the first payload of length 1 to `maxLen` that holds the payload at least once (a
 * sequence without it implies no finding), in a fixed order. Calls `visit(html)` for each; returns how many it visited
 * per length (index = length).
 */
export function enumerateExhaustive(maxLen, visit) {
  const alphabet = [...STATE_TOKENS, PAYLOADS[0]];
  const payload = alphabet.length - 1;
  const counts = new Array(maxLen + 1).fill(0);
  const rec = (prefix, left, hasPayload, len) => {
    if (left === 0) {
      counts[len]++;
      visit(prefix);
      return;
    }
    // The last position must be the payload when it is still missing.
    for (let i = left === 1 && !hasPayload ? payload : 0; i < alphabet.length; i++) rec(prefix + alphabet[i], left - 1, hasPayload || i === payload, len);
  };
  for (let len = 1; len <= maxLen; len++) rec('', len, false, len);
  return counts;
}

/** Every sequence of `states` of length 0 to `maxPrefix`, each followed by `suffix` (a raw-text opener and a payload, say). */
export function enumerateWithSuffix(states, maxPrefix, suffix, visit) {
  const rec = (prefix, left) => {
    visit(prefix + suffix);
    if (left > 0) for (const token of states) rec(prefix + token, left - 1);
  };
  rec('', maxPrefix);
}

const CLOSER = { '<select>': '</select>', '<template>': '</template>', '<noscript>': '</noscript>', '<table>': '</table>', '<svg>': '</svg>' };
const RAW_PAIRS = [['<style>', '</style>'], ['<xmp>', '</xmp>'], ['<title>', '</title>'], ['<textarea>', '</textarea>']];
const payloadAt = (rnd) => PAYLOADS[rnd() < 0.7 ? 0 : 1 + Math.floor(rnd() * (PAYLOADS.length - 1))];

/** Appends `n` tokens to `out`: 30% end one open container (at random, not only the innermost), 10% a stray end tag, the rest uniform. */
function containerTokens(rnd, n, pool, open) {
  let html = '';
  for (let i = 0; i < n; i++) {
    const r = rnd();
    if (r < 0.3 && open.length > 0) html += CLOSER[open.splice(Math.floor(rnd() * open.length), 1)[0]];
    else if (r < 0.4) html += Object.values(CLOSER)[Math.floor(rnd() * 5)];
    else {
      const token = pool[Math.floor(rnd() * pool.length)];
      if (token in CLOSER) open.push(token);
      html += token;
    }
  }
  return html;
}

/**
 * One seeded random sequence of `minLen` to `maxLen` tokens with one payload. Uniform tokens never build the 10 to 11 token
 * sequences whose state outlives its container (a hit rate near 1e-10), so half of the sequences are shaped: some
 * select/template/noscript tokens (mostly well nested, with ends of outer containers and stray end tags mixed in), a raw-text
 * opener, 0 to 2 more such tokens, the payload and, 85% of the time, the opener's end tag. The other half is the
 * alphabet drawn uniformly (with the container ends above), the payload at a random position.
 */
export function randomSequence(rnd, minLen, maxLen) {
  const len = minLen + Math.floor(rnd() * (maxLen - minLen + 1));
  if (rnd() < 0.5) {
    const at = Math.floor(rnd() * len);
    const open = [];
    return containerTokens(rnd, at, STATE_TOKENS, open) + payloadAt(rnd) + containerTokens(rnd, len - at - 1, STATE_TOKENS, open);
  }
  const [opener, closer] = RAW_PAIRS[Math.floor(rnd() * RAW_PAIRS.length)];
  const middle = Math.floor(rnd() * 3);
  const withCloser = rnd() < 0.85;
  const open = [];
  const head = containerTokens(rnd, Math.max(0, len - 2 - middle - (withCloser ? 1 : 0)), rnd() < 0.8 ? CONTAINER_TOKENS : STATE_TOKENS, open);
  return head + opener + containerTokens(rnd, middle, CONTAINER_TOKENS, open) + payloadAt(rnd) + (withCloser ? closer : '');
}

/** One seeded random container prefix of `minPrefix` to `maxPrefix` select, template and noscript tags and one of the three SUFFIXES. */
export function randomPrefixed(rnd, minPrefix, maxPrefix) {
  let html = '';
  for (let i = minPrefix + Math.floor(rnd() * (maxPrefix - minPrefix + 1)); i > 0; i--) html += CONTAINER_TOKENS[Math.floor(rnd() * CONTAINER_TOKENS.length)];
  return html + SUFFIXES[Math.floor(rnd() * SUFFIXES.length)];
}
