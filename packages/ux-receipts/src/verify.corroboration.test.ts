import { describe, expect, it } from 'vitest';
import { createReceipt, PRESETS } from './disclose.js';
import { RECIPIENT, SENDER, record } from './fixtures.testutil.js';
import { verifyReceipt, type ChainLookupResult, type ChainVerifier } from './verify.js';

const verifierFor = (response: unknown): ChainVerifier => ({
  lookup: () => Promise.resolve(response as ChainLookupResult),
});

const found = (facts: Record<string, unknown>): ChainVerifier =>
  verifierFor({ status: 'found', facts: { confirmed: true, ...facts } });

const MAX_UINT256 = ((1n << 256n) - 1n).toString();
const OVERFLOW_UINT256 = (1n << 256n).toString();

describe('verifyReceipt corroboration (R2) and ChainFacts validation (R4)', () => {
  describe('R2: redacted addresses cannot alone corroborate a payment', () => {
    it('returns tx_exists_only when only a minimally redacted sender matches', async () => {
      const receipt = await createReceipt(record(), {
        ...PRESETS.full,
        amount: false,
        sender: { head: 2, tail: 1 },
      });
      expect(receipt.sender).toBe('0x...1');
      const report = await verifyReceipt(receipt, { verifier: found({ sender: SENDER }) });
      expect(report.chain).toEqual({ status: 'tx_exists_only', mismatches: [], matched: ['sender'] });
      expect(report.verdict).toBe('self_consistent_unverified');
      expect(report.caveats).toContain('tx_exists_but_unmatched');
    });

    it('returns tx_exists_only when only a minimally redacted recipient matches', async () => {
      const receipt = await createReceipt(record(), {
        ...PRESETS.full,
        amount: false,
        recipient: { head: 2, tail: 1 },
      });
      expect(receipt.recipient).toBe('0x...2');
      const report = await verifyReceipt(receipt, { verifier: found({ recipient: RECIPIENT }) });
      expect(report.chain).toEqual({ status: 'tx_exists_only', mismatches: [], matched: ['recipient'] });
      expect(report.verdict).toBe('self_consistent_unverified');
      expect(report.caveats).toContain('tx_exists_but_unmatched');
    });

    it('returns tx_exists_only when only redacted addresses and asset metadata match', async () => {
      const receipt = await createReceipt(record(), {
        ...PRESETS.full,
        amount: false,
        sender: { head: 6, tail: 4 },
        recipient: { head: 6, tail: 4 },
      });
      const report = await verifyReceipt(receipt, {
        verifier: found({ sender: SENDER, recipient: RECIPIENT }),
      });
      expect(report.chain).toEqual({
        status: 'tx_exists_only',
        mismatches: [],
        matched: ['sender', 'recipient'],
      });
      expect(report.verdict).toBe('self_consistent_unverified');
      expect(report.caveats).toContain('tx_exists_but_unmatched');
    });

    it('fails closed to chain_problem when a minimally redacted sender mismatches', async () => {
      const receipt = await createReceipt(record(), {
        ...PRESETS.full,
        amount: false,
        sender: { head: 2, tail: 1 },
      });
      const report = await verifyReceipt(receipt, {
        verifier: found({ sender: '0x1111111111111111111111111111111111111119' }),
      });
      expect(report.chain).toEqual({ status: 'mismatch', mismatches: ['sender'], matched: [] });
      expect(report.verdict).toBe('chain_problem');
    });

    it('fails closed to chain_problem when a minimally redacted recipient mismatches', async () => {
      const receipt = await createReceipt(record(), {
        ...PRESETS.full,
        amount: false,
        recipient: { head: 2, tail: 1 },
      });
      const report = await verifyReceipt(receipt, {
        verifier: found({ recipient: '0x2222222222222222222222222222222222222229' }),
      });
      expect(report.chain).toEqual({ status: 'mismatch', mismatches: ['recipient'], matched: [] });
      expect(report.verdict).toBe('chain_problem');
    });

    it('still confirms when a redacted address matches together with amount', async () => {
      const receipt = await createReceipt(record(), {
        ...PRESETS.full,
        sender: { head: 6, tail: 4 },
      });
      const report = await verifyReceipt(receipt, {
        verifier: found({ amountBase: '1500000', sender: SENDER }),
      });
      expect(report.chain).toEqual({
        status: 'confirmed',
        mismatches: [],
        matched: ['amount', 'sender'],
      });
      expect(report.verdict).toBe('chain_confirmed');
    });

    it('still confirms when only a full non-redacted sender matches', async () => {
      const receipt = await createReceipt(record(), {
        ...PRESETS.full,
        amount: false,
        recipient: 'hidden',
      });
      const report = await verifyReceipt(receipt, { verifier: found({ sender: SENDER }) });
      expect(report.chain).toEqual({ status: 'confirmed', mismatches: [], matched: ['sender'] });
      expect(report.verdict).toBe('chain_confirmed');
    });

    it('still confirms when only a full non-redacted recipient matches', async () => {
      const receipt = await createReceipt(record(), {
        ...PRESETS.full,
        amount: false,
        sender: 'hidden',
      });
      const report = await verifyReceipt(receipt, { verifier: found({ recipient: RECIPIENT }) });
      expect(report.chain).toEqual({ status: 'confirmed', mismatches: [], matched: ['recipient'] });
      expect(report.verdict).toBe('chain_confirmed');
    });

    it('still confirms when a full sender matches alongside a matching redacted recipient', async () => {
      const receipt = await createReceipt(record(), {
        ...PRESETS.full,
        amount: false,
        recipient: { head: 2, tail: 1 },
      });
      const report = await verifyReceipt(receipt, {
        verifier: found({ sender: SENDER, recipient: RECIPIENT }),
      });
      expect(report.chain).toEqual({
        status: 'confirmed',
        mismatches: [],
        matched: ['sender', 'recipient'],
      });
      expect(report.verdict).toBe('chain_confirmed');
    });

    it('keeps mismatch precedence when a full sender matches but a redacted recipient mismatches', async () => {
      const receipt = await createReceipt(record(), {
        ...PRESETS.full,
        amount: false,
        recipient: { head: 2, tail: 1 },
      });
      const report = await verifyReceipt(receipt, {
        verifier: found({ sender: SENDER, recipient: '0x2222222222222222222222222222222222222229' }),
      });
      expect(report.chain).toEqual({
        status: 'mismatch',
        mismatches: ['recipient'],
        matched: ['sender'],
      });
      expect(report.verdict).toBe('chain_problem');
    });
  });

  describe('R4: checkChain validates amountBase and assetSymbol', () => {
    it.each([
      ['zero', '0'],
      ['leading zero', '01500000'],
      ['negative', '-1'],
      ['decimal', '1.5'],
      ['leading space', ' 1500000'],
      ['trailing space', '1500000 '],
      ['hex', '0x10'],
      ['empty', ''],
      ['uint256 overflow', OVERFLOW_UINT256],
      ['78 nines', '9'.repeat(78)],
    ])('returns unavailable for malformed amountBase (%s)', async (_label, amountBase) => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        verifier: found({ amountBase, sender: SENDER }),
      });
      expect(report.chain.status).toBe('unavailable');
      expect(report.verdict).toBe('self_consistent_unverified');
      expect(report.caveats).toContain('chain_unavailable');
    });

    it.each([
      ['empty', ''],
      ['blank', '   '],
      ['space', 'US DC'],
      ['punctuation', 'USDC!'],
      ['too long', 'A'.repeat(13)],
      ['bidi override', 'USD\u202eC'],
      ['newline', 'USD\nC'],
    ])('returns unavailable for malformed assetSymbol (%s)', async (_label, assetSymbol) => {
      const receipt = await createReceipt(record(), PRESETS.full);
      const report = await verifyReceipt(receipt, {
        verifier: found({ amountBase: '1500000', assetSymbol }),
      });
      expect(report.chain.status).toBe('unavailable');
      expect(report.verdict).toBe('self_consistent_unverified');
      expect(report.caveats).toContain('chain_unavailable');
    });

    it('accepts MAX_UINT256 and 12-char alphanumeric assetSymbol for matching and mismatching', async () => {
      const symbol = 'TOKEN1234567';
      const receipt = await createReceipt(
        record({ amountBase: MAX_UINT256, asset: { symbol, decimals: 18 } }),
        PRESETS.full,
      );
      const ok = await verifyReceipt(receipt, {
        verifier: found({ amountBase: MAX_UINT256, assetSymbol: symbol }),
      });
      expect(ok.chain.status).toBe('confirmed');
      expect(ok.verdict).toBe('chain_confirmed');
      expect(ok.chain.matched).toEqual(['amount', 'asset']);

      const badAmount = await verifyReceipt(receipt, {
        verifier: found({ amountBase: '1', assetSymbol: symbol }),
      });
      expect(badAmount.chain.status).toBe('mismatch');
      expect(badAmount.chain.mismatches).toEqual(['amount']);

      const badSymbol = await verifyReceipt(receipt, {
        verifier: found({ amountBase: MAX_UINT256, assetSymbol: 'OTHER1234567' }),
      });
      expect(badSymbol.chain.status).toBe('mismatch');
      expect(badSymbol.chain.mismatches).toEqual(['asset']);
    });

    it('reads invalid amountBase and assetSymbol getters only once (RCPT-L2)', async () => {
      const receipt = await createReceipt(record(), PRESETS.full);
      let amountReads = 0;
      let symbolReads = 0;
      const facts: Record<string, unknown> = { confirmed: true };
      Object.defineProperty(facts, 'amountBase', {
        enumerable: true,
        get(): string {
          amountReads += 1;
          return '0';
        },
      });
      Object.defineProperty(facts, 'assetSymbol', {
        enumerable: true,
        get(): string {
          symbolReads += 1;
          return 'BAD!';
        },
      });
      const report = await verifyReceipt(receipt, {
        verifier: verifierFor({ status: 'found', facts }),
      });
      expect(report.chain.status).toBe('unavailable');
      expect(amountReads).toBe(1);
      expect(symbolReads).toBe(1);
    });
  });
});
