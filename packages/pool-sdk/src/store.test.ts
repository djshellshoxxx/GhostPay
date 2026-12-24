import { scrypt } from '@noble/hashes/scrypt.js';
import { describe, expect, it } from 'vitest';
import { PoolSdkError } from './errors.js';
import { MAX_VALUE, SNARK_SCALAR_FIELD } from './field.js';
import { deriveNoteSecrets, type Note } from './notes.js';
import { createPoolSeed, exportSeedEncrypted, importSeedEncrypted, openNotes, restoreNotes, sealNotes, toRecord } from './store.js';
import { POOL, sealRawRecords, withOther, withSeed } from './fixtures.testutil.js';

const note: Note = { chainId: 31337, pool: POOL, index: 2, value: 55n, label: 9n, ...deriveNoteSecrets(withSeed, 31337, POOL, 2), leafIndex: 4 };

describe('note store', () => {
  it('records carry no secrets and restore from the seed', () => {
    const r = toRecord(note);
    expect(JSON.stringify(r)).not.toContain(note.nullifier.toString());
    expect(JSON.stringify(r)).not.toContain(note.secret.toString());
    expect(restoreNotes(withSeed, [r])[0]).toEqual({ ...note, spent: false });
    const noLeaf = toRecord({ ...note, spent: true, leafIndex: undefined } as never);
    expect(restoreNotes(withSeed, [noLeaf])[0]?.leafIndex).toBeUndefined();
  });
  it('encrypts and decrypts; wrong seed and tampering fail closed', async () => {
    const blob = await sealNotes(withSeed, [toRecord(note), toRecord({ ...note, leafIndex: undefined } as never)]);
    expect(blob).not.toContain('"value"');
    expect(blob).not.toContain(POOL);
    const back = await openNotes(withSeed, blob);
    expect(back.length).toBe(2);
    expect(back[0]?.value).toBe('55');
    await expect(openNotes(withOther, blob)).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
    const o = JSON.parse(blob) as { ct: string };
    const raw = Buffer.from(o.ct, 'base64');
    raw[0] = (raw[0] as number) ^ 1;
    await expect(openNotes(withSeed, JSON.stringify({ ...o, ct: raw.toString('base64') }))).rejects.toBeInstanceOf(PoolSdkError);
    await expect(openNotes(withSeed, 'nope')).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
    await expect(openNotes(withSeed, '{"v":2}')).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
  });
  it('rejects malformed decrypted content', async () => {
    const bad = async (records: unknown): Promise<unknown> => {
      const key = await crypto.subtle.importKey('raw', new Uint8Array(32), 'AES-GCM', false, ['encrypt']);
      void key;
      return records;
    };
    await bad(1);
    // Authenticated invalid records reach validateRecord via an independent sealer; sealNotes refuses them.
    for (const rec of [null, { chainId: 'x' }, { ...toRecord(note), leafIndex: 'a' }, { ...toRecord(note), chainId: 1 }, { ...toRecord(note), value: 'zz' }]) {
      const blob = await sealRawRecords([rec]);
      await expect(openNotes(withSeed, blob)).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
      await expect(sealNotes(withSeed, [rec as never])).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    }
  });
});

describe('note record bounds', () => {
  const r = toRecord(note);
  const invalid: Array<[string, Partial<typeof r>]> = [
    ['negative derivation index', { index: -1 }],
    ['fractional derivation index', { index: 1.5 }],
    ['derivation index overflow', { index: 2 ** 32 }],
    ['negative leaf index', { leafIndex: -1 }],
    ['fractional leaf index', { leafIndex: 0.5 }],
    ['leaf index overflow', { leafIndex: 2 ** 32 }],
    ['negative value', { value: '-1' }],
    ['value overflow', { value: (MAX_VALUE + 1n).toString() }],
    ['negative label', { label: '-1' }],
    ['label overflow', { label: SNARK_SCALAR_FIELD.toString() }],
    ['empty value', { value: '' }],
    ['hex value', { value: '0x37' }],
    ['leading zero', { value: '055' }],
    ['positive sign', { label: '+9' }],
    ['trailing newline', { label: '9\n' }],
    ['oversized decimal', { value: '9'.repeat(1024) }],
  ];

  it.each(invalid)('rejects authenticated archives with %s', async (_name, patch) => {
    const blob = await sealRawRecords([r, { ...r, ...patch }]);
    await expect(openNotes(withSeed, blob)).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
  });

  it.each(invalid)('refuses to seal %s before deriving a key or drawing randomness', async (_name, patch) => {
    const rng = { getRandomValues: (): never => { throw new Error('unexpected randomness'); } };
    const access = (): never => { throw new Error('unexpected seed access'); };
    await expect(sealNotes(access as never, [r, { ...r, ...patch }], rng)).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('preserves v1 boundary records and optional leaf positions', async () => {
    const { leafIndex: _leafIndex, ...withoutLeaf } = r;
    void _leafIndex;
    const records = [
      { ...withoutLeaf, index: 0, value: '0', label: '0', spent: true },
      { ...r, index: 2 ** 32 - 1, leafIndex: 2 ** 32 - 1, value: MAX_VALUE.toString(), label: (SNARK_SCALAR_FIELD - 1n).toString() },
    ];
    const back = await openNotes(withSeed, await sealNotes(withSeed, records));
    expect(back).toEqual(records);
    expect(restoreNotes(withSeed, back).map(toRecord)).toEqual(records);
  });
});

describe('seed backup', () => {
  it.each([0, 1, 15])('refuses export of an unusable %i-byte seed before randomness', async (length) => {
    const seed = new Uint8Array(length).fill(42);
    const rng = { getRandomValues: (): never => { throw new Error('unexpected randomness'); } };
    await expect(exportSeedEncrypted((f) => f(seed), 'synthetic passphrase', { logN: 10, rng })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(seed).toEqual(new Uint8Array(length).fill(42));
  });

  it.each([0, 1, 15])('rejects an authenticated legacy backup containing a %i-byte seed', async (length) => {
    const salt = new Uint8Array(16).fill(7);
    const iv = new Uint8Array(12).fill(8);
    const raw = scrypt(new TextEncoder().encode('synthetic passphrase'), salt, { N: 1024, r: 8, p: 1, dkLen: 32 });
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    raw.fill(0);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('ghostpay/pool-notes/v1') }, key, new Uint8Array(length).fill(42));
    const blob = JSON.stringify({ v: 1, logN: 10, salt: Buffer.from(salt).toString('base64'), iv: Buffer.from(iv).toString('base64'), ct: Buffer.from(ct).toString('base64') });
    await expect(importSeedEncrypted(blob, 'synthetic passphrase')).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
  });

  it.each([16, 32, 64])('preserves usable %i-byte seeds and derived note keys', async (length) => {
    const seed = new Uint8Array(length).fill(42);
    const original = deriveNoteSecrets((f) => f(seed), 31337, POOL, 2);
    const blob = await exportSeedEncrypted((f) => f(seed), 'synthetic passphrase', { logN: 10 });
    const restored = await importSeedEncrypted(blob, 'synthetic passphrase');
    try {
      expect(restored.equals(seed)).toBe(true);
      expect(deriveNoteSecrets((f) => restored.use(f), 31337, POOL, 2)).toEqual(original);
      expect(seed).toEqual(new Uint8Array(length).fill(42));
    } finally {
      restored.dispose();
    }
  });

  it.each([9, 21, 10.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses unsupported export scrypt cost %s', async (logN) => {
    await expect(exportSeedEncrypted(withSeed, 'correct horse', { logN })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
  it.each([9, 21, 10.5])('refuses unsupported import scrypt cost %s', async (logN) => {
    const blob = await exportSeedEncrypted(withSeed, 'correct horse', { logN: 10 });
    const envelope = JSON.parse(blob) as Record<string, unknown>;
    await expect(importSeedEncrypted(JSON.stringify({ ...envelope, logN }), 'correct horse')).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
  });
  it('roundtrips with a passphrase', async () => {
    const box = createPoolSeed();
    const blob = await exportSeedEncrypted((f) => box.use(f), 'correct horse', { logN: 10 });
    const back = await importSeedEncrypted(blob, 'correct horse');
    expect(back.equals(box)).toBe(true);
    await expect(importSeedEncrypted(blob, 'wrong horse!')).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
    await expect(importSeedEncrypted('{}', 'correct horse')).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
    await expect(exportSeedEncrypted((f) => box.use(f), 'short')).rejects.toThrow(/short/);
    expect(String(box)).not.toMatch(/[0-9a-f]{16}/);
    box.dispose();
    back.dispose();
  });
  it('default scrypt cost and rng injection', async () => {
    const rng = { getRandomValues: <T extends ArrayBufferView | null>(a: T): T => { if (a) new Uint8Array(a.buffer, a.byteOffset, a.byteLength).fill(7); return a; } };
    const box = createPoolSeed(rng);
    const blob = await exportSeedEncrypted((f) => box.use(f), 'passphrase-1', { rng: rng, logN: 10 });
    expect((JSON.parse(blob) as { logN: number }).logN).toBe(10);
    expect(await sealNotes(withSeed, [], rng as never)).toContain('"iv":"BwcHBwcHBwcHBwcH"');
  });
});

describe('browser-compatible v1 archives', () => {
  it('roundtrips seed and note archives without a Node Buffer global', async () => {
    const saved = globalThis.Buffer;
    const seed = new Uint8Array(32).fill(42);
    const access = <T>(fn: (bytes: Uint8Array) => T): T => fn(seed);
    const records = [toRecord(note)];
    const passphrase = 'synthetic browser recovery';
    let result: { records: typeof records; seedMatches: boolean } | undefined;
    try {
      // Browser runtime has Web Crypto and atob/btoa, not Node Buffer.
      Object.defineProperty(globalThis, 'Buffer', { value: undefined, configurable: true, writable: true });
      const archive = await exportSeedEncrypted(access, passphrase, { logN: 10 });
      const notes = await sealNotes(access, records);
      const recovered = await importSeedEncrypted(archive, passphrase);
      try {
        result = { records: await openNotes((fn) => recovered.use(fn), notes), seedMatches: recovered.equals(seed) };
      } finally {
        recovered.dispose();
      }
    } finally {
      Object.defineProperty(globalThis, 'Buffer', { value: saved, configurable: true, writable: true });
    }
    expect(result).toEqual({ records, seedMatches: true });
  });
});
