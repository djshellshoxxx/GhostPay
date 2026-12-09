#!/usr/bin/env node
// GP-P12-FINAL M7 stress campaign. Synthetic seeded data only. Usage:
//   node --expose-gc scripts/p12-final/stress/run.mjs --run <name> --seed <n> --stages S1,S2,S3,S4,S5 [--s2 60 --s3 60 --s4 60 --s6 1200 --s1-records 2000 --s1-cycles 5]
import fc from 'fast-check';
import { ArgsEnd } from './args.mjs';
import { sealDocument, CAPS, Checkpoint, CasStore, Mem, SCOPES, Stats, api, als, classify, openVault, receiptPool, recordFor, rng, sleep, view } from './lib.mjs';
import { World } from './engine.mjs';
import { verifyReceipt } from '../../../packages/invoice-schema/dist/index.js';
import { verifyReceipt as verifyReceiptDigest } from '../../../packages/ux-receipts/dist/index.js';

const args = ArgsEnd(process.argv.slice(2));
const RUN = args.run ?? `run-${Date.now()}`; const SEED = Number(args.seed ?? 20261209);
const OUT = `docs/agent-results/p12-final/m7/checkpoints/${RUN}.jsonl`;
const ck = new Checkpoint(OUT, RUN, { event: 'run-start', seed: SEED, argv: process.argv.slice(2), node: process.version, caps: CAPS, gc: Boolean(global.gc) });
const MIX = { archive: 30, remove: 14, saveRec: 16, read: 8, exportReceipts: 3, exportEnc: 2, import: 3, crossScope: 1, wrongKey: 1 };

async function stage(name, fn) {
  const mem = new Mem(); ck.write({ event: 'stage-start', stage: name }); mem.start(); let result, error;
  try { result = await fn(); } catch (e) { error = String(e?.stack ?? e).slice(0, 800); }
  const m = mem.stop(); const rec = { event: 'stage-end', stage: name, ...m, error, ...result };
  ck.write(rec); console.log(`[${name}] ${error ? 'ERROR ' + error : 'done'} wall=${m.wallMs}ms heap ${m.heapStartMB}->${m.heapEndMB} (peak ${m.heapPeakMB}) violations=${result?.violations ?? '-'}`);
  return rec;
}
const jitterFor = (seed) => { const r = rng(seed); return async () => { const k = r.int(4); if (k === 0) return; if (k === 3) await sleep(r.int(3)); else for (let i = 0; i < k; i++) await new Promise((x) => setImmediate(x)); }; };
const same = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

// ---------------- S1: large history up to caps, archive/remove/export/import cycles ----------------
async function S1() {
  const scope = SCOPES[0]; const store = new CasStore(); const vault = await openVault(store, scope); const pool = receiptPool(scope.chainId, CAPS.receipts + 100);
  const R = rng(SEED + 1); const lat = {}; const L = (k) => (lat[k] ??= new Stats(50_000));
  const T = async (k, f) => { const t = performance.now(); try { return await f(); } finally { L(k).add(performance.now() - t); } };
  const v = []; const viol = (x) => { v.push(x); console.log('VIOLATION', JSON.stringify(x)); };
  const info = { caps: CAPS, growth: [], note: 'ramp phase is organic; caps reached via sealed synthetic document (organic O(n^2) ramp to 2000 records measured ~0.2-1s per op)' };
  const have = new Set(); let ops = 0;
  // Phase 1: organic ramp (individual operations) to show per-op latency growth with document size.
  const ramp = Number(args['s1-ramp'] ?? 100); const rampLat = [];
  for (let i = 0; i < ramp; i++) { const t = performance.now(); await vault.archiveReceipt(pool[i], 1_700_000_000_000); have.add(i); await vault.save(recordFor(scope, i)); ops += 2; if (i % 25 === 24) rampLat.push({ items: i + 1, lastPairMs: Math.round(performance.now() - t) }); L('archive+save pair').add(performance.now() - t); }
  info.rampLatency = rampLat;
  // Phase 2: jump to the caps with a sealed document (receipts at MAX_ARCHIVED_RECEIPTS, records at the target count).
  const target = Math.min(Number(args['s1-records'] ?? CAPS.records), CAPS.records);
  const sealed = sealDocument({ version: 3, records: Array.from({ length: target }, (_, n) => ({ ...recordFor(scope, n), provenance: 'live-scan' })), invalidatedFrom: null, invalidatedAt: null, tombstones: [], saturated: false, invoices: [],
    receipts: pool.slice(0, CAPS.receipts).map((r) => ({ receipt: r, archivedAt: 1_700_000_000_000 })) }, scope);
  store.data.set(`${scope.sellerKeyId}:${scope.chainId}`, sealed); have.clear(); for (let i = 0; i < CAPS.receipts; i++) have.add(i);
  const c0 = store.c.commits; let capErr = null;
  try { await vault.archiveReceipt(pool[CAPS.receipts], 1_700_000_000_000); } catch (e) { capErr = e.code; }
  if (!/receiptCapacity/.test(capErr ?? '')) viol({ kind: 'receipt-cap-not-enforced', capErr });
  info.receiptCapacityError = capErr; info.bytesAtCaps = store.bytes();
  let nrec = target; let recStop = null;
  if (target === CAPS.records) { try { await vault.save(recordFor(scope, target)); viol({ kind: 'record-cap-not-enforced' }); } catch (e) { recStop = e.code ?? e.message; } }
  if (store.c.commits !== c0) viol({ kind: 'commit-on-capacity-reject' });
  info.recordsStored = nrec; info.recordCapError = recStop;
  const st0 = await vault.readState();
  if (st0.receipts.length !== have.size || st0.records.length !== nrec) viol({ kind: 'count-mismatch-after-fill', receipts: st0.receipts.length, records: st0.records.length, nrec });
  const sigIdx = new Map(pool.map((r, i) => [r.signature, i]));
  const cycles = Number(args['s1-cycles'] ?? 5); const batch = Number(args['s1-batch'] ?? 25); let lastExportLen = null;
  for (let c = 0; c < cycles; c++) {
    const hv = [...have]; const rm = new Set(); while (rm.size < batch) rm.add(R.pick(hv));
    for (const i of rm) { await T('remove', () => vault.removeReceipt(pool[i].signature)); have.delete(i); ops++; }
    const candidates = pool.map((_, i) => i).filter((i) => !have.has(i)); const add = new Set(); while (add.size < batch) add.add(R.pick(candidates));
    for (const i of add) { await T('archive', () => vault.archiveReceipt(pool[i], 1_700_000_000_000)); have.add(i); ops++; }
    const arr = JSON.parse(await T('exportReceipts', () => vault.exportReceipts()));
    const ex = new Set(arr.map((e) => sigIdx.get(e.signature))); if (!same(ex, have) || arr.length !== have.size) viol({ kind: 'exportReceipts-mismatch', cycle: c });
    let bad = 0; for (const e of arr) if (!verifyReceipt(e)) bad++; if (bad) viol({ kind: 'exported-receipt-fails-verify', bad });
    const text = await T('exportEncrypted', () => vault.exportEncrypted());
    const bStore = new CasStore(false); const B = await openVault(bStore, scope);
    const prev = await T('previewImport', () => B.previewImport(text)); await T('activateImport', () => B.activateImport(prev));
    const sB = await B.readState();
    if (!same(new Set(sB.receipts.map((e) => sigIdx.get(e.receipt.signature))), have) || sB.records.length !== nrec) viol({ kind: 'import-roundtrip-mismatch', cycle: c, recs: sB.records.length, nrec });
    if (sB.records.some((r) => r.provenance !== 'imported-history')) viol({ kind: 'imported-record-provenance-not-downgraded', cycle: c });
    // re-export from the imported vault and import into a third vault
    const C = await openVault(new CasStore(false), scope); const pc = await C.previewImport(await B.exportEncrypted()); await C.activateImport(pc); const sC = await C.readState();
    if (sC.receipts.length !== have.size || sC.records.length !== nrec) viol({ kind: 'second-hop-mismatch', cycle: c });
    // importing the vault's own export into itself must be idempotent (no duplicates, no growth in record/receipt count)
    const before = store.bytes(); const pa = await T('previewImport', () => vault.previewImport(text)); await T('activateImport', () => vault.activateImport(pa));
    const sA = await vault.readState(); if (sA.receipts.length !== have.size || sA.records.length !== nrec) viol({ kind: 'self-import-not-idempotent', cycle: c, receipts: sA.receipts.length, records: sA.records.length });
    info.growth.push({ cycle: c, storedBytesBefore: before, storedBytesAfter: store.bytes(), exportChars: text.length, receipts: have.size, records: nrec }); lastExportLen = text.length; ops += 4;
    ck.write({ event: 'progress', stage: 'S1', cycle: c, ...info.growth.at(-1) });
  }
  const sizes = info.growth.map((g) => g.storedBytesAfter); info.storedBytesSpreadPct = Math.round((Math.max(...sizes) - Math.min(...sizes)) / Math.min(...sizes) * 10000) / 100; void lastExportLen;
  await vault.clearReceipts(); await vault.clearRecords(); const sE = await vault.readState();
  if (sE.receipts.length || sE.records.length) viol({ kind: 'clear-left-data' });
  info.bytesAfterClear = store.bytes();
  const lat2 = Object.fromEntries(Object.entries(lat).map(([k, s]) => [k, s.summary()]));
  return { ops, latencyMs: lat2, violations: v.length, violationSamples: v.slice(0, 10), store: { ...store.c, bytes: store.bytes(), peakBytes: store.peakBytes }, ...info };
}

// ---------------- S2: concurrent tabs sharing one CAS store ----------------
async function S2() {
  const secs = Number(args.s2 ?? 60);
  const w = new World({ seed: SEED + 2, tabs: 4, workersPerTab: 2, scopes: 1, poolSize: CAPS.receipts + 200, mix: MIX, chaos: null });
  await w.init(); w.store.jitter = jitterFor(SEED + 22);
  await w.run({ seconds: secs }); const fin = await w.verifyFinal();
  // Mode B: all workers contend on the same keys; the commit log gives the exact linearization to replay.
  const B = await contention(Number(args['s2b'] ?? 30));
  const s = w.summary(); s.violations += B.violations;
  return { mode: 'A disjoint-ownership exact model + B shared-key commit-log replay', secondsConfigured: secs, final: fin, contentionB: B, ...s };
}
async function contention(secs) {
  const scope = SCOPES[0]; const store = new CasStore(); store.log = []; store.jitter = jitterFor(SEED + 99); const tabs = 4; const pool = receiptPool(scope.chainId, 60);
  const vs = []; for (let i = 0; i < tabs; i++) vs.push(await openVault(view(store, {}), scope));
  const end = performance.now() + secs * 1000; const v = []; let ops = 0, ok = 0, conflicts = 0, other = 0; const L = new Stats(50_000);
  await Promise.all(vs.map(async (vault, t) => { const r = rng(SEED + 500 + t);
    while (performance.now() < end) {
      const i = r.int(40); const kind = r.chance(0.5) ? 'archive' : 'remove'; const t0 = performance.now(); ops++;
      try { await als.run({ commits: 0, desc: { kind, i } }, () => (kind === 'archive' ? vault.archiveReceipt(pool[i], 1_700_000_000_000) : vault.removeReceipt(pool[i].signature))); ok++; }
      catch (e) { if (classify(e) === 'conflict') conflicts++; else { other++; v.push({ kind: 'unexpected-error', code: e.code, message: e.message }); } }
      L.add(performance.now() - t0);
    } }));
  const expected = new Set(); for (const d of store.log) if (d) (d.kind === 'archive' ? expected.add(d.i) : expected.delete(d.i));
  const st = await (await openVault(store, scope)).readState(); const idx = new Map(pool.map((r, i) => [r.signature, i]));
  const got = new Set(st.receipts.map((e) => idx.get(e.receipt.signature)));
  if (!same(got, expected)) v.push({ kind: 'final-state-differs-from-commit-log-replay', expected: [...expected].sort(), got: [...got].sort() });
  if (st.receipts.length !== got.size) v.push({ kind: 'duplicates' });
  if (ok + 0 > store.c.commits) v.push({ kind: 'more-successes-than-commits' });
  return { ops, ok, conflictsSurfaced: conflicts, otherErrors: other, commits: store.c.commits, casConflicts: store.c.conflicts, latencyMs: L.summary(), violations: v.length, violationSamples: v.slice(0, 5) };
}

// ---------------- S3: rapid session switching / lock-unlock mid-operation ----------------
async function S3() {
  const secs = Number(args.s3 ?? 60);
  const w = new World({ seed: SEED + 3, tabs: 3, workersPerTab: 2, scopes: 2, poolSize: 300, mix: MIX, chaos: { intervalMs: Number(args['s3-chaos'] ?? 40) } });
  await w.init(); w.store.jitter = jitterFor(SEED + 33);
  await w.run({ seconds: secs }); const fin = await w.verifyFinal(); const s = w.summary();
  if (s.store.commitWhileSessionDown > 0) { s.violations += s.store.commitWhileSessionDown; }
  return { secondsConfigured: secs, final: fin, ...s };
}

// ---------------- S4: storage exhaustion + interrupted operations ----------------
async function S4() {
  const scope = SCOPES[0]; const v = []; const phases = {};
  const store = new CasStore(); const vault = await openVault(store, scope); store.budget = Number(args['s4-budget'] ?? 300_000);
  for (let round = 0; round < 3; round++) {
    let n = 0; let reject = null; const t0 = performance.now();
    for (;; n++) { const before = store.data.get(`${scope.sellerKeyId}:${scope.chainId}`); try { await vault.save(recordFor(scope, round * 100000 + n)); } catch (e) { reject = e.name === 'QuotaExceededError' ? 'quota' : (e.code ?? e.message); if (store.data.get(`${scope.sellerKeyId}:${scope.chainId}`) !== before) v.push({ kind: 'store-changed-by-rejected-write', round }); break; } if (n > 5000) break; }
    const st = await vault.readState(); if (st.records.length !== n) v.push({ kind: 'records-after-quota-mismatch', n, got: st.records.length });
    // receipts also cannot be added while full; removal of data must restore writability
    let recv = null; try { await vault.archiveReceipt(receiptPool(scope.chainId, 5)[0], 1_700_000_000_000); } catch (e) { recv = e.name === 'QuotaExceededError' ? 'quota' : (e.code ?? e.message); }
    await vault.clearRecords(); let after = null; try { await vault.save(recordFor(scope, 7_000_000 + round)); after = 'ok'; } catch (e) { after = e.message; v.push({ kind: 'not-writable-after-free', after }); }
    await vault.clearRecords(); await vault.clearReceipts();
    phases[`quotaRound${round}`] = { recordsBeforeQuota: n, reject, receiptArchiveWhileFull: recv ?? 'ok', writableAfterClear: after, bytes: store.bytes(), ms: Math.round(performance.now() - t0) };
  }
  // interrupted ops: injected abort / lost ack / quota under concurrency, exact commit attribution
  const secs = Number(args.s4 ?? 60); const r = rng(SEED + 44);
  const w = new World({ seed: SEED + 4, tabs: 3, workersPerTab: 2, scopes: 1, poolSize: CAPS.receipts + 100, mix: MIX, chaos: null });
  await w.init(); w.store.jitter = jitterFor(SEED + 45); w.store.budget = Number(args['s4-budget2'] ?? 250_000);
  w.store.inject = () => { const x = r(); return x < 0.04 ? 'abort' : x < 0.08 ? 'lost-ack' : null; };
  await w.run({ seconds: secs }); const fin = await w.verifyFinal(); const s = w.summary(); s.violations += v.length;
  return { secondsConfigured: secs, quotaPhases: phases, quotaPhaseViolations: v, final: fin, injection: 'abort 4% + lost-ack 4% per CAS, budget ' + w.store.budget, ...s };
}

// ---------------- S5: high-volume verification + malformed rejection ----------------
async function S5() {
  const v = []; const viol = (x) => { if (v.length < 30) v.push(x); }; const scope = SCOPES[0]; const pool = receiptPool(scope.chainId, 200); const R = rng(SEED + 5);
  const out = { verify: {}, malformed: {} };
  const L = new Stats(50_000); let n = 0; const t0 = performance.now(); const N = Number(args['s5-valid'] ?? 20000);
  for (let i = 0; i < N; i++) { const t = performance.now(); if (!verifyReceipt(pool[i % pool.length])) viol({ kind: 'valid-receipt-rejected', i }); L.add(performance.now() - t); n++; }
  out.verify.valid = { n, perSec: Math.round(n / ((performance.now() - t0) / 1000)), latencyMs: L.summary() };
  // seeded mutants: any textual change must not verify
  const hexFields = ['invoiceDigest', 'txHash', 'stealthAddress', 'signature', 'signerPublicKey']; const mut = {}; const nm = Number(args['s5-mutants'] ?? 20000); let accepted = 0; const L2 = new Stats(50_000);
  for (let i = 0; i < nm; i++) {
    const o = { ...pool[R.int(pool.length)] }; const kinds = ['flip-hex', 'case', 'drop', 'extra', 'type', 'amount', 'chain', 'time', 'proto', 'sigswap']; const k = R.pick(kinds); let changed = true;
    if (k === 'flip-hex') { const f = R.pick(hexFields); const s = o[f]; const p = 2 + R.int(s.length - 2); const c = s[p]; const d = '0123456789abcdef'.replace(c, '')[R.int(15)]; o[f] = s.slice(0, p) + d + s.slice(p + 1); }
    else if (k === 'case') { const f = R.pick(['invoiceDigest', 'txHash', 'signature', 'signerPublicKey']); const u = o[f].toUpperCase(); changed = u !== o[f]; o[f] = u; }
    else if (k === 'drop') delete o[R.pick(Object.keys(o))];
    else if (k === 'extra') o[`x${R.int(9)}`] = R.pick([1, 'a', null, {}]);
    else if (k === 'type') { const f = R.pick(Object.keys(o)); o[f] = R.pick([null, undefined, 0, [], {}, true, String(o[f]) + ' ']); }
    else if (k === 'amount') o.amountMinorUnits = R.pick(['0', '01', '-1', o.amountMinorUnits + '0', '1e3', String(2n ** 256n)]);
    else if (k === 'chain') o.chainId = R.pick([0, -1, 1.5, o.chainId + 1, '84532', 2 ** 53]);
    else if (k === 'time') o.issuedAt = R.pick([0, -5, 1.2, o.issuedAt + 1, Number.MAX_SAFE_INTEGER + 2, NaN]);
    else if (k === 'proto') { Object.defineProperty(o, '__proto__', { value: { a: 1 }, enumerable: true }); }
    else { o.signature = pool[R.int(pool.length)].signature; changed = o.signature !== pool.find((p) => p.invoiceDigest === o.invoiceDigest)?.signature; }
    const t = performance.now(); let res; try { res = verifyReceipt(o); } catch (e) { viol({ kind: 'verifyReceipt-threw', k, msg: String(e) }); continue; } L2.add(performance.now() - t);
    mut[k] = (mut[k] ?? 0) + 1; if (res && changed) { accepted++; viol({ kind: 'mutated-receipt-accepted', k, sample: JSON.stringify(o).slice(0, 400) }); }
  }
  out.verify.mutants = { n: nm, byKind: mut, accepted, latencyMs: L2.summary() };
  // fast-check arbitrary junk against both verifiers (seeded)
  const FN = Number(args['s5-fc'] ?? 30000); const t1 = performance.now(); let threw = 0, acceptedJunk = 0, digestValid = 0;
  const junk = fc.sample(fc.oneof(fc.anything(), fc.object({ maxDepth: 4 }), fc.jsonValue(), fc.string({ maxLength: 4000 })), { seed: SEED + 6, numRuns: FN });
  for (const j of junk) { try { if (verifyReceipt(j)) acceptedJunk++; } catch { threw++; } try { const r = await verifyReceiptDigest(j); if (r.verdict === 'valid') digestValid++; } catch { threw++; } }
  out.malformed.fastCheckJunk = { seed: SEED + 6, numRuns: FN, threw, acceptedByInvoiceSchemaVerify: acceptedJunk, validByUxReceipts: digestValid, ms: Math.round(performance.now() - t1) };
  if (threw) viol({ kind: 'verifier-threw-on-junk', threw }); if (acceptedJunk || digestValid) viol({ kind: 'junk-accepted', acceptedJunk, digestValid });
  // hostile structures
  const hostile = [(() => { const a = {}; a.a = a; return a; })(), { get signature() { throw new Error('getter'); } }, new Proxy({}, { get() { throw new Error('proxy'); }, ownKeys() { throw new Error('keys'); } }), 'x'.repeat(2_000_000), (() => { let d = {}; for (let i = 0; i < 5000; i++) d = { d }; return d; })(), Object.create({ signature: pool[0].signature }), [pool[0]], Symbol('s'), 10n, () => 1, new Date(), Object.assign(Object.create(null), pool[0])];
  const hostileNames = ['cyclic', 'throwing-getter', 'throwing-proxy-ownKeys', '2MB-string', 'depth-5000', 'inherited-signature', 'array', 'symbol', 'bigint', 'function', 'date', 'null-proto-VALID-receipt'];
  const hres = [];
  for (let i = 0; i < hostile.length; i++) {
    const h = hostile[i]; const row = { name: hostileNames[i], invoiceSchema: null, uxReceipts: null }; const expectValid = hostileNames[i].includes('VALID');
    try { row.invoiceSchema = verifyReceipt(h); } catch (e) { row.invoiceSchema = `THREW ${e.message}`.slice(0, 60); viol({ kind: 'invoice-schema-verifyReceipt-threw', name: row.name }); }
    if (row.invoiceSchema === true && !expectValid) viol({ kind: 'hostile-accepted', name: row.name });
    if (row.invoiceSchema === false && expectValid) viol({ kind: 'valid-null-proto-receipt-rejected' });
    try { row.uxReceipts = (await verifyReceiptDigest(h)).verdict; } catch (e) { row.uxReceipts = `THREW ${e.message}`.slice(0, 60); }
    hres.push(row);
  }
  out.malformed.hostileStructures = hres; // ux-receipts throw on a throwing Proxy is reported as finding F-M7-1 (not counted as a campaign violation)
  // vault malformed envelopes: must reject with a PortableVaultError, never mutate the store, vault stays usable
  const store = new CasStore(); const vault = await openVault(store, scope); await vault.archiveReceipt(pool[0], 1_700_000_000_000);
  const good = await vault.exportEncrypted(); const key = `${scope.sellerKeyId}:${scope.chainId}`; const snapshot = store.data.get(key); const parsed = JSON.parse(good); const MV = Number(args['s5-vault'] ?? 3000);
  const rej = {}; let accepted2 = 0; const L3 = new Stats(20_000);
  for (let i = 0; i < MV; i++) {
    let text; const k = R.int(9); const flipAt = (s, p) => s.slice(0, p) + (s[p] === 'a' ? 'b' : 'a') + s.slice(p + 1);
    if (k === 0) text = flipAt(good, R.int(good.length)); else if (k === 1) text = good.slice(0, R.int(good.length)); else if (k === 2) text = JSON.stringify({ ...parsed, ciphertext: flipAt(parsed.ciphertext, R.int(parsed.ciphertext.length)) });
    else if (k === 3) text = JSON.stringify({ ...parsed, iv: flipAt(parsed.iv, R.int(parsed.iv.length)) }); else if (k === 4) text = JSON.stringify({ ...parsed, salt: flipAt(parsed.salt, R.int(parsed.salt.length)) });
    else if (k === 5) text = JSON.stringify({ ...parsed, chainId: 1 + R.int(99999) }); else if (k === 6) text = Array.from({ length: R.int(300) }, () => String.fromCharCode(R.int(0x2fff))).join('');
    else if (k === 7) text = R.pick(['{}', '[]', 'null', '"x"', '{"__proto__":{}}', '{"format":"ghostpay-reconciliation","version":1}']); else text = good + ' '.repeat(R.int(4)) + R.pick(['', '\u0000', '}', ',']);
    const t = performance.now();
    try { await vault.previewImport(text); if (text !== good && text.trim() !== good) { accepted2++; viol({ kind: 'malformed-import-accepted', k, sample: text.slice(0, 120) }); } rej.accepted = (rej.accepted ?? 0) + 1; }
    catch (e) { const name = e?.constructor?.name; rej[name] = (rej[name] ?? 0) + 1; if (name !== 'PortableVaultError') viol({ kind: 'non-user-facing-error-class', name, message: String(e?.message).slice(0, 120), k, text: text.slice(0, 60) }); }
    L3.add(performance.now() - t);
  }
  try { await vault.previewImport('0'.repeat(CAPS.vaultBytes + 10)); viol({ kind: 'oversize-accepted' }); } catch (e) { rej.oversize = e?.constructor?.name; }
  if (store.data.get(key) !== snapshot) viol({ kind: 'store-mutated-by-rejected-import' });
  const still = await vault.readState(); if (still.receipts.length !== 1) viol({ kind: 'vault-unusable-after-malformed' });
  out.malformed.vaultImport = { n: MV, errorClasses: rej, acceptedMalformed: accepted2, latencyMs: L3.summary() };
  return { ...out, violations: v.length, violationSamples: v };
}

// ---------------- S6: long-running lifecycle soak ----------------
async function S6() {
  const total = Number(args.s6 ?? 1200); const epochS = Number(args['s6-epoch'] ?? 15); const wipeEvery = Number(args['s6-wipe'] ?? 5);
  const w = new World({ seed: SEED + 6, tabs: 3, workersPerTab: 2, scopes: 2, poolSize: CAPS.receipts + 100, mix: MIX, chaos: { intervalMs: 150 } });
  await w.init(); const r = rng(SEED + 66); w.store.jitter = jitterFor(SEED + 67); w.store.inject = () => { const x = r(); return x < 0.01 ? 'abort' : x < 0.02 ? 'lost-ack' : null; };
  const start = performance.now(); const heap = []; let epoch = 0, totalOps = 0, totalViol = 0, totalDead = 0; const e0cpu = process.cpuUsage(); let wipes = 0; const allLat = new Stats(200_000);
  while ((performance.now() - start) / 1000 < total) {
    w.cfg.epoch = epoch; w.resetMetrics(); const cpu0 = process.cpuUsage(); const t0 = performance.now();
    const left = total - (performance.now() - start) / 1000; await w.run({ seconds: Math.min(epochS, Math.max(1, left)) });
    const fin = await w.verifyFinal(); const s = w.summary(); global.gc?.(); const hu = process.memoryUsage();
    heap.push({ epoch, tSec: Math.round((performance.now() - start) / 1000), heapMB: Math.round(hu.heapUsed / 104857.6) / 10, rssMB: Math.round(hu.rss / 104857.6) / 10 });
    totalOps += s.ops; totalViol += s.violations; totalDead += s.deadlocks;
    for (const [, st] of w.latency) allLat.add(st.summary().p95);
    const cpu = process.cpuUsage(cpu0); const okOps = Object.entries(s.outcomes).filter(([k]) => /:ok$/.test(k)).reduce((a, [, c]) => a + c, 0);
    ck.write({ event: 'soak-epoch', stage: 'S6', epoch, elapsedSec: Math.round((performance.now() - start) / 1000), epochWallMs: Math.round(performance.now() - t0), ops: s.ops, okOps, violations: s.violations, violationSamples: s.violationSamples, unexpected: s.unexpectedErrors, deadlocks: s.deadlocks,
      latencyMs: Object.fromEntries(Object.entries(s.latencyMs).map(([k, x]) => [k, { n: x.n, p50: x.p50, p95: x.p95, max: x.max }])), store: s.store, chaos: s.chaos, final: fin, heap: heap.at(-1), cpuMs: Math.round((cpu.user + cpu.system) / 1000), outcomes: s.outcomes });
    console.log(`[S6] epoch ${epoch} t=${heap.at(-1).tSec}s ops=${s.ops} ok=${okOps} viol=${s.violations} heap=${heap.at(-1).heapMB}MB`);
    epoch++;
    if (epoch % wipeEvery === 0) { w.store.data.clear(); w.resetModel(); wipes++; }
  }
  // heap trend (least squares over post-warmup epochs, MB per hour)
  const pts = heap.slice(Math.min(3, heap.length - 1)); let slope = 0; if (pts.length > 2) { const n = pts.length, mx = pts.reduce((a, p) => a + p.tSec, 0) / n, my = pts.reduce((a, p) => a + p.heapMB, 0) / n; slope = pts.reduce((a, p) => a + (p.tSec - mx) * (p.heapMB - my), 0) / pts.reduce((a, p) => a + (p.tSec - mx) ** 2, 0) * 3600; }
  const cpu = process.cpuUsage(e0cpu);
  return { achievedSeconds: Math.round((performance.now() - start) / 1000), epochs: epoch, wipes, ops: totalOps, violations: totalViol, deadlocks: totalDead, heapTrendMBPerHour: Math.round(slope * 10) / 10, heapSeries: heap.filter((_, i) => i % Math.ceil(heap.length / 12) === 0 || i === heap.length - 1), cpuMs: Math.round((cpu.user + cpu.system) / 1000) };
}

const table = { S1, S2, S3, S4, S5, S6 };
const want = (args.stages ?? 'S1,S2,S3,S4,S5').split(',');
const results = {};
for (const s of want) results[s] = await stage(s, table[s]);
const totalViolations = Object.values(results).reduce((a, r) => a + (r.violations ?? 0) + (r.error ? 1 : 0), 0);
ck.write({ event: 'run-end', stages: want, totalViolations });
// Automation must not read a failed run as a pass (M5 R4-09): any violation, stage error or deadlock exits 1.
if (totalViolations > 0) { console.error(`FAIL: ${totalViolations} violation(s); see ${OUT}`); process.exitCode = 1; }
console.log('checkpoint file:', OUT);
