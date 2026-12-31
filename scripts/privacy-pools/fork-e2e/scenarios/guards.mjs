// An upgraded Entrypoint, and what the run itself asked of the outside world.
import { EIP1967_IMPLEMENTATION_SLOT, PrivacyPoolsAdapter } from '@ghostpay/external-pools-privacypools';
import { pad } from 'viem';

import { CHAIN_ID } from '../context.mjs';
import { PINS } from '../../sepolia-pins.mjs';
import { depositOne } from './deposits.mjs';
import { ragequitBack } from './ragequit.mjs';
import { assert, depositor, eth, freshAddress, refused, requestFor } from './support.mjs';

/** Points the proxy at a byte-identical copy of the implementation: only its address differs from the pin. */
async function upgradeToCopy(h) {
  const { address } = PINS.entrypoint;
  const copy = freshAddress();
  await h.chain.test.setCode({
    address: copy,
    bytecode: await h.chain.pub.getCode({ address: PINS.implementation.address }),
  });
  const original = await h.chain.pub.getStorageAt({ address, slot: EIP1967_IMPLEMENTATION_SLOT });
  const write = (value) => h.chain.test.setStorageAt({ address, index: EIP1967_IMPLEMENTATION_SLOT, value });
  await write(pad(copy, { size: 32 }));
  return () => write(original);
}

export async function upgradeGuard(h) {
  await h.recorder.step(
    'upgraded implementation: deposit and relayed exit refused, ragequit still works (D4, D9)',
    async () => {
      await depositOne(h, h.seller, { key: 'I', asset: 'ETH', amount: '0.002' });
      const restore = await upgradeToCopy(h);
      try {
        const health = await new PrivacyPoolsAdapter(h.deps).health(CHAIN_ID);
        assert.notEqual(health.lifecycle, 'active');
        const account = await depositor(h, 'ETH', eth('0.002'));
        // The session asks the adapter's health first, so it says only that the deployment could not be verified.
        const ask = requestFor('ETH', eth('0.002'), account);
        const deposit = await refused(h.seller.session.prepareDeposit(ask), {
          code: 'POOL_NOT_ACTIVE',
          message: /could not verify/,
        });
        const exit = await refused(
          h.seller.session.quoteExit(h.notes.I.noteId, { destination: freshAddress() }),
          {
            code: 'MANIFEST_MISMATCH',
            message: /upgraded/,
          },
        );
        const returned = await ragequitBack(h, 'I');
        return { health, deposit: deposit.code, relayedExit: exit.code, ragequitReturned: returned };
      } finally {
        await restore();
      }
    },
  );
}

export async function outsideWorld(h) {
  await h.recorder.step(
    'third parties saw only whole public lists; no live host, no history scan (D6)',
    async () => {
      const asked = [...new Set(h.standin.asked())].sort();
      assert.deepEqual(asked, ['events', 'mt-leaves']);
      assert.deepEqual(h.refused, []);
      assert.equal(h.reads.upstreamScans, 0);
      return {
        aspPaths: asked,
        refusedOrigins: h.refused,
        chainReads: h.reads,
        relayRequests: h.relayer.requests(),
        relayTransactions: h.relayed.length,
      };
    },
  );
}
