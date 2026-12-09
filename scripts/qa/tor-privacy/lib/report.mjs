// Writes report.json and a short summary.md. Evidence only; no secrets (cases are redacted before they get here).
import fs from 'node:fs';
import path from 'node:path';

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
    L.push(`- ${l.level}: slider=${l.prefs['browser.security_level.security_slider'] ?? 'n/a'} custom(at start)=${l.prefsAtStart?.['browser.security_level.security_custom'] ?? 'n/a'} restartedToApplyLevel=${l.restartedToApplyLevel} js=${l.prefs['javascript.enabled']} wasm=${l.prefs['javascript.options.wasm']}; SOCKS app=${l.socksSummary.counts.app} browser-internal=${l.socksSummary.counts['browser-internal']} other=${l.socksSummary.counts.other}; off-origin app connections: ${l.socksSummary.appConnectionsToAnythingExceptOnionOrigin.length}; other-key connections (fail closed): ${l.socksSummary.otherIsolationKeyConnections?.length ?? 0}; strace findings: ${l.straceFindings.reduce((n, s) => n + s.findings.length, 0)} (not present in the idle-browser baseline: ${(l.straceVsIdleBaseline ?? []).filter((f) => !f.alsoInIdleBrowserBaseline).length})`);
    L.push(`  - pref diff (user vs default branch, after restore): ${JSON.stringify(l.prefDiff?.counts)}; verdict ${l.prefDiff?.verdict}`);
    for (const c of l.cases.filter((c) => c.status === 'FAIL' || c.status === 'BLOCKED')) L.push(`  - ${c.id} ${c.status}: ${c.reason}`);
  }
  if (report.prefPlan) L.push('', '## Pref neutralization', `Before restore: ${JSON.stringify(report.prefPlan.before.counts)}; restored to default-branch value: ${Object.keys(report.prefPlan.setToDefaultBranchValue).length}; cleared (no default exists): ${report.prefPlan.clearedBecauseNoDefaultExists.length}`);
  const l0 = report.levels[0];
  if (l0?.prefDiff) { L.push('', `### Remaining differences at start (${l0.level}), non-equal only`); for (const r of l0.prefDiff.table) L.push(`- [${r.class}] ${r.name} = ${JSON.stringify(r.value)} (default ${JSON.stringify(r.default)})`); }
  L.push('', '## Controls (never counted as a qualification pass)');
  for (const c of report.controls) L.push(`- ${c.id} [${c.kind}] ${c.level ?? ''}: ${c.result}`);
  if (!report.controls.length) L.push('- NOT RUN in this run (--no-controls): detector power is not shown by this report');
  fs.writeFileSync(path.join(runDir, 'summary.md'), L.join('\n') + '\n');
}
