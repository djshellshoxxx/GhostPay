/** A one-shot request from Home's "Restore keys from a backup file" for Seller keys to open its keystore import section. */
let requested = false;

export function requestKeystoreImport(): void {
  requested = true;
}

/** True once for each request: reading it clears it, so a later visit to Seller keys is unaffected. */
export function takeKeystoreImportRequest(): boolean {
  const taken = requested;
  requested = false;
  return taken;
}
