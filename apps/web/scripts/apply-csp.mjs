#!/usr/bin/env node
// Post-build step for GHOSTPAY_CONNECT_ORIGINS (S3-11; npm run build -> postbuild, after scan-bundle.mjs). Narrows the
// broad connect-src of the built meta CSP and `_headers` to 'self' plus the configured origins (rules: csp.mjs).
// Unset or blank: nothing is read or written. Set but with nothing to replace: fails, so a build never looks narrowed
// while it is not. It runs after the scan because the scan refuses any other host name in a built page.
// Usage: node scripts/apply-csp.mjs [dist dir]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROAD, applyConnectSrc, parseOrigins } from './csp.mjs';

try {
  const origins = parseOrigins(process.env['GHOSTPAY_CONNECT_ORIGINS']);
  if (origins.length > 0) {
    const dist = process.argv[2] ?? fileURLToPath(new URL('../dist', import.meta.url));
    // Read and check both files before writing either.
    const outputs = ['index.html', '_headers'].map((name) => {
      const path = join(dist, name);
      const text = readFileSync(path, 'utf8');
      if (text.split(`${BROAD};`).length !== 2) throw new Error(`${name} does not carry exactly one "${BROAD};" to replace`);
      return [path, applyConnectSrc(text, origins)];
    });
    for (const [path, text] of outputs) writeFileSync(path, text);
    console.log(`CSP narrowed: connect-src is 'self' plus ${String(origins.length)} configured origin(s) in index.html and _headers.`);
  }
} catch (error) {
  console.error(`apply-csp FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
