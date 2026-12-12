/**
 * SA-04 regression: in the qualification composition the stealth key is unsealed (`signer.withKey`) only after
 * `GuardedZamaPort.open` holds a granted, checked lease from the `SessionAuthority`. A locked authority refuses without
 * unsealing; a queued request does not unseal while it waits; a request that times out in the queue never unseals; and
 * the key stays inside `withKey` until the session is closed. Synthetic fixtures; fake inner port.
 * Command: npx --no -- vitest run src/qualification/regression.audit-SA-04.test.ts --coverage=false
 */
import { describe, expect, it } from 'vitest';
import type { Hex } from 'viem';
import { ZamaBackend, type ZamaSdkPort } from '../backends/zama.js';
import { evidence } from '../backends/zama.testutil.js';
import { CtError } from '../errors.js';
import { STEALTH_KEY, makeSigner } from '../fixtures.testutil.js';
import { SessionAuthority } from './authority.js';
import { GuardedZamaPort } from './composition.js';

const SEPOLIA = 11155111;
const HANDLE: Hex = evidence(SEPOLIA).handle;
const CONTRACT = '0x00000000000000000000000000000000000000b2';

const opened: { stealthKey?: Hex }[] = [];
const inner: ZamaSdkPort = {
  open: (o) => {
    opened.push({ ...(o.stealthKey === undefined ? {} : { stealthKey: o.stealthKey }) });
    return Promise.resolve({
      encrypt: () => Promise.reject(new Error('unused')),
      decryptValue: () => Promise.resolve(1n),
      decryptPublic: () => Promise.reject(new Error('unused')),
      close: () => undefined,
    });
  },
};

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'resolved';
  } catch (e) {
    expect(e).toBeInstanceOf(CtError);
    return (e as CtError).code;
  }
}

describe('SA-04 guarded user decryption unseals the stealth key only under a granted lease', () => {
  it('a locked authority refuses userDecrypt without unsealing the stealth key', async () => {
    const authority = new SessionAuthority({ maxQueued: 4, deadlineMs: 1000 }); // starts locked
    const backend = new ZamaBackend(new GuardedZamaPort({ inner, authority, chainId: SEPOLIA, requestTimeoutMs: 1000, kind: 'user-decrypt' }));
    const signer = makeSigner(STEALTH_KEY);
    expect(await codeOf(backend.userDecrypt({ chainId: SEPOLIA, contract: CONTRACT, handle: HANDLE, signer }))).toBe('SESSION_LOCKED');
    expect(signer.calls).toBe(0);
  });

  it('a queued userDecrypt does not unseal the key while another lease is held', async () => {
    const authority = new SessionAuthority({ maxQueued: 4, deadlineMs: 5000 });
    authority.unlock();
    const held = await authority.acquire('artifact'); // another operation holds the only lease
    const backend = new ZamaBackend(new GuardedZamaPort({ inner, authority, chainId: SEPOLIA, requestTimeoutMs: 1000, kind: 'user-decrypt' }));
    let heldReleased = false;
    let unsealedWhileQueued = false;
    let keyInUse = false;
    let keyInUseAtDecrypt = false;
    const signer = {
      address: makeSigner(STEALTH_KEY).address,
      withKey: async <T>(fn: (k: Hex) => Promise<T>): Promise<T> => {
        unsealedWhileQueued = !heldReleased;
        keyInUse = true;
        try {
          return await fn(STEALTH_KEY);
        } finally {
          keyInUse = false; // the signer wipes the key here
        }
      },
    };
    const decrypting = new ZamaBackend({
      opensWithSigner: true,
      open: async (o) => {
        const s = await new GuardedZamaPort({ inner, authority, chainId: SEPOLIA, requestTimeoutMs: 1000, kind: 'user-decrypt' }).open(o);
        return {
          ...s,
          decryptValue: async (p) => {
            keyInUseAtDecrypt = keyInUse;
            return s.decryptValue(p);
          },
        };
      },
    });
    const pending = backend.userDecrypt({ chainId: SEPOLIA, contract: CONTRACT, handle: HANDLE, signer });
    await new Promise((r) => setTimeout(r, 20));
    expect(unsealedWhileQueued).toBe(false);
    heldReleased = true;
    held.release();
    await expect(pending).resolves.toBe(1n);
    expect(unsealedWhileQueued).toBe(false);
    // The key reaches the SDK session and is held for the whole session, then released once it closes.
    await expect(decrypting.userDecrypt({ chainId: SEPOLIA, contract: CONTRACT, handle: HANDLE, signer })).resolves.toBe(1n);
    expect(keyInUseAtDecrypt).toBe(true);
    expect(opened.at(-1)).toEqual({ stealthKey: STEALTH_KEY });
    await new Promise((r) => setTimeout(r, 0));
    expect(keyInUse).toBe(false);
    expect(authority.stats().active).toBe(0);
  });

  it('a lease that times out in the queue never enters withKey', async () => {
    const authority = new SessionAuthority({ maxQueued: 4, deadlineMs: 30 });
    authority.unlock();
    const held = await authority.acquire('artifact');
    const backend = new ZamaBackend(new GuardedZamaPort({ inner, authority, chainId: SEPOLIA, requestTimeoutMs: 1000, kind: 'user-decrypt' }));
    const signer = makeSigner(STEALTH_KEY);
    const before = opened.length;
    expect(await codeOf(backend.userDecrypt({ chainId: SEPOLIA, contract: CONTRACT, handle: HANDLE, signer }))).toBe('TIMEOUT');
    expect(signer.calls).toBe(0);
    expect(opened.length).toBe(before);
    held.release();
  });

  it('re-checks the lease after unsealing: a lock during a passphrase wait opens no session', async () => {
    const authority = new SessionAuthority({ maxQueued: 4, deadlineMs: 5000 });
    authority.unlock();
    const backend = new ZamaBackend(new GuardedZamaPort({ inner, authority, chainId: SEPOLIA, requestTimeoutMs: 1000, kind: 'user-decrypt' }));
    let answer: (() => void) | undefined;
    let wiped = false;
    const signer = {
      address: makeSigner(STEALTH_KEY).address,
      withKey: async <T>(fn: (k: Hex) => Promise<T>): Promise<T> => {
        await new Promise<void>((r) => {
          answer = r;
        });
        try {
          return await fn(STEALTH_KEY);
        } finally {
          wiped = true;
        }
      },
    };
    const before = opened.length;
    const pending = codeOf(backend.userDecrypt({ chainId: SEPOLIA, contract: CONTRACT, handle: HANDLE, signer }));
    await new Promise((r) => setTimeout(r, 5));
    expect(answer).toBeDefined();
    authority.lock();
    expect(await pending).toBe('SESSION_LOCKED');
    answer?.(); // the passphrase arrives late
    await new Promise((r) => setTimeout(r, 0));
    expect(opened.length).toBe(before);
    expect(wiped).toBe(true); // the late key use ends at once
    expect(authority.stats().active).toBe(0);
  });

  it.each([
    ['rejects', (): Promise<never> => Promise.reject(new Error('passphrase for 0xsecret was wrong'))],
    ['throws', (): never => {
      throw new Error('key=0xsecret');
    }],
    ['never calls back', (): Promise<never> => Promise.resolve(undefined as never)],
  ])('a signer that %s fails with a fixed message and opens no session', async (_name, withKey) => {
    const authority = new SessionAuthority({ maxQueued: 4, deadlineMs: 1000 });
    authority.unlock();
    const backend = new ZamaBackend(new GuardedZamaPort({ inner, authority, chainId: SEPOLIA, requestTimeoutMs: 1000, kind: 'user-decrypt' }));
    const before = opened.length;
    const err = await backend
      .userDecrypt({ chainId: SEPOLIA, contract: CONTRACT, handle: HANDLE, signer: { address: makeSigner(STEALTH_KEY).address, withKey } })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CtError);
    expect((err as CtError).code).toBe('DECRYPT_FAILED');
    expect((err as CtError).message).not.toContain('secret');
    expect(opened.length).toBe(before);
    expect(authority.stats().active).toBe(0);
  });

  it('refuses a stealth key and a signer together, before any lease', async () => {
    const authority = new SessionAuthority({ maxQueued: 4, deadlineMs: 1000 });
    authority.unlock();
    const port = new GuardedZamaPort({ inner, authority, chainId: SEPOLIA, requestTimeoutMs: 1000, kind: 'user-decrypt' });
    const signer = makeSigner(STEALTH_KEY);
    expect(await codeOf(port.open({ chainId: SEPOLIA, stealthKey: STEALTH_KEY, signer, purpose: 'decrypt' }))).toBe('INVALID_INPUT');
    expect(signer.calls).toBe(0);
    expect(authority.stats().granted).toBe(0);
  });
});
