#!/usr/bin/env node
// Test-only: builds the upstream Privacy Pools V1 contracts at the commit that matches the Sepolia deployment, so that
// qualification runs against that exact bytecode. The output (GPL-3.0 verifiers included) is never committed or shipped.
//
// Usage: node scripts/privacy-pools/build-upstream-contracts.mjs <workDir>
//   Env: FORGE_BIN (default `forge`), SOLC_BIN (default: forge downloads 0.8.28).
//   Clones into <workDir>/privacy-pools-core (reused when it is already there and clean) and prints the forge `out`
//   directory, which is what PP_CONTRACTS_OUT expects. The clone also holds the circuit files (`--from` for staging).
import { mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { build, checkout, packageSource } from '../integration/prepare-external-fixtures.mjs';
import { PINS } from './sepolia-pins.mjs';

const fixturePins = JSON.parse(
  readFileSync(new URL('../integration/external-fixtures.pins.json', import.meta.url), 'utf8'),
);
// The integration suite pins an older upstream revision; the URL and the integrity-pinned npm packages are shared.
const PACKAGES = ['pp-oz', 'pp-oz-upgradeable', 'lean-imt', 'poseidon'];

export function buildUpstreamContracts(workDir) {
  const directory = resolve(workDir);
  mkdirSync(directory, { recursive: true });
  const clone = join(directory, 'privacy-pools-core');
  checkout(clone, { url: fixturePins['privacy-pools'].url, revision: PINS.upstream.commit });
  const [oz, ozUpgradeable, leanImt, poseidon] = PACKAGES.map((label) =>
    packageSource(join(directory, 'dependencies', label), fixturePins.packages[label]),
  );
  const source = join(clone, 'packages/contracts/src');
  const out = build(
    join(directory, 'build'),
    source,
    {
      '@oz/': oz,
      '@openzeppelin/contracts/': oz,
      '@oz-upgradeable/': ozUpgradeable,
      'lean-imt/': leanImt,
      'poseidon/': poseidon,
      'poseidon-solidity/': poseidon,
      'contracts/': join(source, 'contracts'),
      'interfaces/': join(source, 'interfaces'),
    },
    'ProxyFixture.sol',
    '// SPDX-License-Identifier: MIT\npragma solidity 0.8.28;\nimport "@oz/proxy/ERC1967/ERC1967Proxy.sol";\n',
    { evmVersion: PINS.build.evmVersion },
  );
  return { clone, out };
}

if (process.argv[1] !== undefined && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  if (process.argv.length !== 3) {
    console.error('usage: build-upstream-contracts.mjs <workDir>');
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(buildUpstreamContracts(process.argv[2]), null, 2));
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  }
}
