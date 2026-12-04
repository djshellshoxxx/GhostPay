import { webcrypto } from 'node:crypto';
import { parseConfig, type ProfileConfig } from '@ghostpay/privacy-profiles';
import { expect, it, vi } from 'vitest';
import { createProfileStorage, type ProfileCiphertextCodec, type ProfileCiphertextStore, type ProfileStorageBinding } from './profileStorage';

const binding = { slot: 'opaque-payer-scope-01', accountId: 'account-a', profileId: 'profile-a', role: 'payer', sessionEpoch: 7 } as const;
const reviewed: ProfileConfig = { preset: 'custom', values: { 'invoice.encrypt': 'on' }, acks: [], consents: [] };
const current = () => true;
const encode = (text: string) => new TextEncoder().encode(text);

async function buildCodec(): Promise<ProfileCiphertextCodec> {
  const key = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  return {
    async seal(plaintext, additionalData) {
      const iv = webcrypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, plaintext);
      return Buffer.concat([iv, new Uint8Array(ciphertext)]).toString('base64');
    },
    async open(sealed, additionalData) {
      const packed = new Uint8Array(Buffer.from(sealed, 'base64'));
      const plaintext = await webcrypto.subtle.decrypt(
        { name: 'AES-GCM', iv: packed.slice(0, 12), additionalData }, key, packed.slice(12),
      );
      return new Uint8Array(plaintext);
    },
  };
}

function memoryStore() {
  const records = new Map<string, string>();
  const store: ProfileCiphertextStore = {
    read: slot => Promise.resolve(records.get(slot) ?? null),
    compareAndSwap(slot, expected, ciphertext, guard) {
      guard();
      if ((records.get(slot) ?? null) !== expected) return Promise.resolve(false);
      records.set(slot, ciphertext);
      return Promise.resolve(true);
    },
  };
  return { records, store };
}

function pause() {
  let proceed!: () => void;
  const wait = new Promise<void>(resolve => { proceed = resolve; });
  return { wait, proceed };
}

it('persists only encrypted preferences and restores without consent or authority after a new epoch', async () => {
  const codec = await buildCodec();
  const { records, store } = memoryStore();
  const capture = vi.spyOn(codec, 'seal');
  const first = createProfileStorage(binding, store, codec, current);
  await first.save(await first.read(), { ...reviewed, acks: ['privacy.ack.ctTrust'], consents: ['party:rpc'] });
  const aad = capture.mock.calls[0]![1];
  expect(capture.mock.calls[0]![0].every(byte => byte === 0)).toBe(true);
  const raw = records.get(binding.slot)!;
  expect(raw).not.toContain('invoice.encrypt');
  expect(raw).not.toContain(binding.accountId);
  const decoded = JSON.parse(new TextDecoder().decode(await codec.open(raw, aad))) as { config: ProfileConfig };
  expect(decoded.config).toMatchObject({ acks: [], consents: [] });
  const reopened = createProfileStorage({ ...binding, sessionEpoch: binding.sessionEpoch + 1 }, store, codec, current);
  const result = await reopened.read();
  expect(result).toMatchObject({ kind: 'restore', revision: 1 });
  if (result.kind !== 'restore') throw new Error('Expected restore proposal');
  expect(parseConfig(result.configText)).toMatchObject({ ok: true, config: reviewed });
});

it('authenticates role, account, profile, and opaque slot independently', async () => {
  const codec = await buildCodec();
  const { records, store } = memoryStore();
  const first = createProfileStorage(binding, store, codec, current);
  await first.save(await first.read(), reviewed);
  const original = records.get(binding.slot)!;
  const otherSlot = 'opaque-seller-scope-02';
  records.set(otherSlot, original);
  for (const changed of [
    { ...binding, role: 'seller' as const }, { ...binding, accountId: 'account-b' },
    { ...binding, profileId: 'profile-b' }, { ...binding, slot: otherSlot },
  ]) {
    await expect(createProfileStorage(changed, store, codec, current).read()).rejects.toMatchObject({ code: 'INVALID_STORED' });
  }
  expect(records.get(binding.slot)).toBe(original);
  expect(records.get(otherSlot)).toBe(original);
});

it('allows independent roles and refuses the second writer for one exact ciphertext revision', async () => {
  const codec = await buildCodec();
  const { records, store } = memoryStore();
  const payer = createProfileStorage(binding, store, codec, current);
  const payerTab = createProfileStorage(binding, store, codec, current);
  const seller = createProfileStorage({ ...binding, role: 'seller', slot: 'opaque-seller-scope-02' }, store, codec, current);
  const [p1, p2, s1] = await Promise.all([payer.read(), payerTab.read(), seller.read()]);
  await expect(payer.save(p2, reviewed)).rejects.toMatchObject({ code: 'CONFLICT' });
  await payer.save(p1, reviewed);
  await seller.save(s1, reviewed);
  const winner = records.get(binding.slot);
  await expect(payerTab.save(p2, reviewed)).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(records.get(binding.slot)).toBe(winner);
  const [nextA, nextB] = await Promise.all([payer.read(), payerTab.read()]);
  expect(nextA.revision).toBe(1);
  expect(nextB.revision).toBe(1);
  const settled = await Promise.allSettled([payer.save(nextA, reviewed), payerTab.save(nextB, reviewed)]);
  expect(settled.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(settled.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'CONFLICT' } });
  expect((await payer.read()).revision).toBe(2);
  expect((await seller.read()).revision).toBe(1);
});

it('preserves damaged and unsupported records, including v1 restore without writes', async () => {
  const codec = await buildCodec();
  const { records, store } = memoryStore();
  const target = createProfileStorage(binding, store, codec, current);
  const seal = vi.spyOn(codec, 'seal');
  await target.save(await target.read(), reviewed);
  const aad = seal.mock.calls[0]![1];
  const oldConfig = '{"v":1,"preset":"custom","values":{},"acks":[]}';
  for (const invalid of [
    '{"v":9,"revision":1,"config":{}}',
    '{"v":1,"revision":1,"config":{"v":99}}',
    `{"v":1,"revision":2,"revision":3,"config":${oldConfig}}`,
    `{"v":1,"revision":1,"config":${oldConfig},"unexpected":true}`,
  ]) {
    const damaged = await codec.seal(encode(invalid), aad);
    records.set(binding.slot, damaged);
    await expect(target.read()).rejects.toMatchObject({ code: 'INVALID_STORED' });
    expect(records.get(binding.slot)).toBe(damaged);
  }
  const migrated = await codec.seal(encode(`{"v":1,"revision":5,"config":${oldConfig}}`), aad);
  records.set(binding.slot, migrated);
  const restored = await target.read();
  expect(restored).toMatchObject({ kind: 'restore', revision: 5 });
  if (restored.kind !== 'restore') throw new Error('Expected restore proposal');
  expect(restored.configText).toContain('"v":2');
  expect(records.get(binding.slot)).toBe(migrated);
});

it('never reads or writes with an obsolete session, including during decrypt and inside the write transaction', async () => {
  const codec = await buildCodec();
  const { records, store } = memoryStore();
  const target = createProfileStorage(binding, store, codec, current);
  await target.save(await target.read(), reviewed);
  const original = records.get(binding.slot);
  let active = true;
  const isCurrent = () => active;

  const openGate = pause();
  const openStarted = pause();
  const delayed = createProfileStorage(binding, store, { ...codec, async open(sealed, aad) {
    const plain = await codec.open(sealed, aad);
    openStarted.proceed();
    await openGate.wait;
    return plain;
  } }, isCurrent);
  const reading = delayed.read();
  await openStarted.wait;
  active = false;
  openGate.proceed();
  await expect(reading).rejects.toMatchObject({ code: 'STALE_SCOPE' });

  active = true;
  const commitGate = pause();
  const commitStarted = pause();
  const staleCommit = createProfileStorage(binding, { ...store, async compareAndSwap(slot, expected, next, guard) {
    commitStarted.proceed();
    await commitGate.wait;
    return store.compareAndSwap(slot, expected, next, guard);
  } }, codec, isCurrent);
  const saving = staleCommit.save(await staleCommit.read(), reviewed);
  await commitStarted.wait;
  active = false;
  commitGate.proceed();
  await expect(saving).rejects.toMatchObject({ code: 'STALE_SCOPE' });
  expect(records.get(binding.slot)).toBe(original);
});

it('fails closed on storage denial, invalid input and encryption failure', async () => {
  const codec = await buildCodec();
  const { records, store } = memoryStore();
  const readDenied = createProfileStorage(binding, { ...store, read: () => Promise.reject(new Error('denied')) }, codec, current);
  await expect(readDenied.read()).rejects.toMatchObject({ code: 'STORAGE_FAILURE' });
  const failedEncryption = createProfileStorage(binding, store, { ...codec, seal: () => Promise.reject(new Error('intentional')) }, current);
  const expected = await failedEncryption.read();
  await expect(failedEncryption.save(expected, { ...reviewed, values: { 'invoice.encrypt': 'invalid' } })).rejects.toMatchObject({ code: 'INVALID_CONFIG' });
  await expect(failedEncryption.save(expected, reviewed)).rejects.toMatchObject({ code: 'CIPHERTEXT_FAILURE' });
  const writeDenied = createProfileStorage(binding, { ...store, compareAndSwap: () => Promise.reject(new Error('quota')) }, codec, current);
  await expect(writeDenied.save(await writeDenied.read(), reviewed)).rejects.toMatchObject({ code: 'STORAGE_FAILURE' });
  expect(records.size).toBe(0);
});


it('requires a string slot and a synchronously granted current scope', async () => {
  const codec = await buildCodec();
  const { store } = memoryStore();
  const read = vi.spyOn(store, 'read');
  expect(() => createProfileStorage({ ...binding, slot: 1234567891234567 as never }, store, codec, current))
    .toThrow('INVALID_SCOPE');
  const asyncApproval = (() => Promise.resolve(true)) as unknown as (scope: ProfileStorageBinding) => boolean;
  for (const denied of [() => false, () => { throw new Error('locked'); }, asyncApproval]) {
    await expect(createProfileStorage(binding, store, codec, denied).read()).rejects.toMatchObject({ code: 'STALE_SCOPE' });
  }
  expect(read).not.toHaveBeenCalled();
});
