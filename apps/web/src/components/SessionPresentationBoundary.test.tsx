// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AppShell } from '../AppShell';
import { notifyAppLock } from '../lib/appLock';
import type { ScanMatch } from '../lib/scanClient';
import { clearSession, importSession } from '../lib/session';
import { renderWith } from '../test/render';
import { AppContext, useApp, type AppState } from '../state';
import { SessionPresentationBoundary } from './SessionPresentationBoundary';

const TX = `0x${'b'.repeat(64)}`;
const BLOCK = `0x${'c'.repeat(64)}`;
const ADDRESS = `0x${'d'.repeat(40)}`;
const match: ScanMatch = {
  chainId: 84532,
  announcement: { id: `${BLOCK}:3`, transactionHash: TX, blockNumber: 120n, blockHash: BLOCK,
    logIndex: 3, schemeId: 1n, caller: `0x${'1'.repeat(40)}`, stealthAddress: ADDRESS,
    ephemeralPublicKey: `0x02${'2'.repeat(64)}`, metadata: '0x' },
  stealthAddress: ADDRESS,
  metadata: { kind: 'native', token: '0x', netAmount: 2500000n, viewTag: 5 },
  viaRouter: true, tagMatches: true, receipt: 'verified',
} as unknown as ScanMatch;

const first = { spendingKeyHex: '11'.repeat(32), viewingKeyHex: '22'.repeat(32), signingKeyHex: '33'.repeat(32) };
const second = { spendingKeyHex: '44'.repeat(32), viewingKeyHex: '55'.repeat(32), signingKeyHex: '66'.repeat(32) };
afterEach(() => { cleanup(); clearSession(); history.replaceState(null, '', '/'); });

it.each(['rapid reinstall', 'manual lock', 'idle lock'] as const)('revokes cached data and the old writer on %s, including off-route', (transition) => {
  importSession(first);
  let active!: AppState;
  function Probe() {
    active = useApp();
    return <output>{[active.fragment, active.matches[0]?.stealthAddress, active.sweepTarget?.match.stealthAddress].join('|')}</output>;
  }
  renderWith(<AppShell order={['home', 'about']} mainPrelude={<Probe />} />);
  const write = (state: AppState): void => {
    if (state.session === undefined) throw new Error('Session missing');
    state.setMatches([match], { session: state.session, chainId: match.chainId, startBlock: 100n });
    state.selectForSweep({ match, chainId: match.chainId });
    state.setFragment('#gpi=v1.private-test');
    state.announce('previous private notice');
  };
  const original = active;
  act(() => { write(original); });
  expect(active.scanSnapshot?.startBlock).toBe(100n);
  expect(screen.getByRole('main').textContent).toContain(ADDRESS);
  const away = screen.getByRole('navigation').querySelector<HTMLButtonElement>('[data-view="about"]');
  if (away === null) throw new Error('About navigation is unavailable');
  fireEvent.click(away);
  history.replaceState(null, '', '/#gpi=v1.private-test');
  act(() => {
    if (transition === 'rapid reinstall') { importSession(second); importSession(first); }
    else notifyAppLock(transition === 'manual lock' ? 'manual' : 'idle');
    write(original);
  });
  expect(active.fragment).toBeUndefined();
  expect(active.sweepTarget).toBeUndefined();
  expect(active.matches).toEqual([]);
  expect(active.scanSnapshot).toBeUndefined();
  expect(location.hash).toBe('');
  expect(document.body.textContent).not.toContain('previous private notice');
  act(() => { write(original); });
  expect(document.body.textContent).not.toContain(ADDRESS);
  expect(active.scanSnapshot).toBeUndefined();
  expect(active.fragment).toBeUndefined();
  act(() => { active.setMatches([match]); });
  expect(active.matches).toEqual([match]);
});

it('preserves fragment and URL hash only on idle lock when keepPlainFragmentOnIdle returns true', () => {
  const setFragment = vi.fn();
  const setMatches = vi.fn();
  const selectForSweep = vi.fn();
  const announce = vi.fn();
  const baseState = {
    matches: [match],
    setMatches,
    selectForSweep,
    setFragment,
    announce,
  } as unknown as AppState;
  const keep = vi.fn(() => true);
  history.replaceState(null, '', '/#gpi=v1.plain-test');
  let captured!: AppState;
  function Inner() {
    captured = useApp();
    return null;
  }
  renderWith(
    <AppContext.Provider value={baseState}>
      <SessionPresentationBoundary keepPlainFragmentOnIdle={keep}>
        <Inner />
      </SessionPresentationBoundary>
    </AppContext.Provider>,
  );
  expect(captured).toBeDefined();

  act(() => { notifyAppLock('idle'); });
  expect(keep).toHaveBeenCalled();
  expect(setFragment).not.toHaveBeenCalled();
  expect(location.hash).toBe('#gpi=v1.plain-test');
  expect(setMatches).toHaveBeenCalledWith([]);
  expect(selectForSweep).toHaveBeenCalledWith(undefined);
  expect(announce).toHaveBeenCalledWith('');

  act(() => { notifyAppLock('manual'); });
  expect(setFragment).toHaveBeenCalledWith(undefined);
  expect(location.hash).toBe('');
});
