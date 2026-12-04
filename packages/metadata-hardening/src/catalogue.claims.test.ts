import { describe, expect, it } from 'vitest';
import { MH_CATALOGUE, MH_IDS, validateHardening, type HardeningSettings, type MhId } from './catalogue.js';

// Copy findings from this session's audit (EV-2, EV-4, EV-6, CR-9): each `hides` line must hold
// for the way the package is meant to be wired, and each gap must be named in `doesNotProtect`.
const only = (...ids: MhId[]): HardeningSettings => ({
  enabled: Object.fromEntries(MH_IDS.map((id) => [id, ids.includes(id)])) as Record<MhId, boolean>,
  tagMode: 'full',
});

describe('catalogue claims match what the helpers do', () => {
  it('EV-6: MH-FEE-1 names the skipped 0.25% router fee and the owner decision it needs', () => {
    expect(MH_CATALOGUE['MH-FEE-1'].doesNotProtect).toMatch(/0\.25% router fee/);
    expect(MH_CATALOGUE['MH-FEE-1'].doesNotProtect).toMatch(/owner decision/);
    const r = validateHardening(only('MH-FEE-1'));
    expect(r.errors).toEqual([]);
    expect(r.warnings.some((w) => /0\.25% router fee/.test(w) && /owner/.test(w))).toBe(true);
    expect(validateHardening(only()).warnings.some((w) => /router fee/.test(w))).toBe(false);
  });
  it('EV-2: MH-SCAN-2 claims the range alignment only and discloses the checkpoint read', () => {
    expect(MH_CATALOGUE['MH-SCAN-2'].hides).not.toMatch(/last-scanned/);
    expect(MH_CATALOGUE['MH-SCAN-2'].hides).toMatch(/eth_getLogs/);
    expect(MH_CATALOGUE['MH-SCAN-2'].doesNotProtect).toMatch(/checkpoint/);
  });
  it('EV-4: MH-INV-3 claims the creation time only when every time field is coarsened', () => {
    expect(MH_CATALOGUE['MH-INV-3'].hides).toMatch(/only when/);
    expect(MH_CATALOGUE['MH-INV-3'].hides).toMatch(/quote expiry/);
  });
  it('CR-9: MH-ID-1 and MH-ID-2 name the signer and shared-key limits', () => {
    expect(MH_CATALOGUE['MH-ID-1'].hides).toMatch(/per-invoice signer/);
    expect(MH_CATALOGUE['MH-ID-1'].doesNotProtect).toMatch(/long-lived or per-chain signer keeps invoices linkable/);
    expect(MH_CATALOGUE['MH-ID-2'].hides).not.toMatch(/^Linking invoices across chains\.$/);
    expect(MH_CATALOGUE['MH-ID-2'].doesNotProtect).toMatch(/one chain share the per-chain keys/);
  });
});
