// Relayed exits through `Entrypoint.relay`, and exits whose relayer answer never arrives.
import { decodeNoteData, poolAbi } from '@ghostpay/external-pools-privacypools';

import { assert, freshAddress, noteOf, refused, revertName } from './support.mjs';

/** The relayer GhostPay picks: the one that advertises the lower fee. */
const feeReceiverOf = (h) =>
  Object.values(h.relayers).sort((a, b) => Number(a.feeBPS - b.feeBPS))[0].feeReceiver;

const balanceOf = (h, asset) => (address) => (asset === 'ETH' ? h.eth(address) : h.usdc(address));

async function spentOnChain(h, wallet, noteId) {
  const { note } = await noteOf(wallet, noteId);
  const { pool, nullifierHash } = decodeNoteData(note.adapterData);
  return h.chain.pub.readContract({
    address: pool,
    abi: poolAbi,
    functionName: 'nullifierHashes',
    args: [nullifierHash],
  });
}

/** Quote, exit, and check the money and the chain evidence. */
export async function relayedExit(h, wallet, key) {
  const { noteId, asset } = h.notes[key];
  const balance = balanceOf(h, asset);
  const destination = freshAddress();
  const feeReceiver = feeReceiverOf(h);
  const feeBefore = await balance(feeReceiver);
  const quote = await wallet.session.quoteExit(noteId, { destination });
  const result = await wallet.session.exit(noteId, quote);
  assert.equal(result.newState, 'exited');
  assert.equal(await balance(destination), quote.netAmount);
  assert.equal((await balance(feeReceiver)) - feeBefore, quote.feeAmount);
  const { note, open } = await noteOf(wallet, noteId);
  assert.equal(note.state, 'exited');
  assert.deepEqual(open, []);
  assert.equal(await spentOnChain(h, wallet, noteId), true);
  return {
    destination,
    feeBps: quote.feeBps,
    netAmount: quote.netAmount,
    feeAmount: quote.feeAmount,
    txHash: result.txHash,
  };
}

export async function relayedExits(h) {
  for (const key of ['A', 'B']) {
    await h.recorder.step(
      `relayed exit ${key} (${h.notes[key].asset}): funds at a fresh address, note spent on chain`,
      async () => {
        const out = await relayedExit(h, h.seller, key);
        const sent = await h.chain.pub.getTransaction({ hash: out.txHash });
        const replay = await revertName(h, { from: sent.from, to: sent.to, data: sent.input });
        assert.equal(replay, 'NullifierAlreadySpent');
        const again = await refused(
          h.seller.session.quoteExit(h.notes[key].noteId, { destination: out.destination }),
          { code: 'NOTE_STATE' },
        );
        return { ...out, replay, secondExit: again.code };
      },
    );
  }
}

export async function relayerGasRefusal(h) {
  await h.recorder.step(
    'relayer refuses for gas: nothing sent, note unspent, no attempt left open',
    async () => {
      const { noteId } = h.notes.E;
      const sentBefore = await relayTransactions(h);
      const quote = await h.seller.session.quoteExit(noteId, { destination: freshAddress() });
      h.relayer.setMode('refuse-gas');
      const refusal = await refused(h.seller.session.exit(noteId, quote), {
        code: 'RELAYER_REJECTED',
        message: /RELAY_GAS_TOO_HIGH/,
      });
      h.relayer.setMode('ok');
      const { note, open } = await noteOf(h.seller, noteId);
      assert.equal(note.state, 'confirmed');
      assert.deepEqual(open, []);
      assert.equal(await spentOnChain(h, h.seller, noteId), false);
      assert.equal(await relayTransactions(h), sentBefore);
      const fallback = await h.seller.session.prepareRagequit(noteId);
      return { refusal: refusal.code, noteState: note.state, ragequitStillOffered: fallback.kind };
    },
  );
}

const relayTransactions = (h) => h.chain.pub.getTransactionCount({ address: h.relayerSigner.address });

export async function interruptedExit(h) {
  await h.recorder.step(
    'interrupted exit D: lost request, then lost answer; restart, reconcile, never resent',
    async () => {
      const { noteId } = h.notes.D;
      const destination = freshAddress();
      const requestsBefore = h.relayer.requests();
      const sentBefore = await relayTransactions(h);
      const restart = async () => {
        h.seller.vault.lock();
        h.seller = await h.open(h.seller.storage, h.seller.passphrase);
        return h.seller.session.reconcile();
      };
      const attempt = async () => {
        const quote = await h.seller.session.quoteExit(noteId, { destination });
        return {
          quote,
          lost: await refused(h.seller.session.exit(noteId, quote), { name: 'RelayOutcomeUnknownError' }),
        };
      };

      // The request never reaches the relayer: the chain shows nothing, so the attempt stays open.
      h.relayer.setMode('drop');
      const dropped = await attempt();
      assert.deepEqual(
        (await noteOf(h.seller, noteId)).open.map((a) => a.kind),
        ['exit'],
      );
      const second = await refused(h.seller.session.exit(noteId, dropped.quote), {
        code: 'NOTE_STATE',
        message: /unresolved/,
      });
      const waiting = await restart();
      assert.deepEqual(waiting.updated, []);
      assert.deepEqual(
        waiting.unresolved.map((u) => u.kind),
        ['exit'],
      );
      assert.equal(await relayTransactions(h), sentBefore);
      await h.seller.session.abandon(noteId);
      assert.deepEqual((await noteOf(h.seller, noteId)).open, []);

      // The relayer relays, the answer is lost: only the chain says it happened.
      h.relayer.setMode('lose-response');
      const unanswered = await attempt();
      assert.equal((await noteOf(h.seller, noteId)).note.state, 'confirmed');
      const settled = await restart();
      assert.deepEqual(settled.updated, [{ noteId, state: 'exited' }]);
      assert.deepEqual(settled.unresolved, []);
      assert.deepEqual(settled.errors, []);
      assert.deepEqual((await noteOf(h.seller, noteId)).open, []);
      assert.equal(await h.eth(destination), unanswered.quote.netAmount);
      assert.equal(await relayTransactions(h), sentBefore + 1);
      assert.equal(h.relayer.requests() - requestsBefore, 2);
      h.relayer.setMode('ok');
      const again = await refused(h.seller.session.quoteExit(noteId, { destination }), {
        code: 'NOTE_STATE',
      });
      return {
        dropped: dropped.lost.message,
        secondExitWhileOpen: second.code,
        unanswered: unanswered.lost.message,
        reconciled: 'exited',
        relayRequests: 2,
        relayTransactions: 1,
        thirdExit: again.code,
      };
    },
  );
}
