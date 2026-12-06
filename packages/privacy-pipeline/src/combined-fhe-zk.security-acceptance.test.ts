/**
 * Combined-mode containment, not implementation/completion of a combined protocol.
 * A local TFHE input proof is not a shielded-pool spend proof. These tests ensure the
 * planner cannot silently combine incompatible holdings or relabel a public unwrap.
 */
import { describe, expect, it } from 'vitest';
import { checkJoin } from './join.js';
import { fullCtx, pipe, step } from './fixtures.testutil.js';
import { validate } from './validate.js';

const fhePayer = () => pipe('payer', [step('src.wallet'), step('ct.wrap'), step('pay.submit')],
  { asset: 'erc20', ctBackend: 'ct1-zama' });
const fheReceiver = () => pipe('seller', [step('recv.stealth', { origin: 'confidential-router' }), step('ct.sweep')],
  { asset: 'confidential', ctBackend: 'ct1-zama' });
const poolPayer = () => pipe('payer', [step('src.wallet'), step('pool.deposit', { pool: 'shielded-pool' }), step('pay.from-pool')],
  { asset: 'erc20' });
const poolReceiver = () => pipe('seller', [step('recv.stealth', { origin: 'pool' })], { asset: 'erc20' });

describe('combined FHE/ZK mode must not be inferred from independent components', () => {
  it('retains matching standalone FHE and pool payment joins as positive controls', () => {
    expect(checkJoin(fhePayer(), fheReceiver())).toEqual([]);
    expect(checkJoin(poolPayer(), poolReceiver())).toEqual([]);
  });

  it('rejects an FHE payment joined to a shielded-pool receiver', () => {
    const issues = checkJoin(fhePayer(), poolReceiver());
    expect(issues.some(issue => issue.severity === 'error' && issue.detail === 'origin')).toBe(true);
    expect(issues.some(issue => issue.severity === 'error' && issue.detail === 'asset')).toBe(true);
  });

  it('rejects a shielded-pool payment relabelled as a confidential receipt', () => {
    const issues = checkJoin(poolPayer(), fheReceiver());
    expect(issues.some(issue => issue.severity === 'error' && issue.detail === 'origin')).toBe(true);
    expect(issues.some(issue => issue.severity === 'error' && issue.detail === 'asset')).toBe(true);
  });

  for (const pool of ['shielded-pool', 'privacy-pools', 'railgun'] as const) {
    it(`refuses confidential holdings entering ${pool}, even with every advertised capability`, () => {
      const pipeline = pipe('seller', [step('recv.stealth', { origin: 'confidential-router' }),
        step('pool.deposit', { pool }), step('pool.exit')], { asset: 'confidential', ctBackend: 'ct1-zama' });
      const result = validate(pipeline, fullCtx());
      expect(result.ok).toBe(false);
      expect(result.blocking.some(issue => issue.key === 'privacy.err.chain.ctToPool')).toBe(true);
    });

    it(`does not turn an explicit public unwrap into private composition with ${pool}`, () => {
      const pipeline = pipe('seller', [step('recv.stealth', { origin: 'confidential-router' }),
        step('ct.unwrap'), step('pool.deposit', { pool }), step('pool.exit')],
      { asset: 'confidential', ctBackend: 'ct1-zama' });
      const result = validate(pipeline, fullCtx());
      expect(result.ok).toBe(false);
      expect(result.blocking.some(issue => issue.ruleId === 'C-13-unwrap')).toBe(true);
    });
  }

  it('keeps the cross-protocol boundary under 256 deterministic claimed-capability supersets', () => {
    let state = 0xf13a05;
    for (let run = 0; run < 256; run++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const context = fullCtx();
      const capabilities = new Set([...context.capabilities, `claimed-combined-${state.toString(16)}`]);
      const pipeline = pipe('seller', [step('recv.stealth', { origin: 'confidential-router' }),
        step('pool.deposit', { pool: 'shielded-pool' })], { asset: 'confidential', ctBackend: 'ct1-zama' });
      expect(validate(pipeline, { ...context, capabilities }).ok).toBe(false);
      expect(checkJoin(fhePayer(), poolReceiver()).some(issue => issue.severity === 'error')).toBe(true);
    }
  });
});
