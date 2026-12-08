import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { ethers as rawEthers } from "ethers";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import { FhevmHandle } from "@fhevm/mock-utils";
import type { ContractTransactionReceipt, ContractTransactionResponse, Signer } from "ethers";
import {
  as, EPH_KEY, FEE_DIVISOR, FEE_EPOCH, LOCAL_ACL, U64_MAX,
  approveRouter, balanceOfRaw, deployAll, encryptGross, fundedWallet,
  isAllowed, parseLogs, pay, rawDec, userDec, wrapFor,
} from "./helpers";
import {
  ACL_IFACE,
  FHEVM_EXECUTOR_IFACE,
  LOCAL_FHEVM_EXECUTOR,
  assertNoConfidentialLogLeakage,
  checkConfidentialTxLogs,
  findLegacyFlatConcatMatches,
  isStructuredFheHandle,
  type RawLogLike,
} from "./eventLogLeakageCheck";

async function waitReceipt(txPromise: Promise<unknown>): Promise<ContractTransactionReceipt> {
  const tx = (await txPromise) as ContractTransactionResponse;
  const rc = await tx.wait();
  if (!rc) throw new Error("transaction returned null receipt");
  return rc;
}

const STEALTH_A = "0x10000000000000000000000000000000000000a1";
const STEALTH_B = "0x10000000000000000000000000000000000000a2";
const SEED = Number(process.env.EVENT_FUZZ_SEED ?? 4142026);
const FUZZ_RUNS = Number(process.env.EVENT_FUZZ_RUNS ?? 60);
const STRESS_TXS = Number(process.env.EVENT_STRESS_TXS ?? 50);

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randBits(r: () => number, bits: number): bigint {
  let v = 0n;
  for (let i = 0; i < 4; i++) v = (v << 16n) | BigInt(Math.floor(r() * 65536));
  return v & ((1n << BigInt(bits)) - 1n);
}

/**
 * NOTE ON EXECUTION BOUNDARY:
 * All tests in this file run on the local Hardhat fhEVM mock (`@fhevm/mock-utils`, chainId 31337).
 * The emitted `FHEVMExecutor` and `ACL` Solidity event layouts and handle derivations come from
 * the upstream `@fhevm/host-contracts` Solidity contracts, while ciphertexts and proofs are mocked.
 * Passing here proves contract/ABI/event-log invariants in the mock harness; it does NOT constitute
 * live Sepolia FHE coprocessor/KMS qualification.
 */
describe("CT-C-2 (#414): event-log confidentiality, root-cause regression, and security suite [mock fhEVM]", function () {
  this.timeout(180_000);

  describe("1. Issue #414 deterministic reproduction & classification (D: cross-field false positive)", () => {
    it("reproduces exact legacy failure 'log 0xe3a9105a3a932253A70F126eb1E3b589C643dD24 packed 19135' across scalarByte|result boundary and proves zero plaintext leak", async () => {
      const gross = 7_654_321n;
      const fee = gross / FEE_DIVISOR; // 19135n -> 0x0000000000004abf
      const net = gross - fee;

      const d = await deployAll();
      const payer = await fundedWallet();
      await wrapFor(d, payer, 9_000_000n);
      await approveRouter(d, payer);

      const balHandle = (await d.token.confidentialBalanceOf(await payer.getAddress())) as string;
      const valBytes = ethers.getBytes(ethers.toBeHex(gross, 8));

      // Offline search over the 32-byte encryption nonce for a valid handle where FHEVMExecutor's
      // FheGe (op=14) or FheSub (op=1) emits a keccak256 result starting with 0x4abf.
      let foundRand: Uint8Array | null = null;
      for (let k = 0; k < 200_000; k++) {
        const rand = ethers.getBytes(ethers.toBeHex(BigInt(k), 32));
        const encBuf = new Uint8Array(1 + 8 + 32);
        encBuf[0] = 5; // FheType.Uint64
        encBuf.set(valBytes, 1);
        encBuf.set(rand, 9);
        const ctHash = ethers.getBytes(ethers.keccak256(encBuf));
        const [inputHandle] = FhevmHandle.computeHandles(ctHash, [5], LOCAL_ACL, 31337, 0);
        for (const opCode of [1, 14]) {
          const pre = ethers.solidityPackedKeccak256(
            ["uint8", "bytes32", "bytes32", "bytes1", "address", "uint256"],
            [opCode, balHandle, inputHandle, "0x00", LOCAL_ACL, 31337n],
          );
          if (pre.startsWith("0x4abf")) {
            foundRand = rand;
            break;
          }
        }
        if (foundRand) break;
      }
      expect(foundRand, "deterministic nonce producing 0x4abf handle prefix").to.not.equal(null);

      // Inject only that deterministic 32-byte RNG draw into encryptGross (simulating the exact CI RNG draw).
      const origRandomBytes = rawEthers.randomBytes._;
      let consumed = false;
      rawEthers.randomBytes.register((len: number) => {
        if (!consumed && len === 32) {
          consumed = true;
          return new Uint8Array(foundRand!);
        }
        return origRandomBytes(len);
      });
      let receipt;
      try {
        receipt = await pay(d, payer, STEALTH_A, gross);
      } finally {
        rawEthers.randomBytes.register(origRandomBytes);
      }

      // (a) Legacy flat-concatenation scan MUST fail with the exact #414 signature.
      const legacyMatches = findLegacyFlatConcatMatches(receipt.logs, [gross, net, fee]);
      const feeMatches = legacyMatches.filter(
        (m) => m.address.toLowerCase() === LOCAL_FHEVM_EXECUTOR.toLowerCase() && m.secret === fee,
      );
      expect(feeMatches.length).to.be.greaterThan(0);
      const hit = feeMatches[0];
      expect(hit.needle).to.equal("0x0000000000004abf");
      expect(hit.dataByteOffset).to.equal(90); // bytes 90..95 = scalarByte trailing zeros; bytes 96..97 = result[0..1]
      expect(hit.crossesWordBoundary).to.equal(true);

      // (b) Confirm the matched log is a binary FHE op whose result handle is a keccak256 handle, not plaintext 19135.
      const matchedLog = receipt.logs[hit.logIndex];
      const parsed = FHEVM_EXECUTOR_IFACE.parseLog({ topics: [...matchedLog.topics], data: matchedLog.data });
      expect(parsed).to.not.equal(null);
      expect(["FheGe", "FheSub"]).to.include(parsed!.name);
      expect(parsed!.args.scalarByte).to.equal("0x00");
      const resultHandle = parsed!.args.result as string;
      expect(isStructuredFheHandle(resultHandle, 31337n)).to.equal(true);
      expect(resultHandle.toLowerCase().startsWith("0x4abf")).to.equal(true);
      // For FheGe, the handle type is ebool (byte 30 == 0x00), proving it is a boolean, never the fee.
      if (parsed!.name === "FheGe") {
        expect(ethers.getBytes(resultHandle)[30]).to.equal(0x00);
      } else {
        expect(await rawDec(resultHandle)).to.equal(9_000_000n - gross);
      }

      // (c) The repaired field-boundary-aware verifier MUST accept this receipt cleanly.
      assertNoConfidentialLogLeakage(receipt.logs, {
        deployment: d,
        mode: "payConfidential",
        secrets: [gross, net, fee],
        feeRecipient: await d.feeRecipient.getAddress(),
        payer: await payer.getAddress(),
        stealth: STEALTH_A,
        viewTag: "0xab",
      });
    });

    it("also proves cross-field scalarByte=0x01 | result=0x4abf... on FheDiv triggers legacy scan but passes field-aware check", async () => {
      const gross = 7_654_321n;
      const fee = gross / FEE_DIVISOR;
      const net = gross - fee;
      const d = await deployAll();
      const payer = await fundedWallet();
      await wrapFor(d, payer, 9_000_000n);
      await approveRouter(d, payer);
      const r = await pay(d, payer, STEALTH_A, gross);

      // Replace the FheDiv result handle's leading 2 bytes with 0x4abf while preserving valid handle metadata.
      const syntheticLogs: RawLogLike[] = r.logs.map((log) => {
        if (log.address.toLowerCase() !== LOCAL_FHEVM_EXECUTOR.toLowerCase()) return log;
        const parsed = FHEVM_EXECUTOR_IFACE.parseLog({ topics: [...log.topics], data: log.data });
        if (!parsed || parsed.name !== "FheDiv") return log;
        const origResult = parsed.args.result as string;
        const forgedResult = "0x4abf" + origResult.slice(6);
        const encoded = FHEVM_EXECUTOR_IFACE.encodeEventLog(parsed.fragment, [
          parsed.args.caller,
          parsed.args.lhs,
          parsed.args.rhs,
          parsed.args.scalarByte,
          forgedResult,
        ]);
        return { address: log.address, topics: encoded.topics, data: encoded.data };
      });

      const legacy = findLegacyFlatConcatMatches(syntheticLogs, [gross, net, fee]);
      expect(legacy.some((m) => m.secret === fee && m.dataByteOffset === 90 && m.crossesWordBoundary)).to.equal(true);

      assertNoConfidentialLogLeakage(syntheticLogs, {
        deployment: d,
        mode: "payConfidential",
        secrets: [gross, net, fee],
        feeRecipient: await d.feeRecipient.getAddress(),
        payer: await payer.getAddress(),
        stealth: STEALTH_A,
        viewTag: "0xab",
      });
    });
  });

  describe("2. Adversarial leak-detection negative controls (verifier MUST reject every real leak class)", () => {
    async function baseReceipt() {
      const gross = 7_654_321n;
      const fee = gross / FEE_DIVISOR;
      const net = gross - fee;
      const d = await deployAll();
      const payer = await fundedWallet();
      await wrapFor(d, payer, 9_000_000n);
      await approveRouter(d, payer);
      const r = await pay(d, payer, STEALTH_A, gross);
      const opts = {
        deployment: d,
        mode: "payConfidential" as const,
        secrets: [gross, net, fee],
        feeRecipient: await d.feeRecipient.getAddress(),
        payer: await payer.getAddress(),
        stealth: STEALTH_A,
        viewTag: "0xab",
      };
      return { d, payer, r, gross, fee, net, opts };
    }

    it("rejects plaintext fee disguised as bytes32 netHandle in ConfidentialPayment", async () => {
      const { d, r, fee, opts } = await baseReceipt();
      const fakeHandle = ethers.toBeHex(fee, 32);
      const mutated: RawLogLike[] = r.logs.map((log) => {
        if (log.address.toLowerCase() !== d.routerAddr.toLowerCase()) return log;
        const ev = d.router.interface.getEvent("ConfidentialPayment")!;
        const enc = d.router.interface.encodeEventLog(ev, [d.tokenAddr, fakeHandle]);
        return { address: log.address, topics: enc.topics, data: enc.data };
      });
      const res = checkConfidentialTxLogs(mutated, opts);
      expect(res.ok).to.equal(false);
      expect(res.findings.some((f) => f.event === "Router.ConfidentialPayment" && f.reason.includes("not a structured fhEVM handle"))).to.equal(true);
    });

    it("rejects adversarial uint64 plaintext whose low bytes match chainId||FheType||version", () => {
      // 0x7a690500 = 2_053_702_912 matches local chainId=31337, type=5 (euint64), version=0,
      // but its upper 21 bytes are all zero so it MUST be rejected as a disguised plaintext!
      const adversarialAmount = 0x7a690500n;
      const fakeHandle = ethers.toBeHex(adversarialAmount, 32);
      expect(isStructuredFheHandle(fakeHandle, 31337n)).to.equal(false);
    });

    it("rejects packed 8-byte BE and LE fee embedded inside Announcement.metadata", async () => {
      const { d, r, fee, opts } = await baseReceipt();
      const beBytes = ethers.getBytes(ethers.toBeHex(fee, 8));
      const leBytes = new Uint8Array(beBytes).reverse();
      for (const [label, payload] of [["BE", beBytes], ["LE", leBytes]] as const) {
        const mutated: RawLogLike[] = r.logs.map((log) => {
          if (log.address.toLowerCase() !== (d.announcer.target as string).toLowerCase()) return log;
          const parsed = d.announcer.interface.parseLog({ topics: [...log.topics], data: log.data })!;
          const badMeta = ethers.concat([parsed.args.metadata as string, payload]);
          const enc = d.announcer.interface.encodeEventLog(parsed.fragment, [
            parsed.args.schemeId,
            parsed.args.stealthAddress,
            parsed.args.caller,
            parsed.args.ephemeralPubKey,
            badMeta,
          ]);
          return { address: log.address, topics: enc.topics, data: enc.data };
        });
        const res = checkConfidentialTxLogs(mutated, opts);
        expect(res.ok, `${label} packed metadata leak`).to.equal(false);
        expect(res.findings.some((f) => f.reason.includes(`8-byte ${label}`))).to.equal(true);
      }
    });

    it("rejects TrivialEncrypt with non-zero plaintext fee on FHEVMExecutor", async () => {
      const { r, fee, opts } = await baseReceipt();
      const ev = FHEVM_EXECUTOR_IFACE.getEvent("TrivialEncrypt")!;
      const validHandle = "0x" + "11".repeat(21) + "ff0000000000007a690500";
      const enc = FHEVM_EXECUTOR_IFACE.encodeEventLog(ev, [opts.deployment.routerAddr, fee, 5, validHandle]);
      const mutated: RawLogLike[] = [...r.logs, { address: LOCAL_FHEVM_EXECUTOR, topics: enc.topics, data: enc.data }];
      const res = checkConfidentialTxLogs(mutated, opts);
      expect(res.ok).to.equal(false);
      expect(res.findings.some((f) => f.event === "FHEVMExecutor.TrivialEncrypt" && f.reason.includes(`pt=${fee}`))).to.equal(true);
    });

    it("rejects scalar plaintext operand on FheSub or non-FEE_DIVISOR FheDiv", async () => {
      const { r, fee, opts } = await baseReceipt();
      const validHandle = "0x" + "22".repeat(21) + "ff0000000000007a690500";
      const fheSub = FHEVM_EXECUTOR_IFACE.getEvent("FheSub")!;
      const encSub = FHEVM_EXECUTOR_IFACE.encodeEventLog(fheSub, [
        opts.deployment.routerAddr,
        validHandle,
        ethers.toBeHex(fee, 32),
        "0x01",
        validHandle,
      ]);
      const resSub = checkConfidentialTxLogs(
        [...r.logs, { address: LOCAL_FHEVM_EXECUTOR, topics: encSub.topics, data: encSub.data }],
        opts,
      );
      expect(resSub.ok).to.equal(false);
      expect(resSub.findings.some((f) => f.event === "FHEVMExecutor.FheSub" && f.reason.includes("unexpected plaintext scalar"))).to.equal(true);

      // Also test FheDiv with rhs !== FEE_DIVISOR (e.g. fee or 401n)
      const fheDiv = FHEVM_EXECUTOR_IFACE.getEvent("FheDiv")!;
      const encDiv = FHEVM_EXECUTOR_IFACE.encodeEventLog(fheDiv, [
        opts.deployment.routerAddr,
        validHandle,
        ethers.toBeHex(fee, 32),
        "0x01",
        validHandle,
      ]);
      const resDiv = checkConfidentialTxLogs(
        [...r.logs, { address: LOCAL_FHEVM_EXECUTOR, topics: encDiv.topics, data: encDiv.data }],
        opts,
      );
      expect(resDiv.ok).to.equal(false);
      expect(resDiv.findings.some((f) => f.event === "FHEVMExecutor.FheDiv" && f.reason.includes("unexpected plaintext scalar"))).to.equal(true);
    });

    it("rejects non-canonical ABI leaks: trailing plaintext bytes, dirty scalarByte padding, and extra topics", async () => {
      const { d, r, fee, opts } = await baseReceipt();

      // (a) 8-byte plaintext fee appended to ConfidentialPayment.data (40 bytes total)
      const trailingData: RawLogLike[] = r.logs.map((log) => {
        if (log.address.toLowerCase() !== d.routerAddr.toLowerCase()) return log;
        return { address: log.address, topics: log.topics, data: ethers.concat([log.data, ethers.toBeHex(fee, 8)]) };
      });
      const resTrail = checkConfidentialTxLogs(trailingData, opts);
      expect(resTrail.ok).to.equal(false);
      expect(resTrail.findings.some((f) => f.reason.includes("non-canonical data encoding"))).to.equal(true);

      // (b) Dirty zero-padding inside bytes1 scalarByte word (bytes 88..95 set to fee)
      let patchedScalar = false;
      const dirtyScalar: RawLogLike[] = r.logs.map((log) => {
        if (patchedScalar || log.address.toLowerCase() !== LOCAL_FHEVM_EXECUTOR.toLowerCase()) return log;
        const parsed = FHEVM_EXECUTOR_IFACE.parseLog({ topics: [...log.topics], data: log.data });
        if (!parsed || parsed.name !== "FheSub") return log;
        patchedScalar = true;
        const raw = ethers.getBytes(log.data);
        raw.set(ethers.getBytes(ethers.toBeHex(fee, 8)), 88);
        return { address: log.address, topics: log.topics, data: ethers.hexlify(raw) };
      });
      expect(patchedScalar).to.equal(true);
      const resDirty = checkConfidentialTxLogs(dirtyScalar, opts);
      expect(resDirty.ok).to.equal(false);
      expect(resDirty.findings.some((f) => f.reason.includes("non-canonical data encoding"))).to.equal(true);

      // (c) Extra topic appended to ConfidentialPayment carrying shifted plaintext secret
      const extraTopic: RawLogLike[] = r.logs.map((log) => {
        if (log.address.toLowerCase() !== d.routerAddr.toLowerCase()) return log;
        return { address: log.address, topics: [...log.topics, ethers.toBeHex(fee << 64n, 32)], data: log.data };
      });
      const resTopic = checkConfidentialTxLogs(extraTopic, opts);
      expect(resTopic.ok).to.equal(false);
      expect(resTopic.findings.some((f) => f.reason.includes("non-canonical topic count"))).to.equal(true);
    });

    it("rejects 4-byte packed gross secret embedded in VerifyInput.inputProof tail", async () => {
      const { r, gross, opts } = await baseReceipt();
      const grossBe4 = ethers.getBytes(ethers.toBeHex(gross, 4)); // 0x0074cbb1
      let patched = false;
      const mutated: RawLogLike[] = r.logs.map((log) => {
        if (patched || log.address.toLowerCase() !== LOCAL_FHEVM_EXECUTOR.toLowerCase()) return log;
        const parsed = FHEVM_EXECUTOR_IFACE.parseLog({ topics: [...log.topics], data: log.data });
        if (!parsed || parsed.name !== "VerifyInput") return log;
        patched = true;
        const badProof = ethers.concat([parsed.args.inputProof as string, grossBe4]);
        const enc = FHEVM_EXECUTOR_IFACE.encodeEventLog(parsed.fragment, [
          parsed.args.caller,
          parsed.args.inputHandle,
          parsed.args.userAddress,
          badProof,
          parsed.args.inputType,
          parsed.args.result,
        ]);
        return { address: log.address, topics: enc.topics, data: enc.data };
      });
      expect(patched).to.equal(true);
      const res = checkConfidentialTxLogs(mutated, opts);
      expect(res.ok).to.equal(false);
      expect(res.findings.some((f) => f.event === "FHEVMExecutor.VerifyInput" && f.reason.includes("4-byte BE"))).to.equal(true);
    });

    it("rejects forged handle not originating from FHEVMExecutor and duplicate ConfidentialTransfer logs", async () => {
      const { d, r, opts } = await baseReceipt();
      // (a) Forged handle packing secret into prefix bytes[0..7] with valid chainId||euint64||ver trailer
      const forgedHandle = "0x0000000000004abf" + "aa".repeat(13) + "ff0000000000007a690500";
      expect(isStructuredFheHandle(forgedHandle, 31337n, 5)).to.equal(true);
      const forgedRouterLogs: RawLogLike[] = r.logs.map((log) => {
        if (log.address.toLowerCase() !== d.routerAddr.toLowerCase()) return log;
        const ev = d.router.interface.getEvent("ConfidentialPayment")!;
        const enc = d.router.interface.encodeEventLog(ev, [d.tokenAddr, forgedHandle]);
        return { address: log.address, topics: enc.topics, data: enc.data };
      });
      const resForged = checkConfidentialTxLogs(forgedRouterLogs, opts);
      expect(resForged.ok).to.equal(false);
      expect(resForged.findings.some((f) => f.reason.includes("did not originate from FHEVMExecutor"))).to.equal(true);

      // (b) Duplicate ConfidentialTransfer log
      const existingTransfer = r.logs.find((l) => l.address.toLowerCase() === d.tokenAddr.toLowerCase())!;
      const resDup = checkConfidentialTxLogs([...r.logs, existingTransfer], opts);
      expect(resDup.ok).to.equal(false);
      expect(resDup.findings.some((f) => f.reason.includes("expected 2 ConfidentialTransfer"))).to.equal(true);
    });

    it("rejects unauthorized ACL.Allowed principal and mismatched transfer in flushFees mode", async () => {
      const { d, payer, opts } = await baseReceipt();
      const frAddr = await d.feeRecipient.getAddress();
      await time.increase(Number(FEE_EPOCH));
      const flushRc = await waitReceipt(d.router.flushFees(d.tokenAddr) as Promise<unknown>);
      const flushOpts = {
        deployment: d,
        mode: "flushFees" as const,
        secrets: [opts.secrets[2]],
        feeRecipient: frAddr,
      };
      // Baseline flush passes
      assertNoConfidentialLogLeakage(flushRc.logs, flushOpts);

      // Injecting ACL.Allowed granting payer access during flushFees MUST fail
      const payerAddr = await payer.getAddress();
      const validHandle = "0x" + "66".repeat(21) + "ff0000000000007a690500";
      const aclEv = ACL_IFACE.getEvent("Allowed")!;
      const badAcl = ACL_IFACE.encodeEventLog(aclEv, [d.tokenAddr, payerAddr, validHandle]);
      const resBadAcl = checkConfidentialTxLogs(
        [...flushRc.logs, { address: LOCAL_ACL, topics: badAcl.topics, data: badAcl.data }],
        flushOpts,
      );
      expect(resBadAcl.ok).to.equal(false);
      expect(resBadAcl.findings.some((f) => f.event === "ACL.Allowed" && f.reason.includes("unauthorized ACL.Allowed"))).to.equal(true);

      // Mutating the flush ConfidentialTransfer recipient to payer MUST fail
      const badTransferLogs: RawLogLike[] = flushRc.logs.map((log) => {
        if (log.address.toLowerCase() !== d.tokenAddr.toLowerCase()) return log;
        const parsed = d.token.interface.parseLog({ topics: [...log.topics], data: log.data })!;
        const enc = d.token.interface.encodeEventLog(parsed.fragment, [parsed.args.from, payerAddr, parsed.args.amount]);
        return { address: log.address, topics: enc.topics, data: enc.data };
      });
      const resBadTransfer = checkConfidentialTxLogs(badTransferLogs, flushOpts);
      expect(resBadTransfer.ok).to.equal(false);
      expect(resBadTransfer.findings.some((f) => f.reason.includes("flush transfer must be router->feeRecipient"))).to.equal(true);
    });

    it("rejects ERC-7984 AmountDisclosed event during payConfidential", async () => {
      const { d, r, fee, opts } = await baseReceipt();
      const validHandle = "0x" + "33".repeat(21) + "ff0000000000007a690500";
      const ev = d.token.interface.getEvent("AmountDisclosed")!;
      const enc = d.token.interface.encodeEventLog(ev, [validHandle, fee]);
      const res = checkConfidentialTxLogs(
        [...r.logs, { address: d.tokenAddr, topics: enc.topics, data: enc.data }],
        opts,
      );
      expect(res.ok).to.equal(false);
      expect(res.findings.some((f) => f.event === "Token.AmountDisclosed")).to.equal(true);
    });

    it("rejects ACL.AllowedForDecryption (public decryption) during payConfidential", async () => {
      const { r, opts } = await baseReceipt();
      const validHandle = "0x" + "44".repeat(21) + "ff0000000000007a690500";
      const ev = ACL_IFACE.getEvent("AllowedForDecryption")!;
      const enc = ACL_IFACE.encodeEventLog(ev, [opts.deployment.routerAddr, [validHandle]]);
      const res = checkConfidentialTxLogs(
        [...r.logs, { address: LOCAL_ACL, topics: enc.topics, data: enc.data }],
        opts,
      );
      expect(res.ok).to.equal(false);
      expect(res.findings.some((f) => f.event === "ACL.AllowedForDecryption")).to.equal(true);
    });

    it("rejects ACL.Allowed granting feeRecipient or arbitrary third party access during payConfidential", async () => {
      const { r, opts } = await baseReceipt();
      const validHandle = "0x" + "55".repeat(21) + "ff0000000000007a690500";
      const ev = ACL_IFACE.getEvent("Allowed")!;
      const encFr = ACL_IFACE.encodeEventLog(ev, [opts.deployment.routerAddr, opts.feeRecipient, validHandle]);
      const resFr = checkConfidentialTxLogs(
        [...r.logs, { address: LOCAL_ACL, topics: encFr.topics, data: encFr.data }],
        opts,
      );
      expect(resFr.ok).to.equal(false);
      expect(resFr.findings.some((f) => f.event === "ACL.Allowed" && f.reason.includes("feeRecipient"))).to.equal(true);

      const encStranger = ACL_IFACE.encodeEventLog(ev, [opts.deployment.routerAddr, "0x1000000000000000000000000000000000009999", validHandle]);
      const resStranger = checkConfidentialTxLogs(
        [...r.logs, { address: LOCAL_ACL, topics: encStranger.topics, data: encStranger.data }],
        opts,
      );
      expect(resStranger.ok).to.equal(false);
      expect(resStranger.findings.some((f) => f.event === "ACL.Allowed" && f.reason.includes("unauthorized ACL.Allowed"))).to.equal(true);
    });

    it("rejects logs from unknown emitters and plaintext secrets in raw topics", async () => {
      const { r, gross, opts } = await baseReceipt();
      const rogueLog: RawLogLike = {
        address: "0x100000000000000000000000000000000000dead",
        topics: [ethers.id("Leak(uint256)"), ethers.toBeHex(gross, 32)],
        data: "0x",
      };
      const res = checkConfidentialTxLogs([...r.logs, rogueLog], opts);
      expect(res.ok).to.equal(false);
      expect(res.findings.some((f) => f.event === "raw-topic")).to.equal(true);
      expect(res.findings.some((f) => f.event === "UnknownEmitter")).to.equal(true);
    });
  });

  describe("3. Confidentiality across payment, buffer, silent-zero, flushFees, and public wrapper paths", () => {
    it("maintains strict event-log confidentiality with ETH buffer, silent-zero, and boundary amounts (0, 1, 399, 400, 401, U64_MAX)", async () => {
      const cases: { balance: bigint; gross: bigint; ethBuffer: bigint; viewTag: string }[] = [
        { balance: 1_000n, gross: 0n, ethBuffer: 0n, viewTag: "0x00" },
        { balance: 1_000n, gross: 1n, ethBuffer: 0n, viewTag: "0x01" },
        { balance: 1_000n, gross: 399n, ethBuffer: 0n, viewTag: "0x39" },
        { balance: 1_000n, gross: 400n, ethBuffer: 0n, viewTag: "0x40" },
        { balance: 1_000n, gross: 401n, ethBuffer: 50_000n, viewTag: "0x41" },
        { balance: 500n, gross: 7_654_321n, ethBuffer: 12_345n, viewTag: "0xfe" }, // silent-zero insufficient balance
        { balance: U64_MAX, gross: U64_MAX, ethBuffer: 0n, viewTag: "0xff" },
      ];

      let fundedCounts: Record<string, number> | null = null;
      let silentZeroCounts: Record<string, number> | null = null;

      for (const tc of cases) {
        const d = await deployAll();
        const payer = await fundedWallet();
        await wrapFor(d, payer, tc.balance);
        await approveRouter(d, payer);
        const r = await pay(d, payer, STEALTH_A, tc.gross, {
          value: tc.ethBuffer,
          maxBuffer: tc.ethBuffer,
          viewTag: tc.viewTag,
        });
        const actualMoved = tc.balance >= tc.gross ? tc.gross : 0n;
        const fee = actualMoved / FEE_DIVISOR;
        const net = actualMoved - fee;

        const check = assertNoConfidentialLogLeakage(r.logs, {
          deployment: d,
          mode: "payConfidential",
          secrets: [tc.gross, tc.balance, actualMoved, net, fee],
          feeRecipient: await d.feeRecipient.getAddress(),
          payer: await payer.getAddress(),
          stealth: STEALTH_A,
          viewTag: tc.viewTag,
        });

        if (tc.gross === 401n) fundedCounts = check.countsByEvent;
        if (tc.balance < tc.gross) silentZeroCounts = check.countsByEvent;

        expect(await balanceOfRaw(d, STEALTH_A)).to.equal(net);
        expect(await balanceOfRaw(d, d.routerAddr)).to.equal(fee);
        expect(await balanceOfRaw(d, await payer.getAddress())).to.equal(tc.balance - actualMoved);
      }

      // Silent-zero insufficient-balance payment MUST emit identical event-type counts as a funded payment
      // so observers cannot infer insufficient balance from log structure/count side channels.
      expect(silentZeroCounts).to.deep.equal(fundedCounts);
    });

    it("emits no plaintext fee sum during flushFees and enforces ACL isolation (payer/stealth cannot decrypt feeHandle)", async () => {
      const d = await deployAll();
      const payer = await fundedWallet();
      const stealthSigner = await fundedWallet();
      const stealthAddr = await stealthSigner.getAddress();
      const frAddr = await d.feeRecipient.getAddress();

      await wrapFor(d, payer, 20_000_000n);
      await approveRouter(d, payer);
      const r1 = await pay(d, payer, stealthAddr, 7_654_321n);
      const r2 = await pay(d, payer, STEALTH_B, 4_321_987n);
      const totalFee = 7_654_321n / FEE_DIVISOR + 4_321_987n / FEE_DIVISOR;

      // Before flush: feeRecipient cannot decrypt any payment handle or router's balance handle.
      const routerBalBefore = (await d.token.confidentialBalanceOf(d.routerAddr)) as string;
      expect(await isAllowed(routerBalBefore, frAddr)).to.equal(false);
      expect(await isAllowed(routerBalBefore, await payer.getAddress())).to.equal(false);
      expect(await isAllowed(routerBalBefore, stealthAddr)).to.equal(false);

      for (const r of [r1, r2]) {
        const cp = parseLogs(d, r).find((l) => l.name === "ConfidentialPayment")!;
        expect(await isAllowed(cp.args.netHandle as string, frAddr)).to.equal(false);
      }

      await time.increase(Number(FEE_EPOCH));
      const flushRc = await waitReceipt(as(d.router, await fundedWallet()).flushFees(d.tokenAddr) as Promise<unknown>);

      assertNoConfidentialLogLeakage(flushRc.logs, {
        deployment: d,
        mode: "flushFees",
        secrets: [totalFee, 7_654_321n / FEE_DIVISOR, 4_321_987n / FEE_DIVISOR],
        feeRecipient: frAddr,
      });

      const ff = parseLogs(d, flushRc).find((l) => l.name === "FeesFlushed")!;
      const feeHandle = ff.args.feeHandle as string;
      expect(await userDec(d, feeHandle, d.feeRecipient)).to.equal(totalFee);
      expect(await isAllowed(feeHandle, await payer.getAddress())).to.equal(false);
      expect(await isAllowed(feeHandle, stealthAddr)).to.equal(false);
    });

    it("explicitly contrasts public wrap/unwrap paths (plaintext by design) against confidential payConfidential", async () => {
      const d = await deployAll();
      const user = await fundedWallet();
      const addr = await user.getAddress();
      const amount = 543_210n;

      await waitReceipt(d.underlying.mint(addr, amount) as Promise<unknown>);
      await waitReceipt(as(d.underlying, user).approve(d.tokenAddr, amount) as Promise<unknown>);
      const wrapRc = await waitReceipt(as(d.token, user).wrap(addr, amount) as Promise<unknown>);

      // Public wrap DOES emit plaintext ERC-20 Transfer(user, token, 543210).
      const erc20TransferTopic = ethers.id("Transfer(address,address,uint256)");
      const wrapTransfer = wrapRc.logs.find(
        (l) => l.address.toLowerCase() === (d.underlying.target as string).toLowerCase() && l.topics[0] === erc20TransferTopic,
      );
      expect(wrapTransfer, "public wrap ERC-20 Transfer log").to.not.equal(undefined);
      expect(BigInt(wrapTransfer!.data)).to.equal(amount);

      // Confidential payment of a distinct amount emits NO ERC-20 Transfer and NO plaintext amount.
      await approveRouter(d, user);
      const payAmt = 123_456n;
      const payRc = await pay(d, user, STEALTH_A, payAmt);
      expect(payRc.logs.some((l) => l.topics[0] === erc20TransferTopic)).to.equal(false);
      assertNoConfidentialLogLeakage(payRc.logs, {
        deployment: d,
        mode: "payConfidential",
        secrets: [payAmt, payAmt / FEE_DIVISOR, payAmt - payAmt / FEE_DIVISOR],
        feeRecipient: await d.feeRecipient.getAddress(),
        payer: addr,
        stealth: STEALTH_A,
      });
    });
  });

  describe("4. Payment safety, authorization boundaries, malformed inputs, replay & atomic revert", () => {
    it("rejects overflow (>uint64 max) and negative amounts during encrypted input construction", async () => {
      const d = await deployAll();
      const payer = await fundedWallet();
      const addr = await payer.getAddress();
      expect(() => fhevm.createEncryptedInput(d.routerAddr, addr).add64(U64_MAX + 1n)).to.throw();
      expect(() => fhevm.createEncryptedInput(d.routerAddr, addr).add64(-1n)).to.throw();
    });

    it("rejects malformed/corrupted inputProof, empty proof, and cross-contract input proof binding", async () => {
      const d = await deployAll();
      const payer = await fundedWallet();
      await wrapFor(d, payer, 5_000_000n);
      await approveRouter(d, payer);
      const deadline = BigInt((await time.latest()) + 3600);

      // (a) Corrupted proof signature byte
      const enc = await encryptGross(d, payer, 100_000n);
      const corrupted = new Uint8Array(enc.inputProof);
      corrupted[corrupted.length - 2] = corrupted[corrupted.length - 2] ^ 0xff;
      await expect(
        as(d.router, payer).payConfidential(d.tokenAddr, STEALTH_A, enc.handles[0], corrupted, deadline, 0n, EPH_KEY, "0xab"),
      ).to.be.reverted;

      // (b) Empty proof bytes
      await expect(
        as(d.router, payer).payConfidential(d.tokenAddr, STEALTH_A, enc.handles[0], "0x", deadline, 0n, EPH_KEY, "0xab"),
      ).to.be.reverted;

      // (c) Proof bound to tokenAddr instead of routerAddr
      const wrongContractEnc = await fhevm.createEncryptedInput(d.tokenAddr, await payer.getAddress()).add64(100_000n).encrypt();
      await expect(
        as(d.router, payer).payConfidential(d.tokenAddr, STEALTH_A, wrongContractEnc.handles[0], wrongContractEnc.inputProof, deadline, 0n, EPH_KEY, "0xab"),
      ).to.be.reverted;

      // Balances and epochStart remain completely untouched after all rejections.
      expect(await balanceOfRaw(d, await payer.getAddress())).to.equal(5_000_000n);
      expect(await balanceOfRaw(d, STEALTH_A)).to.equal(0n);
      expect(await balanceOfRaw(d, d.routerAddr)).to.equal(0n);
      expect(await d.router.epochStart(d.tokenAddr)).to.equal(0n);
    });

    it("enforces atomic rollback on NativeTransferFailed and blocks replay after operator window expires", async () => {
      const d = await deployAll();
      const payer = await fundedWallet();
      await wrapFor(d, payer, 2_000_000n);
      await approveRouter(d, payer, 600);

      // NativeTransferFailed occurs AFTER _move() and epochStart update — entire tx MUST revert atomically.
      const nonPayableTarget = await d.underlying.getAddress();
      await expect(
        pay(d, payer, nonPayableTarget, 500_000n, { value: 1n, maxBuffer: 1n }),
      ).to.be.revertedWithCustomError(d.router, "NativeTransferFailed");

      expect(await balanceOfRaw(d, await payer.getAddress())).to.equal(2_000_000n);
      expect(await balanceOfRaw(d, nonPayableTarget)).to.equal(0n);
      expect(await balanceOfRaw(d, d.routerAddr)).to.equal(0n);
      expect(await d.router.epochStart(d.tokenAddr)).to.equal(0n);

      // Operator expiry blocks replay of previously signed encrypted input.
      const enc = await encryptGross(d, payer, 400_000n);
      const deadline = BigInt((await time.latest()) + 3600);
      await waitReceipt(
        as(d.router, payer).payConfidential(d.tokenAddr, STEALTH_A, enc.handles[0], enc.inputProof, deadline, 0n, EPH_KEY, "0x01") as Promise<unknown>,
      );
      await time.increase(601);
      await expect(
        as(d.router, payer).payConfidential(d.tokenAddr, STEALTH_A, enc.handles[0], enc.inputProof, deadline + 3600n, 0n, EPH_KEY, "0x01"),
      ).to.be.revertedWithCustomError(d.router, "NotOperator");
    });
  });

  describe(`5. Seeded fuzz & property suite (seed=${SEED}, runs=${FUZZ_RUNS})`, () => {
    it("verifies event-log confidentiality, fee rounding, ACL isolation, and value conservation across randomized 16-bit/64-bit fees", async () => {
      const r = mulberry32(SEED);
      const d = await deployAll();
      const payers: Signer[] = [await fundedWallet(), await fundedWallet()];
      const frAddr = await d.feeRecipient.getAddress();
      const model = new Map<string, bigint>();
      const stealths = [STEALTH_A, STEALTH_B, "0x10000000000000000000000000000000000000a3"];
      let totalWrapped = 0n;
      let routerFees = 0n;
      let flushed = 0n;

      for (const p of payers) {
        const initAmt = 1n << 50n;
        await wrapFor(d, p, initAmt);
        await approveRouter(d, p, 365 * 24 * 3600);
        model.set(await p.getAddress(), initAmt);
        totalWrapped += initAmt;
      }

      for (let i = 0; i < FUZZ_RUNS; i++) {
        const payer = payers[i % payers.length];
        const payerAddr = await payer.getAddress();
        const stealth = stealths[Math.floor(r() * stealths.length)];
        // Bias half the runs toward 16-bit fees (gross in [400..26_000_000]) where #414 boundary collisions occur.
        const gross = i % 2 === 0
          ? 400n + randBits(r, 24)
          : randBits(r, [8, 16, 32, 48][Math.floor(r() * 4)]);
        const viewTag = ethers.toBeHex(i & 0xff, 1);

        const rc = await pay(d, payer, stealth, gross, { viewTag });
        const curBal = model.get(payerAddr) ?? 0n;
        const moved = curBal >= gross ? gross : 0n;
        const fee = moved / FEE_DIVISOR;
        const net = moved - fee;

        expect(fee, `seed=${SEED} run=${i} fee formula`).to.equal((moved * 25n) / 10000n);
        expect(fee + net, `seed=${SEED} run=${i} fee+net`).to.equal(moved);

        assertNoConfidentialLogLeakage(rc.logs, {
          deployment: d,
          mode: "payConfidential",
          secrets: [gross, moved, net, fee],
          feeRecipient: frAddr,
          payer: payerAddr,
          stealth,
          viewTag,
        });

        model.set(payerAddr, curBal - moved);
        model.set(stealth, (model.get(stealth) ?? 0n) + net);
        routerFees += fee;

        if ((i + 1) % 20 === 0 && (await d.router.epochStart(d.tokenAddr)) !== 0n) {
          await time.increase(Number(FEE_EPOCH) + 1);
          const flushRc = await waitReceipt(d.router.flushFees(d.tokenAddr) as Promise<unknown>);
          assertNoConfidentialLogLeakage(flushRc.logs, {
            deployment: d,
            mode: "flushFees",
            secrets: [routerFees],
            feeRecipient: frAddr,
          });
          flushed += routerFees;
          routerFees = 0n;
        }
      }

      // Final conservation check across all accounts.
      let sum = 0n;
      for (const [addr, expected] of model.entries()) {
        const actual = await balanceOfRaw(d, addr);
        expect(actual, `final balance ${addr}`).to.equal(expected);
        sum += actual;
      }
      expect(await balanceOfRaw(d, d.routerAddr)).to.equal(routerFees);
      expect(await balanceOfRaw(d, frAddr)).to.equal(flushed);
      expect(sum + routerFees + flushed).to.equal(totalWrapped);
    });
  });

  describe(`6. High-volume event stress sequence (${STRESS_TXS} consecutive payments + flush)`, () => {
    it("processes repeated confidential payments with zero log-confidentiality findings and deterministic accounting", async () => {
      const d = await deployAll();
      const payer = await fundedWallet();
      const payerAddr = await payer.getAddress();
      const frAddr = await d.feeRecipient.getAddress();
      const perTxGross = 7_654_321n;
      const perTxFee = perTxGross / FEE_DIVISOR;
      const perTxNet = perTxGross - perTxFee;

      await wrapFor(d, payer, perTxGross * BigInt(STRESS_TXS));
      await approveRouter(d, payer, 365 * 24 * 3600);

      let totalLogsChecked = 0;
      for (let i = 0; i < STRESS_TXS; i++) {
        const stealth = ethers.getAddress("0x100000000000000000000000000000000000" + (0x2000 + i).toString(16).padStart(4, "0"));
        const viewTag = ethers.toBeHex(i & 0xff, 1);
        const rc = await pay(d, payer, stealth, perTxGross, { viewTag });
        const check = assertNoConfidentialLogLeakage(rc.logs, {
          deployment: d,
          mode: "payConfidential",
          secrets: [perTxGross, perTxNet, perTxFee],
          feeRecipient: frAddr,
          payer: payerAddr,
          stealth,
          viewTag,
        });
        totalLogsChecked += check.totalLogs;
      }

      expect(totalLogsChecked).to.be.greaterThanOrEqual(STRESS_TXS * 30);
      expect(await balanceOfRaw(d, payerAddr)).to.equal(0n);
      expect(await balanceOfRaw(d, d.routerAddr)).to.equal(perTxFee * BigInt(STRESS_TXS));

      await time.increase(Number(FEE_EPOCH));
      const flushRc = await waitReceipt(d.router.flushFees(d.tokenAddr) as Promise<unknown>);
      assertNoConfidentialLogLeakage(flushRc.logs, {
        deployment: d,
        mode: "flushFees",
        secrets: [perTxFee * BigInt(STRESS_TXS), perTxFee],
        feeRecipient: frAddr,
      });
      expect(await balanceOfRaw(d, frAddr)).to.equal(perTxFee * BigInt(STRESS_TXS));
      expect(await balanceOfRaw(d, d.routerAddr)).to.equal(0n);
    });
  });
});
