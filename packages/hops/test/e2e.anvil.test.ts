/**
 * GP-HOPS-FINAL Milestone B: contract-level qualification of `@ghostpay/hops` against the real
 * `GhostPaySweepRelayer`, `GhostPayRouter` and the `PermitToken` ERC-2612 mock on local anvil
 * (chain 31337). Spec `docs/remote/privacy-specs/hops.md` test 3, acceptance 2 and 5.
 *
 * Signatures, permits, nonces, balances, fees and receipts are checked independently of the
 * package: digests are rebuilt with viem's `hashTypedData` from the domains the contracts report
 * (`eip712Domain()`), amounts against an arithmetic oracle written here, and every balance is read
 * from chain. Synthetic keys and funds only.
 */
import type { ChildProcess } from 'node:child_process';
import {
  createWalletClient,
  decodeFunctionData,
  getAddress,
  hashTypedData,
  http,
  keccak256,
  recoverAddress,
  toHex,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isComplete } from '../src/machine.js';
import { planHops } from '../src/plan.js';
import { resumeLeg, resumePlan, runHopLeg } from '../src/execute.js';
import { createMemoryPlanStore } from '../src/store.js';
import { SimEnv } from '../src/stub.testutil.js';
import { DEADLINE_SKEW_S, HopError, type HopDeps, type HopPlan, type HopPlanInput, type PlanStore, type RelayerClient, type SweepSubmission } from '../src/types.js';
import {
  ANVIL_VERSION, ARTIFACTS, CHAIN_ID, ERC20, anvilChainReader, anvilRelayerClient, artifact, available, codeMatchesArtifact,
  keyHex, mustRun, publicClient, rpc, sendSweep, simulateSweepError, startAnvil, sweptEvents,
  type Artifact, type SubmittedTx, type TestRelayer,
} from './anvil.testutil.js';

describe.runIf(mustRun)('hops anvil prerequisites (REQUIRE_ANVIL=1 must not skip)', () => {
  it('anvil binary and forge artifacts exist', () => {
    expect({ anvil: ANVIL_VERSION !== '', artifacts: available }).toEqual({ anvil: true, artifacts: true });
  });
});

// Throwaway local keys (never funded outside this anvil).
const DEPLOYER_KEY: Hex = `0x${'d1'.repeat(32)}`;
const PAYER_KEY: Hex = `0x${'a1'.repeat(32)}`;
const ROUTER_FEE: Address = getAddress('0x00000000000000000000000000000000000f0e01');
const ETH = '0x56bc75e2d63100000'; // 100 ETH
const BPS = 10_000n;
const H = 3_600_000;
const ROUTER_FEE_BPS = 25n;

// Typed-data layouts written from the contract's own type strings (independent of chain-adapters);
// the first test asserts their hashes equal the on-chain SWEEP_TYPEHASH and the ERC-2612 Permit type.
const SWEEP_TYPE = 'Sweep(address token,address owner,address destination,address feeTo,uint256 amount,uint256 fee,uint256 deadline,uint256 nonce)';
const PERMIT_TYPE = 'Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)';
const SWEEP_TYPES = {
  Sweep: [
    { name: 'token', type: 'address' }, { name: 'owner', type: 'address' }, { name: 'destination', type: 'address' },
    { name: 'feeTo', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'fee', type: 'uint256' },
    { name: 'deadline', type: 'uint256' }, { name: 'nonce', type: 'uint256' },
  ],
} as const;
const PERMIT_TYPES = {
  Permit: [
    { name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
  ],
} as const;

function must<T>(x: T | undefined): T {
  if (x === undefined) throw new Error('missing test value');
  return x;
}

/** Independent oracle: every hop sweeps the full balance and pays `floor(balance * bps / 10_000)`. */
function oracleLadder(start: bigint, bps: readonly bigint[]): { amounts: bigint[]; fees: bigint[] } {
  const amounts = [start];
  const fees: bigint[] = [];
  let a = start;
  for (const b of bps) {
    const f = (a * b) / BPS;
    fees.push(f);
    a -= f;
    amounts.push(a);
  }
  return { amounts, fees };
}

describe.skipIf(!available)('hops end to end on anvil (real GhostPaySweepRelayer + GhostPayRouter + PermitToken)', () => {
  let proc: ChildProcess | undefined;
  let url = '';
  let pub: PublicClient;
  let token: Address;
  let sweepRelayer: Address;
  let router: Address;
  let clockMs = 0;
  const arts: Record<keyof typeof ARTIFACTS, Artifact> = {
    sweepRelayer: artifact(ARTIFACTS.sweepRelayer),
    token: artifact(ARTIFACTS.token),
    router: artifact(ARTIFACTS.router),
    announcer: artifact(ARTIFACTS.announcer),
  };
  const relayers: TestRelayer[] = [
    { id: 'relayer-a', hotKey: `0x${'b1'.repeat(32)}`, feeTo: getAddress('0x00000000000000000000000000000000000fa001'), feeBps: 50n, quoteTtlMs: 60_000, loseResponse: false, down: false },
    { id: 'relayer-b', hotKey: `0x${'b2'.repeat(32)}`, feeTo: getAddress('0x00000000000000000000000000000000000fb001'), feeBps: 50n, quoteTtlMs: 60_000, loseResponse: false, down: false },
  ];
  const txLog: SubmittedTx[] = [];
  const quoteLog: { relayerId: string; req: object }[] = [];
  const withheld: SweepSubmission[] = [];

  const bal = (a: Address): Promise<bigint> => pub.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [a] });
  const allowance = (o: Address, s: Address): Promise<bigint> =>
    pub.readContract({ address: token, abi: ERC20, functionName: 'allowance', args: [o, s] });

  /** Moves anvil and the injected wall clock to `ms` (fake clock: no real waiting). */
  async function warpTo(ms: number): Promise<void> {
    const latest = await pub.getBlock();
    const target = BigInt(Math.ceil(ms / 1000));
    const ts = target > latest.timestamp ? target : latest.timestamp + 1n;
    await rpc(url, 'evm_setNextBlockTimestamp', [Number(ts)]);
    await rpc(url, 'evm_mine');
    clockMs = Math.max(ms, Number(ts) * 1000);
  }

  async function deploy(art: Artifact, args: readonly unknown[] = []): Promise<Address> {
    const w = createWalletClient({ account: privateKeyToAccount(DEPLOYER_KEY), transport: http(url) });
    const hash = await w.deployContract({ abi: art.abi, bytecode: art.bytecode, args: args, chain: null });
    const r = await pub.waitForTransactionReceipt({ hash });
    expect(r.status).toBe('success');
    const at = getAddress(r.contractAddress as Address);
    expect(codeMatchesArtifact((await pub.getCode({ address: at })) as Hex, art)).toBe(true);
    return at;
  }

  function relayerClient(): RelayerClient {
    return anvilRelayerClient({ url, sweepRelayer: () => sweepRelayer, abi: arts.sweepRelayer.abi, relayers, clockMs: () => clockMs, log: txLog, quotes: quoteLog, withheld });
  }

  function deps(env: SimEnv, over: Partial<HopDeps> = {}): HopDeps {
    return env.deps({
      relayer: relayerClient(),
      chain: anvilChainReader(pub, () => sweepRelayer, arts.sweepRelayer.abi),
      wallClockMs: () => clockMs,
      sweepRelayer,
      ...over,
    });
  }

  /** Payer -> GhostPayRouter.payERC20 -> stealth `to` (spec test 3 funding path). Returns the net received. */
  async function payViaRouter(to: Address, gross: bigint): Promise<bigint> {
    const payer = privateKeyToAccount(PAYER_KEY);
    const w = createWalletClient({ account: payer, transport: http(url) });
    await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: token, abi: ERC20, functionName: 'mint', args: [payer.address, gross], chain: null }) });
    await pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: token, abi: ERC20, functionName: 'approve', args: [router, gross], chain: null }) });
    const net = gross - (gross * ROUTER_FEE_BPS) / BPS;
    const eph = `0x02${'11'.repeat(32)}` as Hex;
    const meta = `0x00a9059cbb${token.slice(2).toLowerCase()}${net.toString(16).padStart(64, '0')}` as Hex;
    const block = await pub.getBlock();
    const hash = await w.writeContract({
      address: router,
      abi: arts.router.abi,
      functionName: 'payERC20',
      args: [token, to, gross, net, block.timestamp + 600n, eph, meta] as never,
      chain: null,
    });
    expect((await pub.waitForTransactionReceipt({ hash })).status).toBe('success');
    expect(await allowance(payer.address, router)).toBe(0n);
    return net;
  }

  function planInput(env: SimEnv, s1: { index: number; address: Address }, balance: bigint, over: Partial<HopPlanInput> = {}): HopPlanInput {
    const rc = relayerClient();
    return {
      chainId: CHAIN_ID,
      token,
      source: s1.address,
      sourceIndex: s1.index,
      sourceBalance: balance,
      hops: 3,
      delay: { minMs: 600_000, maxMs: 12 * H, maxTotalMs: 7 * 24 * H },
      finalDestination: { kind: 'self-derived' },
      relayers: relayers.map((r) => ({ id: r.id, url: `http://127.0.0.1/${r.id}` })),
      relayerSelection: 'rotate',
      quotes: (_leg, amountIn) => rc.quote('relayer-a', { chainId: CHAIN_ID, token, amount: String(amountIn) }),
      maxTotalFeeBps: 500,
      ackWeak: true,
      handoff: 'none',
      tokenSupportsPermit: true,
      ...over,
    };
  }

  /** Independent EIP-712 check of a mined sweep: decodes calldata, rebuilds both digests from on-chain domains. */
  async function verifyMinedSweep(hash: Hex, expectOwner: Address, permitNonce: bigint): Promise<{ order: Record<string, unknown>; from: Address }> {
    const tx = await pub.getTransaction({ hash });
    const { functionName, args } = decodeFunctionData({ abi: arts.sweepRelayer.abi, data: tx.input });
    expect(functionName).toBe('sweepWithPermit');
    const [order, sig, permit] = args as unknown as [
      { token: Address; owner: Address; destination: Address; feeTo: Address; amount: bigint; fee: bigint; deadline: bigint; nonce: bigint },
      Hex,
      { value: bigint; deadline: bigint; v: number; r: Hex; s: Hex },
    ];
    const [, rName, rVersion, rChain, rContract] = (await pub.readContract({ address: sweepRelayer, abi: arts.sweepRelayer.abi, functionName: 'eip712Domain' })) as [Hex, string, string, bigint, Address];
    expect({ rName, rVersion, rChain, rContract: getAddress(rContract) }).toEqual({ rName: 'GhostPaySweepRelayer', rVersion: '1', rChain: BigInt(CHAIN_ID), rContract: sweepRelayer });
    const sweepDigest = hashTypedData({
      domain: { name: rName, version: rVersion, chainId: Number(rChain), verifyingContract: rContract },
      types: SWEEP_TYPES,
      primaryType: 'Sweep',
      message: order,
    });
    expect(getAddress(await recoverAddress({ hash: sweepDigest, signature: sig }))).toBe(expectOwner);
    const [, tName, tVersion, tChain, tContract] = (await pub.readContract({ address: token, abi: arts.token.abi, functionName: 'eip712Domain' })) as [Hex, string, string, bigint, Address];
    const permitDigest = hashTypedData({
      domain: { name: tName, version: tVersion, chainId: Number(tChain), verifyingContract: tContract },
      types: PERMIT_TYPES,
      primaryType: 'Permit',
      message: { owner: order.owner, spender: sweepRelayer, value: permit.value, nonce: permitNonce, deadline: permit.deadline },
    });
    const permitSig = `${permit.r}${permit.s.slice(2)}${permit.v.toString(16).padStart(2, '0')}` as Hex;
    expect(getAddress(await recoverAddress({ hash: permitDigest, signature: permitSig }))).toBe(expectOwner);
    expect(permit.value).toBe(order.amount);
    expect(permit.deadline).toBe(order.deadline);
    return { order, from: getAddress(tx.from) };
  }

  beforeAll(async () => {
    const a = await startAnvil();
    proc = a.proc;
    url = a.url;
    pub = publicClient(url);
    expect(await pub.getChainId()).toBe(CHAIN_ID);
    for (const k of [DEPLOYER_KEY, PAYER_KEY, ...relayers.map((r) => r.hotKey)]) {
      await rpc(url, 'anvil_setBalance', [privateKeyToAccount(k).address, ETH]);
    }
    sweepRelayer = await deploy(arts.sweepRelayer);
    token = await deploy(arts.token, [6]);
    const announcer = await deploy(arts.announcer);
    router = await deploy(arts.router, [announcer, ROUTER_FEE]);
    clockMs = Number((await pub.getBlock()).timestamp) * 1000;
  }, 60_000);

  afterAll(() => {
    proc?.kill('SIGKILL');
  });

  it('pins the toolchain, chain identity, artifacts and EIP-712 type strings', async () => {
    expect(ANVIL_VERSION).toMatch(/^anvil Version: \d+\.\d+\.\d+/);
    for (const art of Object.values(arts)) expect(art.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(await pub.readContract({ address: sweepRelayer, abi: arts.sweepRelayer.abi, functionName: 'SWEEP_TYPEHASH' })).toBe(keccak256(toHex(SWEEP_TYPE)));
    expect(keccak256(toHex(PERMIT_TYPE))).toBe('0x6e71edae12b1b97f4d1f60370fef10105fa2faae0126114a169c64845d6126c9');
    // Evidence line for TEST_RESULTS.md: tool version and artifact digests (no keys, no addresses of users).
    process.stdout.write(`[hops-anvil] ${ANVIL_VERSION} ${Object.entries(arts).map(([k, a]) => `${k}=${a.sha256}`).join(' ')}\n`);
  });

  it('runs a 3-leg plan with two relayer keys end to end: exact balances, fees, nonces, signatures, receipts', async () => {
    const env = new SimEnv('anvil-happy');
    const s1 = await env.addrs.next();
    const gross = 1_234_567_891n;
    const a0 = await payViaRouter(s1.address, gross);
    expect(a0).toBe(gross - (gross * ROUTER_FEE_BPS) / BPS);
    expect(await bal(s1.address)).toBe(a0);

    let plan = await planHops(planInput(env, s1, a0), { addrs: env.addrs, rng: env.rng, nowMs: () => clockMs });
    expect(plan.legs).toHaveLength(3);
    const ids = plan.legs.map((l) => l.relayerId);
    for (let i = 1; i < ids.length; i++) expect(ids[i]).not.toBe(ids[i - 1]);
    const oracle = oracleLadder(a0, plan.legs.map((l) => relayers.find((r) => r.id === l.relayerId)?.feeBps ?? -1n));
    // Preview (acceptance 5): planned fees equal the oracle exactly.
    expect(plan.legs.map((l) => l.expectedFee)).toEqual(oracle.fees);
    expect(plan.legs.map((l) => l.expectedAmountIn)).toEqual(oracle.amounts.slice(0, 3));

    const d = deps(env);
    const nonces = new Set<bigint>();
    const senders: Address[] = [];
    let measuredFees = 0n;
    for (let i = 0; i < plan.legs.length; i++) {
      const leg = plan.legs[i] as HopPlan['legs'][number];
      if (i === 0) await expect(runHopLeg(plan, 0, d)).rejects.toMatchObject({ code: 'NOT_DUE' });
      await warpTo(leg.dueAtMs);
      const rel = relayers.find((r) => r.id === leg.relayerId) as TestRelayer;
      // Destination is fresh: never funded, never sent a tx.
      expect(await bal(leg.to)).toBe(0n);
      expect(await pub.getTransactionCount({ address: leg.to })).toBe(0);
      const before = { from: await bal(leg.from), to: await bal(leg.to), fee: await bal(rel.feeTo) };
      const permitNonce = await pub.readContract({ address: token, abi: ERC20, functionName: 'nonces', args: [leg.from] });
      expect(before.from).toBe(oracle.amounts[i]);

      plan = await runHopLeg(plan, i, d);
      const cur = plan.legs[i] as HopPlan['legs'][number];
      expect(cur.state).toBe('submitted');
      expect(cur.nonce).toBeDefined();
      const stored = await env.store.load(plan.id);
      expect(stored?.legs[i]?.state).toBe('submitted');
      expect(stored?.legs[i]?.nonce).toBe(cur.nonce);

      const receipt = await pub.waitForTransactionReceipt({ hash: cur.txHash as Hex });
      expect(receipt.status).toBe('success');
      const { order, from } = await verifyMinedSweep(cur.txHash as Hex, leg.from, permitNonce);
      expect(from).toBe(privateKeyToAccount(rel.hotKey).address);
      senders.push(from);
      expect(order).toMatchObject({
        token, owner: leg.from, destination: leg.to, feeTo: rel.feeTo, amount: before.from, fee: oracle.fees[i], nonce: cur.nonce, deadline: cur.deadlineS,
      });
      expect((oracle.fees[i] as bigint) * BPS <= before.from * 300n).toBe(true);
      expect(sweptEvents(receipt, arts.sweepRelayer.abi)).toEqual([
        { token, owner: leg.from, destination: leg.to, amount: before.from, fee: oracle.fees[i] },
      ]);
      const after = { from: await bal(leg.from), to: await bal(leg.to), fee: await bal(rel.feeTo) };
      expect(after.from).toBe(0n);
      expect(after.to - before.to).toBe(before.from - (oracle.fees[i] as bigint));
      expect(after.fee - before.fee).toBe(oracle.fees[i]);
      measuredFees += after.fee - before.fee;
      expect(await allowance(leg.from, sweepRelayer)).toBe(0n);
      expect(await pub.readContract({ address: sweepRelayer, abi: arts.sweepRelayer.abi, functionName: 'nonceUsed', args: [leg.from, cur.nonce as bigint] })).toBe(true);
      nonces.add(cur.nonce as bigint);

      plan = await resumeLeg(plan, i, d);
      expect(plan.legs[i]?.state).toBe('confirmed');
      // Replay of the mined order is refused by the contract.
      expect(await simulateSweepError(pub, sweepRelayer, arts.sweepRelayer.abi, from, txLog[txLog.length - 1]?.body as SweepSubmission)).toBe('NonceAlreadyUsed');
    }
    expect(isComplete(plan)).toBe(true);
    expect(nonces.size).toBe(3);
    for (let i = 1; i < senders.length; i++) expect(senders[i]).not.toBe(senders[i - 1]);
    const last = plan.legs[2] as HopPlan['legs'][number];
    expect(await bal(last.to)).toBe(oracle.amounts[3]);
    expect(await bal(last.to) + measuredFees).toBe(a0);
    // Fresh quotes per leg, each for the exact on-chain balance; no plan id in any relayer request.
    const legQuotes = quoteLog.slice(-3);
    expect(legQuotes.map((q) => (q.req as { amount: string }).amount)).toEqual(oracle.amounts.slice(0, 3).map(String));
    for (const q of legQuotes) expect(JSON.stringify(q.req)).not.toContain(plan.id);
    for (const t of txLog.slice(-3)) expect(JSON.stringify(t.body)).not.toContain(plan.id);
    // Persisted plan never holds a signature (HOP-REQ-7).
    const raw = [...(env.store as ReturnType<typeof createMemoryPlanStore>).raw.values()].join('\n');
    expect(raw).not.toMatch(/signature|"sig"|"r":|"s":/);
  }, 120_000);

  it('recovers on the real chain: lost response after landing, relayer down, retry only after the deadline', async () => {
    const env = new SimEnv('anvil-recovery');
    const s1 = await env.addrs.next();
    const a0 = await payViaRouter(s1.address, 500_000_000n);
    const plan0 = await planHops(planInput(env, s1, a0, { hops: 2 }), { addrs: env.addrs, rng: env.rng, nowMs: () => clockMs });
    const d = deps(env);
    const legA = plan0.legs[0] as HopPlan['legs'][number];
    const relA = relayers.find((r) => r.id === legA.relayerId) as TestRelayer;

    // Leg 0: the order lands, the response is lost before `submitted` is persisted.
    await warpTo(legA.dueAtMs);
    relA.loseResponse = true;
    const sent0 = txLog.length;
    await expect(runHopLeg(plan0, 0, d)).rejects.toThrow('response lost');
    relA.loseResponse = false;
    expect(txLog.length).toBe(sent0 + 1);
    let stored = (await env.store.load(plan0.id)) as HopPlan;
    expect(stored.legs[0]?.state).toBe('signing');
    // The stale in-memory plan cannot be re-run from the store's point of view.
    await expect(runHopLeg(stored, 0, d)).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    await pub.waitForTransactionReceipt({ hash: txLog[txLog.length - 1]?.hash as Hex });
    let plan = (await resumePlan(plan0.id, d)) as HopPlan;
    expect(plan.legs[0]?.state).toBe('confirmed');
    expect(await bal(legA.to)).toBe(a0 - (a0 * relA.feeBps) / BPS);

    // Leg 1: relayer down after persist-before-sign; nothing lands; retry only once the order expired.
    const legB = plan.legs[1] as HopPlan['legs'][number];
    const relB = relayers.find((r) => r.id === legB.relayerId) as TestRelayer;
    await warpTo(legB.dueAtMs);
    relB.down = true;
    await expect(runHopLeg(plan, 1, d)).rejects.toThrow('relayer unavailable');
    relB.down = false;
    stored = (await env.store.load(plan.id)) as HopPlan;
    expect(stored.legs[1]?.state).toBe('signing');
    const deadline = stored.legs[1]?.deadlineS as bigint;
    // Inside the deadline: resume leaves it alone (the signed order could still land) and a second run is refused.
    plan = await resumeLeg(stored, 1, d);
    expect(plan.legs[1]?.state).toBe('signing');
    await expect(runHopLeg(plan, 1, d)).rejects.toMatchObject({ code: 'ILLEGAL_TRANSITION' });
    // Just past the deadline the executor still waits (clock-skew margin), then the contract itself
    // refuses the old order (Expired), so a fresh attempt is safe.
    await warpTo(Number(deadline + 2n) * 1000);
    expect((await resumeLeg(plan, 1, d)).legs[1]?.state).toBe('signing');
    expect(await simulateSweepError(pub, sweepRelayer, arts.sweepRelayer.abi, privateKeyToAccount(relB.hotKey).address, must(withheld.find((b) => b.order.owner === legB.from)))).toBe('Expired');
    await warpTo(Number(deadline + BigInt(DEADLINE_SKEW_S) + 2n) * 1000);
    plan = await resumeLeg(plan, 1, d);
    expect(plan.legs[1]?.state).toBe('due');
    plan = await runHopLeg(plan, 1, d);
    await pub.waitForTransactionReceipt({ hash: plan.legs[1]?.txHash as Hex });
    plan = await resumeLeg(plan, 1, d);
    expect(isComplete(plan)).toBe(true);
    const fee0 = (a0 * relA.feeBps) / BPS;
    const fee1 = ((a0 - fee0) * relB.feeBps) / BPS;
    expect(await bal(legB.to)).toBe(a0 - fee0 - fee1);
    expect(await bal(legA.from)).toBe(0n);
    expect(await bal(legB.from)).toBe(0n);
    // Exactly one landed sweep per leg owner.
    const owners = [legA.from, legB.from];
    for (const o of owners) {
      const landed = txLog.filter((t) => t.body.order.owner === o);
      let ok = 0;
      for (const t of landed) if ((await pub.waitForTransactionReceipt({ hash: t.hash })).status === 'success') ok++;
      expect(ok).toBe(1);
    }
  }, 120_000);

  it('the contract rejects tampered, misbound, unauthorized, expired and replayed orders built from a real signed leg', async () => {
    const env = new SimEnv('anvil-negative');
    const s1 = await env.addrs.next();
    const a0 = await payViaRouter(s1.address, 300_000_000n);
    const plan0 = await planHops(planInput(env, s1, a0, { hops: 1 }), { addrs: env.addrs, rng: env.rng, nowMs: () => clockMs });
    const leg = plan0.legs[0] as HopPlan['legs'][number];
    await warpTo(leg.dueAtMs);
    // Capture the signed submission without sending it.
    const captured: SweepSubmission[] = [];
    const base = relayerClient();
    const capture: RelayerClient = {
      quote: (id, req) => base.quote(id, req),
      submit: (_id, body) => {
        captured.push(body);
        return Promise.resolve({ txHash: `0x${'00'.repeat(32)}` });
      },
    };
    await runHopLeg(plan0, 0, deps(env, { relayer: capture }));
    const body = captured[0] as SweepSubmission;
    const sender = privateKeyToAccount((relayers[0] as TestRelayer).hotKey).address;
    const errAbi = [...arts.sweepRelayer.abi, ...arts.token.abi.filter((x) => x.type === 'error')];
    const sim = (b: SweepSubmission): Promise<string | null> => simulateSweepError(pub, sweepRelayer, errAbi, sender, b);
    const tamper = (o: Partial<SweepSubmission['order']>, p: Partial<SweepSubmission['permit']> = {}, sig?: Hex): SweepSubmission => ({
      ...body, order: { ...body.order, ...o }, permit: { ...body.permit, ...p }, signature: sig ?? body.signature,
    });
    const other = getAddress('0x00000000000000000000000000000000000bad01');

    expect(await sim(body)).toBeNull();
    expect(await sim(tamper({ destination: other }))).toBe('InvalidSignature');
    expect(await sim(tamper({ feeTo: other }))).toBe('InvalidSignature');
    expect(await sim(tamper({ fee: (BigInt(body.order.fee) + 1n).toString() }))).toBe('InvalidSignature');
    expect(await sim(tamper({ amount: (BigInt(body.order.amount) - 1n).toString(), }, { value: (BigInt(body.order.amount) - 1n).toString() }))).toBe('InvalidSignature');
    expect(await sim(tamper({ nonce: (BigInt(body.order.nonce) + 1n).toString() }))).toBe('InvalidSignature');
    expect(await sim(tamper({}, { value: (BigInt(body.order.amount) - 1n).toString() }))).toBe('PermitValueTooLow');
    // A permit that does not verify is ignored by the contract; with no allowance the transfer reverts.
    expect(await sim(tamper({}, { s: `0x${'22'.repeat(32)}` }))).toBe('ERC20InsufficientAllowance');

    // Unauthorized signer: the same order signed by another key.
    const intruder = await env.addrs.next();
    const wrong = privateKeyToAccount(keyHex(must(env.keys[intruder.index])));
    const o = body.order;
    const msg = { token: o.token, owner: o.owner, destination: o.destination, feeTo: o.feeTo, amount: BigInt(o.amount), fee: BigInt(o.fee), deadline: BigInt(o.deadline), nonce: BigInt(o.nonce) };
    const wrongSig = await wrong.signTypedData({ domain: { name: 'GhostPaySweepRelayer', version: '1', chainId: CHAIN_ID, verifyingContract: sweepRelayer }, types: SWEEP_TYPES, primaryType: 'Sweep', message: msg });
    expect(await sim(tamper({}, {}, wrongSig))).toBe('InvalidSignature');
    // Chain binding: the owner's own key over a different chain id or verifying contract.
    const ownerAcct = privateKeyToAccount(keyHex(must(env.keys[s1.index])));
    const otherChainSig = await ownerAcct.signTypedData({ domain: { name: 'GhostPaySweepRelayer', version: '1', chainId: 84532, verifyingContract: sweepRelayer }, types: SWEEP_TYPES, primaryType: 'Sweep', message: msg });
    expect(await sim(tamper({}, {}, otherChainSig))).toBe('InvalidSignature');
    const otherContractSig = await ownerAcct.signTypedData({ domain: { name: 'GhostPaySweepRelayer', version: '1', chainId: CHAIN_ID, verifyingContract: router }, types: SWEEP_TYPES, primaryType: 'Sweep', message: msg });
    expect(await sim(tamper({}, {}, otherContractSig))).toBe('InvalidSignature');
    // Control: the owner's correct signature over the same message verifies.
    const goodSig = await ownerAcct.signTypedData({ domain: { name: 'GhostPaySweepRelayer', version: '1', chainId: CHAIN_ID, verifyingContract: sweepRelayer }, types: SWEEP_TYPES, primaryType: 'Sweep', message: msg });
    expect(await sim(tamper({}, {}, goodSig))).toBeNull();

    // Expiry: past the order deadline the contract refuses it (snapshot so the valid order can still be sent).
    const snap = (await rpc(url, 'evm_snapshot')) as string;
    await warpTo(Number(BigInt(body.order.deadline) + 1n) * 1000);
    expect(await sim(body)).toBe('Expired');
    expect(await rpc(url, 'evm_revert', [snap])).toBe(true);
    clockMs = Number((await pub.getBlock()).timestamp) * 1000;

    // Valid order lands exactly once; the replay reverts on chain.
    const before = await bal(leg.to);
    const h1 = await sendSweep(url, sweepRelayer, arts.sweepRelayer.abi, (relayers[0] as TestRelayer).hotKey, body);
    expect((await pub.waitForTransactionReceipt({ hash: h1 })).status).toBe('success');
    const h2 = await sendSweep(url, sweepRelayer, arts.sweepRelayer.abi, (relayers[1] as TestRelayer).hotKey, body);
    expect((await pub.waitForTransactionReceipt({ hash: h2 })).status).toBe('reverted');
    expect(await bal(leg.to)).toBe(before + BigInt(body.order.amount) - BigInt(body.order.fee));
    expect(await bal(leg.from)).toBe(0n);
  }, 120_000);

  it('refuses before signing: fee above cap, stale quote, declined session, wrong verifying contract never lands', async () => {
    const env = new SimEnv('anvil-refuse');
    const s1 = await env.addrs.next();
    const a0 = await payViaRouter(s1.address, 200_000_000n);
    const plan0 = await planHops(planInput(env, s1, a0, { hops: 1 }), { addrs: env.addrs, rng: env.rng, nowMs: () => clockMs });
    const leg = plan0.legs[0] as HopPlan['legs'][number];
    await warpTo(leg.dueAtMs);
    const rel = relayers.find((r) => r.id === leg.relayerId) as TestRelayer;
    const sent = txLog.length;
    const store: PlanStore = env.store;

    rel.feeBps = 301n;
    await expect(runHopLeg(plan0, 0, deps(env))).rejects.toMatchObject({ code: 'FEE_CAP' });
    rel.feeBps = 50n;
    rel.quoteTtlMs = 0;
    await expect(runHopLeg(plan0, 0, deps(env))).rejects.toMatchObject({ code: 'QUOTE_STALE' });
    rel.quoteTtlMs = 60_000;
    const declined = await runHopLeg(plan0, 0, deps(env, { signWithSession: { authorize: () => Promise.resolve(false) } }));
    expect(declined.legs[0]?.state).toBe('due');
    expect(await store.load(plan0.id)).toBeNull();
    expect(txLog.length).toBe(sent);
    await expect(planHops({ ...planInput(env, s1, a0, { hops: 1 }), chainId: 1 }, { addrs: env.addrs, rng: env.rng, nowMs: () => clockMs })).rejects.toBeInstanceOf(HopError);

    // Orders bound to the wrong verifying contract are rejected on chain and the funds stay put.
    const misbound = await runHopLeg(plan0, 0, deps(env, { sweepRelayer: router }));
    const r = await pub.waitForTransactionReceipt({ hash: misbound.legs[0]?.txHash as Hex });
    expect(r.status).toBe('reverted');
    expect(await bal(leg.from)).toBe(a0);
    const p = await resumeLeg(misbound, 0, deps(env));
    expect(p.legs[0]?.state).toBe('submitted');
  }, 120_000);
});
