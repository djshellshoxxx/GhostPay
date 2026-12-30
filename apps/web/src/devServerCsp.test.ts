import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import config from '../vite.config';

const html = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');

function devTransform(): (source: string) => string {
  const plugin = config.plugins?.flat().find((p) => typeof p === 'object' && p !== null && 'name' in p && p.name === 'ghostpay-dev-without-meta-csp');
  const hook: unknown = typeof plugin === 'object' && plugin !== null && 'transformIndexHtml' in plugin ? plugin.transformIndexHtml : undefined;
  if (typeof hook !== 'function') throw new Error('ghostpay-dev-without-meta-csp has no transformIndexHtml function');
  return hook as (source: string) => string;
}

describe('dev server: production CSP meta', () => {
  it('removes the multi-line CSP meta from index.html and nothing else', () => {
    expect(html).toMatch(/<meta\s+http-equiv="Content-Security-Policy"/);
    const out = devTransform()(html);
    expect(out).not.toContain('Content-Security-Policy');
    let at = 0;
    while (html[at] === out[at]) at += 1;
    const removed = html.slice(at, at + html.length - out.length);
    expect(removed).toMatch(/^<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]+"\s*\/>$/);
    expect(html.slice(at + removed.length)).toBe(out.slice(at));
  });
});
