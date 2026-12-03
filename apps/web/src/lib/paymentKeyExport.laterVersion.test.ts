import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearSession } from './session';
import { decryptMasterBackup, decryptPaymentKeys, parsePublicRecord } from './stealthExport';
import { openStealthExport, verifyStealthExport } from './paymentKeyExport';
import { VECTORS, VECTOR_PASS } from './paymentKeyExport.testutil';
import { UserFacingError } from './errors';

// Spec 18a section 9: a new version gets a new `format` identifier (e.g. ghostpay-stealth-master-v2). The codec and the
// reference reader report such a file as unsupportedVersion; in-app recovery and verification must agree (R2-4).

/** A file as a later GhostPay release would write it: next `format` identifier in the same family, version 2. */
function laterVersion(text: string, family: 'public' | 'keypair' | 'master'): string {
  const out = text
    .replace(`"ghostpay-stealth-${family}-v1"`, `"ghostpay-stealth-${family}-v2"`)
    .replace('"version": 1,', '"version": 2,');
  expect(out).toContain(`"ghostpay-stealth-${family}-v2"`);
  expect(out).toContain('"version": 2,');
  return out;
}

async function errorKey(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(UserFacingError);
    return (error as UserFacingError).translation?.key;
  }
  throw new Error('expected a rejection');
}

const MASTER_V2 = laterVersion(VECTORS.files.master.text, 'master');
const KEYPAIR_V2 = laterVersion(VECTORS.files.single.text, 'keypair');
const PUBLIC_V2 = laterVersion(VECTORS.files.public.text, 'public');

beforeEach(() => clearSession());
afterEach(() => clearSession());

describe('later-version spec 18 files in the in-app recovery path', () => {
  it('the codec reports a later format identifier as unsupportedVersion', async () => {
    expect(await errorKey(decryptMasterBackup(MASTER_V2, VECTOR_PASS))).toBe('error.stealthExport.unsupportedVersion');
    expect(await errorKey(decryptPaymentKeys(KEYPAIR_V2, VECTOR_PASS))).toBe('error.stealthExport.unsupportedVersion');
    expect(await errorKey(Promise.resolve().then(() => parsePublicRecord(PUBLIC_V2)))).toBe('error.stealthExport.unsupportedVersion');
  });

  it.each([
    ['master', MASTER_V2, VECTOR_PASS],
    ['keypair', KEYPAIR_V2, VECTOR_PASS],
    ['public', PUBLIC_V2, ''],
  ])('openStealthExport refuses a %s-v2 file as unsupportedVersion, not invalidFile', async (_family, text, pass) => {
    expect(await errorKey(openStealthExport(text, pass))).toBe('error.stealthExport.unsupportedVersion');
  });

  it('verifyStealthExport refuses a master-v2 file as unsupportedVersion, not invalidFile', async () => {
    expect(await errorKey(verifyStealthExport(MASTER_V2, VECTOR_PASS))).toBe('error.stealthExport.unsupportedVersion');
  });

  it.each(['ghostpay-stealth-other-v1', 'ghostpay-stealth-master-vx', 'ghostpay-stealth-master-v'])('keeps %s invalid', async (format) => {
    const text = MASTER_V2.replace('ghostpay-stealth-master-v2', format);
    expect(await errorKey(openStealthExport(text, VECTOR_PASS))).toBe('error.stealthExport.invalidFile');
  });
});
