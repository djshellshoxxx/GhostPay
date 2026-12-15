import { describe, expect, it } from 'vitest';
import { digestOf } from '../asset.js';
import { SecretAmount } from '../secret.js';
import { evidenceKeyDigest } from './evidence-key.js';
import { isLiveSecret, isSecretInstance, revealSecret } from './secret-read.js';

const code = (fn: () => unknown): string => {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return (e as { code?: string }).code ?? 'other';
  }
};

describe('intrinsic SecretAmount reads', () => {
  it('reveals a genuine instance through the class method', () => {
    expect(revealSecret(SecretAmount.from(7n), (v) => v + 1n, 'P13_RECORD_INVALID')).toBe(8n);
    expect(isLiveSecret(SecretAmount.from(1n))).toBe(true);
  });

  it('refuses forgeries without calling their reveal', () => {
    let calls = 0;
    const fake = Object.assign(Object.create(SecretAmount.prototype) as object, {
      reveal: () => {
        calls += 1;
        return 1n;
      },
    });
    const proxy = new Proxy(SecretAmount.from(1n), {
      get: (t, k) => (k === 'reveal' ? () => ((calls += 1), 1n) : (Reflect.get(t, k) as unknown)),
    });
    const transparent = new Proxy(SecretAmount.from(1n), {});
    for (const bad of [fake, proxy, transparent, null, undefined, 5n, {}, { reveal: () => 1n }]) {
      expect(isLiveSecret(bad)).toBe(false);
      expect(isSecretInstance(bad)).toBe(false);
      expect(code(() => revealSecret(bad, (v) => v, 'P13_RECORD_INVALID'))).toBe('P13_RECORD_INVALID');
    }
    expect(calls).toBe(0);
  });

  it('ignores a subclass override and reads the private value', () => {
    let calls = 0;
    class Sub extends (SecretAmount as unknown as new (v: bigint) => SecretAmount) {
      public override reveal<T>(): T {
        calls += 1;
        return 99n as T;
      }
      public override get disposed(): boolean {
        calls += 1;
        return false;
      }
    }
    const sub = Object.setPrototypeOf(SecretAmount.from(5n), Sub.prototype) as SecretAmount;
    expect(revealSecret(sub, (v) => v, 'P13_RECORD_INVALID')).toBe(5n);
    expect(calls).toBe(0);
  });

  it('treats a disposed instance as a genuine instance that is not live', () => {
    const s = SecretAmount.from(3n);
    s.dispose();
    expect(isLiveSecret(s)).toBe(false);
    expect(isSecretInstance(s)).toBe(true);
    expect(code(() => revealSecret(s, (v) => v, 'P13_RECORD_INVALID'))).toBe('P13_SECRET_DISPOSED');
  });
});

describe('evidence key', () => {
  it('is the digest of canonical {chainId, txHash}', () => {
    const tx = `0x${'ab'.repeat(32)}`;
    expect(evidenceKeyDigest(31337, tx)).toBe(digestOf({ chainId: 31337, txHash: tx }));
    expect(evidenceKeyDigest(1, tx)).not.toBe(evidenceKeyDigest(31337, tx));
  });
});
