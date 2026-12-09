//! GhostPay P13 real-TFHE arithmetic qualification (GP-FHE-FINAL). Not shipped; not a product component.
//!
//! Runs the CT-1 router and ERC-7984 settlement arithmetic with real TFHE ciphertexts (tfhe-rs, pinned to the version
//! of the WASM module GhostPay's client SDK bundles) and checks every decrypted intermediate against an independent
//! plaintext oracle. Inputs enter through the same path an fhEVM user input takes: compact public-key encryption with
//! a ZK proof of encryption bound to metadata, then verify-and-expand. Keys, CRS and metadata are LOCAL and synthetic:
//! this is not Zama's network key, not the Sepolia CRS, not the relayer or KMS, and proves nothing about them.
//!
//! Usage:
//!   ghostpay-tfhe-arith-qual measure <out_dir> [--reps N]
//!   ghostpay-tfhe-arith-qual run <out_dir> [--seed N] [--payments-seeded N] [--safe-seeded N] [--sequences N]
//!                                [--io-proven N] [--io-plain N] [--neg-lists N] [--resume]
//! Output: JSONL checkpoint files per section plus summary.json in <out_dir>. Exit code 0 only when every check passed.

mod cases;
mod feepolicy;
mod fhe_model;
mod oracle;
mod prng;
mod record;

use std::collections::BTreeMap;
use std::time::Instant;

use tfhe::prelude::*;
use tfhe::safe_serialization::{safe_deserialize, safe_serialize};
use tfhe::shortint::parameters::{
    PARAM_KEYSWITCH_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128, PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
};
use tfhe::zk::{CompactPkeCrs, ZkComputeLoad};
use tfhe::{
    set_server_key, ClientKey, CompactPublicKey, Config, ConfigBuilder, FheInt64, FheUint32, FheUint64,
    ProvenCompactCiphertextList, ServerKey,
};

use crate::cases::{PaymentCase, SafeCase, SequenceCase};
use crate::oracle::SafeOp;
use crate::prng::SplitMix64;
use crate::record::{Json, Recorder, Stats};

/// Serialized-size limit for one proven list of one u64 and for one FheUint64 (generous, still bounded).
const SIZE_LIMIT: u64 = 1 << 26;
const CHAIN_ID: u64 = 11_155_111;

struct Keys {
    config: Config,
    ck: ClientKey,
    pk: CompactPublicKey,
    crs: CompactPkeCrs,
}

fn fhevm_config() -> Config {
    ConfigBuilder::default()
        .use_dedicated_compact_public_key_parameters((
            PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
            PARAM_KEYSWITCH_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
        ))
        .build()
}

fn keygen(with_server_key: bool) -> (Keys, Option<ServerKey>, f64) {
    let t = Instant::now();
    let config = fhevm_config();
    let ck = ClientKey::generate(config);
    let pk = CompactPublicKey::new(&ck);
    let sks = with_server_key.then(|| ServerKey::new(&ck));
    let crs = CompactPkeCrs::from_config(config, 64).expect("local CRS");
    (Keys { config, ck, pk, crs }, sks, ms(t))
}

fn ms(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 1000.0 * 10.0).round() / 10.0
}

/// fhEVM-style proof metadata: contract (20) | user (20) | acl (20) | chainId (32, big-endian), all synthetic.
fn metadata(contract: u8, user: u8, chain_id: u64) -> Vec<u8> {
    let mut m = Vec::with_capacity(92);
    m.extend(std::iter::repeat(contract).take(20));
    m.extend(std::iter::repeat(user).take(20));
    m.extend(std::iter::repeat(0xAC).take(20));
    m.extend([0u8; 24]);
    m.extend(chain_id.to_be_bytes());
    m
}

fn prove_u64(keys: &Keys, value: u64, meta: &[u8]) -> ProvenCompactCiphertextList {
    ProvenCompactCiphertextList::builder(&keys.pk)
        .push(value)
        .build_with_proof_packed(&keys.crs, meta, ZkComputeLoad::Proof)
        .expect("build proven list")
}

fn ser<T: serde::Serialize + tfhe::Versionize + tfhe::named::Named>(v: &T) -> Vec<u8> {
    let mut buf = Vec::new();
    safe_serialize(v, &mut buf, SIZE_LIMIT).expect("serialize");
    buf
}

/// The fhEVM input path: deserialize with a size limit, verify the proof against (crs, pk, metadata), expand, read
/// exactly one FheUint64.
fn input_from_bytes(keys: &Keys, bytes: &[u8], meta: &[u8]) -> Result<FheUint64, String> {
    let list: ProvenCompactCiphertextList = safe_deserialize(bytes, SIZE_LIMIT)?;
    if list.len() != 1 {
        return Err(format!("unexpected list length {}", list.len()));
    }
    let exp = list.verify_and_expand(&keys.crs, &keys.pk, meta).map_err(|e| format!("verify: {e}"))?;
    exp.get::<FheUint64>(0).map_err(|e| format!("get: {e}"))?.ok_or_else(|| "missing element".into())
}

fn dec(keys: &Keys, c: &FheUint64) -> u64 {
    c.decrypt(&keys.ck)
}

fn decb(keys: &Keys, c: &tfhe::FheBool) -> bool {
    c.decrypt(&keys.ck)
}

fn enc_opt(keys: &Keys, v: Option<u64>) -> Option<FheUint64> {
    v.map(|x| FheUint64::encrypt(x, &keys.ck))
}

fn opt_json(v: Option<u64>) -> Json {
    match v {
        Some(x) => Json::u(x as u128),
        None => Json::Null,
    }
}

// ----------------------------------------------------------------------------------------------------------------
// measure

fn measure(out: &str, reps: usize) {
    let mut rec = Recorder::open(out, "measure", false);
    let (keys, sks, keygen_ms) = keygen(true);
    set_server_key(sks.unwrap());
    let meta = metadata(0x11, 0x22, CHAIN_ID);
    let mut stats: BTreeMap<&str, Stats> = BTreeMap::new();
    let mut rng = SplitMix64::new(99);
    for i in 0..reps {
        let a = rng.next_u64();
        let b = rng.next_u64();
        let t = Instant::now();
        let ca = FheUint64::encrypt(a, &keys.ck);
        stats.entry("encrypt_client_key").or_default().push(ms(t));
        let cb = FheUint64::encrypt(b, &keys.ck);
        let t = Instant::now();
        let proven = prove_u64(&keys, a, &meta);
        stats.entry("encrypt_and_prove_compact_pk").or_default().push(ms(t));
        let bytes = ser(&proven);
        let t = Instant::now();
        let input = input_from_bytes(&keys, &bytes, &meta).expect("verify");
        stats.entry("deserialize_verify_expand").or_default().push(ms(t));
        let t = Instant::now();
        assert_eq!(dec(&keys, &input), a);
        stats.entry("decrypt").or_default().push(ms(t));
        let t = Instant::now();
        let s = &ca + &cb;
        stats.entry("add").or_default().push(ms(t));
        let t = Instant::now();
        let d = &ca - &cb;
        stats.entry("sub").or_default().push(ms(t));
        let t = Instant::now();
        let g = ca.ge(&cb);
        stats.entry("ge").or_default().push(ms(t));
        let t = Instant::now();
        let sel = g.select(&s, &d);
        stats.entry("select").or_default().push(ms(t));
        let t = Instant::now();
        let q = &ca / 400u64;
        stats.entry("scalar_div_400").or_default().push(ms(t));
        let t = Instant::now();
        let e = cb.eq(0u64);
        stats.entry("scalar_eq").or_default().push(ms(t));
        assert_eq!(dec(&keys, &s), a.wrapping_add(b));
        assert_eq!(dec(&keys, &d), a.wrapping_sub(b));
        assert_eq!(decb(&keys, &g), a >= b);
        assert_eq!(dec(&keys, &sel), if a >= b { a.wrapping_add(b) } else { a.wrapping_sub(b) });
        assert_eq!(dec(&keys, &q), a / 400);
        assert_eq!(decb(&keys, &e), b == 0);
        if i == 0 {
            let mut sizes = Vec::new();
            sizes.push(("proven_list_one_u64_bytes", Json::u(bytes.len() as u128)));
            sizes.push(("fhe_uint64_bytes", Json::u(ser(&ca).len() as u128)));
            sizes.push(("compact_public_key_bytes", Json::u(ser(&keys.pk).len() as u128)));
            sizes.push(("crs_64bit_bytes", Json::u(ser(&keys.crs).len() as u128)));
            rec.line(Json::obj(vec![("section", Json::s("sizes")), ("sizes", Json::obj(sizes))]));
        }
    }
    let mut fields = vec![("section", Json::s("latency")), ("reps", Json::u(reps as u128)), ("keygen_ms", Json::f(keygen_ms))];
    let st: Vec<(&str, Json)> = stats.iter().map(|(k, v)| (*k, v.json())).collect();
    fields.push(("ops_ms", Json::obj(st)));
    rec.line(Json::obj(fields));
    let _ = keys.config;
    eprintln!("measure done: {out}");
}

// ----------------------------------------------------------------------------------------------------------------
// run

struct Opts {
    out: String,
    seed: u64,
    payments_seeded: usize,
    safe_seeded: usize,
    sequences: usize,
    io_proven: usize,
    io_plain: usize,
    neg_lists: usize,
    /// Cap on cases per section (smoke runs); 0 = no cap. Recorded in the summary when used.
    limit: usize,
    resume: bool,
}

fn parse_opts(args: &[String]) -> Opts {
    let mut o = Opts {
        out: args.first().cloned().expect("out dir"),
        seed: 20_261_209,
        payments_seeded: 200,
        safe_seeded: 60,
        sequences: 20,
        io_proven: 1000,
        io_plain: 1000,
        neg_lists: 40,
        limit: 0,
        resume: false,
    };
    let mut i = 1;
    while i < args.len() {
        let next = || args.get(i + 1).expect("flag value").parse::<u64>().expect("integer flag value");
        match args[i].as_str() {
            "--seed" => o.seed = next(),
            "--payments-seeded" => o.payments_seeded = next() as usize,
            "--safe-seeded" => o.safe_seeded = next() as usize,
            "--sequences" => o.sequences = next() as usize,
            "--io-proven" => o.io_proven = next() as usize,
            "--io-plain" => o.io_plain = next() as usize,
            "--neg-lists" => o.neg_lists = next() as usize,
            "--limit" => o.limit = next() as usize,
            "--resume" => {
                o.resume = true;
                i += 1;
                continue;
            }
            other => panic!("unknown flag {other}"),
        }
        i += 2;
    }
    o
}

struct PaymentResult {
    line: Json,
    pass: bool,
    verified: u64,
    observed: [u128; 10],
    ms: f64,
    wrapped: bool,
}

/// One payment: inputs via the proven-input path, router arithmetic on real ciphertexts, every intermediate decrypted
/// and compared with the oracle; conservation checked on decrypted values.
fn run_payment(keys: &Keys, c: &PaymentCase, meta: &[u8]) -> PaymentResult {
    let t = Instant::now();
    let proven = prove_u64(keys, c.gross, meta);
    let gross = input_from_bytes(keys, &ser(&proven), meta).expect("own input must verify");
    let payer = enc_opt(keys, c.payer);
    let router = enc_opt(keys, c.router);
    let stealth = enc_opt(keys, c.stealth);
    let out = fhe_model::router_payment(&payer, &router, &stealth, &gross);
    let fhe_ops = 12u64;
    let o = oracle::payment(c.payer.map(u128::from), c.router.map(u128::from), c.stealth.map(u128::from), c.gross as u128);
    let observed = [
        ("pull_ok", decb(keys, &out.pull.success) as u128, o.pull_ok as u128),
        ("payer_after", dec(keys, &out.pull.from_after) as u128, o.payer_after),
        ("moved", dec(keys, &out.pull.transferred) as u128, o.moved),
        ("router_after_pull", dec(keys, &out.pull.to_after) as u128, o.router_after_pull),
        ("fee", dec(keys, &out.fee) as u128, o.fee),
        ("net", dec(keys, &out.net) as u128, o.net),
        ("push_ok", decb(keys, &out.push.success) as u128, o.push_ok as u128),
        ("router_after_push", dec(keys, &out.push.from_after) as u128, o.router_after_push),
        ("delivered", dec(keys, &out.push.transferred) as u128, o.delivered),
        // Unchecked ERC-7984 credit: real TFHE wraps mod 2^64 exactly like the EVM mock; only reachable states
        // (supply bound held) are expected to fit.
        ("stealth_after", dec(keys, &out.push.to_after) as u128, o.stealth_after % (1u128 << 64)),
    ];
    let mut mismatches = Vec::new();
    let mut obs_fields = Vec::new();
    let mut exp_fields = Vec::new();
    for (name, ob, ex) in observed.iter() {
        if ob != ex {
            mismatches.push(format!("{name}: observed {ob} expected {ex}"));
        }
        obs_fields.push((*name, Json::u(*ob)));
        exp_fields.push((*name, Json::u(*ex)));
    }
    // Conservation on decrypted values: fee + net == moved; payer + router + stealth unchanged in total.
    let ob = |i: usize| observed[i].1;
    if ob(4) + ob(5) != ob(2) {
        mismatches.push("conservation: fee + net != moved".into());
    }
    let before = c.payer.unwrap_or(0) as u128 + c.router.unwrap_or(0) as u128 + c.stealth.unwrap_or(0) as u128;
    let after = ob(1) + ob(7) + ob(9);
    let wrapped = o.stealth_after > oracle::U64_MAX;
    if c.reachable && before != after {
        mismatches.push(format!("conservation: total before {before} after {after}"));
    }
    if c.reachable && wrapped {
        mismatches.push("reachable case wrapped".into());
    }
    let pass = mismatches.is_empty();
    let elapsed = ms(t);
    let line = Json::obj(vec![
        ("id", Json::s(&c.id)),
        ("class", Json::s(&c.class)),
        ("reachable", Json::b(c.reachable)),
        ("inputs", Json::obj(vec![
            ("payer", opt_json(c.payer)),
            ("router", opt_json(c.router)),
            ("stealth", opt_json(c.stealth)),
            ("gross", Json::u(c.gross as u128)),
        ])),
        ("observed", Json::obj(obs_fields)),
        ("expected", Json::obj(exp_fields)),
        ("stealth_credit_wrapped", Json::b(wrapped)),
        ("verified_values", Json::u(observed.len() as u128)),
        ("fhe_ops", Json::u(fhe_ops as u128)),
        ("pass", Json::b(pass)),
        ("mismatches", Json::arr(mismatches.iter().map(|m| Json::s(m)).collect())),
        ("ms", Json::f(elapsed)),
    ]);
    let mut row = [0u128; 10];
    for (i, (_, ob, _)) in observed.iter().enumerate() {
        row[i] = *ob;
    }
    PaymentResult { line, pass, verified: observed.len() as u64, observed: row, ms: elapsed, wrapped }
}

fn run_safe(keys: &Keys, c: &SafeCase) -> (Vec<Json>, Vec<bool>) {
    let mut lines = Vec::new();
    let mut passes = Vec::new();
    let a = enc_opt(keys, c.a);
    let b = FheUint64::encrypt(c.b, &keys.ck);
    for op in SafeOp::ALL {
        let t = Instant::now();
        // Uninitialized `old` only exists for tryIncrease/tryDecrease in GhostPay flows.
        if c.a.is_none() && !matches!(op, SafeOp::TryIncrease | SafeOp::TryDecrease) {
            continue;
        }
        let (succ, val): (Option<bool>, u64) = match op {
            SafeOp::TryIncrease => {
                let (s, v) = fhe_model::try_increase(&a, &b);
                (Some(decb(keys, &s)), dec(keys, &v))
            }
            SafeOp::TryDecrease => {
                let (s, v) = fhe_model::try_decrease(&a, &b);
                (Some(decb(keys, &s)), dec(keys, &v))
            }
            SafeOp::TryAdd => {
                let (s, v) = fhe_model::try_add(a.as_ref().unwrap(), &b);
                (Some(decb(keys, &s)), dec(keys, &v))
            }
            SafeOp::TrySub => {
                let (s, v) = fhe_model::try_sub(a.as_ref().unwrap(), &b);
                (Some(decb(keys, &s)), dec(keys, &v))
            }
            SafeOp::SaturatingAdd => (None, dec(keys, &fhe_model::saturating_add(a.as_ref().unwrap(), &b))),
            SafeOp::SaturatingSub => (None, dec(keys, &fhe_model::saturating_sub(a.as_ref().unwrap(), &b))),
        };
        let exp = match (op, c.a) {
            // Uninitialized old: tryIncrease returns (true, delta); tryDecrease returns (delta == 0, 0).
            (SafeOp::TryIncrease, None) => oracle::SafeMathExpectation { success: Some(true), value: c.b as u128 },
            (SafeOp::TryDecrease, None) => oracle::SafeMathExpectation { success: Some(c.b == 0), value: 0 },
            (_, Some(av)) => oracle::safe_math(op, av as u128, c.b as u128),
            _ => unreachable!(),
        };
        let pass = succ == exp.success && val as u128 == exp.value;
        passes.push(pass);
        lines.push(Json::obj(vec![
            ("id", Json::s(&format!("{}-{}", c.id, op.name()))),
            ("class", Json::s(&c.class)),
            ("op", Json::s(op.name())),
            ("a", opt_json(c.a)),
            ("b", Json::u(c.b as u128)),
            ("observed_success", succ.map(Json::b).unwrap_or(Json::Null)),
            ("observed_value", Json::u(val as u128)),
            ("expected_success", exp.success.map(Json::b).unwrap_or(Json::Null)),
            ("expected_value", Json::u(exp.value)),
            ("pass", Json::b(pass)),
            ("ms", Json::f(ms(t))),
        ]));
    }
    (lines, passes)
}

/// Several payments by two payers into one router, then a fee flush; checks the per-step oracle and, at the end,
/// that the router held exactly the sum of the fees and that the flush moved all of it.
fn run_sequence(keys: &Keys, c: &SequenceCase, meta: &[u8]) -> (Json, bool, u64) {
    let t = Instant::now();
    let mut payers = [Some(FheUint64::encrypt(c.payers[0], &keys.ck)), Some(FheUint64::encrypt(c.payers[1], &keys.ck))];
    let mut plain_payers = [Some(c.payers[0] as u128), Some(c.payers[1] as u128)];
    let mut router: Option<FheUint64> = None;
    let mut plain_router: Option<u128> = None;
    let mut stealth = enc_opt(keys, c.stealth);
    let mut plain_stealth = c.stealth.map(u128::from);
    let mut fee_sum: u128 = 0;
    let mut mismatches = Vec::new();
    let mut verified = 0u64;
    let before: u128 = c.payers.iter().map(|&x| x as u128).sum::<u128>() + c.stealth.unwrap_or(0) as u128;
    for (step, &(who, gross)) in c.payments.iter().enumerate() {
        let g = input_from_bytes(keys, &ser(&prove_u64(keys, gross, meta)), meta).expect("own input");
        let out = fhe_model::router_payment(&payers[who], &router, &stealth, &g);
        let o = oracle::payment(plain_payers[who], plain_router, plain_stealth, gross as u128);
        let checks = [
            ("payer_after", dec(keys, &out.pull.from_after) as u128, o.payer_after),
            ("fee", dec(keys, &out.fee) as u128, o.fee),
            ("router_after_push", dec(keys, &out.push.from_after) as u128, o.router_after_push),
            ("stealth_after", dec(keys, &out.push.to_after) as u128, o.stealth_after),
        ];
        for (name, ob, ex) in checks {
            verified += 1;
            if ob != ex {
                mismatches.push(format!("step {step} {name}: observed {ob} expected {ex}"));
            }
        }
        fee_sum += o.fee;
        payers[who] = Some(out.pull.from_after);
        router = Some(out.push.from_after);
        stealth = Some(out.push.to_after);
        plain_payers[who] = Some(o.payer_after);
        plain_router = Some(o.router_after_push);
        plain_stealth = Some(o.stealth_after);
    }
    let router_val = router.as_ref().map(|r| dec(keys, r) as u128).unwrap_or(0);
    verified += 1;
    if router_val != fee_sum {
        mismatches.push(format!("router balance {router_val} != fee sum {fee_sum}"));
    }
    let fl = fhe_model::router_flush(&router, &None);
    let f = oracle::flush(plain_router, None);
    let flush_checks = [
        ("flush_router_after", dec(keys, &fl.from_after) as u128, f.router_after),
        ("flush_sent", dec(keys, &fl.transferred) as u128, f.sent),
        ("flush_recipient_after", dec(keys, &fl.to_after) as u128, f.recipient_after),
    ];
    for (name, ob, ex) in flush_checks {
        verified += 1;
        if ob != ex {
            mismatches.push(format!("{name}: observed {ob} expected {ex}"));
        }
    }
    let after = plain_payers.iter().map(|p| p.unwrap_or(0)).sum::<u128>() + plain_stealth.unwrap_or(0) + f.recipient_after;
    if after != before {
        mismatches.push(format!("conservation over sequence: before {before} after {after}"));
    }
    let pass = mismatches.is_empty();
    let line = Json::obj(vec![
        ("id", Json::s(&c.id)),
        ("payments", Json::u(c.payments.len() as u128)),
        ("fee_sum", Json::u(fee_sum)),
        ("verified_values", Json::u(verified as u128)),
        ("pass", Json::b(pass)),
        ("mismatches", Json::arr(mismatches.iter().map(|m| Json::s(m)).collect())),
        ("ms", Json::f(ms(t))),
    ]);
    (line, pass, verified)
}

#[derive(Default)]
struct Tally {
    pass: u64,
    fail: u64,
}

impl Tally {
    fn add(&mut self, ok: bool) {
        if ok {
            self.pass += 1
        } else {
            self.fail += 1
        }
    }
    fn json(&self) -> Json {
        Json::obj(vec![("pass", Json::u(self.pass as u128)), ("fail", Json::u(self.fail as u128))])
    }
}

/// Negative and boundary checks of the cryptographic input path. Expected outcomes are fixed in advance; anything
/// else is a failure, except where an outcome is classified as informative (documented behaviour, not a defect).
fn run_negatives(keys: &Keys, other: &Keys, n_lists: usize, seed: u64, rec: &mut Recorder) -> BTreeMap<String, Tally> {
    let mut tallies: BTreeMap<String, Tally> = BTreeMap::new();
    let mut info: BTreeMap<String, u64> = BTreeMap::new();
    let mut rng = SplitMix64::new(seed ^ 0xBAD_C0DE);
    let meta = metadata(0x11, 0x22, CHAIN_ID);
    let log = |rec: &mut Recorder, kind: &str, id: String, ok: bool, detail: String, tallies: &mut BTreeMap<String, Tally>| {
        tallies.entry(kind.to_string()).or_default().add(ok);
        rec.line(Json::obj(vec![
            ("id", Json::s(&id)),
            ("kind", Json::s(kind)),
            ("pass", Json::b(ok)),
            ("detail", Json::s(&detail)),
        ]));
    };
    for i in 0..n_lists {
        let value = if i < cases::BOUNDARY_GROSS.len() { cases::BOUNDARY_GROSS[i] } else { rng.next_u64() };
        let proven = prove_u64(keys, value, &meta);
        let bytes = ser(&proven);
        // Control: the untampered input verifies and decrypts.
        let ok = input_from_bytes(keys, &bytes, &meta).map(|c| dec(keys, &c) == value).unwrap_or(false);
        log(rec, "control/untampered-verifies", format!("neg-{i}-control"), ok, String::new(), &mut tallies);
        // Same input submitted twice under the same metadata: accepted twice (no replay protection at this layer).
        let again = input_from_bytes(keys, &bytes, &meta).is_ok();
        *info.entry("replay_same_metadata_accepted".into()).or_default() += again as u64;
        log(rec, "info/replay-same-metadata", format!("neg-{i}-replay"), again, "accepted again: replay must be stopped above the crypto layer".into(), &mut tallies);
        // Metadata substitution: contract, user, acl byte, chain id, truncation, extension.
        let mut variants: Vec<(&str, Vec<u8>)> = vec![
            ("contract", metadata(0x12, 0x22, CHAIN_ID)),
            ("user", metadata(0x11, 0x23, CHAIN_ID)),
            ("chain", metadata(0x11, 0x22, 31_337)),
            ("truncated", meta[..meta.len() - 1].to_vec()),
        ];
        let mut ext = meta.clone();
        ext.push(0);
        variants.push(("extended", ext));
        let mut acl = meta.clone();
        acl[45] ^= 0x01;
        variants.push(("acl-bitflip", acl));
        for (name, m) in variants {
            let rejected = input_from_bytes(keys, &bytes, &m).is_err();
            log(rec, &format!("reject/metadata-{name}"), format!("neg-{i}-meta-{name}"), rejected, String::new(), &mut tallies);
        }
        // Wrong public key and wrong CRS.
        let rej_pk = {
            let list: ProvenCompactCiphertextList = safe_deserialize(bytes.as_slice(), SIZE_LIMIT).unwrap();
            list.verify_and_expand(&keys.crs, &other.pk, &meta).is_err()
        };
        log(rec, "reject/wrong-public-key", format!("neg-{i}-pk"), rej_pk, String::new(), &mut tallies);
        let rej_crs = {
            let list: ProvenCompactCiphertextList = safe_deserialize(bytes.as_slice(), SIZE_LIMIT).unwrap();
            list.verify_and_expand(&other.crs, &keys.pk, &meta).is_err()
        };
        log(rec, "reject/wrong-crs", format!("neg-{i}-crs"), rej_crs, String::new(), &mut tallies);
        // Type confusion on expand.
        let list: ProvenCompactCiphertextList = safe_deserialize(bytes.as_slice(), SIZE_LIMIT).unwrap();
        let exp = list.verify_and_expand(&keys.crs, &keys.pk, &meta).unwrap();
        log(rec, "reject/type-uint32", format!("neg-{i}-u32"), exp.get::<FheUint32>(0).is_err(), String::new(), &mut tallies);
        log(rec, "reject/type-int64", format!("neg-{i}-i64"), exp.get::<FheInt64>(0).is_err(), String::new(), &mut tallies);
        // Size limit below the object size.
        let small = safe_deserialize::<ProvenCompactCiphertextList>(bytes.as_slice(), (bytes.len() as u64) / 2).is_err();
        log(rec, "reject/size-limit", format!("neg-{i}-limit"), small, String::new(), &mut tallies);
        // Byte-level tampering of the serialized proven list: 10 random single-bit flips plus suffix/truncation.
        let mut tampered: Vec<(String, Vec<u8>)> = Vec::new();
        for k in 0..10 {
            let mut b = bytes.clone();
            let pos = rng.below(b.len() as u64) as usize;
            b[pos] ^= 1 << rng.below(8);
            tampered.push((format!("bitflip-{k}@{pos}"), b));
        }
        let mut suf = bytes.clone();
        suf.push(0);
        tampered.push(("suffix-zero-byte".into(), suf));
        let mut suf2 = bytes.clone();
        suf2.extend((0..8).map(|_| rng.below(256) as u8));
        tampered.push(("suffix-8-random".into(), suf2));
        tampered.push(("truncate-1".into(), bytes[..bytes.len() - 1].to_vec()));
        for (name, b) in tampered {
            // Outcomes: rejected (expected); accepted with the original value (non-canonical encoding accepted:
            // informative, value-preserving); accepted with a different value (CRITICAL: a tampered input passed
            // proof verification).
            let outcome = match input_from_bytes(keys, &b, &meta) {
                Err(_) => "rejected",
                Ok(c) if dec(keys, &c) == value => "accepted-same-value",
                Ok(_) => "accepted-different-value",
            };
            *info.entry(format!("tamper_{outcome}")).or_default() += 1;
            let ok = outcome != "accepted-different-value";
            let kind = if name.starts_with("bitflip") { "tamper/bitflip" } else { "tamper/framing" };
            log(rec, kind, format!("neg-{i}-{name}"), ok, outcome.into(), &mut tallies);
        }
        // Key substitution: a ciphertext under one key decrypted with another key does not yield the value.
        for k in 0..5 {
            let v = rng.next_u64();
            let c = FheUint64::encrypt(v, &keys.ck);
            let wrong: u64 = c.decrypt(&other.ck);
            log(rec, "reject/key-substitution-decrypt", format!("neg-{i}-keysub-{k}"), wrong != v, String::new(), &mut tallies);
        }
        // Ciphertext malleability: a bit flip inside a serialized FheUint64 (no proof, no integrity).
        let v = rng.next_u64();
        let cbytes = ser(&FheUint64::encrypt(v, &keys.ck));
        let mut fb = cbytes.clone();
        let pos = cbytes.len() / 2 + rng.below((cbytes.len() / 4) as u64) as usize;
        fb[pos] ^= 0x80;
        let outcome = match safe_deserialize::<FheUint64>(fb.as_slice(), SIZE_LIMIT) {
            Err(_) => "rejected",
            Ok(c) if dec(keys, &c) == v => "decrypts-unchanged",
            Ok(_) => "decrypts-changed-silently",
        };
        *info.entry(format!("ciphertext_flip_{outcome}")).or_default() += 1;
        log(rec, "info/ciphertext-malleability", format!("neg-{i}-ctflip"), true, outcome.into(), &mut tallies);
    }
    rec.line(Json::obj(vec![
        ("section", Json::s("negatives-info")),
        ("counts", Json::obj(info.iter().map(|(k, v)| (k.as_str(), Json::u(*v as u128))).collect::<Vec<_>>())),
    ]));
    tallies
}

/// Mutation controls: plaintext mutants of the settlement rules must disagree with at least one real-TFHE
/// observation recorded in this run; a mutant that agrees everywhere would mean the campaign cannot detect that defect.
fn mutation_controls(rows: &[(PaymentCase, [u128; 10])]) -> Vec<(String, u64, bool)> {
    type Mutant = fn(&PaymentCase) -> [u128; 10];
    fn base(c: &PaymentCase, divisor: u128, pull_ge: bool, guard: bool, fee_on_gross: bool) -> [u128; 10] {
        let payer = c.payer.unwrap_or(0) as u128;
        let router = c.router.unwrap_or(0) as u128;
        let stealth = c.stealth.unwrap_or(0) as u128;
        let g = c.gross as u128;
        let m = 1u128 << 64;
        let ok = if !guard { true } else if pull_ge { payer >= g } else { payer > g };
        let moved = if ok { g } else { 0 };
        let payer_after = (payer + m - moved) % m;
        let rap = (router + moved) % m;
        let fee = if fee_on_gross { g / divisor } else { moved / divisor };
        let net = (moved + m - fee) % m;
        let push = rap >= net;
        let delivered = if push { net } else { 0 };
        [ok as u128, payer_after, moved, rap, fee, net, push as u128, (rap + m - delivered) % m, delivered, (stealth + delivered) % m]
    }
    let mutants: Vec<(&str, Mutant)> = vec![
        ("fee-divisor-399", |c| base(c, 399, true, true, false)),
        ("fee-divisor-401", |c| base(c, 401, true, true, false)),
        ("fee-divisor-10000", |c| base(c, 10_000, true, true, false)),
        ("balance-check-strict-gt", |c| base(c, 400, false, true, false)),
        ("balance-check-missing", |c| base(c, 400, true, false, false)),
        ("fee-on-gross-not-moved", |c| base(c, 400, true, true, true)),
    ];
    // Control: the unmutated rule must agree with every observation (otherwise the comparator itself is wrong).
    let mut out = Vec::new();
    let control_disagreements = rows.iter().filter(|(c, obs)| base(c, 400, true, true, false) != *obs).count() as u64;
    out.push(("control-unmutated".to_string(), control_disagreements, control_disagreements == 0));
    for (name, f) in mutants {
        let kills = rows.iter().filter(|(c, obs)| f(c) != *obs).count() as u64;
        out.push((name.to_string(), kills, kills > 0));
    }
    out
}

fn run(o: Opts) -> bool {
    let mut summary = Vec::new();
    let t0 = Instant::now();
    let (keys, sks, keygen_ms) = keygen(true);
    set_server_key(sks.unwrap());
    let (other, _, _) = keygen(false);
    let meta = metadata(0x11, 0x22, CHAIN_ID);
    let mut all_ok = true;

    // Payments.
    let cap = |n: usize| if o.limit == 0 { n } else { n.min(o.limit) };
    let (mut pcases, skipped) = cases::payment_cases(o.seed, o.payments_seeded);
    if o.limit > 0 {
        // Keep boundary, unreachable and seeded classes all represented in a smoke run.
        let mut picked: Vec<PaymentCase> = Vec::new();
        for prefix in ["pay-b-", "pay-u-", "pay-s-"] {
            picked.extend(pcases.iter().filter(|c| c.id.starts_with(prefix)).take(cap(usize::MAX)).cloned());
        }
        pcases = picked;
    }
    let mut rec = Recorder::open(&o.out, "payments", o.resume);
    let mut tally = Tally::default();
    let mut verified_values = 0u64;
    let mut fhe_ops = 0u64;
    let mut stats = Stats::default();
    let mut wrapped_unreachable = 0u64;
    let mut rows: Vec<(PaymentCase, [u128; 10])> = Vec::new();
    for c in &pcases {
        if let Some(prev) = rec.done.get(&c.id) {
            tally.add(prev.pass);
            continue;
        }
        let r = run_payment(&keys, c, &meta);
        rows.push((c.clone(), r.observed));
        stats.push(r.ms);
        wrapped_unreachable += r.wrapped as u64;
        verified_values += r.verified;
        fhe_ops += 12;
        tally.add(r.pass);
        rec.line(r.line);
    }
    all_ok &= tally.fail == 0;
    summary.push(("payments", Json::obj(vec![
        ("cases", Json::u(pcases.len() as u128)),
        ("boundary_combinations_skipped_as_unreachable", Json::u(skipped as u128)),
        ("result", tally.json()),
        ("verified_values_this_process", Json::u(verified_values as u128)),
        ("fhe_ops_this_process", Json::u(fhe_ops as u128)),
        ("unreachable_cases_with_wrapped_credit", Json::u(wrapped_unreachable as u128)),
        ("ms_per_case", stats.json()),
    ])));

    // Mutation controls over this process's payment observations.
    let mc = mutation_controls(&rows);
    let mc_ok = mc.iter().all(|(_, _, ok)| *ok);
    all_ok &= mc_ok || rows.is_empty();
    summary.push(("mutation_controls", Json::obj(vec![
        ("rows", Json::u(rows.len() as u128)),
        ("all_killed_and_control_clean", Json::b(mc_ok)),
        ("mutants", Json::arr(mc.iter().map(|(n, k, ok)| Json::obj(vec![
            ("name", Json::s(n)), ("disagreements", Json::u(*k as u128)), ("ok", Json::b(*ok))])).collect())),
    ])));

    // FHESafeMath.
    let mut scases = cases::safe_cases(o.seed, o.safe_seeded);
    scases.truncate(cap(scases.len()));
    let mut rec = Recorder::open(&o.out, "safemath", o.resume);
    let mut tally = Tally::default();
    for c in &scases {
        if rec.done.keys().any(|k| k.starts_with(&format!("{}-", c.id))) {
            for (k, v) in rec.done.iter() {
                if k.starts_with(&format!("{}-", c.id)) {
                    tally.add(v.pass);
                }
            }
            continue;
        }
        let (lines, passes) = run_safe(&keys, c);
        for (l, p) in lines.into_iter().zip(passes) {
            tally.add(p);
            rec.line(l);
        }
    }
    all_ok &= tally.fail == 0;
    summary.push(("safemath", Json::obj(vec![("pairs", Json::u(scases.len() as u128)), ("result", tally.json())])));

    // Sequences.
    let mut qcases = cases::sequence_cases(o.seed, o.sequences, 4);
    qcases.truncate(cap(qcases.len()));
    let mut rec = Recorder::open(&o.out, "sequences", o.resume);
    let mut tally = Tally::default();
    let mut seq_values = 0u64;
    for c in &qcases {
        if let Some(prev) = rec.done.get(&c.id) {
            tally.add(prev.pass);
            continue;
        }
        let (line, pass, vv) = run_sequence(&keys, c, &meta);
        seq_values += vv;
        tally.add(pass);
        rec.line(line);
    }
    all_ok &= tally.fail == 0;
    summary.push(("sequences", Json::obj(vec![
        ("cases", Json::u(qcases.len() as u128)),
        ("payments_per_sequence", Json::u(4)),
        ("result", tally.json()),
        ("verified_values_this_process", Json::u(seq_values as u128)),
    ])));

    // Encrypt/decrypt cycles: proven compact-PK inputs (fhEVM path) and client-key ciphertexts.
    let mut rec = Recorder::open(&o.out, "io", o.resume);
    let mut tp = Tally::default();
    let mut tc = Tally::default();
    let mut rng = SplitMix64::new(o.seed ^ 0x10_10);
    let mut proven_stats = Stats::default();
    for i in 0..o.io_proven {
        let v = if i < cases::BOUNDARY_GROSS.len() { cases::BOUNDARY_GROSS[i] } else { rng.mixed_magnitude() };
        let id = format!("io-proven-{i:05}");
        if let Some(prev) = rec.done.get(&id) {
            tp.add(prev.pass);
            continue;
        }
        let t = Instant::now();
        let ok = input_from_bytes(&keys, &ser(&prove_u64(&keys, v, &meta)), &meta).map(|c| dec(&keys, &c) == v).unwrap_or(false);
        let el = ms(t);
        proven_stats.push(el);
        tp.add(ok);
        rec.line(Json::obj(vec![("id", Json::s(&id)), ("value", Json::u(v as u128)), ("pass", Json::b(ok)), ("ms", Json::f(el))]));
    }
    for i in 0..o.io_plain {
        let v = rng.mixed_magnitude();
        let id = format!("io-ck-{i:05}");
        if let Some(prev) = rec.done.get(&id) {
            tc.add(prev.pass);
            continue;
        }
        let c = FheUint64::encrypt(v, &keys.ck);
        let back: FheUint64 = safe_deserialize(ser(&c).as_slice(), SIZE_LIMIT).expect("roundtrip");
        let ok = dec(&keys, &back) == v;
        tc.add(ok);
        rec.line(Json::obj(vec![("id", Json::s(&id)), ("value", Json::u(v as u128)), ("pass", Json::b(ok))]));
    }
    all_ok &= tp.fail == 0 && tc.fail == 0;
    summary.push(("io_cycles", Json::obj(vec![
        ("proven_compact_pk", tp.json()),
        ("proven_ms", proven_stats.json()),
        ("client_key_serialize_roundtrip", tc.json()),
    ])));

    // Negatives (not resumable: cheap relative to payments; rerun overwrites).
    let mut rec = Recorder::open(&o.out, "negatives", false);
    let tallies = run_negatives(&keys, &other, o.neg_lists, o.seed, &mut rec);
    let neg_fail: u64 = tallies.values().map(|t| t.fail).sum();
    all_ok &= neg_fail == 0;
    summary.push(("negatives", Json::obj(tallies.iter().map(|(k, v)| (k.as_str(), v.json())).collect::<Vec<_>>())));

    let mut head = vec![
        ("schema", Json::s("ghostpay.p13.tfhe-arith.summary.v1")),
        ("tfhe_crate", Json::s("tfhe =1.5.3 (features integer, zk-pok); tfhe-zk-pok =0.8.0")),
        ("parameters", Json::s("PARAM_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128 compute; PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128 + PARAM_KEYSWITCH_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128 inputs; local CRS for 64 bits")),
        ("keys", Json::s("local, synthetic, generated in-process, never written to disk")),
        ("seed", Json::u(o.seed as u128)),
        ("keygen_ms", Json::f(keygen_ms)),
        ("wall_ms_this_process", Json::f(ms(t0))),
        ("resumed", Json::b(o.resume)),
        ("limit_per_section", Json::u(o.limit as u128)),
        ("all_passed", Json::b(all_ok)),
    ];
    head.extend(summary);
    let mut rec = Recorder::open(&o.out, "summary", false);
    rec.line(Json::obj(head));
    all_ok
}

/// Owner fee-policy design evidence (see feepolicy.rs). Not a CT-1 qualification: CT-1 uses a fixed 25 bps.
fn run_feepolicy(out: &str, seed: u64, seeded: usize, encrypted_rate_cases: usize) -> bool {
    let (keys, sks, _) = keygen(true);
    set_server_key(sks.unwrap());
    let mut rec = Recorder::open(out, "feepolicy", false);
    let mut all_ok = true;
    let mut tally = Tally::default();
    let mut naive_wrong = 0u64;
    let mut stats = Stats::default();
    for c in feepolicy::cases(seed, seeded) {
        let o = feepolicy::run_case(&keys.ck, &c);
        let exp = feepolicy::oracle_fee(c.t, c.r);
        let mut mism = Vec::new();
        if o.split_fee as u128 != exp {
            mism.push(format!("split fee {} != {}", o.split_fee, exp));
        }
        if o.rp_credit as u128 + o.split_fee as u128 != o.rp_debit as u128 {
            mism.push("recipient-paid: credit + fee != debit".to_string());
        }
        let sp_exp_total = c.t as u128 + exp;
        let sp_fits = sp_exp_total <= u64::MAX as u128;
        if o.sp_total_ok != sp_fits || (sp_fits && o.sp_total as u128 != sp_exp_total) || (!sp_fits && o.sp_total != 0) {
            mism.push(format!("sender-paid total ok={} total={} expected fits={} total={}", o.sp_total_ok, o.sp_total, sp_fits, sp_exp_total));
        }
        // The naive form must match the wrapping model exactly (it is wrong by design once t * r overflows).
        let naive_model = ((c.t as u128 * c.r as u128) % (1u128 << 64)) / feepolicy::PPM as u128;
        if o.naive_fee as u128 != naive_model {
            mism.push(format!("naive fee {} != wrap model {}", o.naive_fee, naive_model));
        }
        if o.naive_fee as u128 != exp {
            naive_wrong += 1;
        }
        let pass = mism.is_empty();
        tally.add(pass);
        all_ok &= pass;
        stats.push(o.ms);
        rec.line(Json::obj(vec![
            ("id", Json::s(&c.id)),
            ("t", Json::u(c.t as u128)),
            ("rate_ppm", Json::u(c.r as u128)),
            ("oracle_fee", Json::u(exp)),
            ("split_fee", Json::u(o.split_fee as u128)),
            ("naive_fee", Json::u(o.naive_fee as u128)),
            ("naive_overflows", Json::b(o.naive_overflows_in_plaintext)),
            ("recipient_paid_credit", Json::u(o.rp_credit as u128)),
            ("sender_paid_total_ok", Json::b(o.sp_total_ok)),
            ("sender_paid_total", Json::u(o.sp_total as u128)),
            ("pass", Json::b(pass)),
            ("mismatches", Json::arr(mism.iter().map(|m| Json::s(m)).collect())),
            ("ms", Json::f(o.ms)),
        ]));
    }
    let mut enc_stats = Stats::default();
    let mut enc_tally = Tally::default();
    let mut rng = SplitMix64::new(seed ^ 0xE4C);
    for i in 0..encrypted_rate_cases {
        let t = if i == 0 { u64::MAX } else { rng.mixed_magnitude() };
        let r = feepolicy::RATE_MIN + rng.below(feepolicy::RATE_MAX - feepolicy::RATE_MIN + 1);
        let t0 = Instant::now();
        let ct = FheUint64::encrypt(t, &keys.ck);
        let cr = FheUint64::encrypt(r, &keys.ck);
        let fee: u64 = feepolicy::fee_split_encrypted(&ct, &cr).decrypt(&keys.ck);
        let el = ms(t0);
        enc_stats.push(el);
        let pass = fee as u128 == feepolicy::oracle_fee(t, r);
        enc_tally.add(pass);
        all_ok &= pass;
        rec.line(Json::obj(vec![
            ("id", Json::s(&format!("fee-enc-{i:03}"))),
            ("t", Json::u(t as u128)),
            ("rate_ppm", Json::u(r as u128)),
            ("split_fee_encrypted_rate", Json::u(fee as u128)),
            ("pass", Json::b(pass)),
            ("ms", Json::f(el)),
        ]));
    }
    rec.line(Json::obj(vec![
        ("section", Json::s("feepolicy-summary")),
        ("scalar_rate", tally.json()),
        ("scalar_rate_ms", stats.json()),
        ("naive_formula_wrong_cases", Json::u(naive_wrong as u128)),
        ("encrypted_rate", enc_tally.json()),
        ("encrypted_rate_ms", enc_stats.json()),
        ("all_passed", Json::b(all_ok)),
    ]));
    all_ok
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("measure") => {
            let reps = args.iter().position(|a| a == "--reps").map(|i| args[i + 1].parse().unwrap()).unwrap_or(10);
            measure(args.get(1).expect("out dir"), reps);
        }
        Some("feepolicy") => {
            let get = |flag: &str, d: usize| args.iter().position(|a| a == flag).map(|i| args[i + 1].parse().unwrap()).unwrap_or(d);
            let ok = run_feepolicy(args.get(1).expect("out dir"), get("--seed", 20_261_209) as u64, get("--seeded", 40), get("--encrypted-rate", 5));
            std::process::exit(if ok { 0 } else { 2 });
        }
        Some("run") => {
            let ok = run(parse_opts(&args[1..]));
            std::process::exit(if ok { 0 } else { 2 });
        }
        _ => {
            eprintln!("usage: ghostpay-tfhe-arith-qual (measure <out> [--reps N] | run <out> [flags])");
            std::process::exit(64);
        }
    }
}
