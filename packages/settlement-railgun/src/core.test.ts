import { readFileSync } from 'node:fs';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  OFFICIAL_V2_ARTIFACTS, canonicalVkeyDigest, canonicalVkeyEncoding, normalizeVkey, officialArtifactPins, vkeyEqualsOnChain, type OnChainVerifyingKey,
} from './artifacts.js';
import { readAllowance, readReceipt, readTreeNumber, rpc, simulate } from './chain.js';
import { BUILTIN_DEPLOYMENTS, SEPOLIA_CANDIDATE, deploymentFor, validateDeployment, verifyDeployment } from './deployment.js';
import { RAILGUN_ERROR_MAP, RAILGUN_ERROR_REASONS, RailgunSettlementError, isRailgunError } from './errors.js';
import { CAPTURE } from './fixtures.testutil.js';
import {
  checkArtifacts, checkBalances, checkBroadcasterQuote, checkGas, checkProved, checkReceipt, checkShield, checkStatus, checkUnsignedTx,
} from './port.js';
import { EXIT, FakeChain, reason, IMPL, IMPL_CODE, PIN_01X02, PROXY, PROXY_CODE, TOKEN, onChainVkeyResult, receiptOf, syntheticDeployment, toUnsigned, transferProved } from './testkit.testutil.js';
import { address, hexToBigInt, list, toBytes32, uint } from './util.js';

const EVIDENCE = JSON.parse(readFileSync(new URL('../../../tools/railgun-qualification/sepolia/evidence/sepolia-verification.json', import.meta.url), 'utf8')) as {
  chainId: number; deployment: { proxy: { address: string; runtimeKeccak256: string; implementation: string; viaProxy: { shieldFee: { value: string }; unshieldFee: { value: string } } }; implementation?: { runtimeKeccak256?: string } };
  verifierParity: { shapes: Record<string, { vkeySha256?: string; onchainMatchesIpfs?: boolean }> | { shape: string; vkeySha256: string }[] };
  poi: { sepoliaPoiLaunchBlock: number };
};

describe('artifact pins and canonical vkey digest', () => {
  it('54 official shapes; raw vkey SHA-256 equals the Sepolia evidence', () => {
    expect(Object.keys(OFFICIAL_V2_ARTIFACTS)).toHaveLength(54);
    const shapes = EVIDENCE.verifierParity.shapes;
    const rows = Array.isArray(shapes) ? shapes : Object.entries(shapes).map(([shape, v]) => ({ shape, ...v }));
    const evidence = Object.fromEntries(rows.map((r) => [(r as { shape: string }).shape, (r as { vkeySha256?: string }).vkeySha256]));
    const matched = Object.entries(OFFICIAL_V2_ARTIFACTS).filter(([shape, [, raw]]) => evidence[shape] === raw || evidence[shape.replace(/^0/, '').replace(/x0/, 'x')] === raw);
    expect(matched.length).toBe(54);
  });
  it('the captured (wallet-stored) 01x02 vkey has the pinned canonical digest and equals the on-chain key', async () => {
    const vk = normalizeVkey(CAPTURE.vkey01x02, 5);
    expect(await canonicalVkeyDigest(vk)).toBe(PIN_01X02.vkeyDigest);
    expect(vkeyEqualsOnChain(vk, onChainVkeyResult() as unknown as OnChainVerifyingKey)).toBe(true);
    const on = onChainVkeyResult();
    expect(vkeyEqualsOnChain(vk, { ...on, ic: on.ic.slice(1) })).toBe(false);
    expect(vkeyEqualsOnChain(vk, { ...on, beta2: { x: [on.beta2.x[1], on.beta2.x[0]], y: on.beta2.y } })).toBe(false);
    expect(vkeyEqualsOnChain(vk, { ...on, gamma2: { x: [1n], y: on.gamma2.y } })).toBe(false);
    expect(new TextDecoder().decode(canonicalVkeyEncoding(vk)).startsWith('["railgun.groth16-vkey/v1","groth16","bn128","5"')).toBe(true);
  });
  it('normalizeVkey refuses malformed keys', async () => {
    const vk = CAPTURE.vkey01x02;
    const bad = async (over: Record<string, unknown>, n = 5) => reason(() => normalizeVkey({ ...vk, ...over }, n));
    expect(await bad({}, 6)).toBe('VKEY_MISMATCH');
    expect(await reason(() => normalizeVkey(null, 5))).toBe('VKEY_MISMATCH');
    expect(await bad({ curve: 'bls12381' })).toBe('VKEY_MISMATCH');
    expect(await bad({ IC: (vk['IC'] as unknown[]).slice(1) })).toBe('VKEY_MISMATCH');
    expect(await bad({ vk_alpha_1: ['1', '2', '0'] })).toBe('VKEY_MISMATCH');
    expect(await bad({ vk_alpha_1: ['01', '2', '1'] })).toBe('VKEY_MISMATCH');
    expect(await bad({ vk_alpha_1: [(21888242871839275222246405745257275088696311157297823662689037894645226208583n).toString(), '2', '1'] })).toBe('VKEY_MISMATCH');
    expect(await bad({ vk_beta_2: [['1', '2'], ['3', '4'], ['0', '1']] })).toBe('VKEY_MISMATCH');
    expect(await bad({ vk_beta_2: [['1', '2', '3'], ['3', '4'], ['1', '0']] })).toBe('VKEY_MISMATCH');
    expect(await bad({ vk_gamma_2: [['1'], ['3', '4'], ['1', '0']] })).toBe('VKEY_MISMATCH');
    expect(normalizeVkey({ ...vk, extra: 1 }, 5)).not.toHaveProperty('vk_alphabeta_12');
  });
});

describe('deployments', () => {
  it('Sepolia candidate equals the W1 read-only evidence and is not enabled', () => {
    const p = EVIDENCE.deployment.proxy;
    expect(EVIDENCE.chainId).toBe(11155111);
    expect(SEPOLIA_CANDIDATE).toMatchObject({
      chainId: 11155111, proxy: p.address.toLowerCase(), proxyCodeHash: p.runtimeKeccak256, implementation: p.implementation, status: 'testnet-candidate',
      poiRequired: true, poiLaunchBlock: EVIDENCE.poi.sepoliaPoiLaunchBlock, shieldFeeBpsMax: Number(p.viaProxy.shieldFee.value), unshieldFeeBpsMax: Number(p.viaProxy.unshieldFee.value),
    });
    expect(JSON.stringify(EVIDENCE)).toContain(SEPOLIA_CANDIDATE.implementationCodeHash);
    expect(BUILTIN_DEPLOYMENTS.every((d) => d.status !== 'synthetic' && d.chainId !== 31337)).toBe(true);
    expect(Object.keys(SEPOLIA_CANDIDATE.artifacts)).toHaveLength(54);
  });
  it('validateDeployment rules', async () => {
    const base = { ...syntheticDeployment() } as Record<string, unknown>;
    const v = (over: Record<string, unknown>) => reason(() => validateDeployment({ ...base, ...over }));
    expect(await v({})).toBe('accepted');
    expect(await reason(() => validateDeployment(null))).toBe('DEPLOYMENT_INVALID');
    expect(await v({ status: 'testnet-candidate' })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ status: 'bogus' })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ chainId: 11155111 })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ poiRequired: true })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ poiRequired: undefined })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ id: 'Bad Id' })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ proxy: `0x${'00'.repeat(20)}` })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ implementation: undefined })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ implementation: undefined, implementationCodeHash: undefined })).toBe('accepted');
    expect(await v({ proxyCodeHash: '0xAB' })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ shieldFeeBpsMax: 5001 })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ poiLaunchBlock: -1 })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ poiLaunchBlock: 5 })).toBe('accepted');
    expect(await v({ provenance: [] })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ provenance: [' '] })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ artifacts: {} })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ artifacts: null })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ artifacts: { '14x01': PIN_01X02 } })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ artifacts: { '01x02': { ...PIN_01X02, vkeyDigest: 'md5:x' } } })).toBe('DEPLOYMENT_INVALID');
    expect(await v({ artifacts: { '01x02': { ...PIN_01X02, zkeySha256: 'XYZ' } } })).toBe('DEPLOYMENT_INVALID');
    const sep = { ...SEPOLIA_CANDIDATE } as Record<string, unknown>;
    expect(await reason(() => validateDeployment({ ...sep, implementation: undefined, implementationCodeHash: undefined }))).toBe('DEPLOYMENT_INVALID');
    expect(await reason(() => validateDeployment({ ...sep, artifacts: { '01x02': { ...PIN_01X02, wasmSha256: '0'.repeat(64) } } }))).toBe('DEPLOYMENT_INVALID');
    expect(await reason(() => validateDeployment({ ...sep, status: 'owner-approved' }))).toBe('accepted');
    expect(await reason(() => validateDeployment({ ...sep, chainId: 1 }))).toMatch(/non-railgun:SettlementError/);
    expect(deploymentFor(BUILTIN_DEPLOYMENTS, 11155111).id).toBe('railgun-v2-sepolia-candidate');
    expect(await reason(() => deploymentFor(BUILTIN_DEPLOYMENTS, 31337))).toBe('DEPLOYMENT_NOT_PINNED');
  });
  it('verifyDeployment reads every pin from chain', async () => {
    const d = syntheticDeployment();
    const c = new FakeChain();
    // R2 (docs item 2): the check also returns the head block read just before the fee reads.
    expect(await verifyDeployment(c, d)).toEqual({ chainId: 31337, blockNumber: 1000n, feeFromBlock: 1000n, shieldFeeBps: 25, unshieldFeeBps: 25 });
    const noImpl = syntheticDeployment({ implementation: undefined, implementationCodeHash: undefined });
    expect(await reason(verifyDeployment(c, noImpl))).toBe('IMPLEMENTATION_CHANGED');
    const c2 = new FakeChain();
    c2.storage.clear();
    await verifyDeployment(c2, noImpl);
    c2.storage.set(`${PROXY}:0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc`, `0x${'ff'.repeat(32)}`);
    expect(await reason(verifyDeployment(c2, noImpl))).toBe('IMPLEMENTATION_CHANGED');
    const c3 = new FakeChain();
    c3.code.set(PROXY, '0x');
    expect(await reason(verifyDeployment(c3, d))).toBe('CODE_HASH_MISMATCH');
    c3.code.set(PROXY, PROXY_CODE);
    c3.code.delete(IMPL);
    expect(await reason(verifyDeployment(c3, d))).toBe('CODE_HASH_MISMATCH');
    const c4 = new FakeChain();
    c4.block = -1n;
    expect(await reason(verifyDeployment(c4, d))).toBe('RPC_UNAVAILABLE');
    const c5 = new FakeChain();
    c5.down.add('getStorageAt');
    expect(await reason(verifyDeployment(c5, d))).toBe('RPC_UNAVAILABLE');
    const c6 = new FakeChain();
    c6.garbage.add('shieldFee');
    expect(await reason(verifyDeployment(c6, d))).toBe('RPC_UNAVAILABLE');
    expect(keccak256(IMPL_CODE)).toBe(d.implementationCodeHash);
  });
});

describe('chain helpers', () => {
  it('reads, simulation and receipts', async () => {
    const c = new FakeChain();
    expect(await readTreeNumber(c, PROXY)).toBe(0n);
    c.allowance = 7n;
    expect(await readAllowance(c, TOKEN, EXIT, PROXY)).toBe(7n);
    c.garbage.add('allowance');
    expect(await reason(readAllowance(c, TOKEN, EXIT, PROXY))).toBe('RPC_UNAVAILABLE');
    expect(await simulate(c, PROXY, CAPTURE.transfer.transaction.data, EXIT)).toBe(true);
    expect(await readReceipt(c, `0x${'00'.repeat(32)}`)).toBeNull();
    c.receipts.set(`0x${'aa'.repeat(32)}`, { status: 'success' });
    expect(await reason(readReceipt(c, `0x${'aa'.repeat(32)}`))).toBe('RECEIPT_INVALID');
    expect(await reason(rpc(() => Promise.reject(new RailgunSettlementError('SYNC_FAILED', 'x'))))).toBe('SYNC_FAILED');
    const c2 = new FakeChain();
    c2.vkey = { ...onChainVkeyResult() };
    c2.garbage.add('getVerificationKey');
  });
});

describe('port output validation (untrusted)', () => {
  const tx = toUnsigned(CAPTURE.transfer.transaction);
  it('transactions, status, balances, gas', async () => {
    expect(checkUnsignedTx(tx, 31337).to).toBe(PROXY);
    for (const over of [{ chainId: 1 }, { gasLimit: 0n }, { gasLimit: 30_000_001n }, { maxFeePerGas: -1n }, { maxPriorityFeePerGas: tx.maxFeePerGas + 1n }, { to: 'x' }, { data: '0x1' }, { data: 'zz' }, { value: 1 }]) {
      expect(await reason(() => checkUnsignedTx({ ...tx, ...over }, 31337))).toMatch(/PORT_OUTPUT_INVALID/);
    }
    expect(await reason(() => checkUnsignedTx(null, 31337))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkStatus({ ready: true, chainId: 1.5, proxy: PROXY, poiRequired: false }))).toBe('PORT_OUTPUT_INVALID');
    const b = { Spendable: 1n, ShieldPending: 0n, ProofSubmitted: 0n, MissingInternalPOI: 0n, MissingExternalPOI: 0n, ShieldBlocked: 0n, Spent: 0n };
    expect(checkBalances(b).Spendable).toBe(1n);
    expect(await reason(() => checkBalances({ ...b, Extra: 1n }))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkBalances({ ...b, Spendable: 1 }))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkBalances(null))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkGas(null))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkGas({ gasLimit: 0n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n }))).toBe('PORT_OUTPUT_INVALID');
  });
  it('shield, proved, artifacts, broadcaster quote, receipts', async () => {
    expect(await reason(() => checkShield(null, 31337))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkShield({ approval: null, shield: tx, random: '0x12' }, 31337))).toBe('PORT_OUTPUT_INVALID');
    const p = transferProved();
    expect(checkProved(p, 31337).outputs).toHaveLength(2);
    expect(await reason(() => checkProved(null, 31337))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkProved({ ...p, outputs: [p.outputs[0], p.outputs[0]] }, 31337))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkProved({ ...p, outputs: [{ ...p.outputs[0], role: 'thief' }] }, 31337))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkProved({ ...p, outputs: [{ ...p.outputs[0], commitmentIndex: -1 }] }, 31337))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkProved({ ...p, nullifiers: ['0x12'] }, 31337))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkProved({ ...p, nullifiers: new Array(14).fill(p.nullifiers[0]) }, 31337))).toBe('PORT_OUTPUT_INVALID');
    // eslint-disable-next-line no-sparse-arrays
    expect(await reason(() => checkProved({ ...p, nullifiers: [, p.nullifiers[0]] }, 31337))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkArtifacts(null))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkArtifacts({ vkey: {}, zkeySha256: 'AB', wasmSha256: 'x' }))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => checkBroadcasterQuote({ railgunAddress: 1 }))).toBe('PORT_OUTPUT_INVALID');
    const rc = receiptOf(CAPTURE.transfer);
    expect(checkReceipt(rc)?.logs).toHaveLength(3);
    for (const bad of [{ ...rc, status: 1 }, { ...rc, blockNumber: 1 }, { ...rc, logs: [null] }, { ...rc, logs: [{ ...rc.logs[0], topics: ['0x1'] }] }, { ...rc, logs: [{ ...rc.logs[0], data: '0xz' }] }, { ...rc, transactionHash: '0x1' }, { ...rc, to: 'nope' }]) {
      expect(await reason(() => checkReceipt(bad))).toBe('RECEIPT_INVALID');
    }
    expect(checkReceipt({ ...rc, to: null })?.to).toBeNull();
  });
});

describe('errors and util', () => {
  it('every reason maps to a settlement code; unknown reasons fall back', () => {
    expect(RAILGUN_ERROR_REASONS.length).toBe(Object.keys(RAILGUN_ERROR_MAP).length);
    const e = new RailgunSettlementError('nope' as never, 'x');
    expect([e.reason, e.code, isRailgunError(e), isRailgunError(new Error('x'))]).toEqual(['PORT_OUTPUT_INVALID', 'INVALID_INPUT', true, false]);
  });
  it('helpers', async () => {
    expect(await reason(() => list([1, 2, 3], 2, 'PORT_OUTPUT_INVALID', 'x'))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => hexToBigInt('0x1', 1, 'PORT_OUTPUT_INVALID', 'x'))).toBe('PORT_OUTPUT_INVALID');
    expect(await reason(() => address('0x1', 'ADDRESS_INVALID', 'x'))).toBe('ADDRESS_INVALID');
    expect(await reason(() => uint(5n, 5n, 'PORT_OUTPUT_INVALID', 'x'))).toBe('PORT_OUTPUT_INVALID');
    expect(uint(4n, 5n, 'PORT_OUTPUT_INVALID', 'x')).toBe(4n);
    expect(toBytes32(BigInt(IMPL))).toBe(CAPTURE.deployment.implementationSlotRaw.toLowerCase());
    expect(officialArtifactPins()['01x02']).toEqual(PIN_01X02);
  });
});
