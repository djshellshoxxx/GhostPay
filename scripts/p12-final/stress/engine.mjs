// Concurrent workload engine with an exact per-key possibility model (disjoint key ownership per worker).
import { als, CAPS, Model, SCOPES, SessionSwitched, Stats, CasStore, api, classify, newVault, openVault, receiptPool, recordFor, rng, sleep, tick, view } from './lib.mjs';
import { verifyReceipt } from '../../../packages/invoice-schema/dist/index.js';

const scopeKey = (s) => `${s.sellerKeyId}:${s.chainId}`;
export const IMPORT_BASE = 1_000_000; // multiple of any worker count used (<=8 divides 1e6? 1,2,4,5,8 yes)

export class World {
  /** cfg: {seed, tabs, workersPerTab, scopes(1|2), poolSize, store, chaos, mix, opWatchdogMs} */
  constructor(cfg) {
    this.cfg = cfg; this.store = cfg.store ?? new CasStore();
    this.W = cfg.tabs * cfg.workersPerTab;
    this.scopes = SCOPES.slice(0, cfg.scopes ?? 1);
    this.models = this.scopes.map(() => ({ rc: new Model(), rec: new Model() }));
    this.pools = this.scopes.map((s) => receiptPool(s.chainId, cfg.poolSize));
    this.sig2idx = this.scopes.map((_, i) => new Map(this.pools[i].map((r, j) => [r.signature, j])));
    this.recIds = this.scopes.map(() => new Map()); // id -> n  (grown lazily)
    this.counters = new Array(this.W).fill(0);
    this.latency = new Map(); this.outcomes = {}; this.violations = []; this.unexpected = []; this.opCount = 0;
    this.deadlocks = 0; this.stop = false; this.tabs = [];
    for (let t = 0; t < cfg.tabs; t++) this.tabs.push({ id: t, sessionDown: false, scopeIdx: 0, vault: null, ops: 0 });
  }
  async init() {
    for (const tab of this.tabs) await this.openTab(tab, 0);
  }
  guardFor(tab) { return () => { if (tab.sessionDown) throw new SessionSwitched(); }; }
  async openTab(tab, scopeIdx) {
    tab.scopeIdx = scopeIdx;
    tab.vault = newVault(view(this.store, { sessionDown: () => tab.sessionDown }), this.scopes[scopeIdx], this.guardFor(tab));
    await tab.vault.unlockWith();
  }
  violation(v) { if (this.violations.length < 50) this.violations.push(v); this.vcount = (this.vcount ?? 0) + 1; }
  lat(op, ms) { let s = this.latency.get(op); if (!s) this.latency.set(op, (s = new Stats(100_000))); s.add(ms); }
  out(op, o) { const k = `${op}:${o}`; this.outcomes[k] = (this.outcomes[k] ?? 0) + 1; }
  async guarded(op, fn, expect) {
    const t0 = performance.now(); let timer; const ctx = { commits: 0 };
    const wd = new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('watchdog'), { watchdog: true })), this.cfg.opWatchdogMs ?? 120_000); });
    try { const r = await Promise.race([als.run(ctx, fn), wd]); return { ok: true, r }; }
    catch (e) {
      if (e.watchdog) { this.deadlocks++; this.violation({ kind: 'deadlock-watchdog', op }); return { ok: false, outcome: 'ambiguous', reason: 'watchdog', e }; }
      const reason = classify(e); const expected = expect?.test(String(e?.code ?? '') + String(e?.message)) === true;
      if (reason === 'unexpected' && !expected) {
        // An unclassified error is a failure of the run, not a not-committed outcome (M5 R4-09 / U4 recheck).
        if (this.unexpected.length < 10) this.unexpected.push({ op, name: e?.name, code: e?.code, message: String(e?.message).slice(0, 200) });
        this.violation({ kind: 'unexpected-error', op, code: e?.code, message: String(e?.message).slice(0, 200) });
      }
      // Exact commit attribution: a failure after this operation's own commit (lost ack, post-commit guard) still applied.
      if (reason === 'ambiguous') this._amb = true;
      return { ok: false, outcome: ctx.commits > 0 ? 'committed' : 'notcommitted', reason: expected ? 'expected-reject' : reason, e };
    } finally { clearTimeout(timer); const ms = performance.now() - t0; this.lat(op, ms); this.opCount++; }
  }
  owner(w) { return (k) => { const n = Number(k.slice(2)); return n % this.W === w; }; }

  async runOp(w, rand) {
    const tab = this.tabs[Math.floor(w / this.cfg.workersPerTab)];
    const vault = tab.vault, si = tab.scopeIdx, scope = this.scopes[si], M = this.models[si], pool = this.pools[si];
    const mix = this.cfg.mix;
    const total = Object.values(mix).reduce((a, b) => a + b, 0);
    let x = rand() * total; let op = 'read';
    for (const [k, wt] of Object.entries(mix)) { x -= wt; if (x < 0) { op = k; break; } }
    const mine = (n) => n % this.W === w;
    const ownedIdx = () => { let i; do { i = rand.int(pool.length); } while (!mine(i)); return i; };
    // Model update per key; outcome counted once per operation (an import touches 6 keys).
    const applyKey = (model, key, intended, r) => model.apply(key, intended, r.ok ? 'ok' : r.outcome);
    const apply = (model, key, intended, r) => { applyKey(model, key, intended, r); this.out(op, r.ok ? 'ok' : `${r.outcome}/${r.reason}`); };
    if (op === 'archive' || op === 'remove') {
      const i = ownedIdx(); const key = `r:${i}`;
      const r = await this.guarded(op, () => (op === 'archive' ? vault.archiveReceipt(pool[i], 1_700_000_000_000) : vault.removeReceipt(pool[i].signature)));
      apply(M.rc, key, op === 'archive' ? 'in' : 'out', r);
    } else if (op === 'saveRec') {
      const n = w + this.W * this.counters[w]++; const key = `c:${n}`;
      const r = await this.guarded(op, () => vault.save(recordFor(scope, n)));
      apply(M.rec, key, 'in', r);
    } else if (op === 'read' || op === 'exportReceipts' || op === 'exportEnc') {
      const r = await this.guarded(op, async () => {
        if (op === 'read') return this.presentFrom(await vault.readState(), si);
        if (op === 'exportReceipts') { const arr = JSON.parse(await vault.exportReceipts()); const s = new Set(); for (const e of arr) { if (!verifyReceipt(e)) this.violation({ kind: 'exported-receipt-invalid', op }); s.add(`r:${this.sig2idx[si].get(e.signature)}`); } if (s.size !== arr.length) this.violation({ kind: 'duplicate-in-export', op }); return { rc: s, rec: null }; }
        const text = await vault.exportEncrypted();
        const scratch = await openVault(new CasStore(false), scope);
        await scratch.activateImport(await scratch.previewImport(text));
        return this.presentFrom(await scratch.readState(), si);
      });
      this.out(op, r.ok ? 'ok' : `${r.outcome}/${r.reason}`);
      if (r.ok) {
        for (const v of M.rc.check(r.r.rc, this.owner(w))) this.violation({ ...v, op, scope: si, worker: w });
        if (r.r.rec) for (const v of M.rec.check(r.r.rec, this.owner(w))) this.violation({ ...v, op, scope: si, worker: w, space: 'records' });
      }
    } else if (op === 'import') {
      const idxs = new Set(); while (idxs.size < 4) idxs.add(ownedIdx());
      const recNs = [0, 1].map(() => IMPORT_BASE * this.W + w + this.W * this.counters[w]++);
      let phase = 'build';
      const r = await this.guarded(op, async () => {
        const scratch = await openVault(new CasStore(false), scope);
        for (const i of idxs) await scratch.archiveReceipt(pool[i], 1_700_000_000_000);
        for (const n of recNs) await scratch.save(recordFor(scope, n));
        const text = await scratch.exportEncrypted();
        phase = 'preview'; const preview = await vault.previewImport(text);
        if (preview.receiptCount !== idxs.size || preview.recordCount !== recNs.length) this.violation({ kind: 'preview-count-mismatch', preview });
        phase = 'activate'; await vault.activateImport(preview);
      });
      if (r.ok || phase === 'activate') {
        for (const i of idxs) applyKey(M.rc, `r:${i}`, 'in', r);
        for (const n of recNs) applyKey(M.rec, `c:${n}`, 'in', r);
        this.out(op, r.ok ? 'ok' : `${r.outcome}/${r.reason}`);
      }
      else this.out(op, `${r.outcome}/${r.reason}-pre`);
    } else if (op === 'crossScope' && this.scopes.length > 1) {
      const other = this.pools[1 - si]; const i = rand.int(other.length);
      const r = await this.guarded(op, () => vault.archiveReceipt(other[i], 1_700_000_000_000), /AnotherScope/);
      if (r.ok) this.violation({ kind: 'cross-scope-receipt-accepted', op, scope: si });
      this.out(op, r.ok ? 'ACCEPTED' : `${r.outcome}/${r.reason}`);
    } else if (op === 'wrongKey') {
      if (!(this.store.data.get(scopeKey(scope)))) return;
      const before = this.store.data.get(scopeKey(scope));
      const wk = await openVault(view(this.store, {}), scope, undefined, 99);
      const r = await this.guarded(op, () => wk.archiveReceipt(pool[0], 1_700_000_000_000), /couldNotDecrypt/);
      if (r.ok) this.violation({ kind: 'wrong-key-write-accepted', op });
      this.out(op, r.ok ? 'ACCEPTED' : `${r.outcome}/${r.reason}`); void before;
    }
    tab.ops++;
    if (this._amb) { this._amb = false; await sleep(3); }
  }
  presentFrom(state, si) {
    const rc = new Set(); const rec = new Set();
    if (new Set(state.receipts.map((e) => e.receipt.signature)).size !== state.receipts.length) this.violation({ kind: 'duplicate-receipts-in-state' });
    if (new Set(state.records.map((e) => e.id)).size !== state.records.length) this.violation({ kind: 'duplicate-records-in-state' });
    if (state.receipts.length > CAPS.receipts) this.violation({ kind: 'receipt-cap-exceeded', n: state.receipts.length });
    if (state.records.length > CAPS.records) this.violation({ kind: 'record-cap-exceeded', n: state.records.length });
    for (const e of state.receipts) { const j = this.sig2idx[si].get(e.receipt.signature); if (j === undefined) this.violation({ kind: 'foreign-receipt-present' }); else rc.add(`r:${j}`); }
    const ids = this.recIds[si];
    for (const e of state.records) { let n = ids.get(e.id); if (n === undefined) { const m = /:0x([0-9a-f]{64}):0x/.exec(e.id); n = m ? parseInt(m[1], 16) - 0x1000 : -1; ids.set(e.id, n); } if (n < 0) this.violation({ kind: 'foreign-record-present' }); else rec.add(`c:${n}`); }
    return { rc, rec };
  }

  /** Run workers (+ optional chaos) until deadline (ms epoch) or opsLimit total. */
  async run({ seconds, opsLimit = Infinity }) {
    const end = performance.now() + seconds * 1000; this.stop = false; const startOps = this.opCount;
    const workers = [];
    for (let w = 0; w < this.W; w++) {
      const rand = rng(this.cfg.seed * 1000 + w * 7919 + (this.cfg.epoch ?? 0) * 104729);
      workers.push((async () => { while (!this.stop && performance.now() < end && this.opCount - startOps < opsLimit) { try { await this.runOp(w, rand); } catch (e) { this.violation({ kind: 'runner-exception', message: String(e?.stack ?? e).slice(0, 300) }); } if (this.cfg.thinkMs) await sleep(rand.int(this.cfg.thinkMs)); } })());
    }
    const chaosP = this.cfg.chaos ? this.chaosLoop(end, startOps, opsLimit) : Promise.resolve();
    await Promise.all(workers); this.stop = true; await chaosP;
  }
  async chaosLoop(end, startOps, opsLimit) {
    const rand = rng(this.cfg.seed * 31 + 5 + (this.cfg.epoch ?? 0));
    const c = this.cfg.chaos; this.chaosStats = this.chaosStats ?? { sessionFlips: 0, relocks: 0, scopeSwitches: 0, lockedProbeRejected: 0 };
    while (performance.now() < end && this.opCount - startOps < opsLimit && !this.stop) {
      await sleep(rand.int(c.intervalMs) + 1);
      const tab = rand.pick(this.tabs); const a = rand();
      try {
        if (a < 0.4) { tab.sessionDown = true; this.chaosStats.sessionFlips++; await sleep(rand.int(15)); tab.sessionDown = false; }
        else if (a < 0.8 || this.scopes.length < 2) {
          tab.vault.lock(); this.chaosStats.relocks++;
          // An operation started right after lock() must be rejected, never succeed.
          const p1 = tab.vault.archiveReceipt(this.pools[tab.scopeIdx][0], 1_700_000_000_000).then(() => 'ACCEPTED', () => 'rejected');
          const p2 = tab.vault.read().then(() => 'ACCEPTED', () => 'rejected');
          const [a1, a2] = await Promise.all([p1, p2]);
          if (a1 !== 'rejected' || a2 !== 'rejected') this.violation({ kind: 'op-succeeded-while-locked', archive: a1, read: a2 }); else this.chaosStats.lockedProbeRejected++;
          await sleep(rand.int(5)); tab.sessionDown = false; await tab.vault.unlockWith();
        } else { tab.vault.lock(); this.chaosStats.scopeSwitches++; await this.openTab(tab, 1 - tab.scopeIdx); }
      } catch (e) { tab.sessionDown = false; try { await tab.vault.unlockWith(); } catch { /* retried next chaos tick */ } }
    }
    for (const tab of this.tabs) { tab.sessionDown = false; }
  }
  /** Quiesced verification with a clean handle: no guard, no injected failures. */
  async verifyFinal() {
    const saved = { inject: this.store.inject, jitter: this.store.jitter, budget: this.store.budget };
    this.store.inject = null; this.store.jitter = null; this.store.budget = Infinity;
    const res = []; const store = this.store;
    for (let si = 0; si < this.scopes.length; si++) {
      const v = await openVault(store, this.scopes[si]); const st = await v.readState(); const p = this.presentFrom(st, si);
      const M = this.models[si]; const viol = [...M.rc.check(p.rc), ...M.rec.check(p.rec)];
      for (const x of viol) this.violation({ ...x, phase: 'final', scope: si });
      let maybeIn = 0, defIn = 0; for (const s of M.rc.poss.values()) { if (s.has('in')) maybeIn++; if (s.size === 1 && s.has('in')) defIn++; }
      res.push({ scope: si, receipts: st.receipts.length, records: st.records.length, readOnly: st.readOnly, modelReceiptsDefiniteIn: defIn, modelReceiptsMaybeIn: maybeIn, violations: viol.length });
      // The ciphertext in the store must also re-export/import losslessly.
      const text = await v.exportEncrypted(); const scratch = await openVault(new CasStore(false), this.scopes[si]);
      await scratch.activateImport(await scratch.previewImport(text)); const s2 = await scratch.readState();
      if (s2.receipts.length !== st.receipts.length || s2.records.length !== st.records.length) this.violation({ kind: 'final-export-import-mismatch', scope: si });
    }
    Object.assign(this.store, saved);
    return res;
  }
  resetMetrics() { this.latency = new Map(); this.outcomes = {}; this.violations = []; this.vcount = 0; this.unexpected = []; this.opCount = 0; this.deadlocks = 0; this.chaosStats = undefined; for (const k of Object.keys(this.store.c)) this.store.c[k] = 0; this.store.peakBytes = this.store.bytes(); }
  resetModel() { for (const m of this.models) { m.rc.reset(); m.rec.reset(); } }
  summary() {
    const lat = {}; for (const [k, s] of this.latency) lat[k] = s.summary();
    return { ops: this.opCount, latencyMs: lat, outcomes: this.outcomes, violations: this.vcount ?? 0, violationSamples: this.violations.slice(0, 10), unexpectedErrors: this.unexpected,
      deadlocks: this.deadlocks, store: { ...this.store.c, bytes: this.store.bytes(), peakBytes: this.store.peakBytes }, chaos: this.chaosStats };
  }
}
