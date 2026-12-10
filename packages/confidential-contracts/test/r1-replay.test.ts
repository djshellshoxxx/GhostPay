import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import {
  EPH_KEY,
  approveRouter,
  as,
  balanceOfRaw,
  deployAll,
  encryptGross,
  fundedWallet,
  pay,
  wrapFor,
} from "./helpers";

const STEALTH = "0x3333333333333333333333333333333333333333";

describe("P13 R-1: empty-proof, malformed-proof, and handle/proof replay defenses", () => {
  it("finalizeUnwrap rejects empty ('0x') and corrupted proofs BEFORE consumption without consuming the valid request", async () => {
    const d = await deployAll();
    const user = await fundedWallet();
    const addr = await user.getAddress();
    await wrapFor(d, user, 10_000n);

    const enc = await fhevm.createEncryptedInput(d.tokenAddr, addr).add64(4_000n).encrypt();
    const unwrapTx = await as(d.token, user)["unwrap(address,address,bytes32,bytes)"](
      addr,
      addr,
      enc.handles[0],
      enc.inputProof,
    );
    const unwrapRc = await unwrapTx.wait();
    const ev = d.token.interface.parseLog(
      unwrapRc!.logs.find(
        (l: { topics: readonly string[] }) => l.topics[0] === d.token.interface.getEvent("UnwrapRequested")!.topicHash,
      )!,
    )!;
    const requestId = ev.args.unwrapRequestId as `0x${string}`;
    const pd = await fhevm.publicDecrypt([requestId]);
    const clearAmount = pd.clearValues[requestId];
    expect(clearAmount).to.equal(4_000n);

    // Pre-consumption: empty proof MUST revert and MUST NOT mint underlying or consume requestId.
    await expect(d.token.finalizeUnwrap(requestId, clearAmount, "0x")).to.be.reverted;
    expect(await d.underlying.balanceOf(addr)).to.equal(0n);

    // Pre-consumption: corrupted decryptionProof (flipped last byte) MUST revert and NOT consume requestId.
    const rawProof = pd.decryptionProof as string;
    const tamperedLastByte = ((parseInt(rawProof.slice(-2), 16) ^ 0xff) & 0xff).toString(16).padStart(2, "0");
    const badProof = `${rawProof.slice(0, -2)}${tamperedLastByte}`;
    await expect(d.token.finalizeUnwrap(requestId, clearAmount, badProof)).to.be.reverted;
    expect(await d.underlying.balanceOf(addr)).to.equal(0n);

    // Pre-consumption: mismatched cleartext amount MUST revert and NOT consume requestId.
    await expect(d.token.finalizeUnwrap(requestId, 4_001n, pd.decryptionProof)).to.be.reverted;
    expect(await d.underlying.balanceOf(addr)).to.equal(0n);

    // Legitimate finalization MUST STILL succeed using the unconsumed request.
    await (await d.token.finalizeUnwrap(requestId, clearAmount, pd.decryptionProof)).wait();
    expect(await d.underlying.balanceOf(addr)).to.equal(4_000n);
    expect(await balanceOfRaw(d, addr)).to.equal(6_000n);

    // Post-consumption: both empty-proof and exact replay of the valid proof MUST revert.
    await expect(d.token.finalizeUnwrap(requestId, clearAmount, "0x")).to.be.reverted;
    await expect(d.token.finalizeUnwrap(requestId, clearAmount, pd.decryptionProof)).to.be.reverted;
    expect(await d.underlying.balanceOf(addr)).to.equal(4_000n);
  });

  it("payConfidential rejects empty and truncated inputProof on fresh handles", async () => {
    const d = await deployAll();
    const payer = await fundedWallet();
    const payerAddr = await payer.getAddress();
    await wrapFor(d, payer, 5_000n);
    await approveRouter(d, payer);
    const enc = await encryptGross(d, payer, 1_000n);
    const deadline = BigInt(await time.latest()) + 300n;

    await expect(
      as(d.router, payer).payConfidential(d.tokenAddr, STEALTH, enc.handles[0], "0x", deadline, 0n, EPH_KEY, "0x01"),
    ).to.be.reverted;
    await expect(
      as(d.router, payer).payConfidential(
        d.tokenAddr,
        STEALTH,
        enc.handles[0],
        "0xdeadbeef",
        deadline,
        0n,
        EPH_KEY,
        "0x01",
      ),
    ).to.be.reverted;

    expect(await balanceOfRaw(d, payerAddr)).to.equal(5_000n);
    expect(await balanceOfRaw(d, STEALTH)).to.equal(0n);
  });

  it("payConfidential rejects cross-sender replay and empty-proof handle reuse after router ACL grant", async () => {
    const d = await deployAll();
    const payer = await fundedWallet();
    const attacker = await fundedWallet();
    const payerAddr = await payer.getAddress();
    const attackerAddr = await attacker.getAddress();

    await wrapFor(d, payer, 10_000n);
    await wrapFor(d, attacker, 10_000n);
    await approveRouter(d, payer);
    await approveRouter(d, attacker);

    const enc = await encryptGross(d, payer, 1_200n);
    const deadline = BigInt(await time.latest()) + 300n;

    // 1. Cross-sender replay before first use: attacker cannot use payer's (handle, proof) or (handle, "0x").
    await expect(
      as(d.router, attacker).payConfidential(
        d.tokenAddr,
        STEALTH,
        enc.handles[0],
        enc.inputProof,
        deadline,
        0n,
        EPH_KEY,
        "0xaa",
      ),
    ).to.be.reverted;
    await expect(
      as(d.router, attacker).payConfidential(
        d.tokenAddr,
        STEALTH,
        enc.handles[0],
        "0x",
        deadline,
        0n,
        EPH_KEY,
        "0xaa",
      ),
    ).to.be.reverted;

    // 2. Payer completes legitimate payment: handle is now verified/allowed for router.
    await (
      await as(d.router, payer).payConfidential(
        d.tokenAddr,
        STEALTH,
        enc.handles[0],
        enc.inputProof,
        deadline,
        0n,
        EPH_KEY,
        "0xaa",
      )
    ).wait();
    expect(await balanceOfRaw(d, payerAddr)).to.equal(8_800n);
    expect(await balanceOfRaw(d, STEALTH)).to.equal(1_197n);
    expect(await balanceOfRaw(d, d.routerAddr)).to.equal(3n);

    // 3. Even AFTER router holds handle ACL from step 2, empty proof ("0x") from EITHER attacker OR payer MUST revert.
    await expect(
      as(d.router, attacker).payConfidential(
        d.tokenAddr,
        STEALTH,
        enc.handles[0],
        "0x",
        deadline,
        0n,
        EPH_KEY,
        "0xbb",
      ),
    ).to.be.reverted;
    await expect(
      as(d.router, payer).payConfidential(
        d.tokenAddr,
        STEALTH,
        enc.handles[0],
        "0x",
        deadline,
        0n,
        EPH_KEY,
        "0xcc",
      ),
    ).to.be.reverted;

    // 4. Cross-sender replay of payer's valid proof AFTER first use MUST still revert (attacker balance untouched).
    await expect(
      as(d.router, attacker).payConfidential(
        d.tokenAddr,
        STEALTH,
        enc.handles[0],
        enc.inputProof,
        deadline,
        0n,
        EPH_KEY,
        "0xdd",
      ),
    ).to.be.reverted;
    expect(await balanceOfRaw(d, attackerAddr)).to.equal(10_000n);
    expect(await balanceOfRaw(d, payerAddr)).to.equal(8_800n);
  });
});
