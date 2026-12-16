// Static independence scan for a single-file HTML artifact (the built offline reader). It looks for anything that would
// make the page depend on another origin: URL-bearing markup, stylesheet imports, network/worker/dynamic-import use
// found by syntax (not by words inside string literals), and a Content-Security-Policy that does not pin the inline
// script and style by hash. It is a build-integrity check; the runtime trace in the scenario suite is the behavioural proof.
import { createHash } from 'node:crypto';
import ts from 'typescript';

const URL_ATTRIBUTES = new Set(['src', 'href', 'action', 'formaction', 'data', 'poster', 'srcset', 'ping', 'background', 'cite', 'manifest', 'xlink:href', 'longdesc', 'usemap', 'codebase', 'icon']);
const NETWORK_IDENTIFIERS = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts', 'Worker', 'SharedWorker', 'WebTransport', 'RTCPeerConnection']);
const NETWORK_PROPERTIES = new Set(['fetch', 'sendBeacon', 'serviceWorker']);
const DYNAMIC_CODE = new Set(['eval']);
const LOADING_TAGS = new Set(['script', 'img', 'link', 'iframe', 'object', 'embed', 'video', 'audio', 'source', 'track', 'form', 'base', 'meta']);
const STORAGE_IDENTIFIERS = new Set(['localStorage', 'sessionStorage', 'indexedDB', 'caches', 'BroadcastChannel']);
const STORAGE_MEMBERS = { navigator: new Set(['locks', 'storage']), document: new Set(['cookie']) };
const URL_STRING = /\b(?:https?|wss?|ftp):\/\/[^\s"'`<>]*[A-Za-z0-9]/;
const sha256 = (text) => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;

function attributesOf(text) {
  const attributes = [];
  for (const m of text.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    attributes.push({ name: m[1].toLowerCase(), value: m[2] ?? m[3] ?? m[4] ?? '' });
  }
  return attributes;
}

function cssReferences(css, where) {
  const found = [];
  for (const m of css.matchAll(/@import\b[^;]*/gi)) found.push({ kind: 'css-import', where, value: m[0].trim() });
  for (const m of css.matchAll(/url\(\s*(["']?)([^)"']*)\1\s*\)/gi)) {
    if (!m[2].startsWith('#')) found.push({ kind: 'css-url', where, value: m[2] });
  }
  return found;
}

export function declaredName(node) {
  const p = node.parent;
  return (ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p)
    || ts.isPropertyDeclaration(p) || ts.isBindingElement(p)) && p.name === node
    || ts.isPropertyAssignment(p) && p.name === node
    || ts.isShorthandPropertyAssignment(p) && p.name === node;
}

/** Syntax-level findings for one script text. */
function inspectScript(code) {
  const source = ts.createSourceFile('inline.js', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const networkApis = [];
  const storageReferences = [];
  const urlStrings = [];
  const visit = (node) => {
    if (ts.isStringLiteralLike(node) && URL_STRING.test(node.text)) urlStrings.push({ value: node.text });
    if (ts.isIdentifier(node) && !declaredName(node)) {
      const parent = node.parent;
      const isMemberName = ts.isPropertyAccessExpression(parent) && parent.name === node;
      if (!isMemberName && NETWORK_IDENTIFIERS.has(node.text)) networkApis.push({ api: node.text });
      else if (!isMemberName && DYNAMIC_CODE.has(node.text) && ts.isCallExpression(parent) && parent.expression === node) networkApis.push({ api: node.text });
      else if (!isMemberName && STORAGE_IDENTIFIERS.has(node.text)) storageReferences.push({ api: node.text });
    }
    if (ts.isPropertyAccessExpression(node)) {
      const name = node.name.text;
      if (NETWORK_PROPERTIES.has(name)) networkApis.push({ api: name });
      else if (STORAGE_IDENTIFIERS.has(name)) storageReferences.push({ api: name });
      else if (ts.isIdentifier(node.expression) && STORAGE_MEMBERS[node.expression.text]?.has(name)) storageReferences.push({ api: `${node.expression.text}.${name}` });
    }
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
      const name = node.argumentExpression.text;
      if (NETWORK_PROPERTIES.has(name) || NETWORK_IDENTIFIERS.has(name)) networkApis.push({ api: name });
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) networkApis.push({ api: 'import()' });
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'createElement') {
        const tag = node.arguments[0];
        if (tag !== undefined && ts.isStringLiteralLike(tag) && LOADING_TAGS.has(tag.text.toLowerCase())) networkApis.push({ api: `createElement(${tag.text.toLowerCase()})` });
      }
    }
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Function') networkApis.push({ api: 'new Function' });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { networkApis, storageReferences, urlStrings };
}

function parseCsp(html, scripts, styles, eventHandlers) {
  const problems = [];
  const meta = [...html.matchAll(/<meta\b([^>]*)>/gi)].map((m) => attributesOf(m[1])).find((a) => a.some((x) => x.name === 'http-equiv' && x.value.toLowerCase() === 'content-security-policy'));
  if (meta === undefined) {
    return { policy: undefined, directives: {}, problems: ['no Content-Security-Policy meta element'], scriptHashMatches: false, styleHashMatches: false };
  }
  const policy = meta.find((x) => x.name === 'content')?.value ?? '';
  const directives = {};
  for (const part of policy.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) directives[name.toLowerCase()] = values;
  }
  for (const required of ['default-src', 'connect-src', 'form-action', 'base-uri']) {
    const v = directives[required];
    if (v === undefined) problems.push(`${required} is missing`);
    else if (v.length !== 1 || v[0] !== "'none'") problems.push(`${required} must be 'none', got ${v.join(' ')}`);
  }
  for (const name of ['script-src', 'style-src']) {
    const v = directives[name];
    if (v === undefined) continue;
    for (const token of v) {
      if (!/^'sha(?:256|384|512)-[A-Za-z0-9+/=]+'$/.test(token)) problems.push(`${name} allows ${token}; only hash sources are accepted`);
    }
  }
  for (const name of Object.keys(directives)) {
    for (const token of directives[name]) {
      if (token === "'unsafe-inline'" || token === "'unsafe-eval'" || token === '*') problems.push(`${name} contains ${token}`);
    }
  }
  const inline = scripts.filter((s) => !s.hasSrc);
  if (inline.length !== 1) problems.push(`${inline.length} inline script elements; the policy pins exactly one`);
  if (eventHandlers.length > 0) problems.push(`event-handler attribute ${eventHandlers[0]} is blocked by the policy and is a second code path`);
  const scriptHashMatches = inline.length === 1 && (directives['script-src'] ?? []).includes(sha256(inline[0].text));
  const styleHashMatches = styles.length === 1 && (directives['style-src'] ?? []).includes(sha256(styles[0]));
  if (inline.length === 1 && !scriptHashMatches) problems.push('script-src does not contain the hash of the inline script');
  return { policy, directives, problems, scriptHashMatches, styleHashMatches };
}

/**
 * @param {string} html
 * @returns {{
 *   externalReferences: {kind: string, tag?: string, attr?: string, where?: string, value: string}[],
 *   networkApis: {api: string}[],
 *   storageReferences: {api: string}[],
 *   urlStrings: {value: string}[],
 *   scripts: {hasSrc: boolean, bytes: number, sha256: string}[],
 *   csp: {policy?: string, directives: Record<string, string[]>, problems: string[], scriptHashMatches: boolean, styleHashMatches: boolean},
 * }}
 */
export function scanStaticArtifact(html) {
  const scripts = [];
  const styles = [];
  const externalReferences = [];
  let markup = html.replace(/<!--[\s\S]*?-->/g, '');
  markup = markup.replace(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi, (_all, attrs, text) => {
    const hasSrc = attributesOf(attrs).some((a) => a.name === 'src');
    scripts.push({ hasSrc, text, bytes: Buffer.byteLength(text), sha256: sha256(text) });
    return `<script${attrs}></script>`;
  });
  markup = markup.replace(/<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi, (_all, attrs, text) => {
    styles.push(text);
    externalReferences.push(...cssReferences(text, 'style element'));
    return `<style${attrs}></style>`;
  });
  const eventHandlers = [];
  for (const tag of markup.matchAll(/<([a-zA-Z][^\s/>]*)([^>]*)>/g)) {
    const name = tag[1].toLowerCase();
    const attributes = attributesOf(tag[2]);
    const equiv = attributes.find((a) => a.name === 'http-equiv')?.value.toLowerCase();
    for (const { name: attr, value } of attributes) {
      if (attr.startsWith('on')) eventHandlers.push(`${name}[${attr}]`);
      if (URL_ATTRIBUTES.has(attr) && value !== '' && !value.startsWith('#')) externalReferences.push({ kind: 'attribute', tag: name, attr, value });
      if (attr === 'style') externalReferences.push(...cssReferences(value, `${name} style attribute`));
      if (attr === 'content' && equiv === 'refresh') externalReferences.push({ kind: 'meta-refresh', tag: name, attr, value });
    }
    if (name === 'link' || name === 'base') {
      for (const hrefless of attributes.filter((a) => a.name === 'href' && (a.value === '' || a.value.startsWith('#')))) externalReferences.push({ kind: 'attribute', tag: name, attr: hrefless.name, value: hrefless.value });
    }
  }
  const networkApis = [];
  const storageReferences = [];
  const urlStrings = [];
  for (const script of scripts.filter((s) => !s.hasSrc)) {
    const r = inspectScript(script.text);
    networkApis.push(...r.networkApis);
    storageReferences.push(...r.storageReferences);
    urlStrings.push(...r.urlStrings);
  }
  const unique = (items, key) => [...new Map(items.map((i) => [key(i), i])).values()];
  return {
    externalReferences,
    networkApis,
    storageReferences: unique(storageReferences, (s) => s.api),
    urlStrings: unique(urlStrings, (s) => s.value),
    scripts: scripts.map(({ hasSrc, bytes, sha256: hash }) => ({ hasSrc, bytes, sha256: hash })),
    csp: parseCsp(html, scripts, styles, eventHandlers),
  };
}
