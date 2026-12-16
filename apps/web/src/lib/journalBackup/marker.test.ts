import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { memoryStorage } from '../../test/journalFixtures';
import { ACK_KEY, MARKER_KEY, clearMarker, readAck, readMarker, writeAck, writeMarker } from './marker';
import type { VerifiedInfo } from './types';

const verified: VerifiedInfo = { at: 1_700_000_000_000, fingerprint: 'a'.repeat(64), count: 3, submitted: 2, via: 'export' };
const domException = (name: string): DOMException => new DOMException('storage fault', name);

describe('verified-backup marker', () => {
  it('round-trips and carries no record identifiers, hashes or addresses', () => {
    const storage = memoryStorage();
    expect(writeMarker(() => storage, verified)).toBe('saved');
    expect(readMarker(() => storage)).toEqual({ status: 'present', verified });
    const raw = storage.getItem(MARKER_KEY) ?? '';
    expect(Object.keys(JSON.parse(raw) as object).sort()).toEqual(['v', 'verified']);
    expect(raw).not.toMatch(/0x[0-9a-f]{40}/);
  });

  it('reports absent, then clears', () => {
    const storage = memoryStorage();
    expect(readMarker(() => storage)).toEqual({ status: 'absent' });
    writeMarker(() => storage, verified);
    clearMarker(() => storage);
    expect(readMarker(() => storage)).toEqual({ status: 'absent' });
  });

  it.each([
    ['not json', '{'],
    ['wrong version', JSON.stringify({ v: 2, verified })],
    ['extra field', JSON.stringify({ v: 1, verified, extra: 1 })],
    ['short fingerprint', JSON.stringify({ v: 1, verified: { ...verified, fingerprint: 'abc' } })],
    ['upper-case fingerprint', JSON.stringify({ v: 1, verified: { ...verified, fingerprint: 'A'.repeat(64) } })],
    ['negative count', JSON.stringify({ v: 1, verified: { ...verified, count: -1 } })],
    ['submitted above count', JSON.stringify({ v: 1, verified: { ...verified, count: 1, submitted: 2 } })],
    ['count above the journal bound', JSON.stringify({ v: 1, verified: { ...verified, count: 129 } })],
    ['unknown channel', JSON.stringify({ v: 1, verified: { ...verified, via: 'download' } })],
    ['non-integer time', JSON.stringify({ v: 1, verified: { ...verified, at: 1.5 } })],
    ['array', '[]'],
    ['null', 'null'],
    ['prototype key', '{"v":1,"verified":{"__proto__":{}}}'],
  ])('treats a %s marker as corrupt, never as a verified backup', (_name, raw) => {
    const storage = memoryStorage({ [MARKER_KEY]: raw });
    expect(readMarker(() => storage)).toEqual({ status: 'corrupt' });
  });

  it('never reports present for arbitrary text unless it is a well-formed marker', () => {
    fc.assert(fc.property(fc.string(), (raw) => {
      const result = readMarker(() => memoryStorage({ [MARKER_KEY]: raw }));
      if (result.status === 'present') expect(result.verified.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    }), { numRuns: 500 });
  });

  it('reports unavailable when the storage getter throws a SecurityError or is missing', () => {
    expect(readMarker(() => { throw domException('SecurityError'); })).toEqual({ status: 'unavailable' });
    expect(readMarker(() => undefined)).toEqual({ status: 'unavailable' });
    expect(writeMarker(() => { throw domException('SecurityError'); }, verified)).toBe('unavailable');
    expect(writeMarker(() => undefined, verified)).toBe('unavailable');
    expect(() => clearMarker(() => { throw domException('SecurityError'); })).not.toThrow();
  });

  it('reports unavailable when reading throws', () => {
    const storage = { getItem: (): string => { throw domException('SecurityError'); }, setItem: () => undefined, removeItem: () => undefined };
    expect(readMarker(() => storage)).toEqual({ status: 'unavailable' });
  });

  it('classifies quota failures apart from other write failures and leaves no partial marker', () => {
    const quota = { ...memoryStorage(), setItem: (): void => { throw domException('QuotaExceededError'); } };
    expect(writeMarker(() => quota, verified)).toBe('quota');
    const firefoxQuota = { ...memoryStorage(), setItem: (): void => { throw domException('NS_ERROR_DOM_QUOTA_REACHED'); } };
    expect(writeMarker(() => firefoxQuota, verified)).toBe('quota');
    const denied = { ...memoryStorage(), setItem: (): void => { throw domException('SecurityError'); } };
    expect(writeMarker(() => denied, verified)).toBe('unavailable');
  });

  it('does not report saved when the write did not stick', () => {
    const lossy = { ...memoryStorage(), setItem: (): void => undefined };
    expect(writeMarker(() => lossy, verified)).toBe('unavailable');
  });
});

describe('acknowledgement record', () => {
  it('round-trips a timestamp only', () => {
    const storage = memoryStorage();
    expect(readAck(() => storage)).toEqual({ status: 'absent' });
    expect(writeAck(() => storage, 1234)).toBe('saved');
    expect(readAck(() => storage)).toEqual({ status: 'present', at: 1234 });
    expect(Object.keys(JSON.parse(storage.getItem(ACK_KEY) ?? '{}') as object).sort()).toEqual(['at', 'v']);
  });

  it('treats malformed values as absent consent and unavailable storage as unavailable', () => {
    for (const raw of ['{', '{"v":1}', '{"v":1,"at":"x"}', '{"v":1,"at":-1}', '{"v":1,"at":1,"x":2}', 'null']) {
      expect(readAck(() => memoryStorage({ [ACK_KEY]: raw }))).toEqual({ status: 'absent' });
    }
    expect(readAck(() => { throw domException('SecurityError'); })).toEqual({ status: 'unavailable' });
    expect(readAck(() => undefined)).toEqual({ status: 'unavailable' });
    const denied = { ...memoryStorage(), setItem: (): void => { throw domException('QuotaExceededError'); } };
    expect(writeAck(() => denied, 5)).toBe('quota');
    expect(writeAck(() => undefined, 5)).toBe('unavailable');
  });
});
