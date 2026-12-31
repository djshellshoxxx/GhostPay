// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeServices } from '../../test/render';

const FLAG = 'VITE_GHOSTPAY_PRIVACY_POOLS_V1';
const nav = () => screen.getByRole('navigation', { name: 'Main' });

/** App reads the flag once when it loads, so each case loads a fresh module graph. */
async function renderFresh(): Promise<void> {
  vi.resetModules();
  const [{ App }, { ServicesContext }] = await Promise.all([import('../../App'), import('../../lib/services')]);
  render(<ServicesContext.Provider value={makeServices()}><App /></ServicesContext.Provider>);
}

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe('Privacy Pools opt-in flag (D1)', () => {
  it.each([undefined, '', '0', 'true'])('lists no Privacy Pools view when the flag is %s', async (value) => {
    if (value !== undefined) vi.stubEnv(FLAG, value);
    await renderFresh();
    expect(within(nav()).getByRole('button', { name: 'Settings' })).toBeTruthy();
    expect(within(nav()).queryByRole('button', { name: 'Privacy Pools' })).toBeNull();
  }, 60_000);

  it('lists it only when the build sets the flag to 1', async () => {
    vi.stubEnv(FLAG, '1');
    await renderFresh();
    expect(within(nav()).getByRole('button', { name: 'Privacy Pools' })).toBeTruthy();
  }, 60_000);
});
