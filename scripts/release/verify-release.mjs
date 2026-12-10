#!/usr/bin/env node
// Cross-platform offline verifier for GhostPay releases.
// Usage: verify-release.mjs [options] <tarball> <SHA256SUMS> <expected-commit> <release-manifest.json>
import { lstatSync } from 'node:fs';
import { basename } from 'node:path';
import {
  HEX40_RE,
  LIMITS,
  UsageError,
  cleanupActiveTempDirs,
  sanitizeDiagnosticText,
  verifyRelease,
  writeSanitizedReportAtomic,
} from './verify-release-core.mjs';

process.on('exit', cleanupActiveTempDirs);
process.on('SIGINT', () => { cleanupActiveTempDirs(); process.exit(130); });
process.on('SIGTERM', () => { cleanupActiveTempDirs(); process.exit(143); });

function usageText() {
  return [
    'Usage: verify-release.mjs [options] <tarball> <SHA256SUMS> <expected-commit> <release-manifest.json>',
    '',
    'Options:',
    '  --allowed-signers FILE          External SSH allowed_signers trust root (never inside artifact dir)',
    '  --pgp-keys FILE                 External PGP public key bundle (never inside artifact dir)',
    '  --revocation-file FILE          External SSH key revocation file (KRL/key list)',
    '  --signature FILE                Detached signature over SHA256SUMS',
    '  --manifest-signature FILE       Detached signature over release-manifest.json',
    '  --signature-namespace NS        SSH signature namespace (default: ghostpay-release)',
    '  --verify-tag                    Verify signed annotated git tag in --repo against trust root',
    '  --repo DIR                      Git repository directory for --verify-tag or lockfile lookup',
    '  --tag TAG                       Release tag name for --verify-tag (defaults to manifest version)',
    '  --ancestor-of REF               Require commit to be reachable from REF during --verify-tag',
    '  --lockfile FILE                 Explicit package-lock.json to verify SBOM provenance against',
    '  --policy FILE                   Signed release policy JSON (minimumVersion, revocations, latestVersion)',
    '  --policy-sig FILE               Detached signature over --policy (namespace: ghostpay-release-policy)',
    '  --policy-min-generated-at TIME  Minimum allowed policy generatedAt timestamp (ISO or epoch)',
    '  --require-policy-expiry         Require policy expiresAt field to be present',
    '  --min-version TAG               Minimum allowed release tag (downgrade/rollback protection)',
    '  --fail-on-stale                 Fail closed when a stale-release or expired-policy warning occurs',
    '  --now ISO_OR_EPOCH              Override current time for policy expiration checks',
    '  --compare-repro PATH            Compare raw tarball (and SBOM if dir) against second independent build',
    '  --strict-bundle                 Require build-info.json, HTML CSP, and complete static assets',
    '  --strict-dir                    Fail if unexpected files exist in the artifact directory',
    '  --require-authenticity          Fail unless a trusted detached artifact signature verifies',
    '  --max-uncompressed-bytes N      Override uncompressed archive limit (positive integer)',
    '  --max-members N                 Override archive member limit (positive integer)',
    '  --json                          Print sanitized JSON verification report to stdout',
    '  --report FILE                   Write sanitized JSON verification report atomically to FILE',
    '  -h, --help                      Show this help',
  ].join('\n');
}

function parsePositiveInt(val, flag) {
  if (!/^[1-9][0-9]{0,12}$/.test(val ?? '')) {
    throw new UsageError(`${flag} must be a positive integer`);
  }
  const n = Number(val);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new UsageError(`${flag} is out of safe integer range`);
  }
  return n;
}

function parseNow(val, flag = '--now') {
  if (/^[0-9]{1,12}$/.test(val ?? '')) {
    return Number(val) * 1000;
  }
  const ms = Date.parse(val ?? '');
  if (Number.isNaN(ms)) throw new UsageError(`${flag} must be an ISO timestamp or epoch seconds`);
  return ms;
}

function parseArgs(argv) {
  const opts = {
    allowedSignersPath: null,
    pgpKeysPath: null,
    revocationFilePath: null,
    signaturePath: null,
    manifestSignaturePath: null,
    signatureNamespace: 'ghostpay-release',
    verifyTag: false,
    repoDir: null,
    tagName: null,
    ancestorOf: null,
    lockfilePath: null,
    policyPath: null,
    policySigPath: null,
    minPolicyGeneratedAtMs: null,
    requirePolicyExpiry: false,
    minVersion: null,
    failOnStale: false,
    nowMs: Date.now(),
    compareReproPath: null,
    strictBundle: false,
    strictDir: false,
    requireAuthenticity: false,
    json: false,
    reportPath: null,
    limits: { ...LIMITS },
    help: false,
  };
  const positional = [];
  const needVal = (i, flag) => {
    if (i + 1 >= argv.length) throw new UsageError(`missing value for ${flag}`);
    return argv[i + 1];
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    switch (a) {
      case '-h':
      case '--help':
        opts.help = true;
        return { opts, positional };
      case '--allowed-signers': opts.allowedSignersPath = needVal(i++, a); break;
      case '--pgp-keys': opts.pgpKeysPath = needVal(i++, a); break;
      case '--revocation-file': opts.revocationFilePath = needVal(i++, a); break;
      case '--signature': opts.signaturePath = needVal(i++, a); break;
      case '--manifest-signature': opts.manifestSignaturePath = needVal(i++, a); break;
      case '--signature-namespace': opts.signatureNamespace = needVal(i++, a); break;
      case '--verify-tag': opts.verifyTag = true; break;
      case '--repo': opts.repoDir = needVal(i++, a); break;
      case '--tag': opts.tagName = needVal(i++, a); break;
      case '--ancestor-of': opts.ancestorOf = needVal(i++, a); break;
      case '--lockfile': opts.lockfilePath = needVal(i++, a); break;
      case '--policy': opts.policyPath = needVal(i++, a); break;
      case '--policy-sig': opts.policySigPath = needVal(i++, a); break;
      case '--policy-min-generated-at': opts.minPolicyGeneratedAtMs = parseNow(needVal(i++, a), a); break;
      case '--require-policy-expiry': opts.requirePolicyExpiry = true; break;
      case '--min-version': opts.minVersion = needVal(i++, a); break;
      case '--fail-on-stale': opts.failOnStale = true; break;
      case '--now': opts.nowMs = parseNow(needVal(i++, a)); break;
      case '--compare-repro': opts.compareReproPath = needVal(i++, a); break;
      case '--strict-bundle': opts.strictBundle = true; break;
      case '--strict-dir': opts.strictDir = true; break;
      case '--require-authenticity': opts.requireAuthenticity = true; break;
      case '--max-uncompressed-bytes': opts.limits.MAX_UNCOMPRESSED_BYTES = parsePositiveInt(needVal(i++, a), a); break;
      case '--max-members': opts.limits.MAX_MEMBERS = parsePositiveInt(needVal(i++, a), a); break;
      case '--json': opts.json = true; break;
      case '--report': opts.reportPath = needVal(i++, a); break;
      default:
        if (a.startsWith('-')) throw new UsageError(`unknown option: ${a}`);
        positional.push(a);
    }
  }
  if ((opts.tagName !== null || opts.ancestorOf !== null) && !opts.verifyTag) {
    throw new UsageError('--tag and --ancestor-of require --verify-tag');
  }
  if ((opts.policySigPath !== null || opts.minPolicyGeneratedAtMs !== null || opts.requirePolicyExpiry) && !opts.policyPath) {
    throw new UsageError('--policy-sig, --policy-min-generated-at, and --require-policy-expiry require --policy');
  }
  return { opts, positional };
}

function lstatExists(p) {
  try {
    return lstatSync(p);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e;
  }
}

function formatChecklist(ver, name, wantCommit) {
  return [
    '',
    'Hash checks above only show that these files are consistent with each other. They do not show they are authentic unless a pinned detached signature was also verified.',
    'Remaining steps (see docs/operators/release-and-verify.md):',
    `  [ ] Verify the signed tag against the independently published key, and that it points at the commit you passed:`,
    `        bash scripts/verify-tag.sh --allowed-signers <your copy of allowed_signers> ${ver || '<tag>'} ${wantCommit}`,
    `  [ ] Verify the build attestation:`,
    `        gh attestation verify "${name}" --repo <owner>/<repo> --source-ref refs/tags/${ver || '<tag>'}`,
    `  [ ] Optional: rebuild from the tagged commit (scripts/release-build.sh) and compare the tarball sha256.`,
    `  [ ] Compare against the files your host actually serves:   sha256sum <each served file>  vs  the tarball contents`,
    `      (do this from a separate machine/network; the in-app hash widget cannot do this for you)`,
    `  [ ] Compare deployments/*.json router/announcer/feeRecipient with addresses published through an independent channel.`,
  ].join('\n');
}

function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    console.error(usageText());
    process.exit(2);
  }

  const { opts, positional } = parsed;
  if (opts.help) {
    console.log(usageText());
    process.exit(0);
  }
  if (positional.length !== 4) {
    console.error(usageText());
    process.exit(2);
  }

  const [tarballPath, sumsPath, expectedCommit, manifestPath] = positional;

  // Match verify-release.sh exit contracts for missing inputs vs symlinked inputs:
  const tarSt = lstatExists(tarballPath);
  if (!tarSt) {
    console.error(`no such file: ${sanitizeDiagnosticText(tarballPath, [tarballPath])}`);
    process.exit(2);
  }
  const sumsSt = lstatExists(sumsPath);
  if (!sumsSt) {
    console.error(`no such file: ${sanitizeDiagnosticText(sumsPath, [sumsPath])}`);
    process.exit(2);
  }
  if (!HEX40_RE.test(expectedCommit)) {
    console.error('expected commit must be a full 40-hex SHA');
    process.exit(2);
  }
  const manSt = lstatExists(manifestPath);
  if (!manSt) {
    const msg = sanitizeDiagnosticText(`release manifest not found: ${basename(manifestPath)} (download release-manifest.json next to SHA256SUMS)`, [manifestPath]);
    if (opts.json) {
      const failReport = {
        ok: false,
        verdicts: {
          integrity: 'failed',
          authenticity: 'failed',
          tagAuthenticity: 'unchecked',
          reproducibility: 'unchecked',
          securityQualification: 'not-established-offline',
          policyStatus: 'not-checked',
        },
        release: { version: null, commit: expectedCommit, tarball: basename(tarballPath), tarballSha256: null, strictBundle: opts.strictBundle, signerPrincipal: null, signerFormat: null },
        passes: [],
        warnings: [],
        errors: [msg],
      };
      if (opts.reportPath) {
        try { writeSanitizedReportAtomic(opts.reportPath, failReport); } catch (e) { console.error(`ERROR: cannot write report: ${sanitizeDiagnosticText(e.message, [opts.reportPath])}`); }
      }
      console.log(JSON.stringify(failReport, null, 2));
    } else {
      console.log(`FAIL  ${msg}`);
      console.log('RESULT: FAILED');
    }
    process.exit(1);
  }

  let result;
  try {
    result = verifyRelease({
      ...opts,
      tarballPath,
      sumsPath,
      expectedCommit,
      manifestPath,
    });
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(e.message);
      process.exit(2);
    }
    console.error(`FAIL  verification error: ${sanitizeDiagnosticText(e.message)}`);
    console.error('RESULT: FAILED');
    process.exit(1);
  }

  if (opts.reportPath) {
    try {
      writeSanitizedReportAtomic(opts.reportPath, result);
    } catch (e) {
      result.ok = false;
      result.errors.push(`cannot write sanitized report: ${sanitizeDiagnosticText(e.message, [opts.reportPath])}`);
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }

  for (const p of result.passes) console.log(`PASS  ${p}`);
  for (const w of result.warnings) console.log(`WARN  ${w}`);
  for (const e of result.errors) console.log(`FAIL  ${e}`);
  console.log(`VERDICTS  integrity=${result.verdicts.integrity} authenticity=${result.verdicts.authenticity} tag=${result.verdicts.tagAuthenticity} reproducibility=${result.verdicts.reproducibility} policy=${result.verdicts.policyStatus} security_qualification=${result.verdicts.securityQualification}`);

  if (result.verdicts.integrity === 'verified' && result.verdicts.authenticity !== 'verified') {
    console.log(formatChecklist(result.release.version, result.release.tarball, expectedCommit));
  }

  if (result.ok) {
    if (result.verdicts.authenticity === 'verified') {
      console.log('RESULT: verified (integrity + authenticity); hash checks passed');
    } else if (result.verdicts.tagAuthenticity === 'verified') {
      console.log('RESULT: tag verified, artifact signatures unchecked; hash checks passed');
    } else {
      console.log('RESULT: hash checks passed');
    }
    process.exit(0);
  }
  console.log('RESULT: FAILED');
  process.exit(1);
}

main();
