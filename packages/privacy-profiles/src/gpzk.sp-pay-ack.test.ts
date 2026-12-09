// GP-ZK-FINAL privacy-5: a payer who enables only pay.source=shielded-pool (SP-PAY) must see the same SP N1-N9
// acknowledgement and re-link warnings as an SP-EXIT user (shielded-pool.md section 1 and SP-UI-2 apply to every SP
// method). Before the fix the payer reached an ok evaluation with only the testnet acknowledgement.
import { describe, expect, it } from 'vitest';
import { evaluate } from './evaluate.js';
import { acknowledge, defaultSelection, setOption } from './resolve.js';
import { ctx } from './x.testutil.js';

describe('privacy-5 payer-only SP-PAY requires the pool disclosure acknowledgement', () => {
  const c = ctx();

  it('requires poolDisclosure and shieldedPoolTestnet and warns that a later ragequit re-links', () => {
    const r = setOption(defaultSelection(), 'pay.source', 'shielded-pool', c);
    const ev = evaluate(r.selection, c);
    expect(ev.requiredAcks).toEqual(expect.arrayContaining(['privacy.ack.poolDisclosure', 'privacy.ack.shieldedPoolTestnet']));
    const warned = JSON.stringify(ev.warnings);
    for (const w of ['ragequitRelinks', 'ownContractsUnaudited', 'insecureCeremony', 'depositPublic', 'crowdTiny']) expect(warned).toContain(w);
  });

  it('is not ok with the testnet acknowledgement alone, and is once N1-N9 are acknowledged too', () => {
    const r = setOption(defaultSelection(), 'pay.source', 'shielded-pool', c);
    const testnetOnly = acknowledge(r.selection, 'privacy.ack.shieldedPoolTestnet');
    expect(evaluate(testnetOnly, c).ok).toBe(false);
    const both = acknowledge(testnetOnly, 'privacy.ack.poolDisclosure');
    expect(evaluate(both, c).requiredAcks.filter((a) => !both.acks.includes(a))).toEqual([]);
  });
});
