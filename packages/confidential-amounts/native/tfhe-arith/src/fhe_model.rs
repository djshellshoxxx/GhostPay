//! Real TFHE execution of the encrypted operation sequence that an fhEVM coprocessor runs for GhostPay CT-1.
//!
//! Each function mirrors, operation for operation, the Solidity source it names (pinned versions in GhostPay):
//! - `@fhevm/solidity` 0.11.1 `FHE.sol`: an uninitialized operand is replaced by `asEuint64(0)` (a trivial
//!   encryption of zero) for add/sub/ge/select/div; `FHE.select(c, a, b)` is a homomorphic if-then-else.
//! - `@openzeppelin/confidential-contracts` 0.5.3 `utils/FHESafeMath.sol` (tryIncrease, tryDecrease, tryAdd, trySub,
//!   saturatingAdd, saturatingSub) and `token/ERC7984/ERC7984.sol` `_update` (tryDecrease on the sender, then
//!   `transferred = select(success, amount, 0)`, then an unchecked `add` on the recipient).
//! - `packages/confidential-contracts/contracts/GhostPayConfidentialRouter.sol` `_move`: pull `gross` to the router,
//!   `fee = FHE.div(t, 400)`, `net = FHE.sub(t, fee)`, push `net` to the stealth address; `flushFees` sends the
//!   router's whole balance to the fee recipient.
//!
//! "Uninitialized" (a zero handle on chain) is public knowledge, so it is modelled as `None`, not as a ciphertext.
//! The real coprocessor additionally runs ACL, handle and gas logic that is out of scope here: this module qualifies
//! only the arithmetic.

use tfhe::prelude::*;
use tfhe::{FheBool, FheUint64};

pub const FEE_DIVISOR: u64 = 400;

fn zero() -> FheUint64 {
    FheUint64::encrypt_trivial(0u64)
}

fn or_zero(v: &Option<FheUint64>) -> FheUint64 {
    match v {
        Some(c) => c.clone(),
        None => zero(),
    }
}

/// FHESafeMath.tryIncrease.
pub fn try_increase(old: &Option<FheUint64>, delta: &FheUint64) -> (FheBool, FheUint64) {
    match old {
        None => (FheBool::encrypt_trivial(true), delta.clone()),
        Some(old) => {
            let new_value = old + delta;
            let success = new_value.ge(old);
            let updated = success.select(&new_value, old);
            (success, updated)
        }
    }
}

/// FHESafeMath.tryDecrease. `delta` is always initialized in GhostPay flows (it comes from `FHE.fromExternal` or
/// from a router-computed handle), so the "both uninitialized" branch is not reachable and is not modelled.
pub fn try_decrease(old: &Option<FheUint64>, delta: &FheUint64) -> (FheBool, FheUint64) {
    match old {
        None => (delta.eq(0u64), zero()),
        Some(old) => {
            let success = old.ge(delta);
            let diff = old - delta;
            let updated = success.select(&diff, old);
            (success, updated)
        }
    }
}

/// FHESafeMath.tryAdd (both operands initialized).
pub fn try_add(a: &FheUint64, b: &FheUint64) -> (FheBool, FheUint64) {
    let sum = a + b;
    let success = sum.ge(a);
    let res = success.select(&sum, &zero());
    (success, res)
}

/// FHESafeMath.trySub (both operands initialized).
pub fn try_sub(a: &FheUint64, b: &FheUint64) -> (FheBool, FheUint64) {
    let difference = a - b;
    let success = difference.le(a);
    let res = success.select(&difference, &zero());
    (success, res)
}

/// FHESafeMath.saturatingAdd (both operands initialized).
pub fn saturating_add(a: &FheUint64, b: &FheUint64) -> FheUint64 {
    let sum = a + b;
    let ok = sum.ge(a);
    ok.select(&sum, &FheUint64::encrypt_trivial(u64::MAX))
}

/// FHESafeMath.saturatingSub.
pub fn saturating_sub(a: &FheUint64, b: &FheUint64) -> FheUint64 {
    let min_b = a.min(b);
    a - &min_b
}

/// Ciphertexts produced by one ERC-7984 `_update(from, to, amount)` with both endpoints non-zero.
pub struct TransferOut {
    pub success: FheBool,
    pub from_after: FheUint64,
    pub transferred: FheUint64,
    pub to_after: FheUint64,
}

/// ERC7984._update for a transfer between two non-zero addresses.
pub fn erc7984_transfer(from: &Option<FheUint64>, to: &Option<FheUint64>, amount: &FheUint64) -> TransferOut {
    let (success, from_after) = try_decrease(from, amount);
    let transferred = success.select(amount, &zero());
    let to_after = &or_zero(to) + &transferred;
    TransferOut { success, from_after, transferred, to_after }
}

/// Ciphertexts produced by one router `payConfidential` (`_move`).
pub struct PaymentOut {
    pub pull: TransferOut,
    pub fee: FheUint64,
    pub net: FheUint64,
    pub push: TransferOut,
}

pub fn router_payment(
    payer: &Option<FheUint64>,
    router: &Option<FheUint64>,
    stealth: &Option<FheUint64>,
    gross: &FheUint64,
) -> PaymentOut {
    let pull = erc7984_transfer(payer, router, gross);
    let t = &pull.transferred;
    let fee = t / FEE_DIVISOR;
    let net = t - &fee;
    let router_after_pull = Some(pull.to_after.clone());
    let push = erc7984_transfer(&router_after_pull, stealth, &net);
    PaymentOut { pull, fee, net, push }
}

/// Router `flushFees`: `token.confidentialTransfer(FEE_RECIPIENT, token.confidentialBalanceOf(router))`.
pub fn router_flush(router: &Option<FheUint64>, recipient: &Option<FheUint64>) -> TransferOut {
    let amount = or_zero(router);
    erc7984_transfer(router, recipient, &amount)
}
