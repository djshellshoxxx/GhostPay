#!/usr/bin/env node
/**
 * Non-destructive Foundry / Anvil / local-contract readiness probe for
 * GP-SYSTEM-INVARIANTS-A. Distinguishes mocked vs native browser vs real
 * local-contract evidence honestly; never pretends skipped checks passed.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

function probeBin(name) {
  try {
    const out = execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (!out) return { available: false, path: null, version: null };
    let version = null;
    try {
      version = execFileSync(out, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')[0].trim();
    } catch {
      version = 'unknown';
    }
    return { available: true, path: out, version };
  } catch {
    return { available: false, path: null, version: null };
  }
}

const anvil = probeBin('anvil');
const forge = probeBin('forge');
const solc = probeBin('solc');
const contractsOut = resolve(root, 'packages/contracts/out');
const artifactsPresent = existsSync(contractsOut);
const devnetScript = resolve(root, 'scripts/beta/browser-devnet.sh');
const devnetScriptPresent = existsSync(devnetScript);

const ready = anvil.available && forge.available && artifactsPresent;
const report = {
  timestamp: new Date().toISOString(),
  status: ready ? 'READY' : 'BLOCKED_ENV_NO_FOUNDRY',
  tools: { anvil, forge, solc },
  artifacts: {
    contractsOutDir: 'packages/contracts/out',
    present: artifactsPresent,
  },
  existingDevnetHarness: {
    script: 'scripts/beta/browser-devnet.sh',
    present: devnetScriptPresent,
    playwrightConfig: 'apps/web/playwright.devnet.config.ts',
    commandWhenFoundryInstalled: 'bash scripts/beta/browser-devnet.sh',
    anvilUnitTests: [
      'ANVIL_BIN=$(command -v anvil) SOLC_BIN=$HOME/.svm/0.8.28/solc-0.8.28 REQUIRE_ANVIL=1 npm test -w apps/web',
      'ANVIL_BIN=$(command -v anvil) SOLC_BIN=$HOME/.svm/0.8.28/solc-0.8.28 REQUIRE_ANVIL=1 npm test -w packages/chain-adapters',
    ],
  },
};

console.log(JSON.stringify(report, null, 2));
process.exit(0);
