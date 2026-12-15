import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { emitEmbedSri } from '../scripts/embed-sri.mjs';

const dirs: string[] = [];
const mk = () => {
  const d = mkdtempSync(join(tmpdir(), 'gp-sri-audit-'));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('AUD-P3-09: emitEmbedSri handles optional ghostpay-embed-v2.js', () => {
  it('emits content-addressed copy and immutable _headers entry for v2 when present while preserving v1 fields', () => {
    const d = mk();
    const v1Body = 'console.log("embed v1");\n';
    const v2Body = 'console.log("embed v2");\n';
    writeFileSync(join(d, 'ghostpay-embed-v1.js'), v1Body);
    writeFileSync(join(d, 'ghostpay-embed-v2.js'), v2Body);
    writeFileSync(join(d, '_headers'), '/*\n  X: y\n');

    const record = emitEmbedSri(d);
    const v2Sha = createHash('sha256').update(v2Body).digest('hex');
    const v2Sri = `sha384-${createHash('sha384').update(v2Body).digest('base64')}`;
    const v2File = `ghostpay-embed-v2.${v2Sha.slice(0, 12)}.js`;

    expect(record.v2).toEqual({
      file: v2File,
      alias: 'ghostpay-embed-v2.js',
      integrity: v2Sri,
      sha256: v2Sha,
    });
    expect(existsSync(join(d, v2File))).toBe(true);
    expect(readFileSync(join(d, v2File), 'utf8')).toBe(v2Body);
    const headers = readFileSync(join(d, '_headers'), 'utf8');
    expect(headers).toContain(`/${v2File}\n  Access-Control-Allow-Origin: *\n  Cross-Origin-Resource-Policy: cross-origin\n  Cache-Control: public, max-age=31536000, immutable`);
    expect(JSON.parse(readFileSync(join(d, 'embed-sri.json'), 'utf8'))).toEqual(record);
  });

  it('keeps v1-only output shape unchanged when ghostpay-embed-v2.js is absent', () => {
    const d = mk();
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, 'ghostpay-embed-v1.js'), 'console.log("v1 only");\n');
    const record = emitEmbedSri(d);
    expect('v2' in record).toBe(false);
  });
});
