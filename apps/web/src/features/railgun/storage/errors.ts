export type VaultError =
  | 'wrong-passphrase' | 'weak-passphrase' | 'no-vault' | 'vault-exists' | 'corrupt' | 'newer-version' | 'conflict' | 'quota' | 'write-failed' | 'locked' | 'unavailable'
  | 'restore-required';

/** Fixed texts for logs and tests. The view shows its own translated text for each code. */
const TEXT: Readonly<Record<VaultError, string>> = {
  'wrong-passphrase': 'the passphrase does not open this data',
  'weak-passphrase': 'the passphrase needs 10 to 1024 characters',
  'no-vault': 'there is no RAILGUN vault in this browser',
  'vault-exists': 'a RAILGUN vault or its data already exists',
  corrupt: 'stored RAILGUN data is damaged, incomplete or was changed',
  'newer-version': 'the data was made by a newer version',
  conflict: 'stored RAILGUN data was changed by something else, or belongs to another wallet',
  quota: 'the browser has no room left for this site',
  'write-failed': 'RAILGUN data could not be written',
  locked: 'the RAILGUN vault is locked',
  unavailable: 'browser storage or its encryption is not available now, or another tab holds it',
  'restore-required': 'stored RAILGUN data may miss payments: a restore and the answer of the user are needed first',
};

/** Carries a code and a fixed text only: no cause, and nothing from the passphrase, a key or a record. */
export class RailgunVaultError extends Error {
  public override readonly name = 'RailgunVaultError';
  public readonly code: VaultError;

  public constructor(code: VaultError) {
    super(TEXT[code]);
    this.code = code;
  }
}

export function vaultFail(code: VaultError): never {
  throw new RailgunVaultError(code);
}
