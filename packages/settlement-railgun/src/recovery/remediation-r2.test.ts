// R2 remediation regression tests for work package C2 (src/recovery). Each test is named with the finding id it covers
// (W6 pass 2: FV-01, REG-1, REG-2, REG-3, REG-4, REG-5, REG-INFO-3, RG-REC-03 PARTIAL). New R2 API is reached through
// the module namespace so that, run against the R1 sources, each test fails on its own. SYNTHETIC data only.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { SettlementState } from '@ghostpay/settlement-provider';
import * as R from './index.js';
import type { InventoryInput, InventoryIntent, JournalView, VerifiedRailgunInventory } from './inventory.js';
import type { ReceiptEvidence, RestoreArgs, RestoreReport } from './restore.js';
import type { SpendSafeguardInput } from './safeguards.js';
import {
  ADDRESS_A, ADDRESS_B, FakeRestorePort, PROXIES, TOKEN_ADDR, baseInput, depositIntent, digestN, errReason, fingerprintOf, keccakN, nodeSha256, spendIntent, spendReceipt, txN,
} from './recovery.testutil.js';

const NOW = 1_800_000_500;
const FP = fingerprintOf(ADDRESS_A);
const CONFIRMED_1 = baseInput().intents[0]!;
const api = R as unknown as Record<string, (...a: never[]) => unknown>;
const call = <T>(name: string, ...a: unknown[]): T => {
  const f = api[name];
  if (typeof f !== 'function') throw new Error(`R2 export ${name} is missing`);
  return (f as (...x: unknown[]) => T)(...a);
};
let counter = 0;
const random = (b: Uint8Array): Uint8Array => {
  counter += 1;
  b.fill(0);
  b[15] = counter & 0xff;
  b[14] = (counter >> 8) & 0xff;
  return b;
};
const seal = async (i: InventoryInput | R.RailgunRecoveryInventory): Promise<VerifiedRailgunInventory> => {
  const { backupVersion: _v, ...rest } = i as R.RailgunRecoveryInventory;
  return R.decodeInventory(await R.encodeInventory(R.buildInventory(rest)));
};
const verified = async (over: Partial<InventoryInput> = {}): Promise<VerifiedRailgunInventory> => seal(baseInput(over));
/** `reason/detail` of a thrown recovery error (R2: `detail` says which condition of a shared reason failed). */
const detailOf = async (f: () => unknown): Promise<string> => {
  try {
    await f();
  } catch (e) {
    return `${String((e as { reason?: string }).reason ?? (e as { code?: string }).code)}/${String((e as { detail?: string | null }).detail)}`;
  }
  return 'NO_ERROR';
};
const envelope = (head: string, body: string): Uint8Array => new TextEncoder().encode(`${head}\n${nodeSha256(`${head}\n${body}`)}\n${body}`);
const live = (n: number, state: SettlementState, everSubmitted: boolean): JournalView => ({ intentDigest: digestN(n), state, everSubmitted });

function setup(inv: Partial<InventoryInput> = {}, port: FakeRestorePort = new FakeRestorePort()) {
  const sessions = new R.InMemoryRestoreSessionStore();
  const args = async (over: Partial<RestoreArgs> & Record<string, unknown> = {}): Promise<RestoreArgs> =>
    ({ inventory: await verified(inv), port, sessions, now: () => NOW, random, minConfirmations: 3, railgunProxies: PROXIES, ...over });
  return { port, sessions, args, chain: [...port.chains.values()][0]! };
}
/** Spend-gate input for the port's chain: fresh confirmation, engine state from the port, live restore phase. */
async function gate(inventory: VerifiedRailgunInventory, s: { port: FakeRestorePort; sessions: R.RestoreSessionPort }, over: Partial<SpendSafeguardInput> = {}): Promise<SpendSafeguardInput> {
  const chainId = [...s.port.chains.keys()][0]!;
  return {
    inventory, chainId, backupConfirmation: await R.confirmRailgunBackup({ walletFingerprint: FP, port: s.port, now: NOW }), openJournal: [], journalRecordCount: 0,
    local: await s.port.readLocalState(chainId), headBlock: s.port.chains.get(chainId)!.head, now: NOW, restorePhase: await R.readRestorePhase(s.sessions, FP), ...over,
  };
}
const recOf = (r: RestoreReport, n: number) => r.reconciliations.find((x) => x.intentDigest === digestN(n));

// ------------------------------------------------------------------------------- FV-01, REG-3, RG-REC-03 (PARTIAL)

describe('FV-01 / REG-3 / RG-REC-03: a backup confirmation has a maximum age by default', () => {
  const forged = (confirmedAt: number): Promise<R.VerifiedBackupConfirmation> => R.decodeBackupConfirmation(
    envelope('ghostpay.railgun-backup-confirmation/v1', JSON.stringify({ walletFingerprint: FP, method: 'seed-reentry-fingerprint-match', confirmedAt })));

  it('FV-01 / REG-3: decoded bytes with confirmedAt 1 no longer pass the gate without a policy', async () => {
    const s = setup();
    s.port.engineAt(31337, 10, 200);
    const ok = await gate(await verified(), s);
    expect(await errReason(() => R.assertRailgunSpendSafeguards(ok))).toBe('NO_ERROR');
    const old = await forged(1);
    expect(await errReason(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: old }))).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(await detailOf(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: old }))).toBe('BACKUP_UNCONFIRMED/backup-too-old');
    expect(await detailOf(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation: null }))).toBe('BACKUP_UNCONFIRMED/null');
  });

  it('RG-REC-03: a policy that omits the age gets the default; only an explicit value changes it', async () => {
    const s = setup();
    s.port.engineAt(31337, 10, 200);
    const max = (R.DEFAULT_SPEND_SAFEGUARD_POLICY as { maxBackupAgeSeconds?: number }).maxBackupAgeSeconds!;
    expect(max).toBe(90 * 86_400);
    const ok = await gate(await verified(), s);
    const at = async (confirmedAt: number, policy?: R.SpendSafeguardPolicy): Promise<string> => {
      const backupConfirmation = await R.confirmRailgunBackup({ walletFingerprint: FP, port: s.port, now: confirmedAt });
      return errReason(() => R.assertRailgunSpendSafeguards({ ...ok, backupConfirmation, ...(policy === undefined ? {} : { policy }) }));
    };
    const silent: R.SpendSafeguardPolicy = { maxScanLagBlocks: 32, maxScanAgeSeconds: 600 };
    expect(await at(NOW - max)).toBe('NO_ERROR');
    expect(await at(NOW - max - 1)).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(await at(NOW - max - 1, silent)).toBe('RECOVERY_SAFEGUARD_UNMET/BACKUP_UNCONFIRMED');
    expect(await at(NOW - max - 1, { ...silent, maxBackupAgeSeconds: max + 1 })).toBe('NO_ERROR');
  });
});
