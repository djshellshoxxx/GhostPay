/**
 * GP-P13-CV fixture generator: real CT-1 payments on the local fhEVM MOCK chain (hardhat 31337).
 * Produces receipts, logs, transactions, inputProofs with mock-coprocessor EIP-712 signatures, host-contract pins and
 * KMS-mock user decryptions for `packages/confidential-amounts/src/future/p13/settlement/fixtures/ct1-mock-v1.json`.
 * Mock positives qualify code paths only: the signer keys and the decryptions are the plugin's mock, not Sepolia trust.
 * Synthetic data only; no private key is written.
 *
 * Run from packages/confidential-contracts (as a mocha file, so the plugin deploys the mock host contracts):
 *   npx hardhat test ../../docs/agent-results/p13-cv/tools/gen-ct1-fixtures.cts
 * Output path override: P13CV_FIXTURE_OUT=/abs/path.json
 */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { ethers, fhevm } from "hardhat";
import { FhevmType } from "@fhevm/hardhat-plugin";
import type { Contract, ContractTransactionReceipt, Signer, TransactionResponse } from "ethers";
import {
  EPH_KEY,
  approveRouter,
  as,
  deployAll,
  encryptGross,
  fundedWallet,
  wrapFor,
  type Deployment,
} from "../../../../packages/confidential-contracts/test/helpers";

/** `@fhevm/solidity` 0.11.1 `config/ZamaConfig.sol` local (31337) CoprocessorAddress = FHEVMExecutor. */
const LOCAL_EXECUTOR = "0xe3a9105a3a932253A70F126eb1E3b589C643dD24";

const lc = (s: string): string => s.toLowerCase();

interface LogOut {
  address: string;
  topics: string[];
  data: string;
  logIndex: number;
  transactionHash: string;
  blockHash: string;
  blockNumber: number;
}

async function txRecord(tx: TransactionResponse) {
  return {
    hash: lc(tx.hash),
    from: lc(tx.from),
    to: tx.to === null ? null : lc(tx.to),
    input: lc(tx.data),
    value: tx.value.toString(10),
    chainId: Number(tx.chainId),
    nonce: tx.nonce,
    type: tx.type,
  };
}

function receiptRecord(r: ContractTransactionReceipt) {
  const logs: LogOut[] = r.logs.map((l) => ({
    address: lc(l.address),
    topics: l.topics.map(lc),
    data: lc(l.data),
    logIndex: l.index,
    transactionHash: lc(l.transactionHash),
    blockHash: lc(l.blockHash),
    blockNumber: l.blockNumber,
  }));
  return {
    transactionHash: lc(r.hash),
    blockHash: lc(r.blockHash),
    blockNumber: r.blockNumber,
    status: r.status,
    from: lc(r.from),
    to: r.to === null ? null : lc(r.to),
    logs,
  };
}

async function userDecrypt(handle: string, contract: string, user: Signer): Promise<string> {
  if (/^0x0{64}$/i.test(handle)) return "0";
  return (await fhevm.userDecryptEuint(FhevmType.euint64, handle, contract, user)).toString(10);
}

/** One CT-1 payment and everything a verifier needs about it. */
async function payment(d: Deployment, payer: Signer, stealthWallet: Signer, gross: bigint, label: string) {
  const stealth = await stealthWallet.getAddress();
  const enc = await encryptGross(d, payer, gross);
  const deadline = BigInt((await ethers.provider.getBlock("latest"))!.timestamp + 3600);
  const tx: TransactionResponse = await as(d.router, payer).payConfidential(
    d.tokenAddr, stealth, enc.handles[0], enc.inputProof, deadline, 0n, EPH_KEY, "0xab",
  );
  const receipt = (await tx.wait()) as ContractTransactionReceipt;
  // Handles from the token's ConfidentialTransfer events (payer->router is t, router->stealth is netSent).
  const parsed = receipt.logs
    .filter((l) => lc(l.address) === lc(d.tokenAddr))
    .map((l) => d.token.interface.parseLog({ topics: [...l.topics], data: l.data }))
    .filter((p) => p !== null && p.name === "ConfidentialTransfer");
  const payerAddr = lc(await payer.getAddress());
  const tEv = parsed.find((p) => lc(String(p!.args[0])) === payerAddr);
  const nEv = parsed.find((p) => lc(String(p!.args[1])) === lc(stealth));
  if (!tEv || !nEv) throw new Error(`missing transfer events in ${label}`);
  const tHandle = lc(String(tEv.args[2]));
  const netHandle = lc(String(nEv.args[2]));
  return {
    label,
    gross: gross.toString(10),
    payer: payerAddr,
    stealth: lc(stealth),
    amountHandle: lc(enc.handles[0] instanceof Uint8Array ? ethers.hexlify(enc.handles[0]) : String(enc.handles[0])),
    inputProof: lc(enc.inputProof instanceof Uint8Array ? ethers.hexlify(enc.inputProof) : String(enc.inputProof)),
    deadline: deadline.toString(10),
    maxBufferWei: "0",
    ephemeralPubKey: EPH_KEY,
    viewTag: "0xab",
    tx: await txRecord(tx),
    receipt: receiptRecord(receipt),
    handles: { transferred: tHandle, netSent: netHandle },
    // KMS-mock user decryptions: payer may decrypt t (ERC7984 from-ACL) and netSent (router FHE.allow); stealth netSent.
    decrypted: {
      payerTransferred: await userDecrypt(tHandle, d.tokenAddr, payer),
      payerNetSent: await userDecrypt(netHandle, d.tokenAddr, payer),
      stealthNetSent: await userDecrypt(netHandle, d.tokenAddr, stealthWallet),
    },
  };
}

async function main(): Promise<void> {
  const net = await ethers.provider.getNetwork();
  if (net.chainId !== 31337n) throw new Error("mock chain only");
  const d = await deployAll();
  const d2 = await deployAll(); // second router/token pair for substitution negatives
  const payer = await fundedWallet();
  const payer2 = await fundedWallet();
  const poor = await fundedWallet();
  const stealthA = await fundedWallet("0.01");
  const stealthB = await fundedWallet("0.01");
  const stealthC = await fundedWallet("0.01");
  await wrapFor(d, payer, 10_000_000_000n);
  await wrapFor(d, payer2, 10_000_000_000n);
  await wrapFor(d2, payer, 10_000_000_000n);
  await wrapFor(d, poor, 100n);
  await approveRouter(d, payer, 3600);
  await approveRouter(d, payer2, 3600);
  await approveRouter(d2, payer, 3600);
  await approveRouter(d, poor, 3600);

  const executor = new ethers.Contract(LOCAL_EXECUTOR, ["function getInputVerifierAddress() view returns (address)"], ethers.provider);
  const inputVerifierAddr: string = await executor.getInputVerifierAddress();
  const iv = new ethers.Contract(inputVerifierAddr, [
    "function getCoprocessorSigners() view returns (address[])",
    "function getThreshold() view returns (uint256)",
    "function eip712Domain() view returns (bytes1 fields, string name, string version, uint256 chainId, address verifyingContract, bytes32 salt, uint256[] extensions)",
  ], ethers.provider);
  const signers: string[] = (await iv.getCoprocessorSigners()).map((s: string) => lc(s));
  const threshold = Number(await iv.getThreshold());
  const dom = await iv.eip712Domain();

  const payments = [
    await payment(d, payer, stealthA, 1_000_000n, "seller-pays-1e6"),
    await payment(d, payer, stealthB, 1_002_506n, "payer-pays-net-1e6"), // min gross with net == 1000000 at 2500 ppm
    await payment(d, payer, stealthC, 400n, "fee-boundary-400"),
    await payment(d, payer, stealthA, 399n, "zero-fee-399"),
    await payment(d, poor, stealthB, 1_000n, "silent-zero-insufficient"),
    await payment(d, payer2, stealthC, 7_777_777n, "second-payer"),
    await payment(d2, payer, stealthA, 1_000_000n, "other-router-token"),
  ];

  const out = {
    schema: "ghostpay.p13cv.ct1-mock-fixtures/v1",
    note: "Real transactions on the local fhEVM MOCK chain; mock coprocessor/KMS keys. Qualifies plumbing only.",
    generator: "docs/agent-results/p13-cv/tools/gen-ct1-fixtures.cts",
    chainId: 31337,
    pins: {
      executor: lc(LOCAL_EXECUTOR),
      inputVerifier: lc(inputVerifierAddr),
      coprocessorSigners: signers,
      threshold,
      eip712Domain: { name: dom.name, version: dom.version, chainId: Number(dom.chainId), verifyingContract: lc(dom.verifyingContract) },
    },
    deployments: [
      { router: lc(d.routerAddr), token: lc(d.tokenAddr), announcer: lc(await d.announcer.getAddress()), feeRecipient: lc(await d.feeRecipient.getAddress()) },
      { router: lc(d2.routerAddr), token: lc(d2.tokenAddr), announcer: lc(await d2.announcer.getAddress()), feeRecipient: lc(await d2.feeRecipient.getAddress()) },
    ],
    payments,
  };
  const path = process.env.P13CV_FIXTURE_OUT ?? resolve(__dirname, "../../../../packages/confidential-amounts/src/future/p13/settlement/fixtures/ct1-mock-v1.json");
  writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`wrote ${path}: ${payments.length} payments, ${signers.length} signers, threshold ${threshold}`);
}

describe("GP-P13-CV CT-1 mock fixtures", function () {
  it("generates ct1-mock-v1.json", async function () {
    this.timeout(600_000);
    await main();
  });
});
