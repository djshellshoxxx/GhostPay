// Offline attestation checks using the pinned SDK verifier and real local EIP-712 signatures.
// Registry reads are explicit in-memory fixtures; no chain, relayer or KMS is contacted.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { recoverTypedDataAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

const req = createRequire(import.meta.url);
const address = (n) => `0x${n.toString(16).padStart(40, '0')}`;
const ACCESS = Object.freeze({ userAddress: address(1), contractAddress: address(2) });
const HOST_CHAIN = 11155111n;
const GATEWAY_CHAIN = 10901n;
const VERIFYING_CONTRACT = address(3);
const CONTROL_IDS = ['signed-one-signer', 'signed-variable-extra-data', 'signed-two-signer-threshold'];
const CASE_IDS = [
  'appended-zero-byte', 'appended-nonzero-bytes', 'removed-extra-data', 'changed-handle',
  'changed-user', 'changed-contract', 'changed-host-chain', 'changed-gateway-chain',
  'changed-verifying-contract', 'unknown-signer', 'insufficient-signatures', 'duplicate-signer',
  'corrupted-signature', 'missing-access-binding',
];

export function hasCompleteSignatureEvidence(controls, cases) {
  const validRows = (rows, ids, expectedAccept) => Array.isArray(rows) && rows.length === ids.length &&
    new Set(rows.map((r) => r.id)).size === ids.length && ids.every((id) => rows.some((r) => r.id === id)) &&
    rows.every((r) => r.expectedAccept === expectedAccept && typeof r.actualAccept === 'boolean'
      && r.passed === (r.actualAccept === expectedAccept));
  return validRows(controls, CONTROL_IDS, true) && validRows(cases, CASE_IDS, false);
}

export function summarizeSignatureBoundary(controls, cases) {
  return hasCompleteSignatureEvidence(controls, cases) && [...controls, ...cases].every((r) => r.passed)
    ? 'passed' : 'blocked';
}

export async function runSignatureBoundaryChecks() {
  const pkgPath = req.resolve('@fhevm/sdk/package.json');
  if (JSON.parse(readFileSync(pkgPath, 'utf8')).version !== '0.13.2') throw new Error('unexpected FHE SDK version');
  const root = dirname(pkgPath);
  const imp = (p) => import(pathToFileURL(join(root, '_esm', p)).href);
  const [runtimeModule, clientModule, handleModule, eipModule, inputModule, verifyModule] = await Promise.all([
    imp('core/runtime/FhevmRuntime.js'),
    imp('core/runtime/CoreFhevm-p.js'),
    imp('core/handle/FhevmHandle.js'),
    imp('core/coprocessor/createCoprocessorEip712.js'),
    imp('core/coprocessor/InputProof-p.js'),
    imp('core/coprocessor/verifyInputProof.js'),
  ]);
  const accounts = Array.from({ length: 3 }, () => privateKeyToAccount(generatePrivateKey()));
  const handle = handleModule.buildHandle({ hash21: `0x${'11'.repeat(21)}`, chainId: HOST_CHAIN, fheTypeId: 5, index: 0 });
  const makeProof = (signatures, { handles = [handle], extraData = '0x00' } = {}) =>
    inputModule.createInputProofFromInputHandles({ inputHandles: handles, coprocessorEip712Signatures: signatures, extraData });
  const sign = async (account, { handles = [handle], extraData = '0x00' } = {}) => account.signTypedData({
    ...eipModule.createCoprocessorEip712({
      gatewayChainId: GATEWAY_CHAIN,
      verifyingContractAddressInputVerification: VERIFYING_CONTRACT,
      inputHandles: handles,
      contractChainId: HOST_CHAIN,
      ...ACCESS,
      extraData,
    }),
    primaryType: 'CiphertextVerification',
  });
  const sig = await sign(accounts[0]);
  const secondSig = await sign(accounts[1]);
  const foreignSig = await sign(accounts[2]);
  const canonical = makeProof([sig]);
  const signedExtension = '0x00ff001122';
  const extensionProof = makeProof([await sign(accounts[0], { extraData: signedExtension })], { extraData: signedExtension });

  function context({ threshold = 1, signers = [accounts[0].address], gatewayChainId = GATEWAY_CHAIN,
    verifyingContract = VERIFYING_CONTRACT } = {}) {
    const counts = { signerRecoveries: 0, syntheticRegistryReads: 0 };
    const owner = Symbol('offline-signature-boundary');
    const runtime = runtimeModule.createFhevmRuntime(owner, {
      config: {},
      relayer: {},
      ethereum: {
        async recoverTypedDataAddress(p) {
          counts.signerRecoveries++;
          return recoverTypedDataAddress(p);
        },
        readContract(_client, p) {
          counts.syntheticRegistryReads++;
          if (p.functionName === 'getThreshold') return Promise.resolve(threshold);
          if (p.functionName === 'getCoprocessorSigners') return Promise.resolve([...signers]);
          throw new Error('unexpected offline registry read');
        },
      },
    });
    return {
      counts,
      client: clientModule.createCoreFhevm(owner, {
        runtime,
        client: {},
        chain: { id: Number(HOST_CHAIN), fhevm: {
          gateway: { id: gatewayChainId, contracts: { inputVerification: { address: verifyingContract } } },
          contracts: { inputVerifier: { address: address(4) } },
        } },
      }),
    };
  }

  async function check(id, expectedAccept, proof, options = {}) {
    const c = context(options.context);
    let actualAccept = false;
    let refusalType = null;
    try {
      await verifyModule.verifyInputProof(c.client, {
        inputProof: proof,
        ...(options.missingAccess ? {} : { signedHandleAccess: options.access ?? ACCESS }),
      });
      actualAccept = true;
    } catch (error) {
      // A fixture/runtime programming error must fail the harness rather than count as a security refusal.
      if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) throw error;
      // SDK errors inherit a generic Error.name; the pinned exported class identifies the refusal.
      refusalType = error?.constructor?.name ?? 'SDK_REFUSAL';
    }
    return { id, expectedAccept, actualAccept, passed: actualAccept === expectedAccept, refusalType, ...c.counts };
  }

  const controls = [
    await check(CONTROL_IDS[0], true, canonical),
    await check(CONTROL_IDS[1], true, extensionProof),
    await check(CONTROL_IDS[2], true, makeProof([sig, secondSig]), {
      context: { threshold: 2, signers: [accounts[0].address, accounts[1].address] },
    }),
  ];
  // Appended bytes are parsed as extraData by the generic SDK; verification must still refuse the old signature.
  const appendRaw = (hex) => inputModule.createUnverifiedInputProofFromRawBytes(
    Uint8Array.from(Buffer.from(canonical.bytesHex.slice(2) + hex, 'hex')),
  );
  const changedHandle = handleModule.buildHandle({ hash21: `0x${'22'.repeat(21)}`, chainId: HOST_CHAIN, fheTypeId: 5, index: 0 });
  const changedChainHandle = handleModule.buildHandle({ hash21: `0x${'11'.repeat(21)}`, chainId: HOST_CHAIN + 1n, fheTypeId: 5, index: 0 });
  const corruptBytes = Buffer.from(sig.slice(2), 'hex');
  corruptBytes[0] ^= 1;
  const corruptSignature = `0x${corruptBytes.toString('hex')}`;
  const cases = [
    await check(CASE_IDS[0], false, appendRaw('00')),
    await check(CASE_IDS[1], false, appendRaw('ff001122')),
    await check(CASE_IDS[2], false, makeProof([sig], { extraData: '0x' })),
    await check(CASE_IDS[3], false, makeProof([sig], { handles: [changedHandle] })),
    await check(CASE_IDS[4], false, canonical, { access: { ...ACCESS, userAddress: address(5) } }),
    await check(CASE_IDS[5], false, canonical, { access: { ...ACCESS, contractAddress: address(6) } }),
    await check(CASE_IDS[6], false, makeProof([sig], { handles: [changedChainHandle] })),
    await check(CASE_IDS[7], false, canonical, { context: { gatewayChainId: GATEWAY_CHAIN + 1n } }),
    await check(CASE_IDS[8], false, canonical, { context: { verifyingContract: address(7) } }),
    await check(CASE_IDS[9], false, makeProof([foreignSig])),
    await check(CASE_IDS[10], false, canonical, { context: { threshold: 2, signers: [accounts[0].address, accounts[1].address] } }),
    await check(CASE_IDS[11], false, makeProof([sig, sig]), { context: { threshold: 2, signers: [accounts[0].address, accounts[1].address] } }),
    await check(CASE_IDS[12], false, makeProof([corruptSignature])),
    await check(CASE_IDS[13], false, canonical, { missingAccess: true }),
  ];
  return {
    status: summarizeSignatureBoundary(controls, cases),
    controls,
    cases,
    limitations: [
      'Actual @fhevm/sdk 0.13.2 verifyInputProof and threshold checks; real viem EIP-712 signing/recovery with fresh local disposable keys.',
      'Trusted signers and threshold come from explicit in-memory registry fixtures, not authenticated on-chain state.',
      'Fixture handles are syntactically valid; these signatures do not establish that a real coprocessor validated a TFHE proof.',
      'No live relayer, KMS, RPC, deployed contract, funds, or settlement is exercised.',
      'Generic final inputProof extraData is variable-length and signed; this does not validate the raw TFHE serialization boundary.',
    ],
  };
}
