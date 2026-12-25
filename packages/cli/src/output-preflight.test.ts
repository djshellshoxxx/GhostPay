import { afterEach, describe, expect, it, vi } from 'vitest';
import { keystoreApi, reconciliationApi } from './backup-data.js';
import { allOutput, makeIo, type TestIo } from './fixtures.testutil.js';
import type { ExtrasIo, OutputState } from './node-extras.js';
import { PIN, VERIFY_ARGS } from './payment-fixtures.testutil.js';
import { reconciliationWorld, RECON_CREDS, RECON_LIVE } from './reconciliation-fixtures.testutil.js';
import { run } from './run.js';

type World = Awaited<ReturnType<typeof reconciliationWorld>>;

/** A model of the file system for the optional `outputState` capability (test adapters otherwise have none). */
interface Model {
  readonly directories: readonly string[];
  readonly links: readonly string[];
  readonly blockedParents: readonly string[];
}

function adapter<T extends TestIo>(io: T, model: Model): T & ExtrasIo {
  const outputState = (path: string): Promise<OutputState> => {
    const slash = path.lastIndexOf('/');
    const parent = slash === -1 ? '.' : path.slice(0, slash);
    return Promise.resolve({
      target: io.files.has(path) ? 'file' : model.directories.includes(path) || model.links.includes(path) ? 'other' : 'absent',
      parentWritable: !model.blockedParents.includes(parent),
    });
  };
  return Object.assign(io, { outputState });
}

const EXISTING = 'existing.json';
const MODEL: Model = { directories: ['outdir'], links: ['link.json'], blockedParents: ['missing', 'readonly'] };
const CONDITIONS: readonly (readonly [string, string, string])[] = [
  ['an existing file without --force', EXISTING, 'OUTPUT_EXISTS'],
  ['a directory target', 'outdir', 'OUTPUT_NOT_WRITABLE'],
  ['a symlink target', 'link.json', 'OUTPUT_NOT_WRITABLE'],
  ['a missing parent directory', 'missing/report.json', 'OUTPUT_NOT_WRITABLE'],
  ['an unwritable parent directory', 'readonly/report.json', 'OUTPUT_NOT_WRITABLE'],
];

const decrypts = (): { keystore: ReturnType<typeof vi.spyOn>; vault: ReturnType<typeof vi.spyOn> } => ({
  keystore: vi.spyOn(keystoreApi, 'decryptKeystore'),
  vault: vi.spyOn(reconciliationApi.ReconciliationVault.prototype, 'unlock'),
});
afterEach(() => vi.restoreAllMocks());

const errorOf = (io: TestIo): { code: string; message: string; hint?: string } =>
  (JSON.parse(io.err.join('')) as { error: { code: string; message: string; hint?: string } }).error;

interface Case { readonly name: string; readonly args: (out: string) => readonly string[] }
const BIND = [...RECON_CREDS, '--manifest', 'manifest.json', '--manifest-digest', PIN, '--online', '--rpc-file', 'rpc.txt'];
const CASES = (w: World): readonly Case[] => [
  { name: 'payment verify', args: out => ['payment', 'verify', ...VERIFY_ARGS, '--out', out] },
  { name: 'payment status', args: out => ['payment', 'status', ...VERIFY_ARGS, '--out', out] },
  { name: 'receipt create', args: out => ['receipt', 'create', '--invoice', 'invoice.json', '--observation', 'claim.json', ...BIND, '--approve', '--out', out] },
  { name: 'reconcile create', args: out => ['reconcile', 'create', '--chain', '11155111', ...RECON_CREDS, '--out', out] },
  { name: 'reconcile register', args: out => ['reconcile', 'register', '--in', 'history.json', '--invoice', 'invoice.json', ...RECON_CREDS, '--out', out] },
  { name: 'reconcile propose', args: out => ['reconcile', 'propose', '--in', 'history.json', ...RECON_CREDS, ...RECON_LIVE, '--record', w.recordId, '--out', out] },
  { name: 'reconcile confirm', args: out => ['reconcile', 'confirm', '--in', 'history.json', '--proposal', 'proposal.json', ...RECON_CREDS, ...RECON_LIVE, '--approve', '--out', out] },
  { name: 'reconcile record', args: out => ['reconcile', 'record', '--in', 'history.json', ...RECON_CREDS, ...RECON_LIVE, '--approve', '--out', out] },
  { name: 'reconcile clear-records', args: out => ['reconcile', 'clear-records', '--in', 'history.json', '--viewing-key-file', 'view.hex', '--approve', '--out', out] },
  { name: 'reconcile remove-invoice', args: out => ['reconcile', 'remove-invoice', '--in', 'history.json', '--viewing-key-file', 'view.hex', '--all', '--approve', '--out', out] },
  { name: 'reconcile remove-receipt', args: out => ['reconcile', 'remove-receipt', '--in', 'history.json', '--viewing-key-file', 'view.hex', '--all', '--approve', '--out', out] },
  { name: 'reconcile import', args: out => ['reconcile', 'import', '--in', 'history.json', '--backup', 'history.json', '--viewing-key-file', 'view.hex', '--approve', '--out', out] },
  { name: 'reconcile archive-receipt', args: out => ['reconcile', 'archive-receipt', '--in', 'history.json', '--receipt', 'receipt.json', ...RECON_CREDS, '--out', out] },
  { name: 'reconcile export-receipts', args: out => ['reconcile', 'export-receipts', '--in', 'history.json', '--viewing-key-file', 'view.hex', '--out', out] },
];

describe('--out preflight before network and decryption work', () => {
  const names = CASES({ recordId: 'x' } as World).map(c => c.name);
  it.each(names)('%s refuses an unusable destination with no RPC call, no decrypt and no write', async name => {
    const w = await reconciliationWorld();
    const spies = decrypts();
    w.io.files.set(EXISTING, 'previous output');
    adapter(w.io, MODEL);
    const command = CASES(w).find(c => c.name === name)!;
    const before = new Map(w.io.files);
    for (const [label, out, code] of CONDITIONS) {
      w.io.out.length = 0; w.io.err.length = 0;
      expect(await run([...command.args(out), '--json'], w.io), `${name}: ${label}`).toBe(3);
      expect(errorOf(w.io).code, `${name}: ${label}`).toBe(code);
      expect(w.calls, `${name}: ${label}`).toEqual([]);
      expect(spies.keystore, `${name}: ${label}`).not.toHaveBeenCalled();
      expect(spies.vault, `${name}: ${label}`).not.toHaveBeenCalled();
      expect(w.io.files, `${name}: ${label}`).toEqual(before);
      expect(w.io.out).toEqual([]);
    }
  });
});

/** Commands whose option table declares `--force`. Every other command has no way to replace an output. */
const FORCE_ACCEPTING = new Set(['payment verify', 'payment status']);

describe('the OUTPUT_EXISTS hint offers --force only where the command accepts it', () => {
  const names = CASES({ recordId: 'x' } as World).map(c => c.name);
  it.each(names)('%s', async name => {
    const w = await reconciliationWorld();
    w.io.files.set(EXISTING, 'previous output');
    adapter(w.io, MODEL);
    const command = CASES(w).find(c => c.name === name)!;
    expect(await run([...command.args(EXISTING), '--json'], w.io)).toBe(3);
    const error = errorOf(w.io);
    expect(error.code).toBe('OUTPUT_EXISTS');
    // Ground truth, not a hand-kept list: a command without --force rejects the option outright.
    w.io.err.length = 0;
    await run([...command.args(EXISTING), '--force', '--json'], w.io);
    const accepts = w.io.err.length === 0 || errorOf(w.io).code !== 'UNKNOWN_OPTION';
    expect(accepts, `${name} accepts --force`).toBe(FORCE_ACCEPTING.has(name));
    if (accepts) expect(error.hint, name).toContain('--force');
    else {
      expect(error.hint, name).toBeDefined();
      expect(error.hint, name).not.toContain('--force');
      expect(error.hint, name).toContain('new path');
    }
  });

  it('keeps the --force hint for registry lookup, which declares it', async () => {
    const calls: string[] = [];
    const io = Object.assign(makeIo(), { rpcTransport: { send: (_url: string, raw: string) => {
      calls.push((JSON.parse(raw) as { method: string }).method);
      return Promise.reject(new Error('unreachable'));
    } } });
    io.env['TEST_RPC_ENDPOINT'] = 'https://primary.example.test/path';
    io.files.set(EXISTING, 'previous output');
    adapter(io, MODEL);
    expect(await run(['registry', 'lookup', '--chain', '11155111', '--registrant', '0x1111111111111111111111111111111111111111',
      '--online', '--rpc-env', 'TEST_RPC_ENDPOINT', '--out', EXISTING, '--json'], io)).toBe(3);
    expect(errorOf(io)).toMatchObject({ code: 'OUTPUT_EXISTS', hint: expect.stringContaining('--force') as unknown });
    expect(calls).toEqual([]);
  });
});

describe('preflight leaves the successful and fallback paths alone', () => {
  it('lets an absent output in a writable directory through to a normal run', async () => {
    const w = await reconciliationWorld();
    adapter(w.io, MODEL);
    expect(await run(['payment', 'verify', ...VERIFY_ARGS, '--out', 'fresh.json', '--json'], w.io)).toBe(0);
    expect(JSON.parse(w.io.files.get('fresh.json')!)).toMatchObject({ paymentVerified: true });
    expect(w.calls.length).toBeGreaterThan(0);
  });

  it('lets --force replace an existing regular file and still refuses a directory or symlink', async () => {
    const w = await reconciliationWorld();
    w.io.files.set(EXISTING, 'previous output');
    adapter(w.io, MODEL);
    expect(await run(['payment', 'verify', ...VERIFY_ARGS, '--out', EXISTING, '--force', '--json'], w.io)).toBe(0);
    expect(JSON.parse(w.io.files.get(EXISTING)!)).toMatchObject({ paymentVerified: true });
    const calls = w.calls.length;
    for (const out of ['outdir', 'link.json']) {
      w.io.err.length = 0;
      expect(await run(['payment', 'verify', ...VERIFY_ARGS, '--out', out, '--force', '--json'], w.io)).toBe(3);
      expect(errorOf(w.io).code).toBe('OUTPUT_NOT_WRITABLE');
    }
    expect(w.calls.length).toBe(calls);
  });

  it('is a no-op for an adapter without the capability, so the final exclusive publish stays authoritative', async () => {
    const w = await reconciliationWorld();
    w.io.files.set(EXISTING, 'previous output');
    expect(await run(['payment', 'verify', ...VERIFY_ARGS, '--out', EXISTING, '--json'], w.io)).toBe(3);
    expect(errorOf(w.io).code).toBe('WRITE_FAILED');
    expect(w.calls.length).toBeGreaterThan(0);
    expect(w.io.files.get(EXISTING)).toBe('previous output');
  });

  it('keeps the input alias protection: --force still cannot replace an input file', async () => {
    const w = await reconciliationWorld();
    adapter(w.io, MODEL);
    const claim = w.io.files.get('claim.json');
    expect(await run(['payment', 'verify', ...VERIFY_ARGS, '--out', 'claim.json', '--force', '--json'], w.io)).toBe(2);
    expect(errorOf(w.io).code).toBe('OVERWRITE_REFUSED');
    expect(w.io.files.get('claim.json')).toBe(claim);
  });

  it('does not echo a raw output name with control characters', async () => {
    const w = await reconciliationWorld();
    const hostile = 'bad\u001b[2K\u202e.json';
    w.io.files.set(hostile, 'previous output');
    adapter(w.io, MODEL);
    expect(await run(['payment', 'verify', ...VERIFY_ARGS, '--out', hostile], w.io)).toBe(3);
    expect(allOutput(w.io)).not.toContain('\u001b');
    expect(allOutput(w.io)).not.toContain('\u202e');
    expect(w.io.err.join('')).toContain('already exists');
  });
});

describe('preflight reports a probe failure without echoing the path or the cause', () => {
  it('maps a throwing probe to OUTPUT_NOT_WRITABLE', async () => {
    const w = await reconciliationWorld();
    Object.assign(w.io, { outputState: () => Promise.reject(new Error('PRIVATE_FS_DETAIL')) });
    expect(await run(['payment', 'verify', ...VERIFY_ARGS, '--out', 'report.json', '--json'], w.io)).toBe(3);
    expect(errorOf(w.io)).toMatchObject({ code: 'OUTPUT_NOT_WRITABLE', message: expect.stringContaining('cannot inspect') as unknown });
    expect(w.calls).toEqual([]);
    expect(allOutput(w.io)).not.toContain('PRIVATE_FS_DETAIL');
  });
});

describe('registry lookup preflights --out before any RPC', () => {
  function registryWorld(): { io: TestIo & ExtrasIo; calls: string[] } {
    const calls: string[] = [];
    const io = Object.assign(makeIo(), { rpcTransport: { send: (_url: string, raw: string) => {
      calls.push((JSON.parse(raw) as { method: string }).method);
      return Promise.reject(new Error('PRIVATE_ENDPOINT_SECRET'));
    } } });
    io.env['TEST_RPC_ENDPOINT'] = 'https://primary.example.test/PRIVATE_ENDPOINT_SECRET';
    io.files.set(EXISTING, 'previous output');
    return { io: adapter(io, MODEL), calls };
  }
  const lookup = (out: string, ...extra: string[]): string[] => ['registry', 'lookup', '--chain', '11155111',
    '--registrant', '0x1111111111111111111111111111111111111111', '--online', '--rpc-env', 'TEST_RPC_ENDPOINT', '--out', out, ...extra, '--json'];

  it.each(CONDITIONS)('refuses %s without contacting the provider', async (_label, out, code) => {
    const { io, calls } = registryWorld();
    expect(await run(lookup(out), io)).toBe(3);
    expect(errorOf(io).code).toBe(code);
    expect(calls).toEqual([]);
    expect(allOutput(io)).not.toContain('PRIVATE_ENDPOINT_SECRET');
  });

  it('proceeds to the provider when --force may replace an existing regular file', async () => {
    const { io, calls } = registryWorld();
    expect(await run(lookup(EXISTING, '--force'), io)).toBe(4);
    expect(calls.length).toBeGreaterThan(0);
  });
});
