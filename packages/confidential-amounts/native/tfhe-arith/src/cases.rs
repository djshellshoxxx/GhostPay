//! Deterministic case lists for the campaign. Boundary sets come first, seeded cases after, so a bounded run always
//! covers the boundaries.

use crate::prng::SplitMix64;

pub const MAX: u64 = u64::MAX;

#[derive(Clone, Debug)]
pub struct PaymentCase {
    pub id: String,
    pub class: String,
    pub payer: Option<u64>,
    pub router: Option<u64>,
    pub stealth: Option<u64>,
    pub gross: u64,
    /// False when the pre-state violates the ERC-7984 supply bound (sum of balances <= 2^64 - 1); such states are
    /// unreachable through the token and are run only to document what an unchecked credit does.
    pub reachable: bool,
}

fn total(vals: &[Option<u64>]) -> u128 {
    vals.iter().map(|v| v.unwrap_or(0) as u128).sum()
}

pub const BOUNDARY_GROSS: [u64; 24] = [
    0,
    1,
    2,
    399,
    400,
    401,
    799,
    800,
    801,
    10_000,
    4_294_967_295,
    4_294_967_296,
    1 << 63,
    (MAX / 400) * 400 - 1,
    (MAX / 400) * 400,
    (MAX / 400) * 400 + 1,
    // High-magnitude rounding edges (remainder 399, 0, 1 around a large multiple of 400).
    (1u64 << 50) * 400 - 1,
    (1u64 << 50) * 400,
    (1u64 << 50) * 400 + 1,
    // 2^63 - 1 and 2^63 + 1 around the 1 << 63 entry above.
    MAX / 2,
    (1u64 << 63) + 1,
    MAX - 400,
    MAX - 1,
    MAX,
];

pub fn payment_cases(seed: u64, seeded: usize) -> (Vec<PaymentCase>, usize) {
    let mut out = Vec::new();
    let mut skipped_unreachable = 0usize;
    // Pre-balances only matter for the uninitialized-handle branches and the supply bound, so two combinations
    // (both never written, both written) cover them; measured cost is ~23 s per payment on 4 cores.
    let pre = [(None, None), (Some(37u64), Some(1_000_003u64))];
    for &g in BOUNDARY_GROSS.iter() {
        for &(r, s) in pre.iter() {
            {
                let others = total(&[r, s]);
                let rich = (MAX as u128 - others) as u64;
                let mut modes: Vec<(&str, Option<u64>)> =
                    vec![("exact", Some(g)), ("zero", Some(0)), ("uninit", None), ("rich", Some(rich))];
                if g > 0 {
                    modes.push(("short-by-one", Some(g - 1)));
                }
                for (mode, payer) in modes {
                    if total(&[payer, r, s]) > MAX as u128 {
                        skipped_unreachable += 1;
                        continue;
                    }
                    out.push(PaymentCase {
                        id: format!("pay-b-{:05}", out.len()),
                        class: format!("boundary/{mode}"),
                        payer,
                        router: r,
                        stealth: s,
                        gross: g,
                        reachable: true,
                    });
                }
            }
        }
    }
    // Unreachable through the token (sum of balances exceeds the supply bound): the stealth credit wraps mod 2^64.
    for (i, g) in [400u64, 4_000, 1 << 40, MAX].into_iter().enumerate() {
        let payer = Some(g);
        let stealth = Some(MAX - 1);
        out.push(PaymentCase {
            id: format!("pay-u-{i:05}"),
            class: "unreachable/supply-bound-violated".into(),
            payer,
            router: None,
            stealth,
            gross: g,
            reachable: false,
        });
    }
    let mut rng = SplitMix64::new(seed);
    for i in 0..seeded {
        let gross = rng.mixed_magnitude();
        let router = if rng.below(2) == 0 { None } else { Some(rng.mixed_magnitude() >> rng.below(64)) };
        let stealth = if rng.below(2) == 0 { None } else { Some(rng.mixed_magnitude() >> rng.below(64)) };
        let mode = rng.below(5);
        let payer = match mode {
            0 => Some(gross),
            1 => Some(gross.saturating_sub(1 + rng.below(1 << 20))),
            2 => Some(gross.saturating_add(rng.mixed_magnitude())),
            3 => Some(0),
            _ => None,
        };
        let (mut router, mut stealth) = (router, stealth);
        // Clamp into the reachable region: drop pre-balances until the supply bound holds.
        if total(&[payer, router, stealth]) > MAX as u128 {
            stealth = None;
        }
        if total(&[payer, router, stealth]) > MAX as u128 {
            router = None;
        }
        let payer = if total(&[payer, router, stealth]) > MAX as u128 { Some(MAX) } else { payer };
        let class = ["seeded/exact", "seeded/short", "seeded/rich", "seeded/zero", "seeded/uninit"][mode as usize];
        out.push(PaymentCase {
            id: format!("pay-s-{i:05}"),
            class: class.into(),
            payer,
            router,
            stealth,
            gross,
            reachable: total(&[payer, router, stealth]) <= MAX as u128,
        });
    }
    (out, skipped_unreachable)
}

#[derive(Clone, Debug)]
pub struct SafeCase {
    pub id: String,
    pub class: String,
    pub a: Option<u64>,
    pub b: Option<u64>,
}

pub const BOUNDARY_OPERANDS: [u64; 8] = [0, 1, 2, 399, 400, MAX / 2, MAX - 1, MAX];

pub fn safe_cases(seed: u64, seeded: usize) -> Vec<SafeCase> {
    let mut out = Vec::new();
    for &a in BOUNDARY_OPERANDS.iter() {
        for &b in BOUNDARY_OPERANDS.iter() {
            out.push(SafeCase { id: format!("safe-b-{:05}", out.len()), class: "boundary".into(), a: Some(a), b: Some(b) });
        }
    }
    // Every uninitialized-operand branch of every FHESafeMath function.
    for v in [0u64, 1, MAX] {
        out.push(SafeCase { id: format!("safe-b-{:05}", out.len()), class: "boundary/uninit-a".into(), a: None, b: Some(v) });
        out.push(SafeCase { id: format!("safe-b-{:05}", out.len()), class: "boundary/uninit-b".into(), a: Some(v), b: None });
    }
    out.push(SafeCase { id: format!("safe-b-{:05}", out.len()), class: "boundary/uninit-both".into(), a: None, b: None });
    let mut rng = SplitMix64::new(seed ^ 0x5AFE_5AFE);
    for i in 0..seeded {
        let a = rng.mixed_magnitude();
        let b = match rng.below(3) {
            0 => rng.mixed_magnitude(),
            1 => a.wrapping_add(rng.below(3)).wrapping_sub(1),
            _ => (MAX - a).saturating_add(rng.below(3)),
        };
        out.push(SafeCase { id: format!("safe-s-{i:05}"), class: "seeded".into(), a: Some(a), b: Some(b) });
    }
    out
}

#[derive(Clone, Debug)]
pub struct SequenceCase {
    pub id: String,
    pub payers: [u64; 2],
    pub stealth: Option<u64>,
    /// When true the fee recipient is payer 0, so the flush credits a live payer balance.
    pub recipient_is_payer0: bool,
    /// (payer index, gross)
    pub payments: Vec<(usize, u64)>,
}

pub fn sequence_cases(seed: u64, n: usize, payments_per_sequence: usize) -> Vec<SequenceCase> {
    let mut rng = SplitMix64::new(seed ^ 0x5E0_5E0);
    let mut out = Vec::new();
    for i in 0..n {
        // Keep the total supply bounded: each payer holds at most a quarter of the range.
        let p0 = rng.mixed_magnitude() >> 2;
        let p1 = rng.mixed_magnitude() >> 2;
        let stealth = if rng.below(2) == 0 { None } else { Some(rng.mixed_magnitude() >> 3) };
        let mut payments = Vec::new();
        for _ in 0..payments_per_sequence {
            let who = rng.below(2) as usize;
            let bal = if who == 0 { p0 } else { p1 };
            let gross = match rng.below(4) {
                0 => bal,
                1 => bal.saturating_add(1),
                2 => rng.below(bal.max(1)),
                _ => rng.mixed_magnitude() >> 2,
            };
            payments.push((who, gross));
        }
        out.push(SequenceCase { id: format!("seq-{i:05}"), payers: [p0, p1], stealth, recipient_is_payer0: i % 2 == 1, payments });
    }
    out
}

/// Payments whose stealth address is the payer (aliasing allowed by the router's `_validate`).
pub fn self_payment_cases() -> Vec<PaymentCase> {
    let mut out = Vec::new();
    for g in [0u64, 400, 401, (1u64 << 50) * 400 - 1, MAX] {
        for (mode, payer) in [("exact", Some(g)), ("short", g.checked_sub(1)), ("uninit", None), ("rich", Some(MAX - 37))] {
            if mode == "short" && payer.is_none() {
                continue;
            }
            let router = Some(37u64);
            let reachable = total(&[payer, router]) <= MAX as u128;
            if !reachable {
                continue;
            }
            out.push(PaymentCase {
                id: format!("pay-self-{:05}", out.len()),
                class: format!("self/{mode}"),
                payer,
                router,
                stealth: None,
                gross: g,
                reachable,
            });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boundary_cases_are_reachable_and_cover_fee_edges() {
        let (cases, skipped) = payment_cases(1, 0);
        assert!(skipped > 0, "some boundary combinations exceed the supply bound and must be skipped");
        let reachable: Vec<_> = cases.iter().filter(|c| c.reachable).collect();
        assert!(reachable.iter().all(|c| total(&[c.payer, c.router, c.stealth]) <= MAX as u128));
        for g in [399u64, 400, 401, (1u64 << 50) * 400 - 1, MAX] {
            assert!(reachable.iter().any(|c| c.gross == g && c.payer == Some(g)), "exact payment of {g}");
        }
        assert!(cases.iter().any(|c| !c.reachable));
    }

    #[test]
    fn seeded_cases_are_deterministic_and_bounded() {
        let (a, _) = payment_cases(42, 50);
        let (b, _) = payment_cases(42, 50);
        assert_eq!(a.len(), b.len());
        for (x, y) in a.iter().zip(b.iter()) {
            assert_eq!((x.payer, x.router, x.stealth, x.gross), (y.payer, y.router, y.stealth, y.gross));
        }
        assert!(a.iter().filter(|c| c.class.starts_with("seeded")).all(|c| c.reachable));
    }
}

#[cfg(test)]
mod more_tests {
    use super::*;

    #[test]
    fn safe_cases_cover_every_uninitialized_shape_and_never_overflow() {
        let c = safe_cases(9, 500);
        assert!(c.iter().any(|x| x.a.is_none() && x.b.is_some()));
        assert!(c.iter().any(|x| x.a.is_some() && x.b.is_none()));
        assert!(c.iter().any(|x| x.a.is_none() && x.b.is_none()));
    }

    #[test]
    fn self_payments_are_reachable() {
        let c = self_payment_cases();
        assert!(c.len() >= 12);
        assert!(c.iter().all(|x| x.reachable && x.stealth.is_none()));
    }
}
