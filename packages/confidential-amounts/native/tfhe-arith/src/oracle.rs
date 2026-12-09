//! Independent plaintext oracle for CT-1 settlement arithmetic.
//!
//! Written from the specification text, not from the encrypted model in `fhe_model.rs`:
//! - CT-1 router NatSpec: "fee = floor(t / 400)" is stated as 25 bps exactly; the oracle derives the fee from the
//!   spec form `floor(t * 25 / 10_000)` in u128, so a wrong divisor in the encrypted model cannot be mirrored here.
//! - ERC-7984 (OpenZeppelin 0.5.3) transfer semantics: a transfer moves the full amount when the sender's balance
//!   covers it and moves zero otherwise (no revert, no partial move); the recipient balance is increased without an
//!   overflow check, which is safe only while every balance sum is bounded by the total supply (< 2^64).
//! - All arithmetic here is u128 so that wraparound is never silent: values that do not fit u64 are reported.

pub const U64_MAX: u128 = u64::MAX as u128;

/// Expected outcome of one `payConfidential` call (router `_move`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PaymentExpectation {
    /// Whether the payer's balance covered `gross` (ERC-7984 tryDecrease success).
    pub pull_ok: bool,
    pub payer_after: u128,
    /// Amount the token actually moved to the router (`t`).
    pub moved: u128,
    pub router_after_pull: u128,
    pub fee: u128,
    pub net: u128,
    /// The router always covers `net` (net <= t <= router balance); kept explicit for checking.
    pub push_ok: bool,
    pub router_after_push: u128,
    pub delivered: u128,
    pub stealth_after: u128,
}

/// Spec fee: 25 basis points, rounded down.
pub fn spec_fee(t: u128) -> u128 {
    t * 25 / 10_000
}

/// Oracle for one payment. `None` balances mean "never written" (fhEVM uninitialized handle == 0 in value).
pub fn payment(payer: Option<u128>, router: Option<u128>, stealth: Option<u128>, gross: u128) -> PaymentExpectation {
    let payer_v = payer.unwrap_or(0);
    let router_v = router.unwrap_or(0);
    let stealth_v = stealth.unwrap_or(0);
    let pull_ok = payer_v >= gross;
    let moved = if pull_ok { gross } else { 0 };
    let payer_after = payer_v - moved;
    let router_after_pull = router_v + moved;
    let fee = spec_fee(moved);
    let net = moved - fee;
    let push_ok = router_after_pull >= net;
    let delivered = if push_ok { net } else { 0 };
    let router_after_push = router_after_pull - delivered;
    let stealth_after = stealth_v + delivered;
    PaymentExpectation {
        pull_ok,
        payer_after,
        moved,
        router_after_pull,
        fee,
        net,
        push_ok,
        router_after_push,
        delivered,
        stealth_after,
    }
}

/// Expected outcome of `flushFees`: the router sends its whole balance to the fee recipient.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FlushExpectation {
    pub router_after: u128,
    pub sent: u128,
    pub recipient_after: u128,
}

pub fn flush(router: Option<u128>, recipient: Option<u128>) -> FlushExpectation {
    let r = router.expect("flush needs a written router balance");
    FlushExpectation { router_after: 0, sent: r, recipient_after: recipient.unwrap_or(0) + r }
}

/// FHESafeMath (OZ 0.5.3) semantics, restated as specification:
/// - tryIncrease(old, d): success iff old + d fits u64; result old + d or old.
/// - tryDecrease(old, d): success iff old >= d; result old - d or old. Uninitialized old: success iff d == 0, result 0.
/// - tryAdd(a, b): success iff a + b fits u64; result a + b or 0.
/// - trySub(a, b): success iff b <= a; result a - b or 0.
/// - saturatingAdd(a, b): min(a + b, 2^64 - 1). saturatingSub(a, b): max(a - b, 0).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SafeMathExpectation {
    pub success: Option<bool>,
    pub value: u128,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SafeOp {
    TryIncrease,
    TryDecrease,
    TryAdd,
    TrySub,
    SaturatingAdd,
    SaturatingSub,
}

impl SafeOp {
    pub const ALL: [SafeOp; 6] =
        [SafeOp::TryIncrease, SafeOp::TryDecrease, SafeOp::TryAdd, SafeOp::TrySub, SafeOp::SaturatingAdd, SafeOp::SaturatingSub];
    pub fn name(self) -> &'static str {
        match self {
            SafeOp::TryIncrease => "tryIncrease",
            SafeOp::TryDecrease => "tryDecrease",
            SafeOp::TryAdd => "tryAdd",
            SafeOp::TrySub => "trySub",
            SafeOp::SaturatingAdd => "saturatingAdd",
            SafeOp::SaturatingSub => "saturatingSub",
        }
    }
}

/// Oracle for a payment whose stealth address is the payer: the net comes back to the payer.
pub fn payment_to_self(payer: Option<u128>, router: Option<u128>, gross: u128) -> PaymentExpectation {
    let mut e = payment(payer, router, None, gross);
    e.stealth_after = e.payer_after + e.delivered;
    e
}

/// FHESafeMath with possibly uninitialized operands. The specification treats an uninitialized handle as the value
/// zero (FHE.sol replaces it by `asEuint64(0)`); the library's shortcut branches return the same values, so the oracle
/// applies zero semantics uniformly instead of mirroring the branch structure.
pub fn safe_math_opt(op: SafeOp, a: Option<u128>, b: Option<u128>) -> SafeMathExpectation {
    safe_math(op, a.unwrap_or(0), b.unwrap_or(0))
}

pub fn safe_math(op: SafeOp, a: u128, b: u128) -> SafeMathExpectation {
    match op {
        SafeOp::TryIncrease => {
            let ok = a + b <= U64_MAX;
            SafeMathExpectation { success: Some(ok), value: if ok { a + b } else { a } }
        }
        SafeOp::TryDecrease => {
            let ok = a >= b;
            SafeMathExpectation { success: Some(ok), value: if ok { a - b } else { a } }
        }
        SafeOp::TryAdd => {
            let ok = a + b <= U64_MAX;
            SafeMathExpectation { success: Some(ok), value: if ok { a + b } else { 0 } }
        }
        SafeOp::TrySub => {
            let ok = b <= a;
            SafeMathExpectation { success: Some(ok), value: if ok { a - b } else { 0 } }
        }
        SafeOp::SaturatingAdd => SafeMathExpectation { success: None, value: (a + b).min(U64_MAX) },
        SafeOp::SaturatingSub => SafeMathExpectation { success: None, value: a.saturating_sub(b) },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fee_matches_25_bps_examples() {
        assert_eq!(spec_fee(0), 0);
        assert_eq!(spec_fee(399), 0);
        assert_eq!(spec_fee(400), 1);
        assert_eq!(spec_fee(799), 1);
        assert_eq!(spec_fee(800), 2);
        assert_eq!(spec_fee(10_000), 25);
        // floor(x*25/10000) == floor(x/400) for every x (25/10000 == 1/400 exactly).
        assert_eq!(spec_fee(U64_MAX), U64_MAX / 400);
    }

    #[test]
    fn payment_conserves_value_and_moves_all_or_nothing() {
        let e = payment(Some(1_000), None, None, 1_000);
        assert!(e.pull_ok && e.push_ok);
        assert_eq!((e.fee, e.net, e.delivered), (2, 998, 998));
        assert_eq!(e.payer_after + e.router_after_push + e.stealth_after, 1_000);
        let short = payment(Some(999), Some(5), Some(7), 1_000);
        assert!(!short.pull_ok);
        assert_eq!((short.moved, short.payer_after, short.router_after_push, short.stealth_after), (0, 999, 5, 7));
    }

    #[test]
    fn safe_math_boundaries() {
        assert_eq!(safe_math(SafeOp::TryIncrease, U64_MAX, 1), SafeMathExpectation { success: Some(false), value: U64_MAX });
        assert_eq!(safe_math(SafeOp::TryDecrease, 0, 1), SafeMathExpectation { success: Some(false), value: 0 });
        assert_eq!(safe_math(SafeOp::TryAdd, U64_MAX, 1), SafeMathExpectation { success: Some(false), value: 0 });
        assert_eq!(safe_math(SafeOp::TrySub, 1, 2), SafeMathExpectation { success: Some(false), value: 0 });
        assert_eq!(safe_math(SafeOp::SaturatingAdd, U64_MAX, U64_MAX).value, U64_MAX);
        assert_eq!(safe_math(SafeOp::SaturatingSub, 3, 9).value, 0);
    }
}
