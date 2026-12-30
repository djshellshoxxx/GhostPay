import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { signerPublicKeyHex } from '@ghostpay/invoice-schema';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const G = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
const G2 = '02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5';
let dir;
let key;
let secret;
let signer;
const keySource = process.platform === 'win32' ? ['--key-env', 'CLI_TEST_SIGNING_KEY'] : ['--key-file', 'signing key.txt'];
const secretSource = process.platform === 'win32' ? ['--secret-env', 'CLI_TEST_WEBHOOK_SECRET'] : ['--secret-file', 'webhook secret.txt'];
const fixture = (name) => join(dir, name);
const put = (name, data) => writeFile(fixture(name), typeof data === 'string' || data instanceof Uint8Array ? data : JSON.stringify(data), { mode: 0o600 });
function cli(args, { input, stdinFd, env = {}, code = 0 } = {}) {
  const result = spawnSync(process.execPath, [bin, ...args, '--json'], {
    cwd: dir, encoding: 'utf8', input,
    ...(stdinFd === undefined ? {} : { stdio: [stdinFd, 'pipe', 'pipe'] }),
    env: { ...process.env, ...(process.platform === 'win32' ? { CLI_TEST_SIGNING_KEY: key, CLI_TEST_WEBHOOK_SECRET: secret } : {}), ...env },
    timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, code, `${args[0]} ${args[1] ?? ''}: ${result.stderr}`);
  assert.equal(result.signal, null);
  for (const value of [key, secret]) if (value) assert.equal(`${result.stdout}${result.stderr}`.includes(value), false);
  const text = result.stdout || result.stderr;
  assert.equal(text.trim().split('\n').length, 1, 'one machine-readable object');
  const parsed = JSON.parse(text);
  if (code === 0) assert.equal(parsed.ok, true);
  return parsed;
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'GhostPay compiled CLI '));
  key = randomBytes(32).toString('hex'); secret = randomBytes(32).toString('hex'); signer = signerPublicKeyHex(Buffer.from(key, 'hex'));
  await put('signing key.txt', key); await put('webhook secret.txt', secret);
  const now = Math.floor(Date.now() / 1000);
  await put('invoice spec.json', { chainId: 31337, metaAddress: `st:eth:0x${G}${G2}`, fiat: { currency: 'USD', minorUnits: '100' }, token: 'native', amountPolicy: { mode: 'fiat_quote' }, quote: { source: 'offline:fixture', timestamp: now, expiresAt: now + 600, maxSlippageBps: 50 }, expiresAt: now + 3600, lineItems: [{ description: 'Café 雪', quantity: '1', unitMinorUnits: '100' }], tax: { rateBps: 0, minorUnits: '0' }, feePolicy: 'payer_pays', signer });
});
after(async () => { await rm(dir, { recursive: true, force: true }); key = undefined; secret = undefined; });

test('compiled doctor and create → sign → verify → links → verify from a directory with spaces', async () => {
  const { checks } = cli(['doctor']);
  for (const name of ['node', 'signing', 'webcrypto']) assert.equal(checks.find(c => c.name === name)?.ok, true, name);
  cli(['invoice', 'create', '--in', 'invoice spec.json', '--out', 'unsigned invoice.json']);
  cli(['invoice', 'sign', '--in', 'unsigned invoice.json', ...keySource, '--out', 'signed invoice.json'], { env: { GHOSTPAY_SIGNING_KEY: 'invalid ignored environment value' } });
  assert.equal(cli(['invoice', 'verify', '--in', 'signed invoice.json', '--pin', signer]).trust, 'trusted-seller');
  for (const encrypt of [false, true]) {
    const linked = cli(['invoice', 'link', '--in', 'signed invoice.json', '--base', 'https://pay.example.test', ...(encrypt ? ['--encrypt'] : [])]);
    const verified = cli(['invoice', 'verify', '--in', '-', '--pin', signer], { input: linked.link });
    assert.equal(verified.signatureValid, true); assert.equal(verified.encrypted, encrypt);
  }
  if (process.platform !== 'win32') assert.equal((await stat(fixture('signed invoice.json'))).mode & 0o077, 0);
  assert.equal(cli(['invoice', 'sign', '--in', 'unsigned invoice.json', ...keySource, '--out', 'signed invoice.json'], { code: 3 }).error.code, 'WRITE_FAILED');
  cli(['invoice', 'sign', '--in', 'unsigned invoice.json', ...keySource, '--out', 'signed invoice.json', '--force']);
});

test('compiled CLI protects regular files redirected to stdin during forced output', async () => {
  // Pass an actual input descriptor, as the shell does for < file. The source path is absent from input flags.
  const redirected = async (file, args, code) => {
    const source = await open(fixture(file), 'r');
    try { return cli(args, { stdinFd: source.fd, code }); }
    finally { await source.close(); }
  };
  const source = 'redirected key.txt';
  const target = 'redirected signed.json';
  await put(source, key);
  await put(target, 'old output');
  const sign = ['invoice', 'create', '--in', 'invoice spec.json', '--key-stdin', '--force', '--out'];
  assert.equal((await redirected(source, [...sign, source], 2)).error.code, 'OVERWRITE_REFUSED');
  assert.ok(await readFile(fixture(source), 'utf8') === key, 'the input key must remain unchanged');
  await redirected(source, [...sign, target], 0);
  assert.equal(cli(['invoice', 'verify', '--in', target, '--pin', signer]).trust, 'trusted-seller');
  assert.ok(await readFile(fixture(source), 'utf8') === key, 'writing another output must preserve the key');

  const spec = await readFile(fixture('invoice spec.json'), 'utf8');
  await put('redirected input.json', spec);
  const create = ['invoice', 'create', '--in', '-', '--force', '--out', 'redirected input.json'];
  assert.equal((await redirected('redirected input.json', create, 2)).error.code, 'OVERWRITE_REFUSED');
  assert.equal(await readFile(fixture('redirected input.json'), 'utf8'), spec);
  cli(create, { input: spec }); // Piped data has no file identity.
  assert.notEqual(await readFile(fixture('redirected input.json'), 'utf8'), spec);
});

test('compiled webhook authenticates Unicode bytes but reports stateless replay checking', async () => {
  const body = '{"text":"雪 café 💳"}\n'; await put('body.json', body);
  const signed = cli(['webhook', 'sign', '--body-file', 'body.json', '--secret-env', 'TEST_WEBHOOK_SECRET'], { env: { TEST_WEBHOOK_SECRET: secret } });
  await put('signature.txt', signed.header);
  const verify = ['webhook', 'verify', '--body-file', '-', '--header-file', 'signature.txt', ...secretSource];
  assert.equal(cli(verify, { input: body }).replayChecked, false);
  assert.equal(cli(verify, { input: body }).replayChecked, false);
  assert.equal(cli(verify, { input: body + ' ', code: 1 }).reason, 'bad-signature');
  assert.equal(cli(verify, { input: Buffer.from([0xc3]), code: 3 }).error.code, 'READ_FAILED');
});

test('compiled subscription, immutable batch confirmation, export and simulator journeys', async () => {
  const schedule = cli(['sub', 'schedule', '--anchor', '2028-01-31T00:00:00Z', '--cadence', 'monthly:1', '--count', '3']);
  assert.equal(schedule.periods[1].startIso, '2028-02-29T00:00:00Z');
  const csv = 'destination,amount,label\n0x1111111111111111111111111111111111111111,1.25,Café\n'; await put('payouts.csv', csv);
  const opts = ['--csv', 'payouts.csv', '--chain-id', '31337', '--asset', 'native', '--decimals', '2', '--min', '0.01', '--per-recipient-max', '10', '--max-recipients', '10', '--max-total', '50', '--allow-lowercase'];
  const preview = cli(['batch', 'preview', ...opts]);
  cli(['batch', 'confirm', ...opts, '--hash', preview.previewHash]);
  await put('payouts.csv', csv.replace('1.25', '1.26'));
  assert.equal(cli(['batch', 'confirm', ...opts, '--hash', preview.previewHash], { code: 1 }).reason, 'confirmation-mismatch');
  await put('ledger.json', [{ id: 'offline-test', customer: 'Café 雪', currency: 'USD', createdAt: 1_800_000_000, dueAt: 1_800_000_600, taxRateBps: 0, lineItems: [{ description: 'Café 雪', quantity: '1', unitMinor: '100' }] }]);
  cli(['export', '--in', 'ledger.json', '--out', 'accounting.csv']);
  assert.match(await readFile(fixture('accounting.csv'), 'utf8'), /Café 雪/);
  assert.deepEqual(cli(['sandbox', 'chain', 'demo', '--seed', 'companion']), cli(['sandbox', 'chain', 'demo', '--seed', 'companion']));
});

test('compiled errors stay machine-readable and secret sources are explicit', async () => {
  assert.equal(cli(['invoice', 'verify', '--in', 'missing'], { code: 3 }).error.code, 'READ_FAILED');
  await put('malformed.json', '{');
  assert.equal(cli(['invoice', 'verify', '--in', 'malformed.json'], { code: 1 }).ok, false);
  assert.equal(cli(['invoice', 'sign', '--in', 'unsigned invoice.json', '--key-env', 'MISSING_GHOSTPAY_KEY'], { code: 3 }).error.code, 'ENV_UNSET');
  assert.equal(cli(['invoice', 'sign', '--in', 'unsigned invoice.json', '--key-env', 'TEST_KEY', '--key-stdin'], { env: { TEST_KEY: key }, code: 2 }).error.code, 'SECRET_SOURCE_AMBIGUOUS');
  cli(['invoice', 'sign', '--in', 'unsigned invoice.json', '--key-stdin'], { input: key });
  cli(['invoice', 'sign', '--in', 'unsigned invoice.json', '--key-env', 'TEST_KEY'], { env: { TEST_KEY: key } });
});

test('compiled executable handles a closed stdout pipe without an uncaught stack', async () => {
  const child = spawn(process.execPath, [bin, 'doctor', '--json'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.destroy(); let stderr = ''; child.stderr.setEncoding('utf8'); child.stderr.on('data', text => { stderr += text; });
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  assert.equal(code, 3); assert.equal(stderr, '');
});

// Runs the binary with one inherited stream closed on the parent side before the child can write to it.
async function closedPipe(args, { stdout = false, stderr = false } = {}) {
  const child = spawn(process.execPath, [bin, ...args], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = ''; let err = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', text => { out += text; }); child.stderr.on('data', text => { err += text; });
  if (stdout) child.stdout.destroy();
  if (stderr) child.stderr.destroy();
  const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', (status, signal) => resolve(signal === null ? status : signal)); });
  return { code, out, err };
}

test('compiled executable keeps exit 3 when a closed stderr pipe loses advisory text of an otherwise successful run', async () => {
  cli(['invoice', 'create', '--in', 'invoice spec.json', '--out', 'pipe unsigned.json', '--force']);
  cli(['invoice', 'sign', '--in', 'pipe unsigned.json', ...keySource, '--out', 'pipe signed.json', '--force']);
  const link = (out) => ['invoice', 'link', '--in', 'pipe signed.json', '--base', 'https://pay.example.test', '--out', out, '--force'];
  // The link warning is advisory stderr text in human mode; losing it is an I/O failure, not success.
  const lost = await closedPipe(link('pipe lost.txt'), { stderr: true });
  assert.equal(lost.code, 3); assert.match(lost.out, /^wrote /);
  // A healthy stderr still succeeds, with the warning on stderr and the file published.
  const healthy = await closedPipe(link('pipe healthy.txt'));
  assert.equal(healthy.code, 0); assert.match(healthy.err, /warning:/);
  assert.match(await readFile(fixture('pipe healthy.txt'), 'utf8'), /^https:\/\/pay\.example\.test\/#gpi=/);
});

test('compiled executable does not downgrade a nonzero command code to a closed-pipe code', async () => {
  await put('pipe malformed.json', '{');
  // Verification failure (1) and usage error (2) keep their own meaning even when stderr is gone.
  assert.equal((await closedPipe(['invoice', 'verify', '--in', 'pipe malformed.json'], { stderr: true })).code, 1);
  assert.equal((await closedPipe(['invoice', 'nonsense'], { stderr: true })).code, 2);
  // An I/O failure that happens anyway stays 3.
  assert.equal((await closedPipe(['invoice', 'verify', '--in', 'pipe missing.json'], { stderr: true })).code, 3);
});

const hasScript = process.platform === 'linux' && spawnSync('script', ['--version'], { stdio: 'ignore' }).status === 0;
test('compiled executable refuses a secret from an interactive terminal and still accepts a pipe', { skip: !hasScript && 'needs util-linux script to allocate a pseudo-terminal' }, async () => {
  cli(['invoice', 'create', '--in', 'invoice spec.json', '--out', 'tty unsigned.json', '--force']);
  const quoted = (words) => words.map(word => `'${word.replace(/'/g, `'\\''`)}'`).join(' ');
  const args = ['invoice', 'sign', '--in', 'tty unsigned.json', '--key-stdin', '--out', 'tty signed.json', '--force', '--json'];
  // The pseudo-terminal is the child's stdin, stdout and stderr, as in an interactive shell.
  const atTerminal = spawnSync('script', ['-qec', quoted([process.execPath, bin, ...args]), '/dev/null'], { cwd: dir, encoding: 'utf8', input: '', timeout: 20_000 });
  assert.ifError(atTerminal.error);
  assert.equal(atTerminal.status, 2, atTerminal.stdout);
  assert.match(atTerminal.stdout, /"code":"SECRET_STDIN_TERMINAL"/);
  assert.equal(atTerminal.stdout.includes(key), false);
  await assert.rejects(stat(fixture('tty signed.json')), { code: 'ENOENT' });
  cli(args.slice(0, -1), { input: key }); // The same command from a pipe is accepted.
  assert.equal(cli(['invoice', 'verify', '--in', 'tty signed.json', '--pin', signer]).trust, 'trusted-seller');
});

test('compiled executable refuses an unusable --out before any provider is contacted', async () => {
  await put('preflight existing.json', 'previous output');
  await mkdir(fixture('preflight folder'), { recursive: true });
  // The endpoint is unreachable, so a request would end as RPC_FAILURE (4); the destination check must come first.
  const lookup = (out, ...extra) => ['registry', 'lookup', '--chain', '11155111', '--registrant', '0x1111111111111111111111111111111111111111',
    '--online', '--rpc-env', 'PREFLIGHT_RPC', '--out', out, ...extra];
  const env = { PREFLIGHT_RPC: 'https://127.0.0.1:9/never-contacted' };
  assert.equal(cli(lookup('preflight existing.json'), { env, code: 3 }).error.code, 'OUTPUT_EXISTS');
  assert.equal(cli(lookup('preflight folder', '--force'), { env, code: 3 }).error.code, 'OUTPUT_NOT_WRITABLE');
  assert.equal(cli(lookup('preflight missing folder/report.json'), { env, code: 3 }).error.code, 'OUTPUT_NOT_WRITABLE');
  assert.equal(await readFile(fixture('preflight existing.json'), 'utf8'), 'previous output');
  if (process.platform !== 'win32') {
    await symlink(fixture('preflight existing.json'), fixture('preflight link.json'));
    assert.equal(cli(lookup('preflight link.json', '--force'), { env, code: 3 }).error.code, 'OUTPUT_NOT_WRITABLE');
  }
  // --force may replace a regular file, so the run proceeds to the provider and fails there.
  assert.equal(cli(lookup('preflight existing.json', '--force'), { env, code: 4 }).error.code, 'RPC_FAILURE');
  assert.equal(await readFile(fixture('preflight existing.json'), 'utf8'), 'previous output');
});

test('SIGTERM before output publication preserves the existing file and private staging', async () => {
  const wrapper = fixture('interrupt-wrapper.mjs');
  await writeFile(wrapper, `import fs from 'node:fs/promises'; import { syncBuiltinESMExports } from 'node:module';\nfs.rename = async () => { process.stderr.write('BEFORE_RENAME\\n'); await new Promise(() => setInterval(() => {}, 1000)); };\nsyncBuiltinESMExports(); process.argv = [process.execPath, ${JSON.stringify(bin)}, ...process.argv.slice(2)]; await import(${JSON.stringify(new URL('../dist/bin.js', import.meta.url).href)});\n`, { mode: 0o600 });
  await put('interrupt.csv', 'previous complete output');
  const child = spawn(process.execPath, [wrapper, 'export', '--in', 'ledger.json', '--out', 'interrupt.csv', '--force', '--json'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', (code, signal) => resolve({ code, signal })); });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('publication boundary not reached')); }, 10_000);
    child.stderr.setEncoding('utf8'); child.stderr.on('data', text => { if (text.includes('BEFORE_RENAME')) { clearTimeout(timer); resolve(); } });
  });
  child.kill('SIGTERM'); assert.equal((await closed).signal, 'SIGTERM');
  assert.equal(await readFile(fixture('interrupt.csv'), 'utf8'), 'previous complete output');
  if (process.platform !== 'win32') for (const name of await readdir(dir)) if (name.startsWith('.ghostpay-write-')) assert.equal((await stat(fixture(name))).mode & 0o077, 0);
});
