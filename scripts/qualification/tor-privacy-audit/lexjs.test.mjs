// Unit tests for the JavaScript literal lexer used by the static detectors.
// Synthetic inputs only. These are Node results, not browser or Tor Browser evidence.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lexJs } from './lib/lexjs.mjs';

test('blanks string, template and regex bodies and keeps code positions', () => {
  const src = 'var a="navigator.userAgent",b=`x${navigator.platform}y`,c=/userAgent/g;navigator.hardwareConcurrency';
  const { code, literals } = lexJs(src);
  assert.equal(code.length, src.length);
  assert.ok(!code.includes('userAgent'), 'string and regex bodies are blanked');
  assert.ok(code.includes('navigator.platform'), 'template expression is code');
  assert.ok(code.includes('navigator.hardwareConcurrency'));
  assert.ok(literals.some((l) => l.kind === 'string' && l.text === 'navigator.userAgent'));
  assert.ok(literals.some((l) => l.kind === 'regex' && l.text === 'userAgent'));
});

test('handles escapes, nested templates and division versus regex', () => {
  const src = 'a="q\\"navigator.platform";b=1/2/3;c=`a${`b${navigator.plugins}`}`;d=x.y/2;e=(1)/2;';
  const { code, balanced } = lexJs(src);
  assert.ok(!code.includes('platform'));
  assert.ok(code.includes('navigator.plugins'));
  assert.ok(code.includes('1/2/3'), 'division stays code');
  assert.ok(balanced);
});

test('comments are removed from code and reported', () => {
  const src = 'a();// navigator.userAgent\n/* WebSocket */b();\n//# sourceMappingURL=x.js.map';
  const { code, comments } = lexJs(src);
  assert.ok(!code.includes('userAgent') && !code.includes('WebSocket'));
  assert.ok(comments.some((c) => c.includes('sourceMappingURL')));
});

test('reports desynchronisation instead of trusting unbalanced code', () => {
  assert.equal(lexJs('function f(){').balanced, false);
  assert.equal(lexJs('a="unterminated').balanced, true, 'an unterminated string ends at the newline or input end');
});

test('never throws on hostile input and always preserves length', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed; };
  const alphabet = ['"', "'", '`', '${', '}', '{', '/', '*', '\\', '\n', 'a', ' ', '(', ')', '[', ']', '//', '/*', '*/', 'return', 'x'];
  for (let n = 0; n < 2000; n += 1) {
    let s = '';
    const len = rnd() % 60;
    for (let i = 0; i < len; i += 1) s += alphabet[rnd() % alphabet.length];
    const r = lexJs(s);
    assert.equal(r.code.length, s.length);
  }
});
