// @vitest-environment jsdom
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSession } from './lib/session';
import { renderApp, setHash } from './test/render';

const rectDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect');
const scrollDescriptor = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');

beforeEach(() => {
  vi.stubGlobal('innerHeight', 640);
  clearSession();
  window.localStorage.clear();
  setHash('');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const [name, descriptor] of [['scrollIntoView', scrollDescriptor], ['getBoundingClientRect', rectDescriptor]] as const) {
    if (descriptor === undefined) Reflect.deleteProperty(Element.prototype, name);
    else Object.defineProperty(Element.prototype, name, descriptor);
  }
});

describe('AppShell navigation scrolling (C6 H1)', () => {
  it('scrolls short views into view with block: nearest on navigation while keeping focus on main and without scrolling on initial mount', async () => {
    const scrollCalls: Array<{ readonly tag: string; readonly arg: boolean | ScrollIntoViewOptions | undefined }> = [];
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value(this: Element, arg?: boolean | ScrollIntoViewOptions) {
        scrollCalls.push({ tag: this.tagName.toLowerCase(), arg });
      },
    });
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top: 650, bottom: 850, left: 0, right: 320, width: 320, height: 200, x: 0, y: 650, toJSON: () => ({}) }),
    });

    const user = userEvent.setup();
    renderApp();
    expect(scrollCalls).toEqual([]);

    const nav = screen.getByRole('navigation', { name: 'Main' });
    await user.click(within(nav).getByRole('button', { name: 'Scan and receive' }));
    expect(document.activeElement).toBe(screen.getByRole('main'));
    expect(scrollCalls).toEqual([{ tag: 'main', arg: { block: 'nearest' } }]);
    expect(screen.getByText('Testnet only')).toBeTruthy();
  });

  it('scrolls only an off-screen heading on tall views so visible headers and the testnet badge stay put', async () => {
    const scrollCalls: Array<{ readonly tag: string; readonly arg: boolean | ScrollIntoViewOptions | undefined }> = [];
    let headingRect = { top: 660, bottom: 700, left: 0, right: 320, width: 320, height: 40, x: 0, y: 660, toJSON: () => ({}) };

    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      configurable: true,
      value(this: Element, arg?: boolean | ScrollIntoViewOptions) {
        scrollCalls.push({ tag: this.tagName.toLowerCase(), arg });
      },
    });
    Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
      configurable: true,
      value(this: Element) {
        if (this.tagName.toLowerCase() === 'main') {
          return { top: 640, bottom: 1800, left: 0, right: 320, width: 320, height: 1160, x: 0, y: 640, toJSON: () => ({}) };
        }
        if (this.tagName.toLowerCase() === 'h2') return headingRect;
        return { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
      },
    });

    const user = userEvent.setup();
    renderApp();
    const nav = screen.getByRole('navigation', { name: 'Main' });

    // Off-screen heading on a tall view -> scroll heading with block: nearest.
    await user.click(within(nav).getByRole('button', { name: 'Sweep' }));
    expect(scrollCalls).toEqual([{ tag: 'h2', arg: { block: 'nearest' } }]);

    // Heading already visible on a tall view -> do not scroll.
    scrollCalls.length = 0;
    headingRect = { top: 180, bottom: 220, left: 0, right: 320, width: 320, height: 40, x: 0, y: 180, toJSON: () => ({}) };
    await user.click(within(nav).getByRole('button', { name: 'Settings' }));
    expect(scrollCalls).toEqual([]);
  });

  it('works cleanly when scrollIntoView is absent in jsdom', async () => {
    Reflect.deleteProperty(Element.prototype, 'scrollIntoView');
    const user = userEvent.setup();
    renderApp();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    await user.click(within(nav).getByRole('button', { name: 'Scan and receive' }));
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });
});
