#!/usr/bin/env node
/**
 * Mutation harness for the P13 CT-1 security assertions (task D2).
 *
 * Usage: node scripts/mutate-security.mjs <copyRoot> [--out report.json] [--label before|after] [--killers] [--only id,id]
 *
 * <copyRoot> is a DISPOSABLE copy of the repository (for example a detached git worktree with node_modules symlinked).
 * The harness refuses to run unless <copyRoot> differs from the repository that holds this script. It applies one mutant
 * at a time to a source file inside the copy (exact find/replace; `find` must match exactly once), runs the mapped test
 * files with `npx vitest run <files> --coverage=false --bail=1`, records killed / survived / timeout / invalid, and
 * restores the file from the bytes read at start. With `--killers` the killer test files of this repository
 * (`src/security.mutants.test.ts`, `src/future/p13/security.mutants.test.ts`) are copied into the copy and added to the
 * mapped files of their area.
 *
 * Interrupts: SIGINT, SIGTERM and an uncaught exception restore the file being mutated (the restore also runs from the
 * process `exit` event) and the harness then exits non-zero (130 / 143 / 1). SIGKILL cannot be caught; if the harness is
 * killed that way, discard the disposable copy. The harness also refuses to mutate any file that resolves inside the
 * checkout that holds this script, so a symlinked `src` in the "copy" cannot reach the real sources.
 *
 * Exit codes: 0 only when the run completed and no mutant ended as `error` or `invalid`; 2 for a usage error (unknown
 * option, missing value, empty or unmatched --only); 1 for any other harness failure. Survivors do not change the exit
 * code (some are documented equivalent mutants); read the summary.
 *
 * Statuses: killed (a test failed), survived (all mapped tests passed), timeout, error (non-zero exit with no failed
 * test, for example a transform error: counted separately and NOT as killed), invalid (find did not match once).
 */
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN_PKG = resolve(HERE, '..');
const PKG_REL = 'packages/confidential-amounts';
const TIMEOUT_MS = 120_000;

const SRC = {
  proof: 'src/backends/zama-proof.ts',
  zama: 'src/backends/zama.ts',
  calldata: 'src/calldata.ts',
  sdk: 'src/backends/zama-sdk.ts',
  terms: 'src/future/p13/terms.ts',
  modes: 'src/future/p13/modes.ts',
  copy: 'src/copy.ts',
  store: 'src/future/p13/store.ts',
};
const T_PROOF = ['src/zama.proof.test.ts', 'src/zama.test.ts'];
const T_ZAMA = ['src/zama.test.ts', 'src/zama.proof.test.ts', 'src/zama.manifest.test.ts'];
const T_CALL = ['src/calldata.test.ts', 'src/zama.test.ts', 'src/cleartext.test.ts'];
const T_SDK = ['src/zama-sdk.pins.test.ts', 'src/zama.manifest.test.ts'];
const T_TERMS = ['src/future/p13/terms.test.ts', 'src/future/p13/fuzz.test.ts'];
const T_MODES = ['src/future/p13/modes.test.ts', 'src/future/p13/terms.test.ts'];
const T_COPY = ['src/misc.test.ts'];
const T_STORE = ['src/future/p13/store.test.ts', 'src/future/p13/settlement-claims.test.ts'];
const KILLER_GENERAL = 'src/security.mutants.test.ts';
const KILLER_P13 = 'src/future/p13/security.mutants.test.ts';

/** @type {{id:string,file:string,find:string,repl:string,tests:string[],desc:string}[]} */
const M = [];
const m = (id, file, tests, find, repl, desc) => M.push({ id, file, find, repl, tests, desc });
const del = (id, file, tests, find, desc) => m(id, file, tests, find, '', desc);

// ---------------------------------------------------------------- zama-proof.ts
const P = SRC.proof;
del('P01-handle-version', P, T_PROOF, "  if (h.version !== CT1_HANDLE_VERSION) fail(code, 'handle version is not supported');\n", 'drop handle version check');
m('P02-handle-version-flip', P, T_PROOF, 'h.version !== CT1_HANDLE_VERSION', 'h.version === CT1_HANDLE_VERSION', 'flip version compare');
del('P03-handle-type', P, T_PROOF, "  if (h.fheType !== CT1_EUINT64_FHE_TYPE) fail(code, 'handle is not a euint64');\n", 'drop euint64 type check');
m('P04-handle-type-const', P, T_PROOF, 'export const CT1_EUINT64_FHE_TYPE = 5;', 'export const CT1_EUINT64_FHE_TYPE = 4;', 'euint64 type id 5 -> 4');
del('P05-handle-chain', P, T_PROOF, "  if (h.chainId !== chainId) fail(code, 'handle belongs to another chain');\n", 'drop handle chain check');
m('P06-handle-chain-lowbyte', P, T_PROOF, 'chainId: toBig(b.subarray(22, 30)),', 'chainId: toBig(b.subarray(23, 30)),', 'chain id read from 7 bytes instead of 8');
del('P07-input-index', P, T_PROOF, "  if (h.index !== 0) fail('INPUT_PROOF_INVALID', 'handle is not the first input handle');\n", 'drop input handle index==0 check');
m('P08-input-index-gt', P, T_PROOF, "if (h.index !== 0) fail('INPUT_PROOF_INVALID'", "if (h.index > 0) fail('INPUT_PROOF_INVALID'", 'index !== 0 -> index > 0 (byte is unsigned: expected equivalent)');
m('P09-input-index-eq', P, T_PROOF, "if (h.index !== 0) fail('INPUT_PROOF_INVALID'", "if (h.index === 0) fail('INPUT_PROOF_INVALID'", 'flip input index compare');
del('P10-computed-index', P, T_PROOF, "  if (h.index !== CT1_COMPUTED_HANDLE_INDEX) fail('INVALID_INPUT', 'handle is not a computed handle');\n", 'drop computed index==0xff check');
m('P11-computed-index-lt', P, T_PROOF, 'h.index !== CT1_COMPUTED_HANDLE_INDEX', 'h.index < CT1_COMPUTED_HANDLE_INDEX', 'index !== 0xff -> < 0xff (byte max 255: expected equivalent)');
m('P12-computed-index-const', P, T_PROOF, 'export const CT1_COMPUTED_HANDLE_INDEX = 0xff;', 'export const CT1_COMPUTED_HANDLE_INDEX = 0xfe;', 'computed index 0xff -> 0xfe');
m('P13-chainid-arg-zero', P, T_PROOF, 'chainId <= 0) fail', 'chainId < 0) fail', 'chainId argument 0 accepted');
m('P14-chainid-arg-int', P, T_PROOF, '!Number.isSafeInteger(chainId) || chainId <= 0', 'chainId <= 0', 'chainId argument integer check dropped');
m('P15-hexbytes-typeof', P, T_PROOF, "  if (typeof value !== 'string') fail(code, `${what} must be a hex string`);\n", '', 'hexBytes: drop string type check');
m('P16-hexbytes-limit', P, T_PROOF, 'if (value.length > 2 + 2 * maxBytes)', 'if (value.length >= 2 + 2 * maxBytes)', 'hexBytes size limit off by one (> -> >=)');
m('P17-hexbytes-limit-drop', P, T_PROOF, "  if (value.length > 2 + 2 * maxBytes) fail(code, `${what} exceeds its size limit`);\n", '', 'hexBytes: drop size limit');
m('P18-hexbytes-regex', P, T_PROOF, "/^0x(?:[0-9a-fA-F]{2})*$/.test(value)", "/^0x(?:[0-9a-fA-F]{2})*/.test(value)", 'hexBytes: drop end anchor');
m('P19-hexbytes-regex-pairs', P, T_PROOF, "/^0x(?:[0-9a-fA-F]{2})*$/.test(value)", "/^0x[0-9a-fA-F]*$/.test(value)", 'hexBytes: allow odd-length hex');
m('P20-handle-typeof', P, T_PROOF, "if (typeof handle !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(handle))", "if (!/^0x[0-9a-fA-F]{64}$/.test(handle as string))", 'readHandle: drop string type check');
m('P21-handle-len', P, T_PROOF, '/^0x[0-9a-fA-F]{64}$/.test(handle)', '/^0x[0-9a-fA-F]{64,}$/.test(handle)', 'readHandle: accept longer handles');
m('P22a-assert-hdr-len', P, T_PROOF, "if (b.length < INPUT_HEADER_BYTES) fail(code, 'input proof is truncated');\n  if (b[0] !== 1)", "if (b.length <= INPUT_HEADER_BYTES) fail(code, 'input proof is truncated');\n  if (b[0] !== 1)", 'assertCt1InputProof: header length off by one (later checks refuse the same inputs: expected equivalent)');
m('P22b-split-hdr-len', P, T_PROOF, "if (b.length < INPUT_HEADER_BYTES) fail(code, 'input proof is truncated');\n  const numHandles", "if (b.length <= INPUT_HEADER_BYTES) fail(code, 'input proof is truncated');\n  const numHandles", 'split: header length off by one (a 2-byte proof carries no handle and is refused anyway: expected equivalent)');
del('P23-split-zero-handles', P, T_PROOF, "  if (numHandles === 0) fail(code, 'input proof carries no handle');\n", 'split: drop numHandles==0 refusal');
m('P24-split-trunc-body', P, T_PROOF, 'if (b.length < extraStart) fail(code, \'input proof is truncated\');', 'if (b.length <= extraStart) fail(code, \'input proof is truncated\');', 'split: body length off by one (empty extraData refused)');
m('P25-split-trunc-drop', P, T_PROOF, "  if (b.length < extraStart) fail(code, 'input proof is truncated');\n", '', 'split: drop truncation check');
m('P26-input-numhandles', P, T_PROOF, 'if (b[0] !== 1) fail(code', 'if (b[0] === 0) fail(code', 'numHandles == 1 -> != 0 (multi-handle proofs accepted)');
del('P27-input-numhandles-drop', P, T_PROOF, "  if (b[0] !== 1) fail(code, 'input proof must carry exactly one handle');\n", 'drop numHandles == 1 check');
m('P28-input-signers-lo', P, T_PROOF, 'if (numSigners < 1 || numSigners > MAX_INPUT_PROOF_SIGNERS) fail(code, \'input', 'if (numSigners < 0 || numSigners > MAX_INPUT_PROOF_SIGNERS) fail(code, \'input', 'input signer lower bound 1 -> 0');
m('P29-input-signers-hi', P, T_PROOF, 'numSigners > MAX_INPUT_PROOF_SIGNERS) fail(code, \'input', 'numSigners >= MAX_INPUT_PROOF_SIGNERS) fail(code, \'input', 'input signer upper bound off by one (> -> >=)');
m('P30-input-signers-hi-plus', P, T_PROOF, 'numSigners > MAX_INPUT_PROOF_SIGNERS) fail(code, \'input', 'numSigners > MAX_INPUT_PROOF_SIGNERS + 1) fail(code, \'input', 'input signer upper bound off by one (allows 33)');
m('P31-input-signers-const', P, T_PROOF, 'export const MAX_INPUT_PROOF_SIGNERS = 32;', 'export const MAX_INPUT_PROOF_SIGNERS = 33;', 'MAX_INPUT_PROOF_SIGNERS 32 -> 33');
m('P32-input-extradata-drop', P, T_PROOF, "  if (parts.extraData !== CT1_INPUT_PROOF_EXTRA_DATA) fail(code, 'input proof extraData must be exactly 0x00');\n", '', 'drop input extraData == 0x00 check');
m('P33-input-extradata-const', P, T_PROOF, "export const CT1_INPUT_PROOF_EXTRA_DATA: Hex = '0x00';", "export const CT1_INPUT_PROOF_EXTRA_DATA: Hex = '0x01';", 'extraData constant 0x00 -> 0x01');
m('P34-input-readhandle', P, T_PROOF, '  readHandle(handle, code);\n  if (parts.handles[0]', '  if (parts.handles[0]', 'input proof: drop handle shape check');
del('P35-input-embedded-handle', P, T_PROOF, "  if (parts.handles[0] !== handle.toLowerCase()) fail(code, 'input proof does not carry the encrypted handle');\n", 'drop embedded-handle equality');
m('P36-input-embedded-case', P, T_PROOF, 'parts.handles[0] !== handle.toLowerCase()', 'parts.handles[0] !== handle', 'embedded-handle compare case-sensitive');
m('P37-input-embedded-flip', P, T_PROOF, 'parts.handles[0] !== handle.toLowerCase()', 'parts.handles[0] === handle.toLowerCase()', 'embedded-handle compare flipped');
del('P38-input-sigs-call', P, T_PROOF, "  assertSignatures(parts.signatures, code, 'input proof');\n", 'drop signature rules for input proofs');
m('P39-sig-v-27', P, T_PROOF, 'if (v !== 27 && v !== 28)', 'if (v !== 28)', 'v=27 refused');
m('P40-sig-v-28', P, T_PROOF, 'if (v !== 27 && v !== 28)', 'if (v !== 27)', 'v=28 refused');
m('P41-sig-v-wide', P, T_PROOF, 'if (v !== 27 && v !== 28)', 'if (v !== 27 && v !== 28 && v !== 0 && v !== 1)', 'v in {0,1} accepted');
del('P42-sig-v-drop', P, T_PROOF, "    if (v !== 27 && v !== 28) fail(code, `${what} signature has an invalid recovery byte`);\n", 'drop v check');
m('P43-sig-r-zero', P, T_PROOF, 'if (r === 0n || r >= SECP256K1_N)', 'if (r >= SECP256K1_N)', 'r == 0 accepted');
m('P44-sig-r-n', P, T_PROOF, 'if (r === 0n || r >= SECP256K1_N)', 'if (r === 0n || r > SECP256K1_N)', 'r == n accepted (>= -> >)');
m('P45-sig-r-hi', P, T_PROOF, 'if (r === 0n || r >= SECP256K1_N)', 'if (r === 0n)', 'r >= n accepted');
m('P46-sig-s-zero', P, T_PROOF, 'if (s === 0n || s > SECP256K1_HALF_N)', 'if (s > SECP256K1_HALF_N)', 's == 0 accepted');
m('P47-sig-s-half-ge', P, T_PROOF, 'if (s === 0n || s > SECP256K1_HALF_N)', 'if (s === 0n || s >= SECP256K1_HALF_N)', 's == n/2 refused (> -> >=)');
m('P48-sig-s-half-plus', P, T_PROOF, 'if (s === 0n || s > SECP256K1_HALF_N)', 'if (s === 0n || s > SECP256K1_HALF_N + 1n)', 's == n/2+1 accepted');
m('P49-sig-s-drop', P, T_PROOF, 'if (s === 0n || s > SECP256K1_HALF_N)', 'if (s === 0n)', 'high-s accepted');
m('P50-sig-halfn-const', P, T_PROOF, 'const SECP256K1_HALF_N = SECP256K1_N >> 1n;', 'const SECP256K1_HALF_N = SECP256K1_N;', 'low-s bound widened to n');
m('P51-sig-n-const', P, T_PROOF, 'const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;', 'const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364142n;', 'group order n + 1');
del('P52-sig-dup', P, T_PROOF, "    if (seen.has(key)) fail(code, `${what} signatures must be distinct`);\n", 'drop duplicate-signature check');
m('P53-sig-dup-case', P, T_PROOF, 'const key = sig.toLowerCase();', 'const key = sig;', 'duplicate check case-sensitive');
m('P54-sig-dup-add', P, T_PROOF, '    seen.add(key);\n', '', 'duplicate set never filled');
m('P55-dec-numsigners-lo', P, T_PROOF, 'if (numSigners < 1 || numSigners > MAX_DECRYPTION_PROOF_SIGNERS)', 'if (numSigners < 0 || numSigners > MAX_DECRYPTION_PROOF_SIGNERS)', 'decryption signer lower bound 1 -> 0');
m('P56-dec-numsigners-hi', P, T_PROOF, 'if (numSigners < 1 || numSigners > MAX_DECRYPTION_PROOF_SIGNERS)', 'if (numSigners < 1 || numSigners >= MAX_DECRYPTION_PROOF_SIGNERS)', 'decryption signer upper bound off by one (> -> >=)');
m('P57-dec-numsigners-hi2', P, T_PROOF, 'if (numSigners < 1 || numSigners > MAX_DECRYPTION_PROOF_SIGNERS)', 'if (numSigners < 1 || numSigners > MAX_DECRYPTION_PROOF_SIGNERS + 1)', 'decryption signer upper bound allows 33');
m('P58-dec-empty', P, T_PROOF, "  if (b.length < 1) fail(code, 'decryption proof is empty');\n  const numSigners = b[0] ?? 0;\n  if (numSigners < 1", "  const numSigners = b[0] ?? 0;\n  if (numSigners < 1", 'decryption: drop empty-proof refusal (the signer count check still refuses: expected equivalent)');
m('P59-dec-split-trunc', P, T_PROOF, "if (b.length < extraStart) fail(code, 'decryption proof is truncated');", "if (b.length <= extraStart) fail(code, 'decryption proof is truncated');", 'decryption split: body length off by one (v0 empty extraData refused)');
m('P60-dec-v0', P, T_PROOF, 'const v0 = extra.length === 0;', 'const v0 = false;', 'KMS extraData v0 (empty) refused');
m('P61-dec-v0-open', P, T_PROOF, 'const v0 = extra.length === 0;', 'const v0 = extra.length <= 1;', 'one-byte extraData accepted as v0');
m('P62-dec-v1-len', P, T_PROOF, 'extra.length === KMS_EXTRA_DATA_V1_BYTES &&', 'extra.length >= KMS_EXTRA_DATA_V1_BYTES &&', 'v1 length exact -> at least');
m('P63-dec-v1-tag', P, T_PROOF, 'extra[0] === KMS_EXTRA_DATA_V1 &&', 'true &&', 'v1 tag byte unchecked');
m('P64-dec-v1-ctx', P, T_PROOF, 'toBig(extra.subarray(1)) !== 0n;', 'true;', 'v1 contextId may be zero');
m('P65-dec-v1-tag-const', P, T_PROOF, 'const KMS_EXTRA_DATA_V1 = 0x01;', 'const KMS_EXTRA_DATA_V1 = 0x02;', 'v1 tag 1 -> 2');
m('P66-dec-ctx-offset', P, T_PROOF, 'toBig(extra.subarray(1)) !== 0n;', 'toBig(extra.subarray(2)) !== 0n;', 'contextId read skipping first context byte');
del('P67-dec-extra-drop', P, T_PROOF, "  if (!v0 && !v1) fail(code, 'decryption proof extraData is not a supported KMS context encoding');\n", 'drop KMS extraData encoding check');
del('P68-dec-sigs-call', P, T_PROOF, "  assertSignatures(parts.signatures, code, 'decryption proof');\n", 'drop signature rules for decryption proofs');
m('P69-cleartext-typeof', P, T_PROOF, "typeof value !== 'bigint' || value < 0n", 'value < 0n', 'cleartext: drop bigint type check');
m('P70-cleartext-neg', P, T_PROOF, 'value < 0n || value > UINT64_MAX', 'value < -1n || value > UINT64_MAX', 'cleartext: -1 accepted');
m('P71-cleartext-max', P, T_PROOF, 'value < 0n || value > UINT64_MAX', 'value < 0n || value >= UINT64_MAX', 'cleartext: 2^64-1 refused');
m('P72-cleartext-max-plus', P, T_PROOF, 'value < 0n || value > UINT64_MAX', 'value < 0n || value > UINT64_MAX + 1n', 'cleartext: 2^64 accepted');
m('P73-cleartext-max-const', P, T_PROOF, 'const UINT64_MAX = (1n << 64n) - 1n;', 'const UINT64_MAX = (1n << 64n);', 'UINT64_MAX 2^64-1 -> 2^64');
m('P74-evidence-object', P, T_PROOF, "  if (typeof evidence !== 'object' || evidence === null) fail('INPUT_PROOF_INVALID', 'encryption returned no evidence');\n", '', 'evidence: drop object check');
del('P75-evidence-handle', P, T_PROOF, '  assertCt1InputHandle(handle, chainId);\n', 'evidence: drop handle check');
del('P76-evidence-proof', P, T_PROOF, '  assertCt1InputProof(inputProof, handle);\n', 'evidence: drop proof check');
m('P77-dec-code-default', P, T_PROOF, "code: 'DECRYPTION_PROOF_INVALID' | 'DECRYPT_FAILED' = 'DECRYPTION_PROOF_INVALID'", "code: 'DECRYPTION_PROOF_INVALID' | 'DECRYPT_FAILED' = 'DECRYPT_FAILED'", 'cleartext default error code changed');
m('P78-input-hexbytes-max', P, T_PROOF, 'hexBytes(inputProof, MAX_INPUT_PROOF_BYTES, code,', 'hexBytes(inputProof, MAX_INPUT_PROOF_BYTES + 100000, code,', 'input proof size cap widened (shape checks still apply: expected equivalent)');
m('P79-dec-hexbytes-max', P, T_PROOF, 'hexBytes(proof, MAX_DECRYPTION_PROOF_BYTES, code,', 'hexBytes(proof, MAX_DECRYPTION_PROOF_BYTES + 100000, code,', 'decryption proof size cap widened (shape checks still apply: expected equivalent)');

// ---------------------------------------------------------------- zama.ts wiring
const Z = SRC.zama;
m('Z01-wire-input-evidence', Z, T_ZAMA, 'assertCt1InputEvidence(await s.encrypt({ contractAddress, userAddress, value: p.amount }), p.chainId)', 'await s.encrypt({ contractAddress, userAddress, value: p.amount })', 'encryptAmount: drop assertCt1InputEvidence');
m('Z02-wire-input-chain', Z, T_ZAMA, 'value: p.amount }), p.chainId)', 'value: p.amount }), 1)', 'encryptAmount: evidence checked against the wrong chain');
del('Z03-wire-computed', Z, T_ZAMA, '    assertCt1ComputedHandle(p.requestId, p.chainId);\n', 'finalizeUnwrap: drop assertCt1ComputedHandle');
del('Z04-wire-handle', Z, T_ZAMA, '    assertCt1Handle(p.handle, p.chainId);\n', 'userDecrypt: drop assertCt1Handle');
del('Z05-wire-decproof', Z, T_ZAMA, '        assertCt1DecryptionProof(decryptionProof);\n', 'finalizeUnwrap: drop assertCt1DecryptionProof');
del('Z06-wire-cleartext-pub', Z, T_ZAMA, '        assertEuint64Cleartext(cleartext);\n', 'finalizeUnwrap: drop assertEuint64Cleartext');
del('Z07-wire-cleartext-user', Z, T_ZAMA, "          assertEuint64Cleartext(value, 'DECRYPT_FAILED');\n", 'userDecrypt: drop assertEuint64Cleartext');
m('Z08-wire-cleartext-user-code', Z, T_ZAMA, "assertEuint64Cleartext(value, 'DECRYPT_FAILED');", 'assertEuint64Cleartext(value);', 'userDecrypt: cleartext failure uses the public-decryption code');
m('Z09-wire-nullout', Z, T_ZAMA, "if (typeof out !== 'object' || out === null) throw new CtError('DECRYPTION_PROOF_INVALID', 'public decryption returned no evidence');", '', 'finalizeUnwrap: drop null-evidence refusal');
del('Z10-wire-manifest-contract', Z, T_ZAMA, '    assertManifestContract(entry, contractAddress);\n', 'encryptAmount: drop pinned contract check');
del('Z11-wire-manifest-token-fin', Z, T_ZAMA, '    assertManifestToken(entry, token);\n    return withSession(', 'finalizeUnwrap: drop pinned token check');
del('Z12-wire-manifest-router', Z, T_ZAMA, '    assertManifestRouter(entry, router);\n', 'buildPayCalldata: drop pinned router check');
del('Z13-wire-manifest-operator', Z, T_ZAMA, "    assertManifestRouter(entry, parseAddress(p.operator, 'operator'), 'operator');\n", 'buildSetOperator: drop pinned operator check');
m('Z14-wire-zero-handle', Z, T_ZAMA, 'if (BigInt(p.handle) === 0n) return 0n;', 'if (BigInt(p.handle) === 0n) return 1n;', 'userDecrypt: zero handle returns non-zero');
m('Z15-wire-chain-guard', Z, T_ZAMA, '    assertCtChain(p.chainId, ID);\n    assertHandle(p.handle', '    assertHandle(p.handle', 'userDecrypt: drop chain guard');
m('Z16-wire-session-error', Z, T_ZAMA, '    if (e instanceof CtError) throw e;\n    throw new CtError(code, message);\n  } finally', '    throw new CtError(code, message);\n  } finally', 'withSession: CtError codes remapped to the generic one');

// ---------------------------------------------------------------- calldata.ts
const C = SRC.calldata;
m('C01-proof-typeof', C, T_CALL, "  requireInput(typeof value === 'string', `${label} must be a hex string`);\n", '', 'assertProofBytes: drop string type check');
m('C02-proof-cap-ge', C, T_CALL, 'requireInput(value.length <= 2 + 2 * MAX_PROOF_BYTES,', 'requireInput(value.length < 2 + 2 * MAX_PROOF_BYTES,', 'assertProofBytes cap off by one (<= -> <)');
m('C03-proof-cap-plus', C, T_CALL, 'requireInput(value.length <= 2 + 2 * MAX_PROOF_BYTES,', 'requireInput(value.length <= 2 + 2 * MAX_PROOF_BYTES + 2,', 'assertProofBytes cap off by one (+1 byte)');
m('C04-proof-cap-drop', C, T_CALL, 'requireInput(value.length <= 2 + 2 * MAX_PROOF_BYTES, `${label} exceeds ${MAX_PROOF_BYTES} bytes`);\n', '', 'assertProofBytes: drop size cap');
m('C05-proof-empty', C, T_CALL, '/^0x(?:[0-9a-fA-F]{2})+$/.test(value)', '/^0x(?:[0-9a-fA-F]{2})*$/.test(value)', 'assertProofBytes: empty proof accepted');
m('C06-proof-odd', C, T_CALL, '/^0x(?:[0-9a-fA-F]{2})+$/.test(value)', '/^0x[0-9a-fA-F]+$/.test(value)', 'assertProofBytes: odd-length hex accepted');
m('C07-proof-anchor', C, T_CALL, '/^0x(?:[0-9a-fA-F]{2})+$/.test(value)', '/^0x(?:[0-9a-fA-F]{2})+/.test(value)', 'assertProofBytes: end anchor dropped');
m('C08-proof-prefix', C, T_CALL, '/^0x(?:[0-9a-fA-F]{2})+$/.test(value)', '/^(?:0x)?(?:[0-9a-fA-F]{2})+$/.test(value)', 'assertProofBytes: 0x prefix optional');
m('C09-proof-const', C, T_CALL, 'export const MAX_PROOF_BYTES = 65_536;', 'export const MAX_PROOF_BYTES = 65_537;', 'MAX_PROOF_BYTES + 1');
m('C10-pay-proof-call', C, T_CALL, "  assertProofBytes(enc.inputProof, 'inputProof');\n", '', 'encodePayConfidential: drop proof check');
m('C11-fin-proof-call', C, T_CALL, "  assertProofBytes(p.decryptionProof, 'decryptionProof');\n", '', 'encodeFinalizeUnwrap: drop proof check');
m('C12-pay-handle', C, T_CALL, "  assertHandle(enc.handle, 'encrypted gross');\n", '', 'encodePayConfidential: drop handle check');
m('C13-fin-handle', C, T_CALL, "  assertHandle(p.requestId, 'requestId');\n  assertAmount(p.cleartext", "  assertAmount(p.cleartext", 'encodeFinalizeUnwrap: drop requestId check');
m('C14-fin-amount', C, T_CALL, "  assertAmount(p.cleartext, 'cleartext', true);\n", '', 'encodeFinalizeUnwrap: drop cleartext range check');
m('C15-amount-max', C, T_CALL, 'amount <= UINT64_MAX, `${label} out of range', 'amount < UINT64_MAX, `${label} out of range', 'assertAmount upper bound off by one');
m('C16-amount-zero', C, T_CALL, 'amount >= (allowZero ? 0n : 1n)', 'amount >= 0n', 'assertAmount: zero gross accepted');
m('C17-amount-type', C, T_CALL, "  requireInput(typeof amount === 'bigint', `${label} must be a bigint`);\n", '', 'assertAmount: drop bigint type check');
m('C18-pay-stealth-proto', C, T_CALL, "  requireInput(stealth !== router && stealth !== token, 'stealth must not be a protocol contract');\n", '', 'validatePayParams: stealth may be a protocol contract');
m('C19-pay-deadline', C, T_CALL, 'requireInput(p.deadline > 0n && p.deadline < 1n << 64n,', 'requireInput(p.deadline >= 0n && p.deadline < 1n << 64n,', 'deadline 0 accepted');
m('C20-pay-viewtag', C, T_CALL, 'p.viewTag >= 0 && p.viewTag <= 255,', 'p.viewTag >= 0 && p.viewTag <= 256,', 'viewTag 256 accepted');
m('C21-window-max', C, T_CALL, 'until > nowSec + MAX_OPERATOR_WINDOW_SECONDS', 'until > nowSec + MAX_OPERATOR_WINDOW_SECONDS + 1', 'operator window 901 s accepted');
m('C22-window-past', C, T_CALL, 'until <= nowSec ||', 'until < nowSec ||', 'operator window ending at now accepted');
m('C23-window-clock', C, T_CALL, 'nowSec >= MIN_PLAUSIBLE_NOW_SEC && nowSec < MAX_PLAUSIBLE_NOW_SEC_EXCLUSIVE', 'nowSec >= MIN_PLAUSIBLE_NOW_SEC', 'millisecond clock accepted');
m('C24-nonzero-addr', C, T_CALL, "  requireInput(BigInt(a) !== 0n, `${label} must not be the zero address`);\n", '', 'parseNonZeroAddress: zero address accepted');

// ---------------------------------------------------------------- zama-sdk.ts
const S = SRC.sdk;
m('S01-digest-pub-drop', S, T_SDK, "  if (sha256(publicKey) !== p.publicKeySha256) throw new CtError('MANIFEST_MISMATCH', 'FHE public key does not match the pinned digest');\n", '', 'drop public-key digest compare');
m('S02-digest-pub-flip', S, T_SDK, 'sha256(publicKey) !== p.publicKeySha256', 'sha256(publicKey) === p.publicKeySha256', 'flip public-key digest compare');
m('S03-digest-crs-drop', S, T_SDK, "  if (sha256(crs) !== p.crsSha256) throw new CtError('MANIFEST_MISMATCH', 'FHE CRS does not match the pinned digest');\n", '', 'drop CRS digest compare');
m('S04-digest-crs-flip', S, T_SDK, 'sha256(crs) !== p.crsSha256', 'sha256(crs) === p.crsSha256', 'flip CRS digest compare');
m('S05-digest-crs-uses-pub', S, T_SDK, 'sha256(crs) !== p.crsSha256', 'sha256(crs) !== p.publicKeySha256', 'CRS compared against the public-key pin');
m('S06-digest-pub-uses-crs', S, T_SDK, 'sha256(publicKey) !== p.publicKeySha256', 'sha256(publicKey) !== p.crsSha256', 'public key compared against the CRS pin');
m('S07-unpinned-encrypt', S, T_SDK, 'if (keyRequired && pinnedKey === undefined) throw', 'if (false) throw', 'encrypt without a pinned key allowed');
m('S08-keyrequired-cleartext', S, T_SDK, "const keyRequired = runtime !== 'cleartext' && chainId !== 31337;", 'const keyRequired = chainId !== 31337;', 'keyRequired ignores runtime (cleartext off-chain is refused earlier: expected equivalent)');
m('S09-keyrequired-local', S, T_SDK, "const keyRequired = runtime !== 'cleartext' && chainId !== 31337;", "const keyRequired = runtime !== 'cleartext';", 'pin required on the local chain too');
m('S10-keyrequired-off', S, T_SDK, "const keyRequired = runtime !== 'cleartext' && chainId !== 31337;", 'const keyRequired = false;', 'pin never required');
m('S11-pinned-not-loaded', S, T_SDK, 'keyRequired && !decryptOnly && fheKey !== undefined ? await loadPinnedKey', 'false ? await loadPinnedKey', 'pinned key never loaded');
m('S12-preset-id', S, T_SDK, "p['id'] === chainId &&", 'true &&', 'preset id unchecked');
m('S13-preset-gateway', S, T_SDK, "p['gatewayChainId'] === entry.gatewayChainId &&", 'true &&', 'preset gatewayChainId unchecked');
m('S14-preset-acl', S, T_SDK, "addr(p['aclContractAddress']) === addr(pr.acl) &&", 'true &&', 'preset ACL unchecked');
m('S15-preset-kms', S, T_SDK, "addr(p['kmsContractAddress']) === addr(pr.kmsVerifier) &&", 'true &&', 'preset KMS verifier unchecked');
m('S16-preset-inputverifier', S, T_SDK, "addr(p['inputVerifierContractAddress']) === addr(pr.inputVerifier) &&", 'true &&', 'preset input verifier unchecked');
m('S17-preset-registry', S, T_SDK, "addr(p['registryAddress']) === addr(pr.wrappersRegistry) &&", 'true &&', 'preset registry unchecked');
m('S18-preset-executor', S, T_SDK, "(chainId !== 31337 || addr(p['executorAddress']) === addr(pr.coprocessor));", 'true;', 'preset executor (local chain) unchecked');
m('S19-preset-executor-always', S, T_SDK, "(chainId !== 31337 || addr(p['executorAddress']) === addr(pr.coprocessor));", "addr(p['executorAddress']) === addr(pr.coprocessor);", 'preset executor required on every chain');
m('S20-preset-call', S, T_SDK, '  assertPresetMatchesManifest(preset, chainId, manifest);\n', '', 'drop preset-vs-manifest check');
m('S21-preset-ok-drop', S, T_SDK, "  if (!ok) throw new CtError('MANIFEST_MISMATCH', 'SDK chain preset does not match the pinned manifest');\n", '', 'preset mismatch not refused');
m('S22-addr-nonstring', S, T_SDK, String.raw`: '\0invalid';`, ': null;', 'non-string address field compares equal to an absent one');
m('S23-addr-case', S, T_SDK, 'typeof v === \'string\' ? v.toLowerCase() :', "typeof v === 'string' ? v :", 'address compare case-sensitive');
m('S24-relayer-https', S, T_SDK, "url.protocol === 'https:' && ", '', 'relayer protocol unchecked');
m('S25-relayer-origin', S, T_SDK, 'url.origin === DISCLOSED_RELAYER_ORIGIN,', 'true,', 'relayer origin unchecked');
m('S26-relayer-origin-const', S, T_SDK, "const DISCLOSED_RELAYER_ORIGIN = 'https://relayer.testnet.zama.org';", "const DISCLOSED_RELAYER_ORIGIN = 'https://relayer.testnet.zama.org/';", 'disclosed origin constant gets a trailing slash');
m('S27-relayer-empty-local', S, T_SDK, "    requireInput(chainId === 31337, 'manifest relayerUrl is required outside the local chain');\n", '', 'empty relayer url allowed outside the local chain');
m('S28-relayer-call', S, T_SDK, '      assertDisclosedRelayer(chainId, manifest.relayerUrl);\n', '', 'drop disclosed-relayer check');
m('S29-cleartext-local', S, T_SDK, "      if (o.runtime === 'cleartext') requireInput(chainId === 31337, 'cleartext runtime is local-only');\n", '', 'cleartext runtime allowed off the local chain');
m('S30-rpc-required', S, T_SDK, "      requireInput(rpcUrl !== undefined && rpcUrl !== '', 'rpcUrl for this chain is required');\n", '', 'rpc url not required');
m('S31-pin-nonzero', S, T_SDK, '&& /[1-9a-fA-F]/.test(v.slice(2))', '', 'all-zero digest pin accepted');
m('S32-pin-shape', S, T_SDK, 'const SHA256_HEX = /^0x[0-9a-fA-F]{64}$/;', 'const SHA256_HEX = /^0x[0-9a-fA-F]{64,}$/;', 'digest pin may be longer than 32 bytes');
m('S33-pin-loader', S, T_SDK, "  requireInput(typeof loader === 'function', 'FHE key loader is required');\n", '', 'pin loader presence unchecked');
m('S34-bytes-empty', S, T_SDK, 'v.byteLength === 0 || v.byteLength > MAX_KEY_BYTES', 'v.byteLength > MAX_KEY_BYTES', 'empty key bytes accepted');
m('S35-bytes-max', S, T_SDK, 'v.byteLength === 0 || v.byteLength > MAX_KEY_BYTES', 'v.byteLength === 0', 'oversize key bytes accepted');
m('S36-bytes-type', S, T_SDK, '!(v instanceof Uint8Array) || ', '', 'key bytes type unchecked');
m('S37-keyid-empty', S, T_SDK, "typeof v !== 'string' || v === '' || v.length > MAX_KEY_ID_LENGTH", "typeof v !== 'string' || v.length > MAX_KEY_ID_LENGTH", 'empty key id accepted');
m('S38-keyid-max', S, T_SDK, "typeof v !== 'string' || v === '' || v.length > MAX_KEY_ID_LENGTH", "typeof v !== 'string' || v === ''", 'oversize key id accepted');
m('S39-key-copy', S, T_SDK, '  const out = new Uint8Array(v.byteLength);\n  out.set(v);\n  return out;\n', '  return v;\n', 'key bytes not copied (loader keeps a handle that can change them)');
m('S40-key-obj', S, T_SDK, "  if (typeof raw !== 'object' || raw === null) {\n    throw new CtError('BACKEND_UNAVAILABLE', 'pinned FHE key material has an unexpected shape');\n  }\n", '', 'loader result shape unchecked');
m('S41-crs-capacity', S, T_SDK, 'const CRS_CAPACITY = 2048;', 'const CRS_CAPACITY = 4096;', 'CRS capacity changed');
m('S42-telemetry', S, T_SDK, 'telemetry: false,', 'telemetry: true,', 'SDK telemetry enabled');
m('S43-storage', S, T_SDK, 'storage: new m.sdk.MemoryStorage(),', 'storage: undefined as never,', 'SDK storage not in-memory');
m('S44-mapped-passthrough', S, T_SDK, '    if (e instanceof CtError) throw e;\n    throw new CtError(code, message);\n  }\n}\n\n/** @internal Unwraps', '    throw new CtError(code, message);\n  }\n}\n\n/** @internal Unwraps', 'mapped(): CtError codes remapped');
m('S45-bigint', S, T_SDK, "  if (typeof v !== 'bigint') throw new CtError('DECRYPT_FAILED', 'unexpected decrypted value type');\n", '', 'asBigint: non-bigint accepted');
m('S46-nohandle', S, T_SDK, "        if (handle === undefined) throw new CtError('BACKEND_UNAVAILABLE', 'encryption returned no handle');\n", '', 'encrypt: missing handle accepted');

// ---------------------------------------------------------------- terms.ts
const TM = SRC.terms;
m('T01-verify-lows', TM, T_TERMS, 'hexToBytes(payload.signerPublicKey), {\n      prehash: false,\n      lowS: true,', 'hexToBytes(payload.signerPublicKey), {\n      prehash: false,\n      lowS: false,', 'verify accepts high-s signatures');
m('T02-sign-lows', TM, T_TERMS, '{ prehash: false, lowS: true }', '{ prehash: false, lowS: false }', 'sign without lowS (noble signs low-s anyway: expected equivalent)');
m('T03-verify-prehash', TM, T_TERMS, 'hexToBytes(payload.signerPublicKey), {\n      prehash: false,', 'hexToBytes(payload.signerPublicKey), {\n      prehash: true,', 'verify prehashes the digest');
m('T04-verify-sigshape', TM, T_TERMS, "    if (typeof signature !== 'string' || !SIGNATURE.test(signature)) return undefined;\n", "    if (typeof signature !== 'string') return undefined;\n", 'snapshot: drop signature shape regex');
m('T05-sig-regex-upper', TM, T_TERMS, 'const SIGNATURE = /^[0-9a-f]{128}$/;', 'const SIGNATURE = /^[0-9a-fA-F]{128}$/;', 'uppercase signature accepted');
m('T06-verify-extra-keys', TM, T_TERMS, "exactRecord(value, [...PAYLOAD_KEYS, 'signature'], [], INVALID)", "exactRecord(value, [...PAYLOAD_KEYS, 'signature'], [...PAYLOAD_KEYS, 'signature'], INVALID)", 'verify: every key optional');
m('T07-verify-result', TM, T_TERMS, 'const ok = secp256k1.verify(hexToBytes(signature), confidentialTermsDigest(payload)', 'const ok = !secp256k1.verify(hexToBytes(signature), confidentialTermsDigest(payload)', 'snapshot: signature verdict inverted');
m('T08-verify-const-true', TM, T_TERMS, "    const ok = secp256k1.verify(hexToBytes(signature), confidentialTermsDigest(payload), hexToBytes(payload.signerPublicKey), {\n      prehash: false,\n      lowS: true,\n    });", '    const ok = true;', 'snapshot: signature always accepted after shape checks');
m('T09-domain', TM, T_TERMS, "export const CONFIDENTIAL_TERMS_DOMAIN = 'GhostPay/confidential-terms/v1\\n';", "export const CONFIDENTIAL_TERMS_DOMAIN = '';", 'domain separator removed');
m('T10-bind-verify', TM, T_TERMS, '  const t = verifiedTerms(terms);\n  let signer: string;', '  const t = terms as ConfidentialTerms;\n  let signer: string;', 'bind: terms signature not verified (caller object used)');
m('T11-bind-invsig', TM, T_TERMS, "if (!verifyInvoiceSignature({ invoice: inv, signature: signedInvoice.signature })) throw new P13Error('P13_INVOICE_INCOMPATIBLE', 'invoice signature invalid');", '', 'bind: invoice signature not verified');
m('T12-bind-signer', TM, T_TERMS, "  check(t.signerPublicKey === signer, 'P13_TERMS_MISMATCH', 'terms are signed by another key');\n", '', 'bind: terms signer need not be the invoice signer');
m('T13-bind-digest', TM, T_TERMS, "  check(t.invoiceDigest === digest, 'P13_TERMS_MISMATCH', 'terms are for another invoice');\n", '', 'bind: invoice digest not compared');
m('T14-bind-chain', TM, T_TERMS, "  check(t.chainId === chainId, 'P13_TERMS_MISMATCH', 'terms are for another chain');\n", '', 'bind: chain id not compared');
m('T15-bind-signer-case', TM, T_TERMS, 'signer = inv.signer.toLowerCase();', 'signer = inv.signer;', 'bind: signer compared case-sensitively (uppercase invoice signer refused)');
m('T16-bind-digest-flip', TM, T_TERMS, 'check(t.invoiceDigest === digest,', 'check(t.invoiceDigest !== digest,', 'bind: digest compare flipped');
m('T17-bind-validate', TM, T_TERMS, '    const inv = validateInvoice(signedInvoice.invoice);\n', '    const inv = signedInvoice.invoice as ReturnType<typeof validateInvoice>;\n', 'bind: invoice not validated');
m('T18-notshielded-fhe', TM, T_TERMS, "const NOT_SHIELDED = ['ct1-zama', 'ctm-cleartext'];", "const NOT_SHIELDED = ['ctm-cleartext'];", "NOT_SHIELDED loses 'ct1-zama'");
m('T19-notshielded-cleartext', TM, T_TERMS, "const NOT_SHIELDED = ['ct1-zama', 'ctm-cleartext'];", "const NOT_SHIELDED = ['ct1-zama'];", "NOT_SHIELDED loses 'ctm-cleartext'");
m('T20-notshielded-empty', TM, T_TERMS, "const NOT_SHIELDED = ['ct1-zama', 'ctm-cleartext'];", 'const NOT_SHIELDED: string[] = [];', 'NOT_SHIELDED empty');
m('T21-notshielded-flip', TM, T_TERMS, 'check(!NOT_SHIELDED.includes(protocolId)', 'check(NOT_SHIELDED.includes(protocolId)', 'NOT_SHIELDED check flipped');
m('T22-fhe-protocol', TM, T_TERMS, "if (mode === 'confidential-fhe') check(protocolId === FHE_PROTOCOL, INVALID, 'wrong protocol for this mode');", "if (mode === 'confidential-fhe') check(true, INVALID, 'wrong protocol for this mode');", 'FHE terms may name any protocol');
m('T23-fhe-protocol-const', TM, T_TERMS, "const FHE_PROTOCOL = 'ct1-zama';", "const FHE_PROTOCOL = 'ct1-zama2';", 'FHE protocol id constant changed');
m('T24-standard-asset', TM, T_TERMS, "    check(value === null, INVALID, 'standard terms carry no asset');\n", '', 'standard terms may carry an asset');
m('T25-standard-asset-undef', TM, T_TERMS, "check(value === null, INVALID, 'standard terms carry no asset');", "check(value === null || value === undefined, INVALID, 'standard terms carry no asset');", 'standard asset undefined accepted');
m('T26-asset-keys', TM, T_TERMS, "exactRecord(value, ['manifestDigest', 'protocolId'], [], INVALID)", "exactRecord(value, ['manifestDigest', 'protocolId'], ['manifestDigest', 'protocolId'], INVALID)", 'asset keys all optional');
m('T27-protocol-len', TM, T_TERMS, "  check(protocolId.length <= MAX_PROTOCOL_ID_LENGTH, INVALID, 'invalid string field');\n", '', 'protocol id length unchecked');
m('T28-protocol-len-const', TM, T_TERMS, 'const MAX_PROTOCOL_ID_LENGTH = 64;', 'const MAX_PROTOCOL_ID_LENGTH = 65;', 'protocol id max length 64 -> 65');
m('T29-schema', TM, T_TERMS, "  check(r['schema'] === CONFIDENTIAL_TERMS_SCHEMA, INVALID, 'unknown schema');\n", '', 'schema unchecked');
m('T30-version', TM, T_TERMS, "  check(r['version'] === 1, INVALID, 'unknown version');\n", '', 'version unchecked');
m('T31-chain-min', TM, T_TERMS, "intIn(r['chainId'], 1, Number.MAX_SAFE_INTEGER, INVALID)", "intIn(r['chainId'], 0, Number.MAX_SAFE_INTEGER, INVALID)", 'chain id 0 accepted');
m('T32-mode', TM, T_TERMS, "  check(isPrivacyModeId(mode), INVALID, 'unknown privacy mode');\n", '', 'unknown privacy mode accepted');
m('T33-point', TM, T_TERMS, '    secp256k1.Point.fromHex(signerPublicKey);\n', '    void signerPublicKey;\n', 'signer key not checked to be a curve point');
m('T34-pubkey-regex', TM, T_TERMS, 'const PUBKEY = /^(?:02|03)[0-9a-f]{64}$/;', 'const PUBKEY = /^(?:02|03|04)[0-9a-f]{64}$/;', 'signer key prefix 04 accepted');
m('T35-digest-regex', TM, T_TERMS, 'const DIGEST = /^0x[0-9a-f]{64}$/;', 'const DIGEST = /^0x[0-9a-fA-F]{64}$/;', 'uppercase invoice digest accepted');
m('T36-manifest-regex', TM, T_TERMS, 'const MANIFEST_DIGEST = /^(?:sha256|keccak256):[0-9a-f]{64}$/;', 'const MANIFEST_DIGEST = /^(?:sha256|keccak256):[0-9a-f]{0,64}$/;', 'manifest digest may be short');
m('T37-size-cap', TM, T_TERMS, "  check(new TextEncoder().encode(text).byteLength <= MAX_TERMS_JSON_BYTES, INVALID, 'terms too large');\n", '', 'terms size cap dropped');
m('T38-size-cap-off', TM, T_TERMS, 'byteLength <= MAX_TERMS_JSON_BYTES', 'byteLength < MAX_TERMS_JSON_BYTES', 'terms size cap off by one');
m('T39-size-cap-bytes', TM, T_TERMS, 'new TextEncoder().encode(text).byteLength <= MAX_TERMS_JSON_BYTES', 'text.length <= MAX_TERMS_JSON_BYTES', 'terms size measured in UTF-16 units not bytes');
m('T40-parse-verify', TM, T_TERMS, '  return verifiedTerms(parsed);', '  return parsed as ConfidentialTerms;', 'parse: terms not verified');
m('T41-export-verify', TM, T_TERMS, '  return canonicalize(verifiedTerms(terms));', '  return canonicalize(terms);', 'export: terms not verified');
m('T42-resolve-null', TM, T_TERMS, 'if (terms === undefined) return', 'if (terms === undefined || terms === null) return', 'null terms read as absent (downgrade)');
m('T43-resolve-falsy', TM, T_TERMS, 'if (terms === undefined) return', 'if (!terms) return', 'falsy terms read as absent (downgrade)');
m('T44-resolve-always', TM, T_TERMS, 'if (terms === undefined) return', 'if (true) return', 'terms always read as absent');
m('T45-settle-bound-known', TM, T_TERMS, 'check(isPrivacyModeId(bound) && isPrivacyModeId(offered),', 'check(isPrivacyModeId(bound),', 'settlement: offered mode id unchecked');
m('T46-settle-bound-known2', TM, T_TERMS, 'check(isPrivacyModeId(bound) && isPrivacyModeId(offered),', 'check(isPrivacyModeId(offered),', 'settlement: bound mode id unchecked');
m('T47-settle-array', TM, T_TERMS, "  check(Array.isArray(selectable), 'P13_UNSUPPORTED', 'invalid selectable list');\n", '', 'settlement: selectable list shape unchecked');
m('T48-settle-available', TM, T_TERMS, "  check(ids.includes(bound) && available.includes(bound), 'P13_MODE_UNAVAILABLE', 'the required privacy mode is not available');\n", '', 'settlement: availability unchecked');
m('T49-settle-available-offered', TM, T_TERMS, 'check(ids.includes(bound) && available.includes(bound), ', 'check(ids.includes(offered) && available.includes(offered), ', 'settlement: availability checked for the offered mode');
m('T50-settle-equal', TM, T_TERMS, "  check(offered === bound, 'P13_MODE_MISMATCH', 'the offered privacy mode differs from the required one');\n", '', 'settlement: offered==bound unchecked');
m('T51-settle-equal-flip', TM, T_TERMS, 'check(offered === bound,', 'check(offered !== bound,', 'settlement: equality flipped');
m('T52-settle-return', TM, T_TERMS, '  return bound;\n}', '  return offered;\n}', 'settlement returns the offered mode');
m('T53-settle-descriptor', TM, T_TERMS, "typeof m === 'string' ? m : (m as { id?: unknown } | null)?.id", "typeof m === 'string' ? m : bound", 'settlement: descriptor ids ignored (any object counts as available)');

// ---------------------------------------------------------------- modes.ts
const MD = SRC.modes;
m('M01-select-filter', MD, T_MODES, "privacyModes().filter((m) => m.availability.state === 'available')", 'privacyModes()', 'selectableModes: availability filter dropped');
m('M02-select-flip', MD, T_MODES, "m.availability.state === 'available'", "m.availability.state !== 'available'", 'selectableModes: filter flipped');
m('M03-fhe-available', MD, T_MODES, "availability: { state: 'unavailable', reasonKey: 'P13_MODE_FHE_UNAVAILABLE' }", "availability: { state: 'available', reasonKey: 'P13_MODE_FHE_UNAVAILABLE' }", 'FHE mode marked available');
m('M04-zk-available', MD, T_MODES, "availability: { state: 'unavailable', reasonKey: 'P13_MODE_ZK_UNAVAILABLE' }", "availability: { state: 'available', reasonKey: 'P13_MODE_ZK_UNAVAILABLE' }", 'shielded-zk mode marked available');
m('M05-std-unavailable', MD, T_MODES, "availability: { state: 'available', reasonKey: 'P13_MODE_STANDARD_AVAILABLE' }", "availability: { state: 'unavailable', reasonKey: 'P13_MODE_STANDARD_AVAILABLE' }", 'standard mode marked unavailable');
m('M06-forbidden-check', MD, T_MODES, "  check(findForbiddenWording(text) === null, 'P13_UNSUPPORTED', 'copy makes a forbidden claim');\n", '', 'line(): forbidden-wording check dropped');
m('M07-forbidden-flip', MD, T_MODES, 'findForbiddenWording(text) === null', 'findForbiddenWording(text) !== null', 'line(): forbidden-wording check flipped');
m('M08-forbidden-text', MD, T_MODES, 'const text = copyText(key) ?? \'\';\n  check(findForbiddenWording(text)', 'const text = copyText(key) ?? \'\';\n  check(findForbiddenWording(key)', 'line(): forbidden wording checked on the key not the text');
m('M09-known-key', MD, T_MODES, "  check(isKnownCopyKey(key), 'P13_UNSUPPORTED', 'unknown copy key');\n", '', 'line(): unknown copy key not refused');
m('M10-isid-typeof', MD, T_MODES, "return typeof value === 'string' && (PRIVACY_MODE_IDS", 'return (PRIVACY_MODE_IDS', 'isPrivacyModeId: drop string check (includes() never coerces: expected equivalent)');
m('M11-digest-check', MD, T_MODES, "  check(d !== null && typeof d === 'object' && isPrivacyModeId(d.id), 'P13_UNSUPPORTED', 'unknown privacy mode');\n", '', 'modeDisclosureDigest: unknown mode unchecked');
m('M12-digest-keys', MD, T_MODES, "  check(Array.isArray(keys) && keys.every((k): k is string => typeof k === 'string' && isKnownCopyKey(k)), 'P13_UNSUPPORTED', 'unknown copy key');\n", '', 'modeDisclosureDigest: descriptor copy keys unchecked');
m('M13-digest-lines', MD, T_MODES, 'lines: (keys as readonly string[]).map((key) => ({ key, text: copyText(key) ?? \'\' }))', 'lines: []', 'modeDisclosureDigest: line text not covered by the digest');
m('M14-modes-count', MD, T_MODES, "Object.freeze(['standard', 'confidential-fhe', 'shielded-zk'] as const)", "Object.freeze(['standard', 'confidential-fhe', 'shielded-zk', 'hybrid'] as const)", 'a fourth mode id (hybrid)');

// ---------------------------------------------------------------- phase E (P13-25 .. P13-30), re-qualification
// zama-sdk.ts: decrypt-only sessions, key read-back, gateway verifying contracts, deadlines.
m('S47-decrypt-only-false', S, T_SDK, "const decryptOnly = purpose === 'decrypt';", 'const decryptOnly = false;', 'decryptOnly always false (a decrypt session loads the key and may encrypt)');
m('S48-decrypt-only-true', S, T_SDK, "const decryptOnly = purpose === 'decrypt';", 'const decryptOnly = true;', 'decryptOnly always true (no session loads the key or encrypts)');
m('S49-decrypt-only-default', S, T_SDK, "const decryptOnly = purpose === 'decrypt';", "const decryptOnly = purpose !== 'encrypt';", 'an absent or unknown purpose is read as decrypt-only (not fail closed)');
del('S50-decrypt-only-refusal', S, T_SDK, "        if (decryptOnly) throw new CtError('BACKEND_UNAVAILABLE', 'session was opened for decryption only');\n", "drop the 'session was opened for decryption only' refusal");
m('S51-keyinuse-call', S, T_SDK, "          keyInUse ??= assertKeyInUse(zama, fheKey).catch((e: unknown) => {\n            keyInUse = undefined;\n            throw e;\n          });\n          await keyInUse;\n", '', 'encrypt: key read-back (assertKeyInUse) never called');
m('S52-keyinuse-pub-drop', S, T_SDK, "  if (sha256(publicKey) !== pins.publicKeySha256) throw new CtError('MANIFEST_MISMATCH', 'FHE public key in use does not match the pinned digest');\n", '', 'assertKeyInUse: drop public-key digest compare');
m('S53-keyinuse-crs-drop', S, T_SDK, "  if (sha256(crs) !== pins.crsSha256) throw new CtError('MANIFEST_MISMATCH', 'FHE CRS in use does not match the pinned digest');\n", '', 'assertKeyInUse: drop CRS digest compare');
m('S54-keyinuse-pub-flip', S, T_SDK, 'sha256(publicKey) !== pins.publicKeySha256', 'sha256(publicKey) === pins.publicKeySha256', 'assertKeyInUse: flip public-key digest compare');
m('S55-keyinuse-crs-flip', S, T_SDK, 'sha256(crs) !== pins.crsSha256', 'sha256(crs) === pins.crsSha256', 'assertKeyInUse: flip CRS digest compare');
m('S56-keyinuse-pub-uses-crs', S, T_SDK, 'sha256(publicKey) !== pins.publicKeySha256', 'sha256(publicKey) !== pins.crsSha256', 'assertKeyInUse: public key compared against the CRS pin');
m('S57-keyinuse-crs-uses-pub', S, T_SDK, 'sha256(crs) !== pins.crsSha256', 'sha256(crs) !== pins.publicKeySha256', 'assertKeyInUse: CRS compared against the public-key pin');
m('S58-keyinuse-sticky', S, T_SDK, "          keyInUse ??= assertKeyInUse(zama, fheKey).catch((e: unknown) => {\n            keyInUse = undefined;\n", "          keyInUse ??= assertKeyInUse(zama, fheKey).catch((e: unknown) => {\n", 'key read-back: a failed check is remembered (later encrypts reuse the failure)');
m('S59-keyinuse-every-time', S, T_SDK, 'keyInUse ??= assertKeyInUse(zama, fheKey)', 'keyInUse = assertKeyInUse(zama, fheKey)', 'key read-back repeated before every encrypt (not once per session)');
m('S60-keyinuse-shape', S, T_SDK, "    if (!(b instanceof Uint8Array) || b.byteLength === 0 || b.byteLength > MAX_KEY_BYTES) {\n      throw new CtError('BACKEND_UNAVAILABLE', 'FHE key material in use has an unexpected shape');\n    }\n", '', 'assertKeyInUse: read-back shape unchecked');
m('S61-keyinuse-fetch-error', S, T_SDK, "  } catch {\n    throw new CtError('BACKEND_UNAVAILABLE', 'could not read back the FHE key material in use');\n", "  } catch (e) {\n    throw e;\n", 'assertKeyInUse: raw read-back failure surfaced');
m('S62-gateway-decryption', S, T_SDK, "    addr(p['verifyingContractAddressDecryption']) === addr(entry.gateway.decryption) &&\n", '', 'preset: gateway decryption verifying contract unchecked');
m('S63-gateway-inputverification', S, T_SDK, "    addr(p['verifyingContractAddressInputVerification']) === addr(entry.gateway.inputVerification) &&\n", '', 'preset: gateway input-verification verifying contract unchecked');
m('S64-gateway-decryption-swap', S, T_SDK, "addr(p['verifyingContractAddressDecryption']) === addr(entry.gateway.decryption)", "addr(p['verifyingContractAddressDecryption']) === addr(entry.gateway.inputVerification)", 'preset: decryption verifying contract compared against the input-verification pin');
m('S65-gateway-inputverification-swap', S, T_SDK, "addr(p['verifyingContractAddressInputVerification']) === addr(entry.gateway.inputVerification)", "addr(p['verifyingContractAddressInputVerification']) === addr(entry.gateway.decryption)", 'preset: input-verification verifying contract compared against the decryption pin');
m('S66-loader-deadline', S, T_SDK, 'raw = await withDeadline(() => p.load(), p.loadTimeoutMs ?? DEFAULT_KEY_LOAD_TIMEOUT_MS, () => expired);', 'raw = await p.load();', 'key loader without a deadline');
del('S67-loader-expired-passthrough', S, T_SDK, '    if (e === expired) throw expired;\n', 'loader deadline reported as the generic load failure');
m('S68-loader-timeout-unchecked', S, T_SDK, "assertTimeoutMs(p.loadTimeoutMs, 'FHE key loadTimeoutMs')", 'p.loadTimeoutMs', 'loadTimeoutMs not validated');
m('S69-loader-timeout-default', S, T_SDK, 'p.loadTimeoutMs === undefined ? DEFAULT_KEY_LOAD_TIMEOUT_MS : assertTimeoutMs', 'p.loadTimeoutMs === undefined ? 1 : assertTimeoutMs', 'default loader deadline of 1 ms');
m('S70-loader-timeout-const', S, T_SDK, 'export const DEFAULT_KEY_LOAD_TIMEOUT_MS = 240_000;', 'export const DEFAULT_KEY_LOAD_TIMEOUT_MS = 2_400_000;', 'default loader deadline 4 min -> 40 min');
m('S71-keyid-checked-after', S, T_SDK, "  const publicKeyId = keyId(r['publicKeyId']);\n  const crsId = keyId(r['crsId']);\n", "  const publicKeyId = r['publicKeyId'] as string;\n  const crsId = r['crsId'] as string;\n", 'loader result: key ids unchecked');

// zama.ts: purposes, deadlines, close handling.
m('Z17-purpose-encrypt', Z, T_ZAMA, "{ chainId: p.chainId, purpose: 'encrypt' },", '{ chainId: p.chainId },', 'encryptAmount: purpose not stated (the default SDK port reads an absent purpose as encrypt, but a port is told what the session is for)');
m('Z18-purpose-encrypt-decrypt', Z, T_ZAMA, "{ chainId: p.chainId, purpose: 'encrypt' },", "{ chainId: p.chainId, purpose: 'decrypt' },", 'encryptAmount opens a decrypt-only session');
m('Z19-purpose-userdecrypt', Z, T_ZAMA, "{ chainId: p.chainId, stealthKey: key, purpose: 'decrypt' },", "{ chainId: p.chainId, stealthKey: key, purpose: 'encrypt' },", 'userDecrypt opens an encrypting session (loads the FHE key)');
m('Z20-purpose-userdecrypt-drop', Z, T_ZAMA, "{ chainId: p.chainId, stealthKey: key, purpose: 'decrypt' },", '{ chainId: p.chainId, stealthKey: key },', 'userDecrypt: purpose not stated (loads the FHE key)');
m('Z21-purpose-finalize', Z, T_ZAMA, "{ chainId: p.chainId, purpose: 'decrypt' },", "{ chainId: p.chainId, purpose: 'encrypt' },", 'finalizeUnwrap opens an encrypting session (loads the FHE key)');
m('Z22-purpose-finalize-drop', Z, T_ZAMA, "{ chainId: p.chainId, purpose: 'decrypt' },", '{ chainId: p.chainId },', 'finalizeUnwrap: purpose not stated (loads the FHE key)');
m('Z23-open-deadline', Z, T_ZAMA, '    session = await openWithDeadline(port, o, openTimeoutMs);\n', '    session = await port.open(o);\n', 'port.open without a deadline');
m('Z24-open-late-close', Z, T_ZAMA, '    await closeQuietly(late);\n', '', 'a session that opens within the extra wait after its deadline is not closed before the call rejects');
m('Z25-close-not-awaited', Z, T_ZAMA, '    await closeQuietly(session);\n', '    void closeQuietly(session);\n', 'withSession: closeQuietly not awaited');
m('Z26-close-async-not-awaited', Z, T_ZAMA, 'await withDeadline(() => Promise.resolve().then(() => session.close()), CLOSE_TIMEOUT_MS,', 'await withDeadline(() => Promise.resolve(void session.close()), CLOSE_TIMEOUT_MS,', 'closeQuietly: asynchronous close not awaited (its rejection is unhandled)');
m('Z27-close-deadline', Z, T_ZAMA, 'const CLOSE_TIMEOUT_MS = 10_000;', 'const CLOSE_TIMEOUT_MS = 2_000_000_000;', 'a close that never settles is never abandoned');
m('Z28-close-swallow', Z, T_ZAMA, "  } catch {\n    // Best effort: the session is unusable either way, and its raw error must not surface.\n  }\n}\n\n/**\n * @internal Opens a session within", "  } catch (e) {\n    throw e;\n  }\n}\n\n/**\n * @internal Opens a session within", 'closeQuietly: close failure surfaced');
m('Z29-open-timeout-default', Z, T_ZAMA, 'options.openTimeoutMs === undefined ? DEFAULT_OPEN_TIMEOUT_MS : assertTimeoutMs(options.openTimeoutMs, \'openTimeoutMs\')', 'DEFAULT_OPEN_TIMEOUT_MS', 'openTimeoutMs option ignored');
m('Z30-open-timeout-unchecked', Z, T_ZAMA, "assertTimeoutMs(options.openTimeoutMs, 'openTimeoutMs')", 'options.openTimeoutMs', 'openTimeoutMs not validated');
m('Z31-timeout-max', Z, T_ZAMA, ' && v <= MAX_TIMEOUT_MS, `${name}', ', `${name}', 'assertTimeoutMs: no upper bound (a timer above 2^31-1 ms fires at once)');
m('Z32-timeout-zero', Z, T_ZAMA, '&& Number.isFinite(v) && v > 0 &&', '&& Number.isFinite(v) && v >= 0 &&', 'assertTimeoutMs: 0 accepted');
m('Z33-timeout-finite', Z, T_ZAMA, 'Number.isFinite(v) && v > 0', 'v > 0', 'assertTimeoutMs: isFinite dropped (v > 0 and v <= MAX_TIMEOUT_MS already refuse NaN and both infinities: expected equivalent)');
m('Z34-deadline-late', Z, T_ZAMA, '          late?.(value);\n', '', 'withDeadline: a late result is not handed to `late`');
m('Z35-deadline-expired-flag', Z, T_ZAMA, '        if (!expired) {\n          resolve(value);\n          return;\n        }\n', '        resolve(value);\n        return;\n', 'withDeadline: a late result is also treated as in time (late handler never runs)');

// terms.ts: verified snapshot, settlement availability from the catalogue.
m('T54-settle-catalogue', TM, T_TERMS, 'check(ids.includes(bound) && available.includes(bound), ', 'check(ids.includes(bound), ', 'settlement: catalogue availability check dropped (caller list decides)');
m('T55-settle-caller-list', TM, T_TERMS, 'check(ids.includes(bound) && available.includes(bound), ', 'check(available.includes(bound), ', 'settlement: caller list ignored (it can no longer narrow)');
m('T56-settle-catalogue-offered', TM, T_TERMS, 'check(ids.includes(bound) && available.includes(bound), ', 'check(ids.includes(bound) && available.includes(offered), ', 'settlement: catalogue availability checked for the offered mode');
m('T57-bind-reread-mode', TM, T_TERMS, 'return Object.freeze({ privacyMode: t.privacyMode, asset: t.asset, signerPublicKey: t.signerPublicKey });', 'return Object.freeze({ privacyMode: (terms as ConfidentialTerms).privacyMode, asset: t.asset, signerPublicKey: t.signerPublicKey });', 'bind: the mode is re-read from the caller object after verification');
m('T58-bind-reread-asset', TM, T_TERMS, 'return Object.freeze({ privacyMode: t.privacyMode, asset: t.asset, signerPublicKey: t.signerPublicKey });', 'return Object.freeze({ privacyMode: t.privacyMode, asset: (terms as ConfidentialTerms).asset, signerPublicKey: t.signerPublicKey });', 'bind: the asset is re-read from the caller object after verification');
m('T59-bind-reread-signer', TM, T_TERMS, 'return Object.freeze({ privacyMode: t.privacyMode, asset: t.asset, signerPublicKey: t.signerPublicKey });', 'return Object.freeze({ privacyMode: t.privacyMode, asset: t.asset, signerPublicKey: (terms as ConfidentialTerms).signerPublicKey });', 'bind: the signer key is re-read from the caller object after verification');
m('T60-bind-reread-all', TM, T_TERMS, 'return Object.freeze({ privacyMode: t.privacyMode, asset: t.asset, signerPublicKey: t.signerPublicKey });', 'return Object.freeze({ privacyMode: (terms as ConfidentialTerms).privacyMode, asset: (terms as ConfidentialTerms).asset, signerPublicKey: (terms as ConfidentialTerms).signerPublicKey });', 'bind: mode, asset and signer re-read from the caller object after verification');
m('T61-bind-reread-checks', TM, T_TERMS, "  check(t.signerPublicKey === signer, 'P13_TERMS_MISMATCH'", "  check((terms as ConfidentialTerms).signerPublicKey === signer, 'P13_TERMS_MISMATCH'", 'bind: the signer compare reads the caller object, not the snapshot');
m('T62-verified-returns-input', TM, T_TERMS, "  check(t !== undefined, INVALID, 'terms do not verify');\n  return t;", "  check(t !== undefined, INVALID, 'terms do not verify');\n  return value as ConfidentialTerms;", 'verifiedTerms returns the caller object, not the snapshot');
m('T63-snapshot-freeze', TM, T_TERMS, 'return Object.freeze({ ...payload, asset: payload.asset === null ? null : Object.freeze({ ...payload.asset }), signature });', 'return { ...payload, asset: payload.asset === null ? null : { ...payload.asset }, signature };', 'snapshot not frozen');
m('T64-snapshot-asset-copy', TM, T_TERMS, 'asset: payload.asset === null ? null : Object.freeze({ ...payload.asset }), signature });', 'asset: payload.asset, signature });', 'snapshot asset is not a separate frozen copy');
m('T65-snapshot-payload-copy', TM, T_TERMS, 'validatePayload(Object.fromEntries(PAYLOAD_KEYS.map((key) => [key, o[key]])))', 'validatePayload(value)', 'snapshot: payload validated from the caller object, not from the captured fields');
m('T66-snapshot-digest-input', TM, T_TERMS, 'confidentialTermsDigest(payload), hexToBytes(payload.signerPublicKey)', 'confidentialTermsDigest(value as ConfidentialTermsPayload), hexToBytes(payload.signerPublicKey)', 'snapshot: signature checked over a digest of the caller object');
m('T67-resolve-uses-bound', TM, T_TERMS, '  return bindTermsToInvoice(terms, signedInvoice).privacyMode;', '  return (terms as ConfidentialTerms).privacyMode;', 'resolve: mode read from the caller object, terms never bound');

// store.ts: transaction claims (P13-29).
m('ST01-update-verdict-hash', SRC.store, T_STORE, "    if (settles(patch.state)) check(txHash !== undefined, 'P13_TRANSITION', 'a verdict needs a recorded transaction hash');\n", '', 'update: verified or reverted without a transaction hash accepted');
m('ST02-update-claim-ignored', SRC.store, T_STORE, "check(await this.#claimTx(txHash, recordId), 'P13_RECORD_CONFLICT', 'transaction already belongs to another record');", 'await this.#claimTx(txHash, recordId);', 'update: claim result ignored (another record may settle the same hash)');
m('ST03-update-claim-never', SRC.store, T_STORE, "check(await this.#claimTx(txHash, recordId), 'P13_RECORD_CONFLICT', 'transaction already belongs to another record');", 'void txHash;', 'update: the transaction is never claimed');
m('ST04-update-claim-first-only', SRC.store, T_STORE, 'if (txHash !== undefined && (knownTx === undefined || settles(patch.state)))', 'if (txHash !== undefined && knownTx === undefined)', 'update: no claim check when a verdict is filed');
m('ST05-update-claim-verdict-only', SRC.store, T_STORE, 'if (txHash !== undefined && (knownTx === undefined || settles(patch.state)))', 'if (txHash !== undefined && settles(patch.state))', 'update: no claim when the hash is first recorded');
m('ST06-update-claim-always', SRC.store, T_STORE, 'if (txHash !== undefined && (knownTx === undefined || settles(patch.state)))', 'if (txHash !== undefined)', 'update: claim re-checked on every transition that carries a hash (blocks a reorg rollback)');
m('ST07-import-claim-insert', SRC.store, T_STORE, 'if (incomingTx !== undefined && !(await this.#claimTx(incomingTx, record.recordId))) conflicts += 1;', 'if (false) conflicts += 1;', 'importBackup: no claim when a record is inserted');
m('ST08-import-claim-replace', SRC.store, T_STORE, 'const claimed = safe && (incomingTx === undefined || (await this.#claimTx(incomingTx, record.recordId)));', 'const claimed = safe;', 'importBackup: no claim when an older record is replaced');
m('ST09-import-verdict-hash', SRC.store, T_STORE, '      if (settles(record.state) && incomingTx === undefined) {\n        conflicts += 1;\n        continue;\n      }\n', '', 'importBackup: a verdict without a transaction hash imported');
m('ST10-claim-key-namespace-digest', SRC.store, T_STORE, 'stringToBytes(`${this.#namespace}\\n${txHash}`)', 'stringToBytes(`${txHash}`)', 'claim key digest not bound to the namespace');
m('ST11-claim-key-namespace-prefix', SRC.store, T_STORE, '`${this.#namespace}/tx-${sha256(', '`tx-${sha256(', 'claim key without the namespace prefix (claims shared across profiles)');
m('ST12-claim-holder-compare', SRC.store, T_STORE, 'return equalBytes(await this.#sealer.open(aad, held), hexToBytes(recordId));', 'return (await this.#sealer.open(aad, held)).length > 0;', 'claim: any readable claim counts as held by this record');
m('ST13-claim-unreadable', SRC.store, T_STORE, 'return false; // unreadable claim: keep it, refuse', 'return true; // unreadable claim: keep it, refuse', 'claim: an unreadable claim counts as held by this record');
m('ST14-claim-vanished', SRC.store, T_STORE, 'if (held === undefined) return false; // vanished between the two calls: let the caller retry rather than assume', 'if (held === undefined) return true;', 'claim: a claim that vanished counts as won');
m('ST15-claim-cas', SRC.store, T_STORE, 'if (await this.#kv.compareAndSet(key, undefined, mine)) return true;\n', '', 'claim: not written (the first record never holds the hash)');
m('ST16-claim-aad', SRC.store, T_STORE, 'return new TextEncoder().encode(`${CLAIM_DOMAIN}${claimKey}`);', 'return new TextEncoder().encode(CLAIM_DOMAIN);', 'claim value not bound to its key (a claim can be moved to another hash)');
m('ST17-create-no-hash', SRC.store, T_STORE, "    check(r.evidence?.txHash === undefined, 'P13_RECORD_INVALID', 'new records carry no transaction hash');\n", '', 'create: a new record may carry a transaction hash (recorded without a claim)');
m('ST18-settles-verified-only', SRC.store, T_STORE, "const settles = (s: P13State): boolean => s === 'verified' || s === 'reverted';", "const settles = (s: P13State): boolean => s === 'verified';", 'settles(): reverted is not a verdict');
m('ST19-settles-reverted-only', SRC.store, T_STORE, "const settles = (s: P13State): boolean => s === 'verified' || s === 'reverted';", "const settles = (s: P13State): boolean => s === 'reverted';", 'settles(): verified is not a verdict');

// copy.ts: forbidden wording (P13-30).
// ---------------------------------------------------------------- R3 fixes (claim salt, open abort)
m('ST20-claim-salt-unused', SRC.store, T_STORE, 'concat([stringToBytes(CLAIM_DOMAIN), salt, stringToBytes(', 'concat([stringToBytes(CLAIM_DOMAIN), stringToBytes(', 'claim key digest does not cover the claim salt (a key-name reader can test public hashes)');
m('ST21-salt-cas-ignored', SRC.store, T_STORE, 'if (await this.#kv.compareAndSet(key, undefined, await this.#sealer.seal(aad, fresh))) return fresh;\n', 'await this.#kv.compareAndSet(key, undefined, await this.#sealer.seal(aad, fresh));\n    if (fresh.length > 0) return fresh;\n', 'salt: compare-and-set result ignored (a tab that lost the race keeps its own salt)');
m('ST22-salt-key-listed', SRC.store, T_STORE, '.filter((k) => k.startsWith(prefix) && RECORD_ID_RE.test(k.slice(prefix.length)));', '.filter((k) => k.startsWith(prefix) && (RECORD_ID_RE.test(k.slice(prefix.length)) || k === this.#saltKey()));', 'salt key included in record listing, counts, export and the record cap');
m('ST23-salt-not-cached', SRC.store, T_STORE, '    if (this.#salt !== undefined) return Promise.resolve(this.#salt);\n', '', 'salt not cached per store instance (re-created or re-read for every claim)');
m('ST24-salt-aad', SRC.store, T_STORE, 'new TextEncoder().encode(`${SALT_DOMAIN}${key}`)', 'new TextEncoder().encode(SALT_DOMAIN)', 'salt value not bound to its key (a salt can be moved to another namespace)');
m('ST25-salt-length', SRC.store, T_STORE, "    check(salt.length === SALT_BYTES, 'P13_RECORD_CONFLICT', 'claim salt unreadable');\n", '', 'salt of the wrong length accepted');
m('ST26-salt-failure-remembered', SRC.store, T_STORE, '        this.#saltLoading = undefined; // a failure is not remembered: the next claim reads again\n', '', 'a failed salt load is remembered (the store never recovers)');
m('ST27-import-salt-late', SRC.store, T_STORE, "    if (staged.some((s) => s.record.evidence?.txHash !== undefined)) await this.#claimSalt();\n", '', 'importBackup: salt read only at the first claim (an unreadable salt refuses a half-written import)');
m('ST28-salt-size', SRC.store, T_STORE, 'const SALT_BYTES = 32;', 'const SALT_BYTES = 16;', 'claim salt 32 -> 16 bytes');
m('ST29-salt-failure-open', SRC.store, T_STORE, "      return fail('P13_RECORD_CONFLICT', 'claim salt unreadable');\n", '      return new Uint8Array(32);\n', 'an unopenable salt is replaced by a constant (claims keyed by nothing secret)');
m('ST30-salt-vanished', SRC.store, T_STORE, "    check(held !== undefined, 'P13_RECORD_CONFLICT', 'claim salt unreadable');\n", '', 'a salt that vanished after the lost compare-and-set is not refused (open() on the missing value throws inside the same try/catch and is refused with the same code and text: expected equivalent)');
m('ST31-salt-removed-claims', SRC.store, T_STORE, "      check(!claims, 'P13_RECORD_CONFLICT', 'claim salt unreadable');\n", '', 'a removed salt is silently recreated while claim keys exist, switching every recorded claim off');
m('Z36-abort-not-signalled', Z, T_ZAMA, '        controller.abort();\n', '', 'open deadline: the signal handed to port.open is never aborted');
m('Z37-no-wait-late-open', Z, T_ZAMA, 'if (expired && opening !== undefined) await settleLateOpen(opening);', 'if (expired && opening !== undefined) void settleLateOpen(opening);', 'open deadline: the call rejects without waiting for the late open (the key scope ends first)');
m('Z38-late-wait-unbounded', Z, T_ZAMA, "      CLOSE_TIMEOUT_MS,\n      () => new CtError('BACKEND_UNAVAILABLE', 'late session open timed out'),", "      2_000_000_000,\n      () => new CtError('BACKEND_UNAVAILABLE', 'late session open timed out'),", 'open deadline: the wait for a late open that never settles is never abandoned');
m('Z39-late-wait-short', Z, T_ZAMA, "      CLOSE_TIMEOUT_MS,\n      () => new CtError('BACKEND_UNAVAILABLE', 'late session open timed out'),", "      0,\n      () => new CtError('BACKEND_UNAVAILABLE', 'late session open timed out'),", 'open deadline: no extra wait (a late open is not waited for)');
m('Z40-late-after-wait-not-closed', Z, T_ZAMA, '      (s) => void closeQuietly(s),\n', '', 'a session that opens after the extra wait is not closed');
m('Z41-signal-not-passed', Z, T_ZAMA, 'port.open({ ...o, signal: controller.signal })', 'port.open(o)', 'port.open is not given the abort signal');
m('Z42-signal-lost-on-timeout', Z, T_ZAMA, '        expired = true;\n', '', 'open deadline: the timeout is not recorded (no wait, no close of the late session)');
m('S72-signal-never-checked', SRC.sdk, T_SDK, 'if (signal?.aborted === true) throw', 'if (false) throw', 'openSession: abort signal never checked');
m('S73-signal-after-load', SRC.sdk, T_SDK, '  const m = (await load(runtime)) as SdkModules;\n  assertLive(signal);\n', '  const m = (await load(runtime)) as SdkModules;\n', 'openSession: abort not checked after the SDK modules load');
m('S74-signal-after-pinned-key', SRC.sdk, T_SDK, ') : undefined;\n  assertLive(signal);\n', ') : undefined;\n', 'openSession: abort not checked after the pinned key loads');
m('S75-signal-at-open', SRC.sdk, T_SDK, '      assertLive(signal);\n      assertCtChain(chainId', '      assertCtChain(chainId', 'open: abort not checked before anything starts');
m('S76-signal-not-threaded', SRC.sdk, T_SDK, 'stealthKey, fheKey, purpose, signal),', 'stealthKey, fheKey, purpose, undefined),', 'open: the signal is not passed on to openSession');

m('W01-forbidden-link', SRC.copy, T_COPY, 'break(s|ing)?\\s+the\\s+(on[- ]?chain\\s+)?link|', '', 'FORBIDDEN: the "break(s/ing) the (on-chain) link" alternative dropped');
m('W02-forbidden-link-onchain', SRC.copy, T_COPY, 'break(s|ing)?\\s+the\\s+(on[- ]?chain\\s+)?link|', 'break(s|ing)?\\s+the\\s+link|', 'FORBIDDEN: "breaks the on-chain link" no longer matched');
m('W03-forbidden-link-inflect', SRC.copy, T_COPY, 'break(s|ing)?\\s+the\\s+(on[- ]?chain\\s+)?link|', 'breaks\\s+the\\s+(on[- ]?chain\\s+)?link|', 'FORBIDDEN: only "breaks" matched (not "break" or "breaking")');
m('W04-forbidden-link-hyphen', SRC.copy, T_COPY, 'break(s|ing)?\\s+the\\s+(on[- ]?chain\\s+)?link|', 'break(s|ing)?\\s+the\\s+(on-chain\\s+)?link|', 'FORBIDDEN: "onchain" and "on chain" spellings no longer matched');

export const MUTANTS = M;

// ---------------------------------------------------------------- runner
const USAGE = 'usage: mutate-security.mjs <copyRoot> [--out report.json] [--label name] [--killers] [--only id,id]';

/** A usage error: reported with the usage line, exit code 2. */
class UsageError extends Error {}

export function parseArgs(argv) {
  const a = { root: undefined, out: undefined, label: 'run', killers: false, only: undefined };
  const rest = [...argv];
  const value = (name) => {
    const v = rest.shift();
    if (v === undefined || v === '' || v.startsWith('--')) throw new UsageError(`missing value for ${name}`);
    return v;
  };
  while (rest.length > 0) {
    const t = rest.shift();
    if (t === '--out') a.out = value('--out');
    else if (t === '--label') a.label = value('--label');
    else if (t === '--killers') a.killers = true;
    else if (t === '--only') {
      const ids = value('--only').split(',').filter(Boolean);
      if (ids.length === 0) throw new UsageError('--only needs at least one mutant id');
      a.only = new Set(ids);
    } else if (t.startsWith('-')) throw new UsageError('unknown option');
    else if (a.root === undefined) a.root = t;
    else throw new UsageError('unexpected extra argument');
  }
  if (a.root === undefined) throw new UsageError('missing <copyRoot>');
  return a;
}

/** Ids requested with --only that no mutant carries (fixed text, so the ids are the only variable part). */
export function unknownMutantIds(only) {
  const known = new Set(M.map((x) => x.id));
  return [...only].filter((id) => !known.has(id));
}

// ---- self-mutation guard -------------------------------------------------------------------------------------------
function gitToplevel(dir) {
  try {
    return realpathSync(execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return undefined;
  }
}

/** Real path of `p` even when it (or its tail) does not exist yet: resolve the nearest existing ancestor. */
function realpathLoose(p) {
  const tail = [];
  let cur = resolve(p);
  while (!existsSync(cur)) {
    tail.unshift(basename(cur));
    const up = dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return join(realpathSync(cur), ...tail);
}

/**
 * Refuse a path that lies inside the checkout that holds this script (the git toplevel of this file, or the repository
 * root two levels above the package when git is unavailable). A separate git worktree has its own toplevel and a plain
 * copy has none, so both are allowed; symlinks are resolved first.
 */
export function assertOutsideMainCheckout(path) {
  const mainTop = gitToplevel(HERE) ?? realpathSync(resolve(MAIN_PKG, '..', '..'));
  const real = realpathLoose(path);
  const inside = (dir) => real === dir || real.startsWith(dir.endsWith(sep) ? dir : dir + sep);
  if (inside(mainTop)) {
    const ownTop = gitToplevel(dirname(real));
    if (ownTop === undefined || ownTop === mainTop) throw new Error('refusing to mutate files inside the checkout that holds this script; pass a disposable copy or a separate worktree');
  }
}

// ---- restore on interrupt --------------------------------------------------------------------------------------------
/** Files currently holding a mutant: path -> original text. Restored synchronously on exit, signal or crash. */
const active = new Map();

function restoreAll() {
  for (const [path, original] of active) {
    try {
      writeFileSync(path, original);
    } catch {
      // nothing more can be done here; the exit code is already non-zero on every path that reaches this
    }
    active.delete(path);
  }
}

/** Write `mutated` to `path` and return a function that restores `original` (idempotent). */
export function applyMutation(path, mutated, original) {
  active.set(path, original);
  writeFileSync(path, mutated);
  return () => {
    if (!active.has(path)) return;
    writeFileSync(path, original);
    active.delete(path);
  };
}

/** Child process groups started by runVitest, killed when the harness is interrupted. */
const children = new Set();
let handlersInstalled = false;

export function installRestoreHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;
  const killChildren = () => {
    for (const c of children) {
      try {
        process.kill(-c.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  };
  process.on('exit', () => {
    killChildren();
    restoreAll();
  });
  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    process.on(sig, () => {
      console.error(`interrupted by ${sig}; restoring the mutated file`);
      killChildren();
      restoreAll();
      process.exit(code);
    });
  }
  process.on('uncaughtException', (err) => {
    console.error(`harness error: ${err instanceof Error ? err.message : 'unknown'}`);
    killChildren();
    restoreAll();
    process.exit(1);
  });
}

// Asynchronous on purpose: a blocking spawnSync would starve the event loop and defer the signal handlers until the
// whole run had finished.
function runVitest(pkgDir, files) {
  return new Promise((resolveRun) => {
    const t0 = Date.now();
    const child = spawn('npx', ['vitest', 'run', ...files, '--coverage=false', '--bail=1', '--reporter=default'], {
      cwd: pkgDir,
      env: { ...process.env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // own process group, so an interrupt or a timeout can stop npx and the vitest workers together
    });
    children.add(child);
    const MAX = 64 * 1024 * 1024;
    let out = '';
    let timedOut = false;
    const take = (d) => {
      if (out.length < MAX) out += d;
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }, TIMEOUT_MS);
    const finish = (code) => {
      clearTimeout(timer);
      children.delete(child);
      const ms = Date.now() - t0;
      if (timedOut) return resolveRun({ status: 'timeout', ms, out });
      if (code === 0) return resolveRun({ status: 'survived', ms, out });
      const failedTests = /Tests\s+\d+ failed|FAIL\s+\S+\.test\.ts|AssertionError|AssertionError|expected .* to /.test(out) && /\bFAIL\b/.test(out);
      const killedBy = [...out.matchAll(/FAIL\s+(\S+\.test\.ts)/g)].map((x) => x[1]);
      resolveRun({ status: failedTests ? 'killed' : 'error', ms, out, killedBy: [...new Set(killedBy)] });
    };
    child.on('error', () => finish(1));
    child.on('close', (code) => finish(code));
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.only) {
    const unknown = unknownMutantIds(args.only);
    if (unknown.length > 0) throw new UsageError(`--only ids not found: ${unknown.join(', ')}`);
  }
  installRestoreHandlers();
  const root = resolve(args.root);
  const pkgDir = join(root, PKG_REL);
  if (!existsSync(pkgDir)) throw new Error(`not a repository copy: ${pkgDir}`);
  if (realpathSync(pkgDir) === realpathSync(MAIN_PKG)) throw new Error('refusing to mutate the repository that holds this script; pass a disposable copy');
  if (!existsSync(join(pkgDir, SRC.proof))) throw new Error(`not a repository copy: ${pkgDir}`);
  // Every file that may be written (mutated sources and copied killer tests) must resolve outside the main checkout.
  for (const rel of new Set([...M.map((x) => x.file), KILLER_GENERAL, KILLER_P13])) assertOutsideMainCheckout(join(pkgDir, rel));

  const killerFiles = [];
  if (args.killers) {
    for (const rel of [KILLER_GENERAL, KILLER_P13]) {
      const from = join(MAIN_PKG, rel);
      if (!existsSync(from)) continue;
      const to = join(pkgDir, rel);
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
      killerFiles.push(rel);
    }
  }
  const withKillers = (file, tests) => {
    if (!args.killers) return tests;
    const k = file.startsWith('src/future/p13/') ? KILLER_P13 : KILLER_GENERAL;
    return killerFiles.includes(k) ? [...tests, k] : tests;
  };

  const ids = new Set();
  for (const mu of M) {
    if (ids.has(mu.id)) throw new Error(`duplicate mutant id ${mu.id}`);
    ids.add(mu.id);
  }

  // Baseline: all mapped files unmutated must pass.
  const allTests = [...new Set(M.flatMap((x) => withKillers(x.file, x.tests)))];
  const base = await runVitest(pkgDir, allTests);
  if (base.status !== 'survived') {
    console.error(base.out.slice(-4000));
    throw new Error('baseline run is not green; aborting');
  }
  console.log(`baseline green (${allTests.length} test files, ${base.ms} ms)`);

  const results = [];
  for (const mu of M) {
    if (args.only && !args.only.has(mu.id)) continue;
    const path = join(pkgDir, mu.file);
    const original = readFileSync(path, 'utf8');
    const first = original.indexOf(mu.find);
    const count = first < 0 ? 0 : original.split(mu.find).length - 1;
    if (count !== 1) {
      results.push({ id: mu.id, file: mu.file, desc: mu.desc, status: 'invalid', note: `find matched ${count} times` });
      console.log(`${mu.id}: INVALID (matched ${count})`);
      continue;
    }
    const mutated = original.slice(0, first) + mu.repl + original.slice(first + mu.find.length);
    let res;
    const restore = applyMutation(path, mutated, original);
    try {
      res = await runVitest(pkgDir, withKillers(mu.file, mu.tests));
    } finally {
      restore();
    }
    if (readFileSync(path, 'utf8') !== original) throw new Error(`restore failed for ${mu.file}`);
    results.push({ id: mu.id, file: mu.file, desc: mu.desc, status: res.status, ms: res.ms, killedBy: res.killedBy ?? [], ...(res.status === 'error' ? { note: res.out.slice(-1500) } : {}) });
    console.log(`${mu.id}: ${res.status.toUpperCase()}${res.killedBy?.length ? ` by ${res.killedBy.join(',')}` : ''} (${res.ms} ms)`);
  }

  const count = (s) => results.filter((r) => r.status === s).length;
  const valid = results.filter((r) => r.status !== 'invalid');
  const killed = count('killed') + count('timeout');
  const summary = {
    label: args.label,
    killersIncluded: killerFiles,
    total: results.length,
    invalid: count('invalid'),
    killed: count('killed'),
    timeout: count('timeout'),
    error: count('error'),
    survived: count('survived'),
    scoreKilledOverValid: valid.length === 0 ? null : Number(((killed / valid.length) * 100).toFixed(2)),
  };
  console.log(JSON.stringify(summary));
  if (args.out) {
    mkdirSync(dirname(resolve(args.out)), { recursive: true });
    writeFileSync(resolve(args.out), `${JSON.stringify({ summary, results }, null, 2)}\n`);
  }
  const survivors = results.filter((r) => r.status === 'survived').map((r) => r.id);
  if (survivors.length > 0) console.log(`survivors: ${survivors.join(', ')}`);
  // A mutant that errored (not killed by a test) or was invalid (find no longer matches) is a harness problem, not a pass.
  const broken = results.filter((r) => r.status === 'error' || r.status === 'invalid').map((r) => r.id);
  if (broken.length > 0) {
    console.error(`harness problem: ${broken.length} mutant(s) ended as error or invalid: ${broken.join(', ')}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    const usage = err instanceof UsageError;
    console.error(`${err instanceof Error ? err.message : 'harness error'}${usage ? `\n${USAGE}` : ''}`);
    process.exit(usage ? 2 : 1);
  });
}
