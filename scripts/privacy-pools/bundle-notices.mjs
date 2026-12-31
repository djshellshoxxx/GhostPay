// Licence notices for the opt-in local Privacy Pools V1 bundle. Minification drops the headers inside the SDK, so
// every package it can pull in is listed with its licence text. Over-including is harmless; omitting is not.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENTRY = 'node_modules/@0xbow/privacy-pools-core-sdk';
const LICENCE_FILE = /^(licen[cs]e|copying|notice)/i;
const MIT_TEXT = `Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.`;

/** Full texts for packages that declare a licence but ship no file (the SDK itself among them). A package declaring any
 * other licence without a file stops the build rather than leaving a pointer to a text that is not there. */
const STANDARD_TEXTS = {
  'GPL-3.0': ['GNU General Public License 3.0', (root) => readFileSync(join(root, 'node_modules/snarkjs/COPYING'), 'utf8')],
  'Apache-2.0': ['Apache License 2.0', (root) => readFileSync(join(root, 'node_modules/typescript/LICENSE.txt'), 'utf8')],
  MIT: ['MIT License', () => `Copyright (c) the authors of each package listed above that points here.\n\n${MIT_TEXT}`],
};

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
    if (texts.length === 0 && !(license in STANDARD_TEXTS)) throw new Error(`no licence text for ${name}@${version} (${license})`);
    return `== ${name}@${version} (${license}) ==\n${texts.join('\n\n') || `Ships no licence file. See the standard text for ${license} below.`}`;
  });
  const standard = Object.values(STANDARD_TEXTS).map(([title, text]) => `== ${title} ==\n${text(root).trim()}`);
  return [
    `DO NOT PUBLISH. This is the opt-in local Privacy Pools V1 build (testnet only, experimental and unaudited).
It contains GPL-3.0 code (snarkjs, ffjavascript and others, partly inlined in @0xbow/privacy-pools-core-sdk).
Handing this folder to anyone else needs an owner licence decision: docs/qualification/privacy-pools-v1/LICENCES.md.
Below: the pool SDK and every package it can pull into the build, then the standard licence texts.`,
    ...sections,
    ...standard,
  ].join('\n\n') + '\n';
}
