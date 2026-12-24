#!/usr/bin/env node
// Deterministic single-file HTML builder for the standalone GhostPay Offline Recovery Utility.
// Usage: node tools/offline-recovery/build.mjs <new-output.html>
// Refuses to overwrite an existing output path (flag: 'wx').
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const here = dirname(fileURLToPath(import.meta.url));
const ENTRY = resolve(here, 'app.ts');
const TEMPLATE = resolve(here, 'template.html');

function sha256Base64(text) {
  return createHash('sha256').update(text, 'utf8').digest('base64');
}

export async function buildOfflineRecoveryHtml() {
  const result = await build({
    root: here,
    configFile: false,
    envDir: false,
    publicDir: false,
    logLevel: 'silent',
    build: {
      write: false,
      sourcemap: false,
      minify: true,
      target: 'es2022',
      lib: {
        entry: ENTRY,
        name: 'GhostPayOfflineRecovery',
        formats: ['iife'],
        fileName: () => 'app.iife.js',
      },
    },
  });

  const chunks = (Array.isArray(result) ? result : [result]).flatMap((r) =>
    'output' in r ? r.output : [],
  );
  if (chunks.length !== 1 || chunks[0]?.type !== 'chunk') {
    throw new Error(`Expected exactly 1 bundled JS chunk, got ${chunks.length}`);
  }
  if (chunks[0].imports.length || chunks[0].dynamicImports.length) {
    throw new Error('Refusing build: external imports in offline script');
  }
  const bundleCode = chunks[0].code.trim();
  if (/<\/script/i.test(bundleCode)) {
    throw new Error('Refusing build: bundled JS contains an unsafe </script sequence');
  }
  if (/@ghostpay\//.test(bundleCode)) {
    throw new Error('Refusing build: bundled JS must not reference @ghostpay/* packages');
  }
  if (/https?:\/\/|wss?:\/\//i.test(bundleCode)) {
    throw new Error('Refusing build: bundled JS contains an external URL');
  }

  const template = readFileSync(TEMPLATE, 'utf8');
  const styleMatch = template.match(/<style>([\s\S]*?)<\/style>/);
  if (styleMatch === null) {
    throw new Error('Template is missing inline <style> block');
  }
  if (!template.includes('<!--CSP_META-->') || !template.includes('<script>/*APP_BUNDLE*/</script>')) {
    throw new Error('Template is missing required CSP or script placeholders');
  }

  const styleHash = sha256Base64(styleMatch[1]);
  const scriptHash = sha256Base64(bundleCode);
  const cspContent =
    `default-src 'none'; script-src 'sha256-${scriptHash}'; style-src 'sha256-${styleHash}'; `
    + `connect-src 'none'; form-action 'none'; base-uri 'none'`;
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${cspContent}">`;

  // Use function replacers so `$` patterns inside minified JS are never interpreted as backreferences!
  const html = template
    .replace('<!--CSP_META-->', () => cspMeta)
    .replace('<script>/*APP_BUNDLE*/</script>', () => `<script>${bundleCode}</script>`);

  if (/https?:\/\/|wss?:\/\//i.test(html)) {
    throw new Error('Refusing build: final HTML contains an external URL');
  }

  const sha256Hex = createHash('sha256').update(html, 'utf8').digest('hex');
  return { html, sha256Hex, cspContent, scriptHash, styleHash };
}

async function main(argv) {
  const outArg = argv[0];
  if (outArg === undefined || argv.length !== 1 || outArg.startsWith('-')) {
    process.stderr.write('Usage: node tools/offline-recovery/build.mjs <new-output.html>\n');
    return 2;
  }
  const outPath = resolve(process.cwd(), outArg);
  const { html, sha256Hex } = await buildOfflineRecoveryHtml();
  writeFileSync(outPath, html, { encoding: 'utf8', flag: 'wx' });
  process.stdout.write(`${sha256Hex}  ${outPath}\n`);
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
