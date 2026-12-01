import { describe, expect, it } from 'vitest';
import { BUDGET, fc, propertyOptions, samples } from '../shared.js';
import { Assembler } from '../../../../packages/qr-exchange/src/assembler.js';
import { encodeMultipart, parseChunk } from '../../../../packages/qr-exchange/src/multipart.js';
import { routerFee, routerNet, grossForNet, MAX_ROUTER_GROSS } from '../../../../packages/chain-adapters/src/fees.js';
import { beginAttempt, finishAttempt, readAttempts, type AttemptStorage } from '../../../../apps/web/src/lib/duplicateAttemptJournal.js';
import { createKeystoreApi } from '../../../../packages/ux-vault/src/keystore-portable.js';
import { KEYSTORE_V1 } from '../../../../packages/ux-vault/src/keystore-portable.vectors.testutil.js';
import { InvoicePreviewRetention, readRetentionDelay } from '../../../../apps/web/src/lib/metadataRetention.js';
import { deriveInvoiceKeys } from '../../../../packages/metadata-hardening/src/derive.js';
import { zeroize } from '../../../../packages/core-crypto/src/secret.js';
import { createReceipt, PRESETS } from '../../../../packages/ux-receipts/src/disclose.js';
import { verifyReceipt } from '../../../../packages/ux-receipts/src/verify.js';
import { record } from '../../../../packages/ux-receipts/src/fixtures.testutil.js';
import { scanSourceSinks } from '../../../../apps/web/scripts/scan-bundle.mjs';

const hex = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
function memory(): AttemptStorage {
  let value: string | null = null;
  return { getItem: () => value, setItem: (_key, next) => { value = next; } };
}

describe('[invoice-exchange] generative/mutation and lifecycle stress', () => {
  it('keeps a completed payload independent from bytes returned to its caller', () => {
    const payload = Uint8Array.of(0, 1, 127, 128, 255);
    const chunks = encodeMultipart(payload);
    const assembler = new Assembler();
    const first = assembler.add(chunks[0]!);
    expect(first.complete).toBe(true);
    first.payload![0] = 99;
    expect(assembler.add(chunks[0]!).payload).toEqual(payload);
  });
  it('reconstructs exact payload despite reversed order and duplicate scans', () => {
    fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 2048 }), (payload) => {
      const chunks = encodeMultipart(payload, { chunkChars: 128 });
      const a = new Assembler();
      let result;
      for (const part of [...chunks].reverse()) { a.add(part); result = a.add(part); }
      expect(result?.complete).toBe(true);
      expect(result?.payload).toEqual(payload);
      if (!result?.payload) throw new Error('expected complete synthetic payload');
      const output = result.payload; output[0] = (output[0] ?? 0) ^ 255;
      expect(a.add(chunks[0]!).payload).toEqual(payload);
    }), propertyOptions('qr-roundtrip'));
  });
  it('rejects corrupted framing and can reset/reuse without cross-session data', () => {
    for (const payload of samples('qr-stress', fc.uint8Array({ minLength: 1, maxLength: 512 }))) {
      const chunks = encodeMultipart(payload);
      expect(() => parseChunk(`${chunks[0]}!`)).toThrow();
      const a = new Assembler(); a.add(chunks[0]!); a.reset();
      expect(a.session).toBe(null); expect(a.missing()).toEqual([]);
    }
  });
});

describe('[payment-journal] exact economics and durable first-hash model', () => {
  it('matches the normative 25 bps fee at rounding boundaries', () => {
    expect(routerFee(399n)).toBe(0n);
    expect(routerFee(400n)).toBe(1n);
    expect(routerFee(10_000n)).toBe(25n);
    expect(routerNet(10_000n)).toBe(9_975n);
  });
  it('conserves integer fees/net and finds a sufficient minimal gross', () => {
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: (1n << 128n) - 1n }), (gross) => {
      const fee = routerFee(gross); const net = routerNet(gross);
      expect(net + fee).toBe(gross); expect(net).toBeGreaterThan(0n);
      const back = grossForNet(net); expect(routerNet(back)).toBeGreaterThanOrEqual(net);
      if (back > 1n) expect(routerNet(back - 1n)).toBeLessThan(net);
    }), propertyOptions('payment-accounting'));
    expect(() => routerNet(MAX_ROUTER_GROSS + 1n)).toThrow();
  });
  it('stress-refuses duplicate keys and replacement of the first returned hash', () => {
    for (let i = 1; i <= BUDGET.stress; i += 1) {
      const storage = memory();
      const intent = { key: hex(i), chainId: 31337, account: `0x${'1'.repeat(40)}`, kind: 'payment' as const };
      const a = beginAttempt(intent, storage);
      expect(readAttempts(storage)[0]?.status).toBe('unknown');
      expect(() => beginAttempt(intent, storage)).toThrow();
      finishAttempt(a, hex(i + 1), storage);
      expect(() => finishAttempt(a, hex(i + 2), storage)).toThrow();
      expect(readAttempts(storage)[0]?.hash).toBe(hex(i + 1));
    }
  });
});

describe('[independent-recovery] bounded hostile import before KDF', () => {
  it('rejects hostile cost/version/length mutations before expensive decrypt', () => {
    const api = createKeystoreApi();
    fc.assert(fc.property(fc.integer({ min: 19, max: 30 }), (exponent) => {
      const valid = api.validateKeystoreEnvelope(KEYSTORE_V1);
      const file = { ...valid, kdfParams: { ...valid.kdfParams, N: 2 ** exponent } };
      expect(() => api.validateKeystoreEnvelope(JSON.stringify(file))).toThrow();
    }), propertyOptions('recovery-kdf'));
    for (const value of ['{}', 'null', KEYSTORE_V1.slice(0, -1), 'x'.repeat(8193), '{"v":1,"v":2}']) {
      expect(() => api.validateKeystoreEnvelope(value)).toThrow();
    }
    expect(api.validateKeystoreEnvelope(KEYSTORE_V1).v).toBe(1);
  });
});

describe('[local-retention] consent revision and reentrant pressure', () => {
  it('never clears from stale preview and bounds repeated registration/cleanup', () => {
    for (let run = 0; run < BUDGET.stress; run += 1) {
      const r = new InvoicePreviewRetention(); let count = 0;
      r.register(() => { count += 1; }, 0); const stale = r.preview();
      r.register(() => { count += 1; }, 0);
      expect(r.confirm(stale)).toEqual({ kind: 'stale' }); expect(count).toBe(0);
      expect(r.confirm(r.preview())).toMatchObject({ kind: 'cleared', count: 2 });
      expect(count).toBe(2); expect(r.preview().count).toBe(0);
    }
  });
  it('untrusted retention preferences cannot enable deletion accidentally', () => {
    fc.assert(fc.property(fc.string({ maxLength: 256 }), (raw) => {
      if (['{"delay":0}', '{"delay":300000}', '{"delay":900000}', '{"delay":3600000}'].includes(raw)) return;
      const value = readRetentionDelay({ getItem: () => raw });
      expect([0, 300_000, 900_000, 3_600_000]).toContain(value);
      if (!raw.includes('delay')) expect(value).toBe(0);
    }), propertyOptions('retention-schema'));
  });
});

describe('[stealth-key-separation] deterministic identity and secret output boundary', () => {
  it('distinct adjacent indices stay distinct and secrets refuse serialization', () => {
    const seed = new Uint8Array(32).fill(37); // synthetic test-only seed, never used for funds
    for (const index of samples('identity-indices', fc.integer({ min: 0, max: 100_000 }), Math.min(BUDGET.stress, 32))) {
      const a = deriveInvoiceKeys(seed, index, { chainId: 31337 });
      const b = deriveInvoiceKeys(seed, index + 1, { chainId: 31337 });
      try {
        expect(a.metaAddress).not.toBe(b.metaAddress);
        expect(() => JSON.stringify(a.keys.spendingSecret)).toThrow();
        expect(() => String(a.keys.viewingSecret)).toThrow();
      } finally {
        zeroize(a.keys.spendingSecret, a.keys.viewingSecret, a.signer.secret,
          b.keys.spendingSecret, b.keys.viewingSecret, b.signer.secret);
      }
    }
    seed.fill(0);
  });
});

describe('[selective-disclosure] fabricated checksums and asynchronous evidence faults', () => {
  it('a self-consistent fabricated receipt never authenticates itself', async () => {
    await fc.assert(fc.asyncProperty(fc.bigInt({ min: 1n, max: 1n << 100n }), async (amount) => {
      const receipt = await createReceipt(record({ amountBase: amount.toString(), chain: 'eip155:31337' }), PRESETS.full);
      const offline = await verifyReceipt(receipt);
      expect(offline.verdict).toBe('self_consistent_unverified');
      const missing = await verifyReceipt(receipt, { verifier: { lookup: () => Promise.resolve({ status: 'unavailable' }) } });
      expect(missing.verdict).not.toBe('chain_confirmed');
      const mismatch = await verifyReceipt(receipt, { verifier: { lookup: () => Promise.resolve({ status: 'found', facts: { confirmed: true, amountBase: (amount + 1n).toString() } }) } });
      expect(mismatch.verdict).not.toBe('chain_confirmed');
    }), propertyOptions('receipt-fabrication'));
  });
});

describe('[release-integrity] static executable-sink regression canaries', () => {
  it('detects executable sinks across generated safe identifier names', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 100_000 }), (n) => {
      const name = `payload${n}`;
      expect(scanSourceSinks(`eval(${name})`, 'synthetic.ts').length).toBeGreaterThan(0);
      expect(scanSourceSinks(`const ${name} = 1 + 2;`, 'synthetic.ts')).toEqual([]);
    }), propertyOptions('static-egress'));
  });
});
