import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Page } from '@playwright/test';
import type { AxeResults } from 'axe-core';
import { CONFIRMED, expect, test } from './railgun/app';
import { loadKeysAndInvoice, makeRequest } from './railgun/seller';

const AXE_SOURCE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');

/**
 * All default rules of axe on the whole document. The helper of the other specs reads the name of the view from the
 * navigation, and that is hidden while a question of the app is open.
 */
async function expectAccessible(page: Page, state: string): Promise<void> {
  await page.evaluate(AXE_SOURCE);
  // A button that stops to wait fades to its colour in 120 ms. Its text has the new colour at once, so axe would measure a pair that
  // the finished page does not have.
  await page.evaluate(() => Promise.allSettled(document.getAnimations().filter((a) => a instanceof CSSTransition).map((a) => a.finished)));
  const found = await page.evaluate(async () => {
    const { passes, violations } = await (window as unknown as { axe: { run: (context: Document) => Promise<AxeResults> } }).axe.run(document);
    return { passes: passes.length, violations: violations.map((v) => `${v.id} (${v.impact ?? 'no impact'}): ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`) };
  });
  expect(found.passes, `${state}: axe looked at the page`).toBeGreaterThan(0);
  expect(found.violations, state).toEqual([]);
}

/** No sideways scroll, no control outside of the screen, and every control at least 44 px in both directions. */
async function expectFits(page: Page, state: string): Promise<void> {
  const found = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const root = document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]') ?? document;
    const controls = [...root.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, summary')].filter((e) => e.checkVisibility() && (root !== document || e.closest('main') !== null));
    const wrong = controls.flatMap((e) => {
      const own = e.getBoundingClientRect();
      // The label of a box or a file field is part of what a finger can press.
      const label = e instanceof HTMLInputElement && ['checkbox', 'radio', 'file'].includes(e.type) ? e.labels?.[0]?.getBoundingClientRect() ?? own : own;
      const size = [Math.max(own.right, label.right) - Math.min(own.left, label.left), Math.max(own.bottom, label.bottom) - Math.min(own.top, label.top)] as const;
      const name = `${e.tagName.toLowerCase()} "${(e.getAttribute('aria-label') ?? e.textContent).trim().slice(0, 40)}"`;
      return [
        ...(own.left < -1 || own.right > width + 1 ? [`${name} is outside: ${own.left.toFixed(0)} to ${own.right.toFixed(0)}`] : []),
        ...(Math.min(...size) < 43.9 ? [`${name} is ${size.map((n) => n.toFixed(0)).join(' x ')}`] : []),
      ];
    });
    const over = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - width;
    return { controls: controls.length, wrong: over > 0 ? [`sideways scroll of ${String(over)} px`, ...wrong] : wrong };
  });
  expect(found.controls, `${state}: the page has controls`).toBeGreaterThan(0);
  expect(found.wrong, state).toEqual([]);
}

test('RT-E09: wallet, words, deposit, balance, request and review fit the screen and pass axe', async ({ site, locale }, info) => {
  const arabic = locale === 'ar';
  const look = async (state: string): Promise<void> => {
    await expectFits(app.page, state);
    await expectAccessible(app.page, state);
  };
  const user = await site.person('user');
  const app = await user.open(false);
  const { page } = app;
  expect(await page.evaluate(() => innerWidth), 'the screen of the project').toBe(info.project.use.viewport?.width);
  await expect(page.locator('html')).toHaveAttribute('dir', arabic ? 'rtl' : 'ltr');
  const link = await loadKeysAndInvoice(app, '3');
  await app.go('railgun.nav');
  await app.create(look);
  await app.connect(look);
  await look('empty wallet');

  await app.compose('deposit', '10');
  await look('review of a deposit');
  await app.authorize();
  await expect(app.disclosure).toBeVisible();
  await look('question before a request');
  await app.handOff(2);
  await app.expectResult(CONFIRMED);
  await look('result');
  await app.toWallet();
  await app.expectBalance('9.975');
  await look('wallet with a balance');

  await makeRequest(app, link);
  await look('wallet with a signed request');
  await app.compose('withdrawal', '2', user.wallet.account.address);
  await look('review of a withdrawal');
  expect(user.wallet.asked, 'the approval and the deposit only').toHaveLength(2);
});

test('control: the layout check sees a small control, a control outside of the screen and a sideways scroll', async ({ openSite }) => {
  const { page } = await (await (await openSite('default')).person('visitor', '0')).open(false);
  const add = (text: string, size: Readonly<Record<string, string>>): Promise<void> => page.evaluate(([name, style]) => {
    const button = document.querySelector('main')?.appendChild(document.createElement('button'));
    if (button === undefined) throw new Error('no main part');
    button.textContent = name;
    Object.assign(button.style, style);
  }, [text, size] as const);
  await add('small one', { width: '20px', height: '20px' });
  await expect(expectFits(page, 'control')).rejects.toThrow(/small one.*is 20 x 20/);
  await add('wide one', { width: '3000px', height: '50px' });
  await expect(expectFits(page, 'control')).rejects.toThrow(/wide one.*is outside/);
  await expect(expectFits(page, 'control')).rejects.toThrow(/sideways scroll of \d+ px/);
});
