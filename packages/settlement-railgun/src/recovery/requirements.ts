import type { RecoveryRequirement } from '@ghostpay/settlement-provider';

/**
 * RAILGUN deployment blocks (scan start when the creation block is unknown). Source:
 * `@railgun-community/shared-models@8.2.3` `NETWORK_CONFIG[...].deploymentBlock` (Hardhat 31337 = 0,
 * Ethereum_Sepolia 11155111 = 5784866), read from the isolated harness install on 2026-12-16. Base Sepolia (84532) has
 * no entry here: without a creation block it is incomplete (fail closed).
 */
export const RAILGUN_DEPLOYMENT_BLOCKS: Readonly<Record<number, number>> = Object.freeze({ 31337: 0, 11155111: 5_784_866 });

export const RAILGUN_REQUIREMENT_IDS = Object.freeze({
  seed: 'wallet-seed-backup',
  inventory: 'recovery-inventory',
  journal: 'intent-journal',
  creationBlocks: 'wallet-creation-blocks',
  engineKey: 'engine-db-encryption-key',
  utxoTree: 'utxo-merkletree',
  notes: 'wallet-notes',
  nullifiers: 'nullifier-status',
  txidTree: 'txid-merkletree',
  poi: 'poi-status',
} as const);

const req = (id: string, kind: RecoveryRequirement['kind'], mandatory: boolean, offlineCapable: boolean, description: string): RecoveryRequirement =>
  Object.freeze({ id, kind, mandatory, offlineCapable, description });

/**
 * What RAILGUN recovery needs, from `@railgun-community/wallet@11.3.5` / `engine@9.9.1` source (see README). Only items
 * checkable with no chain, RPC, indexer or POI node are `offlineCapable`. Feed to settlement-provider
 * `checkRecoveryInventory` / `assertRecoverySafeguards`.
 */
export const RAILGUN_RECOVERY_REQUIREMENTS: readonly RecoveryRequirement[] = Object.freeze([
  req('wallet-seed-backup', 'secret-material', true, true,
    'Seed phrase (12 or 24 words) plus the BIP39 passphrase if one was set. The only way to restore spending. Verified offline by re-entry: the SDK re-derives the 0zk address and its fingerprint must equal the inventory. A wrong passphrase or index silently derives another, empty wallet.'),
  req('recovery-inventory', 'local-record', true, true,
    'Encrypted recovery inventory: wallet fingerprint, derivation index, passphrase-used flag, creation blocks, journaled intents, last full scan. Verified offline: decrypts, known version, SHA-256 integrity digest matches, canonical form.'),
  req('intent-journal', 'local-record', true, true,
    'Encrypted intent journal covering every intent that reached submitted or included, with tx hash or nullifiers. Coverage is checked offline against the inventory; whether those intents landed needs chain reads.'),
  req('wallet-creation-blocks', 'local-record', false, true,
    'Creation block per chain. Optimisation only: without it the wallet scan starts at the RAILGUN deployment block, which is slower and widens the scan range the RPC or indexer sees.'),
  req('engine-db-encryption-key', 'secret-material', false, true,
    '32-byte key that encrypts only the wallet record (seed, index, creation blocks) in the engine database; notes and history there are stored unencrypted. Not needed after storage loss: choose a new key when re-creating the wallet.'),
  req('utxo-merkletree', 'chain-state', true, false,
    'Commitment Merkle tree, rebuilt from RAILGUN contract events by RPC log scan or a quick-sync indexer. Not reconstructable offline.'),
  req('wallet-notes', 'chain-state', true, false,
    'Received and sent notes, balances and history, rebuilt by trial-decrypting every commitment from the scan start with the viewing key. Balances stay unverified until the full scan completes.'),
  req('nullifier-status', 'chain-state', true, false,
    'Spent status of notes (contract nullifiers mapping) and inclusion of journaled submitted intents (receipts or spent nullifiers). Required before any retry or new spend.'),
  req('txid-merkletree', 'external-service', false, false,
    'RAILGUN transaction-id tree; engine 9.9.1 syncs it from the quick-sync indexer by default. Needed to regenerate proofs of innocence for already-sent transactions.'),
  req('poi-status', 'external-service', false, false,
    'Proof-of-innocence status of received notes and re-submitted spent proofs, from POI aggregator nodes. Enforced by the eligibility gate, not here, because local chain 31337 needs none.'),
]);
