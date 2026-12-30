/** Encrypted app store of the RAILGUN view. */
export { type DocKey, type VaultDocs } from './documents';
export { type VaultError, RailgunVaultError } from './errors';
export { withRailgunTabLock } from './lock';
export { type AppVault, type Freshness, createVault, deleteAllRailgunData, deleteVault, openVault, vaultExists } from './vault';
