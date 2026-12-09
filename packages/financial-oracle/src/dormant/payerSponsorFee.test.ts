// DORMANT, outside beta acceptance: @ghostpay/payer-sponsor (PH-1..PH-4, not wired into apps/web or
// apps/relayer; live owner #878) keeps its own copy of the router fee. Recorded so drift is visible.
import { routerFee as payerSponsorRouterFee } from '@ghostpay/payer-sponsor';
import { describe, expect, it } from 'vitest';
import { ORACLE_MAX_GROSS, oracleRouterFee, routerProductOverflows } from '../oracle/router.js';
import { boundaryGrosses, tryCall } from '../differential/vectors.testutil.js';

describe('dormant payer-sponsor router fee copy vs oracle (not beta)', () => {
  it('agrees with the oracle on every representable boundary gross', () => {
    for (const g of boundaryGrosses().filter((x) => x <= ORACLE_MAX_GROSS)) expect(payerSponsorRouterFee(g), `gross ${g}`).toBe(oracleRouterFee(g));
  });
  it('FIN-F05: returns a fee above the router overflow bound, where the contract reverts (no fail-closed guard)', () => {
    const g = ORACLE_MAX_GROSS + 1n;
    expect(routerProductOverflows(g)).toBe(true);
    const p = tryCall(() => payerSponsorRouterFee(g));
    // Current main returns a value; a later guard that throws is also acceptable. A value is never a valid router fee here.
    if (p.ok) expect(p.value).toBe((g * 25n) / 10_000n);
    else expect(p.error).toMatch(/range|gross|overflow/i);
  });
});
