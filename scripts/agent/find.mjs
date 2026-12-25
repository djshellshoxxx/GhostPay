// Offline task routes. Keep the human choices here and derive workspace edges from manifests.
import { fileURLToPath } from 'node:url';
import { internalDeps, loadRepo } from './workspaces.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const app = 'docs/APP_AND_RELAYER_SPEC.md';
const acceptance = 'docs/beta/CORE_BETA_COMPLETION_TRACKER.md';
const web = (paths, reference, test) => ({
  entry: paths.map((p) => 'apps/web/src/' + p),
  reference,
  test: 'apps/web/src/' + test,
});

const tasks = {
  payments: web(['views/Pay.tsx', 'lib/payExec.ts'], app, 'lib/payExec.acceptance.test.ts'),
  receiving: web(['views/CreateInvoice.tsx', 'lib/invoiceCreate.ts'], app, 'lib/invoiceCreate.test.ts'),
  wallet: web(['lib/wallet.ts', 'lib/walletDisclosure.ts'], acceptance, 'lib/wallet.test.ts'),
  recovery: {
    entry: ['apps/web/src/views/SellerKeys.tsx', 'tools/offline-recovery/README.md'],
    reference: 'docs/specs/18-stealth-keypair-export.md',
    test: 'apps/web/src/views/SellerKeys.recovery.test.tsx',
  },
  backups: {
    entry: ['apps/web/src/lib/backupInventory.ts', 'packages/ux-vault/src/backup-inventory.ts'],
    reference: 'docs/specs/19-backup-inventory-v1-format.md',
    test: 'apps/web/src/lib/backupInventory.test.ts',
  },
  restore: web(
    ['lib/recoveryFile.ts', 'components/StealthExportRecovery.tsx'],
    'docs/specs/18-stealth-keypair-export-formats.md',
    'components/StealthExportRecovery.test.tsx',
  ),
  scanning: web(
    ['views/Scan.tsx', 'lib/scanClient.ts', 'lib/scannerCore.ts'],
    'docs/specs/02-scanner-robustness-and-payment-verification.md',
    'lib/scannerCore.test.ts',
  ),
  transactions: web(
    ['lib/attemptStatus.ts', 'lib/duplicateAttemptJournal.ts', 'lib/transactionOutcome.ts'],
    acceptance,
    'lib/attemptStatus.test.ts',
  ),
  privacy: {
    entry: ['docs/privacy/core-privacy-retention.json', 'scripts/release/verify-core-privacy-retention.mjs'],
    reference: 'docs/privacy/CORE_PRIVACY_RETENTION.md',
    test: 'scripts/tests/core-privacy-retention.test.mjs',
  },
  settlement: {
    entry: ['scripts/release/verify-paused-exclusions.mjs'],
    reference: 'docs/ai/OWNER_SCOPE_20261215_PPV2_HOLD.md',
    test: 'scripts/tests/release-paused-exclusions.test.mjs',
    scope:
      'Exclusion checks only. Privacy Pools v2 paused, RAILGUN deferred, custom P14 frozen, FHE canceled.',
  },
  tor: web(
    ['lib/scanPrivacy.ts', 'lib/walletDisclosure.ts'],
    'docs/pages/tor-rpc-compatibility.md',
    'lib/scanPrivacy.torqa.test.ts',
  ),
  browser: web(['main.tsx', 'AppLean.tsx', 'AppShell.tsx'], 'docs/pages/README.md', 'AppLean.test.tsx'),
  storage: web(
    ['lib/idbStore.ts', 'lib/keyVault.ts'],
    'docs/specs/18-seller-keystore-v1-format.md',
    'lib/keyVault.idb.test.ts',
  ),
  sdk: {
    entry: ['packages/sdk/src/index.ts', 'packages/sdk/src/client.ts'],
    reference: 'packages/sdk/README.md',
    test: 'packages/sdk/src/client.test.ts',
  },
  shared: {
    entry: ['packages/invoice-schema/src/index.ts', 'packages/invoice-schema/src/schema.ts'],
    reference: 'packages/invoice-schema/README.md',
    test: 'packages/invoice-schema/src/schema.test.ts',
  },
  build: {
    entry: ['scripts/build-workspaces.mjs'],
    reference: 'docs/developer/local-setup.md',
    test: 'scripts/tests/build-cli.test.mjs',
  },
  deployment: {
    entry: ['scripts/pages/build-pages.sh', 'scripts/pages/verify-pages-site.mjs'],
    reference: 'docs/pages/RELEASE_MATRIX.md',
    test: 'scripts/pages/verify-pages-site.test.mjs',
  },
  testing: {
    entry: ['scripts/agent/affected.mjs', 'scripts/agent/workspaces.mjs'],
    reference: 'docs/developer/testing.md',
    test: 'scripts/agent/workspaces.test.mjs',
  },
};

const aliases = {
  pay: 'payments',
  receive: 'receiving',
  backup: 'backups',
  scan: 'scanning',
  lifecycle: 'transactions',
  'shared packages': 'shared',
  'invoice-schema': 'shared',
  payment: 'payments',
  'wallet management': 'wallet',
  'encrypted backups': 'backups',
  'transaction lifecycle': 'transactions',
  'tor compatibility': 'tor',
  'browser application': 'browser',
  'confidential settlement': 'settlement',
  web: 'browser',
  deploy: 'deployment',
  tests: 'testing',
};

function routes(repo) {
  const deps = internalDeps(repo.workspaces);
  return Object.fromEntries(
    Object.entries(tasks).map(([name, task]) => {
      const workspace = repo.workspaces.find((w) => task.test.startsWith(w.location + '/'))?.location;
      const check = workspace
        ? `npm exec --offline -w ${workspace} -- vitest run --coverage=false ${task.test.slice(workspace.length + 1)}`
        : `node --test ${task.test}`;
      return [name, { ...task, workspace, dependencies: deps.get(workspace) ?? [], check }];
    }),
  );
}

function main(args) {
  const json = args.includes('--json');
  const query = args
    .filter((a) => a !== '--json')
    .join(' ')
    .toLowerCase();
  const usage = 'node scripts/agent/find.mjs [task] [--json]\n' + Object.keys(tasks).join('  ');
  if (query === '--help' || (!query && !json)) return console.log(usage);
  const index = routes(loadRepo(root));
  if (!query) return console.log(JSON.stringify(index, null, 2));
  const key = Object.hasOwn(aliases, query) ? aliases[query] : query;
  if (!Object.hasOwn(index, key)) {
    console.error(`Unknown task "${query}"\n${usage}`);
    process.exitCode = 1;
    return;
  }
  const task = index[key];
  if (json) return console.log(JSON.stringify(task, null, 2));
  if (task.scope) console.log(task.scope);
  console.log('Start   ', task.entry.join(' → '));
  console.log('Read    ', task.reference);
  if (task.workspace) console.log('Workspace deps', task.dependencies.join(' ') || 'none');
  console.log('Test    ', task.test);
  console.log('Focus   ', task.check);
}

main(process.argv.slice(2));
