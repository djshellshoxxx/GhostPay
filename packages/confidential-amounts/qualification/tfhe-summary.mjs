// Machine-readable and human-readable summaries for P13 TFHE local qualification receipts.

export function computeLatencyStats(values) {
  const nums = (Array.isArray(values) ? values : []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) {
    return { count: 0, min: null, p50: null, p95: null, max: null, mean: null };
  }
  const sorted = [...nums].sort((a, b) => a - b);
  const quantile = (q) => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return Number(sorted[idx].toFixed(1));
  };
  const sum = sorted.reduce((acc, x) => acc + x, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(1)),
    p50: quantile(0.5),
    p95: quantile(0.95),
    max: Number(sorted[sorted.length - 1].toFixed(1)),
    mean: Number((sum / sorted.length).toFixed(1)),
  };
}

export function generateSummary(receipt) {
  const rounds = Array.isArray(receipt?.node?.rounds) ? receipt.node.rounds : [];
  const passedRounds = rounds.filter((r) => r.status === 'passed');
  const encStats = computeLatencyStats(passedRounds.map((r) => r.encryptProveMs));
  const decStats = computeLatencyStats(passedRounds.map((r) => r.verifyExpandDecryptMs));

  const negEntries = Object.entries(receipt?.negative?.checks ?? {});
  const negPassed = negEntries.filter(([, c]) => c?.status === 'passed').length;
  const negFailed = negEntries.filter(([, c]) => c?.status !== 'passed').length;

  const browsers = {};
  for (const [name, b] of Object.entries(receipt?.browsers ?? {})) {
    browsers[name] = {
      requested: Boolean(b?.requested),
      status: b?.status ?? 'unknown',
      browserVersion: b?.browserVersion ?? null,
      wasmVerified: Boolean(b?.wasmVerified),
      nodeVerifiedAndDecrypted: Boolean(b?.nodeVerifiedAndDecrypted),
      egressLoopbackOnly: Boolean(b?.egressLoopbackOnly),
      egressBlockedCount: b?.egressBlockedCount ?? 0,
      encryptProveU64Ms: b?.encryptProveU64Ms ?? null,
      reason: b?.reason ?? null,
    };
  }

  return {
    schema: 'ghostpay.p13.tfhe-qualification-summary/v1',
    receiptSchema: receipt.schema,
    runId: receipt.runId,
    status: receipt.status,
    exitCode: receipt.exitCode,
    startedAt: receipt.startedAt,
    completedAt: receipt.completedAt,
    resumedFromRunId: receipt.resumedFromRunId ?? null,
    resumeCount: receipt.resumeCount ?? 0,
    runtime: receipt.runtime,
    parameters: receipt.parameters,
    provenance: {
      gitCommit: receipt.provenance?.gitCommit ?? null,
      gitDirty: receipt.provenance?.gitDirty ?? null,
      lockfileSha256: receipt.provenance?.lockfileSha256 ?? null,
      wasmVersion: receipt.provenance?.wasm?.version ?? null,
      wasmSha256: receipt.provenance?.wasm?.sha256 ?? null,
    },
    setup: {
      status: receipt.setup?.status ?? 'unknown',
      crsSource: receipt.setup?.crsSource ?? null,
      crsSha256: receipt.setup?.crsSha256 ?? null,
      crsLoadOrGenerateMs: receipt.setup?.crsLoadOrGenerateMs ?? null,
    },
    node: {
      status: receipt.node?.status ?? 'unknown',
      completedRounds: receipt.node?.completedRounds ?? 0,
      failedRounds: receipt.node?.failedRounds ?? 0,
      skippedRounds: receipt.node?.skippedRounds ?? 0,
      interruptedRounds: receipt.node?.interruptedRounds ?? 0,
      rssPeakMB: receipt.node?.rssPeakMB ?? null,
      encryptProveMs: encStats,
      verifyExpandDecryptMs: decStats,
    },
    negative: {
      status: receipt.negative?.status ?? 'unknown',
      total: negEntries.length,
      passed: negPassed,
      failed: negFailed,
    },
    browsers,
    limits: receipt.limits ?? [],
    receiptDigest: receipt.integrity?.digest ?? null,
  };
}

export function formatSummaryMarkdown(summary) {
  const lines = [
    '# P13 Local TFHE Qualification Summary',
    '',
    `- **Run ID:** \`${summary.runId}\``,
    `- **Overall Status:** \`${summary.status}\` (exitCode: \`${summary.exitCode}\`)`,
    `- **Receipt Schema:** \`${summary.receiptSchema}\``,
    `- **Receipt SHA-256 Digest:** \`${summary.receiptDigest}\``,
    `- **Git Commit / Dirty:** \`${summary.provenance.gitCommit}\` (dirty=\`${summary.provenance.gitDirty}\`)`,
    `- **Lockfile SHA-256:** \`${summary.provenance.lockfileSha256}\``,
    `- **TFHE WASM:** v${summary.provenance.wasmVersion} (\`${summary.provenance.wasmSha256}\`)`,
    `- **Runtime:** Node \`${summary.runtime?.node}\` (${summary.runtime?.platform}/${summary.runtime?.arch})`,
    `- **Parameters:** \`crsBits=${summary.parameters?.crsBits}\`, \`targetRuns=${summary.parameters?.targetRuns}\`, \`concurrency=${summary.parameters?.concurrency}\`, \`seed=${summary.parameters?.seed}\``,
    '',
    '## Node Rounds & Negative Checks',
    '',
    `- **Node Status:** \`${summary.node.status}\` (${summary.node.completedRounds}/${summary.parameters?.targetRuns} completed, failed=${summary.node.failedRounds}, skipped=${summary.node.skippedRounds}, interrupted=${summary.node.interruptedRounds}, peakRSS=${summary.node.rssPeakMB} MB)`,
    `- **Encrypt + Prove (ms):** min=${summary.node.encryptProveMs.min}, p50=${summary.node.encryptProveMs.p50}, p95=${summary.node.encryptProveMs.p95}, max=${summary.node.encryptProveMs.max}`,
    `- **Verify + Expand + Decrypt (ms):** min=${summary.node.verifyExpandDecryptMs.min}, p50=${summary.node.verifyExpandDecryptMs.p50}, p95=${summary.node.verifyExpandDecryptMs.p95}, max=${summary.node.verifyExpandDecryptMs.max}`,
    `- **Negative Checks:** \`${summary.negative.status}\` (${summary.negative.passed}/${summary.negative.total} passed)`,
    '',
    '## Browser Matrix',
    '',
    '| Browser | Requested | Status | Version | WASM Verified | Loopback Egress | Encrypt+Prove (ms) | Notes |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  const browserEntries = Object.entries(summary.browsers ?? {});
  if (browserEntries.length === 0) {
    lines.push('| (none) | false | skipped | - | false | - | - | No browsers requested |');
  } else {
    for (const [name, b] of browserEntries) {
      lines.push(
        `| ${name} | ${b.requested} | ${b.status} | ${b.browserVersion ?? '-'} | ${b.wasmVerified} | ${b.egressLoopbackOnly} (blocked=${b.egressBlockedCount}) | ${b.encryptProveU64Ms ?? '-'} | ${b.reason ?? '-'} |`,
      );
    }
  }
  lines.push('', '## Scope & Limits', '', ...(summary.limits ?? []).map((l) => `- ${l}`), '');
  return lines.join('\n');
}
