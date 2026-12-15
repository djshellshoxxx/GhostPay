import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { deriveStealthPayment, encodeMetaAddress, generateKeySet } from '@ghostpay/core-crypto';
import { ANNOUNCEMENT_TOPIC, buildPaymentTx, findChain } from '@ghostpay/chain-adapters';
import { createReconciliationApi } from '@ghostpay/ux-vault/portable';
import { assertLocalAnvil, loopbackRpc } from './prepare-devnet-manifest.mjs';

// BROWSER_DEVNET_MODE=reconciliation bash scripts/beta/browser-devnet.sh
// Use actual inclusion and replacement headers with an isolated in-memory backing store.
const state = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const config = JSON.parse(readFileSync(state.deploymentsDir + '/84532.json', 'utf8'));
const rpc = loopbackRpc(state.rpcUrl);
await assertLocalAnvil(rpc);
const blockAt = (height) => rpc('eth_getBlockByNumber', [height, false]);
const payer = (await rpc('eth_accounts'))[4];
const before = await rpc('evm_snapshot');
const start = Number(BigInt((await blockAt('latest')).timestamp));
const expiresAt = start + 100;
const payment = deriveStealthPayment(encodeMetaAddress(generateKeySet()));
const { tx, preview } = buildPaymentTx({
  chain: findChain(84532),
  deployment: config,
  invoice: { chainId: 84532, token: 'native' },
  payment,
  grossAmount: 500000000000000000n,
  deadline: BigInt(expiresAt + 60),
});
await rpc('evm_setAutomine', [false]);
await rpc('evm_setNextBlockTimestamp', [expiresAt]);
const txHash = await rpc('eth_sendTransaction', [
  { from: payer, to: tx.to, value: '0x' + tx.value.toString(16), data: tx.data },
]);
await rpc('evm_mine');
await rpc('evm_setAutomine', [true]);
const receipt = await rpc('eth_getTransactionReceipt', [txHash]);
assert.equal(receipt.status, '0x1');
const inclusion = await blockAt(receipt.blockNumber);
assert.equal(Number(BigInt(inclusion.timestamp)), expiresAt);
const announcement = receipt.logs.find(
  (l) => l.address.toLowerCase() === state.announcer.toLowerCase() && l.topics[0] === ANNOUNCEMENT_TOPIC,
);
assert.ok(announcement);
assert.equal(BigInt(await rpc('eth_getBalance', [payment.stealthAddress, 'latest'])), preview.net);
await rpc('anvil_mine', ['0x65']);
const api = createReconciliationApi(),
  scope = { sellerKeyId: 'a'.repeat(64), chainId: 84532 };
let ciphertext = null;
const store = {
  read: async () => ciphertext,
  compareAndSwap: async (_, expected, next, guard) => {
    guard();
    if (ciphertext !== expected) return false;
    ciphertext = next;
    return true;
  },
};
// The vault is the production consumer. The fixture adapts the verified receipt to a scanner record.
const vault = new api.ReconciliationVault(store, scope, () => {});
await vault.unlock(new Uint8Array(32).fill(7));
const invoice = {
  version: 1,
  invoiceDigest: '0x' + 'b'.repeat(64),
  nonce: 'c'.repeat(32),
  chainId: 84532,
  asset: 'native',
  expectedNetMinorUnits: String(preview.net),
  createdAt: start,
  expiresAt,
  registeredAt: start * 1000,
};
await vault.registerInvoice(invoice);
const stealthAddress = payment.stealthAddress.toLowerCase(),
  logIndex = Number(BigInt(announcement.logIndex));
const observation = {
  version: 1,
  ...scope,
  transactionHash: txHash,
  blockNumber: String(BigInt(receipt.blockNumber)),
  blockHash: receipt.blockHash,
  logIndex,
  stealthAddress,
  asset: 'native',
  amountMinorUnits: String(preview.net),
  viewTagMatched: true,
  blockTimestamp: String(expiresAt),
  recordedAt: Date.now(),
  evidenceStatus: 'verified-at-scan',
  evidenceSource: 'verified-router-scan',
  id: [scope.sellerKeyId, 84532, txHash, stealthAddress, receipt.blockHash, logIndex].join(':'),
};
assert.equal(api.proposeInvoiceMatch(observation, [invoice], [observation]).reason, 'late-observation');
await assert.rejects(vault.confirmProposal(observation, invoice.invoiceDigest));
await vault.confirmProposal(observation, invoice.invoiceDigest, { acceptLate: true, current: [observation] });
assert.equal((await vault.read())[0].invoiceDigest, invoice.invoiceDigest);
assert.ok((await vault.read())[0].lateAcceptedAt);
assert.equal(await rpc('evm_revert', [before]), true);
await rpc('anvil_mine', ['0x68']);
assert.equal(await rpc('eth_getTransactionReceipt', [txHash]), null);
await vault.invalidateFrom(
  BigInt(receipt.blockNumber),
  [],
  async (height) => (await blockAt('0x' + height.toString(16))).hash,
);
assert.equal((await vault.read())[0].evidenceStatus, 'invalidated-after-reorg');
assert.ok((await vault.read())[0].lateAcceptedAt);
console.log(
  'PASS real router transfer at exact expiry; 101 confirmations; ordinary confirmation refused; explicit acceptance persisted; replacement canonical inclusion invalidated; decision history retained.',
);
