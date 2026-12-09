//! Design evidence (not an implementation) for the owner's confidential fee policy: a per-payment rate drawn from
//! 0.0900 % .. 0.3199 % with four decimals, i.e. an integer `r` in [900, 3199] parts per million, applied with exact
//! integer arithmetic on euint64, sender-paid or recipient-paid.
//!
//! The deployed-design CT-1 router hard-codes 25 bps (`FHE.div(t, 400)`), so this policy needs a contract change that is
//! NOT authorized here. This module only answers, with real TFHE: can the fee be computed exactly on euint64 without
//! overflow, and at what cost, when the rate is a public scalar or an encrypted value?
//!
//! Naive `floor(t * r / 1e6)` wraps once `t > (2^64 - 1) / r` (about 5.77e15 for r = 3199). The split form
//! `floor(t / 1e6) * r + floor((t mod 1e6) * r / 1e6)` is exact for every u64 `t` and every policy rate:
//! `floor(t / 1e6) * r <= (2^64 / 1e6) * 3199 < 2^64`, `(t mod 1e6) * r < 1e6 * 3199 < 2^32`, the sum is at most
//! `floor(t * r / 1e6) < 2^64`, and `floor((q * 1e6 + m) * r / 1e6) = q * r + floor(m * r / 1e6)` because `q * r` is an
//! integer.

use std::time::Instant;

use tfhe::prelude::*;
use tfhe::FheUint64;

use crate::fhe_model;
use crate::prng::SplitMix64;

pub const PPM: u64 = 1_000_000;
pub const RATE_MIN: u64 = 900;
pub const RATE_MAX: u64 = 3199;

/// Independent oracle: u128 floor(t * r / 1e6).
pub fn oracle_fee(t: u64, r: u64) -> u128 {
    (t as u128) * (r as u128) / (PPM as u128)
}

/// Split formula with a public (plaintext) rate: scalar ops only.
pub fn fee_split_scalar(t: &FheUint64, r: u64) -> FheUint64 {
    let (q, m) = t.div_rem(PPM);
    let hi = &q * r;
    let lo = &(&m * r) / PPM;
    &hi + &lo
}

/// Naive formula with a public rate: wraps for large t (kept to show why the split form is needed).
pub fn fee_naive_scalar(t: &FheUint64, r: u64) -> FheUint64 {
    &(t * r) / PPM
}

/// Split formula with an encrypted rate (ciphertext x ciphertext multiplications).
pub fn fee_split_encrypted(t: &FheUint64, r: &FheUint64) -> FheUint64 {
    let (q, m) = t.div_rem(PPM);
    let hi = &q * r;
    let lo = &(&m * r) / PPM;
    &hi + &lo
}

pub struct FeeCase {
    pub id: String,
    pub t: u64,
    pub r: u64,
}

pub fn cases(seed: u64, seeded: usize) -> Vec<FeeCase> {
    let rates = [RATE_MIN, RATE_MIN + 1, 1599, 2500, RATE_MAX - 1, RATE_MAX];
    let amounts = [
        0u64,
        1,
        PPM - 1,
        PPM,
        PPM + 1,
        1_111 * PPM - 1,
        u64::MAX / RATE_MAX,
        u64::MAX / RATE_MAX + 1,
        u64::MAX - 1,
        u64::MAX,
    ];
    let mut out = Vec::new();
    for (i, &t) in amounts.iter().enumerate() {
        let r = rates[i % rates.len()];
        out.push(FeeCase { id: format!("fee-b-{:03}", out.len()), t, r });
    }
    for &r in rates.iter() {
        out.push(FeeCase { id: format!("fee-b-{:03}", out.len()), t: u64::MAX, r });
    }
    let mut rng = SplitMix64::new(seed ^ 0xFEE);
    for i in 0..seeded {
        out.push(FeeCase { id: format!("fee-s-{i:03}"), t: rng.mixed_magnitude(), r: RATE_MIN + rng.below(RATE_MAX - RATE_MIN + 1) });
    }
    out
}

pub struct FeeObservation {
    pub split_fee: u64,
    pub naive_fee: u64,
    pub naive_overflows_in_plaintext: bool,
    /// Recipient-paid: payer debited t, recipient credited t - fee.
    pub rp_debit: u64,
    pub rp_credit: u64,
    /// Sender-paid: payer debited t + fee (tryAdd; refused on overflow), recipient credited t.
    pub sp_total_ok: bool,
    pub sp_total: u64,
    pub ms: f64,
}

pub fn run_case(ck: &tfhe::ClientKey, c: &FeeCase) -> FeeObservation {
    let t0 = Instant::now();
    let t = FheUint64::encrypt(c.t, ck);
    let fee = fee_split_scalar(&t, c.r);
    let naive = fee_naive_scalar(&t, c.r);
    let credit = &t - &fee;
    let (ok, total) = fhe_model::try_add(&Some(t.clone()), &Some(fee.clone()));
    let total = total.expect("try_add over initialized operands returns a value");
    FeeObservation {
        split_fee: fee.decrypt(ck),
        naive_fee: naive.decrypt(ck),
        naive_overflows_in_plaintext: c.t.checked_mul(c.r).is_none(),
        rp_debit: c.t,
        rp_credit: credit.decrypt(ck),
        sp_total_ok: ok.decrypt(ck),
        sp_total: total.decrypt(ck),
        ms: (t0.elapsed().as_secs_f64() * 10_000.0).round() / 10.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The split identity holds for every u64 and every policy rate (checked in plaintext on boundaries and a sweep).
    #[test]
    fn split_formula_is_exact_without_overflow() {
        let mut rng = SplitMix64::new(3);
        let mut ts: Vec<u64> = vec![0, 1, PPM - 1, PPM, PPM + 1, u64::MAX / RATE_MAX, u64::MAX / RATE_MAX + 1, u64::MAX];
        ts.extend((0..20_000).map(|_| rng.mixed_magnitude()));
        for &t in &ts {
            for r in [RATE_MIN, 1234, RATE_MAX] {
                let q = t / PPM;
                let m = t % PPM;
                let hi = q.checked_mul(r).expect("hi fits");
                let lo = m.checked_mul(r).expect("lo fits") / PPM;
                let split = hi.checked_add(lo).expect("sum fits");
                assert_eq!(split as u128, oracle_fee(t, r), "t={t} r={r}");
            }
        }
    }

    #[test]
    fn naive_formula_overflows_inside_u64_range() {
        let t = u64::MAX / RATE_MAX + 1;
        assert!(t.checked_mul(RATE_MAX).is_none());
    }
}
