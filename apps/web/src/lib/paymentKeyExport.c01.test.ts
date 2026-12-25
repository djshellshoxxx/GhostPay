import { SecretBox } from '@ghostpay/secret-box';
import { bytesToHex as realBytesToHex } from '@noble/hashes/utils.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UserFacingError } from './errors';
import type { SecretExportCredential } from './keyVault';
import {
  exportEncryptedPayment,
  exportMasterBackup,
  exportPaymentArchive,
  openStealthExport,
  verifyStealthExport,
} from './paymentKeyExport';
import { TEST_N, VECTORS, VECTOR_CHAIN, codeRpc, loadVectorSeller, vectorMatch } from './paymentKeyExport.testutil';
import { clearSession, exportKeystore, generateSession, getSessionBackup, getSessionPublic, suspendSession } from './session';

const hexCalls = vi.hoisted(() => [] as string[]);
vi.mock('@noble/hashes/utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@noble/hashes/utils.js')>();
  return {
    ...actual,
    bytesToHex: (bytes: Uint8Array) => {
      const out = actual.bytesToHex(bytes);
      hexCalls.push(out.toLowerCase());
      return out;
    },
  };
});

const EXPORT_PASS = 'orbit-lantern-cobalt-meadow-violet';
let keystore: SecretExportCredential;

beforeEach(async () => {
  clearSession();
  loadVectorSeller();
  keystore = { kind: 'keystore', text: await exportKeystore(EXPORT_PASS, { N: TEST_N }), passphrase: EXPORT_PASS };
  hexCalls.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
  clearSession();
});

function spyBoxLabels(): string[] {
  const labels: string[] = [];
  const proto = SecretBox.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'use')?.value as SecretBox['use'];
  vi.spyOn(proto, 'use').mockImplementation(function (this: SecretBox, fn) {
    labels.push(this.label);
    return desc.call(this, fn);
  });
  return labels;
}

describe('paymentKeyExport C01 role isolation, byte recovery, and version errors', () => {
  it('exportMasterBackup and payment exports never unbox the signing key', async () => {
    const labels = spyBoxLabels();
    await exportMasterBackup(keystore, 'amber-cobalt-lantern-quartz', { N: TEST_N });
    expect(labels).not.toContain('signing');
    expect(labels).toContain('spending');
    expect(labels).toContain('viewing');

    labels.length = 0;
    const m = vectorMatch('a1');
    await exportEncryptedPayment(m, keystore, 'amber-cobalt-lantern-quartz', { N: TEST_N, rpc: codeRpc(VECTOR_CHAIN) });
    expect(labels).not.toContain('signing');

    labels.length = 0;
    await exportPaymentArchive([m], 'single', keystore, 'amber-cobalt-lantern-quartz', { N: TEST_N, rpc: codeRpc(VECTOR_CHAIN) });
    expect(labels).not.toContain('signing');
  });

  it('RecoveredMasterKeys.loaded is false while session is idle-suspended and true only when active', async () => {
    const file = await exportMasterBackup(keystore, EXPORT_PASS, { N: TEST_N });
    const opened = await openStealthExport(file.text, EXPORT_PASS);
    expect(opened.kind).toBe('master');
    if (opened.kind !== 'master') return;

    try {
      expect(opened.keys.loaded).toBe(true);
      suspendSession();
      expect(getSessionPublic()?.metaAddress).toBe(opened.keys.header.metaAddress);
      expect(opened.keys.loaded).toBe(false);
    } finally {
      opened.keys.dispose();
    }
  });

  it('RecoveredMasterKeys.install loads via importSessionBytes without hex-encoding master secrets', async () => {
    const expectedPub = getSessionPublic()!;
    const file = await exportMasterBackup(keystore, EXPORT_PASS, { N: TEST_N });
    // Load another session before opening so install() runs under the same sessionRevision that opened the recovery handle.
    generateSession();
    const opened = await openStealthExport(file.text, EXPORT_PASS);
    expect(opened.kind).toBe('master');
    if (opened.kind !== 'master') return;

    hexCalls.length = 0;
    const installed = opened.keys.install();
    expect(opened.keys.disposed).toBe(true);
    expect(installed.metaAddress).toBe(expectedPub.metaAddress);
    expect(installed.spendingPublicKey).toBe(expectedPub.spendingPublicKey);
    expect(installed.viewingPublicKey).toBe(expectedPub.viewingPublicKey);
    expect(getSessionBackup()).toMatchObject({ backedUp: false, verified: false, signerOnly: true });

    const spendHex = VECTORS.seller.spendingPrivateKey.replace(/^0x/, '').toLowerCase();
    const viewHex = VECTORS.seller.viewingPrivateKey.replace(/^0x/, '').toLowerCase();
    expect(hexCalls).not.toContain(spendHex);
    expect(hexCalls).not.toContain(viewHex);
    expect(realBytesToHex(new Uint8Array([1]))).toBe('01');
  });

  it.each([
    ['public v2', JSON.stringify({ format: 'ghostpay-stealth-public-v2', version: 2 })],
    ['keypair v2', JSON.stringify({ format: 'ghostpay-stealth-keypair-v2', version: 2 })],
    ['master v9', JSON.stringify({ format: 'ghostpay-stealth-master-v9', version: 9 })],
  ])('openStealthExport and verifyStealthExport surface unsupportedVersion for %s', async (_label, payload) => {
    for (const run of [
      () => openStealthExport(payload, EXPORT_PASS),
      () => verifyStealthExport(payload, EXPORT_PASS),
    ]) {
      let caught: unknown;
      try {
        await run();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(UserFacingError);
      expect((caught as UserFacingError).translation?.key).toBe('error.stealthExport.unsupportedVersion');
    }
  });

  it('rejects an invalid runtime export scope before authorization or RPC eth_getCode calls', async () => {
    const match = vectorMatch('a1');
    const rpc = codeRpc(VECTOR_CHAIN);
    const cred: SecretExportCredential = { kind: 'vault', passphrase: EXPORT_PASS };
    await expect(
      exportPaymentArchive([match], 'invalid-scope' as never, cred, EXPORT_PASS, { rpc, N: TEST_N }),
    ).rejects.toMatchObject({ translation: { key: 'error.stealthExport.scopeMismatch' } });
    expect(rpc.calls).toHaveLength(0);
  });
});
