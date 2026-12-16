// A small clean Pages site in memory, shaped like the real lean artifact, for detector unit tests and mutation
// controls. Synthetic: no real keys, hosts or addresses.
import { siteFromObject } from './site.mjs';

const CSP_APP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' https: wss:; object-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'self'";
const CSP_STATIC = "default-src 'self'; script-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const page = (csp, body) => `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="referrer" content="no-referrer" />
    <meta
      http-equiv="Content-Security-Policy"
      content="${csp}"
    />
    <title>Synthetic</title>
    <link rel="icon" type="image/svg+xml" href="./favicon.svg" />
    <link rel="stylesheet" href="./appearance.css" />
    <link rel="stylesheet" href="./help.css" />
  </head>
  <body>
${body}
  </body>
</html>
`;

export function syntheticSite() {
  const index = page(CSP_APP, '    <div id="root"></div>\n    <script type="module" crossorigin src="./assets/index-AAAA1111.js"></script>\n    <noscript><a href="help.html">Help</a></noscript>');
  return siteFromObject({
    'index.html': index,
    'help.html': page(CSP_STATIC, '    <main><a href="https://github.com/example/project" rel="noopener noreferrer">project</a><a href="privacy.html">privacy</a></main>'),
    'privacy.html': page(CSP_STATIC, '    <main><a href="help.html">help</a></main>'),
    'appearance.css': ':root{--sans:system-ui,sans-serif;--mono:ui-monospace,monospace}body{font-family:var(--sans)}\n',
    'help.css': 'main{max-width:60rem}\n',
    'favicon.svg': '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path d="M0 0h8v8z"/></svg>',
    'build-info.json': JSON.stringify({ app: 'ghostpay-web', version: '0.1.0', commit: 'a'.repeat(40), pagesOrigin: null, manifestsSha256: 'b'.repeat(64) }),
    'assets/index-AAAA1111.js': [
      'const NS="http://www.w3.org/2000/svg",lang=globalThis.navigator?.languages;',
      // Two reads each: the reviewed main-equivalent bound (lib/policy.mjs), so one more read is a real "third read".
      'function ctx(c){return c.getContext(`2d`,{willReadFrequently:!0})}function px(c){return c.getImageData(0,0,1,1)}',
      'function ctx2(c){return c.getContext(`2d`,{willReadFrequently:!0})}function px2(c){return c.getImageData(0,0,8,8)}',
      'const k="ghostpay.settings.v1",j="ghostpay-wallet-attempt-journal",lock="ghostpay.app-lock.v1";',
      'const help="The app never reads navigator.userAgent or opens a WebSocket";',
      'async function rpc(u,b){return fetch(u,{method:`POST`,body:b,referrerPolicy:`no-referrer`,credentials:`omit`})}',
      'new BroadcastChannel(lock);console.error(`GhostPay: caught render error (TypeError)`);',
      'const root={onCaughtError:1,onUncaughtError:1};',
    ].join('\n'),
    'assets/scanner.worker-BBBB2222.js': 'self.onmessage=e=>{self.postMessage({type:`done`,n:e.data.n|0})};\n',
    'assets/style-CCCC3333.css': '.a{color:#123}\n',
  }, 'synthetic');
}
