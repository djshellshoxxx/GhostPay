#!/usr/bin/env node
// Makes the `npm sbom` CycloneDX output reproducible: replaces the random serialNumber with a UUID derived from
// the lockfile digest and the timestamp with SOURCE_DATE_EPOCH, and pretty-prints with stable key order as emitted.
// `npm sbom` names the root component after the checkout DIRECTORY (e.g. "GhostPay" on a GitHub runner, "ghostpay"
// in a fresh clone), which made the SBOM depend on where the tree was checked out; the root component name is set to
// the root package.json name instead.
// Release builds also pass the pinned lockfile to resolve npm workspace names and repeated installations.
// Usage: normalize-sbom.mjs <sbom.json> <lockfile-sha256> <source-date-epoch> [root-package-name [lockfile]]
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { LIMITS, parseStrictJson, readRegularFileSnapshot, validateSbom } from './release/verify-release-core.mjs';

const argv = process.argv.slice(2);
const [file, lockSha, epoch, rootName, lockfile] = argv;
if (argv.length < 3 || argv.length > 5 || lockfile === '' ||
  !file || !/^[0-9a-f]{64}$/.test(lockSha ?? '') || !/^[0-9]{1,12}$/.test(epoch ?? '')
  || (rootName !== undefined && !/^(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+$/.test(rootName))) {
  console.error('usage: normalize-sbom.mjs <sbom.json> <lockfile-sha256> <source-date-epoch> [root-package-name [lockfile]]');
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

// npm 10 names workspaces after their directory, and emits one component per
// installation with the same bom-ref. Keep one identity and every install path.
const pathProperty = 'cdx:npm:package:path';
function installPaths(component) {
  return (component.properties ?? []).filter(p => p.name === pathProperty).map(p => p.value);
}
function withoutPaths(component) {
  return { ...component, properties: component.properties.filter(p => p.name !== pathProperty) };
}
function normalizeNpmInventory(packages) {
  const byRef = new Map();
  const locations = new Set();
  const repeated = new Set();
  sbom.components = sbom.components.filter(component => {
    const ref = component['bom-ref'];
    const paths = installPaths(component);
    if (!paths.length) fail('npm component has no installation path');
    for (const path of paths) {
      if (typeof path !== 'string' || locations.has(path) || !Object.hasOwn(packages, path)) {
        fail('missing or repeated npm installation path');
      }
      locations.add(path);
      const entry = packages[path];
      const workspace = /^(apps|packages)\/[^/]+$/.test(path);
      const name = entry.name ?? (workspace ? undefined : path.split('node_modules/').pop());
      if (workspace && paths.length === 1 && component.name === path.split('/')[1]) component.name = name;
      if (typeof name !== 'string' || component.name !== name || component.version !== entry.version ||
          ref !== `${name}@${entry.version}` || component.purl !== `pkg:npm/${name.replace(/^@/, '%40')}@${entry.version}`) {
        fail('npm identity differs from lockfile or package URL');
      }
      // Check each physical copy, including already grouped input. Name and
      // version alone cannot distinguish different contents at two paths.
      if (!workspace) {
        const hashes = (component.hashes ?? []).filter(h => /^sha-?512$/i.test(h.alg));
        if (!path.includes('node_modules/') || hashes.length !== 1 ||
            !/^[a-f0-9]{128}$/i.test(hashes[0].content) ||
            entry.integrity !== 'sha512-' + Buffer.from(hashes[0].content, 'hex').toString('base64')) {
          fail('npm installation hash differs from the pinned path');
        }
      }
    }
    const prior = byRef.get(ref);
    if (!prior) {
      byRef.set(ref, component);
      return true;
    }
    if (!isDeepStrictEqual(withoutPaths(component), withoutPaths(prior))) {
      fail('conflicting npm installations share a bom-ref');
    }
    prior.properties.push(...component.properties.filter(p => p.name === pathProperty));
    repeated.add(ref);
    return false;
  });
  const edges = new Map();
  if (Array.isArray(sbom.dependencies)) sbom.dependencies = sbom.dependencies.filter(edge => {
    if (!edges.has(edge.ref)) {
      edges.set(edge.ref, edge);
      return true;
    }
    if (!repeated.has(edge.ref) || !isDeepStrictEqual(edges.get(edge.ref), edge)) {
      fail('conflicting or unexpected dependency entries share a ref');
    }
    return false;
  });
}

let lockfileBytes;
if (lockfile !== undefined) {
  try {
    const options = { maxBytes: LIMITS.MAX_LOCKFILE_BYTES };
    lockfileBytes = readRegularFileSnapshot(lockfile, options).bytes;
    if (createHash('sha256').update(lockfileBytes).digest('hex') !== lockSha) fail('lockfile digest mismatch');
    normalizeNpmInventory(parseStrictJson(lockfileBytes, options).packages);
  } catch (e) {
    fail(`could not normalize npm inventory: ${e.message}`);
  }
}
const output = `${JSON.stringify(sbom, null, 2)}\n`;
if (lockfileBytes !== undefined) {
  const check = validateSbom(Buffer.from(output), {
    lockfileBytes, lockfileSha256: lockSha, sourceDateEpoch: epochNum, strictBundle: true,
  });
  if (!check.ok) fail(check.errors.join('\n'));
}
process.stdout.write(output);
