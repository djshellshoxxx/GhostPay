import { expect } from "chai";
import { ethers, fhevm } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";
import type { CleartextLedger as CleartextLedgerType } from "../../confidential-amounts/dist/index";
import {
  EPH_KEY,
  FEE_EPOCH,
  as,
  balanceOfRaw,
  deployAll,
  encryptGross,
  fundedWallet,
  isAllowed,
  parseLogs,
  wrapFor,
} from "./helpers";

type CtAmountsModule = typeof import("../../confidential-amounts/dist/index");

const esmImport = new Function("specifier", "return import(specifier)") as (
  specifier: string,
) => Promise<CtAmountsModule>;

function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function customErrorName(err: unknown, ifaces: readonly { parseError(data: string): { name: string } | null }[] = []): string {
  const e = err as {
    shortMessage?: string;
    message?: string;
    reason?: string;
    data?: unknown;
    error?: { data?: unknown; message?: string };
    info?: { error?: { data?: unknown; message?: string } };
  };
  const nestedDataObj = (v: unknown): { data?: unknown; message?: unknown } | undefined =>
    typeof v === "object" && v !== null ? (v as { data?: unknown; message?: unknown }) : undefined;
  const rawSources = [e?.data, e?.error?.data, e?.info?.error?.data];
  const texts = [
    e?.shortMessage,
    e?.message,
    e?.reason,
    e?.error?.message,
    e?.info?.error?.message,
    ...rawSources.map((r) => nestedDataObj(r)?.message),
  ].filter((s): s is string => typeof s === "string" && s.length > 0);
  for (const t of texts) {
    const custom = /reverted with custom error '([A-Za-z0-9_]+)\(/.exec(t);
    if (custom?.[1]) return custom[1];
  }
  const hexCandidates: string[] = [];
  for (const raw of [...rawSources, ...rawSources.map((r) => nestedDataObj(r)?.data)]) {
    if (typeof raw === "string" && /^0x[0-9a-fA-F]{8,}$/.test(raw)) hexCandidates.push(raw);
  }
  for (const t of texts) {
    const m = /return data:\s*(0x[0-9a-fA-F]{8,})/.exec(t);
    if (m?.[1]) hexCandidates.push(m[1]);
  }
  for (const hex of hexCandidates) {
    for (const iface of ifaces) {
      try {
        const parsed = iface.parseError(hex);
        if (parsed?.name) return parsed.name;
      } catch {
        // try next interface
      }
    }
  }
  return texts[0] ?? (String(err) || "UnknownError");
}

interface PendingUnwrap {
  readonly evmRequestId: `0x${string}`;
  readonly ledgerRequestId: `0x${string}`;
  readonly owner: `0x${string}`;
  readonly amount: bigint;
  readonly ledgerProof: `0x${string}`;
  readonly evmProof: `0x${string}`;
  consumed: boolean;
}

describe("P13 differential corpus: Hardhat fhEVM vs CleartextLedger (CT-1 vs CT-M)", () => {
  const DIFF_RUNS = Math.max(1, Number(process.env.DIFF_RUNS ?? 12));

  it("matches custom error boundaries and fee math across boundary cases", async () => {
    const ct = await esmImport("../../confidential-amounts/dist/index.js");
    const d = await deployAll();
    const payer = await fundedWallet();
    const attacker = await fundedWallet();
    const stealth = "0x3333333333333333333333333333333333333333" as `0x${string}`;
    const payerAddr = (await payer.getAddress()) as `0x${string}`;
    const feeRecipientAddr = (await d.feeRecipient.getAddress()) as `0x${string}`;
    const tokenAddr = d.tokenAddr as `0x${string}`;
    const routerAddr = d.routerAddr as `0x${string}`;

    const ledger: CleartextLedgerType = new ct.CleartextLedger();
    ledger.deployToken(tokenAddr);
    ledger.deployRouter(routerAddr, feeRecipientAddr, [tokenAddr]);

    await wrapFor(d, payer, 5_000n);
    ledger.wrap(tokenAddr, payerAddr, 5_000n);

    // Pin clock above operator/deadline minimums so encodeSetOperator/encodePayConfidential accept nextTs.
    let nowSec = Math.max(1_700_000_000, Number(await time.latest()) + 60);
    const step = async (deltaSec = 1): Promise<number> => {
      nowSec += deltaSec;
      await time.setNextBlockTimestamp(nowSec);
      return nowSec;
    };

    const encodeRouterPay = (
      targetStealth: `0x${string}`,
      handle: `0x${string}`,
      inputProof: `0x${string}`,
      deadline: bigint,
      maxBufferWei: bigint,
      tag: `0x${string}`,
      value: bigint,
    ) => ({
      to: routerAddr,
      data: d.router.interface.encodeFunctionData("payConfidential", [
        tokenAddr,
        targetStealth,
        handle,
        inputProof,
        deadline,
        maxBufferWei,
        EPH_KEY,
        tag,
      ]) as `0x${string}`,
      value,
    });

    // 1. NotOperator before approval
    const EPH_HEX = EPH_KEY as `0x${string}`;
    {
      const ts = await step();
      const enc = await encryptGross(d, payer, 400n);
      const { handle, inputProof } = ledger.registerInput(payerAddr, routerAddr, 400n);
      await expect(
        as(d.router, payer).payConfidential(tokenAddr, stealth, enc.handles[0], enc.inputProof, ts + 300, 0n, EPH_KEY, "0x01"),
      ).to.be.revertedWithCustomError(d.router, "NotOperator");
      expect(() =>
        ledger.execute(
          ct.encodePayConfidential(
            {
              chainId: 31337,
              router: routerAddr,
              token: tokenAddr,
              stealth,
              payer: payerAddr,
              gross: 400n,
              viewTag: 1,
              ephemeralPubKey: EPH_HEX,
              deadline: BigInt(ts + 300),
              bufferWei: 0n,
            },
            { handle, inputProof },
          ),
          payerAddr,
          ts,
        ),
      ).to.throw("NotOperator");
    }

    // 2. Approve router for 300s
    {
      const ts = await step();
      const until = ts + 300;
      await (await as(d.token, payer).setOperator(routerAddr, until)).wait();
      ledger.execute(
        ct.encodeSetOperator({ token: tokenAddr, operator: routerAddr, until, nowSec: ts }),
        payerAddr,
        ts,
      );
    }

    // 3. Dust 399n -> fee = 0n, net = 399n; then 400n -> fee = 1n, net = 399n; then insufficient balance 99_999n -> 0
    for (const gross of [399n, 400n, 99_999n]) {
      const ts = await step();
      const enc = await encryptGross(d, payer, gross);
      const { handle, inputProof } = ledger.registerInput(payerAddr, routerAddr, gross);
      await (
        await as(d.router, payer).payConfidential(
          tokenAddr,
          stealth,
          enc.handles[0],
          enc.inputProof,
          ts + 250,
          10n,
          EPH_KEY,
          "0x02",
          { value: 10n },
        )
      ).wait();
      ledger.execute(
        ct.encodePayConfidential(
          {
            chainId: 31337,
            router: routerAddr,
            token: tokenAddr,
            stealth,
            payer: payerAddr,
            gross,
            viewTag: 2,
            ephemeralPubKey: EPH_HEX,
            deadline: BigInt(ts + 250),
            bufferWei: 10n,
          },
          { handle, inputProof },
        ),
        payerAddr,
        ts,
      );
      expect(await balanceOfRaw(d, payerAddr)).to.equal(ledger.balanceOf(tokenAddr, payerAddr));
      expect(await balanceOfRaw(d, stealth)).to.equal(ledger.balanceOf(tokenAddr, stealth));
      expect(await balanceOfRaw(d, routerAddr)).to.equal(ledger.balanceOf(tokenAddr, routerAddr));
    }

    // 4. Error boundaries: FlushTooEarly before epoch, Expired, BufferTooLarge
    {
      const ts = await step();
      await expect(d.router.flushFees(tokenAddr)).to.be.revertedWithCustomError(d.router, "FlushTooEarly");
      expect(() =>
        ledger.execute(
          {
            to: routerAddr,
            data: d.router.interface.encodeFunctionData("flushFees", [tokenAddr]) as `0x${string}`,
            value: 0n,
          },
          payerAddr,
          ts,
        ),
      ).to.throw("FlushTooEarly");
    }

    {
      const ts = await step();
      const enc = await encryptGross(d, attacker, 100n);
      const { handle, inputProof } = ledger.registerInput(payerAddr, routerAddr, 100n);
      await expect(
        as(d.router, payer).payConfidential(tokenAddr, stealth, enc.handles[0], enc.inputProof, ts - 1, 0n, EPH_KEY, "0x03"),
      ).to.be.revertedWithCustomError(d.router, "Expired");
      expect(() =>
        ledger.execute(encodeRouterPay(stealth, handle, inputProof, BigInt(ts - 1), 0n, "0x03", 0n), payerAddr, ts),
      ).to.throw("Expired");
    }

    // 5. Advance exact epoch + 1s and verify flushFees drains fee bucket equally on both
    {
      const ts = await step(Number(FEE_EPOCH) + 1);
      await (await d.router.flushFees(tokenAddr)).wait();
      ledger.execute(
        {
          to: routerAddr,
          data: d.router.interface.encodeFunctionData("flushFees", [tokenAddr]) as `0x${string}`,
          value: 0n,
        },
        payerAddr,
        ts,
      );
      expect(await balanceOfRaw(d, routerAddr)).to.equal(0n);
      expect(ledger.balanceOf(tokenAddr, routerAddr)).to.equal(0n);
      expect(await balanceOfRaw(d, feeRecipientAddr)).to.equal(ledger.balanceOf(tokenAddr, feeRecipientAddr));
    }
  });

  it(`executes ${DIFF_RUNS} seeded multi-actor operation traces identically across Hardhat fhEVM and CleartextLedger`, async () => {
    const ct = await esmImport("../../confidential-amounts/dist/index.js");
    const rand = prng(0x5013d1ff);
    const randInt = (lo: number, hi: number): number => lo + Math.floor(rand() * (hi - lo + 1));

    for (let run = 0; run < DIFF_RUNS; run++) {
      const d = await deployAll();
      const alice = await fundedWallet();
      const bob = await fundedWallet();
      const stealth1 = "0x3333333333333333333333333333333333333333" as `0x${string}`;
      const stealth2 = "0x4444444444444444444444444444444444444444" as `0x${string}`;
      const aliceAddr = (await alice.getAddress()) as `0x${string}`;
      const bobAddr = (await bob.getAddress()) as `0x${string}`;
      const feeRecipientAddr = (await d.feeRecipient.getAddress()) as `0x${string}`;
      const tokenAddr = d.tokenAddr as `0x${string}`;
      const routerAddr = d.routerAddr as `0x${string}`;
      const signers = [alice, bob] as const;
      const signerAddrs = [aliceAddr, bobAddr] as const;
      const stealths = [stealth1, stealth2] as const;

      const ledger = new ct.CleartextLedger();
      ledger.deployToken(tokenAddr);
      ledger.deployRouter(routerAddr, feeRecipientAddr, [tokenAddr]);

      let nowSec = Math.max(1_700_000_000, Number(await time.latest()) + 60);
      let totalWrapped = 0n;
      let totalUnwrapped = 0n;
      const pendingUnwraps: PendingUnwrap[] = [];
      const actors: `0x${string}`[] = [aliceAddr, bobAddr, stealth1, stealth2, routerAddr, feeRecipientAddr];

      const advanceClock = async (deltaSec: number): Promise<number> => {
        const latest = Number(await time.latest());
        nowSec = Math.max(nowSec + Math.max(1, deltaSec), latest + Math.max(1, deltaSec));
        await time.setNextBlockTimestamp(nowSec);
        return nowSec;
      };

      const assertFullParity = async (context: string): Promise<void> => {
        let sumConfidential = 0n;
        for (const actor of actors) {
          const evmBal = await balanceOfRaw(d, actor);
          const ledgerBal = ledger.balanceOf(tokenAddr, actor);
          expect(evmBal, `${context} confidential balance mismatch for ${actor}`).to.equal(ledgerBal);
          sumConfidential += evmBal;
        }
        expect(sumConfidential, `${context} conservation`).to.equal(totalWrapped - totalUnwrapped);

        for (const addr of [aliceAddr, bobAddr]) {
          const evmUnderlying = await d.underlying.balanceOf(addr);
          const ledgerUnderlying = ledger.underlyingOf(tokenAddr, addr);
          expect(evmUnderlying, `${context} underlying mismatch for ${addr}`).to.equal(ledgerUnderlying);
        }
      };

      for (const s of signers) {
        const initAmt = BigInt(randInt(1_000, 10_000));
        await wrapFor(d, s, initAmt);
        const addr = (await s.getAddress()) as `0x${string}`;
        ledger.wrap(tokenAddr, addr, initAmt);
        totalWrapped += initAmt;
      }

      const ops = 12;
      for (let opIdx = 0; opIdx < ops; opIdx++) {
        const ctx = `run=${run} op=${opIdx}`;
        const choice = randInt(0, 99);

        if (choice < 12) {
          const idx = randInt(0, 1);
          const signer = signers[idx]!;
          const addr = signerAddrs[idx]!;
          const amt = BigInt(randInt(1, 5_000));
          await wrapFor(d, signer, amt);
          ledger.wrap(tokenAddr, addr, amt);
          totalWrapped += amt;
        } else if (choice < 28) {
          const idx = randInt(0, 1);
          const signer = signers[idx]!;
          const addr = signerAddrs[idx]!;
          const ts = await advanceClock(randInt(1, 20));
          const windowSec = randInt(60, 900);
          const until = ts + windowSec;
          await (await as(d.token, signer).setOperator(routerAddr, until)).wait();
          ledger.execute(
            ct.encodeSetOperator({ token: tokenAddr, operator: routerAddr, until, nowSec: ts }),
            addr,
            ts,
          );
        } else if (choice < 68) {
          const idx = randInt(0, 1);
          const signer = signers[idx]!;
          const payerAddr = signerAddrs[idx]!;
          const stealth = stealths[randInt(0, 1)]!;
          const ts = await advanceClock(randInt(1, 200));
          const amountBuckets = [1n, 200n, 399n, 400n, 799n, 800n, 2_500n, 50_000n] as const;
          const gross = amountBuckets[randInt(0, amountBuckets.length - 1)]!;
          const expiredCase = rand() < 0.12;
          const bufferFailCase = !expiredCase && rand() < 0.08;
          const badStealthCase = !expiredCase && !bufferFailCase && rand() < 0.08;
          const targetStealth = badStealthCase ? feeRecipientAddr : stealth;
          const deadline = BigInt(expiredCase ? ts - 1 : ts + 300);
          const maxBufferWei = bufferFailCase ? 1n : 5n;
          const valueWei = bufferFailCase ? 2n : rand() < 0.5 ? 5n : 0n;
          const tag = (`0x${randInt(0, 255).toString(16).padStart(2, "0")}`) as `0x${string}`;

          const enc = await encryptGross(d, signer, gross);
          const { handle, inputProof } = ledger.registerInput(payerAddr, routerAddr, gross);
          const ledgerTx = {
            to: routerAddr,
            data: d.router.interface.encodeFunctionData("payConfidential", [
              tokenAddr,
              targetStealth,
              handle,
              inputProof,
              deadline,
              maxBufferWei,
              EPH_KEY,
              tag,
            ]) as `0x${string}`,
            value: valueWei,
          };

          let evmOk = false;
          let evmErr = "";
          let evmNetHandle: string | undefined;
          try {
            const tx = await as(d.router, signer).payConfidential(
              tokenAddr,
              targetStealth,
              enc.handles[0],
              enc.inputProof,
              deadline,
              maxBufferWei,
              EPH_KEY,
              tag,
              { value: valueWei },
            );
            const rc = await tx.wait();
            const parsed = parseLogs(d, rc);
            const cp = parsed.find((l) => l?.name === "ConfidentialPayment");
            evmNetHandle = cp?.args.netHandle as string | undefined;
            evmOk = true;
          } catch (err) {
            evmErr = customErrorName(err, [d.router.interface, d.token.interface, d.underlying.interface]);
          }

          let ledgerOk = false;
          let ledgerErr = "";
          let ledgerNetHandle: `0x${string}` | null = null;
          try {
            const lrc = ledger.execute(ledgerTx, payerAddr, ts);
            ledgerNetHandle = lrc.returned;
            ledgerOk = true;
          } catch (err) {
            ledgerErr = (err as Error).message;
          }

          expect(evmOk, `${ctx} outcome parity: evmErr=${evmErr} ledgerErr=${ledgerErr}`).to.equal(ledgerOk);
          if (!evmOk) {
            expect(evmErr.length).to.be.greaterThan(0);
            expect(ledgerErr).to.contain(evmErr);
          } else if (evmNetHandle && ledgerNetHandle) {
            expect(await isAllowed(evmNetHandle, routerAddr)).to.equal(ledger.isAllowed(ledgerNetHandle, routerAddr));
            expect(await isAllowed(evmNetHandle, payerAddr)).to.equal(ledger.isAllowed(ledgerNetHandle, payerAddr));
          }
        } else if (choice < 82) {
          const jump = rand() < 0.65 ? Number(FEE_EPOCH) + 1 : 60;
          const ts = await advanceClock(jump);
          const flushData = d.router.interface.encodeFunctionData("flushFees", [tokenAddr]) as `0x${string}`;

          let evmOk = false;
          let evmErr = "";
          try {
            await (await d.router.flushFees(tokenAddr)).wait();
            evmOk = true;
          } catch (err) {
            evmErr = customErrorName(err, [d.router.interface, d.token.interface, d.underlying.interface]);
          }

          let ledgerOk = false;
          let ledgerErr = "";
          try {
            ledger.execute({ to: routerAddr, data: flushData, value: 0n }, aliceAddr, ts);
            ledgerOk = true;
          } catch (err) {
            ledgerErr = (err as Error).message;
          }

          expect(evmOk, `${ctx} flush parity: evmErr=${evmErr} ledgerErr=${ledgerErr}`).to.equal(ledgerOk);
          if (!evmOk) {
            expect(evmErr.length).to.be.greaterThan(0);
            expect(ledgerErr).to.contain(evmErr);
          }
        } else if (choice < 92) {
          const idx = randInt(0, 1);
          const signer = signers[idx]!;
          const addr = signerAddrs[idx]!;
          const bal = ledger.balanceOf(tokenAddr, addr);
          if (bal > 0n) {
            const ts = await advanceClock(randInt(1, 10));
            const evmBalHandle = (await d.token.confidentialBalanceOf(addr)) as `0x${string}`;
            const ledgerBalHandle = ledger.confidentialBalanceOf(tokenAddr, addr);

            const unwrapTx = await as(d.token, signer)["unwrap(address,address,bytes32)"](
              addr,
              addr,
              evmBalHandle,
            );
            const unwrapRc = await unwrapTx.wait();
            const ev = d.token.interface.parseLog(
              unwrapRc!.logs.find(
                (l: { topics: readonly string[] }) =>
                  l.topics[0] === d.token.interface.getEvent("UnwrapRequested")!.topicHash,
              )!,
            )!;
            const evmReqId = ev.args.unwrapRequestId as `0x${string}`;
            const pd = await fhevm.publicDecrypt([evmReqId]);

            const lrc = ledger.execute(
              ct.encodeUnwrap({
                token: tokenAddr,
                from: addr,
                to: addr,
                amountHandle: ledgerBalHandle,
              }),
              addr,
              ts,
            );
            const ledgerReqId = lrc.events.find((e) => e.name === "UnwrapRequested")?.args.unwrapRequestId as `0x${string}`;
            const lpd = ledger.publicDecrypt(ledgerReqId);
            expect(pd.clearValues[evmReqId]).to.equal(lpd.cleartext);
            expect(lpd.cleartext).to.equal(bal);

            pendingUnwraps.push({
              evmRequestId: evmReqId,
              ledgerRequestId: ledgerReqId,
              owner: addr,
              amount: lpd.cleartext,
              ledgerProof: lpd.proof,
              evmProof: pd.decryptionProof as `0x${string}`,
              consumed: false,
            });
            totalUnwrapped += bal;
          }
        } else {
          const item = pendingUnwraps.find((u) => !u.consumed);
          if (item) {
            const ts = await advanceClock(randInt(1, 10));
            await (await d.token.finalizeUnwrap(item.evmRequestId, item.amount, item.evmProof)).wait();
            ledger.execute(
              ct.encodeFinalizeUnwrap({
                token: tokenAddr,
                requestId: item.ledgerRequestId,
                cleartext: item.amount,
                decryptionProof: item.ledgerProof,
              }),
              item.owner,
              ts,
            );
            item.consumed = true;
            await expect(d.token.finalizeUnwrap(item.evmRequestId, item.amount, item.evmProof)).to.be.reverted;
            expect(() =>
              ledger.execute(
                ct.encodeFinalizeUnwrap({
                  token: tokenAddr,
                  requestId: item.ledgerRequestId,
                  cleartext: item.amount,
                  decryptionProof: item.ledgerProof,
                }),
                item.owner,
                ts,
              ),
            ).to.throw();
          }
        }

        await assertFullParity(ctx);
      }

      expect(ethers.isAddress(routerAddr)).to.equal(true);
    }
  });

  it("extracts custom error names across named errors, return data, nested objects, token/underlying interfaces, and safe fallback", async () => {
    const RouterFactory = await ethers.getContractFactory("GhostPayConfidentialRouter");
    const TokenFactory = await ethers.getContractFactory("GhostPayTestConfidentialToken");
    const UnderlyingFactory = await ethers.getContractFactory("MockERC20");
    const ifaces = [RouterFactory.interface, TokenFactory.interface, UnderlyingFactory.interface];
    const notOpSelector = RouterFactory.interface.getError("NotOperator")!.selector;
    const tokenSelector = TokenFactory.interface.getError("ERC7984InvalidSender")!.selector;

    expect(
      customErrorName({ message: "execution reverted: reverted with custom error 'Expired()'" }, ifaces),
    ).to.equal("Expired");
    expect(
      customErrorName(
        { shortMessage: `VM Exception while processing transaction: reverted with an unrecognized custom error (return data: ${notOpSelector})` },
        ifaces,
      ),
    ).to.equal("NotOperator");
    expect(
      customErrorName(
        { error: { data: { data: notOpSelector, message: "nested" } } },
        ifaces,
      ),
    ).to.equal("NotOperator");
    expect(
      customErrorName(
        { shortMessage: "VM Exception", data: `${tokenSelector}${"0".repeat(64)}` },
        ifaces,
      ),
    ).to.equal("ERC7984InvalidSender");
    expect(
      customErrorName(
        { shortMessage: "reverted with unknown selector", data: "0x12345678" },
        ifaces,
      ),
    ).to.equal("reverted with unknown selector");
    expect(customErrorName({ toString: () => "" }, ifaces)).to.equal("UnknownError");
  });
});
