# C10 native WebKit CSP gate reproduction

The existing `flows.spec.ts` receipt journey fails its unchanged zero-CSP-events assertion in WebKit 27.2, revision 2370. The full profile records seven `style-src-attr|inline` events; the lean profile records six. Firefox 157.0, revision 1555, passes the same journey in both profiles.

The failure occurs before the existing journey reaches its invoice-bound receipt export/import assertions. It remains a failed qualification gate. The separate C10 receipt lifecycle case records these events and tests signing and file round-trip behavior without claiming that the broader CSP or accessibility gates passed.

## Isolation results

1. A fresh WebKit application page records no CSP event on Home or after generating seller keys.
2. Opening the invoice form records five `style-src-attr|inline` events before any accessibility audit runs.
3. The same five events occur when axe is entirely disabled. Their bundled source location corresponds to React DOM's `document.createElement('select')` call.
4. A minimal local HTML document reproduces one event from `document.createElement('select')` alone, before appending the element. The document contains no React, GhostPay or axe code. Creating an `input` does not reproduce it. Firefox records zero events in every phase.

These observations support a native-control/engine cause. They do not establish whether the underlying WebKit implementation blocks an internal style or merely reports it. No application CSP relaxation, event allowlist, assertion change, browser downgrade or disabled host validation was used.

The exact sanitized minimal-document observations are saved in `browser-csp-reproduction.json`. The broader logs retain the failed gate and are identified by SHA-256 in `browser-results.json`.

## Minimal reproduction

Use the repository's pinned Playwright 1.64.1 and installed Firefox/WebKit engines. In this environment WebKit also requires the command-scoped library directory documented in `browser-qualification.md`. Save this module in the repository root and run it with Node. All requests are fulfilled locally by Playwright; no external server is needed.

```js
import { firefox, webkit } from '@playwright/test';

const reports = [];
for (const [engine, type] of Object.entries({ firefox, webkit })) {
  const browser = await type.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route('**/*', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><html><head><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy"
          content="default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'">
        </head><body><main>Local synthetic select fixture</main></body></html>`,
    }));
    await page.addInitScript(() => {
      window.c10CspEvents = [];
      document.addEventListener('securitypolicyviolation', (event) => {
        window.c10CspEvents.push({ directive: event.violatedDirective, blocked: event.blockedURI });
      });
    });
    await page.goto('http://localhost:4274/c10-select');
    const snapshot = () => page.evaluate(async () => {
      await new Promise((accept) => requestAnimationFrame(() => requestAnimationFrame(accept)));
      return [...window.c10CspEvents];
    });
    const before = await snapshot();
    await page.evaluate(() => { document.body.appendChild(document.createElement('input')); });
    const afterInput = await snapshot();
    await page.evaluate(() => { window.c10Select = document.createElement('select'); });
    const afterSelectCreation = await snapshot();
    await page.evaluate(() => {
      const option = document.createElement('option');
      option.textContent = 'Synthetic option';
      window.c10Select.appendChild(option);
      document.body.appendChild(window.c10Select);
    });
    const afterSelectAppend = await snapshot();
    reports.push({ engine, version: browser.version(), before, afterInput, afterSelectCreation, afterSelectAppend });
  } finally {
    await browser.close();
  }
}
console.log(JSON.stringify(reports, null, 2));
```

Expected observed result in the tested engines: Firefox has four empty event arrays; WebKit has empty arrays before and after input creation, then the same single `style-src-attr|inline` event after select creation and append. Browser versions are material to this result.

## Coordinator action

Preserve the broader failing gate. An authorized owner should reproduce the minimal case in the required CI image and determine an approved engine/test resolution. Chromium still requires an available pinned engine. Receipt workflow passes alone do not clear either blocker.
