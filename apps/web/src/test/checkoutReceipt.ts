import { ANNOUNCEMENT_TOPIC, decodePaymentCalldata, type Hex } from '@ghostpay/chain-adapters';
import { encodeAbiParameters } from 'viem/utils';
import { FAKE_ANNOUNCER, FAKE_ROUTER } from './fakeManifest';

/** Deterministic headers for the mock checkout chain, matching the browser fixture's block hashes. */
export function checkoutBlock(height: unknown) {
  const n = BigInt(String(height));
  return { number: `0x${n.toString(16)}`, hash: `0x${n.toString(16).padStart(64, '0')}` };
}

/** Mine the actual wallet request. Only a successful router transaction emits an announcement. */
export function checkoutReceipt(transactionHash: unknown, sent: unknown, status = '0x1', height = '0x64') {
  if (sent === undefined) return null;
  const { from, to, data, value } = sent as Record<string, unknown>;
  const block = checkoutBlock(height);
  const common = { transactionHash, blockHash: block.hash, blockNumber: block.number, transactionIndex: '0x0' };
  const receipt = { ...common, from, to, status };
  if (status !== '0x1' || to !== FAKE_ROUTER || typeof data !== 'string' || data.length < 10) return { ...receipt, logs: [] };
  if (value !== undefined && typeof value !== 'string' && typeof value !== 'bigint') throw new Error('Unexpected wallet value');
  const decoded = decodePaymentCalldata({ to, data: data as Hex, value: BigInt(value ?? 0n) }, 84532);
  const word = (address: string): string => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
  const log = {
    ...common, address: FAKE_ANNOUNCER, logIndex: '0x0', removed: false,
    topics: [ANNOUNCEMENT_TOPIC, word('0x1'), word(decoded.stealth), word(to)],
    data: encodeAbiParameters([{ type: 'bytes' }, { type: 'bytes' }], [decoded.ephemeralPublicKey, decoded.metadata]),
  };
  return { ...receipt, logs: [log] };
}
