// The deployment the fork holds is the pinned one, and a deposit is impossible before a backup was restored and compared.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { MemoryVaultStorage } from '@ghostpay/external-pools';
import {
  EIP1967_IMPLEMENTATION_SLOT,
  PrivacyPoolsAdapter,
  poolAbi,
  entrypointAbi,
} from '@ghostpay/external-pools-privacypools';

import { CHAIN_ID } from '../context.mjs';
import { PINS } from '../../sepolia-pins.mjs';
import { assert, depositor, eth, refused, requestFor } from './support.mjs';

export async function preflight(h) {
  await h.recorder.step(
    'preflight: pinned deployment, artifacts, ASP and state roots on the fork',
    async () => {
      const chainId = await h.chain.pub.getChainId();
      assert.equal(chainId, CHAIN_ID);
      const adapter = new PrivacyPoolsAdapter(h.deps);
      const health = await adapter.health(CHAIN_ID);
      assert.deepEqual(health, { lifecycle: 'active' });
      const slot = await h.chain.pub.getStorageAt({
        address: h.entry.contracts.entrypoint,
        slot: EIP1967_IMPLEMENTATION_SLOT,
      });
      assert.equal(slot.slice(-40).toLowerCase(), PINS.implementation.address.slice(2).toLowerCase());
      for (const [file, digest] of Object.entries(h.artifacts))
        assert.equal(digest, h.entry.artifactSha256[file], file);

      const pools = {};
      for (const name of ['ETH', 'USDC']) {
        const address = PINS.pools[name].address;
        const read = (functionName) => h.chain.pub.readContract({ address, abi: poolAbi, functionName });
        const scope = await read('SCOPE');
        assert.equal(scope.toString(), PINS.pools[name].scope);
        // GhostPay's own client: it rejects a set whose root is not Entrypoint.latestRoot().
        const set = await h.asp.getAssociationSet(CHAIN_ID, scope);
        const config = await h.chain.pub.readContract({
          address: h.entry.contracts.entrypoint,
          abi: entrypointAbi,
          functionName: 'assetConfig',
          args: [PINS.pools[name].asset],
        });
        pools[name] = {
          scope,
          aspLeaves: set.leaves.length,
          stateRoot: await read('currentRoot'),
          minimumDeposit: config[1],
          vettingFeeBPS: config[2],
          maxRelayFeeBPS: config[3],
        };
      }
      return {
        health,
        implementation: PINS.implementation.address,
        artifactDigestsMatch: true,
        artifactLoadMs: h.artifactLoadMs,
        pools,
      };
    },
  );
}

export async function backupGate(h) {
  const seller = await h.open(new MemoryVaultStorage(), `fork ${randomUUID()}`, { create: true });
  h.seller = seller;
  await h.recorder.step('backup gate: no deposit before a verified encrypted backup (D5)', async () => {
    const account = await depositor(h, 'ETH', eth('0.01'));
    const ask = requestFor('ETH', eth('0.01'), account);
    const before = await refused(seller.session.prepareDeposit(ask), { code: 'ACK_REQUIRED' });

    const directory = mkdtempSync(join(tmpdir(), 'pp-fork-backup-'));
    const file = join(directory, 'backup.json');
    writeFileSync(file, await seller.session.exportBackup(seller.passphrase), { mode: 0o600 });
    const saved = readFileSync(file, 'utf8');
    assert.equal(await seller.session.backupVerified(), false);
    const wrong = await refused(seller.session.verifyBackup(saved, 'not the passphrase'), {
      code: 'VAULT_BAD_PASSPHRASE',
    });
    const tampered = await refused(seller.session.verifyBackup(flipped(saved), seller.passphrase), {
      code: 'VAULT_CORRUPT',
    });
    await seller.session.verifyBackup(saved, seller.passphrase);
    assert.equal(await seller.session.backupVerified(), true);
    // Holds the root seed and nothing else: what the log-free recovery later starts from.
    h.seedOnlyBackup = saved;
    return { before, wrongPassphrase: wrong, tampered, verified: true, backupBytes: saved.length };
  });
}

/** One changed ciphertext digit, inside an otherwise well-formed file. */
export function flipped(file) {
  const outer = JSON.parse(file);
  const bundle = JSON.parse(outer.bundle);
  const key = Object.keys(bundle.entries).find((k) => k.startsWith('cache:'));
  const envelope = JSON.parse(bundle.entries[key]);
  envelope.ct = `${envelope.ct.slice(0, -1)}${envelope.ct.endsWith('0') ? '1' : '0'}`;
  bundle.entries[key] = JSON.stringify(envelope);
  return JSON.stringify({ ...outer, bundle: JSON.stringify(bundle) });
}
