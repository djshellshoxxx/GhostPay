// Milestone G: bounded model-level stress with deterministic digest, checkpoints and resume.
// FIN_STRESS_OPS (default 20,000; mission target 100,000+), FIN_STRESS_CHUNK (seed lane), FIN_STRESS_OUT (evidence dir).
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { grossForNet, routerSplit } from '@ghostpay/chain-adapters';
import { describe, expect, it } from 'vitest';
import { ConservationLedger } from '../oracle/ledger.js';
import { ORACLE_MAX_GROSS, ORACLE_MAX_NET, expectRouterPayment, oracleGrossForNet, oracleRouterFee } from '../oracle/router.js';
import { UINT256_MAX } from '../oracle/spec.js';
import { tryCall } from '../differential/vectors.testutil.js';

const OPS = Number.parseInt(process.env['FIN_STRESS_OPS'] ?? '20000', 10);
const CHUNK = Number.parseInt(process.env['FIN_STRESS_CHUNK'] ?? '0', 10);
const OUT = process.env['FIN_STRESS_OUT'];
const CHECKPOINT_EVERY = 5_000;

/** xorshift64* over bigint: deterministic, seedable, no Math.random. */
function rng(seed: bigint): () => bigint {
  let s = seed & 0xffff_ffff_ffff_ffffn || 1n;
  return () => {
    s ^= s >> 12n;
    s ^= (s << 25n) & 0xffff_ffff_ffff_ffffn;
    s ^= s >> 27n;
    return (s * 0x2545_f491_4f6c_dd1dn) & 0xffff_ffff_ffff_ffffn;
  };
}

function pick(next: () => bigint): bigint {
  const r = next();
  switch (Number(r % 6n)) {
    case 0: return next() % 2_000n;
    case 1: return 400n * (next() % 10n ** 12n) + (next() % 7n) - 3n;
    case 2: return ORACLE_MAX_GROSS - (next() % 1_000n) + 500n;
    case 3: return (next() << 192n) | (next() << 128n) | (next() << 64n) | next();
    case 4: return UINT256_MAX - (next() % 100n) + 50n;
    default: return next();
  }
}

interface State { readonly op: number; readonly chain: string; readonly counts: Record<string, number> }

const sha = (x: string): string => createHash('sha256').update(x).digest('hex');

/**
 * Each operation draws from its own generator seeded by (lane, index), so a run resumed at a
 * checkpoint sees exactly the same inputs as an uninterrupted run. The digest is a hash chain over
 * blocks of CHECKPOINT_EVERY operations; a resumed run must reproduce the uninterrupted chain.
 */
function runLane(lane: number, total: number, resumeFrom?: State, stopAt?: number): { state: State; ms: number; heapDeltaMb: number } {
  const counts: Record<string, number> = { ...(resumeFrom?.counts ?? { success: 0, revert: 0, invalid: 0, gfnOk: 0, gfnRefused: 0, mismatch: 0 }) };
  const ledger = new ConservationLedger({ payer: UINT256_MAX, stealth: 0n, fee: 0n });
  const heap0 = process.memoryUsage().heapUsed;
  const t0 = process.hrtime.bigint();
  let chain = resumeFrom?.chain ?? sha(`lane${String(lane)}`);
  let block = '';
  const end = stopAt ?? total;
  let i = resumeFrom?.op ?? 0;
  for (; i < end; i += 1) {
    const next = rng(BigInt(20261209 + lane * 7919) * 1_000_003n + BigInt(i));
    const g = pick(next);
    const minNetSel = next() % 3n;
    const fee = g >= 0n && g <= ORACLE_MAX_GROSS ? oracleRouterFee(g) : 0n;
    const o = expectRouterPayment({ gross: g, minNet: minNetSel === 0n ? 0n : g - fee + (minNetSel === 2n ? 1n : 0n), metadataNet: g - fee });
    counts[o.kind] = (counts[o.kind] ?? 0) + 1;
    // Production agreement on every operation (fail closed where the oracle refuses).
    const p = tryCall(() => routerSplit(g));
    if (o.kind === 'success' && !(p.ok && p.value.fee === o.fee && p.value.net === o.net)) counts['mismatch'] = (counts['mismatch'] ?? 0) + 1;
    if (o.kind === 'invalid' && p.ok) counts['mismatch'] = (counts['mismatch'] ?? 0) + 1;
    // Dedicated edge draw: 1/8 of ops put n near ORACLE_MAX_NET (a quarter of those exactly at it, so the FIN-F01 tolerance
    // line is reached hundreds of times even at the 20k default for any seed; the rest within +-500), 1/8 put n strictly above
    // it (unrepresentable), the rest keep the broad g-derived spread. Only n === ORACLE_MAX_NET may be refused by production (FIN-F01).
    const edgeSel = next() % 8n;
    const nearMax = (): bigint => (next() % 4n === 0n ? ORACLE_MAX_NET : ORACLE_MAX_NET - 500n + (next() % 1_000n));
    const n = edgeSel === 0n ? nearMax() : edgeSel === 1n ? ORACLE_MAX_NET + 1n + (next() % 1_000_000n) : g % (ORACLE_MAX_NET + 2n);
    if (n === ORACLE_MAX_NET) counts['gfnAtMax'] = (counts['gfnAtMax'] ?? 0) + 1;
    if (n > ORACLE_MAX_NET) counts['gfnAboveMax'] = (counts['gfnAboveMax'] ?? 0) + 1;
    const og = oracleGrossForNet(n);
    const pg = tryCall(() => grossForNet(n));
    if (og.kind === 'ok') {
      counts['gfnOk'] = (counts['gfnOk'] ?? 0) + 1;
      if (pg.ok ? pg.value !== og.gross : n !== ORACLE_MAX_NET) counts['mismatch'] = (counts['mismatch'] ?? 0) + 1;
    } else {
      counts['gfnRefused'] = (counts['gfnRefused'] ?? 0) + 1;
      if (pg.ok) counts['mismatch'] = (counts['mismatch'] ?? 0) + 1;
    }
    if (i % 16 === 0) {
      // Large settlement history: 512 invoices receiving repeated partial payments and duplicate discoveries. i is a multiple
      // of 16 here, so i / 16 steps through all 512 ids (i % 512 would only ever hit 32 of them).
      // This leg is ORACLE SELF-CONSISTENCY only (ConservationLedger is oracle code, no production comparison). It is rebuilt
      // from scratch on resume (fresh ledger, not checkpointed) and is not part of the digest.
      const id = `inv${String(Math.floor(i / 16) % 512)}`;
      ledger.openInvoice(id, (next() % 10n ** 9n) + 1n, next() % 2n === 0n ? 'payer_pays' : 'seller_pays');
      const part = (next() % 10n ** 6n) + 1n;
      if (ledger.routerPay({ payer: 'payer', stealth: 'stealth', feeRecipient: 'fee', gross: part, minNet: 0n })) ledger.credit(id, `tx${String(i)}`, part - oracleRouterFee(part));
      if (ledger.credit(id, `tx${String(i)}`, 1n)) counts['mismatch'] = (counts['mismatch'] ?? 0) + 1;
      ledger.assertInvariants();
    }
    block += `${String(i)}:${o.kind}:${og.kind === 'ok' ? og.gross.toString(16) : og.kind}|`;
    if ((i + 1) % CHECKPOINT_EVERY === 0) {
      chain = sha(chain + block);
      block = '';
      if (OUT !== undefined) {
        mkdirSync(OUT, { recursive: true });
        appendFileSync(join(OUT, `lane${String(lane)}.checkpoints.jsonl`), `${JSON.stringify({ op: i + 1, chain, counts })}\n`);
      }
    }
  }
  if (block !== '') chain = sha(chain + block);
  const ms = Number((process.hrtime.bigint() - t0) / 1_000_000n);
  return { state: { op: i, chain, counts }, ms, heapDeltaMb: Math.round((process.memoryUsage().heapUsed - heap0) / 1_048_576) };
}

describe('G model-level stress', () => {
  it(`runs ${String(OPS)} operations with zero mismatches, bounded memory and a reproducible digest`, () => {
    const resumePath = OUT === undefined ? undefined : join(OUT, `lane${String(CHUNK)}.resume.json`);
    const resume = resumePath !== undefined && existsSync(resumePath) ? (JSON.parse(readFileSync(resumePath, 'utf8')) as State) : undefined;
    const a = runLane(CHUNK, OPS, resume);
    expect(a.state.counts['mismatch']).toBe(0);
    expect(a.state.counts['success']).toBeGreaterThan(0);
    expect(a.state.counts['revert']).toBeGreaterThan(0);
    if (OPS >= 20_000) {
      // The grossForNet leg must actually reach the representability edge, not only interior nets.
      expect(a.state.counts['gfnAtMax'] ?? 0).toBeGreaterThanOrEqual(Math.floor(OPS / 100)); // ~OPS/32 expected; 1% floor is seed-robust
      expect(a.state.counts['gfnAboveMax'] ?? 0).toBeGreaterThan(0);
    }
    expect(a.heapDeltaMb).toBeLessThan(256);
    if (OUT !== undefined) {
      mkdirSync(OUT, { recursive: true });
      writeFileSync(join(OUT, `lane${String(CHUNK)}.result.json`), `${JSON.stringify({ lane: CHUNK, ops: OPS, resumed: resume !== undefined, ...a }, null, 1)}\n`);
    }
  });

  it('an interrupted run resumed from a checkpoint reproduces the uninterrupted digest', () => {
    const total = 3 * CHECKPOINT_EVERY + 123;
    const whole = runLane(CHUNK, total);
    const partial = runLane(CHUNK, total, undefined, 2 * CHECKPOINT_EVERY);
    const resumed = runLane(CHUNK, total, partial.state);
    expect(resumed.state.chain).toBe(whole.state.chain);
    expect(resumed.state.counts).toEqual(whole.state.counts);
    const again = runLane(CHUNK, total);
    expect(again.state.chain).toBe(whole.state.chain);
    expect(runLane(CHUNK + 1, total).state.chain).not.toBe(whole.state.chain);
  });
});
