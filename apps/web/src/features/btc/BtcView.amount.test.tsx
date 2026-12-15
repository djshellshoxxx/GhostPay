// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { makeServices, renderWith } from '../../test/render';
import { BtcView } from './BtcView';
import { inlineBtcScanWorker } from './scanWorker.testutil';
import { SEED_A } from './fixtures.testutil';

async function loadWallet() {
  const user = userEvent.setup();
  renderWith(<BtcView scanWorkerFactory={inlineBtcScanWorker} />, makeServices());
  await user.selectOptions(screen.getByLabelText('Network'), 'regtest');
  await user.type(screen.getByLabelText(/Or import a seed/), SEED_A);
  await user.click(screen.getByRole('button', { name: 'Import seed' }));
  return { user };
}

function shownUri(): string {
  const mono = screen.getAllByText(/^bitcoin:\?sp=tsp1/)[0];
  return mono?.textContent ?? '';
}

describe('BtcView amount parsing', () => {
  it('never silently rounds sub-satoshi decimals or accepts scientific notation or >21M BTC', async () => {
    const { user } = await loadWallet();
    const input = screen.getByLabelText(/Optional amount/);

    // Sub-satoshi precision must NOT round 0.000000009 up to 0.00000001 via Math.round(Number(x)*1e8).
    await user.type(input, '0.000000009');
    expect(shownUri()).not.toContain('amount=');

    // Exact 1 satoshi works cleanly.
    await user.clear(input);
    await user.type(input, '0.00000001');
    expect(shownUri()).toContain('amount=0.00000001');

    // Precision check at 8 decimal places (avoid float drift like 0.00100001 / large values).
    await user.clear(input);
    await user.type(input, '21000000');
    expect(shownUri()).toContain('amount=21000000');

    // Above 21M MAX_MONEY is omitted.
    await user.clear(input);
    await user.type(input, '21000000.00000001');
    expect(shownUri()).not.toContain('amount=');

    // Scientific notation is omitted rather than parsed with Number().
    await user.clear(input);
    await user.type(input, '1e-5');
    expect(shownUri()).not.toContain('amount=');

    // Zero, negative, comma, leading-zero, and trailing-dot inputs are omitted.
    for (const bad of ['0', '-1', '+1', '1,5', '01', '1.', '.5']) {
      await user.clear(input);
      await user.type(input, bad);
      expect(shownUri(), `input=${bad}`).not.toContain('amount=');
    }

    // Trimmed spaces and full 8-decimal precision preserve exact satoshis without float drift.
    await user.clear(input);
    await user.type(input, ' 1.5 ');
    expect(shownUri()).toContain('amount=1.5');

    await user.clear(input);
    await user.type(input, '12345678.90123456');
    expect(shownUri()).toContain('amount=12345678.90123456');
  });
});
