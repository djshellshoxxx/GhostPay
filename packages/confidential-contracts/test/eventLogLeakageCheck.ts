import { ethers } from "ethers";
import FHEVMExecutorArtifact from "@fhevm/host-contracts/artifacts/contracts/FHEVMExecutor.sol/FHEVMExecutor.json";
import ACLArtifact from "@fhevm/host-contracts/artifacts/contracts/ACL.sol/ACL.json";
import { FEE_DIVISOR, LOCAL_ACL, type Deployment } from "./helpers";

/** Local-mock FHEVMExecutor address (ZamaConfig `_getLocalConfig`, @fhevm/solidity 0.11.1). */
export const LOCAL_FHEVM_EXECUTOR = "0xe3a9105a3a932253A70F126eb1E3b589C643dD24";
/** Selector of `confidentialTransfer(address,bytes32)` embedded at metadata[1..5]. */
export const CT_SELECTOR = "0x5bebed7e";
/** Exact ERC-5564 confidential announcement metadata byte length: viewTag(1)+selector(4)+token(20)+netHandle(32). */
export const CT_METADATA_BYTES = 57;

export const FHEVM_EXECUTOR_IFACE = new ethers.Interface(FHEVMExecutorArtifact.abi);
export const ACL_IFACE = new ethers.Interface(ACLArtifact.abi);

/** FheType byte values in @fhevm/host-contracts 0.10.0. */
export const FHE_TYPE_BOOL = 0;
export const FHE_TYPE_UINT64 = 5;
const VALID_FHE_TYPES = new Set([0, 2, 3, 4, 5, 6, 7, 8]);

/** Tight allow-list of binary FHE ops emitted by GhostPayConfidentialRouter + OZ ERC7984. */
const PAY_BINARY_FHE_EVENTS = new Set(["FheAdd", "FheSub", "FheDiv", "FheGe"]);
const FLUSH_BINARY_FHE_EVENTS = new Set(["FheAdd", "FheSub", "FheGe"]);

export interface RawLogLike {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
}

export interface LeakageFinding {
  readonly logIndex: number;
  readonly address: string;
  readonly event: string;
  readonly reason: string;
}

export interface LegacyFlatMatch {
  readonly logIndex: number;
  readonly address: string;
  readonly secret: bigint;
  readonly needle: string;
  readonly flatNibbleOffset: number;
  readonly dataByteOffset: number | null;
  readonly crossesWordBoundary: boolean;
}

export interface ConfidentialLogCheckOptions {
  readonly deployment: Pick<Deployment, "router" | "token" | "announcer" | "routerAddr" | "tokenAddr">;
  readonly mode: "payConfidential" | "flushFees";
  readonly secrets: readonly bigint[];
  readonly chainId?: bigint;
  readonly executorAddr?: string;
  readonly aclAddr?: string;
  readonly feeRecipient?: string;
  readonly payer?: string;
  readonly stealth?: string;
  readonly viewTag?: string;
}

export interface ConfidentialLogCheckResult {
  readonly ok: boolean;
  readonly findings: readonly LeakageFinding[];
  readonly totalLogs: number;
  readonly countsByEvent: Record<string, number>;
}

/**
 * Checks whether a 32-byte hex value conforms to the fhEVM handle layout:
 *   bytes[0..20]  = keccak256 prefix (21 bytes, must not be all-zero so no uint64/uint80 plaintext passes)
 *   byte[21]      = 0xff (computed handle) or input index 0x00..0xfe
 *   bytes[22..29] = big-endian uint64(chainId)
 *   byte[30]      = valid FheType (or exact `expectedType` when supplied)
 *   byte[31]      = handle version 0x00
 */
export function isStructuredFheHandle(hex: string, chainId: bigint, expectedType?: number): boolean {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) return false;
  const bytes = ethers.getBytes(hex);
  if (bytes.length !== 32) return false;
  if (bytes[31] !== 0x00) return false;
  if (expectedType !== undefined) {
    if (bytes[30] !== expectedType) return false;
  } else if (!VALID_FHE_TYPES.has(bytes[30])) {
    return false;
  }

  let encodedChainId = 0n;
  for (let i = 22; i < 30; i++) {
    encodedChainId = (encodedChainId << 8n) | BigInt(bytes[i]);
  }
  if (encodedChainId !== chainId) return false;

  // Reject any all-zero 21-byte prefix: prevents a zero-padded plaintext uint64/uint80 from
  // masquerading as a handle even if its low bytes coincide with chainId || type || version.
  for (let i = 0; i < 21; i++) {
    if (bytes[i] !== 0) return true;
  }
  return false;
}

function toBeBytes(value: bigint, width: number): Uint8Array {
  return ethers.getBytes(ethers.toBeHex(value, width));
}

function toLeBytes(value: bigint, width: number): Uint8Array {
  return toBeBytes(value, width).reverse();
}

/** Byte-aligned search for a fixed-width pattern inside a byte slice (avoids nibble-shift artifacts). */
function findByteAlignedOffsets(haystack: Uint8Array, needle: Uint8Array): number[] {
  const out: number[] = [];
  if (needle.length === 0 || haystack.length < needle.length) return out;
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    out.push(i);
  }
  return out;
}

/**
 * Verifies canonical ABI encoding by re-encoding `parsed` and comparing topics + data byte-for-byte.
 * Catches trailing plaintext bytes in `log.data`, dirty zero-padding in `bytes1`/dynamic `bytes`,
 * non-canonical ABI gaps, dirty upper bits on `uint8`/`address`, and extra unreferenced topics.
 */
function verifyCanonicalEncoding(
  iface: ethers.Interface,
  parsed: ethers.LogDescription,
  log: RawLogLike,
): string | null {
  const canonical = iface.encodeEventLog(parsed.fragment, Array.from(parsed.args));
  if (canonical.topics.length !== log.topics.length) {
    return `non-canonical topic count: expected ${canonical.topics.length}, got ${log.topics.length}`;
  }
  for (let i = 0; i < canonical.topics.length; i++) {
    if (canonical.topics[i].toLowerCase() !== log.topics[i].toLowerCase()) {
      return `non-canonical topic[${i}] encoding`;
    }
  }
  if (canonical.data.toLowerCase() !== log.data.toLowerCase()) {
    return `non-canonical data encoding (expected ${canonical.data.length} hex chars, got ${log.data.length}; possible trailing plaintext or dirty padding)`;
  }
  return null;
}

/**
 * Replicates the legacy flat-concatenation nibble-level scan from CT-C-2 (pre-fix) for
 * deterministic reproduction and forensic classification of issue #414.
 */
export function findLegacyFlatConcatMatches(
  logs: readonly RawLogLike[],
  secrets: readonly bigint[],
): LegacyFlatMatch[] {
  const matches: LegacyFlatMatch[] = [];
  for (const [logIndex, log] of logs.entries()) {
    const blob = ethers.getBytes(ethers.concat([...log.topics, log.data]));
    const blobHex = ethers.hexlify(blob).slice(2).toLowerCase();
    const topicsBytes = log.topics.length * 32;
    for (const secret of secrets) {
      if (secret < 0n || secret >= (1n << 64n)) continue;
      const needle = ethers.toBeHex(secret, 8).slice(2).toLowerCase();
      let pos = blobHex.indexOf(needle);
      while (pos !== -1) {
        const byteStart = Math.floor(pos / 2);
        const byteEnd = Math.ceil((pos + needle.length) / 2) - 1;
        const crossesWordBoundary = Math.floor(byteStart / 32) !== Math.floor(byteEnd / 32);
        const dataByteOffset = byteStart >= topicsBytes && pos % 2 === 0 ? byteStart - topicsBytes : null;
        matches.push({
          logIndex,
          address: log.address,
          secret,
          needle: `0x${needle}`,
          flatNibbleOffset: pos,
          dataByteOffset,
          crossesWordBoundary,
        });
        pos = blobHex.indexOf(needle, pos + 1);
      }
    }
  }
  return matches;
}

/**
 * Field-boundary-aware, canonically verified, ABI-whitelisted event-log confidentiality checker
 * for GhostPay confidential transactions (`payConfidential` and `flushFees`).
 *
 * Unlike flat byte-stream substring scanning (which false-positives across `FHEVMExecutor`
 * `bytes1 scalarByte` trailing zero-padding + `bytes32 result` handle prefixes — issue #414),
 * this verifier enforces:
 *   1. Strict emitter + event allow-listing (rejects unknown emitters, unknown events,
 *      `AmountDisclosed`, `AllowedForDecryption`, `DelegatedForUserDecryption`, and ERC-20 `Transfer`).
 *   2. Canonical ABI round-trip equality (`encodeEventLog` == raw `topics` + `data`) on every log,
 *      preventing trailing plaintext bytes, dirty padding, ABI gaps, dirty upper bits, and extra topics.
 *   3. Structured fhEVM handle validation (including exact `euint64` type check on token/router/announcement
 *      handles) plus provenance check that emitted payment/flush handles originate from `FHEVMExecutor`
 *      results in the same transaction.
 *   4. `FHEVMExecutor` caller/operand guards (`caller` in `{router, token}`, `TrivialEncrypt.pt === 0`
 *      and `toType === 5`, `FheDiv` scalar-only `rhs === FEE_DIVISOR` in `payConfidential` only,
 *      all other binary ops `scalarByte === 0x00`, `VerifyInput` in `payConfidential` only).
 *   5. Allow-list `ACL.Allowed` recipient validation (`{router, token, payer, stealth}` in `payConfidential`
 *      excluding `feeRecipient`; `{router, token, feeRecipient}` in `flushFees`).
 *   6. Exact `ConfidentialTransfer` cardinality & binding (2 transfers in `payConfidential`;
 *      1 `router -> feeRecipient` transfer matching `FeesFlushed.feeHandle` in `flushFees`) and
 *      exact 57-byte `Announcement.metadata` + 33-byte compressed `ephemeralPubKey` validation.
 *   7. Byte-aligned 8-byte BE/LE (all non-zero secrets) and 4-byte BE/LE (secrets in `[2^16, 2^32)`)
 *      scans of every non-handle byte field (`ephemeralPubKey`, `inputProof` outside the verified
 *      `inputHandle` slice, `metadata[0..25]`).
 */
export function checkConfidentialTxLogs(
  logs: readonly RawLogLike[],
  opts: ConfidentialLogCheckOptions,
): ConfidentialLogCheckResult {
  const { deployment: d, mode } = opts;
  const chainId = opts.chainId ?? 31337n;
  const routerAddr = d.routerAddr.toLowerCase();
  const tokenAddr = d.tokenAddr.toLowerCase();
  const announcerAddr = (d.announcer.target as string).toLowerCase();
  const executorAddr = (opts.executorAddr ?? LOCAL_FHEVM_EXECUTOR).toLowerCase();
  const aclAddr = (opts.aclAddr ?? LOCAL_ACL).toLowerCase();
  const feeRecipientLower = opts.feeRecipient?.toLowerCase();
  const payerLower = opts.payer?.toLowerCase();
  const stealthLower = opts.stealth?.toLowerCase();

  const allowedCallers = new Set([routerAddr, tokenAddr]);
  const allowedBinaryOps = mode === "payConfidential" ? PAY_BINARY_FHE_EVENTS : FLUSH_BINARY_FHE_EVENTS;

  const nonZeroSecrets = [...new Set(opts.secrets.filter((s) => s > 0n && s < (1n << 64n)))];
  const secretSet = new Set(nonZeroSecrets);
  const findings: LeakageFinding[] = [];
  const countsByEvent: Record<string, number> = {};

  const record = (logIndex: number, address: string, event: string, reason: string) => {
    findings.push({ logIndex, address, event, reason });
  };

  const scanNonHandleBytes = (
    logIndex: number,
    address: string,
    event: string,
    fieldName: string,
    bytes: Uint8Array,
  ) => {
    for (const secret of nonZeroSecrets) {
      const be8 = findByteAlignedOffsets(bytes, toBeBytes(secret, 8));
      if (be8.length > 0) {
        record(logIndex, address, event, `${fieldName} contains 8-byte BE encoding of secret ${secret} at byte offset(s) ${be8.join(",")}`);
      }
      const le8 = findByteAlignedOffsets(bytes, toLeBytes(secret, 8));
      if (le8.length > 0) {
        record(logIndex, address, event, `${fieldName} contains 8-byte LE encoding of secret ${secret} at byte offset(s) ${le8.join(",")}`);
      }
      // Also scan 4-byte uint32 BE/LE encodings for secrets with >= 16 bits (< 2^32) to catch uint32 packing.
      if (secret >= 0x10000n && secret < (1n << 32n)) {
        const be4 = findByteAlignedOffsets(bytes, toBeBytes(secret, 4));
        if (be4.length > 0) {
          record(logIndex, address, event, `${fieldName} contains 4-byte BE encoding of secret ${secret} at byte offset(s) ${be4.join(",")}`);
        }
        const le4 = findByteAlignedOffsets(bytes, toLeBytes(secret, 4));
        if (le4.length > 0) {
          record(logIndex, address, event, `${fieldName} contains 4-byte LE encoding of secret ${secret} at byte offset(s) ${le4.join(",")}`);
        }
      }
    }
  };

  const requireHandle = (
    logIndex: number,
    address: string,
    event: string,
    fieldName: string,
    value: unknown,
    expectedType?: number,
  ): string | null => {
    if (typeof value !== "string" || !isStructuredFheHandle(value, chainId, expectedType)) {
      const typeNote = expectedType !== undefined ? ` type=${expectedType}` : "";
      record(logIndex, address, event, `${fieldName} is not a structured fhEVM handle (chain=${chainId}${typeNote}): ${String(value)}`);
      return null;
    }
    return value.toLowerCase();
  };

  let routerNetHandle: string | null = null;
  let routerFeeHandle: string | null = null;
  let announcementNetHandle: string | null = null;
  const executorResults = new Set<string>();
  const tokenTransfers: { logIndex: number; from: string; to: string; amount: string }[] = [];
  let fheDivCount = 0;

  for (const [logIndex, log] of logs.entries()) {
    const addrLower = log.address.toLowerCase();

    if (addrLower === routerAddr) {
      let parsed: ethers.LogDescription | null;
      try {
        parsed = d.router.interface.parseLog({ topics: [...log.topics], data: log.data });
      } catch {
        parsed = null;
      }
      if (!parsed) {
        record(logIndex, log.address, "Router:unknown", `undecodable router log topic0=${log.topics[0] ?? "none"}`);
        continue;
      }
      const canonErr = verifyCanonicalEncoding(d.router.interface, parsed, log);
      if (canonErr) record(logIndex, log.address, `Router.${parsed.name}`, canonErr);

      countsByEvent[`Router.${parsed.name}`] = (countsByEvent[`Router.${parsed.name}`] ?? 0) + 1;
      if (mode === "payConfidential") {
        if (parsed.name !== "ConfidentialPayment") {
          record(logIndex, log.address, `Router.${parsed.name}`, "unexpected router event during payConfidential");
          continue;
        }
        const evToken = (parsed.args.token as string).toLowerCase();
        if (evToken !== tokenAddr) {
          record(logIndex, log.address, "Router.ConfidentialPayment", `token ${evToken} !== ${tokenAddr}`);
        }
        routerNetHandle = requireHandle(logIndex, log.address, "Router.ConfidentialPayment", "netHandle", parsed.args.netHandle, FHE_TYPE_UINT64);
      } else {
        if (parsed.name !== "FeesFlushed") {
          record(logIndex, log.address, `Router.${parsed.name}`, "unexpected router event during flushFees");
          continue;
        }
        const evToken = (parsed.args.token as string).toLowerCase();
        if (evToken !== tokenAddr) {
          record(logIndex, log.address, "Router.FeesFlushed", `token ${evToken} !== ${tokenAddr}`);
        }
        routerFeeHandle = requireHandle(logIndex, log.address, "Router.FeesFlushed", "feeHandle", parsed.args.feeHandle, FHE_TYPE_UINT64);
      }
      continue;
    }

    if (addrLower === tokenAddr) {
      let parsed: ethers.LogDescription | null;
      try {
        parsed = d.token.interface.parseLog({ topics: [...log.topics], data: log.data });
      } catch {
        parsed = null;
      }
      if (!parsed) {
        record(logIndex, log.address, "Token:unknown", `undecodable token log topic0=${log.topics[0] ?? "none"}`);
        continue;
      }
      const canonErr = verifyCanonicalEncoding(d.token.interface, parsed, log);
      if (canonErr) record(logIndex, log.address, `Token.${parsed.name}`, canonErr);

      countsByEvent[`Token.${parsed.name}`] = (countsByEvent[`Token.${parsed.name}`] ?? 0) + 1;
      if (parsed.name !== "ConfidentialTransfer") {
        record(logIndex, log.address, `Token.${parsed.name}`, `forbidden token event during ${mode} (possible plaintext disclosure)`);
        continue;
      }
      const amountHandle = requireHandle(logIndex, log.address, "Token.ConfidentialTransfer", "amount", parsed.args.amount, FHE_TYPE_UINT64);
      if (amountHandle) {
        tokenTransfers.push({
          logIndex,
          from: (parsed.args.from as string).toLowerCase(),
          to: (parsed.args.to as string).toLowerCase(),
          amount: amountHandle,
        });
      }
      continue;
    }

    if (addrLower === announcerAddr) {
      let parsed: ethers.LogDescription | null;
      try {
        parsed = d.announcer.interface.parseLog({ topics: [...log.topics], data: log.data });
      } catch {
        parsed = null;
      }
      if (!parsed || parsed.name !== "Announcement" || mode !== "payConfidential") {
        record(logIndex, log.address, `Announcer.${parsed?.name ?? "unknown"}`, `unexpected announcer event during ${mode}`);
        continue;
      }
      const canonErr = verifyCanonicalEncoding(d.announcer.interface, parsed, log);
      if (canonErr) record(logIndex, log.address, "Announcer.Announcement", canonErr);

      countsByEvent["Announcer.Announcement"] = (countsByEvent["Announcer.Announcement"] ?? 0) + 1;
      const schemeId = parsed.args.schemeId as bigint;
      if (schemeId !== 1n) {
        record(logIndex, log.address, "Announcer.Announcement", `unexpected schemeId=${schemeId}`);
      }
      const caller = (parsed.args.caller as string).toLowerCase();
      if (caller !== routerAddr) {
        record(logIndex, log.address, "Announcer.Announcement", `caller ${caller} !== router ${routerAddr}`);
      }
      const stealthAddress = (parsed.args.stealthAddress as string).toLowerCase();
      if (stealthLower && stealthAddress !== stealthLower) {
        record(logIndex, log.address, "Announcer.Announcement", `stealthAddress ${stealthAddress} !== expected ${stealthLower}`);
      }
      const ephBytes = ethers.getBytes(parsed.args.ephemeralPubKey as string);
      if (ephBytes.length !== 33 || (ephBytes[0] !== 0x02 && ephBytes[0] !== 0x03)) {
        record(logIndex, log.address, "Announcer.Announcement", `invalid ephemeralPubKey length/prefix`);
      }
      scanNonHandleBytes(logIndex, log.address, "Announcer.Announcement", "ephemeralPubKey", ephBytes);

      const metaBytes = ethers.getBytes(parsed.args.metadata as string);
      if (metaBytes.length !== CT_METADATA_BYTES) {
        record(logIndex, log.address, "Announcer.Announcement", `metadata length ${metaBytes.length} !== ${CT_METADATA_BYTES}`);
        scanNonHandleBytes(logIndex, log.address, "Announcer.Announcement", "metadata", metaBytes);
      } else {
        if (opts.viewTag !== undefined && ethers.hexlify(metaBytes.slice(0, 1)).toLowerCase() !== opts.viewTag.toLowerCase()) {
          record(logIndex, log.address, "Announcer.Announcement", `metadata viewTag mismatch`);
        }
        const selector = ethers.hexlify(metaBytes.slice(1, 5)).toLowerCase();
        if (selector !== CT_SELECTOR) {
          record(logIndex, log.address, "Announcer.Announcement", `metadata selector ${selector} !== ${CT_SELECTOR}`);
        }
        const metaToken = ethers.hexlify(metaBytes.slice(5, 25)).toLowerCase();
        if (metaToken !== tokenAddr) {
          record(logIndex, log.address, "Announcer.Announcement", `metadata token ${metaToken} !== ${tokenAddr}`);
        }
        // Scan prefix [0..25] for any accidental packed secret; verify [25..57] is a structured euint64 handle.
        scanNonHandleBytes(logIndex, log.address, "Announcer.Announcement", "metadata[0..25]", metaBytes.slice(0, 25));
        const metaHandle = ethers.hexlify(metaBytes.slice(25, 57));
        announcementNetHandle = requireHandle(logIndex, log.address, "Announcer.Announcement", "metadata[25..57]", metaHandle, FHE_TYPE_UINT64);
      }
      continue;
    }

    if (addrLower === executorAddr) {
      let parsed: ethers.LogDescription | null;
      try {
        parsed = FHEVM_EXECUTOR_IFACE.parseLog({ topics: [...log.topics], data: log.data });
      } catch {
        parsed = null;
      }
      if (!parsed) {
        record(logIndex, log.address, "FHEVMExecutor:unknown", `undecodable executor log topic0=${log.topics[0] ?? "none"}`);
        continue;
      }
      const evName = `FHEVMExecutor.${parsed.name}`;
      const canonErr = verifyCanonicalEncoding(FHEVM_EXECUTOR_IFACE, parsed, log);
      if (canonErr) record(logIndex, log.address, evName, canonErr);

      countsByEvent[evName] = (countsByEvent[evName] ?? 0) + 1;
      const caller = (parsed.args.caller as string).toLowerCase();
      if (!allowedCallers.has(caller)) {
        record(logIndex, log.address, evName, `unexpected FHEVMExecutor caller ${caller}`);
      }

      if (allowedBinaryOps.has(parsed.name)) {
        const scalarByte = (parsed.args.scalarByte as string).toLowerCase();
        requireHandle(logIndex, log.address, evName, "lhs", parsed.args.lhs);
        const resHandle = requireHandle(logIndex, log.address, evName, "result", parsed.args.result);
        if (resHandle) executorResults.add(resHandle);
        if (parsed.name === "FheDiv") {
          fheDivCount++;
          if (fheDivCount > 1) {
            record(logIndex, log.address, evName, `expected at most 1 FheDiv during payConfidential, got ${fheDivCount}`);
          }
        }
        if (scalarByte === "0x01") {
          const rhsScalar = BigInt(parsed.args.rhs as string);
          if (parsed.name !== "FheDiv" || rhsScalar !== FEE_DIVISOR) {
            record(
              logIndex,
              log.address,
              evName,
              `unexpected plaintext scalar operand rhs=${rhsScalar} (only FheDiv with FEE_DIVISOR=${FEE_DIVISOR} is allowed)`,
            );
          }
        } else if (scalarByte === "0x00") {
          requireHandle(logIndex, log.address, evName, "rhs", parsed.args.rhs);
        } else {
          record(logIndex, log.address, evName, `invalid scalarByte=${scalarByte}`);
        }
      } else if (parsed.name === "FheIfThenElse") {
        requireHandle(logIndex, log.address, evName, "control", parsed.args.control, FHE_TYPE_BOOL);
        requireHandle(logIndex, log.address, evName, "ifTrue", parsed.args.ifTrue);
        requireHandle(logIndex, log.address, evName, "ifFalse", parsed.args.ifFalse);
        const resHandle = requireHandle(logIndex, log.address, evName, "result", parsed.args.result);
        if (resHandle) executorResults.add(resHandle);
      } else if (parsed.name === "TrivialEncrypt") {
        const pt = parsed.args.pt as bigint;
        const toType = parsed.args.toType as bigint;
        if (pt !== 0n) {
          record(logIndex, log.address, evName, `non-zero TrivialEncrypt plaintext pt=${pt} (plaintext amount leak)`);
        }
        if (toType !== BigInt(FHE_TYPE_UINT64)) {
          record(logIndex, log.address, evName, `unexpected TrivialEncrypt toType=${toType}`);
        }
        const resHandle = requireHandle(logIndex, log.address, evName, "result", parsed.args.result, FHE_TYPE_UINT64);
        if (resHandle) executorResults.add(resHandle);
      } else if (parsed.name === "VerifyInput" && mode === "payConfidential") {
        const inputHandle = requireHandle(logIndex, log.address, evName, "inputHandle", parsed.args.inputHandle, FHE_TYPE_UINT64);
        const resHandle = requireHandle(logIndex, log.address, evName, "result", parsed.args.result, FHE_TYPE_UINT64);
        if (resHandle) executorResults.add(resHandle);
        const inputType = parsed.args.inputType as bigint;
        if (inputType !== BigInt(FHE_TYPE_UINT64)) {
          record(logIndex, log.address, evName, `unexpected VerifyInput inputType=${inputType}`);
        }
        const userAddress = (parsed.args.userAddress as string).toLowerCase();
        if (payerLower && userAddress !== payerLower) {
          record(logIndex, log.address, evName, `VerifyInput.userAddress ${userAddress} !== payer ${payerLower}`);
        }
        const proofBytes = ethers.getBytes(parsed.args.inputProof as string);
        // Proof format: numHandles(1) || numSigners(1) || handle(32) || signatures(...) || extraData
        if (proofBytes.length >= 34 && inputHandle && ethers.hexlify(proofBytes.slice(2, 34)).toLowerCase() === inputHandle) {
          if (proofBytes[0] !== 1) {
            record(logIndex, log.address, evName, `unexpected inputProof numHandles=${proofBytes[0]}`);
          }
          scanNonHandleBytes(logIndex, log.address, evName, "inputProof[34..]", proofBytes.slice(34));
        } else {
          scanNonHandleBytes(logIndex, log.address, evName, "inputProof", proofBytes);
        }
      } else {
        record(logIndex, log.address, evName, `unexpected FHEVMExecutor event during ${mode}`);
      }
      continue;
    }

    if (addrLower === aclAddr) {
      let parsed: ethers.LogDescription | null;
      try {
        parsed = ACL_IFACE.parseLog({ topics: [...log.topics], data: log.data });
      } catch {
        parsed = null;
      }
      if (!parsed) {
        record(logIndex, log.address, "ACL:unknown", `undecodable ACL log topic0=${log.topics[0] ?? "none"}`);
        continue;
      }
      const evName = `ACL.${parsed.name}`;
      const canonErr = verifyCanonicalEncoding(ACL_IFACE, parsed, log);
      if (canonErr) record(logIndex, log.address, evName, canonErr);

      countsByEvent[evName] = (countsByEvent[evName] ?? 0) + 1;
      if (parsed.name !== "Allowed") {
        // Explicitly forbids AllowedForDecryption (public decryption) and delegation events.
        record(logIndex, log.address, evName, `forbidden ACL event during ${mode} (potential public decryption or delegation)`);
        continue;
      }
      const caller = (parsed.args.caller as string).toLowerCase();
      if (!allowedCallers.has(caller)) {
        record(logIndex, log.address, evName, `unexpected ACL.Allowed caller ${caller}`);
      }
      requireHandle(logIndex, log.address, evName, "handle", parsed.args.handle);
      const account = (parsed.args.account as string).toLowerCase();

      if (mode === "payConfidential") {
        if (feeRecipientLower && account === feeRecipientLower) {
          record(logIndex, log.address, evName, `feeRecipient ${opts.feeRecipient} granted ACL access during payConfidential`);
        }
        if (payerLower && stealthLower) {
          const allowedAccounts = new Set([routerAddr, tokenAddr, payerLower, stealthLower]);
          if (!allowedAccounts.has(account)) {
            record(logIndex, log.address, evName, `unauthorized ACL.Allowed account ${account} during payConfidential`);
          }
        }
      } else if (feeRecipientLower) {
        const allowedAccounts = new Set([routerAddr, tokenAddr, feeRecipientLower]);
        if (!allowedAccounts.has(account)) {
          record(logIndex, log.address, evName, `unauthorized ACL.Allowed account ${account} during flushFees`);
        }
      }
      continue;
    }

    // Any log from an unrecognized contract is a failure — also report any raw-topic secret hit.
    for (let t = 0; t < log.topics.length; t++) {
      const topicVal = BigInt(log.topics[t]);
      if (secretSet.has(topicVal)) {
        record(logIndex, log.address, "raw-topic", `topic[${t}] equals plaintext secret ${topicVal}`);
      }
    }
    record(logIndex, log.address, "UnknownEmitter", `unexpected log emitter ${log.address} topic0=${log.topics[0] ?? "none"}`);
  }

  // Structural completeness, cardinality, and FHEVMExecutor handle provenance checks.
  if (mode === "payConfidential") {
    if ((countsByEvent["Router.ConfidentialPayment"] ?? 0) !== 1) {
      record(-1, d.routerAddr, "Summary", `expected 1 ConfidentialPayment event, got ${countsByEvent["Router.ConfidentialPayment"] ?? 0}`);
    }
    if ((countsByEvent["Announcer.Announcement"] ?? 0) !== 1) {
      record(-1, d.announcer.target as string, "Summary", `expected 1 Announcement event, got ${countsByEvent["Announcer.Announcement"] ?? 0}`);
    }
    if ((countsByEvent["Token.ConfidentialTransfer"] ?? 0) !== 2) {
      record(-1, d.tokenAddr, "Summary", `expected 2 ConfidentialTransfer events, got ${countsByEvent["Token.ConfidentialTransfer"] ?? 0}`);
    }
    if (routerNetHandle && announcementNetHandle && routerNetHandle !== announcementNetHandle) {
      record(-1, d.routerAddr, "Summary", `ConfidentialPayment.netHandle !== Announcement.metadata handle`);
    }
    if (routerNetHandle && !executorResults.has(routerNetHandle)) {
      record(-1, d.routerAddr, "Summary", `ConfidentialPayment.netHandle ${routerNetHandle} did not originate from FHEVMExecutor in this tx`);
    }
    for (const tr of tokenTransfers) {
      if (!executorResults.has(tr.amount)) {
        record(tr.logIndex, d.tokenAddr, "Token.ConfidentialTransfer", `transfer handle ${tr.amount} did not originate from FHEVMExecutor in this tx`);
      }
    }
    if (tokenTransfers.length === 2) {
      const [pull, payout] = tokenTransfers;
      if (pull.to !== routerAddr || (payerLower && pull.from !== payerLower)) {
        record(pull.logIndex, d.tokenAddr, "Token.ConfidentialTransfer", `first transfer must be payer->router, got ${pull.from}->${pull.to}`);
      }
      if (payout.from !== routerAddr || (stealthLower && payout.to !== stealthLower)) {
        record(payout.logIndex, d.tokenAddr, "Token.ConfidentialTransfer", `second transfer must be router->stealth, got ${payout.from}->${payout.to}`);
      }
      if (routerNetHandle && payout.amount !== routerNetHandle) {
        record(payout.logIndex, d.tokenAddr, "Token.ConfidentialTransfer", `router->stealth handle ${payout.amount} !== ConfidentialPayment.netHandle ${routerNetHandle}`);
      }
    }
  } else {
    if ((countsByEvent["Router.FeesFlushed"] ?? 0) !== 1) {
      record(-1, d.routerAddr, "Summary", `expected 1 FeesFlushed event, got ${countsByEvent["Router.FeesFlushed"] ?? 0}`);
    }
    if ((countsByEvent["Token.ConfidentialTransfer"] ?? 0) !== 1) {
      record(-1, d.tokenAddr, "Summary", `expected 1 ConfidentialTransfer event during flushFees, got ${countsByEvent["Token.ConfidentialTransfer"] ?? 0}`);
    }
    if (routerFeeHandle && !executorResults.has(routerFeeHandle)) {
      record(-1, d.routerAddr, "Summary", `FeesFlushed.feeHandle ${routerFeeHandle} did not originate from FHEVMExecutor in this tx`);
    }
    if (tokenTransfers.length === 1) {
      const [flushTransfer] = tokenTransfers;
      if (flushTransfer.from !== routerAddr || (feeRecipientLower && flushTransfer.to !== feeRecipientLower)) {
        record(flushTransfer.logIndex, d.tokenAddr, "Token.ConfidentialTransfer", `flush transfer must be router->feeRecipient, got ${flushTransfer.from}->${flushTransfer.to}`);
      }
      if (routerFeeHandle && flushTransfer.amount !== routerFeeHandle) {
        record(flushTransfer.logIndex, d.tokenAddr, "Token.ConfidentialTransfer", `flush transfer handle ${flushTransfer.amount} !== FeesFlushed.feeHandle ${routerFeeHandle}`);
      }
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    totalLogs: logs.length,
    countsByEvent,
  };
}

export function assertNoConfidentialLogLeakage(
  logs: readonly RawLogLike[],
  opts: ConfidentialLogCheckOptions,
): ConfidentialLogCheckResult {
  const result = checkConfidentialTxLogs(logs, opts);
  if (!result.ok) {
    const details = result.findings
      .map((f) => `[log ${f.logIndex}] ${f.address} (${f.event}): ${f.reason}`)
      .join("\n  ");
    throw new Error(`Confidential event-log leakage or invariant violation:\n  ${details}`);
  }
  return result;
}
