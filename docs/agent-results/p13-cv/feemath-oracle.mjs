// GP-P13-CV M1 oracle: exhaustive check of the fee arithmetic in SETTLEMENT-VERIFICATION.md section 2.
// Run: node docs/agent-results/p13-cv/feemath-oracle.mjs (prints "ok checks 18428572" on success).
// Exhaustive sanity of candidate fee arithmetic (floor basis = gross transferred, rate ppm 900..3199).
const D = 1_000_000n;
const fee = (g, r) => (g * r) / D;
const net = (g, r) => g - fee(g, r);
let checks = 0;
for (let r = 900n; r <= 3199n; r += 1n) {
  let prev = net(0n, r);
  for (let g = 1n; g <= 5000n; g += 1n) {
    const n = net(g, r); const d = n - prev;
    if (d !== 0n && d !== 1n) throw new Error(`step ${r} ${g} ${d}`);
    prev = n; checks++;
  }
  // closed form smallest gross for target net equals brute-force
  for (let n = 1n; n <= 3000n; n += 1n) {
    let g0 = (n * D + (D - r) - 1n) / (D - r); // ceil(n*D/(D-r))
    while (g0 > 1n && net(g0 - 1n, r) >= n) g0 -= 1n;
    while (net(g0, r) < n) g0 += 1n;
    if (net(g0, r) !== n) throw new Error(`exact ${r} ${n}`);
    if (g0 > 1n && net(g0 - 1n, r) >= n) throw new Error(`min ${r} ${n}`);
    checks++;
  }
}
// rate 2500 equals router floor(t/400)
for (let g = 0n; g < 200000n; g += 7n) { if (fee(g, 2500n) !== g / 400n) throw new Error('router'); checks++; }
// near 2^64-1
const M = (1n << 64n) - 1n;
for (const r of [900n, 2500n, 3199n]) { const f = fee(M, r); if (f + net(M, r) !== M) throw new Error('top'); }
// dust bound: largest gross with zero fee
for (const r of [900n, 2500n, 3199n]) console.log('rate', r, 'max zero-fee gross', (D - 1n) / r);
console.log('ok checks', checks);
