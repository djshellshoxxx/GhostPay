// @vitest-environment jsdom
import axe from 'axe-core';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ShieldedPoolDisclosure } from './ShieldedPoolDisclosure';

const BANNED_COPY = /anonym|untraceab|unlinkab|\bmix(er|ing)?\b/i;

afterEach(() => {
  cleanup();
});

describe('ZK13 dormant ShieldedPoolDisclosure', () => {
  it('renders N1–N9 limits, TEST_POOL_LINE, dormancy/Tor notices, and contains zero banned copy', () => {
    const { container } = render(<ShieldedPoolDisclosure method="SP-EXIT" crowdDeposits={64} />);
    const region = screen.getByRole('region', { name: /Shielded Pool Limits Disclosure \(SP-EXIT\)/i });
    expect(region).toBeTruthy();
    expect(screen.getByText(/set of possible sources is only other testnet users/i)).toBeTruthy();
    expect(screen.getByText(/INSECURE-LOCAL development ceremony/i)).toBeTruthy();
    expect(screen.getByText(/Tor and CSP Artifact Boundary/i)).toBeTruthy();
    for (const id of ['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8', 'N9']) {
      expect(screen.getByText(new RegExp(`^${id}:`))).toBeTruthy();
    }
    expect(screen.queryByRole('alert')).toBeNull();
    expect(BANNED_COPY.test(container.textContent ?? '')).toBe(false);
  });

  it('does not claim the app CSP or Tor Browser support browser proving (GP-ZK-FINAL privacy-4)', () => {
    const { container } = render(<ShieldedPoolDisclosure method="SP-EXIT" crowdDeposits={64} />);
    const text = container.textContent ?? '';
    expect(text).toMatch(/current policy does not/i);
    expect(text).toMatch(/not been tested in Tor Browser/i);
    expect(text).not.toMatch(/with script-src\/worker-src CSP/i);
  });

  it('N7 says ragequitting change links the earlier withdrawal (GP-ZK-FINAL privacy-1)', () => {
    render(<ShieldedPoolDisclosure method="SP-EXIT" crowdDeposits={64} />);
    const n7 = screen.getByText(/^N7:/).parentElement?.textContent ?? '';
    expect(n7).toMatch(/earlier withdrawal/i);
    expect(n7).toMatch(/recipient and value/i);
  });

  it('requires explicit confirmation for small crowds before firing onAcknowledge', () => {
    const onAck = vi.fn();
    render(<ShieldedPoolDisclosure method="SP-PAY" crowdDeposits={3} minCrowd={50} onAcknowledge={onAck} />);

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('3 < 50');

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: /Acknowledge Limits \(SP-PAY\)/i });
    expect(submit.disabled).toBe(true);

    const limitBox = screen.getByLabelText(/I understand limits N1–N9/i);
    fireEvent.click(limitBox);
    expect(submit.disabled).toBe(true);

    const crowdBox = screen.getByLabelText(/I confirm proceeding with a deposit crowd of 3 sources/i);
    fireEvent.click(crowdBox);
    expect(submit.disabled).toBe(false);

    fireEvent.click(submit);
    expect(onAck).toHaveBeenCalledTimes(1);
    expect(onAck).toHaveBeenCalledWith('SP-PAY');
  });

  it('allows confirmation without crowd checkbox when crowd meets minCrowd', () => {
    const onAck = vi.fn();
    render(<ShieldedPoolDisclosure method="SP-RQ" crowdDeposits={50} onAcknowledge={onAck} />);
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: /Acknowledge Limits \(SP-RQ\)/i });
    fireEvent.click(screen.getByLabelText(/I understand limits N1–N9/i));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(onAck).toHaveBeenCalledWith('SP-RQ');
  });

  it('passes axe-core accessibility rules in small-crowd warning state', async () => {
    const { container } = render(<ShieldedPoolDisclosure method="SP-PAY" crowdDeposits={3} minCrowd={50} />);
    const results = await axe.run(container, { rules: { 'color-contrast': { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it('BH-08 fails closed on NaN or negative crowdDeposits and resets acknowledgements when props change', () => {
    const onAck = vi.fn();
    const { rerender } = render(<ShieldedPoolDisclosure method="SP-PAY" crowdDeposits={Number.NaN} minCrowd={50} onAcknowledge={onAck} />);
    expect(screen.getByRole('alert').textContent).toContain('unavailable or invalid');
    const submit = screen.getByRole<HTMLButtonElement>('button', { name: /Acknowledge Limits \(SP-PAY\)/i });
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByLabelText(/I understand limits N1–N9/i));
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/I confirm proceeding despite an unverified deposit crowd/i));
    expect(submit.disabled).toBe(false);

    // Negative crowd also fails closed
    rerender(<ShieldedPoolDisclosure method="SP-PAY" crowdDeposits={-5} minCrowd={50} onAcknowledge={onAck} />);
    expect(screen.getByRole('alert').textContent).toContain('unavailable or invalid');
    expect(submit.disabled).toBe(true);

    // Switching method/crowdDeposits resets checkboxes cleanly
    rerender(<ShieldedPoolDisclosure method="SP-EXIT" crowdDeposits={100} minCrowd={50} onAcknowledge={onAck} />);
    const exitSubmit = screen.getByRole<HTMLButtonElement>('button', { name: /Acknowledge Limits \(SP-EXIT\)/i });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(exitSubmit.disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>(/I understand limits N1–N9/i).checked).toBe(false);
  });
});
