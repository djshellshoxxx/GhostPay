// Local, pinned SDK characterization. This module neither contacts a provider nor accepts settlement.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deriveMetadata } from '../tfhe-prng.mjs';
import { deserializeStrictProvenList, loadVerifiedPinnedWasm } from '../tfhe-provenance.mjs';

const req = createRequire(import.meta.url);
const LIMIT = 1n << 20n; // Local one-u64 fixture budget, not a production protocol limit.

function free(value) {
  value?.free();
}

function rethrowProgrammingError(error) {
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof SyntaxError) throw error;
}

function rawDecode(tfhe, bytes) {
  let list;
  try {
    list = tfhe.ProvenCompactCiphertextList.safe_deserialize(bytes, LIMIT);
    const serialized = list.safe_serialize(LIMIT);
    return { accepted: true, serialized };
  } catch (error) {
    rethrowProgrammingError(error);
    return { accepted: false, serialized: null };
  } finally {
    free(list);
  }
}

function strictDecode(tfhe, bytes) {
  let list;
  try {
    list = deserializeStrictProvenList(tfhe, bytes, LIMIT);
    return { accepted: true, code: null };
  } catch (error) {
    rethrowProgrammingError(error);
    return { accepted: false, code: typeof error?.code === 'string' ? error.code : 'SDK_REFUSAL' };
  } finally {
    free(list);
  }
}

// A seed controls mutation selection/metadata only. The SDK generates fresh local cryptographic randomness.
export async function runRawBoundaryChecks({ repoRoot, seed, onStage = () => {} }) {
  const { wasmMeta, wasmPath } = loadVerifiedPinnedWasm({ repoRoot });
  const sdkRoot = dirname(req.resolve('@fhevm/sdk/package.json'));
  const imp = (file) => import(pathToFileURL(join(sdkRoot, '_esm', file)).href);
  const { createFhevmRuntime } = await imp('core/runtime/FhevmRuntime.js');
  const { initTfheModule, getTfheModuleInfo } = await imp('core/modules/encrypt/module/init-p.js');
  const { parseTFHEProvenCompactCiphertextList } = await imp('core/modules/encrypt/module/api-p.js');
  const { toZkProof } = await imp('core/coprocessor/ZkProof-p.js');
  const runtime = createFhevmRuntime(Symbol('ghostpay-offline-sdk-qualification'), {
    config: {
      singleThread: true,
      numberOfThreads: 0,
      locateFile(filename) {
        if (filename === 'tfhe_bg.v1.5.3.wasm') return pathToFileURL(wasmPath);
        if (filename === 'tfhe-worker.v1.5.3.mjs') return pathToFileURL(join(dirname(wasmPath), 'tfhe-worker.mjs'));
        throw new Error('unexpected SDK asset');
      },
    },
    ethereum: {},
    relayer: {},
  });
  const tfhe = await initTfheModule(runtime, { tfheVersion: '1.5.3' });
  const info = await getTfheModuleInfo({ tfheVersion: '1.5.3' });
  if (info.version !== '1.5.3' || info.numberOfThreads !== 0 || info.wasmUrl?.href !== pathToFileURL(wasmPath).href) {
    throw new Error('unexpected SDK WASM runtime provenance');
  }
  const objects = [];
  const keep = (x) => { objects.push(x); return x; };
  const metadata = deriveMetadata(seed, 'sdk-raw-boundary', 11155111);
  const value = (1n << 64n) - 1n;
  const asAddress = (start) => `0x${Buffer.from(metadata.subarray(start, start + 20)).toString('hex')}`;
  const access = {
    chainId: 11155111,
    contractAddress: asAddress(0),
    userAddress: asAddress(20),
    aclContractAddress: asAddress(40),
  };
  const parse = (bytes) => parseTFHEProvenCompactCiphertextList(runtime, {
    ciphertextWithZkProof: bytes,
    tfheVersion: '1.5.3',
  });
  const handle = async (bytes) => {
    const proof = await toZkProof({ ...access, ciphertextWithZkProof: bytes }, '0x00', {
      zkProofParser: {
        tfheVersion: '1.5.3',
        parserFn: { parseTFHEProvenCompactCiphertextList: (p) => parseTFHEProvenCompactCiphertextList(runtime, p) },
      },
    });
    const handles = proof.getInputHandles();
    if (handles.length !== 1) throw new Error('unexpected SDK handle count');
    return handles[0].bytes32Hex;
  };

  try {
    onStage('local key and CRS generation');
    const pke = keep(new tfhe.ShortintCompactPublicKeyEncryptionParameters(
      tfhe.ShortintCompactPublicKeyEncryptionParametersName.PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
    ));
    const config = keep(tfhe.TfheConfigBuilder.default().use_dedicated_compact_public_key_parameters(pke).build());
    const ck = keep(tfhe.TfheClientKey.generate(config));
    const pk = keep(tfhe.TfheCompactPublicKey.new(ck));
    // set_server_key consumes its argument; it is not freed a second time.
    tfhe.set_server_key(tfhe.TfheServerKey.new(ck));
    const crs = keep(tfhe.CompactPkeCrs.from_config(config, 64));
    onStage('one real u64 proof generation');
    const builder = keep(tfhe.ProvenCompactCiphertextList.builder(pk));
    builder.push_u64(value);
    const proof = keep(builder.build_with_proof_packed(crs, metadata, tfhe.ZkComputeLoad.Verify));
    const canonical = proof.safe_serialize(LIMIT);

    const verifyDecrypt = (bytes, meta) => {
      let list;
      let expanded;
      let encrypted;
      try {
        list = tfhe.ProvenCompactCiphertextList.safe_deserialize(bytes, LIMIT);
        if (list.len() !== 1 || list.get_kind_of(0) !== tfhe.FheTypes.Uint64) return false;
        expanded = list.verify_and_expand(crs, pk, meta);
        encrypted = expanded.get_uint64(0);
        return encrypted.decrypt(ck) === value;
      } finally {
        free(encrypted);
        free(expanded);
        free(list);
      }
    };

    onStage('canonical positive control');
    const parsed = await parse(canonical);
    const canonicalHandle = await handle(canonical);
    const strict = strictDecode(tfhe, canonical);
    const canonicalControl = {
      id: 'canonical-u64-max',
      proofBytes: canonical.length,
      strictAccepted: strict.accepted,
      sdkParserAccepted: parsed.encryptionBits.length === 1 && parsed.encryptionBits[0] === 64,
      verifiedAndDecrypted: verifyDecrypt(canonical, metadata),
    };
    canonicalControl.status = Object.values(canonicalControl).some((v) => v === false) ? 'failed' : 'passed';
    if (canonicalControl.status !== 'passed') throw new Error('canonical cryptographic positive control failed');

    const append = (tail) => Uint8Array.from(Buffer.concat([canonical, tail]));
    const variants = [
      ['suffix-zero-1', append(Uint8Array.of(0)), 1, true],
      ['suffix-nonzero-1', append(Uint8Array.of(255)), 1, false],
      ['suffix-zero-16', append(new Uint8Array(16)), 16, false],
      ['suffix-nonzero-16', append(new Uint8Array(16).fill(165)), 16, false],
      ['suffix-nonzero-4096', append(new Uint8Array(4096).fill(90)), 4096, false],
      ['concatenated-proofs', append(canonical), canonical.length, true],
      ['truncated-tail-1', canonical.subarray(0, canonical.length - 1), -1, false],
      ['prefixed-byte', Uint8Array.from(Buffer.concat([Uint8Array.of(255), canonical])), null, false],
    ];
    const cases = [];
    for (const [id, bytes, suffixBytes, verify] of variants) {
      onStage(id);
      const raw = rawDecode(tfhe, bytes);
      const guarded = strictDecode(tfhe, bytes);
      let sdkParserAccepted = false;
      try {
        const actual = await parse(bytes);
        sdkParserAccepted = actual.encryptionBits.length === 1 && actual.encryptionBits[0] === 64;
      } catch (error) {
        rethrowProgrammingError(error);
        // Actual SDK refusal is recorded, never an implicit success.
      }
      let sameHandle = null;
      if (sdkParserAccepted) sameHandle = await handle(bytes) === canonicalHandle;
      const row = {
        id,
        suffixBytes,
        expectedStrictAcceptance: false,
        strictAccepted: guarded.accepted,
        strictRefusalCode: guarded.code,
        expectedSdkParserAcceptance: false,
        sdkParserAccepted,
        rawDeserializerAccepted: raw.accepted,
        rawReserializesToCanonical: raw.serialized === null ? null : Buffer.from(raw.serialized).equals(canonical),
        handleEqualsCanonical: sameHandle,
        rawVerifiedAndDecrypted: verify ? verifyDecrypt(bytes, metadata) : null,
      };
      cases.push(row);
    }

    // Roundtrip canonicality is structural only: the very same canonical proof must fail wrong metadata.
    const semanticControls = [];
    for (const [id, index] of [['wrong-contract', 0], ['wrong-user', 20], ['wrong-chain', 91]]) {
      const meta = Uint8Array.from(metadata);
      meta[index] ^= 1;
      let refused = false;
      try { refused = !verifyDecrypt(canonical, meta); } catch (error) {
        rethrowProgrammingError(error);
        refused = true;
      }
      semanticControls.push({ id, canonicalityAccepted: strictDecode(tfhe, canonical).accepted, verificationRefused: refused });
    }
    const containmentPassed = cases.every((c) => !c.strictAccepted) && semanticControls.every((c) => c.verificationRefused);
    const sdkCanonicalityPassed = cases.every((c) => !c.sdkParserAccepted);
    return {
      status: containmentPassed && sdkCanonicalityPassed ? 'passed' : 'blocked',
      containmentStatus: containmentPassed ? 'passed' : 'failed',
      sdkCanonicalityStatus: sdkCanonicalityPassed ? 'passed' : 'failed',
      wasm: wasmMeta,
      crsBits: 64,
      threads: 0,
      canonicalControl,
      cases,
      semanticControls,
      limitations: [
        'One fresh local u64-max proof; mutation seed does not seed cryptographic randomness.',
        'The SDK parser checks serialized structure/types, not cryptographic validity.',
        'Only the canonical, suffix-zero-1 and concatenated-proofs rows run successful verify/expand/decrypt.',
        'No live relayer, coprocessor, KMS, network CRS, payment or settlement was exercised.',
      ],
    };
  } finally {
    // Reverse creation order. A cleanup error is a harness error, never a qualification pass.
    let cleanupError;
    for (const object of objects.reverse()) {
      try { free(object); } catch (error) { cleanupError ??= error; }
    }
    if (cleanupError) throw new Error('local TFHE fixture cleanup failed', { cause: cleanupError });
  }
}
