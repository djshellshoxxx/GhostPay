// Qualification only. This does not validate signatures or enable settlement.
// The pinned encrypt route's output contract is narrower than the SDK's generic
// InputProof parser, whose trailing bytes are an intentional extraData field.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createZamaSdkPort } from '../../dist/backends/zama-sdk.js';
import { ZamaBackend } from '../../dist/backends/zama.js';
import { CT1_MANIFEST } from '../../dist/manifest.js';

const require = createRequire(import.meta.url);
const engineRoot = dirname(require.resolve('@fhevm/sdk/package.json'));
const inputProofApi = await import(pathToFileURL(join(engineRoot, '_esm/core/coprocessor/InputProof-p.js')).href);
const handleApi = await import(pathToFileURL(join(engineRoot, '_esm/core/handle/FhevmHandle.js')).href);
const ROUTER = `0x${'11'.repeat(20)}`;
const USER = `0x${'22'.repeat(20)}`;
const TOKEN = `0x${'33'.repeat(20)}`;
const VALUE = 7n;
const ERROR_SENTINEL = 'synthetic-boundary-error-must-not-escape';
const HEX_BYTES = /^0x(?:[0-9a-fA-F]{2})*$/;
const PINNED = {
  ...CT1_MANIFEST,
  chains: Object.fromEntries(Object.entries(CT1_MANIFEST.chains).map(([key, value]) => [
    key, { ...value, ghostpay: { router: ROUTER, tokens: [TOKEN] } },
  ])),
};

export const ATTESTED_FUZZ_SEED = 0x888371;
export const ATTESTED_FUZZ_CASES = 128;

/** Independent structural oracle for this exact one-euint64 encrypt route. */
export function inspectPinnedEncryptOutput(output, { runtime, chainId, value = VALUE }) {
  const bad = (reason) => ({ valid: false, reason });
  if (runtime !== 'node' && runtime !== 'web' && runtime !== 'cleartext') return bad('runtime');
  if (!output || typeof output !== 'object') return bad('result-object');
  if (!Array.isArray(output.encryptedValues) || output.encryptedValues.length !== 1) return bad('one-handle');
  const handle = output.encryptedValues[0];
  if (typeof handle !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(handle)) return bad('handle-bytes');
  const bytes = Buffer.from(handle.slice(2), 'hex');
  if (bytes.every((byte) => byte === 0)) return bad('zero-handle');
  if (bytes[21] !== 0) return bad('handle-index');
  if (bytes.readBigUInt64BE(22) !== BigInt(chainId)) return bad('handle-chain');
  if (bytes[30] !== 5) return bad('handle-type');
  if (bytes[31] !== 0) return bad('handle-version');
  const proof = output.inputProof;
  if (typeof proof !== 'string' || !HEX_BYTES.test(proof)) return bad('proof-hex');
  const proofBytes = Buffer.from(proof.slice(2), 'hex');
  if (proofBytes.length < 2) return bad('proof-header');
  if (proofBytes[0] !== 1) return bad('proof-handle-count');
  if (proofBytes[1] === 0) return bad('proof-signature-count');
  const signaturesEnd = 2 + 32 + 65 * proofBytes[1];
  const extraBytes = runtime === 'cleartext' ? 33 : 1;
  if (proofBytes.length !== signaturesEnd + extraBytes) return bad('proof-route-length');
  if (!proofBytes.subarray(2, 34).equals(bytes)) return bad('proof-handle-binding');
  if (proofBytes.at(-1) !== 0) return bad('proof-route-extra-data');
  if (runtime === 'cleartext') {
    if (chainId !== 31337) return bad('cleartext-chain');
    if (typeof value !== 'bigint' || value < 0n || value >= 1n << 64n) return bad('cleartext-value');
    const encodedValue = Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
    if (!proofBytes.subarray(signaturesEnd, signaturesEnd + 32).equals(encodedValue)) return bad('cleartext-value');
  }
  return { valid: true, reason: null };
}

/** SDK-built serialization fixture. Signatures are synthetic, not authenticated. */
export function makeAttestedFixture({ runtime = 'node', signatures = 1, value = VALUE } = {}) {
  const chainId = runtime === 'cleartext' ? 31337 : 11155111;
  const handle = handleApi.buildHandle({
    hash21: `0x${'41'.repeat(21)}`, chainId: BigInt(chainId), fheTypeId: 5, index: 0,
  }).bytes32Hex;
  const extraData = runtime === 'cleartext' ? `0x${value.toString(16).padStart(64, '0')}00` : '0x00';
  const proof = inputProofApi.createUnverifiedInputProofFromComponents({
    inputHandleBytes32HexArray: [handle],
    coprocessorEip712Signatures: Array.from({ length: signatures }, (_, i) => `0x${(80 + i).toString(16).repeat(64)}1b`),
    extraData,
  });
  return { chainId, runtime, value, output: { encryptedValues: [handle], inputProof: proof.bytesHex } };
}

function mutateProof(output, index, value) {
  const bytes = Buffer.from(output.inputProof.slice(2), 'hex');
  bytes[index] = value;
  return { encryptedValues: [...output.encryptedValues], inputProof: `0x${bytes.toString('hex')}` };
}

function mutateHandle(output, index, value) {
  const bytes = Buffer.from(output.encryptedValues[0].slice(2), 'hex');
  bytes[index] = value;
  const handle = `0x${bytes.toString('hex')}`;
  return { encryptedValues: [handle], inputProof: `0x0101${handle.slice(2)}${output.inputProof.slice(70)}` };
}

/** Invalid fixtures have a fixed expected refusal, independent of the adapter. */
export function attestedNegativeFixtures(fixture) {
  const { output } = fixture;
  const result = (id, mutated) => ({ id, output: mutated });
  return [
    result('zero-returned-handles', { ...output, encryptedValues: [] }),
    result('extra-returned-handle', { ...output, encryptedValues: [...output.encryptedValues, ...output.encryptedValues] }),
    result('indexed-object-instead-of-array', { ...output, encryptedValues: { 0: output.encryptedValues[0] } }),
    result('null-result', null),
    result('null-handles', { ...output, encryptedValues: null }),
    result('null-handle', { ...output, encryptedValues: [null] }),
    result('number-handle', { ...output, encryptedValues: [42] }),
    result('short-handle', { ...output, encryptedValues: ['0x01'] }),
    result('zero-handle', { ...output, encryptedValues: [`0x${'00'.repeat(32)}`] }),
    result('wrong-handle-chain', mutateHandle(output, 29, 1)),
    result('wrong-handle-type', mutateHandle(output, 30, 4)),
    result('wrong-handle-version', mutateHandle(output, 31, 1)),
    result('wrong-handle-index', mutateHandle(output, 21, 1)),
    result('computed-handle', mutateHandle(output, 21, 255)),
    result('missing-proof', { encryptedValues: [...output.encryptedValues] }),
    result('non-string-proof', { ...output, inputProof: { bytes: 'synthetic' } }),
    result('empty-proof', { ...output, inputProof: '0x' }),
    result('odd-hex-proof', { ...output, inputProof: '0x0' }),
    result('non-hex-proof', { ...output, inputProof: '0xzz' }),
    result('zero-proof-handles', mutateProof(output, 0, 0)),
    result('extra-proof-handle-count', mutateProof(output, 0, 2)),
    result('zero-proof-signatures', mutateProof(output, 1, 0)),
    result('extra-proof-signature-count', mutateProof(output, 1, 2)),
    result('mismatched-proof-handle', mutateProof(output, 2, 0x42)),
    result('missing-route-extra-data', { ...output, inputProof: output.inputProof.slice(0, -2) }),
    result('wrong-route-extra-data', mutateProof(output, 99, 1)),
    result('truncated-signature', { ...output, inputProof: output.inputProof.slice(0, -4) }),
    result('trailing-zero', { ...output, inputProof: `${output.inputProof}00` }),
    result('trailing-nonzero', { ...output, inputProof: `${output.inputProof}ff` }),
    result('trailing-64-bytes', { ...output, inputProof: `${output.inputProof}${'a5'.repeat(64)}` }),
  ];
}

function makeModules(result, { reject = false, value = VALUE } = {}) {
  const state = { encryptCalls: 0, closes: 0, requestCorrect: false, options: undefined };
  const zama = {
    async encrypt(request, options) {
      state.encryptCalls += 1;
      state.options = options;
      state.requestCorrect = request.contractAddress === ROUTER && request.userAddress === USER
        && request.values.length === 1 && request.values[0].type === 'euint64' && request.values[0].value === value;
      if (reject) throw new Error(ERROR_SENTINEL);
      return result;
    },
    terminate() { state.closes += 1; },
  };
  return {
    state,
    modules: {
      sdk: { MemoryStorage: class {}, ZamaSDK: class { constructor() { return zama; } } },
      adapter: { createConfig: (config) => config },
      chains: { sepolia: { id: 11155111 }, hardhat: { id: 31337 } },
      relayer: { make: () => ({ type: 'qualification-fixture' }) },
      viem: { defineChain: (chain) => chain, http: () => ({}), createPublicClient: () => ({}), createWalletClient: () => ({}) },
      // Deliberately not a key: the injected module never signs, reads RPC, or
      // invokes a provider. This is not a real SDK encrypt/signature execution.
      accounts: { generatePrivateKey: () => 'synthetic-key-unused', privateKeyToAccount: () => ({}) },
    },
  };
}

/** A detector must fail for accepted malformed output, and for broken controls. */
export function assessAttestedCase({ id, runtime, category, expectedAccepted, actualAccepted, closes, encryptCalls, requestCorrect, outputPreserved, fixedError }) {
  const passed = typeof expectedAccepted === 'boolean' && typeof actualAccepted === 'boolean'
    && actualAccepted === expectedAccepted && closes === 1 && encryptCalls === 1 && requestCorrect === true
    && (actualAccepted ? outputPreserved === true : fixedError === true);
  return { id, runtime, category, expectedAccepted, actualAccepted, closes, encryptCalls, requestCorrect, outputPreserved, fixedError, passed };
}

async function runAdapterCase(fixture, { id, output, expectedAccepted, category = 'output-contract' }) {
  const { state, modules } = makeModules(output, { value: fixture.value });
  const port = createZamaSdkPort({
    runtime: fixture.runtime, rpcUrls: { [fixture.chainId]: 'http://rpc.invalid' },
    load: async () => modules,
  });
  let actualAccepted = false;
  let outputPreserved = null;
  let fixedError = null;
  try {
    const returned = await new ZamaBackend(port, PINNED).encryptAmount({
      chainId: fixture.chainId, contract: ROUTER, user: USER, amount: fixture.value,
    });
    actualAccepted = true;
    outputPreserved = returned.handle === output.encryptedValues[0] && returned.inputProof === output.inputProof;
  } catch (error) {
    // Never retain arbitrary SDK or runtime errors in a qualification receipt.
    fixedError = (error?.code === 'BACKEND_UNAVAILABLE' && error.message === 'client-side encryption failed')
      || (error?.code === 'DECRYPT_FAILED' && error.message === 'encryption returned no handle');
  }
  return {
    ...assessAttestedCase({ id, runtime: fixture.runtime, category, expectedAccepted, actualAccepted, outputPreserved, fixedError, ...state }),
    oracle: inspectPinnedEncryptOutput(output, fixture),
  };
}

function fuzzCases(output) {
  let state = ATTESTED_FUZZ_SEED;
  const next = () => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return state >>> 0; };
  return Array.from({ length: ATTESTED_FUZZ_CASES }, (_, i) => {
    const mode = i % 4;
    let mutated;
    if (mode === 0) mutated = { ...output, inputProof: `${output.inputProof}${(next() & 255).toString(16).padStart(2, '0').repeat(1 + next() % 128)}` };
    if (mode === 1) mutated = { ...output, inputProof: output.inputProof.slice(0, 2 + 2 * (next() % 100)) };
    if (mode === 2) mutated = mutateProof(output, 2 + next() % 21, 0x42 + next() % 189);
    if (mode === 3) mutated = { ...output, encryptedValues: Array(2 + next() % 7).fill(output.encryptedValues[0]) };
    return { id: `seeded-${String(i).padStart(3, '0')}`, output: mutated, expectedAccepted: false, category: ['trailing-data', 'truncation', 'handle-binding', 'handle-cardinality'][mode] };
  });
}

export async function runAttestedBoundaryChecks() {
  const controls = [];
  const cases = [];
  for (const runtime of ['node', 'web', 'cleartext']) {
    const fixture = makeAttestedFixture({ runtime });
    const parsed = inputProofApi.createUnverifiedInputProofFromRawBytes(Buffer.from(fixture.output.inputProof.slice(2), 'hex'));
    controls.push({
      id: `sdk-envelope-${runtime}`, runtime, category: 'sdk-serialization',
      expected: 'byte-exact unverified envelope',
      actual: { byteExact: parsed.bytesHex === fixture.output.inputProof, verified: parsed.verified, byteLength: (parsed.bytesHex.length - 2) / 2 },
      passed: parsed.bytesHex === fixture.output.inputProof && parsed.verified === false
        && inspectPinnedEncryptOutput(fixture.output, fixture).valid,
    });
    controls.push(await runAdapterCase(fixture, { id: `adapter-valid-${runtime}`, output: fixture.output, expectedAccepted: true, category: 'positive-control' }));
    if (runtime !== 'cleartext') {
      for (const candidate of attestedNegativeFixtures(fixture)) {
        const oracle = inspectPinnedEncryptOutput(candidate.output, fixture);
        if (oracle.valid) throw new Error('qualification negative fixture violates its expected-refusal contract');
        cases.push(await runAdapterCase(fixture, { ...candidate, expectedAccepted: false }));
      }
    }
  }
  const nodeFixture = makeAttestedFixture();
  const twoSignatures = makeAttestedFixture({ signatures: 2 });
  controls.push(await runAdapterCase(twoSignatures, { id: 'adapter-valid-two-signatures', output: twoSignatures.output, expectedAccepted: true, category: 'positive-control' }));
  const extended = inputProofApi.createUnverifiedInputProofFromRawBytes(Buffer.from(`${nodeFixture.output.inputProof.slice(2)}ff00`, 'hex'));
  controls.push({
    id: 'generic-parser-preserves-extra-data', category: 'format-distinction',
    expected: 'extension remains unverified extraData; pinned encrypt route refuses it',
    actual: { extensionPreserved: extended.extraData === '0x00ff00', verified: extended.verified, routeOracleAccepted: inspectPinnedEncryptOutput({ ...nodeFixture.output, inputProof: extended.bytesHex }, nodeFixture).valid },
    passed: extended.extraData === '0x00ff00' && extended.verified === false
      && !inspectPinnedEncryptOutput({ ...nodeFixture.output, inputProof: extended.bytesHex }, nodeFixture).valid,
  });
  for (const candidate of fuzzCases(nodeFixture.output)) {
    if (inspectPinnedEncryptOutput(candidate.output, nodeFixture).valid) throw new Error('qualification mutation did not violate its expected contract');
    cases.push(await runAdapterCase(nodeFixture, candidate));
  }

  const { modules, state } = makeModules(nodeFixture.output, { reject: true });
  const port = createZamaSdkPort({ runtime: 'node', rpcUrls: { 11155111: 'http://rpc.invalid' }, load: async () => modules });
  const session = await port.open({ chainId: 11155111 });
  const controller = new AbortController();
  controller.abort();
  let fixedError = false;
  try {
    await session.encrypt({ contractAddress: ROUTER, userAddress: USER, value: VALUE }, { signal: controller.signal, timeout: 123 });
  } catch (error) {
    fixedError = error?.code === 'BACKEND_UNAVAILABLE' && error.message === 'client-side encryption failed';
  } finally {
    session.close();
  }
  controls.push({
    id: 'sdk-rejection-fixed-error-and-request-options', category: 'error-lifecycle',
    expected: 'same signal/deadline forwarded; SDK rejection fixed-message; one close',
    actual: { fixedError, signalForwarded: state.options?.signal === controller.signal, deadlineForwarded: state.options?.timeout === 123, closes: state.closes },
    passed: fixedError && state.options?.signal === controller.signal && state.options?.timeout === 123 && state.closes === 1,
  });
  return {
    status: [...controls, ...cases].every((entry) => entry.passed) ? 'passed' : 'blocked',
    controls,
    cases,
    mutationCampaign: { seed: ATTESTED_FUZZ_SEED, cases: ATTESTED_FUZZ_CASES, kinds: ['trailing-data', 'truncation', 'handle-binding', 'handle-cardinality'] },
    limitations: [
      'SDK output responses and 65-byte signatures are synthetic. No coprocessor signature, relayer, RPC, KMS, transaction or settlement is exercised.',
      'node/web are adapter configuration labels tested in Node; this is not native browser qualification.',
      'The structural oracle is qualification code only. It is not wired into production and does not verify signatures or proof soundness.',
      'Generic InputProof extraData is variable length by design. The exact extraData check applies only to @fhevm/sdk 0.13.2 encrypt of one euint64 with node/web or local cleartext runtime.',
      'The abort control proves option forwarding and fixed-message rejection from the injected SDK. It does not establish independent adapter cancellation or SDK transport cancellation.',
    ],
  };
}
