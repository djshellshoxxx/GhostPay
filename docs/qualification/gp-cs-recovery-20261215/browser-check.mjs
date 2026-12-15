/**
 * Bounded browser-engine qualification of the portable vault restore helper.
 *
 * Usage: GP_BROWSER_TOOLING=/path/to/isolated/node/project \
 *   node browser-check.mjs /path/to/GhostPay /path/to/output
 *
 * Requires esbuild and Playwright. Never installs dependencies or browsers.
 * The test uses real browser WebCrypto and the real scrypt implementation.
 * Destination ports are explicitly synthetic in-memory atomic models.
 * This is not native IndexedDB, Tor, application, or chain qualification.
 */
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const repo = resolve(process.argv[2] ?? '.');
const output = resolve(process.argv[3] ?? './browser-qualification');
const moduleRoots = [
  process.env.GP_BROWSER_TOOLING && join(process.env.GP_BROWSER_TOOLING, 'package.json'),
  join(repo, 'package.json'),
  process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES && join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES, 'package.json'),
].filter(Boolean);
function dependency(name) {
  for (const root of moduleRoots) {
    try { return createRequire(root)(name); } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error;
    }
  }
  throw new Error(`Missing qualification dependency: ${name}`);
}
const esbuild = dependency('esbuild');
const playwright = dependency('playwright');
const playwrightVersion = dependency('playwright/package.json').version;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function bounded(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} exceeded ${ms} ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
await mkdir(output, { recursive: true });

const compiled = await esbuild.build({
  absWorkingDir: repo,
  stdin: {
    contents: [
      "export { Vault, MemoryVaultStorage, computeNoteId } from './packages/external-pools/src/vault.ts';",
      "export { restoreVaultSnapshot } from './packages/external-pools/src/vaultRestore.ts';",
    ].join('\n'),
    resolveDir: repo,
    sourcefile: 'recovery-qualification-entry.ts',
    loader: 'ts',
  },
  alias: { '@ghostpay/secret-box': join(repo, 'packages/secret-box/src/index.ts') },
  bundle: true,
  platform: 'browser',
  format: 'iife',
  globalName: 'GhostPayRecovery',
  target: 'es2022',
  write: false,
  metafile: true,
  logLevel: 'warning',
});
const bundle = compiled.outputFiles[0].contents;
const sourceFiles = [
  'packages/external-pools/src/vaultRestore.ts',
  'packages/external-pools/src/vault.ts',
  'packages/external-pools/src/errors.ts',
  'packages/external-pools/src/guard.ts',
  'packages/secret-box/src/index.ts',
  'packages/secret-box/src/secretBox.ts',
  'packages/secret-box/src/scope.ts',
];
const sourceHashes = {};
for (const path of sourceFiles) sourceHashes[path] = sha256(await readFile(join(repo, path)));
let commit = null;
let worktreeDirty = null;
let worktreeChanges = [];
let committedSourceHashes = null;
let sourceMatchesCommit = null;
try {
  commit = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const changes = execFileSync('git', ['-C', repo, 'status', '--porcelain=v1', '--untracked-files=normal'], { encoding: 'utf8' });
  worktreeChanges = changes.split('\n').filter(Boolean);
  worktreeDirty = worktreeChanges.length > 0;
  committedSourceHashes = {};
  for (const path of sourceFiles) {
    committedSourceHashes[path] = sha256(execFileSync('git', ['-C', repo, 'show', `${commit}:${path}`]));
  }
  sourceMatchesCommit = sourceFiles.every((path) => sourceHashes[path] === committedSourceHashes[path]);
} catch {}
const packageLockSha256 = sha256(await readFile(join(repo, 'package-lock.json')));
await writeFile(join(output, 'recovery-browser-bundle.js'), bundle);
await writeFile(join(output, 'recovery-browser-metafile.json'), JSON.stringify(compiled.metafile, null, 2) + '\n');

const server = createServer((request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; img-src data:; connect-src 'none'");
  if (request.url === '/bundle.js') {
    response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    response.end(bundle);
  } else if (request.url === '/') {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    response.end('<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>GhostPay recovery qualification</title><script src="/bundle.js"></script>');
  } else if (request.url === '/favicon.ico') {
    response.writeHead(204).end();
  } else {
    response.writeHead(404).end();
  }
});
await new Promise((accept, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', accept);
});
const origin = `http://127.0.0.1:${server.address().port}`;
const report = {
  schemaVersion: 1,
  startedAt: new Date().toISOString(),
  commit,
  worktreeDirty,
  worktreeChanges,
  packageLockSha256,
  sourceHashes,
  committedSourceHashes,
  sourceMatchesCommit,
  harnessSha256: sha256(await readFile(new URL(import.meta.url))),
  bundleSha256: sha256(bundle),
  bundleBytes: bundle.length,
  playwrightVersion,
  esbuildVersion: esbuild.version,
  host: { platform: process.platform, architecture: process.arch, node: process.version },
  scope: 'Portable helper in real browser engines; synthetic in-memory atomic publication ports',
  exclusions: ['Native IndexedDB durability', 'Tor Browser', 'Application integration', 'Wallets', 'RPC', 'Chain execution', 'Real funds', 'Release approval'],
  engines: [],
};

async function runCases() {
  const { Vault, MemoryVaultStorage, computeNoteId, restoreVaultSnapshot } = window.GhostPayRecovery;
  const passphrase = 'synthetic browser recovery passphrase';
  const canary = 'SYNTHETIC-RECOVERY-CONTENT-DO-NOT-LOG';
  const signer = '0x1111111111111111111111111111111111111111';
  const noteId = computeNoteId('mock-pool', 31337, '0x01', 0);
  const scope = 'mock-pool:31337';
  const results = [];
  const timings = {};
  const assert = (value, message) => { if (!value) throw new Error(message); };
  async function rejectCode(operation, code) {
    try { await operation(); } catch (error) {
      assert(error.code === code, `Expected ${code}, received ${String(error.code)}`);
      return error;
    }
    throw new Error(`Expected rejection ${code}`);
  }
  async function check(name, operation) {
    const start = performance.now();
    try {
      await operation();
      results.push({ name, status: 'passed', elapsedMs: Math.round((performance.now() - start) * 100) / 100 });
    } catch (error) {
      results.push({ name, status: 'failed', error: String(error.message), elapsedMs: Math.round((performance.now() - start) * 100) / 100 });
    }
  }
  function destination(value) {
    return {
      value, reads: 0, writes: 0, calls: 0,
      async read() { this.reads++; return this.value; },
      async compareAndSwap(expected, next) {
        this.calls++;
        if (this.value !== expected) return false;
        this.value = next;
        this.writes++;
        return true;
      },
    };
  }
  const kdf = { N: 16384, r: 8, p: 1 };
  assert(window.isSecureContext && !!crypto.subtle, 'A secure context with native WebCrypto is required');
  const startCreate = performance.now();
  const source = await Vault.create(new MemoryVaultStorage(), passphrase, kdf);
  await source.putNote({
    noteId, routeId: 'mock-pool', chainId: 31337, asset: 'native',
    depositedAmount: 12345678901234567890n, depositor: signer, depositTx: '0x01',
    depositBlock: 7n, state: 'confirmed', adapterData: new TextEncoder().encode(canary), createdAt: 26434,
  });
  await source.registerSigner(signer, 'synthetic-derivation-reference');
  await source.putCache(noteId, new Uint8Array([0, 1, 2, 128, 255]));
  await source.setScope(scope, 'incomplete', 'synthetic reconciliation required');
  const encrypted = await source.exportBundle();
  source.lock();
  timings.fixtureCreateMs = Math.round((performance.now() - startCreate) * 100) / 100;
  const validate = async (view) => {
    const note = await view.getNote(noteId);
    assert(note?.depositedAmount === 12345678901234567890n, 'Bigint amount did not survive recovery');
    assert(note?.createdAt === 25200, 'Timestamp normalization did not survive recovery');
    assert(new TextDecoder().decode(note?.adapterData) === canary, 'Encrypted adapter data did not survive recovery');
    assert((await view.listNotes()).length === 1, 'Expected indexed note absent');
    assert(await view.getSignerRef(signer) === 'synthetic-derivation-reference', 'Signer reference did not survive recovery');
    assert(Array.from(await view.getCache(noteId)).join(',') === '0,1,2,128,255', 'Encrypted cache did not survive recovery');
    await rejectCode(() => view.assertDepositAllowed(scope), 'SCOPE_INCOMPLETE');
  };

  await check('real encrypted restore validates records, locks view and publishes exact bytes', async () => {
    const target = destination(undefined);
    let retained;
    const receipt = await restoreVaultSnapshot(target, encrypted, passphrase, async (view) => {
      retained = view;
      assert(target.reads === 0 && target.writes === 0, 'Destination was touched before validation');
      assert(Object.isFrozen(view) && !('putNote' in view) && !('exportBundle' in view), 'Validator received mutable vault authority');
      await validate(view);
    });
    assert(target.value === encrypted && target.writes === 1 && target.calls === 1, 'Publication changed or repeated ciphertext');
    assert(!encrypted.includes(canary) && !encrypted.includes(passphrase) && !encrypted.includes('synthetic-derivation-reference'), 'Plaintext appeared in encrypted snapshot');
    assert(receipt.status === 'published' && receipt.canSpend === false && receipt.requiresReconciliation === true && Object.isFrozen(receipt), 'Publication receipt granted incorrect authority');
    await rejectCode(() => retained.listNotes(), 'VAULT_LOCKED');
    const reopened = await Vault.importBundle(new MemoryVaultStorage(), target.value, passphrase);
    try { await validate(reopened); } finally { reopened.lock(); }
  });

  await check('wrong passphrase publishes nothing and never calls validator or destination', async () => {
    const target = destination(undefined);
    let called = false;
    await rejectCode(() => restoreVaultSnapshot(target, encrypted, 'synthetic wrong passphrase', () => { called = true; }), 'VAULT_BAD_PASSPHRASE');
    assert(!called && target.value === undefined && target.reads === 0 && target.writes === 0 && target.calls === 0, 'Failed authentication reached publication');
  });

  await check('occupied destination remains unchanged', async () => {
    const existing = 'existing encrypted snapshot sentinel';
    const target = destination(existing);
    await rejectCode(() => restoreVaultSnapshot(target, encrypted, passphrase, validate), 'RESTORE_TARGET_NOT_EMPTY');
    assert(target.value === existing && target.writes === 0 && target.calls === 0, 'Existing target was overwritten');
  });

  await check('validator failure locks retained view and suppresses callback details', async () => {
    const target = destination(undefined);
    let retained;
    const error = await rejectCode(() => restoreVaultSnapshot(target, encrypted, passphrase, (view) => {
      retained = view;
      throw new Error(canary);
    }), 'RESTORE_VALIDATION_FAILED');
    assert(!error.message.includes(canary) && target.reads === 0 && target.calls === 0 && target.value === undefined, 'Validator failure leaked or published');
    await rejectCode(() => retained.listNotes(), 'VAULT_LOCKED');
  });

  await check('lost publication acknowledgement preserves bytes and reports unknown', async () => {
    const target = destination(undefined);
    target.compareAndSwap = async function (expected, next) {
      this.calls++;
      assert(this.value === expected, 'Unexpected occupied target');
      this.value = next;
      this.writes++;
      throw new Error(canary);
    };
    const error = await rejectCode(() => restoreVaultSnapshot(target, encrypted, passphrase, validate), 'RESTORE_PUBLICATION_UNKNOWN');
    assert(target.value === encrypted && target.writes === 1 && target.calls === 1 && !error.message.includes(canary), 'Unknown publication was rolled back, retried, or leaked');
  });

  await check('default production KDF executes with real WebCrypto', async () => {
    const createStart = performance.now();
    const v = await Vault.create(new MemoryVaultStorage(), passphrase);
    await v.putCache('default-cost-cache', new Uint8Array([4, 3, 2, 1]));
    const raw = await v.exportBundle();
    v.lock();
    timings.defaultKdfCreateMs = Math.round((performance.now() - createStart) * 100) / 100;
    const header = JSON.parse(JSON.parse(raw).entries.hdr);
    assert(header.N === 131072 && header.r === 8 && header.p === 1, 'Default KDF differs from qualified parameters');
    const restoreStart = performance.now();
    const target = destination(undefined);
    await restoreVaultSnapshot(target, raw, passphrase, async (view) => {
      assert(Array.from(await view.getCache('default-cost-cache')).join(',') === '4,3,2,1', 'Default-cost encrypted cache did not restore');
    });
    timings.defaultKdfRestoreMs = Math.round((performance.now() - restoreStart) * 100) / 100;
    assert(target.value === raw && target.writes === 1, 'Default-cost publication failed');
  });

  return {
    results, timings, kdf,
    secureContext: window.isSecureContext,
    cryptoProvider: 'native browser SubtleCrypto AES-GCM; bundled @noble/hashes scryptAsync',
    userAgent: navigator.userAgent,
    fixture: { bundle: encrypted, passphrase, noteId },
  };
}

try {
  for (const engine of ['chromium', 'firefox', 'webkit']) {
    const result = { engine, status: 'unavailable', errors: [], blockedRequests: [], requests: [], cspHeaders: [] };
    let browser;
    try {
      browser = await playwright[engine].launch({
        headless: true,
        timeout: 20000,
        ...(engine === 'chromium' && process.env.GP_BROWSER_CHROMIUM_EXECUTABLE
          ? { executablePath: process.env.GP_BROWSER_CHROMIUM_EXECUTABLE } : {}),
      });
    } catch (error) {
      result.reason = String(error.message).split('\n').slice(0, 3).join('\n');
      report.engines.push(result);
      console.log(`${engine}: unavailable`);
      continue;
    }
    try {
      result.version = browser.version();
      async function contextPage() {
        const context = await browser.newContext();
        await context.route('**/*', (route) => {
          result.requests.push(route.request().url());
          if (route.request().url().startsWith(origin + '/')) return route.continue();
          result.blockedRequests.push(route.request().url());
          return route.abort();
        });
        const page = await context.newPage();
        page.on('pageerror', (error) => result.errors.push(String(error.message)));
        page.on('console', (message) => {
          if (['warning', 'error'].includes(message.type())) result.errors.push(`${message.type()}: ${message.text()}`);
        });
        const response = await page.goto(origin, { waitUntil: 'load', timeout: 20000 });
        result.cspHeaders.push(response?.headers()['content-security-policy'] ?? null);
        return { context, page };
      }
      const { context, page } = await contextPage();
      const suite = await bounded(page.evaluate(runCases), 90000, 'Browser cryptographic cases');
      const fixture = suite.fixture;
      delete suite.fixture;
      Object.assign(result, suite);
      await context.close();

      // Two isolated browser contexts contend on a Node-owned in-memory CAS model.
      // This proves only the helper's use of that contract, not real storage durability.
      const raceStart = performance.now();
      let published;
      let writes = 0;
      let calls = 0;
      let firstReads = 0;
      let releaseReads;
      const readsReady = new Promise((accept) => { releaseReads = accept; });
      const participants = await Promise.all([contextPage(), contextPage()]);
      for (const { page: racePage } of participants) {
        await racePage.exposeFunction('readAtomicFixture', async () => {
          if (firstReads < 2) {
            firstReads++;
            if (firstReads === 2) releaseReads();
            await readsReady;
            return undefined;
          }
          return published;
        });
        await racePage.exposeFunction('publishAtomicFixture', (expected, next) => {
          calls++;
          if (published !== expected) return false;
          published = next;
          writes++;
          return true;
        });
      }
      const races = await bounded(Promise.all(participants.map(({ page: racePage }) => racePage.evaluate(async (fixture) => {
        const target = {
          read: () => window.readAtomicFixture(),
          compareAndSwap: (expected, next) => window.publishAtomicFixture(expected, next),
        };
        try {
          const receipt = await window.GhostPayRecovery.restoreVaultSnapshot(target, fixture.bundle, fixture.passphrase, async (view) => {
            if ((await view.getNote(fixture.noteId))?.depositedAmount !== 12345678901234567890n) throw new Error('Synthetic fixture missing');
          });
          return { status: receipt.status, canSpend: receipt.canSpend };
        } catch (error) { return { status: 'rejected', code: error.code }; }
      }, fixture))), 30000, 'Cross-context synthetic CAS');
      const racePassed = races.filter((x) => x.status === 'published' && x.canSpend === false).length === 1
        && races.filter((x) => x.code === 'RESTORE_TARGET_NOT_EMPTY').length === 1
        && writes === 1 && calls === 2 && published === fixture.bundle;
      result.results.push({
        name: 'two isolated contexts contend on a synthetic atomic publication port',
        status: racePassed ? 'passed' : 'failed',
        elapsedMs: Math.round((performance.now() - raceStart) * 100) / 100,
        outcomes: races, writes, compareAndSwapCalls: calls,
        scope: 'Node-owned in-memory atomic model; not IndexedDB or durable cross-tab qualification',
      });
      await Promise.all(participants.map(({ context: item }) => item.close()));
      result.cspRestricted = result.cspHeaders.every((value) => value === "default-src 'none'; script-src 'self'; img-src data:; connect-src 'none'");
      result.status = result.results.every((x) => x.status === 'passed') && result.errors.length === 0 && result.blockedRequests.length === 0 && result.cspRestricted ? 'passed' : 'failed';
    } catch (error) {
      result.status = 'failed';
      result.failure = String(error.message);
    } finally {
      await browser.close();
      report.engines.push(result);
      console.log(`${engine}: ${result.status} (${result.results?.filter((x) => x.status === 'passed').length ?? 0} checks)`);
    }
  }
} finally {
  await new Promise((accept, reject) => server.close((error) => error ? reject(error) : accept()));
  report.completedAt = new Date().toISOString();
  report.status = report.engines.some((x) => x.status === 'failed') ? 'failed'
    : report.engines.some((x) => x.status === 'unavailable') ? 'partial' : 'passed';
  await writeFile(join(output, 'browser-results.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ status: report.status, report: join(output, 'browser-results.json'), bundleBytes: report.bundleBytes }));
  // Incomplete engine coverage is a non-success status for CI callers too.
  process.exitCode = report.status === 'passed' ? 0 : report.status === 'partial' ? 2 : 1;
}
