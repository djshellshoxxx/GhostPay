// @vitest-environment jsdom
// W4 / B4.5: leaving Home and coming back must not download the entry bundle again.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeServices, renderApp } from '../test/render';

const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  const script = document.createElement('script');
  script.type = 'module';
  script.setAttribute('src', '/assets/index-home-release.js');
  document.head.appendChild(script);
});
afterEach(() => {
  cleanup();
  document.head.querySelectorAll('script[src="/assets/index-home-release.js"]').forEach((n) => { n.remove(); });
});

const nav = (): HTMLElement => screen.getByRole('navigation', { name: 'Main' });

describe('Home release check', () => {
  it('reads the entry script once however many times Home is opened', async () => {
    const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() => Promise.resolve(new Response('abc')));
    const user = userEvent.setup();
    renderApp(makeServices({ fetchFn }));
    await waitFor(() => { expect(screen.getByText(ABC)).toBeTruthy(); });
    for (let i = 0; i < 3; i++) {
      await user.click(within(nav()).getByRole('button', { name: 'Settings' }));
      await user.click(within(nav()).getByRole('button', { name: 'Home' }));
      await waitFor(() => { expect(screen.getByText(ABC)).toBeTruthy(); });
    }
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('tries again on the next visit when the first read failed', async () => {
    let calls = 0;
    const fetchFn = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(() => {
      calls++;
      return Promise.resolve(calls === 1 ? new Response('busy', { status: 503 }) : new Response('abc'));
    });
    const user = userEvent.setup();
    renderApp(makeServices({ fetchFn }));
    await waitFor(() => { expect(screen.getByText(/not available in this environment/)).toBeTruthy(); });
    await user.click(within(nav()).getByRole('button', { name: 'Settings' }));
    await user.click(within(nav()).getByRole('button', { name: 'Home' }));
    await waitFor(() => { expect(screen.getByText(ABC)).toBeTruthy(); });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
