import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// GP-P13-CV: the parent P13 boundary test scans only its own directory, so this one applies the same release rules to
// `settlement/` (dormant, no ambient network/storage/logging/SDK access, narrow imports).
const here = dirname(fileURLToPath(import.meta.url));
const sources = readdirSync(here)
  .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.testutil.ts'))
  .map((f) => ({ f, text: readFileSync(join(here, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '') }));

describe('P13 settlement verification boundary (GP-P13-CV)', () => {
  it('has production sources to check', () => {
    expect(sources.length).toBeGreaterThanOrEqual(1);
  });

  it('has no ambient network, storage, logging, timers, SDK or randomness access', () => {
    const banned = [
      /\bfetch\s*\(/, /XMLHttpRequest/, /WebSocket/, /EventSource/, /navigator\./, /\blocalStorage\b/,
      /\bsessionStorage\b/, /\bindexedDB\b/, /\bconsole\./, /@zama-fhe/, /@fhevm/, /\bimport\s*\(/, /Math\.random/,
      /postMessage/, /\bcrypto\.getRandomValues/, /\bDate\.now\b/, /\bnew Date\b/, /\bsetTimeout\b/, /\bprocess\./,
    ];
    for (const { f, text } of sources) {
      for (const re of banned) expect(re.test(text), `${f} matches ${String(re)}`).toBe(false);
    }
  });

  it('imports only viem, invoice-schema and this package', () => {
    for (const { f, text } of sources) {
      for (const m of text.matchAll(/from '([^']+)'/g)) {
        const spec = m[1] ?? '';
        expect(spec === 'viem' || (f === 'rpc-evidence.ts' && spec === 'viem/utils') || spec === '@ghostpay/invoice-schema' || spec.startsWith('.'), `${f}: ${spec}`).toBe(true);
      }
    }
  });

  it('is not imported by any release entry point', () => {
    const index = readFileSync(join(here, '..', '..', '..', 'index.ts'), 'utf8');
    expect(index).not.toMatch(/settlement/);
  });
});
