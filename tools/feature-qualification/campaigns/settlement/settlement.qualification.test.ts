import { describe, expect, it } from 'vitest';
import { BUDGET, fc, propertyOptions, samples } from '../shared.js';
import { contextOf, type Withdrawal } from '../../../../packages/pool-sdk/src/withdrawal.js';
import { assertPoolChain } from '../../../../packages/pool-sdk/src/chain.js';
import { SNARK_SCALAR_FIELD } from '../../../../packages/pool-sdk/src/field.js';
import { assertAccounting } from '../../../../packages/external-pools/src/accounting.js';
import { encodeNoteData, decodeNoteData } from '../../../../packages/external-pools-privacypools/src/adapter.js';
import { encodeRgData, decodeRgData } from '../../../../packages/external-pools-railgun/src/adapter.js';
import { classifyPayment } from '../../../../packages/confidential-amounts/src/payment.js';
import { decideOperation } from '../../../../packages/confidential-amounts/src/future/p13/gate.js';
import { relayDigest, relayDomain, RELAY_TYPES, type RelayTypedData } from '../../../../packages/payer-sponsor/src/relay/intent.js';
import { assertTestnet } from '../../../../packages/payer-sponsor/src/chainGuard.js';
import { DestLedger } from '../../../../packages/hygiene/src/ledger.js';
import { sameBlockGate } from '../../../../packages/hygiene/src/consolidation.js';

const address = (n: number): `0x${string}` => `0x${n.toString(16).padStart(40, '0')}`;

describe('[sweep-linkability] destination ownership and timing stress', () => {
  it('prevents accidental fan-in and same-block scheduling', () => {
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 1n << 128n }), (block) => {
      expect(sameBlockGate(block, block)).toMatchObject({ wait: true, minBlock: block + 1n });
      expect(sameBlockGate(block, block + 1n).wait).toBe(false);
    }), propertyOptions('sweep-blocks'));
    for (let i = 1; i <= BUDGET.stress; i += 1) {
      const ledger = new DestLedger(); const destination = address(i + 10);
      ledger.record(31337, destination, address(1));
      expect(ledger.canUse(31337, destination, address(2)).ok).toBe(false);
      expect(ledger.canUse(31337, address(1), address(1)).ok).toBe(false);
    }
  });
});

describe('[shielded-notes] withdrawal domain and all-field binding', () => {
  it('mutation of every public withdrawal field changes the proof context', () => {
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 10n ** 18n }), (fee) => {
      const w: Withdrawal = { recipient: address(1), relayer: address(2), relayerFee: fee, feeTo: address(3),
        deadline: 2_000_000_000n, aspPublisher: address(4), announce: '0x' };
      const baseline = contextOf(w, 17n);
      const mutations: Partial<Withdrawal>[] = [
        { recipient: address(11) }, { relayer: address(12) }, { relayerFee: fee + 1n },
        { feeTo: address(13) }, { deadline: w.deadline + 1n }, { aspPublisher: address(14) }, { announce: '0x01' },
      ];
      for (const mutation of mutations) expect(contextOf({ ...w, ...mutation }, 17n)).not.toBe(baseline);
      expect(contextOf(w, 18n)).not.toBe(baseline);
      expect(() => contextOf(w, SNARK_SCALAR_FIELD)).toThrow();
    }), propertyOptions('shielded-context'));
  });
  it('stresses chain refusal and exact conservation failures', () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 100_000 }), (chain) => {
      if (![31337, 11155111, 84532].includes(chain)) expect(() => assertPoolChain(chain)).toThrow();
    }), propertyOptions('shielded-chains'));
    for (const value of samples('note-accounting', fc.bigInt({ min: 2n, max: 1n << 128n }))) {
      assertAccounting(value, value - 1n, 1n);
      expect(() => assertAccounting(value, value, 1n)).toThrow();
      expect(() => assertAccounting(value, value - 2n, 1n)).toThrow();
    }
  });
});

describe('[external-privacy-pools] adapter serialization and conservation boundary', () => {
  it('preserves every bigint note field and rejects mismatched accounting', () => {
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: 1n << 128n }), fc.integer({ min: 0, max: 1_000_000 }), (value, index) => {
      const note = { v: 1 as const, entrypoint: address(1), pool: address(2), scope: 1n, label: 2n, value,
        nullifier: 3n, secret: 4n, commitment: 5n, nullifierHash: 6n, index, newNullifier: 7n, newSecret: 8n };
      expect(decodeNoteData(encodeNoteData(note))).toEqual(note);
      expect(() => assertAccounting(value, value + 1n, 0n)).toThrow();
    }), propertyOptions('external-pp-notes'));
  });
  it('rejects malformed byte payloads under repeated pressure', () => {
    for (const bytes of samples('external-pp-bytes', fc.uint8Array({ maxLength: 1024 }))) {
      // Prefix 0xff guarantees malformed JSON instead of assuming random bytes can never form valid input.
      expect(() => decodeNoteData(Uint8Array.from([255, ...bytes]))).toThrow();
    }
  });
});

describe('[external-railgun] note envelope and malformed-SDK boundary', () => {
  it('round trips supported envelope fields without inventing SDK qualification', () => {
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 1n << 120n }), (position) => {
      const note = { v: 1 as const, proxy: address(1), token: address(2), treeNumber: '0', position: position.toString(), shieldFee: '0' };
      expect(decodeRgData(encodeRgData(note))).toEqual(note);
    }), propertyOptions('external-rg-envelope'));
  });
  it('rejects truncated/missing envelope fields under bounded malformed input', () => {
    for (const value of samples('external-rg-malformed', fc.string({ maxLength: 1024 }))) {
      expect(() => decodeRgData(new TextEncoder().encode(JSON.stringify({ v: 1, position: value })))).toThrow();
    }
  });
});

describe('[confidential-amounts] delivered-value evidence and disabled settlement', () => {
  it('does not confirm encrypted zero even when a ciphertext transaction exists', () => {
    expect(classifyPayment(5n, 0n)).toBe('failed_insufficient_balance');
    expect(classifyPayment(5n, undefined)).toBe('unconfirmed');
    expect(classifyPayment(5n, 5n)).toBe('confirmed');
  });
  it('never credits missing decryption, encrypted zero or insufficient delivered value', () => {
    fc.assert(fc.property(fc.bigInt({ min: 2n, max: (1n << 64n) - 1n }), (expected) => {
      expect(classifyPayment(expected, undefined)).toBe('unconfirmed');
      expect(classifyPayment(expected, 0n)).toBe('failed_insufficient_balance');
      expect(classifyPayment(expected, expected - 1n)).toBe('underpaid');
      expect(classifyPayment(expected, expected)).toBe('confirmed');
    }), propertyOptions('confidential-zero'));
  });
  it('stresses every settlement operation: changing configuration never activates it', () => {
    for (const enabled of [true, false]) for (const op of ['authorize', 'sign', 'submit', 'wrap', 'unwrap', 'decrypt', 'transfer'] as const) {
      for (let i = 0; i < BUDGET.stress; i += 1) {
        expect(decideOperation(op, { enabled }, i % 2 ? 31337 : 1)).toMatchObject({ ok: false, code: 'P13_SETTLEMENT_DISABLED' });
      }
    }
  });
});

describe('[payer-sponsorship] exact intent and domain mutation fuzz', () => {
  it('binds chain, account, amount, destination, fees, expiry, nonce and calldata digest', () => {
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: 1n << 128n }), (gross) => {
      const typed: RelayTypedData = { domain: relayDomain(31337, address(1)), primaryType: 'PayIntent', types: RELAY_TYPES,
        message: { payer: address(2), router: address(3), token: address(4), stealth: address(5), gross,
          sponsorFee: 1n, sponsorFeeTo: address(6), deadline: 2_000_000_000n, nonce: 1n, payloadHash: `0x${'01'.repeat(32)}` } };
      const baseline = relayDigest(typed);
      for (const key of ['gross', 'sponsorFee', 'deadline', 'nonce'] as const) {
        expect(relayDigest({ ...typed, message: { ...typed.message, [key]: typed.message[key] + 1n } })).not.toBe(baseline);
      }
      for (const key of ['payer', 'router', 'token', 'stealth', 'sponsorFeeTo'] as const) {
        expect(relayDigest({ ...typed, message: { ...typed.message, [key]: address(99) } })).not.toBe(baseline);
      }
      expect(relayDigest({ ...typed, message: { ...typed.message, payloadHash: `0x${'02'.repeat(32)}` } })).not.toBe(baseline);
      expect(relayDigest({ ...typed, domain: relayDomain(84532, address(1)) })).not.toBe(baseline);
    }), propertyOptions('sponsor-intent'));
  });
  it('repeatedly rejects unsupported chain/nonce-domain entry', () => {
    for (const chain of samples('sponsor-chain', fc.integer({ min: 1, max: 100_000 }))) {
      if (![31337, 11155111, 84532].includes(chain)) expect(() => assertTestnet(chain)).toThrow();
    }
  });
});
