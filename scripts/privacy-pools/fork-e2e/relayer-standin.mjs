// Stands in for the upstream public relayers (their HTTP shape as of 0xbow-io/privacy-pools-core 6f82c0b). Nothing is
// sent to a live relayer: `/relayer/request` is answered by submitting `Entrypoint.relay` on the local fork.
import { encodeAbiParameters } from 'viem';

import { json } from './transport.mjs';

const RELAY_DATA = [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }];
const QUOTE_TTL_MS = 60_000;

/**
 * Modes: `ok`; `drop` (the request is lost before the relayer has it); `lose-response` (relayed, the answer is lost);
 * `greedy` (quotes 150 bps); `substitute` (commits to another recipient); `expired` (quotes a dead commitment);
 * `refuse-gas` (upstream's answer when a relay needs more gas than it allows: nothing is sent).
 *
 * @param options.relayers Per origin: `{ feeBPS, feeReceiver }`.
 * @param options.submit `(requestBody) => txHash`, resolving once the relay transaction is mined.
 */
export function createRelayerStandin({ chainId, relayers, submit, now = () => Date.now() }) {
  let mode = 'ok';
  let requests = 0;

  const details = (relayer, url) =>
    json({
      feeBPS: String(relayer.feeBPS),
      feeReceiverAddress: relayer.feeReceiver,
      chainId,
      assetAddress: url.searchParams.get('assetAddress'),
      minWithdrawAmount: '100',
      maxGasPrice: null,
    });

  const quote = (relayer, body) => {
    const bps = mode === 'greedy' ? 150n : relayer.feeBPS;
    const recipient = mode === 'substitute' ? relayer.feeReceiver : body.recipient;
    return json({
      baseFeeBPS: String(relayer.feeBPS),
      feeBPS: String(bps),
      gasPrice: '1',
      detail: {},
      feeCommitment: {
        expiration: now() + (mode === 'expired' ? -1 : QUOTE_TTL_MS),
        withdrawalData: encodeAbiParameters(RELAY_DATA, [recipient, relayer.feeReceiver, bps]),
        asset: body.asset,
        // The contracts never see this signature; the upstream relayer checks its own.
        signedRelayerCommitment: `0x${'11'.repeat(65)}`,
        extraGas: false,
        amount: String(body.amount),
      },
    });
  };

  async function request(body) {
    requests += 1;
    if (mode === 'drop') throw new TypeError('harness: connection lost before the request arrived');
    if (mode === 'refuse-gas') {
      const error =
        'WithdrawalValidationError::RELAY_GAS_TOO_HIGH(Relay transaction needs more gas than the relayer allows, )';
      return json({ success: false, error, timestamp: now(), requestId: `fork-${String(requests)}` });
    }
    const txHash = await submit(body);
    if (mode === 'lose-response') throw new TypeError('harness: connection lost after relaying');
    return json({ success: true, timestamp: now(), requestId: `fork-${String(requests)}`, txHash });
  }

  async function handle(url, init = {}) {
    const relayer = relayers[url.origin];
    if (url.pathname === '/relayer/details') return details(relayer, url);
    const body = JSON.parse(init.body);
    if (url.pathname === '/relayer/quote') return quote(relayer, body);
    if (url.pathname === '/relayer/request') return request(body);
    return json({}, 404);
  }

  return {
    handle,
    setMode: (next) => {
      mode = next;
    },
    requests: () => requests,
  };
}
