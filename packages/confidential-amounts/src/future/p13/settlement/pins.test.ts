import { describe, expect, it } from 'vitest';
import { toResult } from '../errors.js';
import { ct1Pins } from './ct1-fixture.testutil.js';
import { LIMITS } from './model.js';
import { decodeSettlementPins, settlementPinsDigest } from './pins.js';

const codeOf = (fn: () => unknown): string => {
  const r = toResult(fn);
  return r.ok ? 'ok' : r.code;
};
const raw = (): Record<string, unknown> => JSON.parse(JSON.stringify(ct1Pins())) as Record<string, unknown>;
const iv = (r: Record<string, unknown>): Record<string, unknown> => r['inputVerification'] as Record<string, unknown>;
/** Pins as a reviewed public-chain read: reviewed provenance and a reviewed-chain-read input verification source. */
const reviewed = (r: Record<string, unknown>): Record<string, unknown> => {
  r['provenance'] = 'reviewed';
  (iv(r)['source'] as Record<string, unknown>)['kind'] = 'reviewed-chain-read';
  return r;
};
const addr = (n: number): string => `0x${n.toString(16).padStart(40, '0')}`;

describe('decodeSettlementPins', () => {
  it('accepts the real fixture pins (with and without executor / input verification) and returns a frozen deep copy', () => {
    for (const dep of [0, 1] as const) {
      const src = ct1Pins(dep);
      const d = decodeSettlementPins(src);
      expect(d).toEqual(src);
      expect(d).not.toBe(src);
      expect(Object.isFrozen(d)).toBe(true);
      expect(Object.isFrozen(d.inputVerification)).toBe(true);
      expect(Object.isFrozen(d.inputVerification?.signers)).toBe(true);
      expect(Object.isFrozen(d.inputVerification?.domain)).toBe(true);
      expect(Object.isFrozen(d.inputVerification?.source)).toBe(true);
    }
    expect(decodeSettlementPins(ct1Pins(0, { executor: false })).executor).toBeNull();
    expect(decodeSettlementPins(ct1Pins(0, { inputVerification: false })).inputVerification).toBeNull();
    const withAcl = { ...raw(), acl: addr(0xac1) };
    expect(decodeSettlementPins(withAcl).acl).toBe(addr(0xac1));
  });

  it('is detached from the source object (later mutation does not change the decoded copy)', () => {
    const src = raw();
    const d = decodeSettlementPins(src);
    (iv(src)['signers'] as string[]).push(addr(99));
    src['router'] = addr(5);
    expect(d.router).toBe(ct1Pins().router);
    expect(d.inputVerification?.signers).toHaveLength(1);
  });

  it('refuses chains outside the CT-1 backend list with P13_NETWORK_REFUSED', () => {
    for (const chainId of [1, 8453, 10, 137, 42161, 56, 31338]) {
      expect(codeOf(() => decodeSettlementPins({ ...raw(), chainId }))).toBe('P13_NETWORK_REFUSED');
    }
    expect(codeOf(() => decodeSettlementPins(reviewed({ ...raw(), chainId: 11155111 })))).toBe('ok');
    for (const chainId of [0, -1, 31337.5, '31337', null, 2 ** 53, Number.NaN]) {
      expect(codeOf(() => decodeSettlementPins({ ...raw(), chainId }))).toBe('P13_MANIFEST_MISMATCH');
    }
  });

  it('refuses malformed top-level fields one mutation at a time', () => {
    const bad: [string, unknown][] = [
      ['schema', 'ghostpay.p13.settlement-pins/v2'],
      ['router', '0xCF7ED3ACCA5A467E9E704C703E8D87F634FB0FC9'],
      ['router', '0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc'],
      ['router', `0x${'0'.repeat(40)}`],
      ['router', 12],
      ['token', 'cf7ed3acca5a467e9e704c703e8d87f634fb0fc9'],
      ['announcer', `0x${'0'.repeat(40)}`],
      ['feeRecipient', null],
      ['executor', undefined],
      ['executor', `0x${'0'.repeat(40)}`],
      ['executor', '0xE3A9105A3A932253A70F126EB1E3B589C643DD24'],
      ['acl', 'nope'],
      ['provenance', 'unreviewed'],
      ['provenance', null],
    ];
    for (const [k, v] of bad) {
      expect(codeOf(() => decodeSettlementPins({ ...raw(), [k]: v })), `${k}`).toBe('P13_MANIFEST_MISMATCH');
    }
  });

  it('refuses pairwise-equal router, token, announcer and feeRecipient', () => {
    const p = raw();
    const names = ['router', 'token', 'announcer', 'feeRecipient'] as const;
    for (const a of names) {
      for (const b of names) {
        if (a === b) continue;
        expect(codeOf(() => decodeSettlementPins({ ...p, [a]: p[b] })), `${a}=${b}`).toBe('P13_MANIFEST_MISMATCH');
      }
    }
  });

  it('refuses missing, extra, accessor and non-plain inputs', () => {
    const missing = Object.fromEntries(Object.entries(raw()).filter(([k]) => k !== 'acl'));
    expect(codeOf(() => decodeSettlementPins(missing))).toBe('P13_MANIFEST_MISMATCH');
    expect(codeOf(() => decodeSettlementPins({ ...raw(), extra: 1 }))).toBe('P13_MANIFEST_MISMATCH');
    const accessor = raw();
    Object.defineProperty(accessor, 'router', { get: () => addr(1), enumerable: true });
    expect(codeOf(() => decodeSettlementPins(accessor))).toBe('P13_MANIFEST_MISMATCH');
    for (const v of [null, undefined, 'pins', 1, [], new Map()]) {
      expect(codeOf(() => decodeSettlementPins(v))).toBe('P13_MANIFEST_MISMATCH');
    }
  });

  it('refuses a malformed input-verification block one mutation at a time', () => {
    const mut = (fn: (v: Record<string, unknown>) => void): unknown => {
      const r = raw();
      fn(iv(r));
      return r;
    };
    const dom = (v: Record<string, unknown>): Record<string, unknown> => v['domain'] as Record<string, unknown>;
    const src = (v: Record<string, unknown>): Record<string, unknown> => v['source'] as Record<string, unknown>;
    const cases: Record<string, (v: Record<string, unknown>) => void> = {
      name: (v) => (dom(v)['name'] = 'Other'),
      version: (v) => (dom(v)['version'] = '2'),
      domainChain0: (v) => (dom(v)['chainId'] = 0),
      domainChainFloat: (v) => (dom(v)['chainId'] = 1.5),
      verifier: (v) => (dom(v)['verifyingContract'] = '0xABC'),
      verifierZero: (v) => (dom(v)['verifyingContract'] = addr(0)),
      domainExtra: (v) => (dom(v)['salt'] = 1),
      signersEmpty: (v) => (v['signers'] = []),
      signersUpper: (v) => (v['signers'] = ['0xC9990FEFE0C27D31D0C2AA36196B085C0C4D456C']),
      signersZero: (v) => (v['signers'] = [addr(0)]),
      signersDup: (v) => (v['signers'] = [addr(1), addr(1)]),
      signersNotArray: (v) => (v['signers'] = 'x'),
      signersTooMany: (v) => (v['signers'] = Array.from({ length: LIMITS.signers + 1 }, (_, i) => addr(i + 1))),
      threshold0: (v) => (v['threshold'] = 0),
      thresholdTooBig: (v) => (v['threshold'] = 2),
      thresholdFloat: (v) => (v['threshold'] = 1.5),
      thresholdString: (v) => (v['threshold'] = '1'),
      kind: (v) => (src(v)['kind'] = 'rpc'),
      block: (v) => (src(v)['blockNumber'] = -1),
      blockFloat: (v) => (src(v)['blockNumber'] = 0.5),
      sourceExtra: (v) => (src(v)['note'] = 'x'),
      sourceMissing: (v) => delete src(v)['kind'],
      extra: (v) => (v['extra'] = 1),
      domainMissing: (v) => delete v['domain'],
    };
    for (const [name, fn] of Object.entries(cases)) {
      expect(codeOf(() => decodeSettlementPins(mut(fn))), name).toBe('P13_MANIFEST_MISMATCH');
    }
    const noAccessor = raw();
    iv(noAccessor)['domain'] = 'x';
    expect(codeOf(() => decodeSettlementPins(noAccessor))).toBe('P13_MANIFEST_MISMATCH');
  });

  it('accepts exactly LIMITS.signers distinct signers, threshold = signers.length and the reviewed source kind', () => {
    const r = raw();
    const signers = Array.from({ length: LIMITS.signers }, (_, i) => addr(i + 1));
    Object.assign(iv(r), { signers, threshold: LIMITS.signers });
    (iv(r)['source'] as Record<string, unknown>)['kind'] = 'reviewed-chain-read';
    r['provenance'] = 'reviewed';
    const d = decodeSettlementPins(r);
    expect(d.inputVerification?.signers).toHaveLength(LIMITS.signers);
    expect(d.inputVerification?.threshold).toBe(LIMITS.signers);
    expect(d.provenance).toBe('reviewed');
  });
});

describe('decodeSettlementPins: R1-SEC-11 distinct pinned addresses and mock provenance', () => {
  type Slot = { name: string; get: (r: Record<string, unknown>) => unknown; set: (r: Record<string, unknown>, v: unknown) => void };
  const top = (k: string): Slot => ({ name: k, get: (r) => r[k], set: (r, v) => void (r[k] = v) });
  const SLOTS: Slot[] = [
    ...['router', 'token', 'announcer', 'feeRecipient', 'executor', 'acl'].map(top),
    {
      name: 'inputVerification.domain.verifyingContract',
      get: (r) => (iv(r)['domain'] as Record<string, unknown>)['verifyingContract'],
      set: (r, v) => void ((iv(r)['domain'] as Record<string, unknown>)['verifyingContract'] = v),
    },
    { name: 'signer 0', get: (r) => (iv(r)['signers'] as unknown[])[0], set: (r, v) => void ((iv(r)['signers'] as unknown[])[0] = v) },
    { name: 'signer 1', get: (r) => (iv(r)['signers'] as unknown[])[1], set: (r, v) => void ((iv(r)['signers'] as unknown[])[1] = v) },
  ];
  /** Fixture pins with every optional slot filled by its own distinct address. */
  const full = (): Record<string, unknown> => {
    const r = raw();
    r['acl'] = addr(0xac1);
    iv(r)['signers'] = [(iv(r)['signers'] as string[])[0], addr(0x5192)];
    return r;
  };

  it('the full control decodes, so every refusal below comes from one coincidence', () => {
    expect(codeOf(() => decodeSettlementPins(full()))).toBe('ok');
  });

  it('refuses any two pinned addresses that coincide, whichever pair (36 pairs of 9 slots)', () => {
    let pairs = 0;
    for (const [i, a] of SLOTS.entries()) {
      for (const b of SLOTS.slice(i + 1)) {
        const r = full();
        b.set(r, a.get(r));
        expect(codeOf(() => decodeSettlementPins(r)), `${a.name} == ${b.name}`).toBe('P13_MANIFEST_MISMATCH');
        pairs++;
      }
    }
    expect(pairs).toBe(36);
  });

  it('the message is fixed and never echoes an address', () => {
    const r = full();
    r['executor'] = r['token'];
    let message = '';
    try {
      decodeSettlementPins(r);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe('pinned addresses must be distinct');
  });

  it('both fixture deployments still decode', () => {
    for (const dep of [0, 1] as const) expect(codeOf(() => decodeSettlementPins(ct1Pins(dep)))).toBe('ok');
  });

  it('mock-fixture provenance is only valid on the local test chain 31337', () => {
    expect(codeOf(() => decodeSettlementPins({ ...raw(), chainId: 11155111 }))).toBe('P13_MANIFEST_MISMATCH');
    expect(codeOf(() => decodeSettlementPins(reviewed({ ...raw(), chainId: 11155111 })))).toBe('ok');
    expect(codeOf(() => decodeSettlementPins({ ...raw(), provenance: 'reviewed' }))).toBe('ok');
    expect(codeOf(() => decodeSettlementPins(raw()))).toBe('ok');
  });
});

describe('inputVerification.source.kind follows the same chain rule as provenance', () => {
  const withSource = (chainId: number, kind: string, provenance: string): Record<string, unknown> => {
    const r = raw();
    r['chainId'] = chainId;
    r['provenance'] = provenance;
    (iv(r)['source'] as Record<string, unknown>)['kind'] = kind;
    return r;
  };
  it('accepts fhevm-mock-fixture only on chain 31337', () => {
    expect(codeOf(() => decodeSettlementPins(withSource(31337, 'fhevm-mock-fixture', 'fhevm-mock-fixture')))).toBe('ok');
    expect(codeOf(() => decodeSettlementPins(withSource(31337, 'fhevm-mock-fixture', 'reviewed')))).toBe('ok');
    expect(codeOf(() => decodeSettlementPins(withSource(11155111, 'fhevm-mock-fixture', 'reviewed')))).toBe('P13_MANIFEST_MISMATCH');
  });
  it('accepts reviewed-chain-read on both chains', () => {
    expect(codeOf(() => decodeSettlementPins(withSource(31337, 'reviewed-chain-read', 'reviewed')))).toBe('ok');
    expect(codeOf(() => decodeSettlementPins(withSource(11155111, 'reviewed-chain-read', 'reviewed')))).toBe('ok');
  });
});

describe('settlementPinsDigest', () => {
  it('is a stable sha256 digest that changes with every pinned field', () => {
    const base = settlementPinsDigest(decodeSettlementPins(ct1Pins()));
    expect(base).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(settlementPinsDigest(decodeSettlementPins(ct1Pins()))).toBe(base);
    expect(settlementPinsDigest(decodeSettlementPins(ct1Pins(1)))).not.toBe(base);
    expect(settlementPinsDigest(decodeSettlementPins(ct1Pins(0, { executor: false })))).not.toBe(base);
    expect(settlementPinsDigest(decodeSettlementPins(ct1Pins(0, { inputVerification: false })))).not.toBe(base);
    const variants: ((r: Record<string, unknown>) => void)[] = [
      (r) => ((r['chainId'] = 11155111), reviewed(r)),
      (r) => (r['router'] = addr(7)),
      (r) => (r['token'] = addr(7)),
      (r) => (r['announcer'] = addr(7)),
      (r) => (r['feeRecipient'] = addr(7)),
      (r) => (r['acl'] = addr(7)),
      (r) => (r['provenance'] = 'reviewed'),
      (r) => (iv(r)['threshold'] = 1),
      (r) => ((iv(r)['source'] as Record<string, unknown>)['blockNumber'] = 5),
      (r) => ((iv(r)['domain'] as Record<string, unknown>)['chainId'] = 1),
    ];
    const digests = new Set<string>([base]);
    for (const v of variants) {
      const r = raw();
      v(r);
      digests.add(settlementPinsDigest(decodeSettlementPins(r)));
    }
    // threshold 1 is unchanged from the fixture, so exactly one variant equals the base digest.
    expect(digests.size).toBe(variants.length);
  });
});
