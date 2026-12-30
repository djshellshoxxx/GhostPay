/** Encrypted app store of the RAILGUN view. */
export { type RailgunBackupFacts, RAILGUN_BACKUP_FILE_NAME, exportRailgunBackup, importRailgunBackup } from './backup-file';
export { type DocKey, type VaultDocs } from './documents';
export { type VaultError, RailgunVaultError } from './errors';
export { withRailgunTabLock } from './lock';
export { type AppVault, type EncodeInventory, type Freshness, type LossReport, createVault, deleteAllRailgunData, deleteVault, openVault, vaultExists } from './vault';
