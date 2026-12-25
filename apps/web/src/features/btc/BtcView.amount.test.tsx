// @vitest-environment jsdom
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { makeServices, renderWith } from '../../test/render';
import { BtcView } from './BtcView';
import { MAX_REQUEST_SATS, parseRequestAmount } from './requestAmount';
import { inlineBtcScanWorker } from './scanWorker.testutil';
import { SEED_A } from './fixtures.testutil';

/** Small seeded generator (mulberry32) so a failure is reproducible. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

async function loadWallet() {
  const user = userEvent.setup();
  renderWith(<BtcView scanWorkerFactory={inlineBtcScanWorker} />, makeServices());
  await user.selectOptions(screen.getByLabelText('Network'), 'regtest');
  await user.type(screen.getByLabelText(/Or import a seed/), SEED_A);
  await user.click(screen.getByRole('button', { name: 'Import seed' }));
  return { user };
}

function shownUris(): string[] {
  return screen.queryAllByText(/^bitcoin:\?sp=tsp1/).map((e) => e.textContent ?? '');
}

function shownUri(): string {
  const mono = screen.getAllByText(/^bitcoin:\?sp=tsp1/)[0];
  return mono?.textContent ?? '';
}

describe('parseRequestAmount', () => {
  it('accepts plain decimals exactly and treats empty as no amount', () => {
    expect(parseRequestAmount('')).toEqual({ sats: undefined, valid: true });
    expect(parseRequestAmount('  ')).toEqual({ sats: undefined, valid: true });
    expect(parseRequestAmount('0.001')).toEqual({ sats: 100_000n, valid: true });
    expect(parseRequestAmount('0.00000001').sats).toBe(1n);
    expect(parseRequestAmount('21000000').sats).toBe(MAX_REQUEST_SATS);
  });

  it.each(['0,5', '1e2', '0x1', '0b11', '-1', '+1', '.5', '1.', '0', '0.0', '0.000000005', '21000000.00000001', '100000000', 'NaN', 'Infinity', '1 2'])(
    'marks %s invalid with no amount',
    (text) => { expect(parseRequestAmount(text)).toEqual({ sats: undefined, valid: false }); },
  );

  it('seeded fuzz: valid exactly when the text is a plain decimal in range, and then exact', () => {
    const next = rng(0xb7c8);
    const alphabet = '0123456789.,eExXbB+- ';
    for (let i = 0; i < 4000; i += 1) {
      const len = 1 + Math.floor(next() * 14);
      let text = '';
      for (let j = 0; j < len; j += 1) text += alphabet.charAt(Math.floor(next() * alphabet.length));
      const r = parseRequestAmount(text);
      const m = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,8}))?$/.exec(text.trim());
      let expected: bigint | undefined;
      if (m !== null) {
        const sats = BigInt(m[1] ?? '0') * 100_000_000n + BigInt((m[2] ?? '').padEnd(8, '0'));
        if (sats > 0n && sats <= MAX_REQUEST_SATS) expected = sats;
      }
      if (text.trim() === '') expect(r).toEqual({ sats: undefined, valid: true });
      else if (expected === undefined) expect({ text, r }).toEqual({ text, r: { sats: undefined, valid: false } });
      else expect({ text, r }).toEqual({ text, r: { sats: expected, valid: true } });
    }
  });
});

describe('BtcView amount parsing', () => {
  it('accepts exact plain decimals and suppresses the payment URI with an error alert on invalid inputs', async () => {
    const { user } = await loadWallet();
    const input = screen.getByLabelText(/Optional amount/);

    // Invalid inputs must never silently round, coerce, or fall back to an amountless payment URI:
    // the payment URI must be suppressed and an explicit error alert must be shown.
    const invalid = [
      '0.000000009',
      '0.000000005',
      '21000000.00000001',
      '100000000',
      '1e-5',
      '1e2',
      '0x1',
      '0b11',
      '0',
      '-1',
      '+1',
      '1,5',
      '0,5',
      '01',
      '1.',
      '.5',
    ];
    for (const bad of invalid) {
      await user.clear(input);
      await user.type(input, bad);
      expect(shownUris(), `input=${bad} must suppress URI`).toEqual([]);
      expect(screen.queryAllByRole('alert').length, `input=${bad} must show error alert`).toBeGreaterThan(0);
    }

    // Empty amount restores the amountless request with no error.
    await user.clear(input);
    expect(shownUri()).not.toContain('amount=');
    expect(screen.queryAllByRole('alert')).toHaveLength(0);

    // Exact 1 satoshi works cleanly.
    await user.type(input, '0.00000001');
    expect(shownUri()).toContain('amount=0.00000001');
    expect(screen.queryAllByRole('alert')).toHaveLength(0);

    // Common decimal amount works cleanly.
    await user.clear(input);
    await user.type(input, '0.001');
    expect(shownUri()).toContain('amount=0.001');
    expect(screen.queryAllByRole('alert')).toHaveLength(0);

    // Maximum supply works cleanly without float drift.
    await user.clear(input);
    await user.type(input, '21000000');
    expect(shownUri()).toContain('amount=21000000');
    expect(screen.queryAllByRole('alert')).toHaveLength(0);

    // Trimmed spaces and full 8-decimal precision preserve exact satoshis without float drift.
    await user.clear(input);
    await user.type(input, ' 1.5 ');
    expect(shownUri()).toContain('amount=1.5');
    expect(screen.queryAllByRole('alert')).toHaveLength(0);

    await user.clear(input);
    await user.type(input, '12345678.90123456');
    expect(shownUri()).toContain('amount=12345678.90123456');
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
  });
});
