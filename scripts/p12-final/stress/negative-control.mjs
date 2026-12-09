// Harness self-check: a store that silently drops 2% of acknowledged commits MUST be flagged as data loss.
import { World } from './engine.mjs';
import { CasStore } from './lib.mjs';
const store = new CasStore(); const orig = store.compareAndSwap.bind(store); let dropped = 0; let n = 0;
store.compareAndSwap = async (k, e, next, g, ctx) => { n++; if (n % 50 === 0 && (store.data.get(k) ?? null) === e) { g(); dropped++; return true; } return orig(k, e, next, g, ctx); };
const w = new World({ seed: 5, tabs: 2, workersPerTab: 2, scopes: 1, poolSize: 80, store, mix: { archive: 30, remove: 10, saveRec: 10, read: 10 } });
await w.init(); await w.run({ seconds: 12 }); const fin = await w.verifyFinal();
console.log(JSON.stringify({ droppedAckedWrites: dropped, violations: w.vcount ?? 0, kinds: [...new Set(w.violations.map((v) => v.kind))], fin }));
process.exit((w.vcount ?? 0) > 0 ? 0 : 1);
