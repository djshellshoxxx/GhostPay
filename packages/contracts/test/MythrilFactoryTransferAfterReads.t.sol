// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.28;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Vm} from "forge-std/Vm.sol";
import {PolicyAccountFactory} from "../src/PolicyAccountFactory.sol";
import {PolicyBase} from "./PolicyBase.t.sol";

/// @dev Fee-token fixture for Mythril record R13 (SWC-113 Low, PolicyAccountFactory.deploy, SafeERC20.sol:227,
/// PC 2978: the fee `transferFrom` follows other calls in the same transaction). Each pre-transfer snapshot
/// read can be made to fail; `transferFrom` calls are counted. A reverted deploy rolls that count back, so the
/// test also records every account access (reverted ones included) and checks no `transferFrom` was attempted.
contract FeeTokenWithReadSwitches is ERC20 {
    enum Read {
        None,
        PayerBalance,
        RecipientBalance,
        Allowance
    }

    Read public failing;
    address public payer;
    address public recipient;
    uint256 public transferFromCalls;

    error ReadUnavailable();

    constructor(address payer_, address recipient_) ERC20("Fixture", "FIX") {
        payer = payer_;
        recipient = recipient_;
    }

    function mint(address account, uint256 amount) external {
        _mint(account, amount);
    }

    function setFailing(Read read) external {
        failing = read;
    }

    function balanceOf(address account) public view override returns (uint256) {
        if (failing == Read.PayerBalance && account == payer) revert ReadUnavailable();
        if (failing == Read.RecipientBalance && account == recipient) revert ReadUnavailable();
        return super.balanceOf(account);
    }

    function allowance(address owner_, address spender) public view override returns (uint256) {
        if (failing == Read.Allowance) revert ReadUnavailable();
        return super.allowance(owner_, spender);
    }

    function transferFrom(address from, address to, uint256 amount) public override returns (bool) {
        ++transferFromCalls;
        return super.transferFrom(from, to, amount);
    }
}

contract MythrilFactoryTransferAfterReadsTest is PolicyBase {
    /// Any failing read before the fee transfer reverts the whole deploy: the transfer never runs, nothing
    /// moves, no account exists, and the same deployment succeeds once the read recovers (one fee charged).
    function test_R13_failedPriorReadMeansTransferNeverRunsAndDeployRetries() public {
        FeeTokenWithReadSwitches.Read[3] memory reads = [
            FeeTokenWithReadSwitches.Read.PayerBalance,
            FeeTokenWithReadSwitches.Read.RecipientBalance,
            FeeTokenWithReadSwitches.Read.Allowance
        ];
        for (uint256 i; i < reads.length; ++i) {
            FeeTokenWithReadSwitches token = new FeeTokenWithReadSwitches(payer, feeRecipient);
            PolicyAccountFactory f =
                new PolicyAccountFactory(address(impl), address(token), FLAT_FEE, feeRecipient);
            address predicted = f.predictAddress(owner, f.policyHashOf(newDest, DELAY, root));
            token.mint(payer, 2 * FLAT_FEE);
            vm.prank(payer);
            token.approve(address(f), 2 * FLAT_FEE);

            token.setFailing(reads[i]);
            for (uint256 attempt; attempt < 2; ++attempt) {
                vm.startStateDiffRecording();
                vm.expectRevert(FeeTokenWithReadSwitches.ReadUnavailable.selector);
                vm.prank(payer);
                f.deploy(owner, newDest, DELAY, root);
                _assertNoTransferAttempted(vm.stopAndReturnStateDiff(), address(token));
            }
            assertEq(token.transferFromCalls(), 0);
            assertEq(predicted.code.length, 0);

            token.setFailing(FeeTokenWithReadSwitches.Read.None);
            assertEq(token.balanceOf(payer), 2 * FLAT_FEE);
            assertEq(token.balanceOf(feeRecipient), 0);
            assertEq(token.allowance(payer, address(f)), 2 * FLAT_FEE);

            vm.prank(payer);
            assertEq(f.deploy(owner, newDest, DELAY, root), predicted);
            assertGt(predicted.code.length, 0);
            assertEq(token.transferFromCalls(), 1);
            assertEq(token.balanceOf(payer), FLAT_FEE);
            assertEq(token.balanceOf(feeRecipient), FLAT_FEE);
        }
    }

    /// Recorded accesses include calls inside the reverted deploy: at least one call reached the token (the
    /// failing read) and none of them was `transferFrom`.
    function _assertNoTransferAttempted(Vm.AccountAccess[] memory accesses, address token)
        private
        pure
    {
        uint256 tokenCalls;
        for (uint256 j; j < accesses.length; ++j) {
            if (accesses[j].account != token || accesses[j].data.length < 4) continue;
            ++tokenCalls;
            assertTrue(
                bytes4(accesses[j].data) != ERC20.transferFrom.selector, "transferFrom attempted"
            );
        }
        assertGt(tokenCalls, 0, "no recorded token call");
    }
}
