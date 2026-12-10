#!/usr/bin/env node
// Makes the `npm sbom` CycloneDX output reproducible: replaces the random serialNumber with a UUID derived from
// the lockfile digest and the timestamp with SOURCE_DATE_EPOCH, and pretty-prints with stable key order as emitted.
// `npm sbom` names the root component after the checkout DIRECTORY (e.g. "GhostPay" on a GitHub runner, "ghostpay"
// in a fresh clone), which made the SBOM depend on where the tree was checked out; the root component name is set to
// the root package.json name instead.
// Usage: normalize-sbom.mjs <sbom.json> <lockfile-sha256> <source-date-epoch> [root-package-name]
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS, parseStrictJson, readRegularFileSnapshot } from './release/verify-release-core.mjs';

const here = dirname(fileURLToPath(import.meta.url));
void here;

const argv = process.argv.slice(2);
if (argv.length < 3 || argv.length > 4) {
  console.error('usage: normalize-sbom.mjs <sbom.json> <lockfile-sha256> <source-date-epoch> [root-package-name]');
  process.exit(2);
}

const [file, lockSha, epoch, rootName] = argv;
if (!file || !/^[0-9a-f]{64}$/.test(lockSha ?? '') || !/^[0-9]{1,12}$/.test(epoch ?? '')
  || (rootName !== undefined && !/^(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/.test(rootName))) {
  console.error('usage: normalize-sbom.mjs <sbom.json> <lockfile-sha256> <source-date-epoch> [root-package-name]');
  process.exit(2);
}

const epochNum = Number(epoch);
if (!Number.isSafeInteger(epochNum) || epochNum < 0 || epochNum > LIMITS.MAX_EPOCH) {
  console.error(`normalize-sbom: epoch must be between 0 and ${LIMITS.MAX_EPOCH}`);
  process.exit(2);
}

const fail = (msg) => {
  console.error(`normalize-sbom: ${msg}`);
  process.exit(1);
};

let snap;
try {
  const st = lstatSync(file);
  if (st.isSymbolicLink() || !st.isFile()) fail('SBOM input must be a regular non-symlink file');
  snap = readRegularFileSnapshot(file, { maxBytes: LIMITS.MAX_SBOM_BYTES });
} catch (e) {
  fail(`cannot read SBOM: ${e.message}`);
}

let sbom;
try {
  sbom = parseStrictJson(snap.bytes, { maxBytes: LIMITS.MAX_SBOM_BYTES });
} catch (e) {
  fail(`invalid SBOM JSON: ${e.message}`);
}

if (!sbom || typeof sbom !== 'object' || Array.isArray(sbom)) {
  fail('SBOM root must be a JSON object');
}
if (sbom.bomFormat !== 'CycloneDX') {
  fail(`unexpected SBOM bomFormat: ${String(sbom.bomFormat ?? '')}`);
}
if (!Array.isArray(sbom.components)) {
  fail('SBOM missing components array');
}

function walkComponents(list, out = []) {
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      fail('SBOM contains non-object component');
    }
    out.push(c);
    if (c.components !== undefined) walkComponents(c.components, out);
  }
  return out;
}

const all = walkComponents(sbom.components);
if (sbom.metadata && typeof sbom.metadata === 'object' && sbom.metadata.component && typeof sbom.metadata.component === 'object') {
  walkComponents([sbom.metadata.component], all);
}

for (const c of all) {
  for (const ref of Array.isArray(c.externalReferences) ? c.externalReferences : []) {
    if (ref && typeof ref === 'object' && typeof ref.url === 'string' && /^file:/i.test(ref.url)) {
      // Local host paths must not leak into normalized SBOMs.
      fail(`disallowed local file: distribution URL in SBOM: ${ref.url}`);
    }
  }
}

const h = createHash('sha256').update(`ghostpay-sbom:${lockSha}`).digest('hex');
sbom.serialNumber = `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
if (sbom.metadata && typeof sbom.metadata === 'object' && !Array.isArray(sbom.metadata)) {
  sbom.metadata.timestamp = new Date(epochNum * 1000).toISOString();
  if (rootName && sbom.metadata.component && typeof sbom.metadata.component === 'object' && !Array.isArray(sbom.metadata.component)) {
    sbom.metadata.component.name = rootName;
  }
}
void join;
process.stdout.write(`${JSON.stringify(sbom, null, 2)}\n`);
