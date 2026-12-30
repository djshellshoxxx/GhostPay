#!/usr/bin/env node
// Licence inventory of every installed package in this isolated harness (reads node_modules package.json files and
// the harness package-lock.json). Writes evidence/licences.json; prints a summary. No network.
//   node src/licence-report.mjs [--out evidence/licences.json]
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FLAG = /GPL|AGPL|LGPL|SSPL|BUSL|UNLICENSED|NONE|UNKNOWN/i;
const LICENCE_FILES = /^(LICEN[CS]E|COPYING|NOTICE)(\.|$)/i;

export function collectLicences(root = ROOT) {
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const direct = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).dependencies;
  const rows = [];
  for (const [path, meta] of Object.entries(lock.packages)) {
    if (path === '') continue;
    const pj = join(root, path, 'package.json');
    let pkg = {};
    if (existsSync(pj)) pkg = JSON.parse(readFileSync(pj, 'utf8'));
    let licence = meta.license ?? pkg.license ?? (Array.isArray(pkg.licenses) ? pkg.licenses.map((l) => l.type ?? l).join(' OR ') : undefined);
    if (typeof licence === 'object' && licence !== null) licence = licence.type;
    const dir = join(root, path);
    const files = existsSync(dir) ? readdirSync(dir).filter((f) => LICENCE_FILES.test(f)) : [];
    const name = path.replace(/^.*node_modules\//, '');
    rows.push({
      name, version: meta.version, path, licence: licence ?? 'NONE-DECLARED', licenceFiles: files,
      direct: Object.prototype.hasOwnProperty.call(direct, name) && !path.slice('node_modules/'.length).includes('node_modules/'),
      dev: Boolean(meta.dev), optional: Boolean(meta.optional), hasInstallScript: Boolean(meta.hasInstallScript),
      flagged: FLAG.test(String(licence ?? 'NONE')) || files.length === 0,
    });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path));
  const byLicence = {};
  for (const r of rows) byLicence[r.licence] = (byLicence[r.licence] ?? 0) + 1;
  return { packages: rows.length, byLicence, direct: rows.filter((r) => r.direct), flagged: rows.filter((r) => r.flagged), installScripts: rows.filter((r) => r.hasInstallScript).map((r) => `${r.name}@${r.version}`), rows };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { values } = parseArgs({ options: { out: { type: 'string', default: join(ROOT, 'evidence/licences.json') } } });
  const r = collectLicences();
  mkdirSync(dirname(resolve(values.out)), { recursive: true });
  writeFileSync(resolve(values.out), `${JSON.stringify(r, null, 2)}\n`);
  console.log(JSON.stringify({ packages: r.packages, byLicence: r.byLicence, direct: r.direct.map((d) => `${d.name}@${d.version} ${d.licence}`), flaggedCount: r.flagged.length, installScripts: r.installScripts }, null, 2));
}
