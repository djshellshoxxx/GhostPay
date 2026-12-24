// Node benchmark. Usage: node packages/selective-disclosure/bench/bench.mjs [--json-only]
import { runSuite, toMarkdown } from './suite.mjs';

const heap = () => process.memoryUsage().heapUsed;
const out = await runSuite({ warmup: 20, n: 200, heap });
const meta = { runtime: 'node', node: process.version, v8: process.versions.v8, platform: `${process.platform}-${process.arch}` };
console.log(JSON.stringify({ meta, ...out }, null, 2));
if (!process.argv.includes('--json-only')) console.log(`\n${toMarkdown(out.rows)}`);
