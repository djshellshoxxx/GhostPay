// Reads, as text, the parts of a workflow file that decide whether a change starts it: event types, path filters,
// job blocks and job keys. No YAML dependency is declared, so this relies on the two-space layout that every file in
// .github/workflows uses; a shape it cannot read throws instead of being guessed. Helper for scripts/tests/ci-*.test.mjs.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

export const root = fileURLToPath(new URL('../..', import.meta.url));
export const readWorkflow = (file) => readFileSync(join(root, '.github/workflows', file), 'utf8');

const indentOf = (line) => line.search(/\S/);
const isComment = (line) => /^\s*#/.test(line);
const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, '$2');

/** Lines nested under `key:` at `indent` spaces, or null when the key is absent. Comments are dropped. */
function nested(lines, key, indent) {
  const at = lines.findIndex((l) => l.startsWith(`${' '.repeat(indent)}${key}:`));
  if (at < 0) return null;
  const out = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === '' || isComment(line)) continue;
    if (indentOf(line) <= indent) break;
    out.push(line);
  }
  return out;
}

/** `{ types, paths }` of an event, or null when the workflow does not listen to it. A missing list is null. */
export function trigger(workflow, event) {
  const on = nested(workflow.split('\n'), 'on', 0);
  if (on === null) throw new Error('no on: mapping');
  if (!on.some((l) => l.startsWith(`  ${event}:`))) return null;
  const body = nested(on, event, 2);
  const flow = body.map((l) => /^ {4}types: \[([^\]]*)\]\s*$/.exec(l)).find(Boolean);
  if (!flow && body.some((l) => l.startsWith('    types:'))) throw new Error(`${event}.types is not a flow list`);
  const items = nested(body, 'paths', 4);
  const paths = items?.map((l) => {
    const m = /^ {6}- (.+)$/.exec(l);
    if (!m) throw new Error(`unexpected line in ${event}.paths: ${l}`);
    return unquote(m[1]);
  });
  return { types: flow ? flow[1].split(',').map(unquote) : null, paths: paths ?? null };
}

/** GitHub filter pattern as a RegExp: `*` stays inside one path segment, `**` crosses them, a leading `**` may be empty. */
export function globToRegExp(glob) {
  if (/[?+[\]]/.test(glob)) throw new Error(`pattern character not modelled: ${glob}`);
  const body = glob.replace(/[.^$(){}|\\]/g, '\\$&')
    .replace(/\*\*\/|\*\*|\*/g, (m) => (m === '**/' ? '(?:.*/)?' : m === '**' ? '.*' : '[^/]*'));
  return new RegExp(`^${body}$`);
}

/** Whether a path filter lets the change through: per file the last matching pattern wins; one included file is enough. */
export function pathsMatch(patterns, files) {
  if (patterns === null) return true;
  return files.some((file) => {
    let included = false;
    for (const p of patterns) {
      const negated = p.startsWith('!');
      if (globToRegExp(negated ? p.slice(1) : p).test(file)) included = !negated;
    }
    return included;
  });
}

/** Default `pull_request` activity types when a workflow names none (GitHub documentation). */
export const DEFAULT_PR_TYPES = ['opened', 'synchronize', 'reopened'];

/** Whether a pull request event with this activity type and changed files starts the workflow. */
export function startsOnPullRequest(workflow, { action, files }) {
  const t = trigger(workflow, 'pull_request');
  return t !== null && (t.types ?? DEFAULT_PR_TYPES).includes(action) && pathsMatch(t.paths, files);
}

/** Top-level jobs as `{ id: text }`. */
export function jobsOf(workflow) {
  const lines = workflow.split('\n');
  const start = lines.indexOf('jobs:');
  if (start < 0) throw new Error('no jobs: mapping');
  const jobs = {};
  let id = null;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line) && !isComment(line)) break;
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) jobs[(id = m[1])] = '';
    else if (id && !isComment(line)) jobs[id] += `${line}\n`;
  }
  return jobs;
}

/** A one-line job key such as `if` or `needs`, unquoted; undefined when absent. */
export function jobKey(body, key) {
  const m = new RegExp(`^ {4}${key}: (.+)$`, 'm').exec(body);
  return m ? unquote(m[1]) : undefined;
}

/** Job ids in `needs`, for both the scalar and the flow-list form. */
export function needsOf(body) {
  const v = jobKey(body, 'needs');
  return v === undefined ? [] : v.replace(/^\[|\]$/g, '').split(',').map((s) => s.trim()).filter(Boolean);
}
