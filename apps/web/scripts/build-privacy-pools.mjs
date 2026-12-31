#!/usr/bin/env node
// D1: the opt-in local Privacy Pools V1 build, into dist-privacypools/. Never deployed, uploaded or released, so the
// release gates (scan-bundle and friends) are deliberately not part of it; they keep refusing its contents.
//
// Usage: npm run build:privacy-pools -w @ghostpay/web [-- --from <privacy-pools-core checkout>]
//   Without --from the circuit files are downloaded at the pinned upstream commit (NODE_USE_ENV_PROXY=1 behind a proxy).
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bundleNotices } from '../../../scripts/privacy-pools/bundle-notices.mjs';
import { allowWorkerWasm } from '../../../scripts/privacy-pools/hosting-headers.mjs';

const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = 'dist-privacypools';
const require = createRequire(import.meta.url);
const bin = (pkg, file) => join(dirname(require.resolve(`${pkg}/package.json`)), file);

if (process.env['GHOSTPAY_LOCAL_BUILD_PROFILE'] === 'lean') {
  console.error('build:privacy-pools is not part of the lean profile; unset GHOSTPAY_LOCAL_BUILD_PROFILE.');
  process.exit(2);
}

function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: WEB, stdio: 'inherit', env: { ...process.env, VITE_GHOSTPAY_PRIVACY_POOLS_V1: '1' } });
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run([bin('typescript', 'bin/tsc'), '-p', 'tsconfig.json', '--noEmit']);
run([bin('vite', 'bin/vite.js'), 'build', '--outDir', OUT]);
run([resolve(WEB, '../../scripts/privacy-pools/stage-artifacts.mjs'), join(WEB, OUT), ...process.argv.slice(2)]);
writeFileSync(join(WEB, OUT, 'THIRD_PARTY_LICENSES.txt'), bundleNotices());
const headers = join(WEB, OUT, '_headers');
writeFileSync(headers, allowWorkerWasm(readFileSync(headers, 'utf8')));
console.log(`Privacy Pools V1 local build in apps/web/${OUT}. Do not publish it (see THIRD_PARTY_LICENSES.txt).`);
