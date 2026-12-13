import { expect, it } from 'vitest';
import { createReconciliationApi } from '@ghostpay/ux-vault/portable';
import { run } from './run.js';
import { MemoryReconciliationStore } from './backup-data.js';
import { makeIo, NOW } from './fixtures.testutil.js';
import { reconciliationWorld, RECON_CREDS, RECON_LIVE, SELLER_ID, VIEW_HEX } from './reconciliation-fixtures.testutil.js';

it('history list refuses --out equal to --in and leaves encrypted history untouched', async () => {
  const api = createReconciliationApi();
  const vault = new api.ReconciliationVault(new MemoryReconciliationStore(), { sellerKeyId: SELLER_ID, chainId: 11155111 }, () => undefined, () => NOW * 1000);
  await vault.unlock(Uint8Array.from(Buffer.from(VIEW_HEX, 'hex')));
  const state = await vault.exportEncrypted();
  vault.lock();

  const io = makeIo({ state, key: VIEW_HEX });
  const code = await run(['history', 'list', '--in', 'state', '--viewing-key-file', 'key', '--out', './state', '--json'], io);
  expect(code).toBe(2);
  expect(JSON.parse(io.err.join(''))).toMatchObject({ error: { code: 'OVERWRITE_REFUSED' } });
  expect(io.files.get('state')).toBe(state);
});

it('reconcile refuses --out colliding with --keystore or --observations', async () => {
  for (const [targetFile, flagTarget] of [
    ['seller.json', './seller.json'],
    ['current.json', './current.json'],
    ['history.json', './history.json'],
  ] as const) {
    const world = await reconciliationWorld();
    const original = world.io.files.get(targetFile);
    const code = await run(
      ['reconcile', 'record', '--in', 'history.json', ...RECON_CREDS, ...RECON_LIVE, '--approve', '--out', flagTarget, '--json'],
      world.io,
    );
    expect(code).toBe(2);
    expect(JSON.parse(world.io.err.join(''))).toMatchObject({ error: { code: 'OVERWRITE_REFUSED' } });
    expect(world.io.files.get(targetFile)).toBe(original);
  }
});

it('reconcile fails closed cleanly on malformed observation JSON', async () => {
  const world = await reconciliationWorld();
  world.io.files.set('current.json', '{"version":1,"observations":[');
  const code = await run(
    ['reconcile', 'record', '--in', 'history.json', ...RECON_CREDS, ...RECON_LIVE, '--approve', '--out', 'next.json', '--json'],
    world.io,
  );
  expect(code).toBe(1);
  expect(JSON.parse(world.io.err.join(''))).toMatchObject({ error: { code: 'INVALID_OBSERVATION' } });
  expect(world.io.files.has('next.json')).toBe(false);
});

it('history list refuses --force overwrite, --out -, and --out colliding with --viewing-key-file', async () => {
  const api = createReconciliationApi();
  const vault = new api.ReconciliationVault(new MemoryReconciliationStore(), { sellerKeyId: SELLER_ID, chainId: 11155111 }, () => undefined, () => NOW * 1000);
  await vault.unlock(Uint8Array.from(Buffer.from(VIEW_HEX, 'hex')));
  const state = await vault.exportEncrypted();
  vault.lock();

  for (const args of [
    ['history', 'list', '--in', 'state', '--viewing-key-file', 'key', '--out', 'key', '--force', '--json'],
    ['history', 'list', '--in', 'state', '--viewing-key-file', 'key', '--out', '-', '--json'],
  ]) {
    const io = makeIo({ state, key: VIEW_HEX });
    const exit = await run(args, io);
    expect(exit).toBe(2);
    expect(JSON.parse(io.err.join(''))).toMatchObject({ error: { code: 'OVERWRITE_REFUSED' } });
    expect(io.files.get('key')).toBe(VIEW_HEX);
    expect(io.files.get('state')).toBe(state);
  }
});

it('reconcile immutableOutput refuses --out - and collisions with invoice, backup, view, pass, rpc, or manifest files', async () => {
  const world = await reconciliationWorld();
  const manifest = world.io.files.get('manifest.json');
  expect(await run(['reconcile', 'register', '--in', 'history.json', '--invoice', 'invoice.json', ...RECON_CREDS, '--out', 'invoice.json', '--json'], world.io)).toBe(2);
  expect(JSON.parse(world.io.err.join(''))).toMatchObject({ error: { code: 'OVERWRITE_REFUSED' } });

  world.io.err.length = 0;
  expect(await run(['reconcile', 'record', '--in', 'history.json', ...RECON_CREDS, ...RECON_LIVE, '--approve', '--out', 'manifest.json', '--json'], world.io)).toBe(2);
  expect(JSON.parse(world.io.err.join(''))).toMatchObject({ error: { code: 'OVERWRITE_REFUSED' } });
  expect(world.io.files.get('manifest.json')).toBe(manifest);

  world.io.err.length = 0;
  expect(await run(['reconcile', 'record', '--in', 'history.json', ...RECON_CREDS, ...RECON_LIVE, '--approve', '--out', '-', '--json'], world.io)).toBe(2);
  expect(JSON.parse(world.io.err.join(''))).toMatchObject({ error: { code: 'OVERWRITE_REFUSED' } });
});
