import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bytesToNumberBE, numberToBytesBE } from '@noble/curves/utils.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { checkAnnouncement, secretScalarFromBytes, type CompressedPoint } from '@ghostpay/core-crypto';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { proveDleq } from '../dleq.js';
import { createVerifier } from '../verify.js';
import { CURVE_ORDER, parseHex } from '../encoding.js';
import {
  bodyOf,
  type MutableBody,
  EMITTER,
  fakePort,
  foundEvidence,
  makeStealthFixture,
  testContext,
  type StealthFixture,
} from '../testutil/stealth.testutil.js';
import { SelectiveDisclosureError, type StealthReceiptExpectations, type StatementCheck } from '../types.js';
import {
  computeFactsDigest,
  createStealthReceipt,
  stealthReceiptStatement as stmt,
  type StealthReceiptFacts,
} from './stealthReceipt.js';

const f = makeStealthFixture();
const numberToBytes32 = (n: bigint): Uint8Array => numberToBytesBE(n, 32);
const G = secp256k1.Point.BASE;
const crypto_only = (fx: StealthFixture = f): StealthReceiptExpectations => ({
  chainId: fx.chainId,
  evidence: { mode: 'crypto-only' },
});
const run = (body: unknown, exp: StealthReceiptExpectations = crypto_only()): StatementCheck =>
  stmt.check(body, exp);
const reason = (r: StatementCheck): string => (r.ok ? 'OK' : r.reason);
const clone = (): MutableBody => bodyOf(f);
const flipHex = (s: string, at: number): string => {
  const i = 2 + (at % (s.length - 2));
  const ch = s[i] as string;
  return s.slice(0, i) + (ch === '0' ? '1' : '0') + s.slice(i + 1);
};

describe('S1 module metadata', () => {
  it('is registered per DESIGN', () => {
    expect(stmt.id).toBe('ghostpay.sd.stealth-receipt');
    expect(stmt.version).toBe(1);
    expect(stmt.method).toBe('sigma-dleq+signature');
    expect(stmt.maxEnvelopeChars).toBe(8192);
    expect(stmt.notEstablished).toEqual([
      'payer-identity',
      'amount-or-asset',
      'invoice-correspondence',
      'funds-still-held',
      'real-world-identity',
      'completeness',
      'exclusive-key-control',
      'announcement-authenticity',
    ]);
  });
  it('envelope fits maxEnvelopeChars and has the exact envelope shape', () => {
    const env = JSON.parse(f.envelope) as { schema: string; body: object };
    expect(Object.keys(env).sort()).toEqual(['body', 'method', 'schema', 'statement', 'version']);
    expect(env.schema).toBe('ghostpay.sd.envelope/v1');
    expect(f.envelope.length).toBeLessThan(8192);
    expect(Object.keys(env.body).sort()).toEqual(['context', 'dleq', 'facts', 'signature']);
  });
});

describe('S1 positive', () => {
  it('valid receipt passes with crypto-only', () => {
    const r = run(clone());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    // F1: no pinned payee -> only control + audience binding; derivation/DLEQ prove nothing about a real M.
    expect(r.established).toEqual(['stealth-key-control-at-issuance', 'audience-challenge-binding']);
    expect(r.notEstablished).toEqual(['meta-address-genuine', 'announcement-on-chain-final']);
    expect(r.evidence).toBeUndefined();
    expect(r.context).toEqual(f.context);
    expect(r.disclosed).toEqual({
      statement: 'ghostpay.sd.stealth-receipt',
      chainId: f.chainId,
      txHash: f.txHash,
      logIndex: f.logIndex,
      stealthAddress: f.stealthAddress,
      payee: { spendingPublicKey: f.spendingPublicKey, viewingPublicKey: f.viewingPublicKey },
    });
  });
  it('issuance is deterministic with fixed aux', () => {
    expect(createStealthReceipt(f.input)).toBe(f.envelope);
    expect(createStealthReceipt({ ...f.input, aux: undefined })).not.toBe(f.envelope);
    expect(
      run((JSON.parse(createStealthReceipt({ ...f.input, aux: undefined })) as { body: unknown }).body).ok,
    ).toBe(true);
  });
  it('pinned payee match adds claim', () => {
    const r = run(clone(), {
      ...crypto_only(),
      payee: { spendingPublicKey: f.spendingPublicKey, viewingPublicKey: f.viewingPublicKey },
    });
    expect(r.ok && r.established).toEqual([
      'stealth-key-control-at-issuance',
      'audience-challenge-binding',
      'stealth-address-derivation',
      'shared-secret-dleq',
      'payee-meta-address-pinned',
    ]);
    expect(r.ok && r.notEstablished).toEqual(['announcement-on-chain-final']);
  });
  it('required evidence config: no announcement-on-chain-final extra', () => {
    const r = stmt.check(clone(), {
      chainId: f.chainId,
      evidence: { mode: 'required', port: fakePort({ kind: 'not-found' }), approvedAnnouncers: [EMITTER] },
    });
    expect(r.ok && r.notEstablished).toEqual(['meta-address-genuine']);
  });
  it('F1 fabrication: a q-owner with a made-up meta-address passes unpinned but earns no derivation claim', () => {
    // Attacker owns q (address Q). Picks any S' = x'R-like point, h' = H(S'), and M' = (Q - h'G, x'G).
    const q = 0x1234567n;
    const Q = G.multiply(q);
    const Rf = G.multiply(0x777n);
    const x = 0x999n; // fake viewing secret
    const viewingSecret = numberToBytesBE(x, 32);
    const Sf = Rf.multiply(x);
    const h = bytesToNumberBE(keccak_256(Sf.toBytes(true))) % CURVE_ORDER;
    const pSpendFake = Q.subtract(G.multiply(h));
    const input = {
      ...f.input,
      viewingSecret,
      stealthSecret: numberToBytes32(q),
      spendingPublicKey: `0x${bytesToHex(pSpendFake.toBytes(true))}` as const,
      viewingPublicKey: `0x${bytesToHex(G.multiply(x).toBytes(true))}` as const,
      ephemeralPublicKey: `0x${bytesToHex(Rf.toBytes(true))}` as const,
    };
    const body = (JSON.parse(createStealthReceipt(input)) as { body: unknown }).body;
    const unpinned = stmt.check(body, { chainId: f.chainId, evidence: { mode: 'crypto-only' } });
    expect(unpinned.ok).toBe(true);
    if (unpinned.ok) {
      expect(unpinned.established).not.toContain('stealth-address-derivation');
      expect(unpinned.established).not.toContain('shared-secret-dleq');
      expect(unpinned.notEstablished).toContain('meta-address-genuine');
    }
    // A verifier pinning the genuine payee rejects it.
    const pinned = stmt.check(body, {
      chainId: f.chainId,
      evidence: { mode: 'crypto-only' },
      payee: { spendingPublicKey: f.spendingPublicKey, viewingPublicKey: f.viewingPublicKey },
    });
    expect(reason(pinned)).toBe('PIN_MISMATCH');
  });
  it('differential: S and address equal core-crypto and raw noble derivation', () => {
    const facts = clone().facts as StealthReceiptFacts;
    const S = secp256k1.getSharedSecret(f.viewingSecret, hexToBytes(f.ephemeralPublicKey.slice(2)), true);
    expect(facts.sharedSecret).toBe(`0x${bytesToHex(S)}`);
    const h = bytesToNumberBE(keccak_256(S)) % CURVE_ORDER;
    const Q = secp256k1.Point.fromBytes(hexToBytes(f.spendingPublicKey.slice(2))).add(G.multiply(h));
    const addr = `0x${bytesToHex(keccak_256(Q.toBytes(false).subarray(1)).subarray(12))}`;
    expect(addr).toBe(facts.stealthAddress);
    expect(secp256k1.getPublicKey(f.stealthSecret, true)).toEqual(Q.toBytes(true));
    const m = checkAnnouncement(
      {
        schemeId: 1n,
        stealthAddress: f.stealthAddress,
        ephemeralPublicKey: f.ephemeralPublicKey,
        metadata: f.metadata,
      },
      secretScalarFromBytes(f.viewingSecret),
      hexToBytes(f.spendingPublicKey.slice(2)) as CompressedPoint,
    );
    expect(m.matches).toBe(true);
    expect(keccak_256(S)[0]).toBe(f.viewTag);
  });
});

describe('S1 negatives', () => {
  it('BODY_SCHEMA for non-objects, extra/missing keys, bad types', () => {
    for (const b of [null, 1, 'x', [], {}, { ...clone(), extra: 1 }])
      expect(reason(run(b))).toBe('BODY_SCHEMA');
    const mut = (fn: (b: MutableBody) => void): string => {
      const b = clone();
      fn(b);
      return reason(run(b));
    };
    expect(
      mut((b) => {
        delete (b as Record<string, unknown>).signature;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.extra = 1;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.payee.extra = 1;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.dleq.extra = 1;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.chainId = 0;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.chainId = 2 ** 53;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.chainId = 1.5;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        (b.facts as Record<string, unknown>).chainId = '1';
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.logIndex = -1;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.logIndex = 2 ** 53;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.logIndex = 1.2;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.txHash = b.facts.txHash.slice(0, -2);
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.txHash = b.facts.txHash.toUpperCase();
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.stealthAddress = b.facts.stealthAddress.replace('0x', '');
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.facts.stealthAddress = b.facts.stealthAddress.replace(/[a-f]/, 'A');
      }),
    ).toBe(f.stealthAddress.match(/[a-f]/) ? 'BODY_SCHEMA' : 'DERIVATION_MISMATCH');
    expect(
      mut((b) => {
        b.signature = b.signature.slice(0, -2);
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.dleq.c = '0x00';
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.context.audience = ' x';
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        b.context.expiresAt = b.context.issuedAt;
      }),
    ).toBe('BODY_SCHEMA');
    expect(
      mut((b) => {
        (b.facts as Record<string, unknown>).payee = null;
      }),
    ).toBe('BODY_SCHEMA');
    const proto = Object.create({ x: 1 }) as object;
    expect(reason(run(proto))).toBe('BODY_SCHEMA');
  });
  it('BAD_POINT', () => {
    const bad = `0x02${'ff'.repeat(32)}`;
    const zero = `0x${'00'.repeat(33)}`;
    for (const p of [bad, zero]) {
      for (const path of ['ephemeralPublicKey', 'sharedSecret', 'spend', 'view']) {
        const b = clone();
        if (path === 'spend') b.facts.payee.spendingPublicKey = p;
        else if (path === 'view') b.facts.payee.viewingPublicKey = p;
        else b.facts[path] = p;
        expect(reason(run(b))).toBe('BAD_POINT');
      }
    }
  });
  it('DERIVATION_MISMATCH: wrong address, wrong S, wrong spend key', () => {
    let b = clone();
    b.facts.stealthAddress = flipHex(b.facts.stealthAddress, 5);
    expect(reason(run(b))).toBe('DERIVATION_MISMATCH');
    b = clone();
    b.facts.sharedSecret = `0x${bytesToHex(G.multiply(9n).toBytes(true))}`;
    expect(reason(run(b))).toBe('DERIVATION_MISMATCH');
    b = clone();
    b.facts.payee.spendingPublicKey = `0x${bytesToHex(G.multiply(9n).toBytes(true))}`;
    expect(reason(run(b))).toBe('DERIVATION_MISMATCH');
  });
  it('DERIVATION_MISMATCH when keccak(S) mod n == 0 is unreachable but Q at infinity is rejected', () => {
    // Spending key = -h*G makes Q = infinity; address check must not pass.
    const b = clone();
    const S = hexToBytes(b.facts.sharedSecret.slice(2));
    const h = bytesToNumberBE(keccak_256(S)) % CURVE_ORDER;
    b.facts.payee.spendingPublicKey = `0x${bytesToHex(G.multiply(h).negate().toBytes(true))}`;
    expect(reason(run(b))).toBe('DERIVATION_MISMATCH');
  });
  it('PROOF_INVALID: tampered c/s, S for other key, proof for other facts', () => {
    let b = clone();
    b.dleq.c = flipHex(b.dleq.c, 7);
    expect(reason(run(b))).toBe('PROOF_INVALID');
    b = clone();
    b.dleq.s = flipHex(b.dleq.s, 9);
    expect(reason(run(b))).toBe('PROOF_INVALID');
    b = clone();
    b.dleq.c = `0x${'00'.repeat(32)}`;
    expect(reason(run(b))).toBe('PROOF_INVALID');
    b = clone();
    b.dleq.s = `0x${bytesToHex(numberToBytesBE(CURVE_ORDER, 32))}`;
    expect(reason(run(b))).toBe('PROOF_INVALID');
    // Valid proof for a different logIndex transplanted onto this body.
    const other = bodyOf(makeStealthFixture('p12-s1', { logIndex: 99 }));
    other.facts.logIndex = f.logIndex;
    // different aux seeds produce same key set; take proof of facts with logIndex 99
    b = clone();
    b.dleq = other.dleq;
    expect(reason(run(b))).toBe('PROOF_INVALID');
  });
  it('PROOF_INVALID: proof made with a wrong viewing secret over consistent facts', () => {
    const b = clone();
    const facts = b.facts as StealthReceiptFacts;
    const wrong = proveDleq(
      f.spendingSecret,
      secp256k1.Point.fromBytes(hexToBytes(facts.ephemeralPublicKey.slice(2))),
      computeFactsDigest(facts),
      f.input.aux,
    );
    b.dleq = { c: `0x${bytesToHex(wrong.c)}`, s: `0x${bytesToHex(wrong.s)}` };
    expect(reason(run(b))).toBe('PROOF_INVALID');
  });
  it('SIGNATURE_INVALID: wrong stealth key, bit flips, high-s, bad v, wrong context, other payload', () => {
    // Signature by the spending secret (right shape, wrong key): build via issuer using BAD_SECRET path is blocked, so craft.
    let b = clone();
    const sig = hexToBytes(b.signature.slice(2));
    const withSig = (s: Uint8Array): MutableBody => ({ ...clone(), signature: `0x${bytesToHex(s)}` });
    expect(reason(run(withSig(Uint8Array.from(sig))))).toBe('OK');
    for (const i of [0, 10, 31, 40, 63]) {
      const t = Uint8Array.from(sig);
      t[i] = (t[i] as number) ^ 1;
      expect(reason(run(withSig(t)))).toBe('SIGNATURE_INVALID');
    }
    const hi = Uint8Array.from(sig);
    const s = bytesToNumberBE(sig.subarray(32, 64));
    hi.set(numberToBytesBE(CURVE_ORDER - s, 32), 32);
    hi[64] = hi[64] === 27 ? 28 : 27;
    expect(reason(run(withSig(hi)))).toBe('SIGNATURE_INVALID');
    for (const v of [0, 1, 26, 29]) {
      const t = Uint8Array.from(sig);
      t[64] = v;
      expect(reason(run(withSig(t)))).toBe('SIGNATURE_INVALID');
    }
    const flipV = Uint8Array.from(sig);
    flipV[64] = flipV[64] === 27 ? 28 : 27;
    expect(reason(run(withSig(flipV)))).toBe('SIGNATURE_INVALID');
    // Context altered after signing.
    b = clone();
    b.context.audience = 'other.example';
    expect(reason(run(b))).toBe('SIGNATURE_INVALID');
    b = clone();
    b.context.challenge = `0x${'cd'.repeat(32)}`;
    expect(reason(run(b))).toBe('SIGNATURE_INVALID');
    b = clone();
    b.context.expiresAt += 1;
    expect(reason(run(b))).toBe('SIGNATURE_INVALID');
  });
  it('SIGNATURE_INVALID: signature made by the spending key (wrong stealth key) is rejected', () => {
    // Swap in a signature from a different fixture for the same facts is impossible; reuse another fixture's signature.
    const other = bodyOf(makeStealthFixture('p12-other'));
    const b = clone();
    b.signature = other.signature;
    expect(reason(run(b))).toBe('SIGNATURE_INVALID');
  });
  it('tampering any facts field never passes and is never OK', () => {
    const mutations: [string, (b: MutableBody) => void, string][] = [
      [
        'chainId',
        (b) => {
          b.facts.chainId += 1;
        },
        'PROOF_INVALID',
      ],
      [
        'txHash',
        (b) => {
          b.facts.txHash = flipHex(b.facts.txHash, 3);
        },
        'PROOF_INVALID',
      ],
      [
        'logIndex',
        (b) => {
          b.facts.logIndex += 1;
        },
        'PROOF_INVALID',
      ],
      [
        'ephemeralPublicKey',
        (b) => {
          b.facts.ephemeralPublicKey = `0x${bytesToHex(G.multiply(5n).toBytes(true))}`;
        },
        'PROOF_INVALID',
      ],
      [
        'stealthAddress',
        (b) => {
          b.facts.stealthAddress = flipHex(b.facts.stealthAddress, 3);
        },
        'DERIVATION_MISMATCH',
      ],
      [
        'spendingPublicKey',
        (b) => {
          b.facts.payee.spendingPublicKey = `0x${bytesToHex(G.multiply(5n).toBytes(true))}`;
        },
        'DERIVATION_MISMATCH',
      ],
      [
        'viewingPublicKey',
        (b) => {
          b.facts.payee.viewingPublicKey = `0x${bytesToHex(G.multiply(5n).toBytes(true))}`;
        },
        'PROOF_INVALID',
      ],
      [
        'sharedSecret',
        (b) => {
          b.facts.sharedSecret = `0x${bytesToHex(G.multiply(5n).toBytes(true))}`;
        },
        'DERIVATION_MISMATCH',
      ],
    ];
    for (const [name, fn, code] of mutations) {
      const b = clone();
      fn(b);
      expect(reason(run(b, { chainId: b.facts.chainId, evidence: { mode: 'crypto-only' } })), name).toBe(
        code,
      );
    }
  });
});

describe('S1 expectations', () => {
  it('CHAIN_MISMATCH', () => {
    expect(reason(run(clone(), { chainId: f.chainId + 1, evidence: { mode: 'crypto-only' } }))).toBe(
      'CHAIN_MISMATCH',
    );
  });
  it('PIN_MISMATCH on either key', () => {
    const pin = { spendingPublicKey: f.spendingPublicKey, viewingPublicKey: f.viewingPublicKey };
    const other = `0x${bytesToHex(G.multiply(5n).toBytes(true))}` as const;
    for (const p of [
      { ...pin, spendingPublicKey: other },
      { ...pin, viewingPublicKey: other },
    ]) {
      expect(reason(run(clone(), { ...crypto_only(), payee: p }))).toBe('PIN_MISMATCH');
    }
  });
  it('F2: malformed pinned payee is BAD_CONTEXT (not PIN_MISMATCH), also via validateExpectations', () => {
    const pin = { spendingPublicKey: f.spendingPublicKey, viewingPublicKey: f.viewingPublicKey };
    const upper = { ...pin, viewingPublicKey: pin.viewingPublicKey.toUpperCase().replace('0X', '0x') };
    const bad: unknown[] = [
      null,
      undefined,
      {},
      { ...pin, extra: 1 },
      { spendingPublicKey: pin.spendingPublicKey },
      { ...pin, spendingPublicKey: '0x1234' },
      { ...pin, spendingPublicKey: `0x04${'11'.repeat(32)}` }, // wrong prefix/len
      { ...pin, spendingPublicKey: `0x02${'ff'.repeat(32)}` }, // x >= p: not on curve
      { ...pin, viewingPublicKey: `0x${'00'.repeat(33)}` },
      upper,
    ];
    for (const p of bad) {
      const e = { ...crypto_only(), payee: p } as unknown as StealthReceiptExpectations;
      expect(reason(run(clone(), e))).toBe('BAD_CONTEXT');
      expect(stmt.validateExpectations(e)).toBe(false);
    }
    expect(stmt.validateExpectations({ ...crypto_only(), payee: pin })).toBe(true);
    expect(stmt.validateExpectations({ chainId: 0, evidence: { mode: 'crypto-only' } })).toBe(false);
    expect(stmt.validateExpectations({ chainId: 1.5, evidence: { mode: 'crypto-only' } })).toBe(false);
    expect(stmt.validateExpectations({ chainId: 1 })).toBe(false);
    expect(stmt.validateExpectations({ chainId: 1, evidence: { mode: 'crypto-only' }, x: 1 })).toBe(false);
  });
  it('crypto failures take precedence over expectation failures', () => {
    const b = clone();
    b.dleq.c = flipHex(b.dleq.c, 2);
    expect(reason(run(b, { chainId: 1, evidence: { mode: 'crypto-only' } }))).toBe('PROOF_INVALID');
  });
  it('BAD_CONTEXT for malformed expectations', () => {
    const port = fakePort({ kind: 'not-found' });
    const ev = (e: unknown) => ({ chainId: f.chainId, evidence: e }) as unknown as StealthReceiptExpectations;
    const bad: unknown[] = [
      undefined,
      null,
      {},
      { mode: 'nope' },
      { mode: 'crypto-only', extra: 1 },
      { mode: 'required', port },
      { mode: 'required', port, approvedAnnouncers: [] },
      { mode: 'required', port, approvedAnnouncers: Array(17).fill(EMITTER) },
      { mode: 'required', port, approvedAnnouncers: [EMITTER.toUpperCase()] },
      { mode: 'required', port, approvedAnnouncers: ['0x12'] },
      { mode: 'required', port, approvedAnnouncers: 'x' },
      { mode: 'required', port: {}, approvedAnnouncers: [EMITTER] },
      { mode: 'required', port: null, approvedAnnouncers: [EMITTER] },
      { mode: 'required', port, approvedAnnouncers: [EMITTER], timeoutMs: 0 },
      { mode: 'required', port, approvedAnnouncers: [EMITTER], timeoutMs: 60_001 },
      { mode: 'required', port, approvedAnnouncers: [EMITTER], timeoutMs: 1.5 },
      { mode: 'required', port, approvedAnnouncers: [EMITTER], timeoutMs: '5' },
      { mode: 'required', port, approvedAnnouncers: [EMITTER], extra: 1 },
    ];
    for (const e of bad) expect(reason(stmt.check(clone(), ev(e)))).toBe('BAD_CONTEXT');
    expect(reason(stmt.check(clone(), null as never))).toBe('BAD_CONTEXT');
    const good = stmt.check(
      clone(),
      ev({ mode: 'required', port, approvedAnnouncers: [EMITTER], timeoutMs: 60_000 }),
    );
    expect(good.ok && good.evidenceTimeoutMs).toBe(60_000);
    const dflt = stmt.check(
      clone(),
      ev({ mode: 'required', port, approvedAnnouncers: Array(16).fill(EMITTER) }),
    );
    expect(dflt.ok && dflt.evidenceTimeoutMs).toBe(10_000);
  });
});

describe('S1 evidence mapping', () => {
  const evidenceFor = async (
    result: Parameters<typeof fakePort>[0],
    approved: `0x${string}`[] = [EMITTER],
    signal: AbortSignal = new AbortController().signal,
  ) => {
    const port = fakePort(result);
    const r = stmt.check(clone(), {
      chainId: f.chainId,
      evidence: { mode: 'required', port, approvedAnnouncers: approved },
    });
    expect(r.ok).toBe(true);
    if (!r.ok || r.evidence === undefined) throw new Error('no evidence closure');
    const out = await r.evidence(signal);
    return { out, port };
  };
  it('found+final+matching establishes announcement and queries by chain/tx/logIndex', async () => {
    const { out, port } = await evidenceFor(foundEvidence(f));
    expect(out).toEqual({ ok: true, established: ['announcement-on-chain-final'] });
    expect(port.calls[0]?.query).toEqual({ chainId: f.chainId, txHash: f.txHash, logIndex: f.logIndex });
  });
  it('extra metadata bytes are fine', async () => {
    const { out } = await evidenceFor(foundEvidence(f, { metadata: `${f.metadata}aabbcc` }));
    expect(out.ok).toBe(true);
  });
  it('unavailable, throw, reject -> indeterminate EVIDENCE_UNAVAILABLE', async () => {
    const want = { ok: false, status: 'indeterminate', reason: 'EVIDENCE_UNAVAILABLE' };
    expect((await evidenceFor({ kind: 'unavailable' })).out).toEqual(want);
    expect(
      (
        await evidenceFor(() => {
          throw new Error('boom');
        })
      ).out,
    ).toEqual(want);
    expect((await evidenceFor(() => Promise.reject(new Error('boom')))).out).toEqual(want);
  });
  it('abort mid-lookup -> indeterminate', async () => {
    const ac = new AbortController();
    const hang = (_q: unknown, s: AbortSignal) =>
      new Promise((_res, rej) => {
        s.addEventListener('abort', () => rej(new Error('aborted')));
      });
    const pending = evidenceFor(hang, [EMITTER], ac.signal);
    setTimeout(() => ac.abort(), 5);
    expect((await pending).out).toEqual({
      ok: false,
      status: 'indeterminate',
      reason: 'EVIDENCE_UNAVAILABLE',
    });
  });
  it('malformed port output -> indeterminate EVIDENCE_UNAVAILABLE', async () => {
    const f0 = foundEvidence(f) as unknown as Record<string, unknown>;
    const bads: unknown[] = [
      null,
      'x',
      1,
      {},
      { kind: 'weird' },
      { kind: 'not-found', extra: 1 },
      { ...f0, extra: 1 },
      { ...f0, final: 'yes' },
      { ...f0, schemeId: '1' },
      { ...f0, schemeId: 1.5 },
      { ...f0, metadata: 'zz' },
      { ...f0, metadata: '0xABCD' },
      { ...f0, metadata: '0xabc' },
      { ...f0, emitter: EMITTER.toUpperCase() },
      { ...f0, stealthAddress: '0x12' },
      { ...f0, ephemeralPublicKey: '0x02' },
      { ...f0, emitter: undefined },
    ];
    for (const b of bads) {
      expect((await evidenceFor(() => b)).out, JSON.stringify(b)).toEqual({
        ok: false,
        status: 'indeterminate',
        reason: 'EVIDENCE_UNAVAILABLE',
      });
    }
  });
  it('not-found -> invalid EVIDENCE_NOT_FOUND', async () => {
    expect((await evidenceFor({ kind: 'not-found' })).out).toEqual({
      ok: false,
      status: 'invalid',
      reason: 'EVIDENCE_NOT_FOUND',
    });
  });
  it('unapproved emitter -> invalid, even when also not final', async () => {
    const other = '0x1111111111111111111111111111111111111111' as const;
    expect((await evidenceFor(foundEvidence(f, { emitter: other, final: false }))).out).toEqual({
      ok: false,
      status: 'invalid',
      reason: 'EVIDENCE_UNAPPROVED_EMITTER',
    });
    expect((await evidenceFor(foundEvidence(f), [other])).out).toEqual({
      ok: false,
      status: 'invalid',
      reason: 'EVIDENCE_UNAPPROVED_EMITTER',
    });
  });
  it('mismatches -> invalid EVIDENCE_MISMATCH', async () => {
    const wrongTag = `0x${(f.viewTag ^ 1).toString(16).padStart(2, '0')}`;
    const cases: Record<string, unknown>[] = [
      { schemeId: 2 },
      { schemeId: 0 },
      { stealthAddress: flipHex(f.stealthAddress, 1) },
      { ephemeralPublicKey: `0x${bytesToHex(G.multiply(5n).toBytes(true))}` },
      { metadata: '0x' },
      { metadata: wrongTag },
    ];
    for (const c of cases) {
      expect((await evidenceFor(foundEvidence(f, c))).out, JSON.stringify(c)).toEqual({
        ok: false,
        status: 'invalid',
        reason: 'EVIDENCE_MISMATCH',
      });
    }
  });
  it('not final -> indeterminate EVIDENCE_NOT_FINAL (only after all other checks)', async () => {
    expect((await evidenceFor(foundEvidence(f, { final: false }))).out).toEqual({
      ok: false,
      status: 'indeterminate',
      reason: 'EVIDENCE_NOT_FINAL',
    });
    expect((await evidenceFor(foundEvidence(f, { final: false, schemeId: 2 }))).out).toEqual({
      ok: false,
      status: 'invalid',
      reason: 'EVIDENCE_MISMATCH',
    });
  });
});

describe('S1 issuer', () => {
  const code = (fn: () => unknown): string => {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(SelectiveDisclosureError);
      expect((e as Error).message).toMatch(/^Selective disclosure operation failed \(\w+\)\.$/);
      return (e as SelectiveDisclosureError).code;
    }
    return 'none';
  };
  it('BAD_SECRET for wrong viewing/stealth secrets (no secret in message)', () => {
    const other = numberToBytesBE(12345n, 32);
    expect(code(() => createStealthReceipt({ ...f.input, viewingSecret: other }))).toBe('BAD_SECRET');
    expect(code(() => createStealthReceipt({ ...f.input, stealthSecret: other }))).toBe('BAD_SECRET');
    expect(code(() => createStealthReceipt({ ...f.input, stealthSecret: f.spendingSecret }))).toBe(
      'BAD_SECRET',
    );
    expect(code(() => createStealthReceipt({ ...f.input, viewingSecret: new Uint8Array(32) }))).toBe(
      'BAD_SECRET',
    );
    expect(code(() => createStealthReceipt({ ...f.input, stealthSecret: new Uint8Array(5) }))).toBe(
      'BAD_SECRET',
    );
    expect(
      code(() => createStealthReceipt({ ...f.input, viewingSecret: numberToBytesBE(CURVE_ORDER, 32) })),
    ).toBe('BAD_SECRET');
  });
  it('BAD_INPUT for bad fields and contexts', () => {
    const i = f.input;
    expect(code(() => createStealthReceipt({ ...i, chainId: 0 }))).toBe('BAD_INPUT');
    expect(code(() => createStealthReceipt({ ...i, chainId: 1.5 }))).toBe('BAD_INPUT');
    expect(code(() => createStealthReceipt({ ...i, logIndex: -1 }))).toBe('BAD_INPUT');
    expect(code(() => createStealthReceipt({ ...i, txHash: '0x12' }))).toBe('BAD_INPUT');
    expect(code(() => createStealthReceipt({ ...i, ephemeralPublicKey: `0x${'00'.repeat(33)}` }))).toBe(
      'BAD_INPUT',
    );
    expect(code(() => createStealthReceipt({ ...i, spendingPublicKey: '0x02' }))).toBe('BAD_INPUT');
    expect(code(() => createStealthReceipt({ ...i, viewingPublicKey: `0x${'00'.repeat(33)}` }))).toBe(
      'BAD_INPUT',
    );
    expect(code(() => createStealthReceipt({ ...i, context: testContext({ audience: '' }) }))).toBe(
      'BAD_INPUT',
    );
    expect(code(() => createStealthReceipt({ ...i, context: testContext({ expiresAt: 1 }) }))).toBe(
      'BAD_INPUT',
    );
    expect(code(() => createStealthReceipt({ ...i, aux: new Uint8Array(3) }))).toBe('BAD_INPUT');
  });
  it('different chain/log/context produce receipts that verify only for their own facts', () => {
    const g = makeStealthFixture('p12-s1', {
      chainId: 1,
      logIndex: 0,
      context: testContext({ audience: 'a.b' }),
    });
    expect(run(bodyOf(g), crypto_only(g)).ok).toBe(true);
    expect(reason(run(bodyOf(g), crypto_only(f)))).toBe('CHAIN_MISMATCH');
    expect(parseHex(bodyOf(g).signature, 65)).toBeDefined();
  });
});

describe('S1 random corruption (fast-check)', () => {
  const leaves: string[][] = [];
  const walk = (v: unknown, path: string[]): void => {
    if (typeof v === 'object' && v !== null) for (const [k, c] of Object.entries(v)) walk(c, [...path, k]);
    else leaves.push(path);
  };
  walk(clone(), []);
  it('no single-leaf corruption passes check()', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: leaves.length - 1 }),
        fc.nat(2000),
        fc.constantFrom('flip', 'null', 'number', 'string', 'empty', 'delete', 'array'),
        (li, at, kind) => {
          const b = clone();
          const path = leaves[li] as string[];
          let o: Record<string, unknown> = b;
          for (const k of path.slice(0, -1)) o = o[k] as Record<string, unknown>;
          const last = path[path.length - 1] as string;
          const cur = o[last];
          switch (kind) {
            case 'flip':
              if (typeof cur === 'string') o[last] = flipHex(cur, at);
              else o[last] = (cur as number) + 1 + (at % 5);
              break;
            case 'null':
              o[last] = null;
              break;
            case 'number':
              o[last] = at;
              break;
            case 'string':
              o[last] = `0x${at.toString(16).padStart(2, '0')}`;
              break;
            case 'empty':
              o[last] = '';
              break;
            case 'delete':
              delete o[last];
              break;
            case 'array':
              o[last] = [cur];
              break;
          }
          if (JSON.stringify(b) === JSON.stringify(clone())) return;
          expect(stmt.check(b, crypto_only()).ok).toBe(false);
        },
      ),
      { numRuns: 400 },
    );
  });
  it('check never throws on arbitrary JSON', () => {
    fc.assert(
      fc.property(fc.jsonValue(), (v) => {
        expect(stmt.check(v, crypto_only()).ok).toBe(false);
      }),
      { numRuns: 200 },
    );
  });
});

describe('S1 end to end through the dispatcher (F1 dynamic notEstablished, F3 challenge anchor)', () => {
  const v = createVerifier([stmt]);
  const now = f.context.issuedAt + 5;
  const ctx = (over: Record<string, unknown> = {}) =>
    ({
      statement: stmt.id,
      audience: f.context.audience,
      challenge: f.context.challenge,
      challengeIssuedAtSec: f.context.issuedAt - 1,
      nowSec: now,
      maxAgeSec: 600,
      replay: { policy: 'reusable-evidence' },
      expectations: crypto_only(),
      ...over,
    }) as never;
  it('unpinned crypto-only: weakest claims, all caveats', async () => {
    const r = await v(f.envelope, ctx());
    expect(r.status).toBe('valid');
    expect(r.established).toEqual(['stealth-key-control-at-issuance', 'audience-challenge-binding']);
    expect(r.notEstablished).toEqual([...stmt.notEstablished, 'meta-address-genuine', 'announcement-on-chain-final']);
  });
  it('pinned + required evidence: derivation, DLEQ, pin, and only the static caveats remain', async () => {
    const r = await v(
      f.envelope,
      ctx({
        expectations: {
          chainId: f.chainId,
          payee: { spendingPublicKey: f.spendingPublicKey, viewingPublicKey: f.viewingPublicKey },
          evidence: { mode: 'required', port: fakePort(foundEvidence(f)), approvedAnnouncers: [EMITTER] },
        },
      }),
    );
    expect(r.status).toBe('valid');
    expect(r.established).toEqual([
      'stealth-key-control-at-issuance',
      'audience-challenge-binding',
      'stealth-address-derivation',
      'shared-secret-dleq',
      'payee-meta-address-pinned',
      'announcement-on-chain-final',
    ]);
    expect(r.notEstablished).toEqual(stmt.notEstablished);
    expect(r.notEstablished).toContain('announcement-authenticity');
  });
  it('malformed pin is rejected at step 0 as BAD_CONTEXT', async () => {
    const r = await v(f.envelope, ctx({ expectations: { ...crypto_only(), payee: { spendingPublicKey: '0x12', viewingPublicKey: '0x34' } } }));
    expect(r).toMatchObject({ status: 'invalid', reason: 'BAD_CONTEXT' });
  });
  it('receipt made before the challenge existed: ISSUED_BEFORE_CHALLENGE; challenge too old: TOO_OLD', async () => {
    expect(await v(f.envelope, ctx({ challengeIssuedAtSec: f.context.issuedAt + 400, nowSec: f.context.issuedAt + 400 }))).toMatchObject({
      status: 'invalid',
      reason: 'ISSUED_BEFORE_CHALLENGE',
    });
    expect(await v(f.envelope, ctx({ challengeIssuedAtSec: now - 601 }))).toMatchObject({ status: 'stale', reason: 'TOO_OLD' });
  });
});
