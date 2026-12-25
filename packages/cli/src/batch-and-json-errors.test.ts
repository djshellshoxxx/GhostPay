import { describe, expect, it } from 'vitest';
import { makeIo, stdoutJson, type TestIo } from './fixtures.testutil.js';
import { run } from './index.js';

const cli = (io: TestIo, ...argv: string[]): Promise<number> => run(argv, io);

const A = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const B = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const H = 'destination,amount,label\n';
const batch = (min: string, maxRecipients: string): string[] => [
  'batch', 'preview', '--csv', 'p.csv', '--chain-id', '11155111', '--asset', 'native', '--decimals', '6', '--min', min,
  '--per-recipient-max', '10000', '--max-recipients', maxRecipients, '--max-total', '50000', '--allow-lowercase',
];

describe('batch plan limits', () => {
  it('accepts the 10,000 rows that --max-recipients allows and refuses one more', async () => {
    const big = (n: number): string => `${H}${Array.from({ length: n }, (_, i) => `0x5a${(i + 1).toString(16).padStart(38, '0')},1,r`).join('\n')}\n`;
    const full = makeIo({ 'p.csv': big(10_000) });
    expect(await cli(full, ...batch('1', '10000'), '--json')).toBe(0);
    expect(stdoutJson(full)).toMatchObject({ ok: true, count: 10_000 });
    const over = makeIo({ 'p.csv': big(10_001) });
    expect(await cli(over, ...batch('1', '10000'))).toBe(1);
    expect(over.out.join('')).toContain('too many rows');
  });
  it('rejects a zero amount with --min 0 instead of leaving the row out of the plan', async () => {
    const io = makeIo({ 'p.csv': `${H}${A},5,Alice\n${B},0,Bob\n` });
    expect(await cli(io, ...batch('0', '100'))).toBe(1);
    expect(io.out.join('')).toContain('row 3  amount: invalid amount');
  });
});

describe('JSON that cannot be parsed', () => {
  const failure = async (text: string, argv: readonly string[]) => {
    const io = makeIo({ 'in.json': text });
    expect(await cli(io, ...argv, '--in', 'in.json', '--json')).toBe(1);
    return (JSON.parse(io.err.join('')) as { error: { code: string; message: string; hint: string } }).error;
  };
  it.each([
    ['a trailing comma', '{"total":"1",}'],
    ['a byte order mark', '\ufeff{"total":"1"}'],
    ['a decimal number', '{"total":1.5}'],
    ['a repeated key', '{"total":"1","total":"2"}'],
  ])('names the JSON problem, not an invoice, for %s', async (_name, text) => {
    for (const argv of [['merchant', 'installments', 'plan'], ['merchant', 'subscriptions', 'validate'], ['export', '--format', 'json'], ['invoice', 'create']]) {
      const error = await failure(text, argv);
      expect(error).toMatchObject({ code: 'JSON', message: 'the input does not contain JSON that this command accepts.' });
      expect(error.hint).toContain('a byte order mark');
      expect(JSON.stringify(error)).not.toMatch(/invoice/i);
    }
  });
  it('tells the user to copy a damaged payment link again', async () => {
    const cut = `#gpi=v1.${Buffer.from('{"enc":0,"inv":{"chai').toString('base64url')}`;
    for (const command of ['inspect', 'verify']) {
      const error = await failure(cut, ['invoice', command]);
      expect(error.code).toBe('JSON');
      expect(error.hint).toMatch(/^For a payment link, copy the whole link again\./);
    }
  });
});
