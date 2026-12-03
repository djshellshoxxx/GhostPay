// Public surface guard: internal snapshot helpers and the operation registry stay private.
import { describe, expect, it } from 'vitest';
import * as api from './index.js';

describe('package public surface', () => {
  it('does not export internal helpers or the operation registry', () => {
    for (const name of ['snapshotRecord', 'snapshotStringArray', 'lookupOperation', 'issueHandle', 'handleState']) {
      expect(name in api, name).toBe(false);
    }
  });

  it('exports the reviewed provider, operations, codecs and role tables', () => {
    for (const name of [
      'createKeyRoleProvider', 'createBoxedKeyMaterial', 'checkAnnouncementOp', 'signInvoiceOp', 'signReceiptOp',
      'verifyStealthControlOp', 'validateGrant', 'parseDescriptor', 'validateDescriptorSet', 'describeSessionPublic',
      'KEY_ROLES', 'ROLE_PURPOSES', 'ROLE_SECRET_NEEDS', 'ROLE_PUBLIC_BINDING', 'REFUSAL_CODES',
    ]) {
      expect(name in api, name).toBe(true);
    }
  });
});
