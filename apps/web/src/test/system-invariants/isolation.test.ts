import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = join(HERE, '../..');

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkTs(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

describe('GP-SYSTEM-INVARIANTS isolation boundaries', () => {
  it('independent model files import zero production modules', () => {
    const modelDir = join(HERE, 'model');
    const files = walkTs(modelDir);
    expect(files.length).toBeGreaterThanOrEqual(4);
    const importRe = /^\s*import\s+[\s\S]*?from\s+['"]([^'"]+)['"]/gm;
    const forbidden: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(importRe)) {
        const spec = m[1] ?? '';
        if (!spec.startsWith('./')) {
          forbidden.push(`${relative(HERE, f)} -> ${spec}`);
        }
      }
    }
    expect(forbidden).toEqual([]);
  });

  it('no production file under apps/web/src imports from src/test/system-invariants', () => {
    const allSrc = walkTs(WEB_SRC).filter((f) => {
      const rel = relative(WEB_SRC, f).replace(/\\/g, '/');
      return !rel.startsWith('test/') && !/\.test\.tsx?$/.test(rel);
    });
    expect(allSrc.length).toBeGreaterThan(20);
    const leaks: string[] = [];
    for (const f of allSrc) {
      const text = readFileSync(f, 'utf8');
      if (text.includes('system-invariants')) {
        leaks.push(relative(WEB_SRC, f));
      }
    }
    expect(leaks).toEqual([]);
  });

  it('all test-only system-invariants files forbid Math.random and dynamic code sinks', () => {
    const files = walkTs(HERE).filter((f) => !f.endsWith('isolation.test.ts'));
    const issues: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      if (/\bMath\.random\s*\(/.test(text)) issues.push(`${relative(HERE, f)}: Math.random`);
      if (/(?<![.\w$])eval\s*\(/.test(text)) issues.push(`${relative(HERE, f)}: eval`);
      if (/\bnew\s+Function\s*\(/.test(text)) issues.push(`${relative(HERE, f)}: new Function`);
    }
    expect(issues).toEqual([]);
  });
});
