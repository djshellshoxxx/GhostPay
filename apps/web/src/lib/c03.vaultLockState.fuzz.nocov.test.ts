import { webcrypto } from 'node:crypto';
import {
  SecretBox,
  SecretBoxError,
  SecretScope,
  assertNoSecretBox,
  withScope,
  withScopeAsync,
} from '@ghostpay/secret-box';
import {
  type CryptoDeps,
  MAX_ITERATIONS,
  MAX_PASSWORD_LENGTH,
  VaultError,
  backupFromText,
  backupToText,
  newKeyContext,
  normalizeNewPassword,
  normalizePasswordForUnlock,
  parseHeader,
  seal,
} from '@ghostpay/ux-vault';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type AppLockReason, notifyAppLock, subscribeAppLock } from './appLock';
import { IdbTagStore } from './idbStore';
import type { EncryptedTagRecord } from './tags';

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nextInt(rng: () => number, maxExclusive: number): number {
  return Math.floor(rng() * maxExclusive);
}

const VALID_ID = '00112233445566778899aabbccddeeff';
const subtle = webcrypto.subtle as unknown as SubtleCrypto;

function fastDeps(): CryptoDeps {
  return {
    rng: (n) => webcrypto.getRandomValues(new Uint8Array(n)),
    subtle,
    kdf: { iterations: 1, minIterations: 1 },
  };
}

function makeRecord(i: number): EncryptedTagRecord {
  const hex = i.toString(16).padStart(64, '0');
  const now = 1_700_000_000_000 + i;
  return {
    schemaVersion: 2,
    recordId: `rec-${i}`,
    chainId: 84532,
    lookupKey: hex,
    iv: '01'.repeat(12),
    ciphertext: 'ab'.repeat(32),
    createdAt: now,
    updatedAt: now,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('C03 105,000-case seeded vault, secret-box, and session-lock fuzz suite', () => {
  it('[seed=2026120830] 25,000 hostile backupFromText & parseHeader inputs fail closed with typed VaultError', async () => {
    const seed = 2026120830;
    const rng = createRng(seed);
    const deps = fastDeps();
    const ctx = await newKeyContext(deps, 'valid-passphrase-1234', VALID_ID, 'backup');
    const validBlob = await seal(deps, ctx, new Uint8Array([1, 2, 3, 4]));
    const validText = backupToText(validBlob);
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_+/= \t\n\u0000\uFDFA';

    for (let i = 0; i < 25_000; i++) {
      let candidate: string;
      if (i % 5 === 0) {
        const cut = nextInt(rng, validText.length + 1);
        const chars = validText.slice(0, cut).split('');
        if (chars.length > 0 && rng() < 0.7) {
          chars[nextInt(rng, chars.length)] = alphabet[nextInt(rng, alphabet.length)]!;
        }
        candidate = chars.join('');
      } else {
        const len = nextInt(rng, 140);
        let out = rng() < 0.5 ? 'GPVB1.' : '';
        for (let j = 0; j < len; j++) {
          out += alphabet[nextInt(rng, alphabet.length)]!;
        }
        candidate = out;
      }

      let parsed: ReturnType<typeof parseHeader> | undefined;
      try {
        const decoded = backupFromText(candidate);
        parsed = parseHeader(deps, decoded, 'backup');
      } catch (error) {
        expect(error).toBeInstanceOf(VaultError);
        const code = (error as VaultError).code;
        expect(['CORRUPT', 'UNSUPPORTED_VERSION', 'LIMIT']).toContain(code);
      }
      if (parsed !== undefined) {
        expect(parsed.profileId).toMatch(/^[0-9a-f]{32}$/);
        expect(parsed.purpose).toBe('backup');
      }
    }
  });

  it('[seed=2026120831] 20,000 NFKC & length-boundary password checks enforce MAX_PASSWORD_LENGTH after normalization', () => {
    const seed = 2026120831;
    const rng = createRng(seed);
    const fragments = ['a', 'Z', '0', ' ', '-', 'ｐ', 'ａ', '\uFDFA', '\u00e9', 'e\u0301', '\u212b', '🔒'];
    let nfkcOverflowCount = 0;

    for (let i = 0; i < 20_000; i++) {
      let raw = '';
      if (i % 25 === 0) {
        const count = 60 + nextInt(rng, 200);
        raw = '\uFDFA'.repeat(count);
      } else {
        const targetLen = i % 20 === 0 ? 1050 + nextInt(rng, 40) : i % 19 === 0 ? 60 + nextInt(rng, 40) : nextInt(rng, 25);
        for (let j = 0; j < targetLen; j++) {
          raw += fragments[nextInt(rng, fragments.length)]!;
        }
      }
      const nfkc = raw.normalize('NFKC');
      if (raw.length > 0 && raw.length <= MAX_PASSWORD_LENGTH && nfkc.length > MAX_PASSWORD_LENGTH) {
        nfkcOverflowCount += 1;
      }
      const expectedUnlockOk = raw.length > 0 && raw.length <= MAX_PASSWORD_LENGTH && nfkc.length > 0 && nfkc.length <= MAX_PASSWORD_LENGTH;
      if (expectedUnlockOk) {
        expect(normalizePasswordForUnlock(raw)).toBe(nfkc);
      } else {
        try {
          normalizePasswordForUnlock(raw);
          expect.unreachable('expected INVALID_INPUT on oversize/empty password');
        } catch (error) {
          expect(error).toBeInstanceOf(VaultError);
          expect((error as VaultError).code).toBe('INVALID_INPUT');
        }
      }

      const expectedNewOk = expectedUnlockOk && [...nfkc].length >= 10;
      if (expectedNewOk) {
        expect(normalizeNewPassword(raw)).toBe(nfkc);
      } else {
        try {
          normalizeNewPassword(raw);
          expect.unreachable('expected password creation rejection');
        } catch (error) {
          expect(error).toBeInstanceOf(VaultError);
          expect(['INVALID_INPUT', 'WEAK_PASSWORD']).toContain((error as VaultError).code);
        }
      }
    }
    expect(nfkcOverflowCount).toBeGreaterThan(0);
  });

  it('[seed=2026120832] 20,000 parseHeader & newKeyContext policy/purpose/profileId boundary checks fail closed', async () => {
    const seed = 2026120832;
    const rng = createRng(seed);
    const baseDeps = fastDeps();
    const ctx = await newKeyContext(baseDeps, 'valid-passphrase-1234', VALID_ID, 'profile');
    const validBlob = await seal(baseDeps, ctx, new Uint8Array([9, 8, 7]));
    const badPurposes = ['profile', 'backup', 'other', '__proto__', 'constructor', 'toString', ''] as const;
    const badIds = [VALID_ID, '', 'aa', '00'.repeat(15), '00'.repeat(17), 'ZZ'.repeat(16), VALID_ID.toUpperCase()];

    for (let i = 0; i < 20_000; i++) {
      const iterChoices = [0, 1, 500, MAX_ITERATIONS, MAX_ITERATIONS + 1, Number.NaN, -1];
      const iters = iterChoices[nextInt(rng, iterChoices.length)]!;
      const minIters = iterChoices[nextInt(rng, iterChoices.length)]!;
      const purpose = badPurposes[nextInt(rng, badPurposes.length)]! as 'profile';
      const policyOk =
        Number.isSafeInteger(iters) &&
        iters >= 1 &&
        iters <= MAX_ITERATIONS &&
        Number.isSafeInteger(minIters) &&
        minIters >= 1 &&
        minIters <= MAX_ITERATIONS &&
        minIters <= iters;
      const purposeOk = purpose === 'profile' || purpose === 'backup';

      const blob = validBlob.slice();
      if (rng() < 0.5 && blob.length > 10) {
        const idx = nextInt(rng, 10);
        blob[idx] = nextInt(rng, 256);
      }
      const d: CryptoDeps = { ...baseDeps, kdf: { iterations: iters, minIterations: minIters } };
      try {
        const parsed = parseHeader(d, blob, purpose);
        expect(policyOk && purposeOk).toBe(true);
        expect(parsed.purpose).toBe(purpose);
      } catch (error) {
        expect(error).toBeInstanceOf(VaultError);
      }

      const id = badIds[nextInt(rng, badIds.length)]!;
      if (id !== VALID_ID || !purposeOk || !policyOk) {
        await expect(newKeyContext(d, 'valid-passphrase-1234', id, purpose)).rejects.toBeInstanceOf(VaultError);
      }
    }
  });

  it('[seed=2026120833] 20,000 SecretBox / assertNoSecretBox / withScope / keep hostile inputs preserve zeroization', async () => {
    const seed = 2026120833;
    const rng = createRng(seed);
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      for (let i = 0; i < 20_000; i++) {
        const mode = i % 5;
        if (mode === 0) {
          let buf: Uint8Array | undefined;
          const fnThenable = Object.assign(() => undefined, {
            then: (_res: unknown, rej?: (e: unknown) => void) => {
              if (rej) Promise.reject(new Error(`rej-${i}`)).catch(rej);
            },
          });
          expect(() =>
            withScope((s) => {
              buf = s.track(Uint8Array.of(1, 2, 3));
              return fnThenable;
            }),
          ).toThrow(SecretBoxError);
          expect(buf?.every((x) => x === 0)).toBe(true);
        } else if (mode === 1) {
          let buf: Uint8Array | undefined;
          const poisoned: Record<string, unknown> = {};
          Object.defineProperty(poisoned, 'then', {
            get() {
              throw new Error('poison');
            },
          });
          expect(() =>
            withScope((s) => {
              buf = s.track(Uint8Array.of(4, 5));
              return poisoned;
            }),
          ).toThrow(SecretBoxError);
          expect(buf?.every((x) => x === 0)).toBe(true);
        } else if (mode === 2) {
          const scope = new SecretScope();
          const box = scope.box(Uint8Array.of((i % 250) + 1, 9), 'keep-fuzz');
          const foreign = SecretBox.copyOf(Uint8Array.of(7), { label: 'foreign' });
          expect(() => scope.keep(foreign)).toThrow(SecretBoxError);
          foreign.dispose();
          if (rng() < 0.5) {
            expect(scope.keep(box)).toBe(box);
            expect(() => scope.keep(box)).toThrow(SecretBoxError);
            scope.close();
            expect(box.disposed).toBe(false);
            expect(() => scope.keep(box)).toThrow(SecretBoxError);
            box.dispose();
          } else {
            scope.close();
            expect(box.disposed).toBe(true);
            expect(() => scope.keep(box)).toThrow(SecretBoxError);
          }
        } else if (mode === 3) {
          const b = SecretBox.copyOf(Uint8Array.of(9, 10), { label: 'assert' });
          const payload = rng() < 0.5 ? { nested: new Map([['k', [b]]]) } : { ok: [1, 2, new Uint8Array([3, 4])] };
          if ('nested' in payload) {
            expect(() => assertNoSecretBox(payload)).toThrow(SecretBoxError);
          } else {
            expect(() => assertNoSecretBox(payload)).not.toThrow();
          }
          b.dispose();
        } else {
          const box = SecretBox.copyOf(Uint8Array.of(2, 3), { label: 'cb' });
          expect(() => box.use('bad' as unknown as (k: Uint8Array) => void)).toThrow(SecretBoxError);
          expect(box.disposed).toBe(false);
          expect(box.equals(Uint8Array.of(2, 3))).toBe(true);
          box.dispose();
          expect(() => withScope(null as unknown as () => void)).toThrow(SecretBoxError);
        }
      }
      await expect(withScopeAsync(123 as unknown as () => Promise<void>)).rejects.toBeInstanceOf(SecretBoxError);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rejections).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('[seed=2026120834] 10,000 IdbTagStore corrupt-revision, open-recovery, commit, and CAS mismatch rounds preserve storage integrity', async () => {
    const seed = 2026120834;
    const rng = createRng(seed);
    const badRevs: unknown[] = ['bad', -1, Number.NaN, 1.5, Number.MAX_SAFE_INTEGER, null, {}, true];
    const goodRecord = makeRecord(1);

    let mode: 'good' | 'commit' | 'badRev' | 'badRecords' | 'badMeta' | 'onerror' | 'onblocked' | 'casDrift' | 'invalidState' = 'good';
    let revValue: unknown = 0;
    let storedRecords: unknown = [goodRecord];
    let profileValue: unknown = undefined;
    const requests: { result: IDBDatabase; onerror?: () => void; onblocked?: () => void; onsuccess?: () => void }[] = [];
    let closedHandles = 0;
    let putCalled = 0;
    let committedMetaRevs = 0;
    let aborted = 0;
    let injectInvalidState = false;

    const makeDb = (): IDBDatabase =>
      ({
        onversionchange: undefined as (() => void) | undefined,
        onclose: undefined as (() => void) | undefined,
        close: () => {
          closedHandles += 1;
        },
        transaction: () => {
          if (injectInvalidState) {
            injectInvalidState = false;
            const err = new Error('The database connection is closing.');
            err.name = 'InvalidStateError';
            throw err;
          }
          let txAborted = false;
          const metaReq = { result: revValue };
          const profileReq = { result: profileValue };
          const recordsReq = { result: storedRecords, onsuccess: undefined as (() => void) | undefined };
          const lastMetaReq = { onsuccess: undefined as (() => void) | undefined };
          const tx = {
            oncomplete: undefined as (() => void) | undefined,
            onabort: undefined as (() => void) | undefined,
            onerror: undefined as (() => void) | undefined,
            abort: () => {
              txAborted = true;
              aborted += 1;
              queueMicrotask(() => {
                tx.onabort?.();
              });
            },
            objectStore: (name: string) => {
              if (name === 'meta') {
                return {
                  get: (key: string) => (key === 'revision' ? metaReq : profileReq),
                  put: () => {
                    committedMetaRevs += 1;
                    queueMicrotask(() => {
                      lastMetaReq.onsuccess?.();
                      if (!txAborted) tx.oncomplete?.();
                    });
                    return lastMetaReq;
                  },
                  delete: () => undefined,
                };
              }
              return {
                getAll: () => {
                  queueMicrotask(() => {
                    if (recordsReq.onsuccess) recordsReq.onsuccess();
                    else if (!txAborted) tx.oncomplete?.();
                  });
                  return recordsReq;
                },
                put: () => {
                  putCalled += 1;
                },
                delete: () => undefined,
                clear: () => undefined,
              };
            },
          };
          return tx;
        },
      }) as unknown as IDBDatabase;

    const open = vi.fn(() => {
      const db = makeDb();
      const req: { result: IDBDatabase; onerror?: () => void; onblocked?: () => void; onsuccess?: () => void } = { result: db };
      requests.push(req);
      queueMicrotask(() => {
        if (mode === 'onerror') {
          req.onerror?.();
          req.onsuccess?.();
        } else if (mode === 'onblocked') {
          req.onblocked?.();
          req.onsuccess?.();
        } else {
          req.onsuccess?.();
        }
      });
      return req;
    });
    vi.stubGlobal('indexedDB', { open });

    const store = new IdbTagStore();
    for (let i = 0; i < 10_000; i++) {
      const step = i % 7;
      if (step === 0) {
        mode = 'good';
        revValue = nextInt(rng, 1000);
        storedRecords = [goodRecord];
        profileValue = undefined;
        const snap = await store.getSnapshot();
        expect(snap.revision).toBe(revValue);
      } else if (step === 1) {
        mode = 'commit';
        revValue = nextInt(rng, 1000);
        storedRecords = [goodRecord];
        profileValue = { salt: 'aa'.repeat(16), check: { iv: '01'.repeat(12), ciphertext: 'bb'.repeat(16) } };
        const putsBefore = putCalled;
        const revsBefore = committedMetaRevs;
        await expect(store.applyBatch({ puts: [makeRecord(2)], deleteIds: [] })).resolves.toBeUndefined();
        expect(putCalled).toBe(putsBefore + 1);
        expect(committedMetaRevs).toBe(revsBefore + 1);
      } else if (step === 2) {
        mode = 'badRev';
        revValue = badRevs[nextInt(rng, badRevs.length)];
        storedRecords = [goodRecord];
        profileValue = undefined;
        const putsBefore = putCalled;
        const abortsBefore = aborted;
        await expect(store.applyBatch({ puts: [makeRecord(2)], deleteIds: [] })).rejects.toThrow(/Corrupt IndexedDB revision/);
        expect(aborted).toBe(abortsBefore + 1);
        expect(putCalled).toBe(putsBefore);
      } else if (step === 3) {
        mode = rng() < 0.5 ? 'badRecords' : 'badMeta';
        revValue = 2;
        if (mode === 'badRecords') {
          storedRecords = i % 2 === 0 ? { broken: i } : [{ recordId: 123 }];
          profileValue = undefined;
          await expect(store.getSnapshot()).rejects.toThrow(/Corrupt IndexedDB records/);
        } else {
          storedRecords = [goodRecord];
          profileValue = { salt: 42 };
          await expect(store.getSnapshot()).rejects.toThrow(/Corrupt IndexedDB profile metadata/);
        }
      } else if (step === 4) {
        requests[requests.length - 1]?.result.onclose?.(new Event('close'));
        mode = rng() < 0.5 ? 'onerror' : 'onblocked';
        const closesBefore = closedHandles;
        await expect(store.getSnapshot()).rejects.toThrow();
        expect(closedHandles).toBeGreaterThan(closesBefore);
      } else if (step === 5) {
        mode = 'invalidState';
        revValue = 5;
        storedRecords = [goodRecord];
        profileValue = undefined;
        injectInvalidState = true;
        const closesBefore = closedHandles;
        const snap = await store.getSnapshot();
        expect(snap.revision).toBe(5);
        expect(closedHandles).toBeGreaterThan(closesBefore);
        requests[requests.length - 1]?.result.onversionchange?.(new Event('versionchange') as IDBVersionChangeEvent);
      } else {
        mode = 'casDrift';
        revValue = 10;
        storedRecords = [goodRecord];
        profileValue = undefined;
        const expected = { records: [goodRecord], revision: 9 };
        await expect(store.applyBatch({ puts: [makeRecord(3)], deleteIds: [] }, expected)).rejects.toThrow(/tagsChanged|Preview/i);
      }
    }
  });

  it('[seed=2026120835] 10,000 appLock subscribe/unsubscribe/throwing/re-entrant rounds keep broadcasts bounded & safe', () => {
    const seed = 2026120835;
    const rng = createRng(seed);
    const active = new Map<number, () => void>();
    const unsubscribedDuringRun = new Set<number>();
    let calledWhileUnsubscribed = 0;
    let reentrantDepthExceeded = false;
    let maxObservedDepth = 0;
    let currentDepth = 0;
    let reentryDepthMask = 0;
    let extraBranches = 0;

    for (let i = 0; i < 10_000; i++) {
      const op = nextInt(rng, 4);
      if (op === 0 && active.size < 8) {
        const id = i;
        const off = subscribeAppLock((reason) => {
          currentDepth += 1;
          if (currentDepth > maxObservedDepth) maxObservedDepth = currentDepth;
          try {
            if (currentDepth > 8) reentrantDepthExceeded = true;
            if (unsubscribedDuringRun.has(id)) calledWhileUnsubscribed += 1;
            if (id % 3 === 0) throw new Error('observer fault');
            const depthBit = 1 << currentDepth;
            if (currentDepth < 12 && (reentryDepthMask & depthBit) === 0) {
              reentryDepthMask |= depthBit;
              notifyAppLock(reason);
            } else if (currentDepth <= 2 && extraBranches < 2 && id % 5 === 0) {
              extraBranches += 1;
              notifyAppLock(reason);
            }
            if (id % 7 === 0) {
              for (const [targetId, targetOff] of active) {
                if (targetId !== id) {
                  unsubscribedDuringRun.add(targetId);
                  targetOff();
                  active.delete(targetId);
                  break;
                }
              }
            }
          } finally {
            currentDepth -= 1;
          }
        });
        unsubscribedDuringRun.delete(id);
        active.set(id, off);
      } else if (op === 1 && active.size > 0) {
        const firstKey = active.keys().next().value as number;
        active.get(firstKey)?.();
        active.delete(firstKey);
      } else if (op === 2) {
        const reason: AppLockReason = rng() < 0.5 ? 'idle' : 'manual';
        reentryDepthMask = 0;
        extraBranches = 0;
        expect(() => notifyAppLock(reason)).not.toThrow();
      } else {
        expect(() => subscribeAppLock(123 as unknown as (r: AppLockReason) => void)).toThrow(TypeError);
        expect(() => notifyAppLock('invalid' as unknown as AppLockReason)).toThrow(TypeError);
      }
    }

    for (const off of active.values()) off();
    expect(calledWhileUnsubscribed).toBe(0);
    expect(reentrantDepthExceeded).toBe(false);
    expect(maxObservedDepth).toBe(8);
  });
});
