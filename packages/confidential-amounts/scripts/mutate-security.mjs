#!/usr/bin/env node
/**
 * P13-22 mutation harness for the P13 / CT-1 security assertions.
 *
 * Usage: node scripts/mutate-security.mjs <copyRoot> [--out report.json] [--label name] [--killers] [--only id,id]
 *        node scripts/mutate-security.mjs <copyRoot> --check-anchors
 *
 * <copyRoot> is a DISPOSABLE copy of the repository: a separate git worktree (`git worktree add --detach <dir> HEAD`)
 * with `node_modules` symlinked from the main checkout. The harness refuses the checkout that holds this script and any
 * file that resolves into it (a symlinked `src` in the "copy" cannot reach the real sources). It applies one mutant at a
 * time (exact find/replace; `find` must match exactly once), runs the mapped test files with
 * `npx vitest run <files> --coverage=false --reporter=json` (no --bail: under --bail vitest can write the report while tests
 * are still running, and a killed mutant then reads as an error), classifies the result from the JSON report and
 * restores the file from the bytes read at start. The qualification property files and the qualification test utility
 * (`QUAL_FILES`) are always copied from this checkout into the copy, because they are part of the mapped tests; with
 * `--killers` the killer files (`src/security.mutants.test.ts`, `src/future/p13/security.mutants.test.ts`) are copied too
 * and added to the mapped files of their area. `--check-anchors` only verifies that every `find` matches exactly once.
 *
 * Statuses: killed (at least one test failed), survived (all mapped tests passed), timeout, error (non-zero exit with no
 * failed test, for example a transform or import error: NOT counted as killed), invalid (find did not match once).
 * Mutants marked `equivalent` carry the argument for why no test can tell them apart; they are reported separately.
 *
 * Exit codes: 0 only when the run completed with no invalid, error or timeout result and every survivor is a declared
 * equivalent mutant; 2 for a usage error (unknown option, missing value, empty or unmatched --only); 1 otherwise.
 * Interrupts: SIGINT, SIGTERM, SIGHUP and an uncaught exception restore the file being mutated and exit non-zero.
 * SIGKILL cannot be caught; if the harness is killed that way, discard the disposable copy.
 */
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAIN_PKG = resolve(HERE, '..');
const PKG_REL = 'packages/confidential-amounts';
const TIMEOUT_MS = 300_000;

const SRC = {
  artifacts: 'src/backends/zama-artifacts.ts',
  zama: 'src/backends/zama.ts',
  calldata: 'src/calldata.ts',
  sdk: 'src/backends/zama-sdk.ts',
  terms: 'src/future/p13/terms.ts',
  confidentialFile: 'src/future/p13/confidentialInvoiceFile.ts',
  modes: 'src/future/p13/modes.ts',
  copy: 'src/copy.ts',
  store: 'src/future/p13/store.ts',
};
const Q_CT1 = 'src/qual.ct1.test.ts';
const Q_SDK = 'src/qual.sdk-pins.test.ts';
const Q_TERMS = 'src/future/p13/qual.terms-modes.test.ts';
const Q_CLAIMS = 'src/future/p13/qual.claims.test.ts';
/** Test files of this checkout copied into the copy before any run (the qualification properties and their utility). */
const QUAL_FILES = ['src/qual.testutil.ts', Q_CT1, Q_SDK, Q_TERMS, Q_CLAIMS];
const T_ART = ['src/backends/zama-evidence.test.ts', 'src/backends/zama-artifacts.test.ts', Q_CT1];
const T_ZAMA = ['src/backends/zama-evidence.test.ts', 'src/zama.test.ts', 'src/zama.manifest.test.ts', Q_CT1];
const T_CALL = ['src/calldata.test.ts', 'src/zama.test.ts', 'src/cleartext.test.ts', Q_CT1];
const T_SDK = ['src/backends/zama-sdk.pins.test.ts', 'src/zama.manifest.test.ts', 'src/backends/zama-sdk.security-acceptance.test.ts', Q_SDK];
const T_TERMS = ['src/future/p13/terms.test.ts', 'src/future/p13/confidentialInvoice.test.ts', 'src/future/p13/confidentialInvoiceFile.test.ts', Q_TERMS];
const T_MODES = ['src/future/p13/modes.test.ts', 'src/future/p13/terms.test.ts', Q_TERMS];
const T_COPY = ['src/misc.test.ts', 'src/future/p13/modes.test.ts'];
const T_STORE = ['src/future/p13/settlement-claims.test.ts', 'src/future/p13/store.test.ts', Q_CLAIMS];
const KILLER_GENERAL = 'src/security.mutants.test.ts';
const KILLER_P13 = 'src/future/p13/security.mutants.test.ts';

/** @type {{id:string,file:string,find:string,repl:string,tests:string[],desc:string,equivalent?:string}[]} */
const M = [];
const m = (id, file, tests, find, repl, desc) => M.push({ id, file, find, repl, tests, desc });
const del = (id, file, tests, find, desc) => m(id, file, tests, find, '', desc);
/** A mutant argued to be equivalent: `why` says why no test can observe it. Still run and reported. */
const eq = (id, file, tests, find, repl, desc, why) => M.push({ id, file, find, repl, tests, desc, equivalent: why });

// ---------------------------------------------------------------- zama-artifacts.ts: CT-1 evidence checks (P13-15/16)
const A = SRC.artifacts;
m('A01-handle-regex', A, T_ART, "if (typeof handle !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(handle)) {", "if (typeof handle !== 'string') {", 'assertSdkHandle: drop the 32-byte hex shape check');
m('A02-handle-regex-long', A, T_ART, '!/^0x[0-9a-fA-F]{64}$/.test(handle)', '!/^0x[0-9a-fA-F]{64,}$/.test(handle)', 'assertSdkHandle: longer handles accepted');
m('A03-handle-chain-slice', A, T_ART, 'handle.slice(2 + 22 * 2, 2 + 30 * 2)', 'handle.slice(2 + 23 * 2, 2 + 30 * 2)', 'assertSdkHandle: chain id read from 7 bytes');
del('A04-handle-chain-drop', A, T_ART, "  if (chain !== BigInt(o.chainId)) throw new CtError(code, 'SDK handle is bound to another chain');\n", 'assertSdkHandle: drop the chain check');
m('A05-handle-chain-flip', A, T_ART, 'if (chain !== BigInt(o.chainId))', 'if (chain === BigInt(o.chainId))', 'assertSdkHandle: chain compare flipped');
del('A06-handle-type-drop', A, T_ART, "  if (b(30) !== FHE_TYPE_EUINT64) throw new CtError(code, 'SDK handle has the wrong ciphertext type');\n", 'assertSdkHandle: drop the euint64 type check');
m('A07-handle-type-const', A, T_ART, 'export const FHE_TYPE_EUINT64 = 5;', 'export const FHE_TYPE_EUINT64 = 4;', 'euint64 type id 5 -> 4');
del('A08-handle-version-drop', A, T_ART, "  if (b(31) !== FHE_HANDLE_VERSION) throw new CtError(code, 'SDK handle has an unsupported version');\n", 'assertSdkHandle: drop the version check');
m('A09-handle-version-const', A, T_ART, 'export const FHE_HANDLE_VERSION = 0;', 'export const FHE_HANDLE_VERSION = 1;', 'handle version 0 -> 1');
del('A10-handle-input-kind', A, T_ART, "  if (o.kind === 'input' && b(21) === FHE_COMPUTED_HANDLE_INDEX) throw new CtError(code, 'SDK input handle is a computed handle');\n", "assertSdkHandle: kind 'input' accepts a computed handle");
del('A11-handle-computed-kind', A, T_ART, "  if (o.kind === 'computed' && b(21) !== FHE_COMPUTED_HANDLE_INDEX) throw new CtError(code, 'handle is not a computed handle');\n", "assertSdkHandle: kind 'computed' accepts any index");
m('A12-computed-index-const', A, T_ART, 'export const FHE_COMPUTED_HANDLE_INDEX = 0xff;', 'export const FHE_COMPUTED_HANDLE_INDEX = 0xfe;', 'computed index 0xff -> 0xfe');
m('A13-handle-input-kind-flip', A, T_ART, "if (o.kind === 'input' && b(21) === FHE_COMPUTED_HANDLE_INDEX)", "if (o.kind === 'input' && b(21) !== FHE_COMPUTED_HANDLE_INDEX)", "assertSdkHandle: kind 'input' index compare flipped");
m('A14-handle-code-ignored', A, T_ART, "const code = o.code ?? 'RESPONSE_INVALID';", "const code = 'RESPONSE_INVALID';", 'assertSdkHandle: caller error code ignored (caller input reported as an SDK fault)');
m('A15-handle-byte-parse', A, T_ART, 'const b = (i: number): number => parseInt(handle.slice(2 + i * 2, 4 + i * 2), 16);', 'const b = (i: number): number => parseInt(handle.slice(2 + i * 2, 3 + i * 2), 16);', 'assertSdkHandle: field bytes read as one nibble');
m('A16-uint64-negative', A, T_ART, "if (typeof v !== 'bigint' || v < 0n || v > UINT64_MAX)", "if (typeof v !== 'bigint' || v > UINT64_MAX)", 'assertUint64: negative values accepted');
m('A17-uint64-max', A, T_ART, "if (typeof v !== 'bigint' || v < 0n || v > UINT64_MAX)", "if (typeof v !== 'bigint' || v < 0n || v > UINT64_MAX + 1n)", 'assertUint64: 2^64 accepted');
m('A18-uint64-type', A, T_ART, "if (typeof v !== 'bigint' || v < 0n || v > UINT64_MAX)", 'if ((v as bigint) < 0n || (v as bigint) > UINT64_MAX)', 'assertUint64: non-bigint values accepted');
m('A19-input-signers-const', A, T_ART, 'export const MAX_INPUT_PROOF_SIGNERS = 32;', 'export const MAX_INPUT_PROOF_SIGNERS = 33;', 'input-proof signer cap 32 -> 33');
m('A20-dec-signers-const', A, T_ART, 'export const MAX_DECRYPTION_PROOF_SIGNERS = 32;', 'export const MAX_DECRYPTION_PROOF_SIGNERS = 33;', 'KMS signer cap 32 -> 33');
m('A21-n-const', A, T_ART, 'const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;', 'const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364142n;', 'secp256k1 order n + 1');
m('A22-halfn-const', A, T_ART, 'const SECP256K1_HALF_N = SECP256K1_N >> 1n;', 'const SECP256K1_HALF_N = SECP256K1_N;', 'low-s bound widened to n');
m('A23-input-extradata-const', A, T_ART, 'const INPUT_PROOF_EXTRA_DATA = 0x00;', 'const INPUT_PROOF_EXTRA_DATA = 0x01;', 'input-proof extraData 0x00 -> 0x01');
m('A24-kms-v1-const', A, T_ART, 'const KMS_EXTRA_DATA_V1 = 0x01;', 'const KMS_EXTRA_DATA_V1 = 0x02;', 'KMS extraData version 1 -> 2');
m('A25-kms-v1-bytes-const', A, T_ART, 'const KMS_EXTRA_DATA_V1_BYTES = 33;', 'const KMS_EXTRA_DATA_V1_BYTES = 32;', 'KMS v1 extraData length 33 -> 32');
m('A26-bytes-cap-drop', A, T_ART, "if (typeof value !== 'string' || value.length > 2 + 2 * maxBytes || !/^0x(?:[0-9a-fA-F]{2})+$/.test(value))", "if (typeof value !== 'string' || !/^0x(?:[0-9a-fA-F]{2})+$/.test(value))", 'responseBytes: size cap dropped');
m('A27-bytes-cap-plus', A, T_ART, 'value.length > 2 + 2 * maxBytes ||', 'value.length > 4 + 2 * maxBytes ||', 'responseBytes: size cap one byte larger');
m('A28-bytes-empty', A, T_ART, '!/^0x(?:[0-9a-fA-F]{2})+$/.test(value)) {\n    throw new CtError(\'RESPONSE_INVALID\', `SDK returned a malformed ${what}`);', '!/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) {\n    throw new CtError(\'RESPONSE_INVALID\', `SDK returned a malformed ${what}`);', 'responseBytes: empty hex accepted');
m('A29-bytes-anchor', A, T_ART, '!/^0x(?:[0-9a-fA-F]{2})+$/.test(value)) {\n    throw new CtError(\'RESPONSE_INVALID\', `SDK returned a malformed ${what}`);', '!/^0x(?:[0-9a-fA-F]{2})+/.test(value)) {\n    throw new CtError(\'RESPONSE_INVALID\', `SDK returned a malformed ${what}`);', 'responseBytes: end anchor dropped');
m('A30-bytes-typeof', A, T_ART, "if (typeof value !== 'string' || value.length > 2 + 2 * maxBytes ||", 'if ((value as string).length > 2 + 2 * maxBytes ||', 'responseBytes: string type check dropped');
m('A31-bytes-decode', A, T_ART, 'out[i] = parseInt(value.slice(2 + 2 * i, 4 + 2 * i), 16);', 'out[i] = parseInt(value.slice(2 + 2 * i, 3 + 2 * i), 16);', 'responseBytes: each byte decoded from one nibble');
m('A32-uint-shift', A, T_ART, 'for (const x of b) n = (n << 8n) | BigInt(x);', 'for (const x of b) n = (n << 4n) | BigInt(x);', 'uint(): bytes overlap (shift 4)');
del('A33-sig-v-drop', A, T_ART, "    if (v !== 27 && v !== 28) throw new CtError('RESPONSE_INVALID', `${what} signature has an invalid recovery byte`);\n", 'signatures: v unchecked');
m('A34-sig-v-27', A, T_ART, 'if (v !== 27 && v !== 28)', 'if (v !== 27)', 'signatures: v = 28 refused');
m('A35-sig-v-28', A, T_ART, 'if (v !== 27 && v !== 28)', 'if (v !== 28)', 'signatures: v = 27 refused');
m('A36-sig-r-zero', A, T_ART, 'if (r === 0n || r >= SECP256K1_N)', 'if (r >= SECP256K1_N)', 'signatures: r = 0 accepted');
m('A37-sig-r-n', A, T_ART, 'if (r === 0n || r >= SECP256K1_N)', 'if (r === 0n || r > SECP256K1_N)', 'signatures: r = n accepted');
del('A38-sig-r-drop', A, T_ART, "    if (r === 0n || r >= SECP256K1_N) throw new CtError('RESPONSE_INVALID', `${what} signature has an invalid r`);\n", 'signatures: r unchecked');
m('A39-sig-s-zero', A, T_ART, 'if (s === 0n || s > SECP256K1_HALF_N)', 'if (s > SECP256K1_HALF_N)', 'signatures: s = 0 accepted');
m('A40-sig-s-half-ge', A, T_ART, 'if (s === 0n || s > SECP256K1_HALF_N)', 'if (s === 0n || s >= SECP256K1_HALF_N)', 'signatures: s = n/2 refused');
m('A41-sig-s-high', A, T_ART, 'if (s === 0n || s > SECP256K1_HALF_N)', 'if (s === 0n || s >= SECP256K1_N)', 'signatures: high-s accepted');
del('A42-sig-dup-drop', A, T_ART, "    if (seen.has(key)) throw new CtError('RESPONSE_INVALID', `${what} signatures must be distinct`);\n", 'signatures: duplicates accepted');
del('A43-sig-dup-add', A, T_ART, '    seen.add(key);\n', 'signatures: duplicate set never filled');
m('A44-sig-dup-key-r', A, T_ART, "const key = Array.from(sig).join(',');", "const key = Array.from(sig.subarray(0, 32)).join(',');", 'signatures: two signatures sharing r treated as duplicates');
m('A45-sig-first-only', A, T_ART, 'const sig = b.subarray(start + SIGNATURE_BYTES * j, start + SIGNATURE_BYTES * (j + 1));', 'const sig = b.subarray(start, start + SIGNATURE_BYTES);', 'signatures: only the first signature checked');
m('A46-sig-last-skipped', A, T_ART, 'for (let j = 0; j < count; j++) {', 'for (let j = 0; j < count - 1; j++) {', 'signatures: the last signature unchecked');
m('A47-sig-r-s-swap', A, T_ART, 'const r = uint(sig.subarray(0, 32));', 'const r = uint(sig.subarray(32, 64));', 'signatures: r read from the s field');
del('A48-input-nonobject', A, T_ART, "  if (typeof evidence !== 'object' || evidence === null) throw new CtError('RESPONSE_INVALID', 'encryption returned no evidence');\n", 'input evidence: missing or non-object result not refused (raw TypeError)');
m('A49-input-kind-any', A, T_ART, "assertSdkHandle(handle, { chainId, kind: 'input' });", "assertSdkHandle(handle, { chainId, kind: 'any' });", "input evidence: handle checked as kind 'any'");
del('A50-input-index-drop', A, T_ART, "  if (parseInt(handle.slice(2 + 21 * 2, 4 + 21 * 2), 16) !== 0) throw new CtError('RESPONSE_INVALID', 'SDK input handle is not the first input');\n", 'input evidence: input index 0 unchecked');
m('A51-input-index-offset', A, T_ART, 'parseInt(handle.slice(2 + 21 * 2, 4 + 21 * 2), 16) !== 0', 'parseInt(handle.slice(2 + 20 * 2, 4 + 20 * 2), 16) !== 0', 'input evidence: index read from byte 20');
m('A52-input-cap-minus', A, T_ART, 'const maxBytes = 2 + HANDLE_BYTES + SIGNATURE_BYTES * MAX_INPUT_PROOF_SIGNERS + 1;', 'const maxBytes = 2 + HANDLE_BYTES + SIGNATURE_BYTES * MAX_INPUT_PROOF_SIGNERS;', 'input evidence: byte cap one short (a 32-signer proof refused)');
m('A53-input-cap-plus', A, T_ART, 'const maxBytes = 2 + HANDLE_BYTES + SIGNATURE_BYTES * MAX_INPUT_PROOF_SIGNERS + 1;', 'const maxBytes = 2 + HANDLE_BYTES + SIGNATURE_BYTES * MAX_INPUT_PROOF_SIGNERS + 2;', 'input evidence: byte cap one byte larger');
m('A54-input-numhandles', A, T_ART, "if (b[0] !== 1) throw new CtError('RESPONSE_INVALID', 'input proof must carry exactly one handle');", "if (b[0] === 0) throw new CtError('RESPONSE_INVALID', 'input proof must carry exactly one handle');", 'input proof: several handles accepted');
del('A55-input-numhandles-drop', A, T_ART, "  if (b[0] !== 1) throw new CtError('RESPONSE_INVALID', 'input proof must carry exactly one handle');\n", 'input proof: handle count unchecked');
m('A56-input-signers-lo', A, T_ART, 'if (numSigners < 1 || numSigners > MAX_INPUT_PROOF_SIGNERS)', 'if (numSigners < 0 || numSigners > MAX_INPUT_PROOF_SIGNERS)', 'input proof: zero signers accepted');
m('A57-input-signers-hi', A, T_ART, 'if (numSigners < 1 || numSigners > MAX_INPUT_PROOF_SIGNERS)', 'if (numSigners < 1 || numSigners >= MAX_INPUT_PROOF_SIGNERS)', 'input proof: 32 signers refused');
del('A58-input-length-drop', A, T_ART, "  if (b.length !== sigStart + SIGNATURE_BYTES * numSigners + 1) throw new CtError('RESPONSE_INVALID', 'input proof length does not match its signer count');\n", 'input proof: length rule dropped');
m('A59-input-length-trailing', A, T_ART, 'if (b.length !== sigStart + SIGNATURE_BYTES * numSigners + 1)', 'if (b.length < sigStart + SIGNATURE_BYTES * numSigners + 1)', 'input proof: trailing bytes accepted');
del('A60-input-extradata-drop', A, T_ART, "  if (b[b.length - 1] !== INPUT_PROOF_EXTRA_DATA) throw new CtError('RESPONSE_INVALID', 'input proof extraData must be exactly 0x00');\n", 'input proof: extraData unchecked (cleartext-runtime proofs reach calldata)');
m('A61-input-embedded-partial', A, T_ART, 'for (let i = 0; i < HANDLE_BYTES; i++) {', 'for (let i = 0; i < HANDLE_BYTES - 1; i++) {', 'input proof: last byte of the embedded handle not compared');
m('A62-input-embedded-none', A, T_ART, 'for (let i = 0; i < HANDLE_BYTES; i++) {', 'for (let i = 0; i < 0; i++) {', 'input proof: embedded handle not compared');
del('A63-input-sigs-drop', A, T_ART, "  assertSignatures(b, sigStart, numSigners, 'input proof');\n", 'input proof: signature rules dropped');
m('A64-dec-cap-v0', A, T_ART, "responseBytes(proof, 1 + SIGNATURE_BYTES * MAX_DECRYPTION_PROOF_SIGNERS + KMS_EXTRA_DATA_V1_BYTES, 'decryption proof')", "responseBytes(proof, 1 + SIGNATURE_BYTES * MAX_DECRYPTION_PROOF_SIGNERS, 'decryption proof')", 'KMS proof: byte cap leaves no room for v1 extraData (32-signer v1 refused)');
m('A65-dec-signers-lo', A, T_ART, 'if (numSigners < 1 || numSigners > MAX_DECRYPTION_PROOF_SIGNERS)', 'if (numSigners < 0 || numSigners > MAX_DECRYPTION_PROOF_SIGNERS)', 'KMS proof: zero signers accepted');
m('A66-dec-signers-hi', A, T_ART, 'if (numSigners < 1 || numSigners > MAX_DECRYPTION_PROOF_SIGNERS)', 'if (numSigners < 1 || numSigners >= MAX_DECRYPTION_PROOF_SIGNERS)', 'KMS proof: 32 signers refused');
m('A67-dec-truncation-drop', A, T_ART, "  if (b.length < extraStart) throw new CtError('RESPONSE_INVALID', 'decryption proof is truncated');\n", '', 'KMS proof: truncation check dropped');
m('A68-dec-truncation-le', A, T_ART, 'if (b.length < extraStart)', 'if (b.length <= extraStart)', 'KMS proof: v0 (empty extraData) refused');
m('A69-dec-v0-off', A, T_ART, 'const v0 = extra.length === 0;', 'const v0 = false;', 'KMS proof: v0 refused');
m('A70-dec-v1-length', A, T_ART, 'const v1 = extra.length === KMS_EXTRA_DATA_V1_BYTES && extra[0] === KMS_EXTRA_DATA_V1', 'const v1 = extra.length > 0 && extra[0] === KMS_EXTRA_DATA_V1', 'KMS proof: v1 extraData of any length accepted');
m('A71-dec-v1-version', A, T_ART, 'extra.length === KMS_EXTRA_DATA_V1_BYTES && extra[0] === KMS_EXTRA_DATA_V1 &&', 'extra.length === KMS_EXTRA_DATA_V1_BYTES &&', 'KMS proof: extraData version byte unchecked (v2 accepted)');
m('A72-dec-v1-context', A, T_ART, ' && uint(extra.subarray(1)) !== 0n;', ';', 'KMS proof: zero context id accepted');
del('A73-dec-extra-drop', A, T_ART, "  if (!v0 && !v1) throw new CtError('RESPONSE_INVALID', 'decryption proof extraData is not a supported KMS context encoding');\n", 'KMS proof: extraData unchecked');
del('A74-dec-sigs-drop', A, T_ART, "  assertSignatures(b, 1, numSigners, 'decryption proof');\n", 'KMS proof: signature rules dropped');
m('A75-dec-sigs-offset', A, T_ART, "assertSignatures(b, 1, numSigners, 'decryption proof');", "assertSignatures(b, 0, numSigners, 'decryption proof');", 'KMS proof: signatures read one byte early');

// ---------------------------------------------------------------- zama.ts: evidence wiring (P13-15/16, P13-25)
const ZW = SRC.zama;
m('ZW01-encrypt-evidence', ZW, T_ZAMA, 'async (s) => assertInputEvidence(await s.encrypt({ contractAddress, userAddress, value: amount }), chainId),', 'async (s) => (await s.encrypt({ contractAddress, userAddress, value: amount })) as never,', 'encryptAmount: SDK evidence returned unchecked (cleartext-runtime proof reaches calldata)');
m('ZW02-encrypt-evidence-chain', ZW, T_ZAMA, 'value: amount }), chainId),', 'value: amount }), 31337),', 'encryptAmount: evidence checked against the local chain, not the session chain');
del('ZW03-decrypt-handle', ZW, T_ZAMA, "    assertSdkHandle(handle, { chainId, kind: 'any', code: 'INVALID_INPUT' });\n", 'userDecrypt: handle unchecked before the key is unsealed');
m('ZW04-decrypt-handle-code', ZW, T_ZAMA, "assertSdkHandle(handle, { chainId, kind: 'any', code: 'INVALID_INPUT' });", "assertSdkHandle(handle, { chainId, kind: 'any' });", 'userDecrypt: a bad caller handle reported as an SDK fault');
m('ZW05-decrypt-range', ZW, T_ZAMA, 'async (s) => assertUint64(await s.decryptValue({ handle, contractAddress })),', 'async (s) => s.decryptValue({ handle, contractAddress }),', 'userDecrypt: decrypted value range unchecked');
del('ZW06-decrypt-zero-shortcut', ZW, T_ZAMA, '    if (BigInt(handle) === 0n) return 0n;\n', 'userDecrypt: the zero handle is sent to the relayer instead of read as 0');
m('ZW07-decrypt-purpose', ZW, T_ZAMA, "{ chainId, stealthKey: key, purpose: 'decrypt' }", '{ chainId, stealthKey: key }', 'userDecrypt: session opened as an encrypting session (receives the FHE key)');
del('ZW08-unwrap-computed', ZW, T_ZAMA, "    assertSdkHandle(requestId, { chainId, kind: 'computed', code: 'INVALID_INPUT' });\n", 'finalizeUnwrap: request id not required to be a computed handle of this chain');
m('ZW09-unwrap-kind-any', ZW, T_ZAMA, "assertSdkHandle(requestId, { chainId, kind: 'computed', code: 'INVALID_INPUT' });", "assertSdkHandle(requestId, { chainId, kind: 'any', code: 'INVALID_INPUT' });", "finalizeUnwrap: request id checked as kind 'any' (input handles accepted)");
del('ZW10-unwrap-proof', ZW, T_ZAMA, '        assertDecryptionProof(decryptionProof);\n', 'finalizeUnwrap: KMS proof structure unchecked');
m('ZW11-unwrap-range', ZW, T_ZAMA, 'cleartext: assertUint64(cleartext), decryptionProof', 'cleartext: cleartext as bigint, decryptionProof', 'finalizeUnwrap: cleartext range unchecked by the backend');
del('ZW12-unwrap-nonobject', ZW, T_ZAMA, "        if (typeof out !== 'object' || out === null) throw new CtError('RESPONSE_INVALID', 'public decryption returned no evidence');\n", 'finalizeUnwrap: missing result not refused (raw TypeError)');
m('ZW13-unwrap-purpose', ZW, T_ZAMA, "      { chainId, purpose: 'decrypt' },", '      { chainId },', 'finalizeUnwrap: session opened as an encrypting session (receives the FHE key)');
del('ZW14-session-close', ZW, T_ZAMA, '      session?.close();\n', 'withSession: session never closed');
m('ZW15-unwrap-check-order', ZW, T_ZAMA, "    assertSdkHandle(requestId, { chainId, kind: 'computed', code: 'INVALID_INPUT' });\n    const token", "    const token", 'finalizeUnwrap: computed-handle check removed before the session (only the port hook remains)');

// ---------------------------------------------------------------- zama-sdk.ts: preset, key pins, read-back (P13-18, P13-25, P13-26)
const SN = SRC.sdk;
del('SN01-preset-call', SN, T_SDK, '  assertPresetMatchesManifest(preset, chainId, entry);\n', 'drop the preset-vs-manifest check');
m('SN02-preset-gateway-chain', SN, T_SDK, "p['gatewayChainId'] === e.gatewayChainId &&", 'true &&', 'preset gatewayChainId unchecked');
m('SN03-preset-acl', SN, T_SDK, "addr(p['aclContractAddress']) === addr(e.acl) &&", 'true &&', 'preset ACL unchecked');
m('SN04-preset-kms', SN, T_SDK, "addr(p['kmsContractAddress']) === addr(e.kmsVerifier) &&", 'true &&', 'preset KMS verifier unchecked');
m('SN05-preset-input-verifier', SN, T_SDK, "addr(p['inputVerifierContractAddress']) === addr(e.inputVerifier) &&", 'true &&', 'preset input verifier unchecked');
m('SN06-preset-registry', SN, T_SDK, "addr(p['registryAddress']) === addr(e.wrappersRegistry) &&", 'true &&', 'preset wrappers registry unchecked');
m('SN07-preset-gw-decryption', SN, T_SDK, "addr(p['verifyingContractAddressDecryption']) === addr(e.decryption) &&", 'true &&', 'preset gateway decryption verifying contract unchecked');
m('SN08-preset-gw-input', SN, T_SDK, "addr(p['verifyingContractAddressInputVerification']) === addr(e.inputVerification) &&", 'true &&', 'preset gateway input-verification verifying contract unchecked');
m('SN09-preset-gw-swap', SN, T_SDK, "addr(p['verifyingContractAddressDecryption']) === addr(e.decryption) &&", "addr(p['verifyingContractAddressDecryption']) === addr(e.inputVerification) &&", 'preset decryption verifying contract compared against the input-verification pin');
m('SN10-preset-executor', SN, T_SDK, "(chainId !== 31337 || addr(p['executorAddress']) === addr(e.coprocessor))", 'true', 'preset executor (local chain) unchecked');
m('SN11-preset-executor-always', SN, T_SDK, "(chainId !== 31337 || addr(p['executorAddress']) === addr(e.coprocessor))", "addr(p['executorAddress']) === addr(e.coprocessor)", 'preset executor required on every chain');
m('SN12-preset-nonobject', SN, T_SDK, "const p = (typeof preset === 'object' && preset !== null ? preset : {}) as Record<string, unknown>;", 'const p = preset as Record<string, unknown>;', 'preset: a missing preset is not refused as a mismatch (raw TypeError)');
m('SN13-addr-null', SN, T_SDK, 'if (v === undefined || v === null) return null;', 'if (v === undefined) return null;', 'address normal form: null is not read as absent');
m('SN14-key-meta-chain', SN, T_SDK, 'key.metadata.chainId !== chainId || ', '', 'verified key may name another chain');
m('SN15-key-meta-relayer', SN, T_SDK, ' || key.metadata.relayerUrl !== entry.relayerUrl', '', 'verified key may name another relayer');
del('SN16-key-meta-throw', SN, T_SDK, "            throw new CtError('ARTIFACT_MISMATCH', 'the verified FHE key belongs to another chain or relayer');\n", 'verified key metadata never refused');
del('SN17-unpinned', SN, T_SDK, "        if (keyRequired && key === undefined) throw new CtError('ARTIFACT_UNPINNED', 'FHE public key and CRS are not pinned');\n", 'encrypt without a verified key allowed off the local chain');
m('SN18-readback-skipped', SN, T_SDK, '        if (key !== undefined) {\n          // A failed check', '        if (false as boolean) {\n          // A failed check', 'encrypt: the key in use is never read back');
del('SN19-readback-pk', SN, T_SDK, "  if (!sameBytes(pk, key.publicKeyBytes.bytes)) throw new CtError('ARTIFACT_MISMATCH', 'FHE public key in use differs from the verified key');\n", 'read-back: public key not compared');
del('SN20-readback-crs', SN, T_SDK, "  if (!sameBytes(crs, key.crsBytes.bytes)) throw new CtError('ARTIFACT_MISMATCH', 'FHE CRS in use differs from the verified CRS');\n", 'read-back: CRS not compared');
m('SN21-readback-pk-vs-crs', SN, T_SDK, 'if (!sameBytes(pk, key.publicKeyBytes.bytes))', 'if (!sameBytes(pk, key.crsBytes.bytes))', 'read-back: public key compared against the CRS pin');
m('SN22-readback-crs-vs-pk', SN, T_SDK, 'if (!sameBytes(crs, key.crsBytes.bytes))', 'if (!sameBytes(crs, key.publicKeyBytes.bytes))', 'read-back: CRS compared against the public-key pin');
del('SN23-samebytes-length', SN, T_SDK, '  if (a.byteLength !== b.byteLength) return false;\n', 'sameBytes: length not compared (a truncated key matches its prefix)');
del('SN24-samebytes-loop', SN, T_SDK, '  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;\n', 'sameBytes: only lengths compared');
del('SN25-readback-sticky', SN, T_SDK, '            keyInUse = undefined;\n', 'read-back: a failed check is remembered for the session');
m('SN26-readback-every-time', SN, T_SDK, 'keyInUse ??= assertKeyInUse(zama, key)', 'keyInUse = assertKeyInUse(zama, key)', 'read-back repeated before every encrypt');
m('SN27-readback-shape-empty', SN, T_SDK, '!(b instanceof Uint8Array) || b.byteLength === 0 || b.byteLength > MAX_FHE_ARTIFACT_BYTES', '!(b instanceof Uint8Array) || b.byteLength > MAX_FHE_ARTIFACT_BYTES', 'read-back: empty key material reported as a mismatch, not a bad shape');
m('SN28-readback-shape-type', SN, T_SDK, '!(b instanceof Uint8Array) || b.byteLength === 0 || b.byteLength > MAX_FHE_ARTIFACT_BYTES', '(b as Uint8Array).byteLength === 0 || (b as Uint8Array).byteLength > MAX_FHE_ARTIFACT_BYTES', 'read-back: non-byte key material not refused as a bad shape');
del('SN29-cleartext-local', SN, T_SDK, "          if (runtime === 'cleartext') requireInput(chainId === 31337, 'cleartext runtime is local-only');\n", 'cleartext runtime allowed off the local chain');
del('SN30-handle-count', SN, T_SDK, "        if ((values as unknown[]).length !== 1) throw new CtError('RESPONSE_INVALID', 'encryption returned more than one handle');\n", 'encrypt: several handles accepted');
m('SN31-decrypt-session-key', SN, T_SDK, 'if (fheEncryptionKey !== undefined && withKey) {', 'if (fheEncryptionKey !== undefined) {', 'decrypt-purpose sessions receive the FHE key');
del('SN32-copy-type', SN, T_SDK, "  if (!(v instanceof Uint8Array)) throw new CtError('INVALID_INPUT', 'verified FHE key bytes are required');\n", 'key bytes of any type copied');
del('SN33-relayer-disclosed', SN, T_SDK, '          assertDisclosedRelayer(chainId, entry.relayerUrl);\n', 'manifest relayer origin not checked against the disclosed one');
del('SN34-gateway-required', SN, T_SDK, "  requireInput(typeof gateway === 'object' && gateway !== null, 'manifest gateway contracts are required');\n", 'manifest without a gateway block accepted');
m('SN35-preset-chain-swap', SN, T_SDK, 'const preset = chainId === 11155111 ? m.chains.sepolia : m.chains.hardhat;', 'const preset = chainId === 11155111 ? m.chains.hardhat : m.chains.sepolia;', 'the other chain preset is used');

// ---------------------------------------------------------------- store.ts: claims and salt, rewritten for the current design
const STN = SRC.store;
m('ST07-import-claim-insert', STN, T_STORE, '(incomingTx !== undefined && !(await this.#claimTx(incomingTx, record.recordId)))', 'false', 'importBackup: no claim when a record is inserted');
m('ST08-import-claim-replace', STN, T_STORE, 'const claimed = safeSuccessor(current, record) && (incomingTx === undefined || (await this.#claimTx(incomingTx, record.recordId)));', 'const claimed = safeSuccessor(current, record);', 'importBackup: no claim when an older record is replaced');
m('ST15-claim-cas', STN, T_STORE, 'if (await this.#kv.compareAndSet(key, undefined, await this.#sealer.seal(aad, hexToBytes(recordId)))) return true;', 'await this.#sealer.seal(aad, hexToBytes(recordId));', 'claim: never written (the first record never holds the hash)');
m('ST16-claim-aad', STN, T_STORE, 'const aad = new TextEncoder().encode(`${CLAIM_DOMAIN}${key}`);', 'const aad = new TextEncoder().encode(CLAIM_DOMAIN);', 'claim value not bound to its key (a claim can be moved to another hash)');
m('ST21-salt-cas-ignored', STN, T_STORE, 'if (await this.#kv.compareAndSet(key, undefined, env)) {\n        this.#salt = { value, env };', 'if ((await this.#kv.compareAndSet(key, undefined, env)) || true) {\n        this.#salt = { value, env };', 'salt: compare-and-set result ignored (a tab that lost the race keeps its own salt)');
m('ST23-salt-no-reuse', STN, T_STORE, '    if (known !== undefined && held !== undefined && equalBytes(held, known.env)) return known.value;\n', '', 'salt: an unchanged envelope is opened again on every claim instead of reused');
del('ST25-salt-length', STN, T_STORE, "    check(value.length === SALT_BYTES, 'P13_RECORD_CONFLICT', 'claim salt unreadable');\n", 'salt of the wrong length accepted');
m('ST26-salt-failure-remembered', STN, T_STORE, '    this.#saltLoading ??= this.#resolveSalt().finally(() => {\n      this.#saltLoading = undefined;\n    });', '    this.#saltLoading ??= this.#resolveSalt();', 'a salt resolution (also a failed one) is remembered for the life of the store');
m('ST32-salt-restore-new', STN, T_STORE, 'const value = known?.value ?? globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));', 'const value = globalThis.crypto.getRandomValues(new Uint8Array(SALT_BYTES));', 'salt: after in-session storage loss a NEW salt is created instead of the held one put back');
del('ST33-salt-different', STN, T_STORE, "    if (known !== undefined) check(equalBytes(value, known.value), 'P13_RECORD_CONFLICT', 'claim salt unreadable');\n", 'salt: a different stored salt accepted by a store that holds one');
eq('ST34-salt-adopt-stored', STN, T_STORE, 'this.#salt = { value: known?.value ?? value, env: held };', 'this.#salt = { value, env: held };', 'salt: a store keeps the freshly opened copy instead of the salt it holds',
  'The statement before refuses any opened salt whose bytes differ from the held one, so both choices are equal bytes; neither array is exposed or mutated afterwards.');
m('ST35-salt-claims-scan', STN, T_STORE, '.some((k) => k.startsWith(prefix) && CLAIM_KEY_RE.test(k.slice(prefix.length)));', '.some((k) => k.startsWith(prefix) && /^tx-[0-9a-f]{63}$/.test(k.slice(prefix.length)));', 'salt: claim keys not recognised when deciding whether a salt was removed');

// ---------------------------------------------------------------- reused from the phase C-F table (anchors still match)
const Z = SRC.zama;
const C = SRC.calldata;
const S = SRC.sdk;
const TM = SRC.terms;
const MD = SRC.modes;
del('Z10-wire-manifest-contract', Z, T_ZAMA, '    assertManifestContract(entry, contractAddress);\n', 'encryptAmount: drop pinned contract check');
del('Z12-wire-manifest-router', Z, T_ZAMA, '    assertManifestRouter(entry, router);\n', 'buildPayCalldata: drop pinned router check');
m('Z16-wire-session-error', Z, T_ZAMA, '    if (e instanceof CtError) throw e;\n    throw new CtError(code, message);\n  } finally', '    throw new CtError(code, message);\n  } finally', 'withSession: CtError codes remapped to the generic one');
m('C01-proof-typeof', C, T_CALL, "  requireInput(typeof value === 'string', `${label} must be a hex string`);\n", '', 'assertProofBytes: drop string type check');
m('C02-proof-cap-ge', C, T_CALL, 'requireInput(value.length <= 2 + 2 * MAX_PROOF_BYTES,', 'requireInput(value.length < 2 + 2 * MAX_PROOF_BYTES,', 'assertProofBytes cap off by one (<= -> <)');
m('C03-proof-cap-plus', C, T_CALL, 'requireInput(value.length <= 2 + 2 * MAX_PROOF_BYTES,', 'requireInput(value.length <= 2 + 2 * MAX_PROOF_BYTES + 2,', 'assertProofBytes cap off by one (+1 byte)');
m('C04-proof-cap-drop', C, T_CALL, 'requireInput(value.length <= 2 + 2 * MAX_PROOF_BYTES, `${label} exceeds ${MAX_PROOF_BYTES} bytes`);\n', '', 'assertProofBytes: drop size cap');
m('C05-proof-empty', C, T_CALL, '/^0x(?:[0-9a-fA-F]{2})+$/.test(value)', '/^0x(?:[0-9a-fA-F]{2})*$/.test(value)', 'assertProofBytes: empty proof accepted');
m('C06-proof-odd', C, T_CALL, '/^0x(?:[0-9a-fA-F]{2})+$/.test(value)', '/^0x[0-9a-fA-F]+$/.test(value)', 'assertProofBytes: odd-length hex accepted');
m('C07-proof-anchor', C, T_CALL, '/^0x(?:[0-9a-fA-F]{2})+$/.test(value)', '/^0x(?:[0-9a-fA-F]{2})+/.test(value)', 'assertProofBytes: end anchor dropped');
m('C08-proof-prefix', C, T_CALL, '/^0x(?:[0-9a-fA-F]{2})+$/.test(value)', '/^(?:0x)?(?:[0-9a-fA-F]{2})+$/.test(value)', 'assertProofBytes: 0x prefix optional');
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
eq('S08-keyrequired-cleartext', S, T_SDK, "const keyRequired = runtime !== 'cleartext' && chainId !== 31337;", 'const keyRequired = chainId !== 31337;', 'keyRequired ignores runtime (cleartext off-chain is refused earlier: expected equivalent)',
  "openSession is reached only after open() refused the cleartext runtime on every chain except 31337 (requireInput 'cleartext runtime is local-only'), so for runtime 'cleartext' the second conjunct chainId !== 31337 is already false and the dropped term never changes keyRequired.");
m('S09-keyrequired-local', S, T_SDK, "const keyRequired = runtime !== 'cleartext' && chainId !== 31337;", "const keyRequired = runtime !== 'cleartext';", 'pin required on the local chain too');
m('S10-keyrequired-off', S, T_SDK, "const keyRequired = runtime !== 'cleartext' && chainId !== 31337;", 'const keyRequired = false;', 'pin never required');
m('S12-preset-id', S, T_SDK, "p['id'] === chainId &&", 'true &&', 'preset id unchecked');
m('S21-preset-ok-drop', S, T_SDK, "  if (!ok) throw new CtError('MANIFEST_MISMATCH', 'SDK chain preset does not match the pinned manifest');\n", '', 'preset mismatch not refused');
m('S22-addr-nonstring', S, T_SDK, String.raw`: '\0invalid';`, ': null;', 'non-string address field compares equal to an absent one');
m('S23-addr-case', S, T_SDK, 'typeof v === \'string\' ? v.toLowerCase() :', "typeof v === 'string' ? v :", 'address compare case-sensitive');
m('S26-relayer-origin-const', S, T_SDK, "const DISCLOSED_RELAYER_ORIGIN = 'https://relayer.testnet.zama.org';", "const DISCLOSED_RELAYER_ORIGIN = 'https://relayer.testnet.zama.org/';", 'disclosed origin constant gets a trailing slash');
m('S27-relayer-empty-local', S, T_SDK, "    requireInput(chainId === 31337, 'manifest relayerUrl is required outside the local chain');\n", '', 'empty relayer url allowed outside the local chain');
m('S30-rpc-required', S, T_SDK, "      requireInput(rpcUrl !== undefined && rpcUrl !== '', 'rpcUrl for this chain is required');\n", '', 'rpc url not required');
m('S39-key-copy', S, T_SDK, '  const out = new Uint8Array(v.byteLength);\n  out.set(v);\n  return out;\n', '  return v;\n', 'key bytes not copied (loader keeps a handle that can change them)');
m('S42-telemetry', S, T_SDK, 'telemetry: false,', 'telemetry: true,', 'SDK telemetry enabled');
m('S43-storage', S, T_SDK, 'storage: new m.sdk.MemoryStorage(),', 'storage: undefined as never,', 'SDK storage not in-memory');
m('S44-mapped-passthrough', S, T_SDK, '    if (e instanceof CtError) throw e;\n    throw new CtError(code, message);\n  }\n}\n\n/** @internal Unwraps', '    throw new CtError(code, message);\n  }\n}\n\n/** @internal Unwraps', 'mapped(): CtError codes remapped');
m('S45-bigint', S, T_SDK, "  if (typeof v !== 'bigint') throw new CtError('DECRYPT_FAILED', 'unexpected decrypted value type');\n", '', 'asBigint: non-bigint accepted');
m('S46-nohandle', S, T_SDK, "        if (handle === undefined) throw new CtError('BACKEND_UNAVAILABLE', 'encryption returned no handle');\n", '', 'encrypt: missing handle accepted');
m('T01-verify-lows', TM, T_TERMS, 'hexToBytes(payload.signerPublicKey), {\n      prehash: false,\n      lowS: true,', 'hexToBytes(payload.signerPublicKey), {\n      prehash: false,\n      lowS: false,', 'verify accepts high-s signatures');
m('T02-sign-lows', TM, T_TERMS, '{ prehash: false, lowS: true }', '{ prehash: false, lowS: false }', 'sign without lowS');
m('T03-verify-prehash', TM, T_TERMS, 'hexToBytes(payload.signerPublicKey), {\n      prehash: false,', 'hexToBytes(payload.signerPublicKey), {\n      prehash: true,', 'verify prehashes the digest');
m('T04-verify-sigshape', TM, T_TERMS, "    if (typeof signature !== 'string' || !SIGNATURE.test(signature)) return undefined;\n", "    if (typeof signature !== 'string') return undefined;\n", 'snapshot: drop signature shape regex');
m('T05-sig-regex-upper', TM, T_TERMS, 'const SIGNATURE = /^[0-9a-f]{128}$/;', 'const SIGNATURE = /^[0-9a-fA-F]{128}$/;', 'uppercase signature accepted');
eq('T06-verify-extra-keys', TM, T_TERMS, "exactRecord(value, [...PAYLOAD_KEYS, 'signature'], [], INVALID)", "exactRecord(value, [...PAYLOAD_KEYS, 'signature'], [...PAYLOAD_KEYS, 'signature'], INVALID)", 'verify: every key optional',
  'exactRecord still checks every required key, so a missing key is refused as before; the optional list only repeats the required keys, so an unknown key is still refused. The one change is the key-count pre-check (own keys <= required + optional) doubling, and since every own key must be one of the same distinct names, no object passes that did not pass before.');
m('T07-verify-result', TM, T_TERMS, 'const ok = secp256k1.verify(hexToBytes(signature), confidentialTermsDigest(payload)', 'const ok = !secp256k1.verify(hexToBytes(signature), confidentialTermsDigest(payload)', 'snapshot: signature verdict inverted');
m('T08-verify-const-true', TM, T_TERMS, "    const ok = secp256k1.verify(hexToBytes(signature), confidentialTermsDigest(payload), hexToBytes(payload.signerPublicKey), {\n      prehash: false,\n      lowS: true,\n    });", '    const ok = true;', 'snapshot: signature always accepted after shape checks');
m('T09-domain', TM, T_TERMS, "export const CONFIDENTIAL_TERMS_DOMAIN = 'GhostPay/confidential-terms/v1\\n';", "export const CONFIDENTIAL_TERMS_DOMAIN = '';", 'domain separator removed');
m('T10-bind-verify', TM, T_TERMS, '  const t = verifiedTerms(terms);\n  const verified = verifiedInvoice(signedInvoice);', '  const t = terms as ConfidentialTerms;\n  const verified = verifiedInvoice(signedInvoice);', 'bind: terms signature not verified (caller object used)');
m('T11-bind-invsig', TM, T_TERMS, "check(verifyInvoiceSignature({ invoice: inv, signature }), INCOMPATIBLE, 'invoice signature invalid');", '', 'bind: invoice signature not verified');
m('T12-bind-signer', TM, T_TERMS, "  check(t.signerPublicKey === signer, 'P13_TERMS_MISMATCH', 'terms are signed by another key');\n", '', 'bind: terms signer need not be the invoice signer');
m('T13-bind-digest', TM, T_TERMS, "  check(t.invoiceDigest === digest, 'P13_TERMS_MISMATCH', 'terms are for another invoice');\n", '', 'bind: invoice digest not compared');
m('T14-bind-chain', TM, T_TERMS, "  check(t.chainId === chainId, 'P13_TERMS_MISMATCH', 'terms are for another chain');\n", '', 'bind: chain id not compared');
eq('T15-bind-signer-case', TM, T_TERMS, 'const signer = inv.signer;', 'const signer = inv.signer.toLowerCase();', 'bind: normalize an already canonical signer before comparison',
  'inv is the copy returned by validateInvoice, whose signer must match PUBKEY_RE /^(?:02|03)[0-9a-f]{64}$/ (invoice-schema schema.ts), so it is already lower case and toLowerCase() never changes it.');
m('T16-bind-digest-flip', TM, T_TERMS, 'check(t.invoiceDigest === digest,', 'check(t.invoiceDigest !== digest,', 'bind: digest compare flipped');
m('T17-bind-validate', TM, T_TERMS, '    const inv = validateInvoice(raw[\'invoice\']);\n', '    const inv = raw[\'invoice\'] as ReturnType<typeof validateInvoice>;\n', 'bind: invoice not validated');
m('T18-notshielded-fhe', TM, T_TERMS, "const NOT_SHIELDED = ['ct1-zama', 'ctm-cleartext'];", "const NOT_SHIELDED = ['ctm-cleartext'];", "NOT_SHIELDED loses 'ct1-zama'");
m('T19-notshielded-cleartext', TM, T_TERMS, "const NOT_SHIELDED = ['ct1-zama', 'ctm-cleartext'];", "const NOT_SHIELDED = ['ct1-zama'];", "NOT_SHIELDED loses 'ctm-cleartext'");
m('T20-notshielded-empty', TM, T_TERMS, "const NOT_SHIELDED = ['ct1-zama', 'ctm-cleartext'];", 'const NOT_SHIELDED: string[] = [];', 'NOT_SHIELDED empty');
m('T21-notshielded-flip', TM, T_TERMS, 'check(!NOT_SHIELDED.includes(protocolId)', 'check(NOT_SHIELDED.includes(protocolId)', 'NOT_SHIELDED check flipped');
m('T22-fhe-protocol', TM, T_TERMS, "if (mode === 'confidential-fhe') check(protocolId === FHE_PROTOCOL, INVALID, 'wrong protocol for this mode');", "if (mode === 'confidential-fhe') check(true, INVALID, 'wrong protocol for this mode');", 'FHE terms may name any protocol');
m('T23-fhe-protocol-const', TM, T_TERMS, "const FHE_PROTOCOL = 'ct1-zama';", "const FHE_PROTOCOL = 'ct1-zama2';", 'FHE protocol id constant changed');
m('T24-standard-asset', TM, T_TERMS, "    check(value === null, INVALID, 'standard terms carry no asset');\n", '', 'standard terms may carry an asset');
m('T25-standard-asset-undef', TM, T_TERMS, "check(value === null, INVALID, 'standard terms carry no asset');", "check(value === null || value === undefined, INVALID, 'standard terms carry no asset');", 'standard asset undefined accepted');
eq('T26-asset-keys', TM, T_TERMS, "exactRecord(value, ['manifestDigest', 'protocolId'], [], INVALID)", "exactRecord(value, ['manifestDigest', 'protocolId'], ['manifestDigest', 'protocolId'], INVALID)", 'asset keys all optional',
  'Same reasoning as T06: required keys are still checked, the optional list repeats them, and the doubled key-count pre-check admits no object, because every own key must be one of the two known distinct names.');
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
eq('T52-settle-return', TM, T_TERMS, '  return bound;\n}', '  return offered;\n}', 'settlement returns the offered mode',
  'The statement before requires offered === bound for two strings that passed isPrivacyModeId, so returning offered returns the identical string.');
m('T53-settle-descriptor', TM, T_TERMS, "typeof m === 'string' ? m : (m as { id?: unknown } | null)?.id", "typeof m === 'string' ? m : bound", 'settlement: descriptor ids ignored (any object counts as available)');
m('M01-select-filter', MD, T_MODES, "privacyModes().filter((m) => m.availability.state === 'available')", 'privacyModes()', 'selectableModes: availability filter dropped');
m('M02-select-flip', MD, T_MODES, "m.availability.state === 'available'", "m.availability.state !== 'available'", 'selectableModes: filter flipped');
m('M03-fhe-available', MD, T_MODES, "availability: { state: 'unavailable', reasonKey: 'P13_MODE_FHE_UNAVAILABLE' }", "availability: { state: 'available', reasonKey: 'P13_MODE_FHE_UNAVAILABLE' }", 'FHE mode marked available');
m('M04-zk-available', MD, T_MODES, "availability: { state: 'unavailable', reasonKey: 'P13_MODE_ZK_UNAVAILABLE' }", "availability: { state: 'available', reasonKey: 'P13_MODE_ZK_UNAVAILABLE' }", 'shielded-zk mode marked available');
m('M05-std-unavailable', MD, T_MODES, "availability: { state: 'available', reasonKey: 'P13_MODE_STANDARD_AVAILABLE' }", "availability: { state: 'unavailable', reasonKey: 'P13_MODE_STANDARD_AVAILABLE' }", 'standard mode marked unavailable');
m('M06-forbidden-check', MD, T_MODES, "  check(findForbiddenWording(text) === null, 'P13_UNSUPPORTED', 'copy makes a forbidden claim');\n", '', 'line(): forbidden-wording check dropped');
m('M07-forbidden-flip', MD, T_MODES, 'findForbiddenWording(text) === null', 'findForbiddenWording(text) !== null', 'line(): forbidden-wording check flipped');
m('M08-forbidden-text', MD, T_MODES, 'const text = copyText(key) ?? \'\';\n  check(findForbiddenWording(text)', 'const text = copyText(key) ?? \'\';\n  check(findForbiddenWording(key)', 'line(): forbidden wording checked on the key not the text');
eq('M09-known-key', MD, T_MODES, "  check(isKnownCopyKey(key), 'P13_UNSUPPORTED', 'unknown copy key');\n", '', 'line(): unknown copy key not refused',
  'line() is only called by build() with keys of the constant SPECS table, which the compiler types as P13CopyKey (all known keys); no input reaches line(), so the dropped refusal never runs. It guards a future edit of SPECS, which no test of the shipped table can exercise.');
eq('M10-isid-typeof', MD, T_MODES, "return typeof value === 'string' && (PRIVACY_MODE_IDS", 'return (PRIVACY_MODE_IDS', 'isPrivacyModeId: drop string check (includes() never coerces: expected equivalent)',
  'Array.prototype.includes compares with SameValueZero, which never equals a string to a non-string, so a non-string value is refused by includes() alone with the same false.');
m('M11-digest-check', MD, T_MODES, "  check(d !== null && typeof d === 'object' && isPrivacyModeId(d.id), 'P13_UNSUPPORTED', 'unknown privacy mode');\n", '', 'modeDisclosureDigest: unknown mode unchecked');
m('M12-digest-keys', MD, T_MODES, "  check(Array.isArray(keys) && keys.every((k): k is string => typeof k === 'string' && isKnownCopyKey(k)), 'P13_UNSUPPORTED', 'unknown copy key');\n", '', 'modeDisclosureDigest: descriptor copy keys unchecked');
m('M13-digest-lines', MD, T_MODES, 'lines: (keys as readonly string[]).map((key) => ({ key, text: copyText(key) ?? \'\' }))', 'lines: []', 'modeDisclosureDigest: line text not covered by the digest');
m('M14-modes-count', MD, T_MODES, "Object.freeze(['standard', 'confidential-fhe', 'shielded-zk'] as const)", "Object.freeze(['standard', 'confidential-fhe', 'shielded-zk', 'hybrid'] as const)", 'a fourth mode id (hybrid)');
m('S47-decrypt-only-false', S, T_SDK, "const decryptOnly = purpose === 'decrypt';", 'const decryptOnly = false;', 'decryptOnly always false (a decrypt session loads the key and may encrypt)');
m('S48-decrypt-only-true', S, T_SDK, "const decryptOnly = purpose === 'decrypt';", 'const decryptOnly = true;', 'decryptOnly always true (no session loads the key or encrypts)');
m('S49-decrypt-only-default', S, T_SDK, "const decryptOnly = purpose === 'decrypt';", "const decryptOnly = purpose !== 'encrypt';", 'an absent or unknown purpose is read as decrypt-only (not fail closed)');
del('S50-decrypt-only-refusal', S, T_SDK, "        if (decryptOnly) throw new CtError('BACKEND_UNAVAILABLE', 'session was opened for decryption only');\n", "drop the 'session was opened for decryption only' refusal");
m('S61-keyinuse-fetch-error', S, T_SDK, "  } catch {\n    throw new CtError('BACKEND_UNAVAILABLE', 'could not read back the FHE key material in use');\n", "  } catch (e) {\n    throw e;\n", 'assertKeyInUse: raw read-back failure surfaced');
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
m('T68-commitment-required', TM, T_TERMS, "check(verified.termsDigest === undefined, INVALID, 'the signed invoice requires its terms');", '', 'committed invoice accepts an omitted sidecar');
m('T69-commitment-equality', TM, T_TERMS, "t.privacyMode !== 'standard' && digestOf(t) === termsDigest", "t.privacyMode !== 'standard'", 'committed invoice accepts a different seller-signed sidecar');
m('T70-confidential-signature', TM, T_TERMS, "check(ok, INCOMPATIBLE, 'confidential invoice signature invalid');", '', 'confidential envelope signature verdict ignored');
m('T71-file-accepts-legacy', TM, T_TERMS, "check(termsDigest !== undefined, INCOMPATIBLE, 'a committed confidential invoice is required');", '', 'protected request accepts a legacy removable-sidecar invoice');
m('T72-file-byte-limit', SRC.confidentialFile, T_TERMS, "bytes.byteLength <= maxPlaintext", "text.length <= maxPlaintext", 'protected export measures UTF-16 units instead of UTF-8 bytes');
m('T73-file-strict-utf8', SRC.confidentialFile, T_TERMS, 'fatal: true, ignoreBOM: true', 'fatal: false, ignoreBOM: true', 'protected import replaces malformed UTF-8 in signed text');
m('ST01-update-verdict-hash', SRC.store, T_STORE, "    if (settles(patch.state)) check(txHash !== undefined, 'P13_TRANSITION', 'a verdict needs a recorded transaction hash');\n", '', 'update: verified or reverted without a transaction hash accepted');
m('ST02-update-claim-ignored', SRC.store, T_STORE, "check(await this.#claimTx(txHash, recordId), 'P13_RECORD_CONFLICT', 'transaction already belongs to another record');", 'await this.#claimTx(txHash, recordId);', 'update: claim result ignored (another record may settle the same hash)');
m('ST03-update-claim-never', SRC.store, T_STORE, "check(await this.#claimTx(txHash, recordId), 'P13_RECORD_CONFLICT', 'transaction already belongs to another record');", 'void txHash;', 'update: the transaction is never claimed');
m('ST04-update-claim-first-only', SRC.store, T_STORE, 'if (txHash !== undefined && (knownTx === undefined || settles(patch.state)))', 'if (txHash !== undefined && knownTx === undefined)', 'update: no claim check when a verdict is filed');
m('ST05-update-claim-verdict-only', SRC.store, T_STORE, 'if (txHash !== undefined && (knownTx === undefined || settles(patch.state)))', 'if (txHash !== undefined && settles(patch.state))', 'update: no claim when the hash is first recorded');
m('ST06-update-claim-always', SRC.store, T_STORE, 'if (txHash !== undefined && (knownTx === undefined || settles(patch.state)))', 'if (txHash !== undefined)', 'update: claim re-checked on every transition that carries a hash (blocks a reorg rollback)');
m('ST10-claim-key-namespace-digest', SRC.store, T_STORE, 'stringToBytes(`${this.#namespace}\\n${txHash}`)', 'stringToBytes(`${txHash}`)', 'claim key digest not bound to the namespace');
m('ST11-claim-key-namespace-prefix', SRC.store, T_STORE, '`${this.#namespace}/tx-${sha256(', '`tx-${sha256(', 'claim key without the namespace prefix (claims shared across profiles)');
m('ST12-claim-holder-compare', SRC.store, T_STORE, 'return equalBytes(await this.#sealer.open(aad, held), hexToBytes(recordId));', 'return (await this.#sealer.open(aad, held)).length > 0;', 'claim: any readable claim counts as held by this record');
m('ST13-claim-unreadable', SRC.store, T_STORE, 'return false; // unreadable claim: keep it, refuse', 'return true; // unreadable claim: keep it, refuse', 'claim: an unreadable claim counts as held by this record');
m('ST14-claim-vanished', SRC.store, T_STORE, 'if (held === undefined) return false; // vanished between the two calls: let the caller retry rather than assume', 'if (held === undefined) return true;', 'claim: a claim that vanished counts as won');
m('ST17-create-no-hash', SRC.store, T_STORE, "    check(r.evidence?.txHash === undefined, 'P13_RECORD_INVALID', 'new records carry no transaction hash');\n", '', 'create: a new record may carry a transaction hash (recorded without a claim)');
m('ST18-settles-verified-only', SRC.store, T_STORE, "const settles = (s: P13State): boolean => s === 'verified' || s === 'reverted';", "const settles = (s: P13State): boolean => s === 'verified';", 'settles(): reverted is not a verdict');
m('ST19-settles-reverted-only', SRC.store, T_STORE, "const settles = (s: P13State): boolean => s === 'verified' || s === 'reverted';", "const settles = (s: P13State): boolean => s === 'reverted';", 'settles(): verified is not a verdict');
m('ST20-claim-salt-unused', SRC.store, T_STORE, 'concat([stringToBytes(CLAIM_DOMAIN), salt, stringToBytes(', 'concat([stringToBytes(CLAIM_DOMAIN), stringToBytes(', 'claim key digest does not cover the claim salt (a key-name reader can test public hashes)');
m('ST22-salt-key-listed', SRC.store, T_STORE, '.filter((k) => k.startsWith(prefix) && RECORD_ID_RE.test(k.slice(prefix.length)));', '.filter((k) => k.startsWith(prefix) && (RECORD_ID_RE.test(k.slice(prefix.length)) || k === this.#saltKey()));', 'salt key included in record listing, counts, export and the record cap');
m('ST24-salt-aad', SRC.store, T_STORE, 'new TextEncoder().encode(`${SALT_DOMAIN}${key}`)', 'new TextEncoder().encode(SALT_DOMAIN)', 'salt value not bound to its key (a salt can be moved to another namespace)');
m('ST27-import-salt-late', SRC.store, T_STORE, "    if (staged.some((s) => s.record.evidence?.txHash !== undefined)) await this.#claimSalt();\n", '', 'importBackup: salt read only at the first claim (an unreadable salt refuses a half-written import)');
m('ST28-salt-size', SRC.store, T_STORE, 'const SALT_BYTES = 32;', 'const SALT_BYTES = 16;', 'claim salt 32 -> 16 bytes');
m('ST29-salt-failure-open', SRC.store, T_STORE, "      return fail('P13_RECORD_CONFLICT', 'claim salt unreadable');\n", '      return new Uint8Array(32);\n', 'an unopenable salt is replaced by a constant (claims keyed by nothing secret)');
m('ST30-salt-vanished', SRC.store, T_STORE, "    check(held !== undefined, 'P13_RECORD_CONFLICT', 'claim salt unreadable');\n", '', 'a salt that vanished after the lost compare-and-set is not refused');
m('ST31-salt-removed-claims', SRC.store, T_STORE, "      check(!claims, 'P13_RECORD_CONFLICT', 'claim salt unreadable');\n", '', 'a removed salt is silently recreated while claim keys exist, switching every recorded claim off');
m('W01-forbidden-link', SRC.copy, T_COPY, 'break(s|ing)?\\s+the\\s+(on[- ]?chain\\s+)?link|', '', 'FORBIDDEN: the "break(s/ing) the (on-chain) link" alternative dropped');
m('W02-forbidden-link-onchain', SRC.copy, T_COPY, 'break(s|ing)?\\s+the\\s+(on[- ]?chain\\s+)?link|', 'break(s|ing)?\\s+the\\s+link|', 'FORBIDDEN: "breaks the on-chain link" no longer matched');
m('W03-forbidden-link-inflect', SRC.copy, T_COPY, 'break(s|ing)?\\s+the\\s+(on[- ]?chain\\s+)?link|', 'breaks\\s+the\\s+(on[- ]?chain\\s+)?link|', 'FORBIDDEN: only "breaks" matched (not "break" or "breaking")');
m('W04-forbidden-link-hyphen', SRC.copy, T_COPY, 'break(s|ing)?\\s+the\\s+(on[- ]?chain\\s+)?link|', 'break(s|ing)?\\s+the\\s+(on-chain\\s+)?link|', 'FORBIDDEN: "onchain" and "on chain" spellings no longer matched');

export const MUTANTS = M;

// ---------------------------------------------------------------- runner
const USAGE = 'usage: mutate-security.mjs <copyRoot> [--out report.json] [--label name] [--killers] [--only id,id] [--check-anchors]';

/** A usage error: reported with the usage line, exit code 2. */
class UsageError extends Error {}

export function parseArgs(argv) {
  const a = { root: undefined, out: undefined, label: 'run', killers: false, only: undefined, checkAnchors: false };
  const rest = [...argv];
  const seen = new Set();
  const value = (name) => {
    const v = rest.shift();
    if (v === undefined || v === '' || v.startsWith('--')) throw new UsageError(`missing value for ${name}`);
    return v;
  };
  while (rest.length > 0) {
    const t = rest.shift();
    if (t.startsWith('-')) {
      if (seen.has(t)) throw new UsageError('option given twice');
      seen.add(t);
    }
    if (t === '--out') a.out = value('--out');
    else if (t === '--label') a.label = value('--label');
    else if (t === '--killers') a.killers = true;
    else if (t === '--check-anchors') a.checkAnchors = true;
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
  // The check above depends on where the running copy lives. A copy run from a worktree or temp dir would accept the
  // main checkout, so also refuse any target inside a git main working tree (its git dir is the common dir). Linked
  // worktrees and plain non-git copies stay allowed.
  const targetTop = gitToplevel(dirname(real));
  if (targetTop !== undefined && isMainWorkingTree(targetTop)) {
    throw new Error('refusing to mutate files inside a main git working tree; pass a disposable copy or a separate worktree');
  }
}

/** True when `top` is a git main working tree rather than a linked worktree (`git worktree add`). */
function isMainWorkingTree(top) {
  try {
    const [gitDir, commonDir] = execFileSync('git', ['-C', top, 'rev-parse', '--absolute-git-dir', '--git-common-dir'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .trim()
      .split('\n');
    return realpathSync(gitDir) === realpathSync(resolve(top, commonDir));
  } catch {
    // Unreadable git state: fail closed.
    return true;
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

/**
 * Classifies one vitest run from its JSON report: killed only when at least one TEST failed. A failure to load a file
 * (transform or import error) has no failed test and is an `error`, never a kill.
 */
export function classify(exitCode, report, timedOut) {
  if (timedOut) return { status: 'timeout', killedBy: [] };
  if (report === undefined) return { status: 'error', killedBy: [] };
  const failedTests = Number(report.numFailedTests ?? 0);
  const killedBy = [...new Set((report.testResults ?? []).filter((r) => (r.assertionResults ?? []).some((x) => x.status === 'failed')).map((r) => r.name))];
  // A failed test counts whether the report's counter or the per-test results show it.
  if (failedTests > 0 || killedBy.length > 0) return { status: 'killed', killedBy };
  if (exitCode === 0 && Number(report.numFailedTestSuites ?? 0) === 0 && Number(report.numPassedTests ?? 0) > 0) return { status: 'survived', killedBy: [] };
  return { status: 'error', killedBy: [] };
}

// Asynchronous on purpose: a blocking spawnSync would starve the event loop and defer the signal handlers until the
// whole run had finished.
function runVitest(pkgDir, files, reportDir) {
  return new Promise((resolveRun) => {
    const t0 = Date.now();
    const outFile = join(reportDir, `r-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
    const child = spawn('npx', ['vitest', 'run', ...files, '--coverage=false', '--reporter=json', `--outputFile=${outFile}`], {
      cwd: pkgDir,
      env: childEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true, // own process group, so an interrupt or a timeout can stop npx and the vitest workers together
    });
    children.add(child);
    const MAX = 4 * 1024 * 1024;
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
      let report;
      try {
        report = JSON.parse(readFileSync(outFile, 'utf8'));
      } catch {
        report = undefined;
      }
      rmSync(outFile, { force: true });
      // Suite-level failures (a file that could not be collected) carry their reason only in the report.
      const suiteErrors = (report?.testResults ?? [])
        .filter((r) => r.status === 'failed' && typeof r.message === 'string' && r.message !== '')
        .map((r) => `${basename(String(r.name))}: ${r.message.slice(0, 600)}`);
      resolveRun({ ...classify(code, report, timedOut), ms: Date.now() - t0, out: suiteErrors.length > 0 ? `${out}\n${suiteErrors.join('\n')}` : out });
    };
    child.on('error', () => finish(1));
    child.on('close', (code) => finish(code));
  });
}

function childEnv() {
  const env = { ...process.env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0' };
  delete env.P13_QUAL_RUNS;
  delete env.P13_QUAL_LEDGER;
  return env;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.only) {
    const unknown = unknownMutantIds(args.only);
    if (unknown.length > 0) throw new UsageError(`--only ids not found: ${unknown.join(', ')}`);
  }
  const ids = new Set();
  for (const mu of M) {
    if (ids.has(mu.id)) throw new Error(`duplicate mutant id ${mu.id}`);
    ids.add(mu.id);
  }
  installRestoreHandlers();
  const root = resolve(args.root);
  const pkgDir = join(root, PKG_REL);
  if (!existsSync(pkgDir)) throw new Error('not a repository copy: the package directory is missing');
  if (realpathSync(pkgDir) === realpathSync(MAIN_PKG)) throw new Error('refusing to mutate the repository that holds this script; pass a disposable copy');
  if (!existsSync(join(pkgDir, SRC.artifacts))) throw new Error('not a repository copy: zama-artifacts.ts is missing');
  // Every file that may be written (mutated sources, copied qualification and killer tests) must resolve outside the
  // main checkout.
  for (const rel of new Set([...M.map((x) => x.file), ...QUAL_FILES, KILLER_GENERAL, KILLER_P13])) assertOutsideMainCheckout(join(pkgDir, rel));

  if (args.checkAnchors) {
    let bad = 0;
    for (const mu of M) {
      const n = readFileSync(join(pkgDir, mu.file), 'utf8').split(mu.find).length - 1;
      if (n !== 1) {
        bad++;
        console.log(`${mu.id}: find matched ${n} times`);
      }
    }
    console.log(`${M.length} mutants, ${bad} anchor problem(s)`);
    process.exitCode = bad === 0 ? 0 : 1;
    return;
  }

  for (const rel of QUAL_FILES) {
    const to = join(pkgDir, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(MAIN_PKG, rel), to);
  }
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
  const reportDir = mkdtempSync(join(tmpdir(), 'p13-mutate-'));

  // Baseline: all mapped files unmutated must pass.
  const selected = M.filter((mu) => !args.only || args.only.has(mu.id));
  const allTests = [...new Set(selected.flatMap((x) => withKillers(x.file, x.tests)))];
  const base = await runVitest(pkgDir, allTests, reportDir);
  if (base.status !== 'survived') {
    console.error(base.out.slice(-4000));
    throw new Error(`baseline run is not green (${base.status}); aborting`);
  }
  console.log(`baseline green (${allTests.length} test files, ${base.ms} ms)`);

  const results = [];
  for (const mu of selected) {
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
      res = await runVitest(pkgDir, withKillers(mu.file, mu.tests), reportDir);
    } finally {
      restore();
    }
    if (readFileSync(path, 'utf8') !== original) throw new Error(`restore failed for ${mu.file}`);
    results.push({
      id: mu.id, file: mu.file, desc: mu.desc, status: res.status, ms: res.ms, killedBy: res.killedBy,
      ...(mu.equivalent ? { equivalent: mu.equivalent } : {}),
      ...(res.status === 'error' || res.status === 'timeout' ? { note: res.out.slice(-1500) } : {}),
    });
    console.log(`${mu.id}: ${res.status.toUpperCase()}${res.killedBy.length ? ` by ${res.killedBy.map((f) => f.slice(f.indexOf('/src/') + 1)).join(',')}` : ''}${mu.equivalent ? ' [declared equivalent]' : ''} (${res.ms} ms)`);
  }
  rmSync(reportDir, { recursive: true, force: true });

  const count = (s) => results.filter((r) => r.status === s).length;
  const valid = results.filter((r) => r.status !== 'invalid');
  const survivors = results.filter((r) => r.status === 'survived');
  const undeclared = survivors.filter((r) => r.equivalent === undefined).map((r) => r.id);
  const summary = {
    label: args.label,
    killersIncluded: killerFiles,
    qualFilesCopied: QUAL_FILES,
    total: results.length,
    invalid: count('invalid'),
    killed: count('killed'),
    timeout: count('timeout'),
    error: count('error'),
    survived: survivors.length,
    survivedDeclaredEquivalent: survivors.length - undeclared.length,
    survivedUndeclared: undeclared.length,
    declaredEquivalentButKilled: results.filter((r) => r.equivalent !== undefined && r.status === 'killed').map((r) => r.id),
    scoreKilledOverValid: valid.length === 0 ? null : Number(((count('killed') / valid.length) * 100).toFixed(2)),
    scoreKilledOverNonEquivalent: valid.length === 0 ? null : Number(((count('killed') / (valid.length - (survivors.length - undeclared.length))) * 100).toFixed(2)),
  };
  console.log(JSON.stringify(summary));
  if (args.out) {
    mkdirSync(dirname(resolve(args.out)), { recursive: true });
    writeFileSync(resolve(args.out), `${JSON.stringify({ summary, results }, null, 2)}\n`);
  }
  if (undeclared.length > 0) console.log(`undeclared survivors: ${undeclared.join(', ')}`);
  const broken = results.filter((r) => r.status === 'error' || r.status === 'invalid' || r.status === 'timeout').map((r) => r.id);
  if (broken.length > 0) console.error(`harness problem: ${broken.length} mutant(s) ended as error, invalid or timeout: ${broken.join(', ')}`);
  // Fail closed: an undeclared survivor or any run that did not end in a test verdict is not a pass.
  if (broken.length > 0 || undeclared.length > 0) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    const usage = err instanceof UsageError;
    console.error(`${err instanceof Error ? err.message : 'harness error'}${usage ? `\n${USAGE}` : ''}`);
    process.exit(usage ? 2 : 1);
  });
}
