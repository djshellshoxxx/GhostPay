// Licence notices for the opt-in local Privacy Pools V1 bundle. Minification drops the headers inside the SDK, so
// every package it can pull in is listed with its licence text. Over-including is harmless; omitting is not.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENTRY = 'node_modules/@0xbow/privacy-pools-core-sdk';
const LICENCE_FILE = /^(licen[cs]e|copying|notice)/i;
/** Full texts for packages that declare a licence but ship no file (the SDK itself among them). */
const STANDARD_TEXTS = [
  ['GNU General Public License 3.0', 'node_modules/snarkjs/COPYING'],
  ['Apache License 2.0', 'node_modules/typescript/LICENSE.txt'],
];

/** The package at `name` as Node resolves it from `from`, both as lockfile keys. */
function locate(packages, from, name) {
  for (let base = from; ; base = base.slice(0, Math.max(0, base.lastIndexOf('/node_modules/')))) {
    const key = `${base === '' ? '' : `${base}/`}node_modules/${name}`;
    if (key in packages) return key;
    if (base === '') return undefined;
  }
}

function closure(packages) {
  const seen = new Set();
  const stack = [ENTRY];
  while (stack.length > 0) {
    const key = stack.pop();
    if (key === undefined || seen.has(key)) continue;
    seen.add(key);
    const { dependencies = {}, optionalDependencies = {} } = packages[key];
    for (const name of Object.keys({ ...dependencies, ...optionalDependencies })) stack.push(locate(packages, key, name));
  }
  return [...seen].sort();
}

export function bundleNotices(root = ROOT) {
  const { packages } = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const sections = closure(packages).map((key) => {
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const { version, license = 'not declared' } = packages[key];
    const dir = join(root, key);
    const texts = existsSync(dir)
      ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && LICENCE_FILE.test(e.name)).map((e) => readFileSync(join(dir, e.name), 'utf8').trim())
      : [];
    return `== ${name}@${version} (${license}) ==\n${texts.join('\n\n') || `Ships no licence file. See the standard text for ${license} below.`}`;
  });
  const standard = STANDARD_TEXTS.map(([title, path]) => `== ${title} ==\n${readFileSync(join(root, path), 'utf8').trim()}`);
  return [
    `DO NOT PUBLISH. This is the opt-in local Privacy Pools V1 build (testnet only, experimental and unaudited).
It contains GPL-3.0 code (snarkjs, ffjavascript and others, partly inlined in @0xbow/privacy-pools-core-sdk).
Handing this folder to anyone else needs an owner licence decision: docs/qualification/privacy-pools-v1/LICENCES.md.
Below: the pool SDK and every package it can pull into the build, then the standard licence texts.`,
    ...sections,
    ...standard,
  ].join('\n\n') + '\n';
}
