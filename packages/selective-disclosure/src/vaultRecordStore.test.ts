import { SecretBox } from '@ghostpay/secret-box';
import { describe, expect, it } from 'vitest';
import { DurableReceiptIssuanceRegistry } from './durableRegistry.js';
import { DURABLE_REPLAY_KEY_PREFIX as DURABLE_REPLAY_KEY_PREFIX_FOR_TEST, DurableReplayStore } from './durableReplay.js';
import { MemoryCasBackend } from './testutil/memoryCasBackend.testutil.js';
import { SelectiveDisclosureError } from './types.js';
import { EncryptedAtomicRecordStore } from './vaultRecordStore.js';

const rootKey = (fill = 7): SecretBox => SecretBox.copyOf(new Uint8Array(32).fill(fill));
const NS = 'vault-a';

// Independent implementation of the normative format (DESIGN.md section 7), used to forge and to cross-check blobs.
const enc = new TextEncoder();
const SALT = enc.encode('GhostPay/sd/vault-record/v1');
async function specKeys(fill: number, namespace: string): Promise<{ aes: CryptoKey; mac: CryptoKey }> {
  const base = await crypto.subtle.importKey('raw', new Uint8Array(32).fill(fill), 'HKDF', false, ['deriveKey']);
  const derive = (info: string, alg: AesKeyGenParams | HmacKeyGenParams, use: KeyUsage[]): Promise<CryptoKey> =>
    crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: enc.encode(info) }, base, alg, false, use);
  return {
    aes: await derive(`enc\0${namespace}`, { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']),
    mac: await derive(`key\0${namespace}`, { name: 'HMAC', hash: 'SHA-256', length: 256 }, ['sign']),
  };
}
const b64url = (b: Uint8Array): string => Buffer.from(b).toString('base64url');
async function specStorageKey(fill: number, ns: string, key: string): Promise<string> {
  return `sdr1.${b64url(new Uint8Array(await crypto.subtle.sign('HMAC', (await specKeys(fill, ns)).mac, enc.encode(key))))}`;
}
function specPlain(key: string, value: string): Uint8Array<ArrayBuffer> {
  const k = enc.encode(key);
  const v = enc.encode(value);
  const raw = new Uint8Array(2 + k.length + 2 + v.length);
  raw.set([k.length >> 8, k.length & 255], 0);
  raw.set(k, 2);
  raw.set([v.length >> 8, v.length & 255], 2 + k.length);
  raw.set(v, 4 + k.length);
  const out = new Uint8Array(Math.ceil(raw.length / 256) * 256);
  out.set(raw);
  return out;
}
async function specEncrypt(
  fill: number, ns: string, embeddedKey: string, value: string, slot: string, mutate?: (p: Uint8Array) => void,
): Promise<Uint8Array> {
  const plain = specPlain(embeddedKey, value);
  mutate?.(plain);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const aad = new Uint8Array([...enc.encode('GhostPay/sd/vault-record/v1\0'), ...enc.encode(ns), 0, ...enc.encode(slot)]);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, (await specKeys(fill, ns)).aes, plain));
  return new Uint8Array([1, ...iv, ...ct]);
}

async function make(backend = new MemoryCasBackend(), opts: { fill?: number; namespace?: string } = {}) {
  const store = await EncryptedAtomicRecordStore.create({
    backend,
    rootKey: rootKey(opts.fill),
    namespace: opts.namespace ?? NS,
  });
  return { backend, store };
}

const code = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (e) {
    return e instanceof SelectiveDisclosureError ? e.code : `other:${String(e)}`;
  }
  return 'no-throw';
};

describe('EncryptedAtomicRecordStore basics', () => {
  it('returns null for an absent key and round-trips a value', async () => {
    const { store } = await make();
    expect(await store.get('k')).toBeNull();
    expect(await store.compareAndSwap('k', null, 'v1:issued')).toBe(true);
    expect(await store.get('k')).toBe('v1:issued');
  });

  it('round-trips empty, unicode and max-size values', async () => {
    const { store } = await make();
    for (const [k, v] of [['a', ''], ['ключ-🔑', 'значение-✓'], ['k'.repeat(512), 'x'.repeat(1024)]] as const) {
      expect(await store.compareAndSwap(k, null, v)).toBe(true);
      expect(await store.get(k)).toBe(v);
    }
  });

  it('CAS: mismatched expected loses, matching expected wins, stale expected loses', async () => {
    const { store } = await make();
    expect(await store.compareAndSwap('k', 'x', 'a')).toBe(false); // absent but expected a value
    expect(await store.compareAndSwap('k', null, 'a')).toBe(true);
    expect(await store.compareAndSwap('k', null, 'b')).toBe(false); // present but expected absent
    expect(await store.compareAndSwap('k', 'zzz', 'b')).toBe(false);
    expect(await store.compareAndSwap('k', 'a', 'b')).toBe(true);
    expect(await store.compareAndSwap('k', 'a', 'c')).toBe(false);
    expect(await store.get('k')).toBe('b');
  });

  it('writes a fresh IV and ciphertext even for an identical value', async () => {
    const { store, backend } = await make();
    await store.compareAndSwap('k', null, 'same');
    const sk = await store.storageKeyFor('k');
    const first = backend.data.get(sk)!.slice();
    await store.compareAndSwap('k', 'same', 'same');
    expect(backend.data.get(sk)).not.toEqual(first);
  });

  it('pads all short values to the same blob length', async () => {
    const { store, backend } = await make();
    const lens = new Set<number>();
    for (const [k, v] of [['a', ''], ['bbbbbb', 'v1:issued'], ['c'.repeat(100), 'v1:12345678901']] as const) {
      await store.compareAndSwap(k, null, v);
      lens.add(backend.data.get(await store.storageKeyFor(k))!.length);
    }
    expect([...lens]).toEqual([1 + 12 + 256 + 16]);
  });

  it('storage key is deterministic, opaque and namespace separated', async () => {
    const a = await make(undefined, { namespace: 'n1' });
    const a2 = await make(undefined, { namespace: 'n1' });
    const b = await make(undefined, { namespace: 'n2' });
    const k = 'ghostpay/sd/replay-store/v1/abcdef';
    const sk = await a.store.storageKeyFor(k);
    expect(sk).toMatch(/^sdr1\.[A-Za-z0-9_-]{43}$/);
    expect(sk).toBe(await a2.store.storageKeyFor(k));
    expect(sk).not.toBe(await b.store.storageKeyFor(k));
    expect(sk).not.toContain('abcdef');
    expect(await make(undefined, { fill: 9 }).then((x) => x.store.storageKeyFor(k))).not.toBe(sk);
  });

  it('stored blob has the version byte and never contains plaintext', async () => {
    const { store, backend } = await make();
    await store.compareAndSwap('very-visible-key', null, 'very-visible-value');
    const blob = backend.data.get(await store.storageKeyFor('very-visible-key'))!;
    expect(blob[0]).toBe(1);
    expect(Buffer.from(blob).includes(Buffer.from('very-visible'))).toBe(false);
  });
});

describe('EncryptedAtomicRecordStore format (independent implementation)', () => {
  it('storage key matches the normative derivation', async () => {
    const { store } = await make();
    expect(await store.storageKeyFor('some/key')).toBe(await specStorageKey(7, NS, 'some/key'));
  });

  it('a blob forged by an independent implementation is readable, and a store blob decrypts under it', async () => {
    const { store, backend } = await make();
    const sk = await specStorageKey(7, NS, 'k');
    backend.data.set(sk, await specEncrypt(7, NS, 'k', 'hello', sk));
    expect(await store.get('k')).toBe('hello');
    expect(await store.compareAndSwap('k', 'hello', 'world')).toBe(true);
    const blob = backend.data.get(sk)!;
    const aad = new Uint8Array([...enc.encode('GhostPay/sd/vault-record/v1\0'), ...enc.encode(NS), 0, ...enc.encode(sk)]);
    const plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: blob.slice(1, 13), additionalData: aad }, (await specKeys(7, NS)).aes, blob.slice(13)),
    );
    expect(plain).toEqual(specPlain('k', 'world'));
  });

  it('extra full padding block (non-minimal padding) is rejected', async () => {
    const { store, backend } = await make();
    const sk = await specStorageKey(7, NS, 'k');
    const padded = await specEncrypt(7, NS, 'k', 'v', sk);
    // re-encrypt a 512-byte plaintext by wrapping specPlain
    const plain = new Uint8Array(512);
    plain.set(specPlain('k', 'v'));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const aad = new Uint8Array([...enc.encode('GhostPay/sd/vault-record/v1\0'), ...enc.encode(NS), 0, ...enc.encode(sk)]);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, (await specKeys(7, NS)).aes, plain));
    backend.data.set(sk, new Uint8Array([1, ...iv, ...ct]));
    expect(await code(store.get('k'))).toBe('RECORD_STORE_CORRUPT');
    backend.data.set(sk, padded);
    expect(await store.get('k')).toBe('v');
  });
});

describe('EncryptedAtomicRecordStore input validation', () => {
  it('rejects bad keys and values without touching storage', async () => {
    const { store, backend } = await make();
    const bad: Array<[unknown, unknown]> = [
      ['', 'v'],
      ['k'.repeat(513), 'v'],
      ['é'.repeat(257), 'v'], // 514 UTF-8 bytes
      ['\ud800', 'v'],
      ['k', '\udc00x'],
      ['k', 'x'.repeat(1025)],
      [1, 'v'],
      ['k', 2],
    ];
    for (const [k, v] of bad) {
      expect(await code(store.compareAndSwap(k as string, null, v as string))).toBe('BAD_INPUT');
    }
    expect(await code(store.get(''))).toBe('BAD_INPUT');
    expect(await code(store.get('\ud800'))).toBe('BAD_INPUT');
    expect(await code(store.compareAndSwap('k', 5 as unknown as string, 'v'))).toBe('BAD_INPUT');
    expect(backend.calls).toBe(0);
  });

  it('rejects bad construction input', async () => {
    const backend = new MemoryCasBackend();
    const mk = (o: Record<string, unknown>) =>
      EncryptedAtomicRecordStore.create({ backend, rootKey: rootKey(), namespace: NS, ...o });
    expect(await code(mk({ namespace: '' }))).toBe('BAD_INPUT');
    expect(await code(mk({ namespace: 'n'.repeat(257) }))).toBe('BAD_INPUT');
    expect(await code(mk({ namespace: 'a\ud800' }))).toBe('BAD_INPUT');
    expect(await code(mk({ namespace: 3 }))).toBe('BAD_INPUT');
    expect(await code(mk({ backend: {} }))).toBe('BAD_INPUT');
    expect(await code(mk({ backend: null }))).toBe('BAD_INPUT');
    expect(await code(mk({ rootKey: new Uint8Array(32) }))).toBe('BAD_SECRET');
    expect(await code(mk({ rootKey: SecretBox.copyOf(new Uint8Array(31)) }))).toBe('BAD_SECRET');
    expect(await code(mk({ rootKey: SecretBox.copyOf(new Uint8Array(33)) }))).toBe('BAD_SECRET');
    const disposed = rootKey();
    disposed.dispose();
    expect(await code(mk({ rootKey: disposed }))).toBe('BAD_SECRET');
  });

  it('does not consume the caller root key box', async () => {
    const box = rootKey();
    await EncryptedAtomicRecordStore.create({ backend: new MemoryCasBackend(), rootKey: box, namespace: NS });
    expect(box.disposed).toBe(false);
  });
});

describe('EncryptedAtomicRecordStore tamper and corruption', () => {
  it('any single flipped byte makes get and CAS throw and leaves the record unchanged', async () => {
    const { store, backend } = await make();
    await store.compareAndSwap('k', null, 'v1:issued');
    const sk = await store.storageKeyFor('k');
    const good = backend.data.get(sk)!.slice();
    for (let i = 0; i < good.length; i += 1) {
      const bad = good.slice();
      bad[i] = bad[i]! ^ 0x01;
      backend.data.set(sk, bad);
      expect(await code(store.get('k'))).toBe('RECORD_STORE_CORRUPT');
      expect(await code(store.compareAndSwap('k', 'v1:issued', 'v1:exported'))).toBe('RECORD_STORE_CORRUPT');
      expect(await code(store.compareAndSwap('k', null, 'v1:exported'))).toBe('RECORD_STORE_CORRUPT');
      expect(backend.data.get(sk)).toEqual(bad);
    }
  });

  it('rejects truncated, extended, empty and wrong-version blobs', async () => {
    const { store, backend } = await make();
    await store.compareAndSwap('k', null, 'v');
    const sk = await store.storageKeyFor('k');
    const good = backend.data.get(sk)!.slice();
    const variants = [
      new Uint8Array(0),
      good.slice(0, 28),
      good.slice(0, good.length - 1),
      new Uint8Array([...good, 0]),
      new Uint8Array([2, ...good.slice(1)]),
      new Uint8Array(3000),
    ];
    for (const v of variants) {
      backend.data.set(sk, v);
      expect(await code(store.get('k'))).toBe('RECORD_STORE_CORRUPT');
    }
  });

  it('rejects a non-bytes value from the backend', async () => {
    const { store, backend } = await make();
    backend.faults = ['bad-get-type'];
    expect(await code(store.get('k'))).toBe('RECORD_STORE_CORRUPT');
  });

  it('slot swap: a valid blob copied to another key fails', async () => {
    const { store, backend } = await make();
    await store.compareAndSwap('a', null, 'v1:issued');
    await store.compareAndSwap('b', null, 'v1:exported');
    backend.data.set(await store.storageKeyFor('b'), backend.data.get(await store.storageKeyFor('a'))!.slice());
    expect(await code(store.get('b'))).toBe('RECORD_STORE_CORRUPT');
    expect(await code(store.compareAndSwap('b', 'v1:issued', 'x'))).toBe('RECORD_STORE_CORRUPT');
  });

  it('embedded key mismatch fails even with a valid AEAD tag', async () => {
    // Build a blob for key "a" but under key "b"'s slot using the same keys: needs AAD of "b", so the tag is valid
    // only if the plaintext embeds "a". Done through a second store sharing the same root key and namespace.
    const { store, backend } = await make();
    await store.compareAndSwap('a', null, 'v1:issued');
    const skB = await store.storageKeyFor('b');
    backend.data.set(skB, await specEncrypt(7, NS, 'a', 'v1:issued', skB));
    expect(await code(store.get('b'))).toBe('RECORD_STORE_CORRUPT');
  });

  it('nonzero padding fails even with a valid AEAD tag', async () => {
    const { store, backend } = await make();
    const sk = await store.storageKeyFor('a');
    backend.data.set(sk, await specEncrypt(7, NS, 'a', 'v', sk, (p) => { p[p.length - 1] = 1; }));
    expect(await code(store.get('a'))).toBe('RECORD_STORE_CORRUPT');
    // control: the same forgery without the nonzero padding byte is accepted, so the rejection above is the padding rule
    backend.data.set(sk, await specEncrypt(7, NS, 'a', 'v', sk));
    expect(await store.get('a')).toBe('v');
  });

  it('wrong root key or wrong namespace cannot read', async () => {
    const backend = new MemoryCasBackend();
    const { store } = await make(backend);
    await store.compareAndSwap('k', null, 'secret');
    const sk = await store.storageKeyFor('k');
    const wrongKey = await make(backend, { fill: 8 });
    backend.data.set(await wrongKey.store.storageKeyFor('k'), backend.data.get(sk)!.slice());
    expect(await code(wrongKey.store.get('k'))).toBe('RECORD_STORE_CORRUPT');
    const wrongNs = await make(backend, { namespace: 'vault-b' });
    backend.data.set(await wrongNs.store.storageKeyFor('k'), backend.data.get(sk)!.slice());
    expect(await code(wrongNs.store.get('k'))).toBe('RECORD_STORE_CORRUPT');
    // Namespace in AAD, not just in key derivation: same keys but a different namespace string is covered above.
  });
});

describe('EncryptedAtomicRecordStore concurrency and faults', () => {
  it('50 parallel CAS on one key with one expected: exactly one wins (interleaved backend)', async () => {
    const { store, backend } = await make();
    let n = 0;
    backend.yields = () => (n++ * 7) % 5;
    const results = await Promise.all(Array.from({ length: 50 }, (_, i) => store.compareAndSwap('k', null, `v${i}`)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await store.get('k')).toMatch(/^v\d+$/);
  });

  it('a second store instance over the same backend sees the state (persistence)', async () => {
    const backend = new MemoryCasBackend();
    await (await make(backend)).store.compareAndSwap('k', null, 'kept');
    expect(await (await make(backend)).store.get('k')).toBe('kept');
  });

  it('backend failures propagate and non-boolean CAS fails closed', async () => {
    const { store, backend } = await make();
    backend.faults = ['throw-before'];
    await expect(store.get('k')).rejects.toThrow();
    backend.faults = ['none', 'bad-cas-type'];
    expect(await code(store.compareAndSwap('k', null, 'v'))).toBe('RECORD_STORE_CORRUPT');
    backend.faults = ['none', 'throw-after'];
    await expect(store.compareAndSwap('k', null, 'v')).rejects.toThrow();
    expect(await store.get('k')).toBe('v'); // lost ack: write applied
  });

  it('a lying backend that drops the write is visible to the read-back consumers', async () => {
    const { store, backend } = await make();
    backend.faults = ['none', 'drop-write'];
    expect(await store.compareAndSwap('k', null, 'v')).toBe(true);
    expect(await store.get('k')).toBeNull();
  });
});

const rk = (n: number): `0x${string}` => `0x${n.toString(16).padStart(64, '0')}`;

describe('EncryptedAtomicRecordStore consumers over the memory backend', () => {
  it('DurableReplayStore: consume then already-consumed, across a reload', async () => {
    const backend = new MemoryCasBackend();
    const a = new DurableReplayStore((await make(backend)).store, 'ns', () => 100);
    expect(await a.consume(rk(1), 200)).toBe('consumed');
    const b = new DurableReplayStore((await make(backend)).store, 'ns', () => 100);
    expect(await b.consume(rk(1), 200)).toBe('already-consumed');
  });

  it('DurableReceiptIssuanceRegistry: issued blocks exported', async () => {
    const reg = new DurableReceiptIssuanceRegistry((await make()).store, 'ns');
    const addr = `0x${'ab'.repeat(20)}` as const;
    expect(await reg.markIssued(addr)).toBe('recorded');
    expect(await reg.markExported(addr)).toBe('already-issued');
  });

  it('consumers fail closed on lost ack, lying backend and corrupt records', async () => {
    const { store, backend } = await make();
    const replay = new DurableReplayStore(store, 'ns', () => 100);
    backend.faults = ['none', 'none', 'throw-after'];
    expect(await replay.consume(rk(2), 200)).toBe('unavailable');
    expect(await replay.consume(rk(2), 200)).toBe('already-consumed');
    backend.faults = ['none', 'none', 'drop-write'];
    expect(await replay.consume(rk(3), 200)).toBe('unavailable');
    backend.faults = ['throw-before'];
    expect(await replay.consume(rk(4), 200)).toBe('unavailable');
    const sk = await store.storageKeyFor(replay.storageKey(rk(2)));
    const bad = backend.data.get(sk)!.slice();
    bad[40] = bad[40]! ^ 1;
    backend.data.set(sk, bad);
    expect(await replay.consume(rk(2), 300)).toBe('unavailable');
    expect(backend.data.get(sk)).toEqual(bad);
    const reg = new DurableReceiptIssuanceRegistry(store, 'ns');
    const addr = `0x${'cd'.repeat(20)}` as const;
    backend.faults = ['none', 'none', 'throw-after'];
    await expect(reg.markIssued(addr)).rejects.toMatchObject({ code: 'REGISTRY_UNAVAILABLE' });
    expect(await reg.markIssued(addr)).toBe('recorded');
  });
});

describe('sweepExpiredReplayRecords', () => {
  async function seeded() {
    const { store, backend } = await make();
    const replay = new DurableReplayStore(store, 'ns', () => 10);
    const reg = new DurableReceiptIssuanceRegistry(store, 'ns');
    await replay.consume(rk(1), 50); // expired at 50
    await replay.consume(rk(2), 51); // live at 50
    await replay.consume(rk(3), 49); // expired at 50
    await reg.markIssued(`0x${'11'.repeat(20)}`);
    await reg.markExported(`0x${'22'.repeat(20)}`);
    return { store, backend, replay };
  }

  it('deletes only expired replay records (bound <= now), keeps live and registry', async () => {
    const { store, backend, replay } = await seeded();
    expect(await store.sweepExpiredReplayRecords(50, 100)).toEqual({ deleted: 2, kept: 3, skipped: 0 });
    expect(backend.data.size).toBe(3);
    expect(await store.get(replay.storageKey(rk(2)))).toBe('v1:51');
    expect(await store.get(replay.storageKey(rk(1)))).toBeNull();
    expect(await store.sweepExpiredReplayRecords(50, 100)).toEqual({ deleted: 0, kept: 3, skipped: 0 });
  });

  it('matches DurableReplayStore: a record the sweep keeps is live, a deleted one is reusable', async () => {
    for (const now of [48, 49, 50, 51, 52]) {
      const { store, replay } = await seeded();
      await store.sweepExpiredReplayRecords(now, 100);
      const live = new DurableReplayStore(store, 'ns', () => now);
      for (const [i, bound] of [[1, 50], [2, 51], [3, 49]] as const) {
        const swept = (await store.get(replay.storageKey(rk(i)))) === null;
        const outcome = await live.consume(rk(i), now + 100);
        // an unswept record reports consumed only when expired by the store's own rule; a live one is held
        expect(swept ? outcome === 'consumed' : bound <= now || outcome === 'already-consumed').toBe(true);
        if (bound > now) expect(swept).toBe(false);
      }
    }
  });

  it('skips undecodable blobs and non-canonical replay values, never touching them', async () => {
    const { store, backend } = await seeded();
    const junk = new Uint8Array(285).fill(9);
    backend.data.set('sdr1.junk', junk);
    await store.compareAndSwap(`${DURABLE_REPLAY_KEY_PREFIX_FOR_TEST}zz`, null, 'v1:007');
    await store.compareAndSwap(`${DURABLE_REPLAY_KEY_PREFIX_FOR_TEST}yy`, null, 'v1:99999999999999999');
    await store.compareAndSwap(`${DURABLE_REPLAY_KEY_PREFIX_FOR_TEST}xx`, null, 'garbage');
    const before = new Map([...backend.data].map(([k, v]) => [k, v.slice()]));
    const r = await store.sweepExpiredReplayRecords(1_000, 100);
    expect(r).toEqual({ deleted: 3, kept: 2, skipped: 4 });
    for (const k of ['sdr1.junk', await store.storageKeyFor(`${DURABLE_REPLAY_KEY_PREFIX_FOR_TEST}zz`)]) {
      expect(backend.data.get(k)).toEqual(before.get(k));
    }
  });

  it('keeps a record extended after it was read (CAS loses)', async () => {
    const { store, backend, replay } = await seeded();
    const sk = await store.storageKeyFor(replay.storageKey(rk(1)));
    const orig = backend.compareAndSwap.bind(backend);
    let hit = false;
    backend.compareAndSwap = async (k, e, n) => {
      if (!hit && n === null && k === sk) {
        hit = true;
        const other = new DurableReplayStore(store, 'ns', () => 10);
        await other.consume(rk(1), 500); // another tab extends it
      }
      return orig(k, e, n);
    };
    const r = await store.sweepExpiredReplayRecords(50, 100);
    expect(r.deleted).toBe(1);
    expect(await store.get(replay.storageKey(rk(1)))).toBe('v1:500');
  });

  it('skips a record that vanished and a record in a foreign slot', async () => {
    const { store, backend } = await seeded();
    const orig = backend.keys.bind(backend);
    backend.keys = async (l) => [...(await orig(l)), 'sdr1.ghost'];
    expect((await store.sweepExpiredReplayRecords(1_000, 100)).skipped).toBe(1);
  });

  it('refuses a millisecond clock (F-03): Date.now() must not wipe every replay mark', async () => {
    const { store, backend } = await seeded();
    for (const n of [Date.now(), 2 ** 32]) {
      expect(await code(store.sweepExpiredReplayRecords(n, 100))).toBe('BAD_INPUT');
    }
    expect(backend.data.size).toBe(5);
    // The largest accepted second (2106-02-07) still sweeps.
    expect((await store.sweepExpiredReplayRecords(2 ** 32 - 1, 100)).deleted).toBeGreaterThan(0);
  });

  it('skips storage keys that are not this format without asking the backend (F-04)', async () => {
    const { store, backend } = await seeded();
    const orig = backend.keys.bind(backend);
    const foreign = ['other-app-key', 'sdr1.' + 'A'.repeat(60), 'sdr1.short', 'sdr1.' + '+'.repeat(43)];
    backend.keys = async (l) => [...(await orig(l)), ...foreign];
    const origGet = backend.get.bind(backend);
    const asked: string[] = [];
    backend.get = async (k) => {
      asked.push(k);
      return origGet(k);
    };
    const r = await store.sweepExpiredReplayRecords(50, 100);
    expect(r.skipped).toBe(foreign.length);
    expect(asked.some((k) => foreign.includes(k))).toBe(false);
  });

  it('validates arguments and propagates backend failures without deleting', async () => {
    const { store, backend } = await seeded();
    for (const [n, l] of [[-1, 10], [1.5, 10], [NaN, 10], [1, 0], [1, 0.5], [1, 2_000_000]] as const) {
      expect(await code(store.sweepExpiredReplayRecords(n, l))).toBe('BAD_INPUT');
    }
    await expect(store.sweepExpiredReplayRecords(1_000, 2)).rejects.toThrow(); // more than limit records
    expect(backend.data.size).toBe(5);
    backend.keys = () => Promise.resolve('x' as unknown as string[]);
    expect(await code(store.sweepExpiredReplayRecords(1_000, 10))).toBe('BAD_INPUT');
  });
});

describe('forged blobs with a valid AEAD tag (mutation-review regressions)', () => {
  it('get: value length above the maximum is corrupt even when padding is otherwise minimal', async () => {
    const { store, backend } = await make();
    const sk = await store.storageKeyFor('a');
    backend.data.set(sk, await specEncrypt(7, NS, 'a', 'x'.repeat(1025), sk));
    expect(await code(store.get('a'))).toBe('RECORD_STORE_CORRUPT');
    backend.data.set(sk, await specEncrypt(7, NS, 'a', 'x'.repeat(1024), sk)); // control
    expect(await store.get('a')).toBe('x'.repeat(1024));
  });

  it('sweep: a blob whose embedded key does not hash to its slot is skipped, never deleted', async () => {
    const { store, backend } = await make();
    const slot = await store.storageKeyFor('some-other-key');
    const replayKey = `${DURABLE_REPLAY_KEY_PREFIX_FOR_TEST}${'ab'.repeat(32)}`;
    backend.data.set(slot, await specEncrypt(7, NS, replayKey, 'v1:5', slot));
    expect(await store.sweepExpiredReplayRecords(1_000, 10)).toEqual({ deleted: 0, kept: 0, skipped: 1 });
    expect(backend.data.has(slot)).toBe(true);
    // control: the same record in its own slot is an expired replay record and is deleted
    const own = await specStorageKey(7, NS, replayKey);
    backend.data.delete(slot);
    backend.data.set(own, await specEncrypt(7, NS, replayKey, 'v1:5', own));
    expect(await store.sweepExpiredReplayRecords(1_000, 10)).toEqual({ deleted: 1, kept: 0, skipped: 0 });
  });

  it('sweep: an empty embedded key (key length 0) is corrupt even in the slot HMAC(empty) names', async () => {
    const { store, backend } = await make();
    const slot = await specStorageKey(7, NS, '');
    backend.data.set(slot, await specEncrypt(7, NS, '', 'v', slot));
    expect(await store.sweepExpiredReplayRecords(1_000, 10)).toEqual({ deleted: 0, kept: 0, skipped: 1 });
  });
});
