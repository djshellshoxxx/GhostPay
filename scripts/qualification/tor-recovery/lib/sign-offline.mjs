// Harness helper for the "prepare offline, broadcast later" check: signs one EIP-1559 value transfer with a private key
// read from stdin (never argv) and reports the signer recovered from the serialized transaction. It uses viem, which the
// repository already depends on, and creates no transport, so nothing here can send what it signs.
import { readFileSync } from 'node:fs';
import { keccak256, recoverTransactionAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const input = JSON.parse(readFileSync(0, 'utf8'));
const account = privateKeyToAccount(input.privateKey);
const serialized = await account.signTransaction({
  type: 'eip1559',
  chainId: input.chainId,
  to: input.to,
  value: BigInt(input.value),
  nonce: input.nonce,
  gas: 21_000n,
  maxFeePerGas: BigInt(input.maxFeePerGas),
  maxPriorityFeePerGas: BigInt(input.maxPriorityFeePerGas),
});
const signer = await recoverTransactionAddress({ serializedTransaction: serialized });
process.stdout.write(`${JSON.stringify({ serialized, hash: keccak256(serialized), signer, from: account.address })}\n`);
