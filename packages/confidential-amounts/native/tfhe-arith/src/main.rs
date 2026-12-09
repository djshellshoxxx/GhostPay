//! GhostPay P13 real-TFHE arithmetic qualification (GP-FHE-FINAL, harness v2). Not shipped; not a product component.
//!
//! Runs the CT-1 router and ERC-7984 settlement arithmetic with real TFHE ciphertexts (tfhe-rs, pinned to the version
//! of the WASM module GhostPay's client SDK bundles) and checks the decrypted results against an independent
//! plaintext oracle. Payment amounts enter through compact public-key encryption with a ZK proof of encryption built
//! with `ZkComputeLoad::Verify` (as `@fhevm/sdk` 0.13.2 does) against a local CRS of configurable capacity (default
//! 2048 bits, the Sepolia capacity GhostPay pins), bound to fhEVM-style metadata, and pass a strict input check:
//! conformance-checked deserialization, canonical re-serialization (GhostPay's `deserializeStrictProvenList` policy),
//! one element, proof verification and expansion. Keys, CRS and metadata are LOCAL and synthetic: this is not Zama's
//! network key, not the Sepolia CRS, not the relayer or KMS, and proves nothing about them.
//!
//! Usage:
//!   ghostpay-tfhe-arith-qual measure <out_dir> [--reps N] [--crs-bits B]
//!   ghostpay-tfhe-arith-qual run <out_dir> [--seed N] [--payments-seeded N] [--safe-seeded N] [--sequences N]
//!                                [--io-proven N] [--io-plain N] [--neg-lists N] [--crs-bits B] [--limit N] [--resume]
//!   ghostpay-tfhe-arith-qual feepolicy <out_dir> [--seed N] [--seeded N] [--encrypted-rate N]
//!   ghostpay-tfhe-arith-qual probe <dir> <start>      (internal: tamper probes in a child process)
//! Exit code 0 only when every check passed; 2 when a check failed.

mod cases;
mod feepolicy;
mod fhe_model;
mod oracle;
mod prng;
mod record;

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::time::Instant;

use tfhe::integer::ciphertext::IntegerProvenCompactCiphertextListConformanceParams;
use tfhe::prelude::*;
use tfhe::safe_serialization::{safe_deserialize, safe_deserialize_conformant, safe_serialize};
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
use crate::record::{field_str, Json, Recorder, Stats};

/// Serialized-size limit for one proven list of one u64 and for one FheUint64 (generous, still bounded).
const SIZE_LIMIT: u64 = 1 << 26;
/// Limit for key and CRS files exchanged with the probe child process.
const KEY_LIMIT: u64 = 1 << 32;
const CHAIN_ID: u64 = 11_155_111;
const COMPUTE_LOAD: ZkComputeLoad = ZkComputeLoad::Verify;

struct Keys {
    ck: ClientKey,
    pk: CompactPublicKey,
    crs: CompactPkeCrs,
    conformance: IntegerProvenCompactCiphertextListConformanceParams,
}

fn fhevm_config() -> Config {
    ConfigBuilder::default()
        .use_dedicated_compact_public_key_parameters((
            PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
            PARAM_KEYSWITCH_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
        ))
        .build()
}

fn conformance_for(crs: &CompactPkeCrs) -> IntegerProvenCompactCiphertextListConformanceParams {
    IntegerProvenCompactCiphertextListConformanceParams::from_crs_and_parameters(
        PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128,
        crs,
    )
}

struct KeyGen {
    keys: Keys,
    sks: Option<ServerKey>,
    keygen_ms: f64,
    crs_ms: f64,
}

fn keygen(with_server_key: bool, crs_bits: usize) -> KeyGen {
    let t = Instant::now();
    let config = fhevm_config();
    let ck = ClientKey::generate(config);
    let pk = CompactPublicKey::new(&ck);
    let sks = with_server_key.then(|| ServerKey::new(&ck));
    let keygen_ms = ms(t);
    let t = Instant::now();
    let crs = CompactPkeCrs::from_config(config, crs_bits).expect("local CRS");
    let crs_ms = ms(t);
    let conformance = conformance_for(&crs);
    KeyGen { keys: Keys { ck, pk, crs, conformance }, sks, keygen_ms, crs_ms }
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
        .build_with_proof_packed(&keys.crs, meta, COMPUTE_LOAD)
        .expect("build proven list")
}

fn ser_limit<T: serde::Serialize + tfhe::Versionize + tfhe::named::Named>(v: &T, limit: u64) -> Vec<u8> {
    let mut buf = Vec::new();
    safe_serialize(v, &mut buf, limit).expect("serialize");
    buf
}

fn ser<T: serde::Serialize + tfhe::Versionize + tfhe::named::Named>(v: &T) -> Vec<u8> {
    ser_limit(v, SIZE_LIMIT)
}

fn expand_one(keys: &Keys, list: &ProvenCompactCiphertextList, meta: &[u8]) -> Result<FheUint64, String> {
    if list.len() != 1 {
        return Err(format!("unexpected list length {}", list.len()));
    }
    let exp = list.verify_and_expand(&keys.crs, &keys.pk, meta).map_err(|e| format!("verify: {e}"))?;
    exp.get::<FheUint64>(0).map_err(|e| format!("get: {e}"))?.ok_or_else(|| "missing element".into())
}

/// Strict input path: conformance-checked deserialization, canonical re-serialization, one element, proof
/// verification, expansion. This is the acceptance policy GhostPay applies (`deserializeStrictProvenList`).
fn input_strict(keys: &Keys, bytes: &[u8], meta: &[u8]) -> Result<FheUint64, String> {
    let list: ProvenCompactCiphertextList = safe_deserialize_conformant(bytes, SIZE_LIMIT, &keys.conformance)?;
    if ser(&list) != bytes {
        return Err("non-canonical encoding".into());
    }
    expand_one(keys, &list, meta)
}

/// Lenient path: plain `safe_deserialize` (no conformance, no canonical check), as a consumer that skips both does.
fn input_lenient(keys: &Keys, bytes: &[u8], meta: &[u8]) -> Result<FheUint64, String> {
    let list: ProvenCompactCiphertextList = safe_deserialize(bytes, SIZE_LIMIT)?;
    expand_one(keys, &list, meta)
}

fn dec(keys: &Keys, c: &FheUint64) -> u64 {
    c.decrypt(&keys.ck)
}

fn deco(keys: &Keys, c: &Option<FheUint64>) -> u128 {
    c.as_ref().map(|x| dec(keys, x) as u128).unwrap_or(0)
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

// ----------------------------------------------------------------------------------------------------------------
// measure

fn measure(out: &str, reps: usize, crs_bits: usize) {
    let mut rec = Recorder::open(out, "measure", false, "measure");
    let kg = keygen(true, crs_bits);
    let keys = kg.keys;
    set_server_key(kg.sks.unwrap());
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
        let input = input_strict(&keys, &bytes, &meta).expect("verify");
        stats.entry("strict_deserialize_verify_expand").or_default().push(ms(t));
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
            rec.line(Json::obj(vec![
                ("section", Json::s("sizes")),
                ("crs_bits", Json::u(crs_bits as u128)),
                ("sizes", Json::obj(vec![
                    ("proven_list_one_u64_bytes", Json::u(bytes.len() as u128)),
                    ("fhe_uint64_bytes", Json::u(ser(&ca).len() as u128)),
                    ("compact_public_key_bytes", Json::u(ser(&keys.pk).len() as u128)),
                    ("crs_bytes", Json::u(ser_limit(&keys.crs, KEY_LIMIT).len() as u128)),
                ])),
            ]));
        }
    }
    let st: Vec<(&str, Json)> = stats.iter().map(|(k, v)| (*k, v.json())).collect();
    rec.line(Json::obj(vec![
        ("section", Json::s("latency")),
        ("reps", Json::u(reps as u128)),
        ("crs_bits", Json::u(crs_bits as u128)),
        ("compute_load", Json::s("Verify")),
        ("keygen_ms", Json::f(kg.keygen_ms)),
        ("crs_ms", Json::f(kg.crs_ms)),
        ("ops_ms", Json::obj(st)),
    ]));
    eprintln!("measure done: {out}");
}

// ----------------------------------------------------------------------------------------------------------------
// run: options

struct Opts {
    out: String,
    seed: u64,
    payments_seeded: usize,
    safe_seeded: usize,
    sequences: usize,
    io_proven: usize,
    io_plain: usize,
    neg_lists: usize,
    crs_bits: usize,
    /// Cap on cases per section (smoke runs); 0 = no cap. Recorded in the summary and the run key.
    limit: usize,
    resume: bool,
}

fn parse_opts(args: &[String]) -> Opts {
    let mut o = Opts {
        out: args.first().cloned().expect("out dir"),
        seed: 20_261_209,
        payments_seeded: 60,
        safe_seeded: 80,
        sequences: 20,
        io_proven: 1000,
        io_plain: 1000,
        neg_lists: 40,
        crs_bits: 2048,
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
            "--crs-bits" => o.crs_bits = next() as usize,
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

fn run_key(o: &Opts) -> String {
    let src = std::env::var("GHOSTPAY_TFHE_ARITH_SOURCE_SHA256").unwrap_or_else(|_| "unset".into());
    format!(
        "v2;src={src};seed={};pseeded={};sseeded={};seq={};iop={};iopl={};neg={};crs={};limit={}",
        o.seed, o.payments_seeded, o.safe_seeded, o.sequences, o.io_proven, o.io_plain, o.neg_lists, o.crs_bits, o.limit
    )
}

// ----------------------------------------------------------------------------------------------------------------
// run: payments

const PAYMENT_FIELDS: [&str; 10] = [
    "pull_ok",
    "payer_after",
    "moved",
    "router_after_pull",
    "fee",
    "net",
    "push_ok",
    "router_after_push",
    "delivered",
    "stealth_after",
];

struct PaymentResult {
    line: Json,
    pass: bool,
    observed: [u128; 10],
    ms: f64,
    wrapped: bool,
    fhe_ops: u64,
}

/// One payment (or a payment to self): input via the strict proven-input path, router arithmetic on real
/// ciphertexts, every intermediate decrypted and compared with the oracle, conservation checked on decrypted values.
fn run_payment(keys: &Keys, c: &PaymentCase, meta: &[u8], to_self: bool) -> PaymentResult {
    let t = Instant::now();
    let proven = prove_u64(keys, c.gross, meta);
    let gross = input_strict(keys, &ser(&proven), meta).expect("own input must verify");
    let payer = enc_opt(keys, c.payer);
    let router = enc_opt(keys, c.router);
    let stealth = enc_opt(keys, c.stealth);
    let out = if to_self {
        fhe_model::router_payment_to_self(&payer, &router, &gross)
    } else {
        fhe_model::router_payment(&payer, &router, &stealth, &gross)
    };
    // Pull: eq+select+add for a never-written payer, else ge+sub+select+select+add; fee div and net sub; push 5.
    let fhe_ops = if c.payer.is_none() { 3 } else { 5 } + 2 + 5;
    let (pp, pr, ps, g) = (c.payer.map(u128::from), c.router.map(u128::from), c.stealth.map(u128::from), c.gross as u128);
    let o = if to_self { oracle::payment_to_self(pp, pr, g) } else { oracle::payment(pp, pr, ps, g) };
    let observed: [u128; 10] = [
        decb(keys, &out.pull.success) as u128,
        dec(keys, &out.pull.from_after) as u128,
        dec(keys, &out.pull.transferred) as u128,
        dec(keys, &out.pull.to_after) as u128,
        dec(keys, &out.fee) as u128,
        dec(keys, &out.net) as u128,
        decb(keys, &out.push.success) as u128,
        dec(keys, &out.push.from_after) as u128,
        dec(keys, &out.push.transferred) as u128,
        dec(keys, &out.push.to_after) as u128,
    ];
    let expected: [u128; 10] = [
        o.pull_ok as u128,
        o.payer_after,
        o.moved,
        o.router_after_pull,
        o.fee,
        o.net,
        o.push_ok as u128,
        o.router_after_push,
        o.delivered,
        // Unchecked ERC-7984 credit: real TFHE wraps mod 2^64 exactly like the EVM mock; only reachable states
        // (supply bound held) are expected to fit.
        o.stealth_after % (1u128 << 64),
    ];
    let mut mismatches = Vec::new();
    for i in 0..10 {
        if observed[i] != expected[i] {
            mismatches.push(format!("{}: observed {} expected {}", PAYMENT_FIELDS[i], observed[i], expected[i]));
        }
    }
    if observed[4] + observed[5] != observed[2] {
        mismatches.push("conservation: fee + net != moved".into());
    }
    let before = c.payer.unwrap_or(0) as u128 + c.router.unwrap_or(0) as u128 + c.stealth.unwrap_or(0) as u128;
    // For a payment to self, index 9 is the payer's final balance (payer_after + delivered).
    let after = if to_self { observed[9] + observed[7] } else { observed[1] + observed[7] + observed[9] };
    let wrapped = o.stealth_after > oracle::U64_MAX;
    if c.reachable && before != after {
        mismatches.push(format!("conservation: total before {before} after {after}"));
    }
    if c.reachable && wrapped {
        mismatches.push("reachable case wrapped".into());
    }
    let pass = mismatches.is_empty();
    let elapsed = ms(t);
    let obs_csv = observed.iter().map(|v| v.to_string()).collect::<Vec<_>>().join(",");
    let line = Json::obj(vec![
        ("id", Json::s(&c.id)),
        ("class", Json::s(&c.class)),
        ("reachable", Json::b(c.reachable)),
        ("to_self", Json::b(to_self)),
        ("inputs", Json::obj(vec![
            ("payer", opt_json(c.payer)),
            ("router", opt_json(c.router)),
            ("stealth", opt_json(c.stealth)),
            ("gross", Json::u(c.gross as u128)),
        ])),
        ("observed", Json::obj(PAYMENT_FIELDS.iter().zip(observed.iter()).map(|(k, v)| (*k, Json::u(*v))).collect())),
        ("expected", Json::obj(PAYMENT_FIELDS.iter().zip(expected.iter()).map(|(k, v)| (*k, Json::u(*v))).collect())),
        ("obs", Json::s(&obs_csv)),
        ("stealth_credit_wrapped", Json::b(wrapped)),
        ("verified_values", Json::u(10)),
        ("fhe_ops", Json::u(fhe_ops as u128)),
        ("pass", Json::b(pass)),
        ("mismatches", Json::arr(mismatches.iter().map(|m| Json::s(m)).collect())),
        ("ms", Json::f(elapsed)),
    ]);
    PaymentResult { line, pass, observed, ms: elapsed, wrapped, fhe_ops }
}

fn parse_obs(raw: &str) -> Option<[u128; 10]> {
    let csv = field_str(raw, "obs")?;
    let v: Vec<u128> = csv.split(',').map(|x| x.parse().ok()).collect::<Option<Vec<_>>>()?;
    v.try_into().ok()
}

/// Mutation controls: plaintext mutants of the settlement rules must disagree with at least one real-TFHE
/// observation; the unmutated rule must agree with all of them (otherwise the comparator itself is wrong).
fn mutation_controls(rows: &[(PaymentCase, [u128; 10])]) -> Vec<(String, u64, bool)> {
    type Mutant = fn(&PaymentCase) -> [u128; 10];
    fn base(c: &PaymentCase, divisor: u128, pull_ge: bool, guard: bool, fee_on_gross: bool) -> [u128; 10] {
        let payer = c.payer.unwrap_or(0) as u128;
        let router = c.router.unwrap_or(0) as u128;
        let stealth = c.stealth.unwrap_or(0) as u128;
        let g = c.gross as u128;
        let m = 1u128 << 64;
        let ok = if !guard {
            true
        } else if pull_ge {
            payer >= g
        } else {
            payer > g
        };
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
    let mut out = Vec::new();
    let control = rows.iter().filter(|(c, obs)| base(c, 400, true, true, false) != *obs).count() as u64;
    out.push(("control-unmutated".to_string(), control, control == 0));
    for (name, f) in mutants {
        let kills = rows.iter().filter(|(c, obs)| f(c) != *obs).count() as u64;
        out.push((name.to_string(), kills, kills > 0));
    }
    out
}

// ----------------------------------------------------------------------------------------------------------------
// run: FHESafeMath

fn run_safe_op(keys: &Keys, c: &SafeCase, op: SafeOp, a: &Option<FheUint64>, b: &Option<FheUint64>) -> (Json, bool) {
    let t = Instant::now();
    let (succ, val, uninit_result): (Option<bool>, u128, bool) = match op {
        SafeOp::TryIncrease => {
            let (s, v) = fhe_model::try_increase(a, b);
            (Some(decb(keys, &s)), deco(keys, &v), v.is_none())
        }
        SafeOp::TryDecrease => {
            let (s, v) = fhe_model::try_decrease(a, b);
            (Some(decb(keys, &s)), deco(keys, &v), v.is_none())
        }
        SafeOp::TryAdd => {
            let (s, v) = fhe_model::try_add(a, b);
            (Some(decb(keys, &s)), deco(keys, &v), v.is_none())
        }
        SafeOp::TrySub => {
            let (s, v) = fhe_model::try_sub(a, b);
            (Some(decb(keys, &s)), deco(keys, &v), v.is_none())
        }
        SafeOp::SaturatingAdd => {
            let v = fhe_model::saturating_add(a, b);
            (None, deco(keys, &v), v.is_none())
        }
        SafeOp::SaturatingSub => {
            let v = fhe_model::saturating_sub(a, b);
            (None, deco(keys, &v), v.is_none())
        }
    };
    let exp = oracle::safe_math_opt(op, c.a.map(u128::from), c.b.map(u128::from));
    let pass = succ == exp.success && val == exp.value;
    let line = Json::obj(vec![
        ("id", Json::s(&format!("{}-{}", c.id, op.name()))),
        ("class", Json::s(&c.class)),
        ("op", Json::s(op.name())),
        ("a", opt_json(c.a)),
        ("b", opt_json(c.b)),
        ("observed_success", succ.map(Json::b).unwrap_or(Json::Null)),
        ("observed_value", Json::u(val)),
        ("result_uninitialized", Json::b(uninit_result)),
        ("expected_success", exp.success.map(Json::b).unwrap_or(Json::Null)),
        ("expected_value", Json::u(exp.value)),
        ("pass", Json::b(pass)),
        ("ms", Json::f(ms(t))),
    ]);
    (line, pass)
}

// ----------------------------------------------------------------------------------------------------------------
// run: sequences

/// Several payments by two payers into one router, then a fee flush (to a separate recipient, or to payer 0 so the
/// flush credits a live payer balance). Every per-step intermediate is decrypted and checked; at the end the router
/// must hold exactly the sum of the fees, the flush must move all of it, and conservation is checked on DECRYPTED
/// final balances.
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
        let g = input_strict(keys, &ser(&prove_u64(keys, gross, meta)), meta).expect("own input");
        let out = fhe_model::router_payment(&payers[who], &router, &stealth, &g);
        let o = oracle::payment(plain_payers[who], plain_router, plain_stealth, gross as u128);
        let checks = [
            ("pull_ok", decb(keys, &out.pull.success) as u128, o.pull_ok as u128),
            ("payer_after", dec(keys, &out.pull.from_after) as u128, o.payer_after),
            ("moved", dec(keys, &out.pull.transferred) as u128, o.moved),
            ("router_after_pull", dec(keys, &out.pull.to_after) as u128, o.router_after_pull),
            ("fee", dec(keys, &out.fee) as u128, o.fee),
            ("net", dec(keys, &out.net) as u128, o.net),
            ("push_ok", decb(keys, &out.push.success) as u128, o.push_ok as u128),
            ("router_after_push", dec(keys, &out.push.from_after) as u128, o.router_after_push),
            ("delivered", dec(keys, &out.push.transferred) as u128, o.delivered),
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
    let router_val = deco(keys, &router);
    verified += 1;
    if router_val != fee_sum {
        mismatches.push(format!("router balance {router_val} != fee sum {fee_sum}"));
    }
    let mut recipient: Option<FheUint64> = None;
    let (fl, f) = if c.recipient_is_payer0 {
        let fl = fhe_model::router_flush(&router, &payers[0]);
        let f = oracle::flush(plain_router, plain_payers[0]);
        payers[0] = Some(fl.to_after.clone());
        (fl, f)
    } else {
        let fl = fhe_model::router_flush(&router, &None);
        let f = oracle::flush(plain_router, None);
        recipient = Some(fl.to_after.clone());
        (fl, f)
    };
    let flush_checks = [
        ("flush_ok", decb(keys, &fl.success) as u128, 1u128),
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
    router = Some(fl.from_after);
    // Conservation on decrypted final balances (not on oracle state).
    let after = deco(keys, &payers[0]) + deco(keys, &payers[1]) + deco(keys, &stealth) + deco(keys, &router) + deco(keys, &recipient);
    verified += 1;
    if after != before {
        mismatches.push(format!("conservation over sequence (decrypted): before {before} after {after}"));
    }
    let pass = mismatches.is_empty();
    let line = Json::obj(vec![
        ("id", Json::s(&c.id)),
        ("payments", Json::u(c.payments.len() as u128)),
        ("recipient_is_payer0", Json::b(c.recipient_is_payer0)),
        ("fee_sum", Json::u(fee_sum)),
        ("verified_values", Json::u(verified as u128)),
        ("pass", Json::b(pass)),
        ("mismatches", Json::arr(mismatches.iter().map(|m| Json::s(m)).collect())),
        ("ms", Json::f(ms(t))),
    ]);
    (line, pass, verified)
}

// ----------------------------------------------------------------------------------------------------------------
// run: tamper probes in a child process

struct Blob {
    id: String,
    kind: String,
    bytes: Vec<u8>,
    value: u64,
}

/// Probe outcomes per (blob, mode). A crashed child (abort, OOM kill) is recorded for the in-flight attempt and the
/// child is restarted after it, so a verifier crash becomes evidence instead of ending the campaign.
fn run_probes(keys: &Keys, sks: &ServerKey, dir: &str, meta: &[u8], blobs: &[Blob]) -> Vec<(usize, String)> {
    let pdir = format!("{dir}/probe-tmp");
    std::fs::create_dir_all(&pdir).expect("probe dir");
    std::fs::write(format!("{pdir}/ck.bin"), ser_limit(&keys.ck, KEY_LIMIT)).unwrap();
    std::fs::write(format!("{pdir}/pk.bin"), ser_limit(&keys.pk, KEY_LIMIT)).unwrap();
    std::fs::write(format!("{pdir}/crs.bin"), ser_limit(&keys.crs, KEY_LIMIT)).unwrap();
    std::fs::write(format!("{pdir}/sks.bin"), ser_limit(sks, KEY_LIMIT)).unwrap();
    std::fs::write(format!("{pdir}/meta.bin"), meta).unwrap();
    let mut manifest = String::new();
    for (i, b) in blobs.iter().enumerate() {
        std::fs::write(format!("{pdir}/b-{i}.bin"), &b.bytes).unwrap();
        manifest.push_str(&format!("{i} {}\n", b.value));
    }
    std::fs::write(format!("{pdir}/manifest.txt"), manifest).unwrap();
    let total = blobs.len() * 2;
    let mut results: Vec<Option<String>> = vec![None; total];
    let mut next = 0usize;
    let exe = std::env::current_exe().expect("current exe");
    while next < total {
        let mut child = Command::new(&exe)
            .args(["probe", &pdir, &next.to_string()])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn probe");
        let stdout = child.stdout.take().unwrap();
        let mut in_flight: Option<usize> = None;
        for line in BufReader::new(stdout).lines() {
            let line = line.unwrap_or_default();
            let parts: Vec<&str> = line.split(' ').collect();
            match parts.as_slice() {
                ["BEGIN", idx] => in_flight = idx.parse().ok(),
                ["END", idx, outcome] => {
                    let idx: usize = idx.parse().unwrap();
                    results[idx] = Some(outcome.to_string());
                    in_flight = None;
                    next = idx + 1;
                }
                _ => {}
            }
        }
        let status = child.wait().expect("wait probe");
        if let Some(idx) = in_flight {
            results[idx] = Some(format!("crashed(status={})", status.code().map(|c| c.to_string()).unwrap_or_else(|| "signal".into())));
            next = idx + 1;
        } else if next < total && !status.success() {
            // The child died before starting the next attempt (e.g. while loading keys): fail closed.
            panic!("probe child failed before attempt {next}: {status}");
        }
    }
    let _ = std::fs::remove_dir_all(&pdir);
    results.into_iter().enumerate().map(|(i, r)| (i, r.unwrap_or_else(|| "missing".into()))).collect()
}

fn probe_main(dir: &str, start: usize) {
    let rd = |n: &str| std::fs::read(format!("{dir}/{n}")).expect("probe file");
    let ck: ClientKey = safe_deserialize(rd("ck.bin").as_slice(), KEY_LIMIT).expect("ck");
    let pk: CompactPublicKey = safe_deserialize(rd("pk.bin").as_slice(), KEY_LIMIT).expect("pk");
    let crs: CompactPkeCrs = safe_deserialize(rd("crs.bin").as_slice(), KEY_LIMIT).expect("crs");
    let sks: ServerKey = safe_deserialize(rd("sks.bin").as_slice(), KEY_LIMIT).expect("sks");
    set_server_key(sks);
    let meta = rd("meta.bin");
    let conformance = conformance_for(&crs);
    let keys = Keys { ck, pk, crs, conformance };
    let manifest = String::from_utf8(rd("manifest.txt")).unwrap();
    let values: Vec<u64> = manifest.lines().map(|l| l.split(' ').nth(1).unwrap().parse().unwrap()).collect();
    std::panic::set_hook(Box::new(|_| {}));
    let mut out = std::io::stdout();
    for idx in start..values.len() * 2 {
        let (blob, strict) = (idx / 2, idx % 2 == 1);
        let bytes = rd(&format!("b-{blob}.bin"));
        writeln!(out, "BEGIN {idx}").unwrap();
        out.flush().unwrap();
        let r = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if strict {
                input_strict(&keys, &bytes, &meta)
            } else {
                input_lenient(&keys, &bytes, &meta)
            }
        }));
        let outcome = match r {
            Err(_) => "panicked",
            Ok(Err(_)) => "rejected",
            Ok(Ok(c)) if dec(&keys, &c) == values[blob] => "accepted-same-value",
            Ok(Ok(_)) => "accepted-different-value",
        };
        writeln!(out, "END {idx} {outcome}").unwrap();
        out.flush().unwrap();
    }
}

/// Index of the first little-endian u64 equal to `v` (used to aim tampering at length fields).
fn find_u64(bytes: &[u8], v: u64) -> Option<usize> {
    let pat = v.to_le_bytes();
    bytes.windows(8).position(|w| w == pat)
}

// ----------------------------------------------------------------------------------------------------------------
// run: negatives

struct NegOut {
    tallies: BTreeMap<String, Tally>,
    info: BTreeMap<String, u64>,
    probe_matrix: BTreeMap<String, u64>,
}

fn run_negatives(keys: &Keys, sks: &ServerKey, other: &Keys, o: &Opts, rec: &mut Recorder) -> NegOut {
    let mut tallies: BTreeMap<String, Tally> = BTreeMap::new();
    let mut info: BTreeMap<String, u64> = BTreeMap::new();
    let mut rng = SplitMix64::new(o.seed ^ 0xBAD_C0DE);
    let meta = metadata(0x11, 0x22, CHAIN_ID);
    let lwe_size = PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128.encryption_lwe_dimension.0 as u64 + 1;
    let mut blobs: Vec<Blob> = Vec::new();
    fn log(rec: &mut Recorder, tallies: &mut BTreeMap<String, Tally>, kind: &str, id: String, ok: bool, detail: &str) {
        tallies.entry(kind.to_string()).or_default().add(ok);
        rec.case(Json::obj(vec![("id", Json::s(&id)), ("kind", Json::s(kind)), ("pass", Json::b(ok)), ("detail", Json::s(detail))]));
    }
    let n_lists = if o.limit > 0 { o.neg_lists.min(o.limit) } else { o.neg_lists };
    for i in 0..n_lists {
        let value = if i < cases::BOUNDARY_GROSS.len() { cases::BOUNDARY_GROSS[i] } else { rng.next_u64() };
        let bytes = ser(&prove_u64(keys, value, &meta));
        let ok = input_strict(keys, &bytes, &meta).map(|c| dec(keys, &c) == value).unwrap_or(false);
        log(rec, &mut tallies, "control/untampered-verifies", format!("neg-{i}-control"), ok, "");
        // Same bytes submitted twice under the same metadata: accepted twice. Replay is not stopped at this layer;
        // fhEVM derives the same handles, and the router relies on its deadline and on the payer paying again.
        let again = input_strict(keys, &bytes, &meta).is_ok();
        *info.entry("replay_same_bytes_accepted".into()).or_default() += again as u64;
        log(rec, &mut tallies, "info/replay-same-bytes", format!("neg-{i}-replay"), true, if again { "accepted" } else { "rejected" });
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
            let rejected = input_strict(keys, &bytes, &m).is_err();
            log(rec, &mut tallies, &format!("reject/metadata-{name}"), format!("neg-{i}-meta-{name}"), rejected, "");
        }
        let list: ProvenCompactCiphertextList = safe_deserialize(bytes.as_slice(), SIZE_LIMIT).unwrap();
        log(rec, &mut tallies, "reject/wrong-public-key", format!("neg-{i}-pk"), list.verify_and_expand(&keys.crs, &other.pk, &meta).is_err(), "");
        log(rec, &mut tallies, "reject/wrong-crs", format!("neg-{i}-crs"), list.verify_and_expand(&other.crs, &keys.pk, &meta).is_err(), "");
        // Type tags live in unauthenticated list info (not covered by the proof); these are API checks only. fhEVM's
        // FHE.fromExternal additionally checks the handle's type byte.
        let exp = list.verify_and_expand(&keys.crs, &keys.pk, &meta).unwrap();
        log(rec, &mut tallies, "info/type-tag-api-check-uint32", format!("neg-{i}-u32"), exp.get::<FheUint32>(0).is_err(), "unauthenticated info");
        log(rec, &mut tallies, "info/type-tag-api-check-int64", format!("neg-{i}-i64"), exp.get::<FheInt64>(0).is_err(), "unauthenticated info");
        let small = safe_deserialize::<ProvenCompactCiphertextList>(bytes.as_slice(), (bytes.len() as u64) / 2).is_err();
        log(rec, &mut tallies, "reject/size-limit", format!("neg-{i}-limit"), small, "");
        // Decrypting with a foreign client key yields an unrelated value (an LWE property, not a GhostPay control).
        for k in 0..5 {
            let v = rng.next_u64();
            let wrong: u64 = FheUint64::encrypt(v, &keys.ck).decrypt(&other.ck);
            log(rec, &mut tallies, "info/foreign-key-decrypt-differs", format!("neg-{i}-keysub-{k}"), wrong != v, "");
        }
        // Ciphertext malleability: TFHE ciphertexts carry no integrity (fhEVM relies on handles, ACL and input proofs).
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
        log(rec, &mut tallies, "info/ciphertext-malleability", format!("neg-{i}-ctflip"), true, outcome);
        // Tamper blobs for the child-process probes: random single-bit flips, framing changes, and flips aimed at
        // the LWE size and count fields that a non-conformant deserializer does not validate.
        for k in 0..10 {
            let mut b = bytes.clone();
            let p = rng.below(b.len() as u64) as usize;
            b[p] ^= 1 << rng.below(8);
            blobs.push(Blob { id: format!("neg-{i}-bitflip-{k}@{p}"), kind: "bitflip".into(), bytes: b, value });
        }
        let mut suf = bytes.clone();
        suf.push(0);
        blobs.push(Blob { id: format!("neg-{i}-suffix-zero"), kind: "framing-suffix".into(), bytes: suf, value });
        let mut suf2 = bytes.clone();
        suf2.extend((0..8).map(|_| rng.below(256) as u8));
        blobs.push(Blob { id: format!("neg-{i}-suffix-8-random"), kind: "framing-suffix".into(), bytes: suf2, value });
        blobs.push(Blob { id: format!("neg-{i}-truncate-1"), kind: "framing-truncate".into(), bytes: bytes[..bytes.len() - 1].to_vec(), value });
        if let Some(p) = find_u64(&bytes, lwe_size) {
            for (name, new) in [("lwe-size-1", 1u64), ("lwe-size-0", 0), ("lwe-size-bit40", lwe_size ^ (1 << 40))] {
                let mut b = bytes.clone();
                b[p..p + 8].copy_from_slice(&new.to_le_bytes());
                blobs.push(Blob { id: format!("neg-{i}-{name}@{p}"), kind: "length-field".into(), bytes: b, value });
            }
            let mut b = bytes.clone();
            let cnt = u64::from_le_bytes(b[p + 8..p + 16].try_into().unwrap());
            b[p + 8..p + 16].copy_from_slice(&(cnt ^ (1 << 40)).to_le_bytes());
            blobs.push(Blob { id: format!("neg-{i}-lwe-count-bit40@{}", p + 8), kind: "length-field".into(), bytes: b, value });
        } else {
            *info.entry("lwe_size_field_not_found".into()).or_default() += 1;
        }
    }
    let results = run_probes(keys, sks, &o.out, &meta, &blobs);
    let mut probe_matrix: BTreeMap<String, u64> = BTreeMap::new();
    for (idx, outcome) in results {
        let b = &blobs[idx / 2];
        let mode = if idx % 2 == 1 { "strict" } else { "lenient" };
        *probe_matrix.entry(format!("{}/{mode}/{outcome}", b.kind)).or_default() += 1;
        // Pass rules. Strict (GhostPay policy): only "rejected" passes; any acceptance of altered bytes or a crash is
        // a failure. Lenient (raw tfhe-rs safe_deserialize): only a different decrypted value fails the campaign;
        // accepted-same-value and crashes are recorded upstream findings, reported in the summary.
        let ok = if mode == "strict" { outcome == "rejected" } else { outcome != "accepted-different-value" };
        let kind = format!("tamper-{mode}/{}", b.kind);
        tallies.entry(kind.clone()).or_default().add(ok);
        rec.case(Json::obj(vec![
            ("id", Json::s(&format!("{}-{mode}", b.id))),
            ("kind", Json::s(&kind)),
            ("outcome", Json::s(&outcome)),
            ("pass", Json::b(ok)),
        ]));
    }
    rec.line(Json::obj(vec![
        ("section", Json::s("negatives-info")),
        ("counts", Json::obj(info.iter().map(|(k, v)| (k.as_str(), Json::u(*v as u128))).collect())),
        ("probe_matrix", Json::obj(probe_matrix.iter().map(|(k, v)| (k.as_str(), Json::u(*v as u128))).collect())),
    ]));
    NegOut { tallies, info, probe_matrix }
}

// ----------------------------------------------------------------------------------------------------------------
// run

fn run(o: Opts) -> bool {
    let key = run_key(&o);
    let mut summary: Vec<(&str, Json)> = Vec::new();
    let t0 = Instant::now();
    let kg = keygen(true, o.crs_bits);
    let keys = kg.keys;
    let sks = kg.sks.unwrap();
    set_server_key(sks.clone());
    let other = keygen(false, o.crs_bits).keys;
    let meta = metadata(0x11, 0x22, CHAIN_ID);
    let mut all_ok = true;
    let cap = |n: usize| if o.limit == 0 { n } else { n.min(o.limit) };

    // Payments (boundary, unreachable, seeded) and payments to self.
    let (all_pcases, skipped) = cases::payment_cases(o.seed, o.payments_seeded);
    let mut pcases: Vec<(PaymentCase, bool)> = Vec::new();
    for prefix in ["pay-b-", "pay-u-", "pay-s-"] {
        let group: Vec<_> = all_pcases.iter().filter(|c| c.id.starts_with(prefix)).cloned().collect();
        pcases.extend(group.into_iter().take(cap(usize::MAX)).map(|c| (c, false)));
    }
    pcases.extend(cases::self_payment_cases().into_iter().take(cap(usize::MAX)).map(|c| (c, true)));
    let mut rec = Recorder::open(&o.out, "payments", o.resume, &key);
    let mut tally = Tally::default();
    let mut self_tally = Tally::default();
    let mut fhe_ops = 0u64;
    let mut stats = Stats::default();
    let mut wrapped_unreachable = 0u64;
    let mut rows: Vec<(PaymentCase, [u128; 10])> = Vec::new();
    for (c, to_self) in &pcases {
        let t = if *to_self { &mut self_tally } else { &mut tally };
        if let Some(prev) = rec.done.get(&c.id) {
            t.add(prev.pass);
            fhe_ops += field_str(&prev.raw, "fhe_ops").and_then(|v| v.parse().ok()).unwrap_or(0);
            if !*to_self {
                rows.push((c.clone(), parse_obs(&prev.raw).expect("resumed payment record has obs")));
            }
            continue;
        }
        let r = run_payment(&keys, c, &meta, *to_self);
        if !*to_self {
            rows.push((c.clone(), r.observed));
        }
        stats.push(r.ms);
        wrapped_unreachable += r.wrapped as u64;
        fhe_ops += r.fhe_ops;
        t.add(r.pass);
        rec.case(r.line);
    }
    all_ok &= tally.fail == 0 && self_tally.fail == 0;
    summary.push(("payments", Json::obj(vec![
        ("cases", Json::u(pcases.iter().filter(|(_, s)| !s).count() as u128)),
        ("boundary_combinations_skipped_as_unreachable", Json::u(skipped as u128)),
        ("result", tally.json()),
        ("payments_to_self", self_tally.json()),
        ("verified_values", Json::u(10 * (tally.pass + tally.fail + self_tally.pass + self_tally.fail) as u128)),
        ("fhe_ops", Json::u(fhe_ops as u128)),
        ("unreachable_cases_with_wrapped_credit_this_process", Json::u(wrapped_unreachable as u128)),
        ("ms_per_case_this_process", stats.json()),
    ])));

    let mc = mutation_controls(&rows);
    let mc_ok = !rows.is_empty() && mc.iter().all(|(_, _, ok)| *ok);
    all_ok &= mc_ok;
    summary.push(("mutation_controls", Json::obj(vec![
        ("rows_including_resumed", Json::u(rows.len() as u128)),
        ("all_killed_and_control_clean", Json::b(mc_ok)),
        ("mutants", Json::arr(mc.iter().map(|(n, k, ok)| Json::obj(vec![
            ("name", Json::s(n)), ("disagreements", Json::u(*k as u128)), ("ok", Json::b(*ok))])).collect())),
    ])));

    // FHESafeMath: every op for every pair; on resume only missing (case, op) records run.
    let mut scases = cases::safe_cases(o.seed, o.safe_seeded);
    scases.truncate(cap(scases.len()));
    let mut rec = Recorder::open(&o.out, "safemath", o.resume, &key);
    let mut tally = Tally::default();
    for c in &scases {
        let a = enc_opt(&keys, c.a);
        let b = enc_opt(&keys, c.b);
        for op in SafeOp::ALL {
            let id = format!("{}-{}", c.id, op.name());
            if let Some(prev) = rec.done.get(&id) {
                tally.add(prev.pass);
                continue;
            }
            let (line, pass) = run_safe_op(&keys, c, op, &a, &b);
            tally.add(pass);
            rec.case(line);
        }
    }
    let expected_ops = (scases.len() * SafeOp::ALL.len()) as u64;
    let counted = tally.pass + tally.fail;
    all_ok &= tally.fail == 0 && counted == expected_ops;
    summary.push(("safemath", Json::obj(vec![
        ("pairs", Json::u(scases.len() as u128)),
        ("expected_ops", Json::u(expected_ops as u128)),
        ("result", tally.json()),
    ])));

    // Sequences.
    let mut qcases = cases::sequence_cases(o.seed, o.sequences, 4);
    qcases.truncate(cap(qcases.len()));
    let mut rec = Recorder::open(&o.out, "sequences", o.resume, &key);
    let mut tally = Tally::default();
    let mut seq_values = 0u64;
    for c in &qcases {
        if let Some(prev) = rec.done.get(&c.id) {
            tally.add(prev.pass);
            seq_values += field_str(&prev.raw, "verified_values").and_then(|v| v.parse().ok()).unwrap_or(0);
            continue;
        }
        let (line, pass, vv) = run_sequence(&keys, c, &meta);
        seq_values += vv;
        tally.add(pass);
        rec.case(line);
    }
    all_ok &= tally.fail == 0;
    summary.push(("sequences", Json::obj(vec![
        ("cases", Json::u(qcases.len() as u128)),
        ("payments_per_sequence", Json::u(4)),
        ("result", tally.json()),
        ("verified_values", Json::u(seq_values as u128)),
    ])));

    // Encrypt/decrypt cycles: strict proven compact-PK inputs (fhEVM path) and client-key ciphertexts.
    let mut rec = Recorder::open(&o.out, "io", o.resume, &key);
    let mut tp = Tally::default();
    let mut tc = Tally::default();
    let mut rng = SplitMix64::new(o.seed ^ 0x10_10);
    let mut proven_stats = Stats::default();
    for i in 0..cap(o.io_proven) {
        let v = if i < cases::BOUNDARY_GROSS.len() { cases::BOUNDARY_GROSS[i] } else { rng.mixed_magnitude() };
        let id = format!("io-proven-{i:05}");
        if let Some(prev) = rec.done.get(&id) {
            tp.add(prev.pass);
            continue;
        }
        let t = Instant::now();
        let ok = input_strict(&keys, &ser(&prove_u64(&keys, v, &meta)), &meta).map(|c| dec(&keys, &c) == v).unwrap_or(false);
        let el = ms(t);
        proven_stats.push(el);
        tp.add(ok);
        rec.case(Json::obj(vec![("id", Json::s(&id)), ("value", Json::u(v as u128)), ("pass", Json::b(ok)), ("ms", Json::f(el))]));
    }
    for i in 0..cap(o.io_plain) {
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
        rec.case(Json::obj(vec![("id", Json::s(&id)), ("value", Json::u(v as u128)), ("pass", Json::b(ok))]));
    }
    all_ok &= tp.fail == 0 && tc.fail == 0;
    summary.push(("io_cycles", Json::obj(vec![
        ("proven_compact_pk_strict", tp.json()),
        ("proven_ms_this_process", proven_stats.json()),
        ("client_key_serialize_roundtrip", tc.json()),
    ])));

    // Negatives and tamper probes (not resumable; a rerun overwrites them).
    let mut rec = Recorder::open(&o.out, "negatives", false, &key);
    let neg = run_negatives(&keys, &sks, &other, &o, &mut rec);
    let neg_fail: u64 = neg.tallies.values().map(|t| t.fail).sum();
    all_ok &= neg_fail == 0;
    let lenient_findings: u64 = neg
        .probe_matrix
        .iter()
        .filter(|(k, _)| k.contains("/lenient/") && (k.ends_with("accepted-same-value") || k.contains("panicked") || k.contains("crashed")))
        .map(|(_, v)| *v)
        .sum();
    summary.push(("negatives", Json::obj(neg.tallies.iter().map(|(k, v)| (k.as_str(), v.json())).collect())));
    summary.push(("negatives_info", Json::obj(neg.info.iter().map(|(k, v)| (k.as_str(), Json::u(*v as u128))).collect())));
    summary.push(("tamper_probe_matrix", Json::obj(neg.probe_matrix.iter().map(|(k, v)| (k.as_str(), Json::u(*v as u128))).collect())));
    summary.push(("upstream_lenient_path_findings", Json::u(lenient_findings as u128)));

    let mut head = vec![
        ("schema", Json::s("ghostpay.p13.tfhe-arith.summary.v2")),
        ("run_key", Json::s(&key)),
        ("tfhe_crate", Json::s("tfhe =1.5.3 (features integer, zk-pok); tfhe-zk-pok =0.8.0")),
        ("parameters", Json::s("compute PARAM_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128; inputs PARAM_PKE_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128 + PARAM_KEYSWITCH_MESSAGE_2_CARRY_2_KS_PBS_TUNIFORM_2M128")),
        ("proof", Json::s("ZkComputeLoad::Verify, local CRS")),
        ("crs_bits", Json::u(o.crs_bits as u128)),
        ("input_policy", Json::s("strict: conformance-checked safe_deserialize + canonical re-serialization + one element + verify_and_expand")),
        ("keys", Json::s("local, synthetic, generated in-process; written only to <out>/probe-tmp during the tamper probes and deleted afterwards")),
        ("seed", Json::u(o.seed as u128)),
        ("keygen_ms", Json::f(kg.keygen_ms)),
        ("crs_ms", Json::f(kg.crs_ms)),
        ("wall_ms_this_process", Json::f(ms(t0))),
        ("resumed", Json::b(o.resume)),
        ("limit_per_section", Json::u(o.limit as u128)),
        ("all_passed", Json::b(all_ok)),
    ];
    head.extend(summary);
    let mut rec = Recorder::open(&o.out, "summary", false, &key);
    rec.line(Json::obj(head));
    all_ok
}

/// Owner fee-policy design evidence (see feepolicy.rs). Not a CT-1 qualification: CT-1 uses a fixed 25 bps.
fn run_feepolicy(out: &str, seed: u64, seeded: usize, encrypted_rate_cases: usize) -> bool {
    let kg = keygen(true, 64);
    let keys = kg.keys;
    set_server_key(kg.sks.unwrap());
    let mut rec = Recorder::open(out, "feepolicy", false, "feepolicy");
    let mut all_ok = true;
    let mut tally = Tally::default();
    let mut naive_wrong = 0u64;
    let mut stats = Stats::default();
    for c in feepolicy::cases(seed, seeded) {
        let ob = feepolicy::run_case(&keys.ck, &c);
        let exp = feepolicy::oracle_fee(c.t, c.r);
        let mut mism = Vec::new();
        if ob.split_fee as u128 != exp {
            mism.push(format!("split fee {} != {}", ob.split_fee, exp));
        }
        if ob.rp_credit as u128 + ob.split_fee as u128 != ob.rp_debit as u128 {
            mism.push("recipient-paid: credit + fee != debit".to_string());
        }
        let sp_exp_total = c.t as u128 + exp;
        let sp_fits = sp_exp_total <= u64::MAX as u128;
        if ob.sp_total_ok != sp_fits || (sp_fits && ob.sp_total as u128 != sp_exp_total) || (!sp_fits && ob.sp_total != 0) {
            mism.push(format!("sender-paid total ok={} total={} expected fits={} total={}", ob.sp_total_ok, ob.sp_total, sp_fits, sp_exp_total));
        }
        let naive_model = ((c.t as u128 * c.r as u128) % (1u128 << 64)) / feepolicy::PPM as u128;
        if ob.naive_fee as u128 != naive_model {
            mism.push(format!("naive fee {} != wrap model {}", ob.naive_fee, naive_model));
        }
        if ob.naive_fee as u128 != exp {
            naive_wrong += 1;
        }
        let pass = mism.is_empty();
        tally.add(pass);
        all_ok &= pass;
        stats.push(ob.ms);
        rec.case(Json::obj(vec![
            ("id", Json::s(&c.id)),
            ("t", Json::u(c.t as u128)),
            ("rate_ppm", Json::u(c.r as u128)),
            ("oracle_fee", Json::u(exp)),
            ("split_fee", Json::u(ob.split_fee as u128)),
            ("naive_fee", Json::u(ob.naive_fee as u128)),
            ("naive_overflows", Json::b(ob.naive_overflows_in_plaintext)),
            ("recipient_paid_credit", Json::u(ob.rp_credit as u128)),
            ("sender_paid_total_ok", Json::b(ob.sp_total_ok)),
            ("sender_paid_total", Json::u(ob.sp_total as u128)),
            ("pass", Json::b(pass)),
            ("mismatches", Json::arr(mism.iter().map(|m| Json::s(m)).collect())),
            ("ms", Json::f(ob.ms)),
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
        rec.case(Json::obj(vec![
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
    let flag = |name: &str, d: usize| args.iter().position(|a| a == name).map(|i| args[i + 1].parse().unwrap()).unwrap_or(d);
    match args.first().map(String::as_str) {
        Some("measure") => measure(args.get(1).expect("out dir"), flag("--reps", 10), flag("--crs-bits", 2048)),
        Some("feepolicy") => {
            let ok = run_feepolicy(args.get(1).expect("out dir"), flag("--seed", 20_261_209) as u64, flag("--seeded", 40), flag("--encrypted-rate", 5));
            std::process::exit(if ok { 0 } else { 2 });
        }
        Some("probe") => probe_main(args.get(1).expect("dir"), args.get(2).expect("start").parse().unwrap()),
        Some("run") => {
            let ok = run(parse_opts(&args[1..]));
            std::process::exit(if ok { 0 } else { 2 });
        }
        _ => {
            eprintln!("usage: ghostpay-tfhe-arith-qual (measure | run | feepolicy | probe) <dir> [flags]");
            std::process::exit(64);
        }
    }
}
