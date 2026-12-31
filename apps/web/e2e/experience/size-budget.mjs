#!/usr/bin/env node
// Size budget of the built lean site: node e2e/experience/size-budget.mjs <siteDir> [--json]
// Compares gzip sizes with size-budget.json and exits 1 when a file is over budget or missing. A file the budget does not
// name gets the small "*" limit; files that share a name after their hash is removed count together. Raise a budget only
// together with the reason for the growth.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { isMain } from '../../scripts/isMain.mjs';

/** Emitted name without its content hash: index-ZOt_x2wY.js -> index.js */
export const plainName = (file) => file.replace(/-[\w-]{8}(\.\w+)$/, '$1');

export function measureSizes(site) {
  return readdirSync(join(site, 'assets')).sort().map((file) => {
    const bytes = readFileSync(join(site, 'assets', file));
    return { name: plainName(file), raw: bytes.length, gzip: gzipSync(bytes).length };
  });
}

/** Problems as text; an empty list means every asset is within its budget. */
export function checkBudget(sizes, budget) {
  const problems = [];
  const total = new Map();
  for (const { name, gzip } of sizes) total.set(name, (total.get(name) ?? 0) + gzip);
  for (const [name, gzip] of total) {
    const limit = budget[name] ?? budget['*'];
    if (gzip > limit) problems.push(`${name}: ${gzip} bytes gzip, budget ${limit}`);
  }
  for (const name of Object.keys(budget)) if (name !== '*' && !total.has(name)) problems.push(`${name}: in the budget but not in the build`);
  return problems;
}

if (isMain(import.meta.url)) {
  const site = process.argv[2];
  if (site === undefined) { console.error('usage: size-budget.mjs <siteDir> [--json]'); process.exit(2); }
  const sizes = measureSizes(site);
  if (process.argv.includes('--json')) console.log(JSON.stringify(sizes, null, 2));
  else {
    for (const s of sizes) console.log(`${s.name.padEnd(28)} ${String(s.raw).padStart(9)} raw ${String(s.gzip).padStart(8)} gzip`);
    const problems = checkBudget(sizes, JSON.parse(readFileSync(new URL('./size-budget.json', import.meta.url), 'utf8')));
    for (const p of problems) console.error(`over budget: ${p}`);
    process.exit(problems.length === 0 ? 0 : 1);
  }
}
