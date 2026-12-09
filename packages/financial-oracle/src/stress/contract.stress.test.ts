// Milestone G (contract leg): a long, non-isolated sequence of router payments on a local anvil, checked against
// cumulative oracle totals, plus interrupt/resume: anvil_dumpState, kill, then a fresh anvil started with --load-state.
// Synthetic funds on a local anvil only. FIN_CONTRACT_STRESS_OPS (default 300), FIN_CONTRACT_STRESS_OUT (evidence dir).
// Skips without anvil/artifacts unless REQUIRE_ANVIL=1, which turns that into a failure (a skip is not a pass).
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { encodeFunctionData, type Abi, type Address, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import { ORACLE_MAX_GROSS, expectRouterPayment, oracleRouterFee } from '../oracle/router.js';
import { UINT256_MAX } from '../oracle/spec.js';
import {
  EPHEMERAL_KEY,
  FAR_DEADLINE,
  NATIVE,
  REQUIRE_ANVIL,
  anvilStatus,
  loadArtifact,
  makeRng,
  revertLabel,
  routerMetadata,
  routerRuleOf,
  startAnvil,
  syntheticAddress,
  type Anvil,
} from '../differential/anvil.testutil.js';

const OPS = Number.parseInt(process.env['FIN_CONTRACT_STRESS_OPS'] ?? '300', 10);
const OUT = process.env['FIN_CONTRACT_STRESS_OUT'];
const CHECK_EVERY = Math.max(25, Math.floor(OPS / 20));
const SEED = 0x6366_7374_7265_7373n;
const status = anvilStatus(['GhostPayRouter', 'ERC5564Announcer', 'MockERC20']);

const feeRecipient = syntheticAddress(1);
const STEALTHS = [syntheticAddress(0x31), syntheticAddress(0x32), syntheticAddress(0x33)] as const;
const ASSETS = ['t6', 't18', 'native'] as const;
type Asset = (typeof ASSETS)[number];
const FUND = ORACLE_MAX_GROSS / 4n;

interface World {
  readonly anvil: Anvil;
  readonly abi: Abi;
  readonly router: Address;
  readonly announcer: Address;
  readonly payer: Address;
  readonly tokens: Readonly<Record<'t6' | 't18', Address>>;
}

/** Expected cumulative state, derived only from oracle predictions and observed gas. */
interface Model {
  op: number;
  successes: number;
  reverts: number;
  announcements: number;
  digest: string;
  readonly credit: Map<string, bigint>;
  readonly rules: Map<string, number>;
}

const key = (asset: Asset, who: Address): string => `${asset}:${who.toLowerCase()}`;
const add = (m: Map<string, bigint>, k: string, v: bigint): void => {
  m.set(k, (m.get(k) ?? 0n) + v);
};

function freshModel(): Model {
  return { op: 0, successes: 0, reverts: 0, announcements: 0, digest: '0'.repeat(64), credit: new Map(), rules: new Map() };
}

async function deployWorld(anvil: Anvil): Promise<World> {
  const payer = anvil.accounts[2] as Address;
  const announcer = await anvil.deploy('ERC5564Announcer');
  const router = await anvil.deploy('GhostPayRouter', [announcer, feeRecipient]);
  const t6 = await anvil.deploy('MockERC20', ['Mock6', 'M6', 6]);
  const t18 = await anvil.deploy('MockERC20', ['Mock18', 'M18', 18]);
  for (const t of [t6, t18]) {
    await anvil.mint(t, payer, FUND);
    await anvil.approve(t, payer, router, UINT256_MAX);
  }
  await anvil.setBalance(payer, 10n ** 26n);
  return { anvil, abi: loadArtifact('GhostPayRouter').abi, router, announcer, payer, tokens: { t6, t18 } };
}

/** Per-op generator: seeded by (SEED, op) so any op can be replayed without replaying its predecessors. */
function opSpec(op: number): { asset: Asset; gross: bigint; stealth: Address; fault: 'none' | 'minNet+1' | 'meta+1' | 'meta-1' } {
  const r = makeRng(SEED ^ (BigInt(op) * 0x9e37_79b9n));
  const asset = ASSETS[Number(r.next64() % 3n)] as Asset;
  const mode = Number(r.next64() % 6n);
  const bits = asset === 'native' ? 60 : 96;
  let gross = mode === 0 ? r.next64() % 1_200n : mode === 1 ? 400n * (r.next64() % 100_000n) + (r.next64() % 3n) - 1n : r.bits(1 + Number(r.next64() % BigInt(bits)));
  // ERC-20 only (a native value above the payer's ether cannot even be submitted): grosses above the payer's
  // remaining FUND, and around ORACLE_MAX_GROSS, drive InsufficientBalance and ArithmeticOverflow reverts.
  if (mode === 5 && asset !== 'native') gross = r.next64() % 2n === 0n ? FUND + r.bits(200) : ORACLE_MAX_GROSS - 1n + (r.next64() % 4n);
  if (gross < 0n) gross = 0n;
  const f = Number(r.next64() % 10n);
  const fault = f === 0 ? 'minNet+1' : f === 1 ? 'meta+1' : f === 2 ? 'meta-1' : 'none';
  return { asset, gross, stealth: STEALTHS[Number(r.next64() % 3n)] as Address, fault };
}

async function balanceOf(w: World, asset: Asset, who: Address): Promise<bigint> {
  return asset === 'native' ? w.anvil.nativeBalance(who) : w.anvil.tokenBalance(w.tokens[asset], who);
}

async function runOp(w: World, m: Model, op: number): Promise<void> {
  const s = opSpec(op);
  const net = s.gross > ORACLE_MAX_GROSS ? 0n : s.gross - oracleRouterFee(s.gross);
  const minNet = s.fault === 'minNet+1' ? net + 1n : net;
  const metaNet = s.fault === 'meta+1' ? net + 1n : s.fault === 'meta-1' && net > 0n ? net - 1n : net;
  const asset = s.asset === 'native' ? NATIVE : w.tokens[s.asset];
  const metadata = routerMetadata(s.asset === 'native' ? 'native' : 'erc20', asset, metaNet);
  const data =
    s.asset === 'native'
      ? encodeFunctionData({ abi: w.abi, functionName: 'payNative', args: [s.stealth, minNet, FAR_DEADLINE, EPHEMERAL_KEY, metadata] })
      : encodeFunctionData({ abi: w.abi, functionName: 'payERC20', args: [asset, s.stealth, s.gross, minNet, FAR_DEADLINE, EPHEMERAL_KEY, metadata] });
  // ERC-20: the payer's remaining balance comes from the model (FUND plus its cumulative signed credit), never the chain.
  // The allowance is type(uint256).max, which OpenZeppelin ERC20 never decrements.
  const outcome = expectRouterPayment(
    s.asset === 'native'
      ? { gross: s.gross, minNet, metadataNet: metaNet }
      : { gross: s.gross, minNet, metadataNet: metaNet, payerBalance: FUND + (m.credit.get(key(s.asset, w.payer)) ?? 0n), allowance: UINT256_MAX },
  );
  const tx = await w.anvil.send({ from: w.payer, to: w.router, data, ...(s.asset === 'native' ? { value: s.gross } : {}) });
  // Every mined transaction, ERC-20 or native, success or revert, costs the payer gas in native currency.
  add(m.credit, key('native', w.payer), -(tx.gasUsed * tx.effectiveGasPrice));
  let tag: string;
  if (outcome.kind === 'success') {
    expect(tx.status, `op ${String(op)} ${JSON.stringify(s, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v))}: oracle predicts success`).toBe('success');
    add(m.credit, key(s.asset, s.stealth), outcome.stealthCredit);
    add(m.credit, key(s.asset, feeRecipient), outcome.feeRecipientCredit);
    add(m.credit, key(s.asset, w.payer), -outcome.payerDebit);
    const ann = tx.logs.filter((l) => l.address.toLowerCase() === w.announcer.toLowerCase()).length;
    expect(ann, `op ${String(op)}: one announcement per success`).toBe(1);
    m.announcements += ann;
    m.successes += 1;
    tag = `ok:${outcome.fee.toString()}:${outcome.net.toString()}`;
  } else if (outcome.kind === 'revert') {
    expect(tx.status, `op ${String(op)}: oracle predicts revert ${outcome.violations.join('|')}`).toBe('reverted');
    const rule = routerRuleOf(revertLabel(tx.revertData));
    expect(outcome.violations as readonly string[], `op ${String(op)}: ${rule}`).toContain(rule);
    m.reverts += 1;
    tag = `rv:${rule}`;
  } else {
    throw new Error(`op ${String(op)}: oracle refused input (${outcome.reason})`);
  }
  const bucket = tag.startsWith('ok:') ? 'success' : tag.slice(3);
  m.rules.set(bucket, (m.rules.get(bucket) ?? 0) + 1);
  m.digest = createHash('sha256').update(`${m.digest}|${String(op)}|${s.asset}|${s.gross.toString()}|${tag}`).digest('hex');
  m.op = op + 1;
}

async function checkpoint(w: World, m: Model, start: Readonly<Record<string, bigint>>): Promise<void> {
  for (const asset of ASSETS) {
    for (const who of [feeRecipient, ...STEALTHS, w.payer]) {
      const k = key(asset, who);
      expect(await balanceOf(w, asset, who), `after op ${String(m.op)}: ${k}`).toBe((start[k] ?? 0n) + (m.credit.get(k) ?? 0n));
    }
    expect(await balanceOf(w, asset, w.router), `after op ${String(m.op)}: router holds no ${asset}`).toBe(0n);
  }
}

async function startBalances(w: World): Promise<Record<string, bigint>> {
  const out: Record<string, bigint> = {};
  for (const asset of ASSETS) for (const who of [feeRecipient, ...STEALTHS, w.payer]) out[key(asset, who)] = await balanceOf(w, asset, who);
  return out;
}

async function runRange(w: World, m: Model, from: number, to: number, start: Readonly<Record<string, bigint>>): Promise<void> {
  for (let op = from; op < to; op += 1) {
    await runOp(w, m, op);
    if ((op + 1) % CHECK_EVERY === 0) await checkpoint(w, m, start);
  }
  await checkpoint(w, m, start);
}

describe('contract workload stress: sequential router payments on anvil vs cumulative oracle totals', () => {
  it('has anvil and artifacts when REQUIRE_ANVIL=1', () => {
    if (REQUIRE_ANVIL) expect(status.available, `REQUIRE_ANVIL=1 but ${status.reason}`).toBe(true);
  });

  it.skipIf(!status.available)(`${String(OPS)} ops uninterrupted == interrupted at ${String(Math.floor(OPS / 2))} and resumed from dumped state`, async () => {
    const t0 = performance.now();
    // Reference: one anvil, all ops.
    const a1 = await startAnvil();
    let ref: Model;
    try {
      const w1 = await deployWorld(a1);
      const start1 = await startBalances(w1);
      ref = freshModel();
      await runRange(w1, ref, 0, OPS, start1);
    } finally {
      a1.stop();
    }
    const tRef = performance.now() - t0;
    expect(ref.successes).toBeGreaterThan(0);
    expect(ref.reverts).toBeGreaterThan(0);
    expect(ref.announcements).toBe(ref.successes);

    // Interrupted: run half, dump state, kill anvil, load state into a fresh anvil, continue.
    const half = Math.floor(OPS / 2);
    const a2 = await startAnvil();
    // anvil_dumpState returns gzip-compressed JSON as hex. At thousands of ops it is too large to send back through
    // anvil_loadState ("Invalid request"), so the resumed anvil reads it as a --load-state file instead.
    const stateDir = mkdtempSync(join(tmpdir(), 'gp-fin-cstress-'));
    const stateFile = join(stateDir, 'state.json');
    let stateBytes: number;
    const resumed = freshModel();
    let w2: World;
    let start2: Record<string, bigint>;
    try {
      w2 = await deployWorld(a2);
      start2 = await startBalances(w2);
      await runRange(w2, resumed, 0, half, start2);
      const dumped = await a2.rpc<Hex>('anvil_dumpState');
      const json = gunzipSync(Buffer.from(dumped.slice(2), 'hex'));
      stateBytes = json.length;
      writeFileSync(stateFile, json);
    } finally {
      a2.stop();
    }
    const a3 = await startAnvil(['--load-state', stateFile]);
    try {
      const w3: World = { ...w2, anvil: a3 };
      await checkpoint(w3, resumed, start2);
      await runRange(w3, resumed, half, OPS, start2);
    } finally {
      a3.stop();
      rmSync(stateDir, { recursive: true, force: true });
    }
    expect(resumed.digest).toBe(ref.digest);
    expect(resumed.successes).toBe(ref.successes);
    expect(resumed.reverts).toBe(ref.reverts);
    expect(Object.fromEntries(resumed.rules)).toEqual(Object.fromEntries(ref.rules));
    const ms = Math.round(performance.now() - t0);
    const summary = {
      ops: OPS,
      checkpointEvery: CHECK_EVERY,
      successes: ref.successes,
      reverts: ref.reverts,
      outcomes: Object.fromEntries(ref.rules),
      digest: ref.digest,
      resumedAt: half,
      resumedStateJsonBytes: stateBytes,
      resumedDigestEqual: true,
      referenceMs: Math.round(tRef),
      totalMs: ms,
      rssMb: Math.round(process.memoryUsage().rss / 2 ** 20),
    };
    console.log(`[contract.stress] ${JSON.stringify(summary)}`);
    if (OUT !== undefined) {
      mkdirSync(OUT, { recursive: true });
      writeFileSync(join(OUT, 'contract-stress.json'), `${JSON.stringify(summary, null, 2)}\n`);
    }
  }, 3_600_000);
});
