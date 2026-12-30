import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { assertOfflineBundle } from '../offline-bundle-guard.mjs';

const [destination, ...extra] = process.argv.slice(2);
if (!destination || extra.length || destination.startsWith('-')) throw new Error('Usage: node tools/payment-journal-reader/build.mjs <new-output.html>');

const template = await readFile(new URL('template.html', import.meta.url), 'utf8');
const result = await build({
  configFile: false,
  envDir: false,
  publicDir: false,
  // Keep the standard decryption, import parser and typed errors. The reader
  // replaces only the app's message catalog with its own opaque diagnostic.
  resolve: { alias: [{
    find: /^(?:(?:\.\.\/)+|.*\/apps\/web\/src\/)i18n\/source(?:\.ts)?$/,
    replacement: fileURLToPath(new URL('messages.ts', import.meta.url)),
  }] },
  root: fileURLToPath(new URL('../../', import.meta.url)),
  build: {
    write: false,
    sourcemap: false,
    // Pinned like the offline recovery utility so a newer Vite default cannot change the emitted syntax silently.
    target: 'es2022',
    lib: { entry: fileURLToPath(new URL('reader.ts', import.meta.url)), name: 'GhostPayJournalReader', formats: ['iife'] },
  },
});
const outputs = (Array.isArray(result) ? result : [result]).flatMap((bundle) => {
  if (!bundle || typeof bundle !== 'object' || !('output' in bundle) || !Array.isArray(bundle.output)) {
    throw new Error('Unexpected Vite build result.');
  }
  return bundle.output;
});
if (outputs.length !== 1 || outputs[0].type !== 'chunk' || outputs[0].imports.length || outputs[0].dynamicImports.length) {
  throw new Error('Expected a self-contained reader script.');
}
const script = outputs[0].code;
// Network, storage, worker and dynamic import APIs, absolute URLs and a premature </script (shared with the recovery utility).
assertOfflineBundle(script, 'offline journal reader bundle');
if (/ghostId\./i.test(script)) throw new Error('Offline journal reader unexpectedly includes app catalog references.');
const style = template.match(/<style>([\s\S]*?)<\/style>/)?.[1];
if (!style || !template.includes('<!--CSP-->') || !template.includes('<!--SCRIPT-->')) {
  throw new Error('Cannot safely embed the reader.');
}
const hash = value => "'sha256-" + createHash('sha256').update(value).digest('base64') + "'";
const policy = [
  "default-src 'none'", 'script-src ' + hash(script), 'style-src ' + hash(style),
  "connect-src 'none'", "form-action 'none'", "base-uri 'none'",
].join('; ');
const html = template
  .replace('<!--CSP-->', () => '<meta http-equiv="Content-Security-Policy" content="' + policy + '">')
  .replace('<!--SCRIPT-->', () => '<script>' + script + '</script>');
if (/https?:\/\/|wss?:\/\//i.test(html)) throw new Error('Offline journal reader unexpectedly contains a URL.');
await writeFile(destination, html, { flag: 'wx' });
