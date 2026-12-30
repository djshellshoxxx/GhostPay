/**
 * Serves `dist-privacypools/` with the response headers the build itself ships in `_headers`, the way a static host that
 * honours that file would. The dev server and `vite preview` send no CSP, so worker and WebAssembly refusals would not
 * show there.
 */
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DIST = fileURLToPath(new URL('../dist-privacypools', import.meta.url));

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8',
};

interface Rule {
  readonly pattern: string;
  readonly headers: readonly (readonly [string, string])[];
}

export function parseHeaderRules(text: string): Rule[] {
  const rules: { pattern: string; headers: [string, string][] }[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      rules.push({ pattern: line.trim(), headers: [] });
      continue;
    }
    const at = line.indexOf(':');
    const rule = rules.at(-1);
    if (rule === undefined || at < 0) throw new Error(`Unreadable _headers line: ${line}`);
    rule.headers.push([line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim()]);
  }
  return rules;
}

/** Every matching rule applies; a header named twice is joined, which for CSP means both policies are enforced. */
export function headersFor(rules: readonly Rule[], path: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const { pattern, headers } of rules) {
    const matches = pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern;
    if (!matches) continue;
    for (const [name, value] of headers) out[name] = out[name] === undefined ? value : `${out[name]}, ${value}`;
  }
  return out;
}

export interface Site {
  readonly origin: string;
  close(): Promise<void>;
}

/** A page-context script for checking what the page itself, not the DevTools protocol, is allowed to do. */
const PAGE_PROBE = `WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])).then(
  () => { document.documentElement.dataset.wasm = 'allowed'; },
  () => { document.documentElement.dataset.wasm = 'blocked'; },
);`;
export const PAGE_PROBE_PATH = '/__qualification/page-wasm-probe.js';

export async function startSite(root: string = DIST): Promise<Site> {
  if (!existsSync(join(root, 'index.html'))) {
    throw new Error(`No build in ${root}. Run npm run build:privacy-pools -w @ghostpay/web first.`);
  }
  const rules = parseHeaderRules(readFileSync(join(root, '_headers'), 'utf8'));
  const server = createServer((request, response) => {
    const requested = decodeURIComponent((request.url ?? '/').split('?')[0]!);
    const path = requested === '/' ? '/index.html' : requested;
    const file = normalize(join(root, path));
    const body = path === PAGE_PROBE_PATH ? PAGE_PROBE
      : file.startsWith(root + sep) && existsSync(file) && extname(file) !== '' ? readFileSync(file) : undefined;
    const headers = headersFor(rules, path);
    if (body === undefined) {
      response.writeHead(404, headers).end();
      return;
    }
    response.writeHead(200, { ...headers, 'content-type': TYPES[extname(path)] ?? 'application/octet-stream' }).end(body);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('No port for the qualification site.');
  return {
    origin: `http://127.0.0.1:${String(address.port)}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }),
  };
}
