// Readiness prerequisites, deliberately separate from the passing local regression/stress lanes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTestDependencies, buildSnapshot, sourceSnapshot } from '../privacy-test-lanes.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const JOURNEYS = Object.freeze({
  f18: ['Production payer and receiver mode selection, disclosures and action bindings',
    'Backup restore cannot restore authority; changed policy/provider/session invalidates review',
    'Actual Standard, FHE and ZK flows with truthful availability and no silent downgrade'],
  p13: ['Approved supplied-key AND cached-key runtime authentication against reviewed protocol configuration',
    'Wrap, authorize, pay, decrypt, reconcile and unwrap with restart/fresh-device recovery',
    'Random fee 900..3199 per million, sender/receiver liability, private authorization binding and no resampling',
    'Mandatory encrypted key/seed backup, successful reimport and independent offline recovery'],
  'zk-pool': ['Reviewed ceremony linking circuit, R1CS, zkey, vkey, Solidity verifier and deployed bytecode',
    'Source-bound real proof settlement, nullifier replay rejection, change and ragequit recovery',
    'Reorg handling, stale backup/change-index reservation and fresh-device recovery',
    'Production browser signing/application integration and approved dependency licensing'],
  'fhe-zk': ['One implemented combined payment protocol with a documented cryptographic relation',
    'A proof binds ciphertext, hidden amount, asset, chain, recipient, fee and spend authority together',
    'Cross-protocol replay/substitution rejection, atomic failure and recoverability',
    'One end-to-end combined settlement; two independently green component suites do not satisfy this'],
  p12: ['Production create/export/import/verify UI and real read-only evidence adapter',
    'Durable atomic issuance/export reservations across reload, concurrent devices and backup restore',
    'Existing exports backfilled safely; replay/context/recipient/expiry boundaries remain enforced'],
});

function consumers(repo, packages) {
  const ts = createRequire(join(repo, 'package.json'))('typescript');
  const found = [];
  const walk = path => {
    for (const item of readdirSync(path)) {
      const file = join(path, item);
      if (statSync(file).isDirectory()) { if (item !== 'future' && item !== 'test') walk(file); continue; }
      if (!/\.[cm]?[jt]sx?$/.test(item) || /\.(?:test|testutil|spec)\./.test(item)) continue;
      const ast = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = node => {
        const value = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
          : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
        if (value && ts.isStringLiteral(value) && packages.some(name => value.text === name || value.text.startsWith(name + '/'))) {
          found.push(file.slice(repo.length + 1));
        }
        ts.forEachChild(node, visit);
      };
      visit(ast);
    }
  };
  walk(join(repo, 'apps/web/src'));
  return [...new Set(found)].sort();
}

/** Run only observable local prerequisites. Missing external/journey evidence stays unverified. */
export async function inspectFeature(feature, repo) {
  if (!Object.hasOwn(JOURNEYS, feature)) throw new Error('Unknown completion feature');
  const checks = [];
  const check = async (id, run) => {
    try { const detail = await run(); checks.push({ id, status: 'passed', detail: detail ?? 'Observed in this checkout' }); }
    catch (error) { checks.push({ id, status: 'blocked', detail: error.message }); }
  };
  const mod = path => import(pathToFileURL(join(repo, path)).href);
  const consumerCheck = async names => {
    const paths = consumers(repo, names);
    assert(paths.length > 0, 'No production consumer outside test/future fixtures is present in the current application source');
    return { sourceConsumers: paths, limitation: 'Static import presence alone is not a successful user journey' };
  };
  if (feature === 'p13' || feature === 'fhe-zk') {
    const { CT1_MANIFEST } = await mod('packages/confidential-amounts/dist/manifest.js');
    const { CT1_FHE_KEY_PINS, assertKeyPin } = await mod('packages/confidential-amounts/dist/backends/zama-artifacts.js');
    const { p13Capabilities } = await mod('packages/confidential-amounts/dist/future/p13/gate.js');
    await check('configured-single-testnet-token-and-router-pins', () => {
      const entry = CT1_MANIFEST.chains['11155111'];
      assert.match(entry.ghostpay.router ?? '', /^0x[0-9a-fA-F]{40}$/, 'Approved router is not pinned');
      assert.equal(entry.ghostpay.tokens.length, 1, 'Initial rollout requires one explicitly approved testnet ERC20');
      for (const role of ['acl', 'coprocessor', 'kmsVerifier', 'inputVerifier', 'router', `token:${entry.ghostpay.tokens[0]}`]) {
        const hash = Object.entries(entry.codeHashes).find(([key]) => key.toLowerCase() === role.toLowerCase())?.[1];
        assert.match(hash ?? '', /^0x[0-9a-fA-F]{64}$/, `Missing deployed code hash: ${role}`);
        assert.notEqual(hash.toLowerCase(), '0x' + '0'.repeat(64), `Zero code hash: ${role}`);
      }
      return { chainId: entry.chainId, router: entry.ghostpay.router, token: entry.ghostpay.tokens[0],
        limitation: 'Checks configuration shape only; deployed bytes, protocol parameters and review approval remain unverified' };
    });
    await check('configured-fhe-public-key-and-crs-pins', () => {
      assertKeyPin(CT1_FHE_KEY_PINS[11155111], 11155111);
      return 'Pin shape only; fetched artifact bytes, protocol suitability and review approval remain unverified';
    });
    await check('runtime-qualified-fhe-capability', () => {
      const capability = p13Capabilities().find(item => item.protocolId === 'ct1-zama');
      assert.equal(capability?.evidence, 'qualified', 'Current CT-1 capability is not qualified');
    });
    await check('application-fhe-consumer', () => consumerCheck(['@ghostpay/confidential-amounts']));
  }
  if (feature === 'zk-pool' || feature === 'fhe-zk') {
    await check('non-development-verifier-prerequisite', () => {
      for (const file of ['packages/pool-circuits/ceremony/transcript.txt', 'packages/pool-circuits/verifiers/WithdrawVerifier.sol']) {
        assert(existsSync(join(repo, file)), `Missing ceremony/verifier source: ${file}`);
        assert(!/INSECURE|toxic waste is PUBLIC|forge proofs/i.test(readFileSync(join(repo, file), 'utf8')),
          'Current proof/verifier setup is explicitly an insecure development ceremony');
      }
      return 'Development marker absent; independent ceremony validation still required';
    });
    await check('application-shielded-payment-consumer', () => consumerCheck(['@ghostpay/pool-sdk', '@ghostpay/pool-prover']));
  }
  if (feature === 'f18') {
    await check('production-privacy-profile-consumer', () => consumerCheck(['@ghostpay/privacy-profiles', '@ghostpay/privacy-pipeline']));
    await check('existing-note-payer-shielded-route', async () => {
      const { templateFor } = await mod('packages/privacy-pipeline/dist/presets.js');
      const result = templateFor('shielded', 'payer', { env: 'web', testMode: false,
        capabilities: new Set(['manifest:shielded-pool', 'pool-note', 'pool-relayer']), selfTests: new Set() },
        { chain: { family: 'evm', chainId: 11155111 }, asset: 'erc20' });
      assert.equal(result.status, 'proposal', `Shielded payer route remains ${result.reason ?? result.status}`);
      return 'Planning prerequisite only; actual signing/execution still requires a journey';
    });
  }
  if (feature === 'fhe-zk') {
    await check('combined-protocol-source-consumer', () => {
      const fhe = consumers(repo, ['@ghostpay/confidential-amounts']);
      const zk = consumers(repo, ['@ghostpay/pool-sdk', '@ghostpay/pool-prover']);
      assert(fhe.some(path => zk.includes(path)), 'No application composition consumes both implementations');
      return 'Composition source presence is necessary, not proof of cryptographic linkage';
    });
  }
  if (feature === 'p12') await check('production-disclosure-consumer', () => consumerCheck(['@ghostpay/selective-disclosure']));
  return { feature, checks, requiredJourneys: JOURNEYS[feature].map(requirement => ({ requirement, status: 'unverified' })),
    independentReview: { status: 'unverified', requirement: 'Independent security review of the exact integrated source, artifacts and configuration' },
    status: checks.some(check => check.status === 'blocked') ? 'blocked' : 'qualification-required', featureComplete: false };
}

export async function completionMain(feature) {
  const args = process.argv.slice(2);
  const repo = resolve(args[0] ?? join(HERE, '../..'));
  const output = resolve(args[1] ?? join(repo, '.privacy-test-results', `completion-${feature}`));
  mkdirSync(output, { recursive: true });
  rmSync(join(output, 'completion.json'), { force: true });
  const toolPaths = ['check.mjs', '../privacy-test-lanes.mjs', `${feature}.mjs`];
  const toolSnapshot = () => toolPaths.map(path => ({ path, sha256: sha(readFileSync(join(HERE, path))) }));
  const tool = toolSnapshot();
  const before = sourceSnapshot(repo);
  const built = new Set();
  if (feature === 'p13' || feature === 'fhe-zk') buildTestDependencies(repo, 'packages/confidential-amounts', output, built);
  if (feature === 'f18') buildTestDependencies(repo, 'packages/privacy-pipeline', output, built);
  const build = buildSnapshot(repo);
  const result = await inspectFeature(feature, repo);
  const after = sourceSnapshot(repo);
  if (before.sha256 !== after.sha256 || build.sha256 !== buildSnapshot(repo).sha256
    || JSON.stringify(tool) !== JSON.stringify(toolSnapshot())) result.status = 'source-changed';
  const report = { schema: 'ghostpay.privacy-completion/v1', ...result, source: before, build, tool,
    sourceAfter: { head: after.head, sha256: after.sha256 },
    limitation: 'No user-supplied pass/approved boolean is accepted as completion evidence. Local prerequisites and unexercised journeys remain distinct.' };
  writeFileSync(join(output, 'completion.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ feature, status: result.status, checks: result.checks,
    unverifiedJourneys: result.requiredJourneys.length, featureComplete: false }, null, 2));
  process.exitCode = 1; // This local checker never converts absent end-to-end/audit evidence into readiness.
}
