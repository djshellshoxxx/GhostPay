#!/usr/bin/env node
/**
 * Generates src/fixtures/ct1-kat.json: deterministic CT-1 (Zama fhEVM) known-answer vectors.
 *
 * Usage (from packages/confidential-amounts): node scripts/gen-ct1-kat.mjs [--check]
 *   --check  exits 1 if the committed fixture differs from a fresh generation (no write).
 *
 * Every byte comes from the pinned @fhevm/sdk 0.13.2 pure functions plus RFC 6979 (deterministic) ECDSA by the
 * PUBLIC fhEVM test-mnemonic keys that the SDK's own cleartext runtime uses to forge coprocessor and KMS signatures
 * (node_modules/@fhevm/sdk/_cjs/core/modules/relayer/cleartext/signers.js:6-8, 38-45). No randomness, no network.
 * The ciphertext blob is synthetic (bytes 00..3f): these vectors exercise handle derivation and proof framing, not
 * TFHE encryption or the ZK proof of knowledge, which never reach GhostPay.
 * These keys are public test keys: a vector signed by them is worthless outside a local devnet.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, encodePacked, keccak256, toHex } from 'viem';
import { mnemonicToAccount } from 'viem/accounts';

const require = createRequire(import.meta.url);
const SDK_ROOT = dirname(require.resolve('@fhevm/sdk/package.json'));
const SDK_VERSION = JSON.parse(readFileSync(join(SDK_ROOT, 'package.json'), 'utf8')).version;
if (SDK_VERSION !== '0.13.2') throw new Error(`expected @fhevm/sdk 0.13.2, found ${SDK_VERSION}`);
const sdk = (rel) => require(join(SDK_ROOT, '_cjs', rel));
const zk = sdk('core/coprocessor/ZkProof-p.js');
const ip = sdk('core/coprocessor/InputProof-p.js');
const fh = sdk('core/handle/FhevmHandle.js');
const kx = sdk('core/kms/kmsExtraData-p.js');
const coTypes = sdk('core/coprocessor/coprocessorEip712Types.js').coprocessorEip712Types;
const kmsTypes = sdk('core/kms/kmsPublicDecryptEip712Types.js').kmsPublicDecryptEip712Types;

/** node_modules/@fhevm/sdk/_cjs/core/modules/relayer/cleartext/signers.js:6 */
const FHEVM_TEST_MNEMONIC = 'test test test test test test test future home engine virtual motion';
/** signers.js:7 (COPROCESSOR_PATH "0'/2/") and :8 (KMS_PATH "0'/3/"), joined as in signers.js:43. */
const coprocessorPath = (i) => `m/44'/60'/0'/2/${i}`;
const kmsPath = (i) => `m/44'/60'/0'/3/${i}`;

/**
 * Host + gateway presets. 31337: @zama-fhe/sdk 3.7.1 hardhat preset (dist/esm/chains-BwlDI944.js, `s={id:31337,...}`);
 * 11155111: @fhevm/sdk 0.13.2 core/chains/definitions/sepolia.js:6-33.
 */
const PRESETS = {
  31337: {
    acl: '0x50157CFfD6bBFA2DECe204a89ec419c23ef5755D',
    gatewayChainId: 10901,
    inputVerification: '0x812b06e1CDCE800494b79fFE4f925A504a9A9810',
    decryption: '0x5ffdaAB0373E62E2ea2944776209aEf29E631A64',
  },
  11155111: {
    acl: '0xf0Ffdc93b7E186bC2f8CB3dAA75D86d1930A433D',
    gatewayChainId: 10901,
    inputVerification: '0x483b9dE06E4E4C7D35CCf5837A1668487406D955',
    decryption: '0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478',
  },
};
/** Fixed synthetic (contract, user) pair bound into the coprocessor EIP-712 message. */
const CONTRACT = '0x00000000000000000000000000000000000000A1';
const USER = '0x00000000000000000000000000000000000000d4';
const BLOB = Uint8Array.from({ length: 64 }, (_, i) => i);
const CLEAR_INPUT = 123456n;
const CLEAR_UNWRAP = 987654321n;
/** Arbitrary non-zero KMS context id for the v1 extraData vector (kmsExtraData-p.js:183-192). */
const KMS_CONTEXT_ID = 0x07n << 248n | 0x2an;

const PROVENANCE = {
  package: '@fhevm/sdk',
  version: SDK_VERSION,
  generator: 'packages/confidential-amounts/scripts/gen-ct1-kat.mjs',
  signerKeys: 'public fhEVM test mnemonic (cleartext/signers.js:6-8); RFC 6979 deterministic ECDSA via viem',
};

async function inputVector(chainId, signerCount, extraData, purpose) {
  const preset = PRESETS[chainId];
  const handles = await zk.zkProofToExternalEncryptedValues({
    aclContractAddress: preset.acl,
    encryptionBits: [64],
    ciphertextWithZkProof: BLOB,
    chainId: BigInt(chainId),
  });
  const handle = handles[0].bytes32Hex;
  const domain = { name: 'InputVerification', version: '1', chainId: preset.gatewayChainId, verifyingContract: preset.inputVerification };
  const message = { ctHandles: [handle], userAddress: USER, contractAddress: CONTRACT, contractChainId: BigInt(chainId), extraData };
  const signers = [];
  const signatures = [];
  for (let i = 0; i < signerCount; i++) {
    const account = mnemonicToAccount(FHEVM_TEST_MNEMONIC, { path: coprocessorPath(i) });
    signers.push(account.address);
    signatures.push(await account.signTypedData({ domain, types: coTypes, primaryType: 'CiphertextVerification', message }));
  }
  const proof = ip.createInputProofFromInputHandles({ coprocessorEip712Signatures: signatures, inputHandles: handles, extraData });
  return {
    purpose,
    chainId,
    provenance: {
      ...PROVENANCE,
      files: [
        '_cjs/core/coprocessor/ZkProof-p.js (zkProofToExternalEncryptedValues, l.195-243)',
        '_cjs/core/coprocessor/InputProof-p.js (createInputProofFromInputHandles, l.93-130)',
        '_cjs/core/coprocessor/coprocessorEip712Types.js',
      ],
    },
    blobHex: toHex(BLOB),
    acl: preset.acl,
    handle,
    expected: { index: 0, chainId: String(chainId), fheType: 5, version: 0 },
    eip712: { domain, message: { ...message, contractChainId: String(chainId) } },
    signers,
    signerPaths: signers.map((_, i) => coprocessorPath(i)),
    signatures,
    extraData,
    inputProof: proof.bytesHex,
  };
}

async function decryptionVector(chainId, version, purpose) {
  const preset = PRESETS[chainId];
  const hash21 = keccak256(toHex('ghostpay-ct1-kat-computed-handle')).slice(0, 2 + 42);
  const handle = fh.buildHandle({ hash21, chainId: BigInt(chainId), fheTypeId: 5 }).bytes32Hex;
  const kmsExtra = version === 0 ? kx.createKmsExtraDataV0() : kx.createKmsExtraDataV1({ kmsContextId: KMS_CONTEXT_ID });
  const signedExtraData = kx.toKmsSignedExtraDataBytesHex(kmsExtra);
  const decryptedResult = encodeAbiParameters([{ type: 'uint64' }], [CLEAR_UNWRAP]);
  const domain = { name: 'Decryption', version: '1', chainId: preset.gatewayChainId, verifyingContract: preset.decryption };
  const message = { ctHandles: [handle], decryptedResult, extraData: signedExtraData };
  const account = mnemonicToAccount(FHEVM_TEST_MNEMONIC, { path: kmsPath(0) });
  const signature = await account.signTypedData({ domain, types: kmsTypes, primaryType: 'PublicDecryptVerification', message });
  // Same packing as PublicDecryptionProof-p.js:63-71: uint8 numSigners || signatures || signedExtraData.
  const decryptionProof = `${encodePacked(['uint8', 'bytes'], [1, signature])}${signedExtraData.slice(2)}`;
  return {
    purpose,
    chainId,
    provenance: {
      ...PROVENANCE,
      files: [
        '_cjs/core/handle/FhevmHandle.js (buildHandle, l.287-299; index defaults to 255 = computed)',
        '_cjs/core/kms/kmsExtraData-p.js (createKmsExtraDataV0/V1, toKmsSignedExtraDataBytesHex, l.172-192)',
        '_cjs/core/kms/PublicDecryptionProof-p.js (proof packing, l.58-71)',
        '_cjs/core/kms/kmsPublicDecryptEip712Types.js',
      ],
    },
    handle,
    expected: { index: 255, chainId: String(chainId), fheType: 5, version: 0 },
    kmsExtraDataVersion: version,
    cleartext: String(CLEAR_UNWRAP),
    eip712: { domain, message },
    signers: [account.address],
    signerPaths: [kmsPath(0)],
    signatures: [signature],
    decryptionProof,
  };
}

async function build() {
  const input = [];
  const cleartextMode = [];
  const decryption = [];
  for (const chainId of [31337, 11155111]) {
    input.push(await inputVector(chainId, 1, '0x00', 'valid single-signer euint64 input proof (real-mode extraData 0x00)'));
    input.push(await inputVector(chainId, 2, '0x00', 'valid two-signer euint64 input proof (real-mode extraData 0x00)'));
    // Cleartext runtime layout: extraData = plaintext values (32 bytes each) || real extraData (modules/encrypt/mock.js:102-103).
    const plain = `0x${CLEAR_INPUT.toString(16).padStart(64, '0')}00`;
    cleartextMode.push(await inputVector(chainId, 1, plain, 'cleartext-runtime style proof: PLAINTEXT amount in extraData, must be refused'));
    decryption.push(await decryptionVector(chainId, 0, 'public-decryption proof, KMS extraData v0 (signed as empty bytes)'));
    decryption.push(await decryptionVector(chainId, 1, 'public-decryption proof, KMS extraData v1 (0x01 || contextId)'));
  }
  return {
    description:
      'CT-1 known-answer vectors. Synthetic ciphertext blob; signatures by PUBLIC test keys. Generated by scripts/gen-ct1-kat.mjs; do not edit by hand.',
    input,
    cleartextMode,
    decryption,
  };
}

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'fixtures', 'ct1-kat.json');
const json = `${JSON.stringify(await build(), null, 2)}\n`;
if (process.argv.includes('--check')) {
  const current = readFileSync(out, 'utf8');
  if (current !== json) {
    console.error('ct1-kat.json is stale: run node scripts/gen-ct1-kat.mjs');
    process.exit(1);
  }
  console.log('ct1-kat.json is up to date');
} else {
  writeFileSync(out, json);
  console.log(`wrote ${out}`);
}
