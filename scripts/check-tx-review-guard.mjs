#!/usr/bin/env node
// Grep-level enforcement of tx-review spec section 5: every wallet send/sign call site in apps/web must pass through
// txGuard (assertReviewed). This is a text check, not a data-flow analysis: it proves that a file which contains a
// send/sign primitive is listed here with a reason, and that files listed as guarded import and call the guard.
// Usage: node scripts/check-tx-review-guard.mjs   (exit 1 on any violation)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SCAN_ROOT = 'apps/web/src';

/** Raw send/sign primitives (RPC method names and viem/ethers-style helpers). Matched on comment-stripped source. */
const PRIMITIVE_PATTERNS = [
  /\beth_sendTransaction\b/,
  /\beth_sendRawTransaction\b/,
  /\beth_signTypedData(?:_v[0-9])?\b/,
  /\bpersonal_sign\b/,
  /\beth_sign\b/,
  /\bwallet_sendCalls\b/,
  /\bsendTransaction\s*\(/,
  /\bwriteContract\s*\(/,
  /\bsignTypedData\s*\(/,
  /\bsignMessage\s*\(/,
  /\bsendCalls\s*\(/,
  /\bsendRawTransaction\s*\(/,
  /\bsignTransaction\s*\(/,
];

/**
 * App wrappers that reach the wallet or the broadcast RPC (lib/wallet.ts, lib/payExec.ts). A file that calls one of
 * these is a send/sign call site too, even though the primitive text is elsewhere.
 */
const WRAPPER_PATTERNS = [
  /\bsendViaWallet\s*\(/,
  /\bsignTypedDataViaWallet\s*\(/,
  /\bsubmitTx\s*\(/,
];

const GUARD_IMPORT = /from\s+['"][^'"\n]*txGuard['"]/;
const LOCAL_REVIEW_IMPORT = /import\s*\{[^}]*\bassertSameTx\b[^}]*\}\s*from\s+['"]\.\/review['"]/;
const GUARD_CALL = /\b(?:guardTx|guardTypedData|guardApprove|guardPermit|guardRouterPayment|assertReviewed)\s*\(/;

/**
 * Files that contain a send/sign primitive or wrapper call, with the reason. `kind`:
 * - `guarded`: must import txGuard and call a guard wrapper (or assertReviewed) directly.
 * - `primitive`: defines the raw wallet call; callers are the guard points (listed in the reason).
 * - `label-only`: names a method for display or comparison; sends nothing.
 * - `local-review`: rebuilds and compares the transaction with its own `./review` module before signing, where
 *   txGuard's router and sweep shapes do not apply (Privacy Pools V1, opt-in local build).
 */
const CHECKOUT = 'apps/web/src/lib/payExec.ts';
const SWEEP_VIEW = 'apps/web/src/views/Sweep.tsx';
const CHECKOUT_GUARDS = [
  ['grantApproval', 'guardApprove', 'submitTx'],
  ['revokeApproval', 'guardApprove', 'submitTx'],
  ['preparePayment', 'guardPermit', 'signTypedDataViaWallet'],
  ['sendPayment', 'guardRouterPayment', 'submitTx'],
];

export const ALLOWLIST = Object.freeze({
  'apps/web/src/features/privacypools/sender.ts': { kind: 'local-review', reason: 'Opt-in local build only: each pool transaction must equal the reviewed bytes (features/privacypools/review.ts) before the depositing key signs it.' },
  [CHECKOUT]: { kind: 'guarded', reason: 'Checkout reviews each grant, revoke, permit and router payment. The shared submitTx primitive also has a separate policy caller in KNOWN_UNGUARDED.' },
  'apps/web/src/lib/sweep.ts': { kind: 'guarded', reason: 'Self-paid direct sweep (guardTx) and relayed sweep order and permit (guardTypedData) are reviewed before signing; broadcast is eth_sendRawTransaction after the guard.' },
  'apps/web/src/lib/wallet.ts': { kind: 'primitive', reason: 'Defines sendViaWallet (eth_sendTransaction) and signTypedDataViaWallet (eth_signTypedData_v4). Intentionally no txGuard import: callers pass the reviewed request. Callers are listed in KNOWN_UNGUARDED or are guarded; see DEVIATIONS.md.' },
  'apps/web/src/components/WalletDisclosure.tsx': { kind: 'label-only', reason: 'Compares request.method strings to choose disclosure text; sends nothing.' },
  'apps/web/src/lib/walletDisclosure.ts': { kind: 'label-only', reason: 'Builds disclosure text and method names for the wallet prompt; the request itself is sent by wallet.ts.' },
});

/**
 * Real send/sign sites that are not (fully) guarded at grep level. They are tolerated here on purpose, documented, and
 * must each be removed when the gap is closed. Adding a file here needs a reason that names the gap.
 */
export const KNOWN_UNGUARDED = Object.freeze({
  'apps/web/src/features/policy/send.ts': 'Policy payment and approval (submitTx from payExec) are sent without txGuard: the policy router is not decodable by tx-review (unknown selector would refuse), so only the local review snapshot and assertStillReviewed compare the transaction.',
  'apps/web/src/features/policy/withdrawalJournal.ts': 'Policy withdrawal sends the caller-built transaction via sendViaWallet with no txGuard call; the attempt journal is the only guard.',
  'apps/web/src/features/registry/RegistryView.tsx': 'Registry publish or clear (sendViaWallet, zero value) is compared with the reviewed snapshot only; not value-moving, but not txGuard-reviewed.',
  'apps/web/src/features/solana/rpc.ts': 'Solana broadcast of an already locally signed transaction (sendTransaction). Signing is local (stealth key) and is outside this primitive list; not reviewed by tx-review.',
  'apps/web/src/features/solana/SolanaView.tsx': 'Calls the Solana broadcast above after a local-key sweep signature; not reviewed by tx-review.',
});

/**
 * Removes comments but keeps string literals and newlines, so line numbers and RPC method-name strings survive.
 * @param {string} src
 * @returns {string}
 */
export function stripComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') { out += ' '; i++; }
    } else if (c === '/' && d === '*') {
      out += '  '; i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
      if (i < n) { out += '  '; i += 2; }
    } else if (c === '"' || c === "'" || c === '`') {
      const q = c;
      out += c; i++;
      // A quote or apostrophe in JSX text must not swallow the rest of the file: ' and " end at a newline.
      while (i < n && src[i] !== q && !(q !== '`' && src[i] === '\n')) {
        if (src[i] === '\\' && i + 1 < n) { out += src[i] + src[i + 1]; i += 2; continue; }
        out += src[i]; i++;
      }
      if (i < n) { out += src[i]; i++; }
    } else {
      out += c; i++;
    }
  }
  return out;
}

/**
 * Finds send/sign primitives and wrapper calls in one file's source.
 * @param {string} source
 * @returns {{ line: number, text: string }[]}
 */
export function findPrimitives(source) {
  const code = stripComments(source);
  const hits = [];
  const lines = code.split('\n');
  lines.forEach((text, idx) => {
    if (PRIMITIVE_PATTERNS.some((p) => p.test(text)) || WRAPPER_PATTERNS.some((p) => p.test(text))) {
      hits.push({ line: idx + 1, text: text.trim() });
    }
  });
  return hits;
}

/** Test files, e2e and test helpers are outside the guard. @param {string} path repo-relative, POSIX separators */
export function isExcludedPath(path) {
  return /\.test\.[cm]?[jt]sx?$/.test(path) || /\.spec\.[cm]?[jt]sx?$/.test(path) || /\.testutil\.[cm]?[jt]sx?$/.test(path)
    || /(^|\/)e2e\//.test(path) || /\.e2e\.[cm]?[jt]sx?$/.test(path) || /(^|\/)test\//.test(path) || /(^|\/)__tests__\//.test(path);
}

/**
 * Pure check. Takes in-memory sources so the self-tests need no filesystem.
 * @param {{ path: string, source: string }[]} files repo-relative POSIX paths
 * @param {{ allowlist?: typeof ALLOWLIST, knownUnguarded?: typeof KNOWN_UNGUARDED }} [lists]
 * @returns {{ violations: string[], known: { path: string, lines: number[] }[], allowed: string[] }}
 */
export function checkSendGuard(files, lists = {}) {
  const allowlist = lists.allowlist ?? ALLOWLIST;
  const knownUnguarded = lists.knownUnguarded ?? KNOWN_UNGUARDED;
  const violations = [];
  const known = [];
  const allowed = [];
  const seen = new Set();

  for (const { path, source } of files) {
    if (isExcludedPath(path)) continue;
    // The lower-level sweep helper is also exercised directly by recovery tests.
    // Constrain its production caller without allowlisting other sends on that screen.
    if (path === SWEEP_VIEW || source.includes('directSweep')) {
      const code = stripComments(source);
      const calls = [...code.matchAll(/\bdirectSweep\s*\(/g)];
      if (path === SWEEP_VIEW) {
        const at = calls[0]?.index ?? 0;
        const handoff = code.slice(at).split(';', 1)[0];
        if (calls.length !== 1 || !/\breviewDirectSweep\s*\(/.test(code.slice(0, at)) ||
            !/\breview\s*:\s*terms\b/.test(handoff) || !/\bonBeforeHandoff\s*:/.test(handoff)) {
          violations.push(path + ': directSweep requires reviewDirectSweep, reviewed terms and a journal handoff');
        }
      } else if (calls.length && path !== 'apps/web/src/lib/sweep.ts') {
        violations.push(path + ': directSweep must go through the sweep review screen');
      }
    }
    const hits = findPrimitives(source);
    if (hits.length === 0) continue;
    seen.add(path);
    const where = hits.map((h) => `${path}:${h.line}`).join(', ');
    const entry = allowlist[path];
    if (entry !== undefined) {
      allowed.push(path);
      if (entry.kind === 'local-review') {
        const code = stripComments(source);
        const check = code.search(/\bassertSameTx\s*\(/);
        const sign = code.search(/\bsignDigest\s*\(/);
        if (!LOCAL_REVIEW_IMPORT.test(code) || check < 0 || (sign >= 0 && sign < check)) {
          violations.push(`${path}: listed as local-review but does not call assertSameTx from ./review before signing (sites: ${where})`);
        }
      }
      if (entry.kind === 'guarded') {
        const code = stripComments(source);
        if (!GUARD_IMPORT.test(code) || !GUARD_CALL.test(code)) {
          violations.push(`${path}: listed as guarded but does not import txGuard and call a guard wrapper or assertReviewed (sites: ${where})`);
        }
        if (path === CHECKOUT) {
          // Check each top-level checkout function separately. A grant must not mask
          // a missing permit or revoke review. This remains a text-level ordering check.
          for (const [fn, guard, handoff] of CHECKOUT_GUARDS) {
            const start = code.search(new RegExp('^export\\s+async\\s+function\\s+' + fn + '\\s*\\(', 'm'));
            const body = start < 0 ? '' : code.slice(start).split(/^}/m, 1)[0];
            const call = (name) => body.search(new RegExp('\\b' + name + '\\s*\\('));
            if (call(guard) < 0 || call(guard) >= call(handoff)) {
              violations.push(path + ': ' + fn + ' must call ' + guard + ' before ' + handoff);
            }
          }
        }
      }
      continue;
    }
    if (knownUnguarded[path] !== undefined) {
      known.push({ path, lines: hits.map((h) => h.line) });
      continue;
    }
    violations.push(`${path}: send/sign primitive not covered by txGuard (sites: ${where}). Route it through txGuard, or add an ALLOWLIST entry with a reason. First hit: ${path}:${hits[0].line}: ${hits[0].text}`);
  }

  for (const path of Object.keys(allowlist)) {
    if (!seen.has(path)) violations.push(`${path}: ALLOWLIST entry is stale (no send/sign primitive found); remove it`);
  }
  for (const path of Object.keys(knownUnguarded)) {
    if (!seen.has(path)) violations.push(`${path}: KNOWN_UNGUARDED entry is stale (no send/sign primitive found); remove it`);
  }
  return { violations, known, allowed };
}

/**
 * Reads every non-excluded .ts/.tsx/.js/.mjs file under a directory.
 * @param {string} root absolute directory
 * @param {string} base repo root for relative paths
 * @returns {{ path: string, source: string }[]}
 */
export function collectSources(root, base = REPO_ROOT) {
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules') continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) { walk(full); continue; }
      if (!/\.(?:[cm]?[jt]sx?)$/.test(name)) continue;
      const path = relative(base, full).split(sep).join('/');
      out.push({ path, source: readFileSync(full, 'utf8') });
    }
  };
  walk(root);
  return out;
}

/** Repo scan used by the test and the CLI. */
export function checkRepo(base = REPO_ROOT) {
  return checkSendGuard(collectSources(join(base, SCAN_ROOT), base));
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const { violations, known, allowed } = checkRepo();
  for (const k of known) console.log(`known unguarded (documented): ${k.path}: lines ${k.lines.join(', ')}`);
  console.log(`allowlisted: ${allowed.length} file(s)`);
  if (violations.length > 0) {
    for (const v of violations) console.error(`tx-review guard: ${v}`);
    process.exitCode = 1;
  } else {
    console.log('tx-review guard: ok');
  }
}
