#!/usr/bin/env node
// Checks the "Lane case(s)" column of REQUIREMENTS.md section 1 (GP-TOR-PRIVACY-QA).
//
// Each token in that column must be one of:
//   - an ID the harness emits (TB-*, FF-*, CH-*, I2P-*, CTRL-*, ST-* literals or expansions of the harness case lists);
//   - a wildcard prefix such as `ST-*` that matches at least one emitted ID;
//   - `torqa:<path>` naming an existing apps/web/src/**/*.torqa.test.ts file;
//   - `artifact-audit:<check id>` naming a finding or observation id that artifact-audit.mjs emits;
//   - `NOT RUN (reason)`, `BLOCKED (reason)` or `NOT APPLICABLE (reason)` with a non-empty reason;
//   - `external: <evidence>` naming a run or record outside this lane.
// A token that is an ID may carry a trailing parenthetical note, e.g. `CH-* (chromium-session.mjs)`.
// Harness unit tests (*.test.mjs) do not count as emitters.
//
// Usage: node scripts/qa/tor-privacy/check-requirement-ids.mjs [--root <repo>] [--file <REQUIREMENTS.md>]
// Exit 0 when every token resolves; exit 1 and list the offenders otherwise.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(HERE, '..', '..', '..');
export const DEFAULT_REQ = 'docs/handoffs/GP-TOR-PRIVACY-QA/REQUIREMENTS.md';
const HARNESS_DIR = 'scripts/qa/tor-privacy';
const AUDIT_FILE = `${HARNESS_DIR}/artifact-audit.mjs`;
const TORQA_DIR = 'apps/web/src';

const LITERAL_ID = /(['"`])((?:TB|FF|CH|I2P|CTRL|ST)-[A-Z0-9][A-Z0-9-]*)\1/g;
const TORQA_ID = /\b(TORQA-\d+)\b/g;
const QUOTED = /'([A-Z0-9][A-Z0-9-]*)'/g;

const read = (root, rel) => {
  try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return ''; }
};

function walk(dir, keep, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, keep, out);
    else if (keep(p)) out.push(p);
  }
  return out;
}

const bracketBody = (text, name) => {
  const m = text.match(new RegExp(`${name}\\s*=\\s*\\[([^\\]]*)\\]`));
  return m ? [...m[1].matchAll(QUOTED)].map((x) => x[1]) : [];
};

/** Every case ID the harness or a torqa test emits, with runtime-built prefixes expanded. */
export function emittedIds(root = DEFAULT_ROOT) {
  const ids = new Set();
  const harness = walk(path.join(root, HARNESS_DIR), (p) => p.endsWith('.mjs') && !p.endsWith('.test.mjs'));
  for (const f of harness) for (const m of fs.readFileSync(f, 'utf8').matchAll(LITERAL_ID)) ids.add(m[2]);
  // lib/level-run.mjs builds `${prefix}-${case}` for TB and FF runs from BASE_CASES.
  for (const c of bracketBody(read(root, `${HARNESS_DIR}/lib/level-run.mjs`), 'BASE_CASES')) {
    ids.add(`TB-${c}`);
    ids.add(`FF-${c}`);
  }
  // i2p-assess.mjs builds `I2P-${id}` from its IDS list.
  for (const c of bracketBody(read(root, `${HARNESS_DIR}/i2p-assess.mjs`), 'const IDS')) ids.add(`I2P-${c}`);
  for (const f of walk(path.join(root, TORQA_DIR), (p) => p.endsWith('.torqa.test.ts'))) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(TORQA_ID)) ids.add(m[1]);
  }
  return ids;
}

/** Finding and observation ids artifact-audit.mjs can emit. */
export function auditIds(root = DEFAULT_ROOT) {
  const text = read(root, AUDIT_FILE);
  const ids = new Set();
  for (const m of text.matchAll(/\bid: '([a-z0-9-]+)'/g)) ids.add(m[1]);
  for (const m of text.matchAll(/\b(?:obs|fail)\('([a-z0-9-]+)'/g)) ids.add(m[1]);
  return ids;
}

/** Splits a cell on commas that are outside parentheses. */
export function splitTopLevel(cell) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (const ch of cell) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Rows of section 1 (between "## 1." and "## 2."): [{ req, lane, tokens }]. */
export function parseLaneCases(markdown) {
  const start = markdown.indexOf('## 1.');
  const end = markdown.indexOf('## 2.', Math.max(start, 0));
  if (start < 0) return [];
  const section = markdown.slice(start, end < 0 ? undefined : end);
  const rows = [];
  for (const line of section.split('\n')) {
    const m = line.match(/^\| ([A-Z]\d+) \|/);
    if (!m) continue;
    const cells = line.split('|');
    const lane = cells[cells.length - 2].trim();
    rows.push({ req: m[1], lane, tokens: splitTopLevel(lane) });
  }
  return rows;
}

const MARKED = /^(NOT RUN|BLOCKED|NOT APPLICABLE)\s*\((.*)\)$/s;
const EXTERNAL = /^external:\s*(\S.*)$/s;

/** Returns null when the token is acceptable, otherwise the reason it is not. */
export function checkToken(token, ctx) {
  if (!token) return 'empty token';
  const marked = token.match(MARKED);
  if (marked) return marked[2].trim() ? null : 'marker has no reason';
  if (/^(NOT RUN|BLOCKED|NOT APPLICABLE)\b/.test(token)) return 'marker needs a reason in parentheses';
  if (EXTERNAL.test(token)) return null;
  if (token.startsWith('torqa:')) {
    const rel = token.slice('torqa:'.length).trim();
    if (!rel.endsWith('.torqa.test.ts')) return `not a torqa test file: ${rel}`;
    return ctx.exists(rel) ? null : `torqa test file not found: ${rel}`;
  }
  if (token.startsWith('artifact-audit:')) {
    const id = token.slice('artifact-audit:'.length).trim();
    return ctx.audit.has(id) ? null : `artifact-audit emits no check id '${id}'`;
  }
  const core = token.replace(/\s*\(.*\)$/s, '').trim();
  if (core.endsWith('*')) {
    const prefix = core.slice(0, -1);
    if (!prefix.includes('-')) return `wildcard too broad: ${core}`;
    for (const id of ctx.emitted) if (id.startsWith(prefix)) return null;
    return `no emitted ID matches ${core}`;
  }
  return ctx.emitted.has(core) ? null : `not emitted by any harness source or torqa test: ${core}`;
}

/** Checks the requirements file. Returns { checked, offenders: [{ req, token, why }] }. */
export function checkRequirementIds({ root = DEFAULT_ROOT, file = DEFAULT_REQ } = {}) {
  const markdown = read(root, file);
  const ctx = {
    emitted: emittedIds(root),
    audit: auditIds(root),
    exists: (rel) => fs.existsSync(path.join(root, rel)) && fs.statSync(path.join(root, rel)).isFile(),
  };
  const offenders = [];
  let checked = 0;
  for (const row of parseLaneCases(markdown)) {
    if (row.tokens.length === 0) offenders.push({ req: row.req, token: '', why: 'empty lane cell' });
    for (const token of row.tokens) {
      checked += 1;
      const why = checkToken(token, ctx);
      if (why) offenders.push({ req: row.req, token, why });
    }
  }
  return { checked, offenders };
}

function main(argv) {
  const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
  const root = path.resolve(opt('--root', DEFAULT_ROOT));
  const file = opt('--file', DEFAULT_REQ);
  const { checked, offenders } = checkRequirementIds({ root, file });
  if (checked === 0) {
    process.stderr.write(`no section 1 lane-case rows found in ${file}\n`);
    return 1;
  }
  if (offenders.length === 0) {
    process.stdout.write(`OK: ${checked} lane-case tokens in ${file} resolve to emitted IDs, torqa tests, audit checks or explicit markers\n`);
    return 0;
  }
  process.stderr.write(`${offenders.length} lane-case token(s) do not resolve in ${file}:\n`);
  for (const o of offenders) process.stderr.write(`  ${o.req}: ${o.token || '(empty)'} - ${o.why}\n`);
  return 1;
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
