// @vitest-environment jsdom
// W4 / B4.5: leaving Home and coming back must not re-request the entry bundle, while the initial read keeps `no-cache`.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeServices, renderApp } from '../test/render';

const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const ENTRY = '/assets/index-home-release.js';

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  const script = document.createElement('script');
  script.type = 'module';
  script.setAttribute('src', ENTRY);
  document.head.appendChild(script);
});
afterEach(() => {
  cleanup();
  document.head.querySelectorAll(`script[src="${ENTRY}"]`).forEach((n) => { n.remove(); });
});

const nav = (): HTMLElement => screen.getByRole('navigation', { name: 'Main' });

describe('Home release check caching', () => {
  it('reads the entry script once with no-cache however many times Home is opened', async () => {
    const services = makeServices();
    const fetchFn = vi.fn<typeof services.fetchFn>((url, init) => (
      url.endsWith(ENTRY) ? Promise.resolve(new Response('abc')) : services.fetchFn(url, init)
    ));
    const user = userEvent.setup();
    renderApp({ ...services, fetchFn });
    await waitFor(() => { expect(screen.getByText(ABC)).toBeTruthy(); });
    for (let i = 0; i < 3; i++) {
      await user.click(within(nav()).getByRole('button', { name: 'Settings' }));
      await user.click(within(nav()).getByRole('button', { name: 'Home' }));
      await waitFor(() => { expect(screen.getByText(ABC)).toBeTruthy(); });
    }
    const reads = fetchFn.mock.calls.filter(([url]) => url.endsWith(ENTRY));
    expect(reads).toHaveLength(1);
    expect(reads[0]?.[1]).toMatchObject({
      cache: 'no-cache',
      mode: 'same-origin',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
    });
  });

  it('tries again on the next visit when the first read failed', async () => {
    let calls = 0;
    const services = makeServices();
    const fetchFn = vi.fn<typeof services.fetchFn>((url, init) => {
      if (!url.endsWith(ENTRY)) return services.fetchFn(url, init);
      calls++;
      return Promise.resolve(calls === 1 ? new Response('busy', { status: 503 }) : new Response('abc'));
    });
    const user = userEvent.setup();
    renderApp({ ...services, fetchFn });
    await waitFor(() => { expect(screen.getByText(/not available in this environment/)).toBeTruthy(); });
    await user.click(within(nav()).getByRole('button', { name: 'Settings' }));
    await user.click(within(nav()).getByRole('button', { name: 'Home' }));
    await waitFor(() => { expect(screen.getByText(ABC)).toBeTruthy(); });
    const reads = fetchFn.mock.calls.filter(([url]) => url.endsWith(ENTRY));
    expect(reads).toHaveLength(2);
  });
});
