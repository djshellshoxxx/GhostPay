#!/usr/bin/env bash
# Everything that the jobs of .github/workflows/railgun-qualification.yml need before their own commands: the exact
# lockfile installs, the pinned upstream contracts with their fixture build, the pinned circuit files and the packages.
# Each job runs it, because no build and no circuit file may leave the job that made it. A failed download or a wrong
# checksum ends the script, and so the job. It needs forge and anvil v1.8.5 on PATH.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

step() { echo "== $* (${SECONDS} s)"; }

step 'install the workspace, the harness and the runtime'
npm ci --ignore-scripts --no-audit --no-fund
(cd tools/railgun-qualification && npm ci --ignore-scripts)
(cd tools/railgun-runtime && npm ci --ignore-scripts)

step 'fetch and build the pinned contract fixtures'
node scripts/integration/prepare-external-fixtures.mjs

step 'fetch the pinned circuit files'
(cd tools/railgun-runtime && npm run artifacts)

step 'build the packages'
npm run build:libs

step 'ready'
