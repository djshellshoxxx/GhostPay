// Unit tests for the tolerant HTML tokenizer and the reference classifier. Synthetic inputs only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cssRefs, decodeEntities, htmlRefs, parseHtml } from './lib/html.mjs';

test('parses quoted, single-quoted, unquoted and mixed-case attributes', () => {
  const p = parseHtml('<LINK REL=stylesheet HREF=//cdn.example/x.css><img src=\'a.png\' alt="x y"><a href="b" target=_blank>');
  const link = p.elements.find((e) => e.tag === 'link');
  assert.equal(link.attrs.href, '//cdn.example/x.css');
  assert.equal(link.attrs.rel, 'stylesheet');
  assert.equal(p.elements.find((e) => e.tag === 'img').attrs.src, 'a.png');
  assert.equal(p.elements.find((e) => e.tag === 'a').attrs.target, '_blank');
});

test('decodes entities in attribute values before classification', () => {
  assert.equal(decodeEntities('&#104;ttps&colon;//a&amp;b&#x2F;c'), 'https://a&b/c');
  const refs = htmlRefs(parseHtml('<script src="&#104;ttps://evil.example/x.js"></script>'));
  assert.deepEqual(refs.map((r) => [r.tag, r.attr, r.value]), [['script', 'src', 'https://evil.example/x.js']]);
});

test('script and style bodies are raw text, comments are skipped', () => {
  const p = parseHtml('<!-- <img src="http://hidden.example/a.png"> --><script>var a="<img src=http://x.example/>";</script><style>a{b:url(http://y.example/z)}</style>');
  assert.equal(p.elements.filter((e) => e.tag === 'img').length, 0);
  assert.equal(p.scripts.length, 1);
  assert.match(p.scripts[0].text, /img src/);
  assert.equal(p.styles.length, 1);
});

test('collects every resource-loading attribute kind', () => {
  const html = [
    '<img srcset="a.png 1x, https://t.example/b.png 2x">', '<video poster="//p.example/p.png"></video>',
    '<form action="https://f.example/"></form>', '<meta http-equiv="refresh" content="0; url=https://r.example/">',
    '<base href="https://b.example/">', '<object data="https://o.example/x"></object>', '<iframe src="https://i.example/"></iframe>',
    '<div style="background:url(https://s.example/i.png)"></div>', '<link rel="preconnect" href="https://pc.example">',
    '<a ping="https://ping.example/" href="x">', '<svg><use href="https://u.example/s.svg#a"></use></svg>',
  ].join('');
  const urls = htmlRefs(parseHtml(html)).map((r) => r.value).filter((v) => /example/.test(v)).sort();
  assert.deepEqual(urls, [
    '//p.example/p.png', 'https://b.example/', 'https://f.example/', 'https://i.example/', 'https://o.example/x',
    'https://pc.example', 'https://ping.example/', 'https://r.example/', 'https://s.example/i.png', 'https://t.example/b.png',
    'https://u.example/s.svg#a',
  ]);
});

test('css references: import, url(), font-face, escapes in quotes', () => {
  const r = cssRefs('@import "https://a.example/a.css";@import url(//b.example/b.css);a{background:URL( \'https://c.example/c.png\' )}@font-face{font-family:x;src:url(./f.woff2)}b{c:url(data:image/png;base64,AA==)}');
  assert.deepEqual(r.urls.sort(), ['./f.woff2', '//b.example/b.css', 'data:image/png;base64,AA==', 'https://a.example/a.css', 'https://c.example/c.png']);
  assert.equal(r.fontFaces, 1);
  assert.equal(r.imports, 2);
});

test('hostile input never throws', () => {
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
  const parts = ['<', '>', '"', "'", '=', ' ', '<a href=', '<script>', '</script>', '<!--', '-->', '&#', '&amp;', 'x', '\n', '<img src=', 'url(', ')', '@import'];
  for (let n = 0; n < 2000; n += 1) {
    let s = '';
    for (let i = 0; i < rnd() % 40; i += 1) s += parts[rnd() % parts.length];
    htmlRefs(parseHtml(s));
    cssRefs(s);
  }
});
