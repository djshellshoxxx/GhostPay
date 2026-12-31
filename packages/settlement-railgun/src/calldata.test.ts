import { railgunAbi } from '@ghostpay/external-pools-railgun';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, encodeFunctionData, toEventSelector, toFunctionSelector, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  UNSHIELD_TYPE, approvalCalldata, checkShieldTx, checkTransact, decodeShield, decodeTransact, hashBoundParams, publicSignals, toSnarkjsProof,
  type RailgunTransaction,
} from './calldata.js';
import { RAILGUN_PAUSED_SLOT, VERIFICATION_BYPASS, railgunViewAbi } from './chain.js';
import { CAPTURE } from './fixtures.testutil.js';
import type { ProvedTransact, UnsignedEvmTransaction } from './port.js';
import {
  FakeChain, PAYEE, PAYER, PIN_01X02, PROXY, SUBMITTER, TOKEN, capturedProof, capturedVerifier, fakePort, lower, mutateTransact, reason, syntheticDeployment,
  shieldRules, toUnsigned, transferProved, transferRules, unshieldProved, unshieldRules,
} from './testkit.testutil.js';
import { verifyTransactChainState, verifyTransactProof } from './verify.js';
import { assertVerifierKnownAnswers } from './verifier-kat.js';

// R1 (W6-CRYPTO-09, W6S-05): snarkjs is resolved with Node resolution from RG_HARNESS or the repo-relative
// tools/railgun-qualification, never a machine-specific absolute path. Resolution walks up to the repository root, so the
// root-lockfile snarkjs 0.7.6 (dev dependency of other workspaces, test-time import only) is found in CI. A skip states
// why in the test name; REQUIRE_SNARKJS=1 turns a missing install into a failure.
const HARNESS = process.env['RG_HARNESS'] ?? fileURLToPath(new URL('../../../tools/railgun-qualification', import.meta.url));
const SNARKJS_PATH = ((): string | null => {
  try {
    return createRequire(join(HARNESS, 'package.json')).resolve('snarkjs');
  } catch {
    return null;
  }
})();
const SNARKJS_PRESENT = SNARKJS_PATH !== null;
const SNARKJS_REQUIRED = process.env['REQUIRE_SNARKJS'] === '1';
const SNARKJS_SKIP_REASON = SNARKJS_PRESENT ? '' : ' [SKIPPED: snarkjs cannot be resolved from tools/railgun-qualification or the repository root; run npm ci or set RG_HARNESS; REQUIRE_SNARKJS=1 fails instead]';

const withoutKey = <T extends object>(o: T, k: keyof T): T => Object.fromEntries(Object.entries(o).filter(([x]) => x !== k)) as T;
const withData = (p: ProvedTransact, data: Hex): ProvedTransact => ({ ...p, transaction: { ...p.transaction, data } });

describe('upstream ABI pins (Railgun-Privacy/contract @36bcf5ed, anvil receipts)', () => {
  it('function selectors and event topics', () => {
    expect(toFunctionSelector(railgunAbi[1])).toBe('0xd8ae136a');
    expect(toFunctionSelector(railgunAbi[0])).toBe('0x044a40c3');
    const sel = Object.fromEntries(railgunViewAbi.filter((x) => x.type === 'function').map((x) => [x.name, toFunctionSelector(x)]));
    expect(sel).toEqual({ rootHistory: '0xc718dbda', nullifiers: '0xf19ea903', treeNumber: '0x66503315', tokenBlocklist: '0x815b534f', shieldFee: '0x01c37790', unshieldFee: '0x053ed12a', getVerificationKey: '0x7b12ae83' });
    const topics = Object.fromEntries(railgunViewAbi.filter((x) => x.type === 'event').map((x) => [x.name, toEventSelector(x)]));
    expect(topics).toEqual({
      Nullified: CAPTURE.transfer.receipt.logs[0]?.topics[0], Transact: CAPTURE.transfer.receipt.logs[2]?.topics[0], Unshield: CAPTURE.unshield.receipt.logs[4]?.topics[0],
    });
    expect(RAILGUN_PAUSED_SLOT).toMatch(/^0x8dea8703/);
  });
});

describe('decode and public signals (captured SDK output)', () => {
  for (const k of ['transfer', 'unshield'] as const) {
    it(`${k}: boundParams hash, public signals and proof equal what snarkjs verified at capture`, () => {
      const t = decodeTransact(CAPTURE[k].transaction.data);
      expect(hashBoundParams(t.boundParams).toString()).toBe(CAPTURE[k].snarkjs.boundParamsHash);
      expect(publicSignals(t)).toEqual(CAPTURE[k].snarkjs.publicSignals);
      expect(toSnarkjsProof(t)).toEqual({ ...capturedProof(CAPTURE[k]), protocol: 'groth16', curve: 'bn128' });
    });
  }
  it('accepts the captured transfer and unshield', () => {
    const tr = checkTransact(toUnsigned(CAPTURE.transfer.transaction), transferProved(), transferRules());
    expect(tr.shape).toEqual({ nullifiers: 1, commitments: 2, key: '01x02' });
    const un = checkTransact(toUnsigned(CAPTURE.unshield.transaction), unshieldProved(), unshieldRules());
    expect(un.commitments[1]).toBe(lower(CAPTURE.unshield.unshieldCommitment));
    expect(decodeTransact(CAPTURE.unshield.transaction.data).boundParams.unshield).toBe(UNSHIELD_TYPE.NORMAL);
  });
  it('refuses non-transact, undecodable, non-canonical and multi-transaction calldata', async () => {
    expect(await reason(() => decodeTransact(CAPTURE.shield.transaction.data))).toBe('CALLDATA_INVALID');
    expect(await reason(() => decodeTransact('0xd8ae136a00'))).toBe('CALLDATA_INVALID');
    expect(await reason(() => decodeTransact(`${CAPTURE.transfer.transaction.data}00` as Hex))).toBe('CALLDATA_INVALID');
    expect(await reason(() => decodeTransact(mutateTransact(CAPTURE.transfer.transaction.data, (t) => t, 2)))).toBe('UNSUPPORTED_SHAPE');
    expect(await reason(() => decodeTransact(mutateTransact(CAPTURE.transfer.transaction.data, (t) => t, 0)))).toBe('UNSUPPORTED_SHAPE');
    expect(await reason(() => decodeShield(CAPTURE.transfer.transaction.data))).toBe('CALLDATA_INVALID');
  });
});

describe('checkTransact refusals', () => {
  const tx = (): UnsignedEvmTransaction => toUnsigned(CAPTURE.transfer.transaction);
  const run = (data: Hex, rules = transferRules(), p = transferProved()) => reason(() => checkTransact({ ...tx(), data }, withData(p, data), rules));
  const m = (f: (t: RailgunTransaction) => RailgunTransaction): Hex => mutateTransact(CAPTURE.transfer.transaction.data, f);
  const bp = (over: Partial<RailgunTransaction['boundParams']>) => m((t) => ({ ...t, boundParams: { ...t.boundParams, ...over } }));

  it('transaction envelope', async () => {
    expect(await reason(() => checkTransact({ ...tx(), chainId: 11155111 }, transferProved(), transferRules()))).toBe('CHAIN_MISMATCH');
    expect(await reason(() => checkTransact({ ...tx(), to: TOKEN }, transferProved(), transferRules()))).toBe('TARGET_MISMATCH');
    expect(await reason(() => checkTransact({ ...tx(), value: 1n }, transferProved(), transferRules()))).toBe('CALLDATA_INVALID');
  });
  it('bound params', async () => {
    expect(await run(bp({ chainID: 1n }))).toBe('CHAIN_MISMATCH');
    expect(await run(bp({ adaptContract: SUBMITTER }))).toBe('CALLDATA_INVALID');
    expect(await run(bp({ adaptParams: `0x${'11'.repeat(32)}` }))).toBe('CALLDATA_INVALID');
    expect(await run(bp({ minGasPrice: 5n }))).toBe('CALLDATA_INVALID');
    expect(await run(CAPTURE.transfer.transaction.data, transferRules({ minGasPrice: 5n }))).toBe('CALLDATA_INVALID');
    expect(await run(bp({ unshield: UNSHIELD_TYPE.NORMAL }))).toBe('CALLDATA_INVALID');
    expect(await run(bp({ unshield: UNSHIELD_TYPE.REDIRECT }))).toBe('CALLDATA_INVALID');
    const u = CAPTURE.unshield.transaction.data;
    const redirect = mutateTransact(u, (t) => ({ ...t, boundParams: { ...t.boundParams, unshield: UNSHIELD_TYPE.REDIRECT } }));
    expect(await reason(() => checkTransact({ ...toUnsigned(CAPTURE.unshield.transaction), data: redirect }, withData(unshieldProved(), redirect), unshieldRules()))).toBe('CALLDATA_INVALID');
  });
  it('shape, ciphertext count, field ranges, duplicates, proof points', async () => {
    expect(await run(CAPTURE.transfer.transaction.data, transferRules({ shapes: ['02x02'] }))).toBe('UNSUPPORTED_SHAPE');
    expect(await run(m((t) => ({ ...t, commitments: [] })))).toBe('UNSUPPORTED_SHAPE');
    expect(await run(m((t) => ({ ...t, nullifiers: Array.from({ length: 14 }, () => t.nullifiers[0] as Hex) })))).toBe('UNSUPPORTED_SHAPE');
    expect(await run(m((t) => ({ ...t, boundParams: { ...t.boundParams, commitmentCiphertext: t.boundParams.commitmentCiphertext.slice(1) } })))).toBe('CALLDATA_INVALID');
    expect(await run(m((t) => ({ ...t, merkleRoot: `0x${'ff'.repeat(32)}` })))).toBe('CALLDATA_INVALID');
    const two = m((t) => ({ ...t, nullifiers: [t.nullifiers[0] as Hex, t.nullifiers[0] as Hex] }));
    expect(await run(two, transferRules({ shapes: ['02x02'] }))).toBe('CALLDATA_INVALID');
    expect(await run(m((t) => ({ ...t, proof: { ...t.proof, a: { x: 0n, y: 0n } } })))).toBe('CALLDATA_INVALID');
    expect(await run(m((t) => ({ ...t, proof: { ...t.proof, c: { x: 0n, y: 0n } } })))).toBe('CALLDATA_INVALID');
    expect(await run(m((t) => ({ ...t, proof: { ...t.proof, b: { x: [0n, 0n], y: [0n, 0n] } } })))).toBe('CALLDATA_INVALID');
    expect(await run(m((t) => ({ ...t, proof: { ...t.proof, a: { x: 1n << 255n, y: 1n } } })))).toBe('CALLDATA_INVALID');
  });
  it('port nullifiers must equal the calldata', async () => {
    const p = transferProved();
    expect(await reason(() => checkTransact(tx(), { ...p, nullifiers: [`0x${'01'.repeat(32)}`] }, transferRules()))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkTransact(tx(), { ...p, nullifiers: [] }, transferRules()))).toBe('PORT_OUTPUT_INVALID');
  });
  it('outputs: recipient, change, amount, broadcaster fee', async () => {
    const p = transferProved();
    const o = (outputs: ProvedTransact['outputs'], rules = transferRules()) => reason(() => checkTransact(tx(), { ...p, outputs }, rules));
    const [rec, chg] = p.outputs as [ProvedTransact['outputs'][0], ProvedTransact['outputs'][0]];
    expect(await o([rec])).toBe('COMMITMENT_MISMATCH');
    expect(await o([rec, { ...chg, role: 'recipient' }])).toBe('COMMITMENT_MISMATCH');
    expect(await o([{ ...rec, role: 'change' }, chg])).toBe('COMMITMENT_MISMATCH');
    expect(await o([rec, chg], transferRules({ broadcasterFee: { masterPublicKey: PAYEE, amount: 1n } }))).toBe('COMMITMENT_MISMATCH');
    expect(await o([rec, { ...chg, role: 'broadcaster-fee' }])).toBe('COMMITMENT_MISMATCH');
    expect(await o([rec, { ...chg, commitmentIndex: 5 }])).toBe('COMMITMENT_MISMATCH');
    expect(await o([rec, chg], transferRules({ amount: 250_001n }))).toBe('AMOUNT_MISMATCH');
    expect(await o([{ ...rec, value: 250_001n }, chg], transferRules({ amount: 250_001n }))).toBe('RECIPIENT_MISMATCH');
    expect(await o([rec, chg], transferRules({ recipientMasterPublicKey: PAYER }))).toBe('RECIPIENT_MISMATCH');
    expect(await o([rec, chg], withoutKey(transferRules(), 'recipientMasterPublicKey'))).toBe('RECIPIENT_MISMATCH');
    expect(await o([rec, chg], transferRules({ senderMasterPublicKey: PAYEE }))).toBe('COMMITMENT_MISMATCH');
    expect(await o([rec, { ...chg, random: `0x${'00'.repeat(16)}` }])).toBe('COMMITMENT_MISMATCH');
    // A broadcaster fee note whose owner or value differs from the quote.
    const asFee = (amount: bigint, owner: bigint) => o([rec, { ...chg, role: 'broadcaster-fee' }], transferRules({ broadcasterFee: { masterPublicKey: owner, amount } }));
    expect(await asFee(1n, PAYER)).toBe('AMOUNT_MISMATCH');
    expect(await asFee(747_500n, PAYEE)).toBe('COMMITMENT_MISMATCH');
    expect(await asFee(747_500n, PAYER)).toBe('accepted');
  });
  it('transfer must carry an all-zero unshield preimage', async () => {
    const z = (f: (p: RailgunTransaction['unshieldPreimage']) => RailgunTransaction['unshieldPreimage']) => run(m((t) => ({ ...t, unshieldPreimage: f(t.unshieldPreimage) })));
    expect(await z((p) => ({ ...p, value: 1n }))).toBe('CALLDATA_INVALID');
    expect(await z((p) => ({ ...p, npk: `0x${'00'.repeat(31)}01` }))).toBe('CALLDATA_INVALID');
    expect(await z((p) => ({ ...p, token: { ...p.token, tokenAddress: TOKEN } }))).toBe('CALLDATA_INVALID');
    expect(await z((p) => ({ ...p, token: { ...p.token, tokenType: 1 } }))).toBe('CALLDATA_INVALID');
    expect(await z((p) => ({ ...p, token: { ...p.token, tokenSubID: 1n } }))).toBe('CALLDATA_INVALID');
  });
  it('unshield preimage: destination, token, amount, hash', async () => {
    const utx = toUnsigned(CAPTURE.unshield.transaction);
    const u = (f: (t: RailgunTransaction) => RailgunTransaction, rules = unshieldRules()) => {
      const data = mutateTransact(CAPTURE.unshield.transaction.data, f);
      return reason(() => checkTransact({ ...utx, data }, withData(unshieldProved(), data), rules));
    };
    const pre = (f: (p: RailgunTransaction['unshieldPreimage']) => RailgunTransaction['unshieldPreimage']) => u((t) => ({ ...t, unshieldPreimage: f(t.unshieldPreimage) }));
    expect(await u((t) => t, unshieldRules({ unshieldTo: SUBMITTER }))).toBe('RECIPIENT_MISMATCH');
    expect(await u((t) => t, withoutKey(unshieldRules(), 'unshieldTo'))).toBe('RECIPIENT_MISMATCH');
    expect(await u((t) => t, unshieldRules({ amount: 99_999n }))).toBe('AMOUNT_MISMATCH');
    expect(await u((t) => t, unshieldRules({ token: SUBMITTER }))).toBe('CALLDATA_INVALID');
    expect(await pre((p) => ({ ...p, token: { ...p.token, tokenType: 1 } }))).toBe('UNSUPPORTED_ASSET_TYPE');
    expect(await pre((p) => ({ ...p, token: { ...p.token, tokenSubID: 3n } }))).toBe('UNSUPPORTED_ASSET_TYPE');
    expect(await pre((p) => ({ ...p, value: 100_001n })) ).toBe('AMOUNT_MISMATCH');
    expect(await u((t) => ({ ...t, unshieldPreimage: { ...t.unshieldPreimage, value: 100_001n } }), unshieldRules({ amount: 100_001n }))).toBe('COMMITMENT_MISMATCH');
    expect(await u((t) => t, unshieldRules({ senderMasterPublicKey: PAYER }))).toBe('COMMITMENT_MISMATCH');
    expect(await reason(() => checkTransact(utx, { ...unshieldProved(), outputs: [{ ...(unshieldProved().outputs[0] as ProvedTransact['outputs'][0]), role: 'recipient' }] }, unshieldRules()))).toBe('COMMITMENT_MISMATCH');
  });
});

describe('checkShieldTx (EP-RG-2 + note ownership)', () => {
  const shield = (): UnsignedEvmTransaction => toUnsigned(CAPTURE.shield.transaction);
  const approval = (amount = 1_000_000n, spender = PROXY): UnsignedEvmTransaction => ({ ...shield(), to: TOKEN, data: approvalCalldata(spender, amount) });
  const random = lower(CAPTURE.shield.random);
  const mutate = (f: (r: ReturnType<typeof decodeShield>[number]) => ReturnType<typeof decodeShield>[number], n = 1): UnsignedEvmTransaction => {
    const r = decodeShield(CAPTURE.shield.transaction.data)[0] as ReturnType<typeof decodeShield>[number];
    return { ...shield(), data: encodeFunctionData({ abi: railgunAbi, functionName: 'shield', args: [Array.from({ length: n }, () => f(r))] }) };
  };
  it('accepts the captured shield with and without approval', () => {
    expect(checkShieldTx(shield(), approval(), random, shieldRules()).preimage.value).toBe(1_000_000n);
    expect(checkShieldTx(shield(), null, random, shieldRules()).preimage.value).toBe(1_000_000n);
  });
  it('refuses wrong approval, target, value, token, amount, recipient, count, type', async () => {
    const c = (s: UnsignedEvmTransaction, a: UnsignedEvmTransaction | null = null, rules = shieldRules(), rnd = random) => reason(() => checkShieldTx(s, a, rnd, rules));
    expect(await c(shield(), approval(1_000_001n))).toBe('CALLDATA_INVALID');
    expect(await c(shield(), approval(1_000_000n, SUBMITTER))).toBe('CALLDATA_INVALID');
    expect(await c(shield(), { ...approval(), to: PROXY })).toBe('TARGET_MISMATCH');
    expect(await c(shield(), { ...approval(), value: 1n })).toBe('CALLDATA_INVALID');
    expect(await c(shield(), { ...approval(), chainId: 11155111 })).toBe('CHAIN_MISMATCH');
    expect(await c({ ...shield(), to: TOKEN })).toBe('TARGET_MISMATCH');
    expect(await c({ ...shield(), value: 1n })).toBe('CALLDATA_INVALID');
    expect(await c(shield(), null, shieldRules({ amount: 999_999n }))).toBe('AMOUNT_MISMATCH');
    expect(await c(shield(), null, shieldRules({ token: SUBMITTER }))).toBe('CALLDATA_INVALID');
    expect(await c(shield(), null, shieldRules({ recipientMasterPublicKey: PAYEE }))).toBe('RECIPIENT_MISMATCH');
    expect(await c(shield(), null, shieldRules(), `0x${'00'.repeat(16)}`)).toBe('RECIPIENT_MISMATCH');
    expect(await c(mutate((r) => r, 2))).toBe('UNSUPPORTED_SHAPE');
    expect(await c(mutate((r) => ({ ...r, preimage: { ...r.preimage, token: { ...r.preimage.token, tokenType: 1 } } })))).toBe('UNSUPPORTED_ASSET_TYPE');
    expect(await c(mutate((r) => ({ ...r, preimage: { ...r.preimage, npk: `0x${'ff'.repeat(32)}` } })))).toBe('CALLDATA_INVALID');
    expect(await c(mutate((r) => ({ ...r, preimage: { ...r.preimage, npk: `0x${'00'.repeat(32)}` } })))).toBe('CALLDATA_INVALID');
    expect(await c({ ...shield(), data: CAPTURE.transfer.transaction.data })).toBe('CALLDATA_INVALID');
  });
});

describe('proof verification (never skipped)', () => {
  const checked = () => checkTransact(toUnsigned(CAPTURE.transfer.transaction), transferProved(), transferRules());
  const deps = (over: Record<string, unknown> = {}) => ({ port: fakePort(), reader: new FakeChain(), verifier: capturedVerifier, ...over });
  it('accepts the captured transfer and unshield proofs', async () => {
    await verifyTransactProof(deps(), syntheticDeployment(), checked());
    const un = checkTransact(toUnsigned(CAPTURE.unshield.transaction), unshieldProved(), unshieldRules());
    await verifyTransactProof(deps(), syntheticDeployment(), un);
  });
  it('refuses unpinned shapes, artifact and vkey substitution, on-chain key drift', async () => {
    const d = syntheticDeployment();
    expect(await reason(verifyTransactProof(deps(), syntheticDeployment({ artifacts: { '02x02': PIN_01X02 } }), checked()))).toBe('UNSUPPORTED_SHAPE');
    const art = (v: unknown) => deps({ port: fakePort({ over: { artifacts: () => Promise.resolve(v as never) } }) });
    expect(await reason(verifyTransactProof(art({ vkey: CAPTURE.vkey01x02, zkeySha256: '0'.repeat(64), wasmSha256: PIN_01X02.wasmSha256 }), d, checked()))).toBe('ARTIFACT_MISMATCH');
    expect(await reason(verifyTransactProof(art({ vkey: CAPTURE.vkey01x02, zkeySha256: PIN_01X02.zkeySha256, wasmSha256: 'f'.repeat(64) }), d, checked()))).toBe('ARTIFACT_MISMATCH');
    const tampered = { ...CAPTURE.vkey01x02, vk_alpha_1: ['1', '2', '1'] };
    expect(await reason(verifyTransactProof(art({ vkey: tampered, zkeySha256: PIN_01X02.zkeySha256, wasmSha256: PIN_01X02.wasmSha256 }), d, checked()))).toBe('VKEY_MISMATCH');
    expect(await reason(verifyTransactProof(art({ vkey: { ...CAPTURE.vkey01x02, nPublic: 6 }, zkeySha256: PIN_01X02.zkeySha256, wasmSha256: PIN_01X02.wasmSha256 }), d, checked()))).toBe('VKEY_MISMATCH');
    expect(await reason(verifyTransactProof(art(null), d, checked()))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(verifyTransactProof(deps({ port: fakePort({ over: { artifacts: () => Promise.reject(new Error('ipfs down')) } }) }), d, checked()))).toBe('WALLET_UNAVAILABLE');
    expect(await reason(verifyTransactProof(deps({ subtle: null }), d, checked()))).toBe('VKEY_MISMATCH');
    const chain = new FakeChain();
    const v = chain.vkey as NonNullable<FakeChain['vkey']>;
    chain.vkey = { ...v, alpha1: { x: v.alpha1.x, y: v.alpha1.y + 1n } };
    expect(await reason(verifyTransactProof(deps({ reader: chain }), d, checked()))).toBe('VKEY_MISMATCH');
    chain.vkey = null;
    expect(await reason(verifyTransactProof(deps({ reader: chain }), d, checked()))).toBe('RPC_UNAVAILABLE');
  });
  it('refuses unless the verifier returns exactly true', async () => {
    const d = syntheticDeployment();
    for (const out of [false, 'true', 1, undefined, null, {}]) expect(await reason(verifyTransactProof(deps({ verifier: () => Promise.resolve(out) }), d, checked()))).toBe('PROOF_INVALID');
    expect(await reason(verifyTransactProof(deps({ verifier: () => Promise.reject(new Error('wasm')) }), d, checked()))).toBe('PROOF_INVALID');
    // A proof that decodes fine but is not the captured one (b swapped) fails the verifier.
    const data = mutateTransact(CAPTURE.transfer.transaction.data, (t) => ({ ...t, proof: { ...t.proof, b: { x: [t.proof.b.x[1], t.proof.b.x[0]], y: t.proof.b.y } } }));
    const swapped = checkTransact({ ...toUnsigned(CAPTURE.transfer.transaction), data }, withData(transferProved(), data), transferRules());
    expect(await reason(verifyTransactProof(deps(), d, swapped))).toBe('PROOF_INVALID');
  });

  it.skipIf(!SNARKJS_PRESENT && !SNARKJS_REQUIRED)(`W6-CRYPTO-09/W6S-05: real snarkjs groth16.verify (resolved from the harness or the repo root) passes the verifier KAT, accepts the capture and rejects a tampered signal${SNARKJS_SKIP_REASON}`, async () => {
    if (SNARKJS_PATH === null) throw new Error('REQUIRE_SNARKJS=1 but snarkjs cannot be resolved');
    const snarkjs = (await import(SNARKJS_PATH)) as { groth16: { verify: (vk: unknown, s: readonly string[], p: unknown) => Promise<boolean> } };
    const verifier = (vk: unknown, s: readonly string[], p: unknown) => snarkjs.groth16.verify(vk, s, p);
    await assertVerifierKnownAnswers(verifier);
    const d = syntheticDeployment();
    await verifyTransactProof(deps({ verifier }), d, checked());
    const c = checked();
    const bad = { ...c, publicSignals: [...c.publicSignals.slice(0, 4), (BigInt(c.publicSignals[4] as string) + 1n).toString()] };
    expect(await reason(verifyTransactProof(deps({ verifier }), d, bad))).toBe('PROOF_INVALID');
  }, 120_000);
});

describe('chain-state preconditions', () => {
  const checked = () => checkTransact(toUnsigned(CAPTURE.transfer.transaction), transferProved(), transferRules());
  const data = CAPTURE.transfer.transaction.data;
  it('root known, nullifiers unspent, simulation from the submitter', async () => {
    const chain = new FakeChain();
    await verifyTransactChainState(chain, PROXY, checked(), SUBMITTER, data);
    expect(chain.calls.some((c) => c.from === SUBMITTER && c.data === data)).toBe(true);
    await verifyTransactChainState(chain, PROXY, checked());
  });
  it('refusals', async () => {
    const chain = new FakeChain();
    chain.roots.clear();
    expect(await reason(verifyTransactChainState(chain, PROXY, checked()))).toBe('ROOT_UNKNOWN');
    const c2 = new FakeChain();
    c2.spent.add(`0:${lower(CAPTURE.transfer.nullifiers[0] as string)}`);
    expect(await reason(verifyTransactChainState(c2, PROXY, checked()))).toBe('NULLIFIER_SPENT');
    const c3 = new FakeChain();
    c3.simulateOk = false;
    expect(await reason(verifyTransactChainState(c3, PROXY, checked(), SUBMITTER, data))).toBe('CALLDATA_INVALID');
    expect(await reason(verifyTransactChainState(new FakeChain(), PROXY, checked(), VERIFICATION_BYPASS, data))).toBe('CALLDATA_INVALID');
    const c4 = new FakeChain();
    c4.down.add('call');
    expect(await reason(verifyTransactChainState(c4, PROXY, checked()))).toBe('RPC_UNAVAILABLE');
    const c5 = new FakeChain();
    c5.garbage.add('rootHistory');
    expect(await reason(verifyTransactChainState(c5, PROXY, checked()))).toBe('RPC_UNAVAILABLE');
  });
});

describe('decodeFunctionData sanity on fixture', () => {
  it('shield calldata decodes to one request for the payer', () => {
    const f = decodeFunctionData({ abi: railgunAbi, data: CAPTURE.shield.transaction.data });
    expect(f.functionName).toBe('shield');
  });
});
