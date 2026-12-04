import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..', '..');
const strip = (t: string): string => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const sources = readdirSync(here)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
  .map((f) => ({ f, text: strip(readFileSync(join(here, f), 'utf8')) }));

describe('P13-07 qualification boundary (dormant release behaviour)', () => {
  it('is not exported from the package entry, and no app imports it', () => {
    const index = readFileSync(join(pkgRoot, 'src', 'index.ts'), 'utf8');
    expect(index).not.toMatch(/qualification|zama-artifacts/);
    const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')) as { exports: Record<string, unknown> };
    expect(Object.keys(pkg.exports)).toEqual(['.']);
  });

  it('has no ambient egress, storage, logging, randomness or dynamic import; egress only through injected fetch', () => {
    const banned = [
      /\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /EventSource/, /sendBeacon/, /\blocalStorage\b/, /\bsessionStorage\b/,
      /\bindexedDB\b/, /\bconsole\./, /\bimport\s*\(/, /Math\.random/, /postMessage/, /@zama-fhe/,
    ];
    expect(sources.map((s) => s.f).sort()).toEqual(['authority.ts', 'composition.ts']);
    for (const { f, text } of sources) for (const re of banned) expect(re.test(text), `${f} matches ${String(re)}`).toBe(false);
    const art = strip(readFileSync(join(pkgRoot, 'src', 'backends', 'zama-artifacts.ts'), 'utf8'));
    // The provenance record names the SDK package as data; importing it is what is banned.
    for (const re of banned.filter((r) => !/fetch|zama/.test(String(r)))) expect(re.test(art), `zama-artifacts matches ${String(re)}`).toBe(false);
    expect(/from '@zama-fhe/.test(art)).toBe(false);
    expect(/\bfetch\s*\(/.test(art.replace(/o\.fetch\(/g, ''))).toBe(false);
  });

  it('never claims transport isolation and requires the marker', () => {
    const comp = sources.find((s) => s.f === 'composition.ts')?.text ?? '';
    expect(comp).toMatch(/perJobTransportIsolation: 'refused'/);
    expect(comp).toMatch(/settlement: 'refused'/);
    expect(comp).toMatch(/config\.marker === QUALIFICATION_ONLY/);
  });
});
