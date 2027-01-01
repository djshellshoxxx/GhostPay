import {
  buildInventory, decodeInventory, encodeInventory, isRecoveryError, nextInventoryFrom, railgunWalletFingerprint,
  type NextInventoryInput, type RailgunRecoveryBindings, type RailgunRecoveryInventory, type RailgunSettlementProvider, type VerifiedRailgunInventory,
} from '@ghostpay/settlement-railgun';
import { LOCAL_CHAIN } from '../config/local-config';
import { RailgunVaultError, type AppVault } from '../storage';

/**
 * Sequence 1 of a wallet. `lost`: the wallet comes from the words alone, so the app cannot know its earlier payments, and nothing is
 * authorized before the user accepted that.
 */
export async function firstInventory(o: { readonly address: string; readonly block: number; readonly record: 'new' | 'lost' }): Promise<VerifiedRailgunInventory> {
  return verified(buildInventory({
    walletFingerprint: await railgunWalletFingerprint(o.address), derivationIndex: 0, usesMnemonicPassword: false, sequence: 1,
    journalCoverage: o.record === 'new' ? 'complete' : 'lost', journalRecordCount: o.record === 'new' ? 0 : null, intents: [],
    chains: [{ chainId: LOCAL_CHAIN, creationBlock: o.block, firstActivityBlock: null, lastFullScanBlock: null, lastFullScanAt: null, lastActivityBlock: null }],
  }));
}
/** Only what the decoder returned counts as checked. */
const verified = async (i: RailgunRecoveryInventory): Promise<VerifiedRailgunInventory> => decodeInventory(await encodeInventory(i));

/** @returns the inventory as it reads back. */
export async function saveInventory(vault: Pick<AppVault, 'docs'>, i: RailgunRecoveryInventory): Promise<VerifiedRailgunInventory> {
  const bytes = await encodeInventory(i);
  const back = await decodeInventory(bytes);
  await vault.docs.put('inventory', bytes);
  return back;
}

/**
 * Null when there is none, or when it cannot be read: a restore is needed then.
 * @throws RailgunVaultError `unavailable` when the browser did not check it, and trying again helps. A restore would then replace a
 * good inventory with one that says that earlier payments are lost.
 */
export async function loadInventory(vault: Pick<AppVault, 'docs'>): Promise<VerifiedRailgunInventory | null> {
  const bytes = await vault.docs.get('inventory');
  if (bytes === null) return null;
  try {
    return await decodeInventory(bytes);
  } catch (e) {
    if (isRecoveryError(e, 'DIGEST_UNAVAILABLE')) throw new RailgunVaultError('unavailable');
    return null;
  }
}

/** Without the fields that change with every scan. */
const content = (i: RailgunRecoveryInventory): string =>
  JSON.stringify({ ...i, sequence: 0, chains: i.chains.map((c) => ({ ...c, lastFullScanBlock: 0, lastFullScanAt: 0 })) });

export interface FollowInput {
  readonly vault: Pick<AppVault, 'docs'>;
  readonly provider: Pick<RailgunSettlementProvider, 'recoveryBindings'>;
  readonly previous: VerifiedRailgunInventory;
  /** What the runtime found, or null when it is not running. */
  readonly activity: NonNullable<NextInventoryInput['receivedActivity']> | null;
  /** The last full scan. */
  readonly scan: NonNullable<NextInventoryInput['fullScan']> | null;
  /** Deployment block of the local chain. */
  readonly block: number;
}

/**
 * Builds the next inventory from the previous one and the journal, and stores it. To call after every journal write, and before a
 * transaction leaves the app. A scan that found nothing new is not stored: it would make an exported file look old.
 */
export async function followJournal(o: FollowInput): Promise<{ readonly inventory: VerifiedRailgunInventory; readonly bindings: RailgunRecoveryBindings }> {
  const { previous } = o;
  const bindings = await o.provider.recoveryBindings({ previous });
  const { journal, journalRecordCount, intents, ownActivity } = bindings;
  const next = nextInventoryFrom(previous, {
    chainId: LOCAL_CHAIN, journal, journalRecordCount, intents, ownActivity, receivedActivity: o.activity, fullScan: o.scan, deploymentBlocks: { [LOCAL_CHAIN]: o.block },
  });
  return { bindings, inventory: content(next) === content(previous) ? previous : await saveInventory(o.vault, next) };
}
