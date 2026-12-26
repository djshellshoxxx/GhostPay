import { test as base } from '@playwright/test';

export { expect } from '@playwright/test';

// Specs that navigate to real public hostnames (always fulfilled or aborted by routes) must not reach a real host
// through speculative DNS lookups or preconnects either. Resolve every name except localhost to NOTFOUND; routed
// requests are intercepted before resolution and still work. Merges with the configured launch options, so the
// configured executable and arguments are kept.
export const test = base.extend<object, object>({
  launchOptions: [async ({ launchOptions, browserName }, use) => {
    if (browserName !== 'chromium') {
      await use(launchOptions);
      return;
    }
    await use({ ...launchOptions, args: [...(launchOptions.args ?? []), '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost'] });
  }, { scope: 'worker' }],
});
