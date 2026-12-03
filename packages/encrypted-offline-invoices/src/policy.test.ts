import { describe, expect, it } from 'vitest';
import { applyMetadataPolicy, disclosureCodesFor, isMetadataPolicyId, METADATA_POLICIES } from './policy.js';
import { DISCLOSURE_CODES } from './types.js';

describe('METADATA_POLICIES', () => {
  it('is frozen with the closed set', () => {
    expect(Object.isFrozen(METADATA_POLICIES)).toBe(true);
    expect(Object.isFrozen(METADATA_POLICIES['p04.minimal.v1'])).toBe(true);
    expect(Object.isFrozen(METADATA_POLICIES['p04.minimal.v1'].retains)).toBe(true);
    expect(METADATA_POLICIES['p04.minimal.v1'].retains).toEqual([]);
    expect(METADATA_POLICIES['p04.private-notes.v1'].retains).toEqual(['memo']);
    expect(Object.isFrozen(METADATA_POLICIES['p04.private-notes.v1'].retains)).toBe(true);
  });
});

describe('isMetadataPolicyId', () => {
  it('accepts only own keys', () => {
    expect(isMetadataPolicyId('p04.minimal.v1')).toBe(true);
    expect(isMetadataPolicyId('p04.private-notes.v1')).toBe(true);
    for (const v of [
      'toString',
      '__proto__',
      'constructor',
      'hasOwnProperty',
      '',
      'p04.minimal.v2',
      1,
      null,
      undefined,
      {},
    ]) {
      expect(isMetadataPolicyId(v)).toBe(false);
    }
  });
});

describe('applyMetadataPolicy', () => {
  it('minimal removes memo', () => {
    const r = applyMetadataPolicy('p04.minimal.v1', { memo: 'hi' });
    expect(r.retained).toEqual({});
    expect(r.removed).toEqual(['memo']);
    expect(Object.isFrozen(r) && Object.isFrozen(r.retained) && Object.isFrozen(r.removed)).toBe(true);
  });
  it('private-notes retains memo', () => {
    const r = applyMetadataPolicy('p04.private-notes.v1', { memo: 'hi' });
    expect(r.retained).toEqual({ memo: 'hi' });
    expect(r.removed).toEqual([]);
  });
  it('absent fields are never removed', () => {
    expect(applyMetadataPolicy('p04.minimal.v1', {}).removed).toEqual([]);
    expect(applyMetadataPolicy('p04.minimal.v1', { memo: undefined } as never).removed).toEqual([]);
    expect(applyMetadataPolicy('p04.private-notes.v1', {}).retained).toEqual({});
  });
  it('ignores inherited fields', () => {
    const inherited = Object.create({ memo: 'x' }) as Record<string, string>;
    expect(applyMetadataPolicy('p04.minimal.v1', inherited).removed).toEqual([]);
  });
});

describe('disclosureCodesFor', () => {
  const base = [
    'signer-is-key-not-identity',
    'offline-structural-only',
    'wallet-and-rpc-see-payment',
    'settlement-public-on-chain',
    'browser-memory-not-zeroized',
  ];
  const sorted = (xs: readonly string[]): string[] =>
    [...xs].sort(
      (a, b) =>
        (DISCLOSURE_CODES as readonly string[]).indexOf(a) -
        (DISCLOSURE_CODES as readonly string[]).indexOf(b),
    );
  it('none', () => {
    const r = disclosureCodesFor('none', []);
    expect(r).toEqual(sorted([...base, 'link-holder:payment-terms', 'link-holder:all-fields']));
    expect(Object.isFrozen(r)).toBe(true);
  });
  it('bearer-key', () => {
    expect(disclosureCodesFor('bearer-key', [])).toEqual(
      sorted([
        ...base,
        'link-holder:payment-terms',
        'link-holder:all-fields',
        'link-carries-key',
        'link-holder:content-size',
      ]),
    );
  });
  it('separate-secret', () => {
    expect(disclosureCodesFor('separate-secret', [])).toEqual(
      sorted([
        ...base,
        'link-holder:chain-and-signer',
        'secret-holder:all-fields',
        'link-holder:offline-passphrase-guessing',
        'link-holder:content-size',
      ]),
    );
  });
  it('adds minimized:memo when memo removed, in canonical order', () => {
    const r = disclosureCodesFor('bearer-key', ['memo']);
    expect(r).toContain('minimized:memo');
    expect(r).toEqual(DISCLOSURE_CODES.filter((c) => r.includes(c)));
    expect(disclosureCodesFor('none', [])).not.toContain('minimized:memo');
  });
});
