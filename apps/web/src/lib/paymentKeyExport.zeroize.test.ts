import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecretExportCredential } from './keyVault';
import { exportEncryptedPayment, exportPaymentArchive } from './paymentKeyExport';
import { TEST_N, codeRpc, loadVectorSeller, vectorMatch } from './paymentKeyExport.testutil';
import { clearSession, exportKeystore, suspendSession } from './session';
import * as stealthExport from './stealthExport';

const EXPORT_PASS = 'orbit-lantern-cobalt-meadow-violet';
let keystore: SecretExportCredential;

beforeEach(async () => {
  clearSession();
  loadVectorSeller();
  keystore = { kind: 'keystore', text: await exportKeystore(EXPORT_PASS, { N: TEST_N }), passphrase: EXPORT_PASS };
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSession();
});

describe('paymentKeyExport ephemeral secret tracking', () => {
  it.each(['suspend', 'clear'] as const)(
    'immediately zeroes the derived payment secret on %sSession during single export sealing',
    async (action) => {
      let captured: Uint8Array | undefined;
      let reached = (): void => undefined;
      let release = (): void => undefined;
      const entered = new Promise<void>((resolve) => { reached = resolve; });
      const actual = stealthExport.encryptPaymentKeys;
      vi.spyOn(stealthExport, 'encryptPaymentKeys').mockImplementation(async (items, options) => {
        captured = items[0]?.secret;
        expect(captured?.some((byte) => byte !== 0)).toBe(true);
        reached();
        await new Promise<void>((resolve) => { release = resolve; });
        return actual(items, options);
      });

      const pending = exportEncryptedPayment(vectorMatch('a1'), keystore, EXPORT_PASS, { rpc: codeRpc(), N: TEST_N });
      const rejected = expect(pending).rejects.toThrow(/changed during this action/);
      try {
        await Promise.race([entered, pending]);
        if (action === 'suspend') suspendSession();
        else clearSession();
        // Wiped immediately while encryptPaymentKeys is still suspended.
        expect(captured?.length).toBe(32);
        expect(captured?.every((byte) => byte === 0)).toBe(true);
      } finally {
        release();
        await rejected;
      }
    },
  );

  it.each(['suspend', 'clear'] as const)(
    'immediately zeroes every derived payment secret on %sSession during archive export sealing',
    async (action) => {
      let captured: Uint8Array[] = [];
      let reached = (): void => undefined;
      let release = (): void => undefined;
      const entered = new Promise<void>((resolve) => { reached = resolve; });
      const actual = stealthExport.encryptPaymentKeys;
      vi.spyOn(stealthExport, 'encryptPaymentKeys').mockImplementation(async (items, options) => {
        captured = items.map((item) => item.secret);
        expect(captured).toHaveLength(2);
        expect(captured.every((secret) => secret.some((byte) => byte !== 0))).toBe(true);
        reached();
        await new Promise<void>((resolve) => { release = resolve; });
        return actual(items, options);
      });

      const pending = exportPaymentArchive([vectorMatch('a1'), vectorMatch('a2')], 'all-discovered', keystore, EXPORT_PASS, { rpc: codeRpc(), N: TEST_N });
      const rejected = expect(pending).rejects.toThrow(/changed during this action/);
      try {
        await Promise.race([entered, pending]);
        if (action === 'suspend') suspendSession();
        else clearSession();
        // All derived scalars wiped immediately before sealing resumes.
        expect(captured).toHaveLength(2);
        expect(captured.every((secret) => secret.length === 32 && secret.every((byte) => byte === 0))).toBe(true);
      } finally {
        release();
        await rejected;
      }
    },
  );

  it('untracks and zeroes derived secrets after successful single and archive exports', async () => {
    const captured: Uint8Array[] = [];
    const actual = stealthExport.encryptPaymentKeys;
    vi.spyOn(stealthExport, 'encryptPaymentKeys').mockImplementation((items, options) => {
      for (const item of items) captured.push(item.secret);
      return actual(items, options);
    });

    await exportEncryptedPayment(vectorMatch('a1'), keystore, EXPORT_PASS, { rpc: codeRpc(), N: TEST_N });
    await exportPaymentArchive([vectorMatch('a1'), vectorMatch('a2')], 'selected', keystore, EXPORT_PASS, { rpc: codeRpc(), N: TEST_N });

    expect(captured).toHaveLength(3);
    expect(captured.every((secret) => secret.length === 32 && secret.every((byte) => byte === 0))).toBe(true);
  });
});
