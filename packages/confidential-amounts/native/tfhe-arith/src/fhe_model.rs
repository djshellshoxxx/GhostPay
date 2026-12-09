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

fn t_true() -> FheBool {
    FheBool::encrypt_trivial(true)
}

/// FHESafeMath.tryIncrease. Returns `None` for a result that stays an uninitialized handle.
pub fn try_increase(old: &Option<FheUint64>, delta: &Option<FheUint64>) -> (FheBool, Option<FheUint64>) {
    match old {
        None => (t_true(), delta.clone()),
        Some(old) => {
            let d = or_zero(delta);
            let new_value = old + &d;
            let success = new_value.ge(old);
            let updated = success.select(&new_value, old);
            (success, Some(updated))
        }
    }
}

/// FHESafeMath.tryDecrease, all four initialization branches.
pub fn try_decrease(old: &Option<FheUint64>, delta: &Option<FheUint64>) -> (FheBool, Option<FheUint64>) {
    match (old, delta) {
        (None, None) => (t_true(), None),
        (None, Some(d)) => (d.eq(0u64), Some(zero())),
        (Some(old), _) => {
            let d = or_zero(delta);
            let success = old.ge(&d);
            let diff = old - &d;
            let updated = success.select(&diff, old);
            (success, Some(updated))
        }
    }
}

/// FHESafeMath.tryAdd.
pub fn try_add(a: &Option<FheUint64>, b: &Option<FheUint64>) -> (FheBool, Option<FheUint64>) {
    match (a, b) {
        (None, _) => (t_true(), b.clone()),
        (Some(a), None) => (t_true(), Some(a.clone())),
        (Some(a), Some(b)) => {
            let sum = a + b;
            let success = sum.ge(a);
            let res = success.select(&sum, &zero());
            (success, Some(res))
        }
    }
}

/// FHESafeMath.trySub. An uninitialized `a` is not short-circuited in Solidity: `sub` and `le` replace it with 0.
pub fn try_sub(a: &Option<FheUint64>, b: &Option<FheUint64>) -> (FheBool, Option<FheUint64>) {
    match b {
        None => (t_true(), a.clone()),
        Some(b) => {
            let a = or_zero(a);
            let difference = &a - b;
            let success = difference.le(&a);
            let res = success.select(&difference, &zero());
            (success, Some(res))
        }
    }
}

/// FHESafeMath.saturatingAdd.
pub fn saturating_add(a: &Option<FheUint64>, b: &Option<FheUint64>) -> Option<FheUint64> {
    match (a, b) {
        (None, _) => b.clone(),
        (Some(a), None) => Some(a.clone()),
        (Some(a), Some(b)) => {
            let sum = a + b;
            let ok = sum.ge(a);
            Some(ok.select(&sum, &FheUint64::encrypt_trivial(u64::MAX)))
        }
    }
}

/// FHESafeMath.saturatingSub: `sub(a, min(a, b))`, both replacing uninitialized operands with 0.
pub fn saturating_sub(a: &Option<FheUint64>, b: &Option<FheUint64>) -> Option<FheUint64> {
    let a = or_zero(a);
    let min_b = a.min(&or_zero(b));
    Some(&a - &min_b)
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
    let (success, from_after) = try_decrease(from, &Some(amount.clone()));
    // `amount` is initialized on every GhostPay path, so `from_after` is always initialized here.
    let from_after = from_after.expect("initialized amount yields an initialized balance");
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

/// `_move` when the stealth address is the payer itself (allowed by `_validate`): the push credits the payer's
/// balance as written by the pull, because `_balances[to]` is read after `_update(payer, router)` stored it.
pub fn router_payment_to_self(payer: &Option<FheUint64>, router: &Option<FheUint64>, gross: &FheUint64) -> PaymentOut {
    let pull = erc7984_transfer(payer, router, gross);
    let t = &pull.transferred;
    let fee = t / FEE_DIVISOR;
    let net = t - &fee;
    let router_after_pull = Some(pull.to_after.clone());
    let payer_after_pull = Some(pull.from_after.clone());
    let push = erc7984_transfer(&router_after_pull, &payer_after_pull, &net);
    PaymentOut { pull, fee, net, push }
}

/// Router `flushFees`: `token.confidentialTransfer(FEE_RECIPIENT, token.confidentialBalanceOf(router))`.
/// Only modelled for an initialized router balance: on chain, flushing a never-written balance reverts earlier
/// (`FlushTooEarly`, and `confidentialTransfer` refuses a zero handle), so `None` is a caller error here.
pub fn router_flush(router: &Option<FheUint64>, recipient: &Option<FheUint64>) -> TransferOut {
    let amount = router.as_ref().expect("flush is only reachable after at least one payment").clone();
    erc7984_transfer(router, recipient, &amount)
}
