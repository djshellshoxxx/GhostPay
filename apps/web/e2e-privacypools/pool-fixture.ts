/**
 * Real deposits on the local chain from one-time addresses of the TEST-ONLY seller keystore vector, recorded by the same
 * session code the app uses and handed to the browser as an encrypted pool backup. Once the browser restores it and
 * loads that seller's keys, it can derive each depositing key and sign the return itself.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildNativeMetadata, decodeMetaAddress, deriveStealthPayment, deriveStealthSecret, secretScalarFromBytes, unsafeRevealSecret } from '@ghostpay/core-crypto';
import { MemoryVaultStorage, TESTNET_MANIFEST, Vault } from '@ghostpay/external-pools';
import { PrivacyPoolsSession, createViemPpChainReader, decodeNoteData, readStateLeaves, type PrivacyPoolsCrypto, type TxSender } from '@ghostpay/external-pools-privacypools';
import { createSdkCrypto } from '@ghostpay/external-pools-privacypools/sdk-crypto';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { createWalletClient, getAddress, http, parseEther, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { KEYSTORE_V1, SCHEME1_001 } from '../../../packages/ux-vault/src/keystore-portable.vectors.testutil';
import { SEPOLIA, type Chain } from './chain';
import { DIST } from './site';

export const POOL_PASSWORD = 'violet comet maple lantern';
/** The smallest scrypt cost the tests use: the browser restore takes its parameters from the file. */
const KDF = { N: 1 << 14, r: 8, p: 1 };

export const nodeCrypto = (): Promise<PrivacyPoolsCrypto> =>
  createSdkCrypto((circuit, kind) => Promise.resolve(new Uint8Array(readFileSync(join(DIST, 'pp-artifacts', `${circuit}.${kind}`)))));

export interface FixtureNote {
  readonly depositor: Address;
  /** The committed value: the deposit minus the pool's vetting fee. */
  readonly value: bigint;
  readonly label: bigint;
}

export interface PoolFixture {
  readonly backup: string;
  readonly notes: readonly FixtureNote[];
}

/** A stealth payment to the vector seller, and the key of the one-time address it pays. */
function oneTimeAddress(amount: bigint) {
  const meta = (JSON.parse(KEYSTORE_V1) as { meta: { metaAddress: string } }).meta.metaAddress;
  decodeMetaAddress(meta);
  const payment = deriveStealthPayment(meta);
  const announcement = {
    schemeId: 1n,
    stealthAddress: getAddress(payment.stealthAddress),
    ephemeralPublicKey: `0x${bytesToHex(payment.ephemeralPublicKey)}` as const,
    metadata: `0x${bytesToHex(buildNativeMetadata(payment.viewTag, amount))}` as const,
  };
  const secret = deriveStealthSecret(announcement, {
    viewingSecret: secretScalarFromBytes(hexToBytes(SCHEME1_001.viewing)),
    spendingSecret: secretScalarFromBytes(hexToBytes(SCHEME1_001.spending)),
  });
  const account = privateKeyToAccount(`0x${bytesToHex(unsafeRevealSecret(secret))}`);
  // The reference the app stores so it can derive this key again (see the feature's sender.ts).
  const signerRef = JSON.stringify({ ...announcement, schemeId: String(announcement.schemeId) });
  return { account, signerRef };
}

export async function poolFixture(chain: Chain, amounts: readonly bigint[]): Promise<PoolFixture> {
  const vault = await Vault.create(new MemoryVaultStorage(), POOL_PASSWORD, KDF);
  const reader = createViemPpChainReader(() => chain.client);
  const pool = chain.entry.contracts['pool:native']!;
  const unused = () => Promise.reject(new Error('the fixture makes no exits'));
  const session = new PrivacyPoolsSession({
    manifest: TESTNET_MANIFEST,
    chain: reader,
    crypto: await nodeCrypto(),
    transport: { fetch: unused, now: Date.now },
    asp: { getAssociationSet: unused },
    stateSource: { getStateLeaves: async () => (await readStateLeaves(reader, SEPOLIA, pool, 0n)).leaves },
    vault,
  });
  await session.verifyBackup(await session.exportBackup(POOL_PASSWORD), POOL_PASSWORD);

  const notes: FixtureNote[] = [];
  for (const amount of amounts) {
    const { account, signerRef } = oneTimeAddress(amount);
    await chain.fund(account.address, amount + parseEther('1'));
    const wallet = createWalletClient({ account, chain: sepolia, transport: http(chain.url) });
    const send: TxSender = async (tx, onBroadcast) => {
      const hash = await wallet.sendTransaction({ to: tx.to, data: tx.data, value: tx.value });
      await onBroadcast(hash);
      await chain.mine(2);
      const r = await chain.client.waitForTransactionReceipt({ hash });
      return {
        transactionHash: hash, blockNumber: r.blockNumber, from: r.from, to: r.to, status: r.status, confirmations: 2,
        logs: r.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data, logIndex: l.logIndex, blockNumber: l.blockNumber, transactionHash: l.transactionHash })),
      };
    };
    const plan = await session.prepareDeposit({ chainId: SEPOLIA, asset: 'native', amount, depositor: account.address });
    const note = await session.deposit(plan, send, { signerRef, acknowledged: true });
    if (note.state !== 'confirmed') throw new Error(`Fixture deposit is ${note.state}, not confirmed.`);
    notes.push({ depositor: getAddress(account.address), value: note.depositedAmount, label: decodeNoteData(note.adapterData).label });
  }
  const backup = await session.exportBackup(POOL_PASSWORD);
  vault.lock();
  return { backup, notes };
}
