// Writes report.json and a short summary.md. Evidence only; no secrets (cases are redacted before they get here).
import fs from 'node:fs';
import path from 'node:path';

export function writeReports(runDir, report, caseIds) {
  fs.writeFileSync(path.join(runDir, 'report.json'), JSON.stringify(report, null, 2));
  const L = [`# Tor Browser qualification ${report.runId}`, '',
    `Browser: ${report.browser.name} ${report.browser.version ?? '?'} (build ${report.browser.buildId ?? '?'}); artifact files: ${report.artifact.files.length}; synthetic onion: ${report.syntheticOnion}`, '',
    'Scope: Tor Browser COMPATIBILITY with a TEST-ONLY local SOCKS observer standing in for Tor. Not anonymity, not the Tor network, no fingerprinting claim.', '',
    `| case | ${report.levels.map((l) => l.level).join(' | ')} |`, `|---|${report.levels.map(() => '---').join('|')}|`];
  for (const id of caseIds) L.push(`| ${id} | ${report.levels.map((l) => l.cases.find((c) => c.id === id)?.status ?? '-').join(' | ')} |`);
  L.push('', '## Levels');
  for (const l of report.levels) {
    L.push(`- ${l.level}: slider=${l.prefs['browser.security_level.security_slider']} custom(at start)=${l.prefsAtStart?.['browser.security_level.security_custom']} restartedToApplyLevel=${l.restartedToApplyLevel} js=${l.prefs['javascript.enabled']} wasm=${l.prefs['javascript.options.wasm']}; SOCKS app=${l.socksSummary.counts.app} browser-internal=${l.socksSummary.counts['browser-internal']} other=${l.socksSummary.counts.other}; off-origin app connections: ${l.socksSummary.appConnectionsToAnythingExceptOnionOrigin.length}; other-key connections (fail closed): ${l.socksSummary.otherIsolationKeyConnections?.length ?? 0}; prefs differing from Tor Browser defaults at start: ${l.prefsDifferingFromTorBrowserDefaults?.runtimeUserValued?.length ?? '?'} (see report.json); strace findings: ${l.straceFindings.reduce((n, s) => n + s.findings.length, 0)}`);
    for (const c of l.cases.filter((c) => c.status === 'FAIL' || c.status === 'BLOCKED')) L.push(`  - ${c.id} ${c.status}: ${c.reason}`);
  }
  L.push('', '## Controls (never counted as a qualification pass)');
  for (const c of report.controls) L.push(`- ${c.id} [${c.kind}]: ${c.result}`);
  fs.writeFileSync(path.join(runDir, 'summary.md'), L.join('\n') + '\n');
}
