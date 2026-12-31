// Shared by the scenarios: deposits by key, refusals that must happen, and the facts read back afterwards.
import assert from 'node:assert/strict';

import { decodeNoteData } from '@ghostpay/external-pools-privacypools';
import { decodeErrorResult, parseAbi, parseEther, parseUnits } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { CHAIN_ID, USDC } from '../context.mjs';

export { assert };

/** The contracts' own errors this harness expects. */
const CONTRACT_ERRORS = parseAbi([
  'error NullifierAlreadySpent()',
  'error OnlyOriginalDepositor()',
  'error IncorrectASPRoot()',
]);

/** `eth_call`s the transaction and names the custom error it reverts with. */
export async function revertName(h, { from, to, data }) {
  try {
    await h.chain.pub.request({ method: 'eth_call', params: [{ from, to, data }, 'latest'] });
  } catch (error) {
    for (let cause = error; cause; cause = cause.cause) {
      if (typeof cause.data === 'string')
        return decodeErrorResult({ abi: CONTRACT_ERRORS, data: cause.data }).errorName;
    }
    throw error;
  }
  return assert.fail('the call did not revert');
}

export const eth = (value) => parseEther(value);
export const usdc = (value) => parseUnits(value, 6);
/** An address nobody holds anything at. */
export const freshAddress = () => privateKeyToAccount(generatePrivateKey()).address;

/** The vetting fee the pools take (both are configured at 100 bps). */
export const credited = (amount) => amount - (amount * 100n) / 10_000n;

/** Asserts that `promise` rejects the way `expected` says, and returns what it said. */
export async function refused(promise, expected) {
  let caught;
  await promise.then(
    () => assert.fail(`expected a refusal (${JSON.stringify(expected)})`),
    (error) => {
      caught = error;
    },
  );
  if (expected.code !== undefined) assert.equal(caught.code, expected.code, caught.message);
  if (expected.name !== undefined) assert.equal(caught.name, expected.name, caught.message);
  if (expected.message !== undefined) assert.match(caught.message, expected.message);
  return { code: caught.code, name: caught.name, message: caught.message };
}

/** A one-time depositing account (S1) holding exactly what one deposit needs, plus gas. */
export async function depositor(h, asset, amount) {
  if (asset === 'ETH') return h.chain.newAccount(String(Number(amount) / 1e18 + 0.1));
  const account = await h.chain.newAccount('0.1');
  await h.chain.fundUsdc(USDC, account.address, amount);
  return account;
}

export const requestFor = (asset, amount, account) => ({
  chainId: CHAIN_ID,
  asset: asset === 'ETH' ? 'native' : USDC,
  amount,
  depositor: account.address,
});

export const acknowledged = (key) => ({ signerRef: `fork-${key}`, acknowledged: true });

export async function noteOf(wallet, noteId) {
  const found = (await wallet.session.notes()).find((n) => n.note.noteId === noteId);
  assert.ok(found, 'the note is in the vault');
  return found;
}

/** What a deposit looks like to the ASP, and which label an approval puts into the set. */
export function identityOf(h, note) {
  const data = decodeNoteData(note.adapterData);
  return {
    label: data.label,
    commitment: data.commitment,
    nullifier: data.nullifier,
    secret: data.secret,
    precommitment: h.crypto.precommitment(data.nullifier, data.secret),
  };
}
