// GP-P13-CV fee oracle (revision 2, after the M1 independent review).
// Independent model of SETTLEMENT-VERIFICATION.md section 2; imports no GhostPay code.
// Run from the repo root: node docs/agent-results/p13-cv/feemath-oracle.mjs
// Prints one line per case and "ok <total checks>" on success; any failure throws.
// Differential checks against units.ts live in the vitest suite (settlement/*.test.ts), not here.
import { readFileSync } from 'node:fs';

const D = 1_000_000n;
const U64 = (1n << 64n) - 1n;
const fee = (g, r) => (g * r) / D;
const net = (g, r) => g - fee(g, r);
const closedGross = (a, r) => ((a - 1n) * D) / (D - r) + 1n; // exact minimum g with net(g) >= a
let checks = 0;
const ok = (cond, msg) => {
  if (!cond) throw new Error(msg);
  checks++;
};

// 1. step property and closed-form minimal sender-pays gross, all 2300 rates.
for (let r = 900n; r <= 3199n; r++) {
  let prev = 0n;
  for (let g = 1n; g <= 5000n; g++) {
    const n = net(g, r);
    ok(n - prev === 0n || n - prev === 1n, `step r=${r} g=${g}`);
    prev = n;
  }
  for (let a = 1n; a <= 5000n; a++) {
    const g = closedGross(a, r);
    ok(net(g, r) === a, `exact r=${r} a=${a}`); // exactness (not just >=)
    ok(g === 1n || net(g - 1n, r) < a, `minimal r=${r} a=${a}`); // non-tautological: g came from the closed form
  }
}
console.log('case 1 closed form + step: ok');

// 1b. high-range deterministic vectors (xorshift64*, seed recorded).
const SEED = 0x9e3779b97f4a7c15n;
let s = SEED;
const next = () => {
  s ^= s >> 12n; s ^= (s << 25n) & U64; s ^= s >> 27n;
  return (s * 0x2545f4914f6cdd1dn) & U64;
};
for (let i = 0; i < 20000; i++) {
  const r = 900n + (next() % 2300n);
  const a = 1n + (next() % 18_000_000_000_000_000_000n);
  const g = closedGross(a, r);
  ok(net(g, r) === a && net(g - 1n, r) < a, `high r=${r} a=${a}`);
}
console.log(`case 1b high-range vectors seed=0x${SEED.toString(16)}: ok`);

// 2. sender-pays overflow boundary per rate.
const AMAX = { 900n: 18430142004043213019n, 2500n: 18400627213525277736n, 3199n: 18387732939417754760n };
for (const r of [900n, 2500n, 3199n]) {
  const amax = net(U64, r);
  ok(amax === AMAX[r], `amax r=${r} ${amax}`);
  ok(closedGross(amax, r) <= U64, `amax fits r=${r}`);
  ok(closedGross(amax + 1n, r) > U64, `amax+1 overflows r=${r}`);
}
console.log('case 2 overflow boundary: ok', Object.entries(AMAX).map(([r, a]) => `${r}:${a}`).join(' '));

// 3. rate bounds (model of the validator the code must implement).
const validRate = (x) => Number.isSafeInteger(x) && x >= 900 && x <= 3199;
for (const bad of [899, 3200, 0, -1, 1e6, 2500.5, Number.NaN, '2500', 2 ** 53, Infinity, null, undefined]) {
  ok(!validRate(bad), `rate refused ${String(bad)}`);
}
for (const good of [900, 2500, 3199]) ok(validRate(good), `rate accepted ${good}`);
console.log('case 3 rate bounds: ok');

// 4. sampler: exact enumeration of all 16-bit words (big-endian b0*256+b1).
const counts = new Map();
for (let w = 0; w < 65536; w++) {
  if (w >= 64400) continue;
  const v = 900 + (w % 2300);
  counts.set(v, (counts.get(v) ?? 0) + 1);
}
ok(counts.size === 2300, 'sampler covers 2300 values');
for (const [v, c] of counts) ok(c === 28 && v >= 900 && v <= 3199, `sampler value ${v} has ${c} preimages`);
const pReject = (65536 - 64400) / 65536;
console.log(`case 4 sampler exact: 28 preimages each; p(64 rejects)=2^${(64 * Math.log2(pReject)).toFixed(1)}`);

// 5. zero-fee thresholds (fee == 0 iff amount <= floor((D-1)/r)), same for both responsibilities.
for (const r of [900n, 2500n, 3199n]) {
  const z = (D - 1n) / r;
  ok(fee(z, r) === 0n && fee(z + 1n, r) === 1n, `dust r=${r}`);
  ok(closedGross(z, r) === z && closedGross(z + 1n, r) > z + 1n, `dust sender-pays r=${r}`);
}
ok((D - 1n) / 900n === 1111n, 'interim OD-3 threshold 1111');
console.log('case 5 zero-fee thresholds: 1111 (900) 399 (2500) 312 (3199): ok');

// 6. differential vs the 7 real fhEVM-mock fixture payments (rate 2500, decrypted on-chain values).
const fx = JSON.parse(
  readFileSync(new URL('../../../packages/confidential-amounts/src/future/p13/settlement/fixtures/ct1-mock-v1.json', import.meta.url), 'utf8'),
);
for (const p of fx.payments) {
  const t = BigInt(p.decrypted.payerTransferred);
  const h = BigInt(p.decrypted.stealthNetSent);
  ok(BigInt(p.decrypted.payerNetSent) === h, `${p.label} payer/stealth agree`);
  ok(t === 0n || t === BigInt(p.gross), `${p.label} transferred is gross or zero`);
  ok(net(t, 2500n) === h, `${p.label} net(t) == delivered`);
  ok(t / 400n === fee(t, 2500n), `${p.label} router identity`);
}
ok(closedGross(1_000_000n, 2500n) === 1_002_506n, 'payer-pays fixture gross');
console.log(`case 6 fixture differential (${fx.payments.length} payments): ok`);

// 7. effective-rate table for disclosure text (fee / invoice amount, ppm with 4 decimals).
const eff = (feeAmt, amount) => Number((feeAmt * 10_000_000_000n) / amount) / 10_000;
const rows = [];
for (const r of [900n, 2500n, 3199n]) {
  for (const a of [1112n, 2222n, 1_000_000n, 1_000_001n]) {
    const recip = fee(a, r);
    const g = closedGross(a, r);
    rows.push(`r=${r} a=${a} recipient=${eff(recip, a)}ppm sender=${eff(g - a, a)}ppm`);
  }
}
ok(closedGross(1_000_000n, 3199n) - 1_000_000n === 3209n, 'sender-pays 3199 charges 3209 on 1e6 (OD-1)');
ok(fee(2222n, 900n) === 1n, 'recipient-pays 900 on 2222 is 450 ppm (OD-2)');
console.log('case 7 effective rates:\n  ' + rows.join('\n  '));

// 8. conservation and net >= 1 for accepted terms; gross 1 edge; recipient-pays at 2^64-1.
for (let r = 900n; r <= 3199n; r += 23n) {
  for (const g of [1n, 2n, 1112n, 400n, 399n, U64 - 1n, U64]) {
    const f = fee(g, r);
    ok(f >= 0n && f < g && g - f >= 1n && f + net(g, r) === g, `conservation r=${r} g=${g}`);
  }
}
ok(net(U64, 2500n) === U64 - U64 / 400n, 'recipient-pays at 2^64-1');
console.log('case 8 conservation: ok');

console.log('ok', checks);
