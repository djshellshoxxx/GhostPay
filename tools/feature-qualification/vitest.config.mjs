import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
// Test against this checkout's source, never stale workspace dist output or another worker's build.
const alias = [];
for (const parent of ['packages', 'apps']) for (const name of readdirSync(resolve(root, parent))) {
  const folder = resolve(root, parent, name);
  const manifest = resolve(folder, 'package.json');
  if (!existsSync(manifest)) continue;
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  if (!pkg.name?.startsWith('@ghostpay/')) continue;
  const exports = pkg.exports && typeof pkg.exports === 'object' ? pkg.exports : {};
  for (const [subpath, description] of Object.entries(exports)) {
    const entry = typeof description === 'string' ? description : description?.default ?? description?.import?.default ?? description?.import;
    if (typeof entry !== 'string' || !entry.startsWith('./dist/') || !entry.endsWith('.js')) continue;
    const source = resolve(folder, entry.replace('./dist/', './src/').replace(/\.js$/, '.ts'));
    if (existsSync(source)) alias.push({ find: pkg.name + (subpath === '.' ? '' : subpath.slice(1)), replacement: source });
  }
}
alias.sort((a, b) => b.find.length - a.find.length);

export default {
  root, resolve: { alias },
  test: {
    include: ['tools/feature-qualification/campaigns/**/*.qualification.test.ts'],
    environment: 'node', pool: 'threads', maxWorkers: 1, fileParallelism: false, envFile: false,
    testTimeout: 45_000, hookTimeout: 10_000, passWithNoTests: false, forbidOnly: true,
    setupFiles: [resolve(dirname(fileURLToPath(import.meta.url)), 'lib/no-network.ts')],
    coverage: { enabled: false },
  },
};
