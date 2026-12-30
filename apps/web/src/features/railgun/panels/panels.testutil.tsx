import { act, cleanup, render, screen, type RenderResult } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import axe from 'axe-core';
import { afterEach, expect } from 'vitest';
import type { ReactNode } from 'react';
import type { MessageKey } from '../../../i18n/catalog';
import { SOURCE_TRANSLATOR } from '../../../i18n/context';
import type { MessageValues } from '../../../i18n/message';
import { createFakeController, type FakeController } from '../controller.testutil';
import { PHASE_KEYS } from '../contract';
import { BANNED_COPY } from '../ui/fixtures.testutil';
import { RailgunPanels } from './RailgunPanels';

// jsdom has its own Uint8Array, and the TextEncoder of Node returns the one of Node. The recovery codec of the fixtures checks
// `instanceof Uint8Array`, so the encoder gives bytes of this realm here. Test environment only; a browser has one realm.
if (!(new TextEncoder().encode('') instanceof Uint8Array)) {
  const Outer = TextEncoder;
  globalThis.TextEncoder = class extends Outer { override encode(text?: string): ReturnType<TextEncoder['encode']> { return new Uint8Array(super.encode(text)); } };
}

afterEach(() => { cleanup(); });

/** English text of `railgun.<key>`. */
export const tx = (key: string, values?: MessageValues): string => SOURCE_TRANSLATOR.t(`railgun.${key}` as MessageKey, values);

type Shown = Parameters<FakeController['show']>[0];
export interface Mounted extends Omit<FakeController, 'show' | 'patch'>, RenderResult {
  readonly user: UserEvent;
  readonly show: (s: Shown) => void;
  readonly patch: FakeController['patch'];
  /** Changes the snapshot as the flow does it: React renders when it wants to, not at once as in `patch`. */
  readonly patchLikeFlow: FakeController['patch'];
  /** Names of the actions so far, without the ones that every view may use. */
  readonly called: () => string[];
}

/** The whole view on the scripted controller. */
export async function mount(start: Shown = 'ready', wrap: (ui: ReactNode) => ReactNode = (ui) => ui): Promise<Mounted> {
  const fake = await createFakeController(start);
  const user = userEvent.setup();
  const view = render(wrap(<RailgunPanels controller={fake.controller} />));
  return {
    ...fake, ...view, user,
    show: (s) => { act(() => { fake.show(s); }); },
    patch: (s) => { act(() => { fake.patch(s); }); },
    patchLikeFlow: fake.patch,
    called: () => fake.actions.map((a) => a.name),
  };
}

export const VARIANT_KEYS = [
  'unavailable-not-approved', 'unavailable-with-wallet', 'locked-wrong-passphrase', 'locked-corrupt', 'seed-confirm-lost', 'seed-recheck', 'recovery-wallet-unseen', 'recovery-import-unfinished', 'recovery-unresolved', 'loss-waiting', 'loss-switched-off',
  'possibly-paid-loss-accepted', 'ready-view-only', 'ready-backup-old', 'ready-storage-full', 'ready-unreadable', 'compose-deposit', 'compose-withdrawal', 'compose-invalid', 'compose-request',
  'compose-error', 'review-deposit', 'review-withdrawal', 'review-request', 'review-repeat', 'review-fees-blocked', 'review-no-wallet', 'authorizing-prepare', 'wallet-approval-confirming',
  'submitted-pending', 'result-failed', 'result-abandoned', 'abandon-blocked', 'sepolia-matches', 'sepolia-failed',
] as const;
export const EVERY_SNAPSHOT = [...PHASE_KEYS, ...VARIANT_KEYS] as const;

/**
 * Names in the texts of the real provider: the upstream eligibility check, and the operation as the provider calls it. They promise
 * nothing. Only these exact phrases are left out of the check for words that the view must not use.
 */
const PROVIDER_NAMES = /Private POI|Self-submitted private transfer|protocol fee on private transfers/g;

export async function expectAccessible(container: Element): Promise<void> {
  const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' | ')}`)).toEqual([]);
  expect((container.textContent ?? '').replace(PROVIDER_NAMES, '')).not.toMatch(BANNED_COPY);
}

export const button = (name: string | RegExp): HTMLButtonElement => screen.getByRole<HTMLButtonElement>('button', { name });
/** The heading that owns the focus after a phase change. */
export const mainHeading = (container: Element): HTMLElement => {
  // The recovery section also has a heading that can take the focus, after a record of it is gone.
  const all = [...container.querySelectorAll<HTMLElement>('h3[tabindex="-1"]:not(#railgun-recovery)')];
  expect(all).toHaveLength(1);
  return all[0] as HTMLElement;
};
