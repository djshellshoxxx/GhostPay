// The engine.*, restore.* and prover.* operations over the SDK. Adapted from tools/railgun-qualification/src/port.mjs.
// Every value that leaves here is checked again by the dispatcher. SDK error text never leaves the worker.
import * as W from '@railgun-community/wallet';
import * as E from '@railgun-community/engine';
import * as SM from '@railgun-community/shared-models';
import { getSharedSymmetricKey } from '#engine-keys';
import { Interface, toBeHex } from 'ethers';
import { CHAIN_ID, RuntimeError } from './protocol.mjs';
import { CHAIN, NETWORK, TXID_VERSION, sdkProxy } from './engine.mjs';
import { verifyProof } from './prover.mjs';

/** Gas for an ERC-20 approve. Equals the bound of the provider. */
const APPROVAL_GAS = 100_000n;
/**
 * Gas estimate of a shield. The wire carries no sender, and shield() reverts without an allowance, so it cannot be
 * simulated here. A first shield into an empty tree used 852,687 gas. calculateGasLimit adds 20 percent.
 */
const SHIELD_GAS_ESTIMATE = 1_000_000n;
/**
 * The SDK estimate differs by a few gas between calls. A review and its confirmation must see the same limit, so an older
 * estimate is kept for a while. W5-LEADS-1: but only while the new one is at most 10 percent higher. Notes of other people
 * can make a payment more expensive, and the SDK adds only 20 percent to the estimate.
 */
const ESTIMATE_REUSE_MS = 300_000;
const ESTIMATE_REUSE_PERCENT = 110n;
/** Note values are uint120 in the contract. */
const MAX_AMOUNT = 1n << 120n;
const BUCKETS = Object.freeze(['Spendable', 'ShieldPending', 'ProofSubmitted', 'MissingInternalPOI', 'MissingExternalPOI', 'ShieldBlocked', 'Spent']);
const ERC20 = new Interface(['function approve(address spender, uint256 amount) returns (bool)', 'function allowance(address owner, address spender) view returns (uint256)']);
const RAILGUN = new Interface(E.ABIRailgunSmartWallet);

const hex32 = (v) => toBeHex(BigInt(v), 32).toLowerCase();
const hex16 = (v) => `0x${E.ByteUtils.strip0x(String(v)).padStart(32, '0').toLowerCase()}`;
const lower = (v) => String(v).toLowerCase();
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

function amountOf(text) {
  const amount = BigInt(text);
  if (amount <= 0n || amount >= MAX_AMOUNT) throw new RuntimeError('bad-request', 'amount');
  return amount;
}

/** @param {Awaited<ReturnType<import('./engine.mjs').startEngine>>} engine */
export function createEngineOps(engine) {
  const { rpc, source } = engine;
  const estimates = new Map();
  const ownAddress = () => engine.current().getAddress();
  const spendArgs = (id) => [TXID_VERSION, NETWORK, id];

  /** Runs one SDK call and turns its error into a code: the reason our own parts recorded, a low balance, or `code`. */
  async function sdk(code, call) {
    source.takeRefusal();
    try {
      return await call();
    } catch (e) {
      const refusal = source.takeRefusal();
      if (refusal !== null) throw new RuntimeError(refusal);
      if (e instanceof RuntimeError) throw e;
      for (let x = e; x instanceof Error; x = x.cause) if (/balance too low/i.test(x.message)) throw new RuntimeError('insufficient-balance');
      throw new RuntimeError(code);
    }
  }

  async function feeNow() {
    const [block, tip] = [await rpc('eth_getBlockByNumber', ['latest', false]), await rpc('eth_maxPriorityFeePerGas')];
    const priority = BigInt(tip);
    return { maxFeePerGas: BigInt(block.baseFeePerGas) * 2n + priority, maxPriorityFeePerGas: priority };
  }
  const gasDetails = (gasEstimate, fee) => ({ evmGasType: SM.EVMGasType.Type2, gasEstimate, maxFeePerGas: BigInt(fee.maxFeePerGas), maxPriorityFeePerGas: BigInt(fee.maxPriorityFeePerGas) });
  const wireTx = (tx) => ({
    chainId: CHAIN_ID, to: lower(tx.to), data: lower(tx.data), value: String(BigInt(tx.value ?? 0n)), gasLimit: String(BigInt(tx.gasLimit)),
    maxFeePerGas: String(BigInt(tx.maxFeePerGas)), maxPriorityFeePerGas: String(BigInt(tx.maxPriorityFeePerGas)),
  });

  /** Gas estimate of a private transfer or a withdrawal with a dummy proof. An older one can be kept, see ESTIMATE_REUSE_MS. */
  async function estimateSpend(operation, token, amount, recipient) {
    const key = JSON.stringify([operation, token, String(amount), recipient]);
    const known = estimates.get(key);
    const fee = await feeNow();
    const recipients = [{ tokenAddress: token, amount, recipientAddress: recipient }];
    const id = engine.walletId();
    const { gasEstimate } = await sdk('estimate-failed', () => (operation === 'transfer'
      ? W.gasEstimateForUnprovenTransfer(...spendArgs(id), engine.walletKey, undefined, recipients, [], gasDetails(0n, fee), undefined, true)
      : W.gasEstimateForUnprovenUnshield(...spendArgs(id), engine.walletKey, recipients, [], gasDetails(0n, fee), undefined, true)));
    if (known !== undefined && Date.now() - known.at <= ESTIMATE_REUSE_MS && gasEstimate * 100n <= known.gasEstimate * ESTIMATE_REUSE_PERCENT) return { gasEstimate: known.gasEstimate, fee };
    estimates.set(key, { gasEstimate, at: Date.now() });
    return { gasEstimate, fee };
  }

  /** Opens every output of our own transaction as its sender. An output for anyone but the recipient or us is refused. */
  async function outputsOf(tx, { token, amount, recipient }) {
    const wallet = engine.current();
    const { privateKey } = wallet.getViewingKeyPair();
    const own = E.RailgunEngine.decodeAddress(ownAddress());
    const theirs = recipient === null ? null : E.RailgunEngine.decodeAddress(recipient);
    const isFor = (data, who) => who !== null && BigInt(data.masterPublicKey) === BigInt(who.masterPublicKey) && sameBytes(data.viewingPublicKey, who.viewingPublicKey);
    const out = [];
    for (const [i, ct] of tx.boundParams.commitmentCiphertext.entries()) {
      const f = E.V2Events.formatCommitmentCiphertext(ct);
      const receiver = E.ByteUtils.hexStringToBytes(f.blindedReceiverViewingKey);
      const sender = E.ByteUtils.hexStringToBytes(f.blindedSenderViewingKey);
      const shared = await getSharedSymmetricKey(privateKey, receiver);
      const note = shared && await wallet.decryptLeaf(TXID_VERSION, CHAIN, f.ciphertext, f.memo, f.annotationData, shared, receiver, sender, true, false, undefined, undefined);
      if (!note || hex32(note.hash) !== hex32(tx.commitments[i]) || lower(note.tokenData.tokenAddress).slice(-40) !== token.slice(2)) throw new RuntimeError('prove-failed', 'an output does not open');
      const role = isFor(note.receiverAddressData, theirs) ? 'recipient' : isFor(note.receiverAddressData, own) ? 'change' : null;
      if (role === null) throw new RuntimeError('recipient-refused', 'an output is for someone else');
      out.push({ role, commitmentIndex: i, random: hex16(note.random), value: String(BigInt(note.value)) });
    }
    const sent = out.filter((o) => o.role === 'recipient');
    if (sent.length !== (theirs === null ? 0 : 1) || sent.some((o) => o.value !== String(amount))) throw new RuntimeError('prove-failed', 'the recipient output differs');
    return out;
  }

  async function prove(operation, { token, amount: text, recipient, gas }, onProgress) {
    const amount = amountOf(text);
    if (operation === 'transfer' && recipient === ownAddress()) throw new RuntimeError('recipient-refused', 'own address');
    const id = engine.walletId();
    const recipients = [{ tokenAddress: token, amount, recipientAddress: recipient }];
    const { gasEstimate } = await estimateSpend(operation, token, amount, recipient);
    source.markProof();
    const progress = (p) => onProgress(Math.round(Math.max(0, Math.min(100, Number(p))) * 100));
    // The proof blocks this thread for seconds. A page that deletes the database must not wait for it.
    const populated = await engine.store.unattended(() => sdk('prove-failed', async () => {
      if (operation === 'transfer') {
        await W.generateTransferProof(...spendArgs(id), engine.walletKey, false, undefined, recipients, [], undefined, true, undefined, progress);
        return W.populateProvedTransfer(...spendArgs(id), false, undefined, recipients, [], undefined, true, undefined, gasDetails(gasEstimate, gas));
      }
      await W.generateUnshieldProof(...spendArgs(id), engine.walletKey, recipients, [], undefined, true, undefined, progress);
      return W.populateProvedUnshield(...spendArgs(id), recipients, [], undefined, true, undefined, gasDetails(gasEstimate, gas));
    }));
    const transaction = wireTx(populated.transaction);
    const calls = RAILGUN.decodeFunctionData('transact', transaction.data)[0];
    const nullifiers = populated.nullifiers.map(hex32);
    if (transaction.to !== sdkProxy() || calls.length !== 1 || calls[0].nullifiers.map(hex32).join() !== nullifiers.join()) throw new RuntimeError('prove-failed', 'unexpected transaction');
    const [tx] = calls;
    if (operation === 'unshield') {
      const p = tx.unshieldPreimage;
      if (hex32(p.npk) !== hex32(recipient) || lower(p.token.tokenAddress) !== token || p.value !== amount) throw new RuntimeError('recipient-refused', 'withdrawal target differs');
    }
    return { transaction, nullifiers, outputs: await outputsOf(tx, { token, amount, recipient: operation === 'transfer' ? recipient : null }) };
  }

  return {
    'engine.status': async () => ({ ready: engine.loaded(), chainId: SM.NETWORK_CONFIG[NETWORK].chain.id, proxy: sdkProxy(), poiRequired: await W.POIRequired.isRequiredForNetwork(NETWORK) }),
    'engine.walletAddress': async () => ({ address: ownAddress() }),
    'engine.sync': async (_args, emit) => {
      emit(0);
      return { scannedToBlock: await engine.scan({ onProgress: (f) => emit(Math.round(Math.max(0, Math.min(1, Number(f))) * 10_000)) }) };
    },
    'engine.balances': async ({ token }) => {
      const byBucket = await engine.current().getTokenBalancesByBucket(TXID_VERSION, CHAIN);
      const spendable = await E.POI.getSpendableBalanceBuckets(CHAIN);
      const out = Object.fromEntries(BUCKETS.map((b) => [b, 0n]));
      for (const b of BUCKETS) {
        const hit = W.getSerializedERC20Balances(byBucket[b] ?? {}).find((x) => lower(x.tokenAddress) === token);
        const target = b !== 'Spent' && spendable.includes(b) ? 'Spendable' : b;
        if (hit !== undefined) out[target] += BigInt(hit.amount);
      }
      return Object.fromEntries(BUCKETS.map((b) => [b, String(out[b])]));
    },
    'engine.estimateGas': async ({ operation, token, amount: text, recipient }) => {
      const amount = amountOf(text);
      const own = ownAddress();
      if ((operation === 'shield') !== (recipient === own) && operation !== 'unshield') throw new RuntimeError('recipient-refused');
      let e;
      if (operation === 'shield') e = { gasEstimate: SHIELD_GAS_ESTIMATE, fee: await feeNow() };
      else {
        await engine.scan(); // the SDK picks the notes to spend, so the wallet must be up to date
        e = await estimateSpend(operation, token, amount, recipient);
      }
      return { gasLimit: String(SM.calculateGasLimit(e.gasEstimate)), maxFeePerGas: String(e.fee.maxFeePerGas), maxPriorityFeePerGas: String(e.fee.maxPriorityFeePerGas) };
    },
    'engine.populateShield': async ({ token, amount: text, recipient, from }) => {
      const amount = amountOf(text);
      if (recipient !== ownAddress()) throw new RuntimeError('recipient-refused');
      const fee = await feeNow();
      // The SDK derives this key from a wallet signature so that a sender can find the note again. Here the note goes
      // to the own wallet, which finds it by its viewing key, so a random key does the same and asks for no signature.
      const shieldKey = E.ByteUtils.randomHex(32);
      const { transaction } = await sdk('estimate-failed', () => W.populateShield(TXID_VERSION, NETWORK, shieldKey, [{ tokenAddress: token, amount, recipientAddress: recipient }], [], gasDetails(SHIELD_GAS_ESTIMATE, fee)));
      const shield = wireTx(transaction);
      const requests = RAILGUN.decodeFunctionData('shield', shield.data)[0];
      if (shield.to !== sdkProxy() || requests.length !== 1 || requests[0].preimage.value !== amount || lower(requests[0].preimage.token.tokenAddress) !== token) throw new RuntimeError('fatal', 'unexpected shield');
      const shared = await getSharedSymmetricKey(E.ByteUtils.hexToBytes(shieldKey), E.RailgunEngine.decodeAddress(recipient).viewingPublicKey);
      const random = E.ShieldNote.decryptRandom([...requests[0].ciphertext.encryptedBundle], shared);
      const allowance = BigInt(await rpc('eth_call', [{ to: token, data: ERC20.encodeFunctionData('allowance', [from, sdkProxy()]) }, 'latest']));
      const approval = allowance >= amount ? null : wireTx({ to: token, data: ERC20.encodeFunctionData('approve', [sdkProxy(), amount]), gasLimit: APPROVAL_GAS, ...fee });
      return { approval, shield, random: hex16(random) };
    },
    'engine.proveTransfer': (args, emit) => prove('transfer', args, emit),
    'engine.proveUnshield': (args, emit) => prove('unshield', args, emit),
    'engine.artifacts': async ({ nullifiers, commitments }) => source.attest(nullifiers, commitments),
    'engine.poiNodeStatus': async () => ({ status: 'not-configured' }),
    'engine.activity': async () => {
      const wallet = engine.current();
      const blocks = [...await wallet.TXOs(TXID_VERSION, CHAIN), ...await wallet.getTransactionHistory(CHAIN, undefined)].map((x) => x.blockNumber).filter(Number.isSafeInteger);
      if (blocks.length === 0) return null;
      const [firstBlock, lastBlock] = [Math.min(...blocks), Math.max(...blocks)];
      // The engine starts with the last block that holds a commitment at or below the creation block, so an own note
      // can lie below it. That whole block was read, so the lower bound moves with it.
      return { firstBlock, lastBlock, scannedFromBlock: Math.min(engine.scannedFrom(), firstBlock) };
    },
    'restore.localState': async () => {
      if (!engine.loaded()) return { walletLoaded: false, scannedToBlock: null, scannedAt: null, address: null, scannedFromBlock: null };
      const from = engine.scannedFrom();
      // Only a scan that passed all checks counts. How far the SDK got in a scan that failed or was stopped is not told.
      const { scannedTo, scannedAt } = engine.store.getMeta();
      const known = scannedTo !== undefined && scannedTo >= from;
      return { walletLoaded: true, scannedToBlock: known ? scannedTo : null, scannedAt: known ? scannedAt : null, address: ownAddress(), scannedFromBlock: from };
    },
    'restore.scan': async ({ fromBlock }, emit) => {
      // The creation block of a stored wallet cannot be lowered. The app has to wipe and import again.
      if (engine.scannedFrom() > fromBlock) throw new RuntimeError('wallet-mismatch', 'the wallet was created after this block');
      return { scannedToBlock: await engine.scan({ onBlock: (b) => { if (b >= fromBlock) emit(b); } }) };
    },
    'prover.verify': async (args) => ({ valid: await verifyProof(args) }),
  };
}
