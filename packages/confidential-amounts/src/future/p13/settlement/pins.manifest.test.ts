import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CtManifest } from '../../../manifest.js';
import { ct1Pins } from './ct1-fixture.testutil.js';

// The shipped manifest pins no router, no tokens and carries both allowed chains, so the branches below cannot be
// reached with it. This file replaces CT1_MANIFEST (everything else of the module stays real) to reach and kill them.
const holder = vi.hoisted(() => ({ manifest: undefined as unknown as CtManifest }));

vi.mock('../../../manifest.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../manifest.js')>();
  return {
    ...real,
    get CT1_MANIFEST(): CtManifest {
      return holder.manifest;
    },
  };
});

const { CT1_MANIFEST: REAL } = await vi.importActual<typeof import('../../../manifest.js')>('../../../manifest.js');
const { decodeSettlementPins } = await import('./pins.js');

const CHAIN = '31337';
const withGhostpay = (ghostpay: { router: string | null; tokens: string[] }): CtManifest => {
  const entry = REAL.chains[CHAIN];
  if (entry === undefined) throw new Error('fixture chain missing');
  return { ...REAL, chains: { ...REAL.chains, [CHAIN]: { ...entry, ghostpay: ghostpay as never } } };
};
const result = (pins: unknown): { code: string; message: string } | 'ok' => {
  try {
    decodeSettlementPins(pins);
  } catch (e) {
    const err = e as Error & { code?: string };
    return { code: err.code ?? 'none', message: err.message };
  }
  return 'ok';
};
const upper = (a: string): string => `0x${a.slice(2).toUpperCase()}`;
const OTHER = `0x${'ab'.repeat(20)}`;

beforeEach(() => {
  holder.manifest = REAL;
});

describe('decodeSettlementPins against a manifest that pins a router and tokens (FE-4)', () => {
  const pins = ct1Pins();

  it('control: the shipped manifest (no router, no tokens) leaves router and token unchecked', () => {
    expect(result(pins)).toBe('ok');
  });

  it('a pinned manifest router equal to the pin (case-insensitive) is accepted; a different one is refused', () => {
    holder.manifest = withGhostpay({ router: upper(pins.router), tokens: [] });
    expect(result(pins)).toBe('ok');
    holder.manifest = withGhostpay({ router: OTHER, tokens: [] });
    expect(result(pins)).toEqual({ code: 'P13_MANIFEST_MISMATCH', message: 'router differs from the manifest' });
  });

  it('a manifest token list containing the pinned token is accepted; one without it is refused', () => {
    holder.manifest = withGhostpay({ router: null, tokens: [OTHER, upper(pins.token)] });
    expect(result(pins)).toBe('ok');
    holder.manifest = withGhostpay({ router: null, tokens: [OTHER] });
    expect(result(pins)).toEqual({ code: 'P13_MANIFEST_MISMATCH', message: 'token is not a manifest token' });
  });

  it('router and token are checked independently', () => {
    holder.manifest = withGhostpay({ router: pins.router, tokens: [pins.token] });
    expect(result(pins)).toBe('ok');
    holder.manifest = withGhostpay({ router: pins.router, tokens: [OTHER] });
    expect(result(pins)).toMatchObject({ message: 'token is not a manifest token' });
    holder.manifest = withGhostpay({ router: OTHER, tokens: [pins.token] });
    expect(result(pins)).toMatchObject({ message: 'router differs from the manifest' });
  });

  it('messages never echo an address', () => {
    holder.manifest = withGhostpay({ router: OTHER, tokens: [OTHER] });
    const r = result(pins);
    expect(r).not.toBe('ok');
    expect(JSON.stringify(r)).not.toMatch(/0x|abab/i);
  });
});

describe('decodeSettlementPins for a chain the backend allows but the manifest lacks', () => {
  it('is a P13_MANIFEST_MISMATCH P13Error, not a foreign exception', () => {
    const chains = { ...REAL.chains };
    delete chains[CHAIN];
    holder.manifest = { ...REAL, chains };
    expect(result(ct1Pins())).toEqual({ code: 'P13_MANIFEST_MISMATCH', message: 'chain missing from the manifest' });
  });

  it('an inherited chain key is not a manifest entry', () => {
    const chains = Object.create({ [CHAIN]: REAL.chains[CHAIN] }) as CtManifest['chains'];
    holder.manifest = { ...REAL, chains };
    expect(result(ct1Pins())).toEqual({ code: 'P13_MANIFEST_MISMATCH', message: 'chain missing from the manifest' });
  });
});
