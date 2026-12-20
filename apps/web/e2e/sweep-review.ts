import { expect, type Locator } from '@playwright/test';
import { formatEther, formatUnits, parseEther } from 'viem';

interface ExpectedSweep {
  readonly destination: string;
  readonly asset: 'ETH' | 'USDC';
  readonly balance: bigint;
  readonly reserve?: bigint;
  readonly replacement?: boolean;
}

/** Read the terms from the visible review. The caller checks the resulting signed transaction independently. */
export async function reviewSweep(sweep: Locator, expected: ExpectedSweep) {
  const action = expected.replacement ? 'Review replacement' : 'Review direct sweep';
  const confirm = expected.replacement ? 'Sign a replacement with the same nonce' : 'Sign and broadcast directly';
  const sign = sweep.getByRole('button', { name: confirm, exact: true });
  await expect(sign).toBeDisabled();
  await sweep.getByRole('button', { name: action, exact: true }).click();
  const panel = sweep.getByRole('region', { name: action, exact: true });
  await expect(panel).toBeVisible();
  const field = (label: string) => panel.getByText(label, { exact: true }).locator('xpath=following-sibling::dd[1]');
  const decimals = expected.asset === 'ETH' ? 18 : 6;
  await expect(field('Balance on chain')).toHaveText(`${formatUnits(expected.balance, decimals)} ${expected.asset}`);
  expect((await field('Destination address (your own wallet)').innerText()).toLowerCase()).toBe(expected.destination.toLowerCase());

  const maximum = field('Maximum gas fee');
  await expect(maximum).toHaveText(/^\d+(?:\.\d{1,18})? ETH$/);
  const gas = parseEther((await maximum.innerText()).replace(/ ETH$/, ''));
  expect(gas).toBeGreaterThan(0n);
  const reserve = expected.reserve ?? 0n;
  if (reserve > 0n) await expect(field('OP Stack fee reserve')).toHaveText(`${formatEther(reserve)} ETH`);
  const budget = gas + reserve;
  await expect(field('Network fee budget (including reserves)')).toHaveText(`${formatEther(budget)} ETH`);
  const net = expected.asset === 'ETH' ? expected.balance - budget : expected.balance;
  expect(net).toBeGreaterThan(0n);
  await expect(panel.getByText(`You receive: ${formatUnits(net, decimals)} ${expected.asset}`, { exact: true })).toBeVisible();
  await expect(sign).toBeEnabled();
  return { sign, gas, net };
}
