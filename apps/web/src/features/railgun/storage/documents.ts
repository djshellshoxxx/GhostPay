import { base64 } from '@scure/base';
import { vaultFail } from './errors';
import { decodeBytes } from './journal';
import { isBytes } from './record';
import type { VaultCore } from './vault';

/** `origin` is written first and says whether the vault was made for a new wallet or for a restore. `submissions:<intentDigest>` and `invoice:<invoiceDigest>` hold one document per payment. */
export type DocKey = 'origin' | 'profile' | 'inventory' | 'backup-confirmation' | `submissions:${string}` | `invoice:${string}`;

export interface VaultDocs {
  get(key: DocKey): Promise<Uint8Array | null>;
  put(key: DocKey, value: Uint8Array): Promise<void>;
}

const DOC_KEY = /^(origin|profile|inventory|backup-confirmation|(submissions|invoice):[0-9A-Za-z:]{1,128})$/;
export const isDocKey = (v: unknown): v is DocKey => typeof v === 'string' && DOC_KEY.test(v);

export function createDocs(core: VaultCore): VaultDocs {
  return Object.freeze({
    get: (key: DocKey) => core.after(() => {
      const v = isDocKey(key) ? core.read('docs', key) : undefined;
      return v === undefined ? null : decodeBytes(v);
    }),
    put: async (key: DocKey, value: Uint8Array) => {
      if (!isDocKey(key) || !isBytes(value)) vaultFail('write-failed');
      const text = base64.encode(value);
      await core.write(() => [{ store: 'docs', key, value: text }]);
    },
  });
}
