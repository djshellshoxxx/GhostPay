#!/usr/bin/env node
// C3 vault-state-machine: fast-check model-based commands over 3 ReconciliationVault handles sharing one CAS store,
// with fault injection (CAS conflict, thrown write, lost ack, external concurrent writer, session lock mid-operation).
// node scripts/p12-final/fuzz/c3-vault-state-machine.mjs --seed 20261209 --runs 5000
import fc from 'fast-check';
import { distInfo, distPath, gitHead, importDist, runCampaign } from '../lib/harness.mjs';
import { syntheticKey } from '../lib/prng.mjs';
import { MemoryCasStore, makeArchivedReceipt, makeScope, openText, scopeKey } from '../lib/vaultfix.mjs';

const INVARIANTS = [
  'I1 committed receipts are never lost or duplicated: observed store state equals the model after every command',
  'I2 failed operations never report success; a rejected operation (locked, stale/foreign preview, invalid receipt, fault) leaves the store unchanged except for acknowledged-uncertain faults (throw-after) where state is exactly before or after',
  'I3 every thrown error is a PortableVaultError, an injected fault error or the injected session-ended error',
  'I4 an exported backup decrypts (independent opener) to exactly the receipts committed at export time',
  'I5 activateImport merges exactly the backup receipts (union, first-seen archivedAt preserved); a preview is single-use, per-handle and invalidated by lock/unlock',
  'I6 every archived receipt in the store verifies (verifyReceipt) and signatures are unique',
  'I2-liveness an archive/remove/activate the model expects to succeed (unlocked, valid preview, fault none | one conflict | lost-ack-false | lost-ack-then-conflict | external concurrent writer; each is absorbed by the 4-attempt CAS retry) must not throw; only conflict4 (retries exhausted), throw-before, session-lock (all three modelled as must-fail) and throw-after (acknowledged-uncertain: the write may be applied while the call rejects) may fail',
];

const VAULT_DIST = process.env.P12F_VAULT_DIST ?? distPath('packages/ux-vault/dist/portable.js');
const dist = await importDist(VAULT_DIST);
const inv = await importDist(distPath('packages/invoice-schema/dist/index.js'));
const api = dist.createReconciliationApi();
const { PortableVaultError } = dist;
const HANDLES = 3;

class SessionEnded extends Error { constructor() { super('session ended (injected)'); this.name = 'SessionEnded'; } }

await runCampaign({
  campaign: 'c3-vault-state-machine',
  invariants: INVARIANTS,
  defaults: { runs: 5000, maxMs: 8 * 60 * 1000 },
  async body(ctx) {
    const key = syntheticKey(ctx.seed, 'c3-key');
    const signKey = syntheticKey(ctx.seed, 'c3-sign');
    const setupRng = ctx.rng('setup');
    const scope = makeScope(setupRng, 8453);
    const KEY = scopeKey(scope);
    const pool = Array.from({ length: 6 }, (_, i) => makeArchivedReceipt(setupRng.child(`r${i}`), scope, (p, k) => inv.signReceipt(p, k), signKey).receipt);
    // a receipt with a corrupted signature (same payload) must never be archivable
    const tampered = { ...pool[0], signature: pool[1].signature };
    const tamperedChain = inv.signReceipt({ invoiceDigest: `0x${'11'.repeat(32)}`, chainId: scope.chainId + 1, txHash: `0x${'22'.repeat(32)}`, stealthAddress: `0x${'33'.repeat(20)}`, asset: 'native', amountMinorUnits: '5', issuedAt: 1_700_000_000 }, signKey);

    const isAllowed = (e) => e instanceof PortableVaultError || e instanceof SessionEnded || (e instanceof Error && /\(injected\)|write fault/.test(e.message));
    const sigs = (state) => state.map((x) => x.sig);

    async function observe(real) {
      const text = real.store.data.get(KEY);
      if (text === undefined) return [];
      const doc = JSON.parse(await openText(text, scope, key));
      return doc.receipts.map((e) => ({ sig: e.receipt.signature, at: e.archivedAt, receipt: e.receipt }));
    }
    const applyArchive = (state, r, at) => (state.some((x) => x.sig === r.signature) ? state : [...state, { sig: r.signature, at }]);
    const applyRemove = (state, sig) => state.filter((x) => x.sig !== sig);
    const applyMerge = (state, backup) => { let out = state; for (const x of backup) if (!out.some((y) => y.sig === x.sig)) out = [...out, x]; return out; };
    const eqState = (a, b) => a.length === b.length && a.every((x, i) => x.sig === b[i].sig && x.at === b[i].at);
    const fmt = (s) => s.map((x) => `${x.sig.slice(0, 6)}@${x.at}`).join(',');

    function makeReal() {
      const store = new MemoryCasStore(ctx.selftest);
      const lockedMid = Array(HANDLES).fill(false);
      const vaults = Array.from({ length: HANDLES }, (_, h) => new api.ReconciliationVault(store, scope, () => { if (lockedMid[h]) throw new SessionEnded(); }, () => 1_800_000_000_000));
      return { store, vaults, lockedMid };
    }
    async function unlockAll(real) { for (const v of real.vaults) await v.unlock(Uint8Array.from(key)); }

    // Executes one write-ish operation under an optional fault; verifies the transition against the model.
    async function exec(m, r, { h, fault, interfere, name, op, expectOk, expected, uncertainOk }) {
      ctx.count('steps');
      const before = await observe(r);
      if (!eqState(before, m.state)) { ctx.fail('I1', `model/store diverged before ${name}: model=[${fmt(m.state)}] store=[${fmt(before)}]`, undefined); m.state = before; }
      let interfered = null;
      r.store.faults = [];
      r.store.onBeforeCas = undefined;
      const faults = { none: [], conflict: ['conflict'], conflict4: ['conflict', 'conflict', 'conflict', 'conflict'], 'throw-before': ['throw-before'], 'throw-after': ['throw-after'], 'lost-ack-false': ['lost-ack-false'], 'lost-ack-then-conflict': ['lost-ack-false', 'conflict'], 'session-lock': [], external: [] }[fault] ?? [];
      if (fault === 'external' || fault === 'session-lock') {
        let fired = false;
        r.store.onBeforeCas = async () => {
          if (fired) return; fired = true;
          if (fault === 'session-lock') { r.lockedMid[h] = true; return; }
          const other = (h + 1) % HANDLES; const pr = pool[(m.step + 3) % pool.length];
          const saved = r.store.faults; r.store.faults = [];
          const hook = r.store.onBeforeCas; r.store.onBeforeCas = undefined;
          try { await r.vaults[other].archiveReceipt(pr, 1_700_000_000_000 + m.step); interfered = pr; } catch { interfered = null; }
          r.store.onBeforeCas = hook; r.store.faults = saved;
        };
      } else r.store.faults = [...faults];
      let ok = false; let thrown; let result;
      try { result = await op(); ok = true; } catch (e) { thrown = e; }
      r.store.faults = []; r.store.onBeforeCas = undefined; r.lockedMid[h] = false;
      const after = await observe(r);
      const baseline = interfered ? applyArchive(before, interfered, 1_700_000_000_000 + m.step) : before;
      if (ok) {
        ctx.count(`ok:${name}`);
        if (!expectOk) ctx.fail('I2', `${name} reported success but model says it must fail (fault=${fault})`, undefined);
        const want = expected(baseline);
        if (!eqState(after, want)) ctx.fail('I1', `${name} success but store=[${fmt(after)}] expected=[${fmt(want)}] (fault=${fault}, interfered=${interfered !== null})`, undefined);
      } else {
        ctx.count(`fail:${name}:${thrown?.code ?? thrown?.name}`);
        // Liveness: the failure is only legitimate when the model expected it (locked handle, stale/foreign/used preview, invalid receipt,
        // retries exhausted, thrown-before write, session ended) or the fault is acknowledged-uncertain (throw-after). Otherwise the
        // operation was refused although the CAS retry loop must absorb the injected fault (or concurrent writer).
        if (expectOk && !uncertainOk) ctx.fail('I2-liveness', `${name} was refused (${thrown?.code ?? thrown?.name}) but the model expects success (fault=${fault}, interfered=${interfered !== null}, before=[${fmt(baseline)}])`, undefined);
        else if (expectOk) ctx.count(`uncertain-fault-failure:${name}`);
        else ctx.count(`expected-failure:${name}`);
        if (!isAllowed(thrown)) ctx.fail('I3', `${name} threw ${thrown?.name}: ${thrown?.message}`, undefined);
        const unchanged = eqState(after, baseline);
        const applied = expectOk && eqState(after, expected(baseline));
        if (!(unchanged || (uncertainOk && applied))) ctx.fail('I2', `${name} failed (${thrown?.code ?? thrown?.name}, fault=${fault}) but store changed: before=[${fmt(baseline)}] after=[${fmt(after)}]`, undefined);
        if (fault === 'external' && interfered === null && !unchanged && !applied) ctx.fail('I2', 'external fault changed state unexpectedly', undefined);
      }
      // global per-state invariants
      if (new Set(sigs(after)).size !== after.length) ctx.fail('I6', `duplicate receipt signatures stored [${fmt(after)}]`, undefined);
      for (const x of after) if (!inv.verifyReceipt(x.receipt)) ctx.fail('I6', 'stored receipt does not verify', x.sig);
      m.state = after;
      return { ok, result, thrown };
    }

    class Archive { constructor(h, i, fault, interfere) { Object.assign(this, { h, i, fault, interfere }); } check() { return true; }
      toString() { return `archive(h${this.h}, r${this.i}, ${this.fault})`; }
      async run(m, r) { m.step++; const rc = pool[this.i]; const at = 1_700_000_000_000 + m.step; const unlocked = m.unlocked[this.h];
        await exec(m, r, { h: this.h, fault: this.fault, name: 'archive', op: () => r.vaults[this.h].archiveReceipt(rc, at), expectOk: unlocked && !['conflict4', 'throw-before', 'session-lock'].includes(this.fault), uncertainOk: this.fault === 'throw-after', expected: (s) => applyArchive(s, rc, at) }); } }
    class ArchiveBad { constructor(h, which) { Object.assign(this, { h, which }); } check() { return true; } toString() { return `archiveInvalid(h${this.h}, ${this.which})`; }
      async run(m, r) { m.step++; const rc = this.which === 0 ? tampered : this.which === 1 ? tamperedChain : { ...pool[2], chainId: 'x' };
        await exec(m, r, { h: this.h, fault: 'none', name: 'archive-invalid', op: () => r.vaults[this.h].archiveReceipt(rc, 1_700_000_000_000), expectOk: false, expected: (s) => s }); } }
    class Remove { constructor(h, i, fault) { Object.assign(this, { h, i, fault }); } check() { return true; } toString() { return `remove(h${this.h}, r${this.i}, ${this.fault})`; }
      async run(m, r) { m.step++; const sig = pool[this.i].signature; const unlocked = m.unlocked[this.h];
        await exec(m, r, { h: this.h, fault: this.fault, name: 'remove', op: () => r.vaults[this.h].removeReceipt(sig), expectOk: unlocked && !['conflict4', 'throw-before', 'session-lock'].includes(this.fault), uncertainOk: this.fault === 'throw-after', expected: (s) => applyRemove(s, sig) }); } }
    class Export { constructor(h) { this.h = h; } check() { return true; } toString() { return `exportBackup(h${this.h})`; }
      async run(m, r) { m.step++; ctx.count('steps'); const before = await observe(r);
        try { const text = await r.vaults[this.h].exportEncrypted(); if (!m.unlocked[this.h]) ctx.fail('I2', 'exportEncrypted succeeded on a locked handle', undefined);
          const doc = JSON.parse(await openText(text, scope, key)); const got = doc.receipts.map((e) => ({ sig: e.receipt.signature, at: e.archivedAt }));
          if (!eqState(got, before.map((x) => ({ sig: x.sig, at: x.at })))) ctx.fail('I4', `backup receipts [${fmt(got)}] != committed [${fmt(before)}]`, undefined);
          m.backups.push(before.map((x) => ({ sig: x.sig, at: x.at, receipt: x.receipt }))); m.backupTexts.push(text); ctx.count('ok:export');
          const after = await observe(r); if (!eqState(after, before)) ctx.fail('I2', 'export changed state', undefined);
        } catch (e) { if (m.unlocked[this.h]) ctx.fail('I2', `export failed on unlocked handle: ${e?.name} ${e?.code}`, undefined); if (!isAllowed(e)) ctx.fail('I3', `export threw ${e?.name}: ${e?.message}`, undefined); ctx.count('fail:export'); } } }
    class Preview { constructor(h, b) { Object.assign(this, { h, b }); } check(m) { return m.backups.length > 0; } toString() { return `preview(h${this.h}, backup${this.b})`; }
      async run(m, r) { m.step++; ctx.count('steps'); const bi = this.b % m.backups.length; const before = await observe(r);
        try { const p = await r.vaults[this.h].previewImport(m.backupTexts[bi]); if (!m.unlocked[this.h]) ctx.fail('I2', 'previewImport succeeded on locked handle', undefined);
          if (p.receiptCount !== m.backups[bi].length) ctx.fail('I5', `preview receiptCount ${p.receiptCount} != ${m.backups[bi].length}`, undefined);
          m.previews.push({ h: this.h, epoch: m.epoch[this.h], bi, p, used: false }); ctx.count('ok:preview');
        } catch (e) { if (m.unlocked[this.h]) ctx.fail('I2', `preview failed on unlocked handle: ${e?.name} ${e?.code}`, undefined); if (!isAllowed(e)) ctx.fail('I3', `preview threw ${e?.name}: ${e?.message}`, undefined); ctx.count('fail:preview'); }
        const after = await observe(r); if (!eqState(after, before)) ctx.fail('I2', 'preview changed state', undefined); } }
    class Activate { constructor(h, pIdx, fault) { Object.assign(this, { h, pIdx, fault }); } check(m) { return m.previews.length > 0; } toString() { return `activate(h${this.h}, preview${this.pIdx}, ${this.fault})`; }
      async run(m, r) { m.step++; const pv = m.previews[this.pIdx % m.previews.length]; const backup = m.backups[pv.bi];
        const valid = pv.h === this.h && pv.epoch === m.epoch[this.h] && !pv.used && m.unlocked[this.h];
        const res = await exec(m, r, { h: this.h, fault: this.fault, name: 'activate', op: () => r.vaults[this.h].activateImport(pv.p), expectOk: valid && !['conflict4', 'throw-before', 'session-lock'].includes(this.fault), uncertainOk: this.fault === 'throw-after', expected: (s) => applyMerge(s, backup) });
        if (res.ok) pv.used = true; } }
    class LockCmd { constructor(h, lock) { Object.assign(this, { h, lock }); } check() { return true; } toString() { return `${this.lock ? 'lock' : 'unlock'}(h${this.h})`; }
      async run(m, r) { m.step++; ctx.count('steps'); if (this.lock) r.vaults[this.h].lock(); else await r.vaults[this.h].unlock(Uint8Array.from(key)); m.unlocked[this.h] = !this.lock; m.epoch[this.h]++; } }
    class ReadCheck { constructor(h) { this.h = h; } check() { return true; } toString() { return `readState(h${this.h})`; }
      async run(m, r) { m.step++; ctx.count('steps'); const s = await observe(r);
        try { const st = await r.vaults[this.h].readState(); if (!m.unlocked[this.h]) ctx.fail('I2', 'readState succeeded while locked', undefined);
          const got = st.receipts.map((e) => ({ sig: e.receipt.signature, at: e.archivedAt })); if (!eqState(got, s.map((x) => ({ sig: x.sig, at: x.at })))) ctx.fail('I1', `readState [${fmt(got)}] != store [${fmt(s)}]`, undefined);
          const json = await r.vaults[this.h].exportReceipts(); const arr = JSON.parse(json); if (arr.length !== s.length) ctx.fail('I1', 'exportReceipts length differs from store', undefined);
        } catch (e) { if (m.unlocked[this.h]) ctx.fail('I2', `readState failed on unlocked handle: ${e?.name} ${e?.code}: ${e?.message}`, undefined); if (!isAllowed(e)) ctx.fail('I3', `read threw ${e?.name}`, undefined); } } }

    const hA = fc.integer({ min: 0, max: HANDLES - 1 });
    const rA = fc.integer({ min: 0, max: pool.length - 1 });
    const faultA = fc.constantFrom('none', 'none', 'none', 'none', 'conflict', 'conflict4', 'throw-before', 'throw-after', 'lost-ack-false', 'lost-ack-then-conflict', 'external', 'session-lock');
    const cmds = [
      fc.tuple(hA, rA, faultA).map(([h, i, f]) => new Archive(h, i, f)),
      fc.tuple(hA, rA, faultA).map(([h, i, f]) => new Archive(h, i, f)),
      fc.tuple(hA, fc.integer({ min: 0, max: 2 })).map(([h, w]) => new ArchiveBad(h, w)),
      fc.tuple(hA, rA, faultA).map(([h, i, f]) => new Remove(h, i, f)),
      hA.map((h) => new Export(h)),
      fc.tuple(hA, fc.nat(50)).map(([h, b]) => new Preview(h, b)),
      fc.tuple(hA, fc.nat(50), faultA).map(([h, p, f]) => new Activate(h, p, f)),
      fc.tuple(hA, fc.boolean()).map(([h, l]) => new LockCmd(h, l)),
      hA.map((h) => new ReadCheck(h)),
    ];

    const property = fc.asyncProperty(fc.commands(cmds, { maxCommands: 24, size: 'max' }), async (commands) => {
      const real = makeReal(); await unlockAll(real);
      const model = { state: [], step: 0, unlocked: Array(HANDLES).fill(true), epoch: Array(HANDLES).fill(1), backups: [], backupTexts: [], previews: [] };
      const failuresBefore = ctx.failures;
      await fc.asyncModelRun(() => ({ model, real }), commands);
      ctx.count('sequences');
      if (ctx.failures !== failuresBefore) throw new Error(`invariant violation(s) in sequence: ${commands.toString().slice(0, 600)}`);
    });

    let remaining = ctx.runs; let seed = ctx.seed; let restarts = 0; const counterexamples = []; let sequencesRun = 0;
    const stepsBefore = () => ctx.counters.steps ?? 0;
    while (remaining > 0 && !ctx.timeUp() && restarts < 6) {
      const chunk = Math.min(remaining, 500);
      const failuresBefore = ctx.failures; const countsBefore = { ...ctx.failureCounts }; const seqBefore = ctx.counters.sequences ?? 0;
      const details = await fc.check(property, { seed, numRuns: chunk, interruptAfterTimeLimit: Math.max(1000, ctx.deadline - Date.now()) });
      if (details.failed) {
        // numRuns counts the failing run; the shrink re-executions inflate failure counters, so collapse them to one finding.
        const classes = Object.keys(ctx.failureCounts).filter((id) => (ctx.failureCounts[id] ?? 0) > (countsBefore[id] ?? 0)); // invariant classes hit while finding/shrinking this counterexample
        ctx.failures = failuresBefore; ctx.failureCounts = countsBefore; ctx.counters.sequences = seqBefore + details.numRuns; sequencesRun += details.numRuns; remaining -= details.numRuns; restarts++;
        counterexamples.push({ invariant_classes: classes, seed: details.seed, path: details.counterexamplePath, shrinks: details.numShrinks, counterexample: String(details.counterexample?.[0]).slice(0, 600) });
        ctx.fail('FC_COUNTEREXAMPLE', `fast-check counterexample after ${details.numRuns} runs (${details.numShrinks} shrinks); classes=${classes.join(',')}`, counterexamples.at(-1));
      } else { const ran = details.interrupted ? (ctx.counters.sequences ?? 0) - seqBefore : chunk; sequencesRun += ran; remaining -= ran; if (details.interrupted) break; }
      seed += 1;
    }
    ctx.cases = sequencesRun; void stepsBefore;
    return { vault_dist: distInfo(VAULT_DIST), vault_dist_repo_head_sha: gitHead(VAULT_DIST.replace(/\/packages\/ux-vault\/dist\/portable\.js$/, '')), fast_check_version: fc.__version ?? 'n/a', counterexamples, sequences_executed: sequencesRun, steps_executed: ctx.counters.steps ?? 0 };
  },
});
