// Before the ASP approves a deposit the relayed exit is refused with nothing sent; then the postman publishes a root.
import { entrypointAbi, leanImtRoot } from '@ghostpay/external-pools-privacypools';

import { CHAIN_ID } from '../context.mjs';
import { assert, freshAddress, noteOf, refused } from './support.mjs';

const APPROVED = ['A', 'B', 'D', 'E', 'G'];
const DECLINED = ['C', 'F', 'H'];

export async function beforeApproval(h) {
  await h.recorder.step('fail closed before ASP approval: no relay request, no transaction', async () => {
    const A = h.notes.A;
    const review = await h.seller.session.depositReview(A.noteId);
    assert.equal(review, 'pending');
    const quote = await h.seller.session.quoteExit(A.noteId, { destination: freshAddress() });
    assert.equal(quote.via, 'relayer');
    assert.equal(quote.feeBps, 10, 'the cheaper of the two listed relayers');
    const notApproved = await refused(h.seller.session.exit(A.noteId, quote), {
      code: 'ASP_UNAVAILABLE',
      message: /not in the association set/,
    });
    // The list shows the label before the root for it is on chain: still unusable.
    h.standin.include([A.label]);
    const notPublished = await refused(h.seller.session.exit(A.noteId, quote), {
      code: 'ASP_UNAVAILABLE',
      message: /latestRoot/,
    });
    const { note, open } = await noteOf(h.seller, A.noteId);
    assert.equal(note.state, 'confirmed');
    assert.deepEqual(open, []);
    assert.equal(h.relayer.requests(), 0);
    assert.equal(await h.chain.pub.getTransactionCount({ address: h.relayerSigner.address }), 0);
    return { review, notApproved, notPublished, relayRequests: 0, noteState: note.state };
  });

  await h.recorder.step(
    'quotes refused before any proof: fee over cap or pool maximum, substituted recipient, expired',
    async () => {
      const ask = (key) => h.seller.session.quoteExit(h.notes[key].noteId, { destination: freshAddress() });
      h.relayer.setMode('greedy');
      const overPool = await refused(ask('A'), { code: 'FEE_TOO_HIGH', message: /pool maximum/ });
      const overCap = await refused(ask('B'), { code: 'FEE_TOO_HIGH', name: 'RelayFeeAboveCapError' });
      h.relayer.setMode('substitute');
      const substituted = await refused(ask('A'), { code: 'RELAYER_REJECTED', message: /recipient/ });
      h.relayer.setMode('expired');
      const expired = await refused(ask('A'), { code: 'RELAYER_REJECTED', message: /expired/ });
      h.relayer.setMode('ok');
      assert.equal(h.relayer.requests(), 0);
      return { overPool, overCap, substituted, expired };
    },
  );
}

export async function publishApproval(h) {
  await h.recorder.step('ASP postman publishes a root that includes the approved labels', async () => {
    h.standin.include(APPROVED.filter((k) => k !== 'A').map((k) => h.notes[k].label));
    for (const key of APPROVED) h.standin.review(h.notes[key].precommitment, 'approved');
    for (const key of DECLINED) h.standin.review(h.notes[key].precommitment, 'declined');
    const stranger = await refused(
      h.chain.pub.simulateContract({
        account: h.notes.A.account.address,
        address: h.entry.contracts.entrypoint,
        abi: [
          {
            type: 'function',
            name: 'updateRoot',
            stateMutability: 'nonpayable',
            inputs: [{ type: 'uint256' }, { type: 'string' }],
            outputs: [],
          },
        ],
        functionName: 'updateRoot',
        args: [1n, 'x'.repeat(32)],
      }),
      {},
    );
    const root = await h.publishRoot();
    const latest = await h.chain.pub.readContract({
      address: h.entry.contracts.entrypoint,
      abi: entrypointAbi,
      functionName: 'latestRoot',
    });
    assert.equal(latest, root);
    const set = await h.asp.getAssociationSet(CHAIN_ID, h.scopes.ETH);
    assert.equal(leanImtRoot(set.leaves), root);
    assert.equal(await h.seller.session.depositReview(h.notes.A.noteId), 'approved');
    assert.equal(await h.seller.session.depositReview(h.notes.C.noteId), 'declined');
    return {
      root,
      approved: APPROVED,
      declined: DECLINED,
      associationSetSize: set.leaves.length,
      nonPostmanRefused: stranger.name,
    };
  });
}
