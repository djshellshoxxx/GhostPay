// The emergency exit: back to the depositing address, with no ASP, relayer or withdraw circuit, and by nobody else.
import { PrivacyPoolsAdapter } from '@ghostpay/external-pools-privacypools';

import { assert, freshAddress, noteOf, refused, revertName } from './support.mjs';

const gasCost = (h, label) => {
  const tx = h.recorder.transactions.findLast((t) => t.label === label);
  return tx.gasUsed * tx.effectiveGasPrice;
};

/** Prepares and sends the ragequit for `key` and checks that the funds are back at S1. */
export async function ragequitBack(h, key) {
  const { noteId, account, asset } = h.notes[key];
  const balance = () => (asset === 'ETH' ? h.eth(account.address) : h.usdc(account.address));
  const tx = await h.seller.session.prepareRagequit(noteId);
  assert.equal(tx.from, account.address);
  const before = await balance();
  const note = await h.seller.session.ragequit(noteId, tx, h.chain.sender(account, `ragequit ${key}`));
  assert.equal(note.state, 'ragequit');
  const gas = asset === 'ETH' ? gasCost(h, `ragequit ${key}:ragequit`) : 0n;
  assert.equal((await balance()) - before, note.depositedAmount - gas);
  assert.deepEqual((await noteOf(h.seller, noteId)).open, []);
  return note.depositedAmount;
}

async function onlyTheDepositor(h, key) {
  const { noteId } = h.notes[key];
  const tx = await h.seller.session.prepareRagequit(noteId);
  const stranger = await h.chain.newAccount('1');
  const revert = await revertName(h, { from: stranger.address, to: tx.to, data: tx.data });
  assert.equal(revert, 'OnlyOriginalDepositor');
  const hash = await h.chain.wallet(stranger).sendTransaction({ to: tx.to, data: tx.data, gas: 1_000_000n });
  const mined = await h.chain.mined(hash, 'stranger:ragequit');
  assert.equal(mined.status, 'reverted');
  const { note } = await noteOf(h.seller, noteId);
  const adapter = new PrivacyPoolsAdapter(h.deps);
  const forged = await refused(adapter.prepareEmergencyExit({ ...note, depositor: stranger.address }), {
    code: 'DEPOSITOR_MISMATCH',
  });
  const copied = await refused(
    h.seller.session.ragequit(noteId, { ...tx }, h.chain.sender(stranger, 'copy')),
    { code: 'INVALID_INPUT' },
  );
  return {
    call: revert,
    strangerTransaction: mined.status,
    adapter: forged.code,
    copiedTransaction: copied.code,
  };
}

export async function ragequits(h) {
  await h.recorder.step(
    'unapproved deposit C: relayed exit refused, non-depositor refused, depositor ragequits',
    async () => {
      const { noteId } = h.notes.C;
      const quote = await h.seller.session.quoteExit(noteId, { destination: freshAddress() });
      const exit = await refused(h.seller.session.exit(noteId, quote), { code: 'ASP_UNAVAILABLE' });
      const stranger = await onlyTheDepositor(h, 'C');
      const returned = await ragequitBack(h, 'C');
      const again = await refused(h.seller.session.prepareRagequit(noteId), { code: 'NOTE_STATE' });
      return {
        relayedExit: exit.code,
        nonDepositor: stranger,
        returnedToDepositor: returned,
        secondRagequit: again.code,
      };
    },
  );

  await h.recorder.step(
    'unapproved USDC deposit F: ragequit returns the tokens to the depositor',
    async () => {
      return { returnedToDepositor: await ragequitBack(h, 'F') };
    },
  );
}

export async function interruptedRagequit(h) {
  await h.recorder.step(
    'interrupted ragequit H: page dies after broadcast; restart and reconcile, never resent',
    async () => {
      const { noteId, account } = h.notes.H;
      const tx = await h.seller.session.prepareRagequit(noteId);
      const died = await refused(
        h.seller.session.ragequit(
          noteId,
          tx,
          h.chain.sender(account, 'ragequit H', { dieAfterBroadcast: true }),
        ),
        { message: /page is gone/ },
      );
      assert.deepEqual(
        (await noteOf(h.seller, noteId)).open.map((a) => a.kind),
        ['ragequit'],
      );
      const second = await refused(h.seller.session.ragequit(noteId, tx, h.chain.sender(account, 'again')), {
        code: 'NOTE_STATE',
      });

      h.seller.vault.lock();
      h.seller = await h.open(h.seller.storage, h.seller.passphrase);
      const report = await h.seller.session.reconcile();
      assert.deepEqual(report.updated, [{ noteId, state: 'ragequit' }]);
      assert.deepEqual(report.unresolved, []);
      assert.deepEqual(report.errors, []);
      assert.deepEqual((await noteOf(h.seller, noteId)).open, []);
      // Deposit and one ragequit: nothing was sent twice.
      assert.equal(await h.chain.pub.getTransactionCount({ address: account.address }), 2);
      return { died: died.message, secondWhileOpen: second.code, reconciled: 'ragequit', depositorNonce: 2 };
    },
  );
}
