#!/usr/bin/env node
// Renders stage tables (markdown) from checkpoint JSONL files: node summarize.mjs <file.jsonl>...
import { readFileSync } from 'node:fs';
const rows = [];
for (const f of process.argv.slice(2)) for (const l of readFileSync(f, 'utf8').split('\n').filter(Boolean)) rows.push(JSON.parse(l));
const lat = (o) => Object.entries(o ?? {}).map(([k, s]) => `${k} n=${s.n} p50=${s.p50} p95=${s.p95} max=${s.max}`).join('<br>');
const stages = rows.filter((r) => r.event === 'stage-end');
console.log('| Stage | wall s | ops | heap MB start/end/peak | CPU user+sys s | violations | deadlocks | store commits / conflicts / quota / abort / lost-ack | stored bytes peak |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const s of stages) {
  const st = s.store ?? s.contentionB ?? {};
  console.log(`| ${s.stage} (${s.run}) | ${(s.wallMs / 1000).toFixed(1)} | ${s.ops ?? s.verify?.valid?.n ?? '-'} | ${s.heapStartMB}/${s.heapEndMB}/${s.heapPeakMB} | ${((s.cpuUserMs + s.cpuSysMs) / 1000).toFixed(1)} | ${s.violations ?? '-'}${s.error ? ' ERROR' : ''} | ${s.deadlocks ?? 0} | ${st.commits ?? '-'} / ${st.conflicts ?? '-'} / ${st.quota ?? '-'} / ${st.aborts ?? '-'} / ${st.lostAcks ?? '-'} | ${st.peakBytes ?? '-'} |`);
}
for (const s of stages) { console.log(`\n#### ${s.stage} latency (ms)\n${lat(s.latencyMs)}`); if (s.outcomes) console.log(`\noutcomes: \`${JSON.stringify(s.outcomes)}\``); }
const ep = rows.filter((r) => r.event === 'soak-epoch');
if (ep.length) {
  console.log(`\n#### S6 epochs: ${ep.length}, last elapsed ${ep.at(-1).elapsedSec}s`);
  console.log('| epoch | t s | ops | ok ops | viol | heap MB | cpu ms | store bytes | commits | conflicts |\n|---|---|---|---|---|---|---|---|---|---|');
  for (const e of ep.filter((_, i) => i % Math.max(1, Math.ceil(ep.length / 25)) === 0 || i === ep.length - 1)) console.log(`| ${e.epoch} | ${e.elapsedSec} | ${e.ops} | ${e.okOps} | ${e.violations} | ${e.heap.heapMB} | ${e.cpuMs} | ${e.store.bytes} | ${e.store.commits} | ${e.store.conflicts} |`);
}
