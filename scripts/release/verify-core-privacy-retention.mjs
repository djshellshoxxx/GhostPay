#!/usr/bin/env node
// Shared-core privacy retention gate (owner clarification, AGENTS.md 2026-11-25: "Document and verify core privacy
// retention and excluded-product dormancy separately before release").
//
// Checks docs/privacy/core-privacy-retention.json, one row per protected mechanism, against the repository:
//   static (default, CI): schema; every required mechanism id present once; each row's phrase is quoted from AGENTS.md;
//     every referenced source, test, browser spec and user doc exists inside the repository; every referenced test or
//     spec title is a string literal in its file; no source, test, browser spec or user doc is a stopped-product module;
//     a verified row cites at least one test or spec and no open gap; a partial or gap row states the gap and a
//     separately scoped follow-up; no limit, gap, follow-up or review text makes an un-negated anonymity, unlinkability
//     or audit claim. Static mode is string-level: it proves a cited title literal exists, not that the test runs.
//   --run (local and release, not CI): also executes every referenced unit test file (vitest per workspace, node:test
//     for scripts) and every browser spec (Playwright, lean profile, desktop project) and requires each cited title to
//     have PASSED. Skipped, missing or failed titles are problems: a skip is not a pass.
//
// Usage: node scripts/release/verify-core-privacy-retention.mjs [--manifest <path>] [--root <dir>]
//          [--run | --run=unit | --run=e2e] [--record <new-json-path>]
// Exit 0 when every check passes, 1 listing each problem, 2 on bad usage. Fails closed: anything unreadable is a problem.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stoppedProductForModule } from '../../apps/web/scripts/stoppedProducts.mjs';

export const FORMAT = 'ghostpay-core-privacy-retention/1';
export const STATUSES = Object.freeze(['verified', 'partial', 'gap']);

/** The protected mechanisms of the AGENTS.md owner clarification, as stable ids. Every one must have a row. */
export const REQUIRED_IDS = Object.freeze([
  'stealth-destinations-local-discovery', 'spend-view-key-separation', 'address-reuse-warnings', 'encrypted-invoices',
  'encrypted-storage-history', 'private-links-qr', 'masking', 'clipboard-cleanup', 'vault-session-isolation',
  'retention-controls', 'external-wallet-disclosure', 'rpc-provider-disclosure-p14', 'consent', 'local-filtering',
  'tor-compatibility-truthful-network-disclosure', 'sweep-linkability-warnings', 'selective-disclosure-evidence',
  'encrypted-backups', 'independent-recovery', 'qualified-privacy-settings-no-silent-downgrade',
  'no-accounts-telemetry-remote-custody', 'pseudonymous-identity-separation-crypto-verification',
  'exact-amount-parsing-integer-bounds', 'chain-validation-network-isolation-evm-scope',
  'local-encryption-session-isolation', 'external-service-disclosure-consent-minimization',
  'minimal-metadata', 'secure-invoice-exchange', 'ordinary-private-qr',
]);

const ROW_KEYS = new Set(['id', 'agentsPhrase', 'status', 'sources', 'tests', 'browserSpecs', 'userDocs', 'evidence', 'limits', 'gap', 'followUp']);
const TOP_KEYS = new Set(['format', 'clause', 'baseSha', 'reviewed', 'review', 'profile', 'mechanisms']);
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** A one-letter phrase is a substring of any AGENTS.md; a phrase must be long enough to name a mechanism. */
const MIN_PHRASE = 6;
const UNIT_TEST = /\.test\.(?:[cm]?[jt]sx?)$/;
const SPEC = /^apps\/web\/e2e\/[A-Za-z0-9._-]+\.spec\.ts$/;
const NODE_TEST = /^scripts\/.+\.test\.mjs$/;

const nonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

/** A plain repository-relative POSIX path: no absolute, backslash, empty or dot segments. */
export function safeRepoPath(p) {
  return typeof p === 'string' && p !== '' && !p.startsWith('/') && !p.includes('\\') && !p.includes('\0')
    && p.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

// A small lexical recognizer for the dependency-free static gate, not a JS/TS parser.
// Keep literal tokens intact; never scan their contents for test calls.
const MODIFIERS = new Set(['only', 'concurrent', 'sequential', 'serial']);
const REGEX_PREFIX = new Set(['(', '[', '{', '=', ':', ',', ';', '!', '?', '=>', 'return', 'throw', 'case', '&&', '||', '??']);

function sourceTokens(text) {
  let at = 0;
  function quoted(quote) {
    const start = at++;
    while (at < text.length) {
      const c = text[at++];
      if (c === '\\') at += 1;
      else if (c === quote) return { kind: 'literal', value: text.slice(start, at) };
      else if (c === '\n' || c === '\r') break;
    }
    return { kind: 'opaque', value: '' };
  }

  function template() {
    const start = at++;
    let interpolated = false;
    while (at < text.length) {
      const c = text[at++];
      if (c === '\\') at += 1;
      else if (c === String.fromCharCode(96)) {
        return { kind: interpolated ? 'opaque' : 'literal', value: text.slice(start, at) };
      } else if (c === '$' && text[at] === '{') {
        interpolated = true;
        at += 1;
        // Do not credit a call inside a template expression as a static test declaration.
        scan(true);
      }
    }
    return { kind: 'opaque', value: '' };
  }

  function regexLiteral() {
    at += 1;
    let characterClass = false;
    while (at < text.length) {
      const c = text[at++];
      if (c === '\\') at += 1;
      else if (c === '\n' || c === '\r') break;
      else if (c === '[') characterClass = true;
      else if (c === ']') characterClass = false;
      else if (c === '/' && !characterClass) {
        while (/[a-z]/i.test(text[at] ?? '')) at += 1;
        break;
      }
    }
    return { kind: 'opaque', value: '' };
  }

  function scan(interpolation = false) {
    const tokens = [];
    let braces = 0;
    while (at < text.length) {
      const c = text[at];
      const next = text[at + 1];
      if (/\s/.test(c)) { at += 1; continue; }
      if (c === '/' && next === '/') {
        while (at < text.length && !/[\r\n]/.test(text[at])) at += 1;
        continue;
      }
      if (c === '/' && next === '*') {
        const end = text.indexOf('*/', at + 2);
        at = end === -1 ? text.length : end + 2;
        continue;
      }
      if (interpolation && c === '}' && braces === 0) { at += 1; return tokens; }
      if (c === '{') braces += 1;
      if (c === '}') braces -= 1;
      if (c === "'" || c === '"') { tokens.push(quoted(c)); continue; }
      if (c === String.fromCharCode(96)) { tokens.push(template()); continue; }
      if (c === '/' && (tokens.length === 0 || REGEX_PREFIX.has(tokens.at(-1).value))) {
        tokens.push(regexLiteral());
        continue;
      }
      if (/[\w$]/.test(c)) {
        const start = at++;
        while (/[\w$]/.test(text[at] ?? '')) at += 1;
        tokens.push({ kind: 'word', value: text.slice(start, at) });
        continue;
      }
      const pair = c + (next ?? '');
      const value = ['=>', '&&', '||', '??', '?.'].includes(pair) ? pair : c;
      at += value.length;
      tokens.push({ kind: 'punctuation', value });
    }
    return tokens;
  }
  return scan();
}

/**
 * Recognise a literal first argument of it/test, supported modifiers and .each(table).
 * Comments, literal examples and skipped forms do not count. Static recognition cannot
 * establish execution, reachability, test binding or runtime skips; only --run proves a pass.
 */
export function hasTitleLiteral(text, title) {
  const forms = new Set(["'", '"', String.fromCharCode(96)].flatMap((q) => [
    q + title + q, q + title.replaceAll('\\', '\\\\').replaceAll(q, '\\' + q) + q,
  ]));
  const tokens = sourceTokens(text);
  const value = (i) => tokens[i]?.value;
  for (let i = 0; i < tokens.length; i += 1) {
    if (!['it', 'test'].includes(value(i)) || ['.', '?.'].includes(value(i - 1))) continue;
    let j = i + 1;
    while (value(j) === '.' && MODIFIERS.has(value(j + 1))) j += 2;
    if (value(j) === '.' && value(j + 1) === 'each') {
      j += 2;
      if (value(j) !== '(') continue;
      let depth = 1;
      for (j += 1; j < tokens.length && depth > 0; j += 1) {
        if (value(j) === '(') depth += 1;
        else if (value(j) === ')') depth -= 1;
      }
      if (depth !== 0) continue;
    }
    if (value(j) === '(' && tokens[j + 1]?.kind === 'literal' && forms.has(value(j + 1))
        && [',', ')'].includes(value(j + 2))) return true;
  }
  return false;
}

// Over-claim wording. A term is a claim unless a negation cue (no, not, never, without, ...) governs it in the same
// clause. Walking back from the term, a cue governs it only when at most MAX_GAP content words lie between them (articles,
// auxiliaries and other function words are free), no idiom turns the cue into an intensifier (`no secret`, `no doubt`,
// `not just`, `not only`, ...), and no break stands in between. A comma, colon, slash or conjunction is crossed only when
// a claim term stands on each side ("no anonymity, unlinkability or audit claim"). A sentence end, `;`, a newline or a
// contrast word (but, however, although, ...) starts a new clause, so "No anonymity claim, but payments are fully
// private", "Does not require an account: payments are anonymous" and "Sends are unlinkable. Not audited." still fail.
const CLAIM_TERMS = String.raw`anonym\w*|unlink\w*|untrac\w*|undetect\w*|unobserv\w*|(?:fully|completely|totally|100%) private|audited|guarantee[sd]?(?:\s+to\s+be)?[\s-]+(?:(?:the|fully|completely|totally)\s+)?(?:privacy|security|safety|private)|(?:privacy|security|safety) (?:is |are )?(?:fully |completely |totally )?guaranteed`;
const TOKEN_RE = new RegExp(String.raw`((?<![A-Za-z0-9_])(?:${CLAIM_TERMS})(?![A-Za-z0-9_]))|[A-Za-z0-9%']+|[,/:]`, 'gi');
const CLAIM_WORD_RE = /^(?:claims?|guarantees?)$/i;
const NEGATION_CUES = new Set(['no', 'not', 'never', 'without', 'cannot', "can't", "isn't", "aren't", "doesn't", "don't", "won't", "hasn't", "haven't", 'neither', 'nor', 'nothing', 'none']);
// A cue that opens one of these idioms intensifies or concedes instead of denying ("no secret that X", "not just X").
const NEGATION_IDIOM = /^(?:no (?:secret|doubt|wonder|question|surprise|less|fewer|matter)|not (?:just|only|merely|simply|least|surprisingly|to mention)|without (?:a )?(?:doubt|question)|nothing (?:less|short)|never mind)(?![A-Za-z0-9'])/;
const BREAKS = new Set(['and', 'or', ',', '/', ':']);
const FUNCTION_WORDS = new Set(['a', 'an', 'the', 'any', 'this', 'that', 'these', 'those', 'its', 'it', 'their', 'of', 'to', 'be', 'been', 'being', 'is', 'are', 'was', 'were', 'has', 'have', 'had', 'do', 'does', 'did', 'yet', 'ever', 'still', 'also', 'by', 'as']);
const MAX_GAP = 3;
const CLAUSE_BREAK = /[.!?](?=\s|$)|[;\n]|\b(?:but|however|although|though|whereas|while|except|unless|instead)\b/gi;

/** Returns every anonymity, unlinkability, untraceability or audit claim in `text` that no negation cue governs. */
export function findOverclaims(text) {
  const found = [];
  if (typeof text !== 'string') return found;
  for (const clause of text.split(CLAUSE_BREAK)) {
    const tokens = Array.from(clause.matchAll(TOKEN_RE), (m) => ({ text: m[0], word: m[0].toLowerCase(), claim: m[1] !== undefined }));
    const isClaimWord = (t) => t !== undefined && (t.claim || CLAIM_WORD_RE.test(t.text));
    tokens.forEach((claim, i) => {
      if (!claim.claim) return;
      let free = 0;
      let negated = false;
      for (let k = i - 1; k >= 0 && !negated; k -= 1) {
        const { word } = tokens[k];
        if (NEGATION_CUES.has(word) && !NEGATION_IDIOM.test(tokens.slice(k, k + 3).map((t) => t.word).join(' '))) negated = true;
        else if (BREAKS.has(word)) {
          if (isClaimWord(tokens[k - 1]) && isClaimWord(tokens[k + 1])) continue;
          break;
        } else if (!isClaimWord(tokens[k]) && !FUNCTION_WORDS.has(word)) {
          free += 1;
          if (free > MAX_GAP) break;
        }
      }
      if (!negated) found.push(claim.text);
    });
  }
  return found;
}

/**
 * The stopped product a cited repository path belongs to, or undefined. A cited test or spec is attributed to the module
 * it exercises too (`packages/ux-links/src/tip.sparse.test.ts` -> `tip.ts`), because module patterns name sources.
 */
export function stoppedProductForRepoPath(rel) {
  if (typeof rel !== 'string') return undefined;
  const webRel = rel.startsWith('apps/web/') ? rel.slice('apps/web/'.length) : `../../${rel}`;
  const subject = webRel.replace(/^(.*\/[^/.]+)(?:\.[A-Za-z0-9_-]+)*\.(?:test|spec)(\.[cm]?[jt]sx?)$/, '$1$2');
  return stoppedProductForModule(webRel) ?? (subject === webRel ? undefined : stoppedProductForModule(subject));
}

function checkNotStopped(rel, at, problems) {
  const product = stoppedProductForRepoPath(rel);
  if (product !== undefined) problems.push(`${at}: cited path is a stopped-product module (${product.id} ${product.name}), not shared core: ${rel}`);
}

/**
 * Returns the vitest workspace (repo-relative dir with a package.json under apps/ or packages/) that owns a test file,
 * 'node' for a node:test script, or undefined when the file has no runner the gate knows.
 */
export function runnerFor(file) {
  if (NODE_TEST.test(file)) return 'node';
  const m = /^((?:apps|packages)\/[^/]+)\//.exec(file);
  return m?.[1] !== undefined && UNIT_TEST.test(file) ? m[1] : undefined;
}

function checkFile(root, rel, what, problems, cache) {
  if (!safeRepoPath(rel)) {
    problems.push(`${what}: not a safe repository-relative path: ${JSON.stringify(rel)}`);
    return undefined;
  }
  const full = join(root, ...rel.split('/'));
  let st;
  try {
    st = lstatSync(full);
  } catch {
    problems.push(`${what}: referenced path does not exist: ${rel}`);
    return undefined;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    problems.push(`${what}: referenced path is not a regular file: ${rel}`);
    return undefined;
  }
  // A symlinked parent directory could point outside the repository: the resolved file must stay inside the root.
  const real = realpathSync(full);
  const realRoot = realpathSync(root);
  if (real !== join(realRoot, ...rel.split('/')) && !real.startsWith(`${realRoot}${sep}`)) {
    problems.push(`${what}: referenced path resolves outside the repository: ${rel}`);
    return undefined;
  }
  if (!cache.has(rel)) cache.set(rel, readFileSync(full, 'utf8'));
  return cache.get(rel);
}

function checkTitled(root, list, kind, where, problems, cache) {
  if (!Array.isArray(list)) {
    problems.push(`${where}: ${kind} is not a list`);
    return 0;
  }
  let ok = 0;
  list.forEach((entry, i) => {
    const at = `${where} ${kind}[${String(i)}]`;
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry) || !nonEmptyString(entry.file) || !nonEmptyString(entry.title)) {
      problems.push(`${at}: needs a file and an exact title`);
      return;
    }
    if (Object.keys(entry).some((k) => k !== 'file' && k !== 'title')) problems.push(`${at}: unknown field`);
    if (kind === 'browserSpecs' && !SPEC.test(entry.file)) problems.push(`${at}: browser spec must be apps/web/e2e/<name>.spec.ts: ${entry.file}`);
    if (kind === 'tests' && runnerFor(entry.file) === undefined) problems.push(`${at}: no known test runner for ${entry.file}`);
    checkNotStopped(entry.file, at, problems);
    const text = checkFile(root, entry.file, at, problems, cache);
    if (text === undefined) return;
    if (!hasTitleLiteral(text, entry.title)) problems.push(`${at}: test title not found in ${entry.file}: ${JSON.stringify(entry.title)}`);
    else ok += 1;
  });
  return ok;
}

/**
 * Static check of a parsed manifest against the repository at `root`. Returns { problems, rows, counts }.
 * `agents` is the AGENTS.md text the phrases are quoted from (read from root when omitted).
 */
export function checkManifest(manifest, root, agents) {
  const problems = [];
  const counts = { verified: 0, partial: 0, gap: 0 };
  const cache = new Map();
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) return { problems: ['manifest is not an object'], rows: 0, counts };
  if (manifest.format !== FORMAT) problems.push(`manifest format must be ${FORMAT}`);
  for (const k of Object.keys(manifest)) if (!TOP_KEYS.has(k)) problems.push(`manifest has unknown field ${k}`);
  if (!/^[0-9a-f]{40}$/.test(String(manifest.baseSha))) problems.push('manifest baseSha must be a full commit id');
  const reviewClaims = findOverclaims(manifest.review);
  if (reviewClaims.length > 0) problems.push(`manifest review uses an anonymity or audit claim: ${reviewClaims.map((c) => JSON.stringify(c)).join(', ')}`);
  if (!Array.isArray(manifest.mechanisms)) return { problems: [...problems, 'manifest mechanisms is not a list'], rows: 0, counts };
  let agentsText = agents;
  if (agentsText === undefined) {
    try {
      agentsText = readFileSync(join(root, 'AGENTS.md'), 'utf8');
    } catch {
      problems.push('cannot read AGENTS.md to check quoted phrases');
      agentsText = '';
    }
  }
  const seen = new Map();
  manifest.mechanisms.forEach((row, i) => {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) {
      problems.push(`mechanism ${String(i)} is not an object`);
      return;
    }
    const id = typeof row.id === 'string' ? row.id : '';
    const where = id === '' ? `mechanism ${String(i)}` : id;
    if (!ID.test(id)) problems.push(`${where}: id must be kebab-case`);
    if (seen.has(id)) problems.push(`${where}: duplicate id`);
    seen.set(id, row);
    for (const k of Object.keys(row)) if (!ROW_KEYS.has(k)) problems.push(`${where}: unknown field ${k}`);
    if (!nonEmptyString(row.agentsPhrase)) problems.push(`${where}: agentsPhrase is missing`);
    else if (row.agentsPhrase.trim().length < MIN_PHRASE) problems.push(`${where}: agentsPhrase is too short to identify an AGENTS.md mechanism: ${JSON.stringify(row.agentsPhrase)}`);
    else if (!agentsText.includes(row.agentsPhrase)) problems.push(`${where}: agentsPhrase is not quoted from AGENTS.md: ${JSON.stringify(row.agentsPhrase)}`);
    if (!STATUSES.includes(row.status)) problems.push(`${where}: status must be one of ${STATUSES.join(', ')}`);
    else counts[row.status] += 1;
    if (!Array.isArray(row.sources) || row.sources.length === 0) problems.push(`${where}: sources must be a nonempty list`);
    else {
      row.sources.forEach((src, j) => {
        const at = `${where} sources[${String(j)}]`;
        checkFile(root, src, at, problems, cache);
        checkNotStopped(src, at, problems);
      });
    }
    const tests = checkTitled(root, row.tests, 'tests', where, problems, cache);
    const specs = checkTitled(root, row.browserSpecs, 'browserSpecs', where, problems, cache);
    if (!Array.isArray(row.userDocs)) problems.push(`${where}: userDocs is not a list`);
    else {
      row.userDocs.forEach((doc, j) => {
        const at = `${where} userDocs[${String(j)}]`;
        checkFile(root, doc, at, problems, cache);
        checkNotStopped(doc, at, problems);
      });
    }
    if (!nonEmptyString(row.evidence)) problems.push(`${where}: evidence command is missing`);
    if (!nonEmptyString(row.limits)) problems.push(`${where}: honest limits are missing`);
    for (const field of ['limits', 'gap', 'followUp']) {
      const claims = findOverclaims(row[field]);
      if (claims.length > 0) problems.push(`${where}: ${field} uses an anonymity or audit claim: ${claims.map((c) => JSON.stringify(c)).join(', ')}`);
    }
    if (row.status === 'verified') {
      const cited = (Array.isArray(row.tests) ? row.tests.length : 0) + (Array.isArray(row.browserSpecs) ? row.browserSpecs.length : 0);
      if (cited === 0 || tests + specs === 0) problems.push(`${where}: status verified without a test or browser spec`);
      if (row.gap !== undefined || row.followUp !== undefined) problems.push(`${where}: status verified must not carry an open gap or follow-up`);
    } else if (STATUSES.includes(row.status)) {
      if (!nonEmptyString(row.gap)) problems.push(`${where}: status ${String(row.status)} needs a precise gap`);
      if (!nonEmptyString(row.followUp)) problems.push(`${where}: status ${String(row.status)} needs a separately scoped follow-up`);
      else if (/\barchive\//i.test(row.followUp)) problems.push(`${where}: follow-up must be separate core work, never an archived product branch`);
    }
  });
  for (const id of REQUIRED_IDS) if (!seen.has(id)) problems.push(`required mechanism missing from the manifest: ${id}`);
  return { problems, rows: manifest.mechanisms.length, counts };
}

// ---------------------------------------------------------------------------------------------------------------
// --run: execute every referenced target and require each cited title to have passed.

/** Turns an it.each/test.each title template into a matcher; plain titles match exactly. */
export function titleMatcher(title) {
  if (!/%[sdifjoOp#%]|\$[A-Za-z_]/.test(title)) return (t) => t === title;
  const parts = title.split(/(%[sdifjoOp#%]|\$[A-Za-z_][\w.]*)/);
  const re = new RegExp(`^${parts.map((p, i) => (i % 2 === 1 ? (p === '%%' ? '%' : '.+?') : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}$`);
  return (t) => re.test(t);
}

/** Decides each cited title from runner results [{ file, title, status }]; status 'passed' is the only pass. */
export function judgeTitles(cited, results) {
  const problems = [];
  let passed = 0;
  for (const { row, kind, file, title } of cited) {
    const match = titleMatcher(title);
    const hits = results.filter((r) => r.file === file && match(r.title));
    if (hits.length === 0) problems.push(`${row}: ${kind} title did not run: ${file} ${JSON.stringify(title)}`);
    else if (hits.some((h) => h.status !== 'passed')) {
      problems.push(`${row}: ${kind} title did not pass (${[...new Set(hits.map((h) => h.status))].join(', ')}): ${file} ${JSON.stringify(title)}`);
    } else passed += 1;
  }
  return { problems, passed };
}

function run(cmd, args, cwd, env = {}) {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error };
}

function vitestResults(root, workspace, files, tmp) {
  const out = join(tmp, `${workspace.replaceAll('/', '_')}.json`);
  const rel = files.map((f) => relative(workspace, f).split(sep).join('/'));
  const r = run('npx', ['--no', '--', 'vitest', 'run', ...rel, '--coverage=false', '--reporter=json', `--outputFile=${out}`], join(root, workspace));
  if (!existsSync(out)) return { results: [], problems: [`vitest produced no report in ${workspace} (exit ${String(r.status)}): ${(r.stderr || r.stdout).slice(-400)}`], files: 0 };
  let report;
  try {
    report = JSON.parse(readFileSync(out, 'utf8'));
  } catch {
    return { results: [], problems: [`vitest produced an unreadable JSON report in ${workspace} (exit ${String(r.status)}): ${(r.stderr || r.stdout).slice(-400)}`], files: 0 };
  }
  return vitestReportResults(report, root, workspace, r.status);
}

/** A runner with an unsuccessful or unknown exit cannot establish passing evidence. */
export function vitestReportResults(report, root, workspace, status) {
  if (status !== 0) return { results: [], problems: [`vitest in ${workspace} exited ${String(status)}`], files: 0 };
  const results = [];
  for (const tf of report.testResults ?? []) {
    const file = relative(root, tf.name).split(sep).join('/');
    for (const a of tf.assertionResults ?? []) results.push({ file, title: a.title, status: a.status });
  }
  return { results, problems: [], files: (report.testResults ?? []).length, counts: { passed: report.numPassedTests, failed: report.numFailedTests, skipped: (report.numPendingTests ?? 0) + (report.numTodoTests ?? 0) } };
}

function nodeTestResults(root, files) {
  const r = run(process.execPath, ['--test', '--test-reporter=tap', ...files], root);
  const results = [];
  // TAP subtests carry their file only through ordering; node --test prints one top-level block per file, so match
  // titles per file by running each file separately when more than one is cited.
  const lines = r.stdout.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^(\s*)(not ok|ok) \d+ - (.*?)(?:\s+#\s*(SKIP|TODO)\b.*)?$/.exec(lines[i]);
    if (m === null) continue;
    // node:test marks describe() blocks `type: 'suite'` in the YAML block after the line: a suite is never a cited
    // passing test (its subtests may all be skipped), so it is recorded as 'suite', not 'passed'.
    let suite = false;
    if (lines[i + 1]?.trim() === '---') {
      for (let j = i + 2; j < lines.length && lines[j].trim() !== '...'; j += 1) if (/^\s*type: 'suite'\s*$/.test(lines[j])) suite = true;
    }
    results.push({ title: m[3], status: m[2] === 'not ok' ? 'failed' : m[4] !== undefined ? 'skipped' : suite ? 'suite' : 'passed' });
  }
  return { results, status: r.status };
}

/**
 * One Playwright JSON test entry passed: the run matched expectations, it was EXPECTED to pass (a test.fail() that
 * fails is also 'expected'), its final attempt passed, and no skip/fixme/fail annotation is attached.
 */
export function playwrightTestPassed(t) {
  const annotated = (t?.annotations ?? []).some((a) => ['skip', 'fixme', 'fail'].includes(String(a?.type)));
  return t?.status === 'expected' && t.expectedStatus === 'passed' && t.results?.at(-1)?.status === 'passed' && !annotated;
}

function playwrightResults(root, files, tmp) {
  const web = join(root, 'apps', 'web');
  const rel = files.map((f) => relative('apps/web', f).split(sep).join('/'));
  const out = join(tmp, 'playwright.json');
  const r = run('npx', ['--no', '--', 'playwright', 'test', ...rel, '--project=desktop', '--reporter=json', '--trace=off'], web, { GHOSTPAY_LOCAL_BUILD_PROFILE: 'lean', PLAYWRIGHT_JSON_OUTPUT_NAME: out });
  let report;
  try {
    report = JSON.parse(readFileSync(out, 'utf8'));
  } catch {
    return { results: [], problems: [`playwright produced no JSON report (exit ${String(r.status)}): ${(r.stderr || r.stdout).slice(-600)}`] };
  }
  return playwrightReportResults(report, r.status);
}

/** Keep rejected outcomes distinct from a successful final retry. */
export function playwrightReportResults(report, status) {
  if (status !== 0) return { results: [], problems: [`playwright exited ${String(status)}`] };
  const results = [];
  const walk = (suite) => {
    for (const spec of suite.specs ?? []) {
      for (const t of spec.tests ?? []) {
        const last = t.results?.at(-1)?.status;
        results.push({ file: `apps/web/e2e/${spec.file}`, title: spec.title, status: playwrightTestPassed(t) ? 'passed' : `rejected:${String(t.status ?? last ?? 'unknown')}` });
      }
    }
    for (const child of suite.suites ?? []) walk(child);
  };
  for (const s of report.suites ?? []) walk(s);
  const stats = report.stats ?? {};
  return { results, problems: [], counts: { passed: stats.expected, failed: stats.unexpected, flaky: stats.flaky, skipped: stats.skipped } };
}

/** Executes the referenced targets. mode: 'all' | 'unit' | 'e2e'. Returns { problems, record }. */
export function runManifest(manifest, root, mode = 'all') {
  const problems = [];
  const record = { mode, vitest: {}, node: {}, playwright: undefined, cited: 0, citedPassed: 0 };
  const tests = [];
  const specs = [];
  for (const row of manifest.mechanisms) {
    for (const t of row.tests ?? []) tests.push({ row: row.id, kind: 'test', ...t });
    for (const s of row.browserSpecs ?? []) specs.push({ row: row.id, kind: 'browser spec', ...s });
  }
  const tmp = mkdtempSync(join(tmpdir(), 'gp-retention-run-'));
  try {
    if (mode === 'all' || mode === 'unit') {
      const byRunner = new Map();
      for (const t of tests) {
        const runner = runnerFor(t.file);
        if (!byRunner.has(runner)) byRunner.set(runner, new Set());
        byRunner.get(runner).add(t.file);
      }
      const results = [];
      for (const [runner, fileSet] of byRunner) {
        const files = [...fileSet].sort();
        if (runner === 'node') {
          for (const file of files) {
            const r = nodeTestResults(root, [file]);
            if (r.status === 0) results.push(...r.results.map((x) => ({ ...x, file })));
            record.node[file] = { exit: r.status, passed: r.results.filter((x) => x.status === 'passed').length, failed: r.results.filter((x) => x.status === 'failed').length, skipped: r.results.filter((x) => x.status === 'skipped').length };
            if (r.status !== 0) problems.push(`node --test ${file} exited ${String(r.status)}`);
          }
        } else {
          const r = vitestResults(root, runner, files, tmp);
          problems.push(...r.problems);
          results.push(...r.results);
          record.vitest[runner] = { files: r.files, ...r.counts };
          if (r.counts !== undefined && r.counts.failed > 0) problems.push(`vitest in ${runner}: ${String(r.counts.failed)} failed test(s) in the cited files`);
        }
      }
      const judged = judgeTitles(tests, results);
      problems.push(...judged.problems);
      record.cited += tests.length;
      record.citedPassed += judged.passed;
    }
    if (mode === 'all' || mode === 'e2e') {
      const files = [...new Set(specs.map((s) => s.file))].sort();
      if (files.length === 0) {
        record.playwright = { specs: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 };
      } else {
        const r = playwrightResults(root, files, tmp);
        problems.push(...r.problems);
        record.playwright = { specs: files.length, ...r.counts };
        const judged = judgeTitles(specs, r.results);
        problems.push(...judged.problems);
        record.cited += specs.length;
        record.citedPassed += judged.passed;
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return { problems, record };
}

/** Reads and statically checks a manifest file. */
export function verifyCorePrivacyRetention(manifestPath, root) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    return { problems: [`cannot read retention manifest: ${e instanceof Error ? e.message : String(e)}`], rows: 0, counts: { verified: 0, partial: 0, gap: 0 }, manifest: undefined };
  }
  return { ...checkManifest(manifest, root), manifest };
}

function isMain() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const args = process.argv.slice(2);
  let manifestPath = join(repo, 'docs', 'privacy', 'core-privacy-retention.json');
  let root = repo;
  let mode;
  let recordPath;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--manifest' && args[i + 1] !== undefined) manifestPath = resolve(args[++i]);
    else if (a === '--root' && args[i + 1] !== undefined) root = resolve(args[++i]);
    else if (a === '--record' && args[i + 1] !== undefined) recordPath = resolve(args[++i]);
    else if (a === '--run' || a === '--run=all') mode = 'all';
    else if (a === '--run=unit') mode = 'unit';
    else if (a === '--run=e2e') mode = 'e2e';
    else {
      console.error('usage: verify-core-privacy-retention.mjs [--manifest <path>] [--root <dir>] [--run | --run=unit | --run=e2e] [--record <new-json-path>]');
      process.exit(2);
    }
  }
  if (recordPath !== undefined && (!isAbsolute(recordPath) || existsSync(recordPath))) {
    console.error('--record must name a new file');
    process.exit(2);
  }
  const { problems, rows, counts, manifest } = verifyCorePrivacyRetention(manifestPath, root);
  if (problems.length === 0 && mode !== undefined) {
    const result = runManifest(manifest, root, mode);
    problems.push(...result.problems);
    if (recordPath !== undefined) writeFileSync(recordPath, `${JSON.stringify({ format: 'ghostpay-core-privacy-retention-run/1', problems: result.problems, ...result.record }, null, 2)}\n`, { flag: 'wx' });
    console.log(`run (${mode}): ${String(result.record.citedPassed)}/${String(result.record.cited)} cited titles passed; ${JSON.stringify({ vitest: result.record.vitest, node: result.record.node, playwright: result.record.playwright })}`);
  }
  if (problems.length > 0) {
    console.error('Core privacy retention verification FAILED:');
    for (const p of problems) console.error(` - ${p}`);
    process.exit(1);
  }
  console.log(`Core privacy retention verified${mode === undefined ? ' (static)' : ` (static + run ${mode})`}: ${String(rows)} mechanisms (${String(counts.verified)} verified, ${String(counts.partial)} partial, ${String(counts.gap)} gap), all ${String(REQUIRED_IDS.length)} required ids present.`);
}
