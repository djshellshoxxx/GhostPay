// Writes report.json and a short summary.md. Evidence only; no secrets (cases are redacted before they get here).
import fs from 'node:fs';
import path from 'node:path';

const CONTROL_OK = /^(DETECTOR WORKS|NOT FLAGGED \(correct\)|DETECTED \(detector works|INEFFECTIVE: )/;
const CONTROL_BROKEN = /^(NOT DETECTED|DETECTOR NOT PROVEN|UNEXPECTED)/;
/**
 * Exit code of a run with no qualification case (--controls-only): 0 only when every control shows its expected outcome, 1 when a
 * detector did not detect (or a negative control was flagged), 3 when a control is BLOCKED / not discriminating, or none ran.
 */
export function controlsExitCode(controls = []) {
  if (!controls.length) return 3;
  if (controls.some((c) => CONTROL_BROKEN.test(c.result ?? ''))) return 1;
  return controls.every((c) => CONTROL_OK.test(c.result ?? '')) ? 0 : 3;
}
/**
 * Process exit code for a qualification run: 1 when any qualification case FAILs (controls are never counted), else 3 when any
 * case is BLOCKED or NOT RUN, or an expected case id (expectedIds) is missing from a level (nothing failed but something was not
 * proven), else 0. A run with no qualification case at all (--controls-only) uses controlsExitCode. 2: usage/environment errors.
 */
export function computeExitCode(report, expectedIds = null) {
  const levels = report.levels ?? [];
  const cases = levels.flatMap((l) => l.cases ?? []);
  if (!cases.length) return controlsExitCode(report.controls ?? []);
  if (cases.some((c) => c.status === 'FAIL')) return 1;
  if (cases.some((c) => c.status === 'BLOCKED' || c.status === 'NOT RUN')) return 3;
  if (expectedIds && levels.some((l) => expectedIds.some((id) => !(l.cases ?? []).some((c) => c.id === id)))) return 3;
  return 0;
}

export function writeReports(runDir, report, caseIds) {
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  const tor = report.kind !== 'firefox-esr';
  const L = [`# ${tor ? 'Tor Browser' : 'Firefox ESR (NOT Tor Browser)'} qualification ${report.runId}`, '',
    `Browser: ${report.browser.name} ${report.browser.version ?? '?'} (build ${report.browser.buildId ?? '?'}); origin variant: ${report.origin}; artifact files: ${report.artifact.files.length}; synthetic onion: ${report.syntheticOnion ?? 'n/a'}`, '',
    tor ? 'Scope: Tor Browser COMPATIBILITY with a TEST-ONLY local SOCKS observer standing in for Tor. Not anonymity, not the Tor network, no fingerprinting claim.' : 'Scope: ordinary Firefox ESR compatibility only. These are NOT Tor Browser results; Firefox has no security levels, no first-party isolation key and no Tor fingerprinting protections.', '',
    ...(report.tlsFixture ? [`TLS: ${report.tlsFixture.label}; hosts ${report.tlsFixture.hosts.join(', ')}; artifact served under ${report.tlsFixture.servedUnder} with ${report.tlsFixture.extraHeaders} extra headers.`, ''] : []),
    `| case | ${report.levels.map((l) => l.level).join(' | ')} |`, `|---|${report.levels.map(() => '---').join('|')}|`];
  for (const id of caseIds) L.push(`| ${id} | ${report.levels.map((l) => l.cases.find((c) => c.id === id)?.status ?? '-').join(' | ')} |`);
  L.push('', '## Levels');
  for (const l of report.levels) {
    L.push(`- ${l.level}: slider=${l.prefs['browser.security_level.security_slider'] ?? 'n/a'} custom(at start)=${l.prefsAtStart?.['browser.security_level.security_custom'] ?? 'n/a'} restartedToApplyLevel=${l.restartedToApplyLevel} js=${l.prefs['javascript.enabled']} wasm=${l.prefs['javascript.options.wasm']}; SOCKS app=${l.socksSummary.counts.app} browser-internal=${l.socksSummary.counts['browser-internal']} other=${l.socksSummary.counts.other}; off-origin app connections: ${l.socksSummary.appConnectionsToAnythingExceptOnionOrigin.length}; other-key/unattributed connections (fail closed): ${l.socksSummary.otherIsolationKeyConnections?.length ?? 0}; strace findings: ${l.straceFindings.reduce((n, s) => n + s.findings.length, 0)} (not present in the idle-browser baseline: ${(l.straceVsIdleBaseline ?? []).filter((f) => !f.alsoInIdleBrowserBaseline).length})`);
    L.push(`  - pref diff (user vs default branch, after restore): ${JSON.stringify(l.prefDiff?.counts)}; verdict ${l.prefDiff?.verdict}`);
    for (const c of l.cases.filter((c) => c.status === 'FAIL' || c.status === 'BLOCKED')) L.push(`  - ${c.id} ${c.status}: ${c.reason}`);
  }
  if (report.prefPlan) L.push('', '## Pref neutralization', `Before restore: ${JSON.stringify(report.prefPlan.before.counts)}; restored to default-branch value: ${Object.keys(report.prefPlan.setToDefaultBranchValue).length}; cleared (no default exists): ${report.prefPlan.clearedBecauseNoDefaultExists.length}`);
  for (const l of report.levels) {
    if (!l?.prefDiff) continue;
    L.push('', `### Remaining differences at start (${l.level}), non-equal only`);
    for (const r of l.prefDiff.table) L.push(`- [${r.class}] ${r.name} = ${JSON.stringify(r.value)} (default ${JSON.stringify(r.default)})`);
  }
  L.push('', report.levels.length
    ? `Exit code for this run: ${computeExitCode(report, caseIds)} (1 = a qualification case FAILed, 3 = none failed but one is BLOCKED / NOT RUN / missing, 0 = no FAIL/BLOCKED/NOT RUN; controls excluded)`
    : `Exit code for this run: ${computeExitCode(report, caseIds)} (no qualification case ran: controls only; 0 = every control showed its expected outcome, 1 = a detector did not detect or a negative control was flagged, 3 = a control BLOCKED / not discriminating / none ran)`);
  L.push('', '## Controls (never counted as a qualification pass)');
  for (const c of report.controls) L.push(`- ${c.id} [${c.kind}] ${c.level ?? ''}: ${c.result}`);
  if (!report.controls.length) L.push('- NOT RUN in this run (--no-controls): detector power is not shown by this report');
  fs.writeFileSync(path.join(runDir, 'summary.md'), L.join('\n') + '\n');
}
