#!/usr/bin/env node
// Publishes the embed SDK under an immutable, content-addressed file name and writes its SRI string (S3-10).
// dist/ghostpay-embed-v1.<sha256 prefix>.js  is the file merchants should pin; dist/ghostpay-embed-v1.js stays as a
// documented MOVING alias. dist/embed-sri.json records the SHA-384 SRI value to publish in the release notes.
import { appendFileSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './isMain.mjs';

function emitArtifact(distDir, aliasName, headersPath) {
  const alias = join(distDir, aliasName);
  const bytes = readFileSync(alias);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const integrity = `sha384-${createHash('sha384').update(bytes).digest('base64')}`;
  const stem = aliasName.replace(/\.js$/, '');
  const file = `${stem}.${sha256.slice(0, 12)}.js`;
  copyFileSync(alias, join(distDir, file));
  if (existsSync(headersPath)) {
    appendFileSync(headersPath, `\n# Immutable, content-addressed copy of the embed SDK (pin this one with its SRI value).\n/${file}\n  Access-Control-Allow-Origin: *\n  Cross-Origin-Resource-Policy: cross-origin\n  Cache-Control: public, max-age=31536000, immutable\n`);
  }
  return { file, alias: aliasName, integrity, sha256 };
}

export function emitEmbedSri(distDir) {
  const alias = join(distDir, 'ghostpay-embed-v1.js');
  if (!existsSync(alias)) throw new Error('dist/ghostpay-embed-v1.js is missing');
  const headers = join(distDir, '_headers');
  const v1 = emitArtifact(distDir, 'ghostpay-embed-v1.js', headers);
  const v2Alias = join(distDir, 'ghostpay-embed-v2.js');
  const v2 = existsSync(v2Alias) ? emitArtifact(distDir, 'ghostpay-embed-v2.js', headers) : undefined;
  const record = v2 === undefined ? v1 : { ...v1, v2 };
  writeFileSync(join(distDir, 'embed-sri.json'), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

if (isMain(import.meta.url)) {
  const r = emitEmbedSri(fileURLToPath(new URL('../dist', import.meta.url)));
  console.log(`embed SDK: ${r.file}\n  integrity="${r.integrity}" crossorigin="anonymous"`);
}
