// Deposits through the session facade from one-time addresses, including one whose page dies after broadcasting.
import { erc20Abi } from '@ghostpay/external-pools-privacypools';
import { decodeFunctionData } from 'viem';

import { USDC } from '../context.mjs';
import {
  acknowledged,
  assert,
  credited,
  depositor,
  eth,
  identityOf,
  noteOf,
  refused,
  requestFor,
  usdc,
} from './support.mjs';

const units = (asset, text) => (asset === 'ETH' ? eth(text) : usdc(text));

/** C, F and H are later declined by the ASP and leave by ragequit; the others are approved. */
const PLAIN = [
  { key: 'A', asset: 'ETH', amount: '0.01' },
  { key: 'B', asset: 'USDC', amount: '25' },
  { key: 'C', asset: 'ETH', amount: '0.005' },
  { key: 'D', asset: 'ETH', amount: '0.006' },
  { key: 'E', asset: 'ETH', amount: '0.007' },
  { key: 'F', asset: 'USDC', amount: '12' },
  { key: 'H', asset: 'ETH', amount: '0.003' },
];

export async function depositOne(h, wallet, { key, asset, amount }, sendOptions) {
  const value = units(asset, amount);
  const account = await depositor(h, asset, value);
  const plan = await wallet.session.prepareDeposit(requestFor(asset, value, account));
  const note = await wallet.session.deposit(
    plan,
    h.chain.sender(account, `deposit ${key}`, sendOptions),
    acknowledged(key),
  );
  h.notes[key] = { noteId: note.noteId, account, asset, amount: value, ...identityOf(h, note) };
  return { plan, note };
}

function checkPlan(h, plan, asset) {
  const kinds = plan.txs.map((t) => t.kind);
  assert.deepEqual(kinds, asset === 'ETH' ? ['deposit'] : ['approve', 'deposit']);
  assert.ok(plan.warnings.length > 0, 'the route says what it does not hide');
  if (asset === 'USDC') {
    const approve = decodeFunctionData({ abi: erc20Abi, data: plan.txs[0].data });
    assert.deepEqual(approve.args, [h.entry.contracts.entrypoint, plan.amount], 'exact-amount approval');
  }
}

export async function deposits(h) {
  for (const spec of PLAIN) {
    await h.recorder.step(
      `deposit ${spec.key}: ${spec.amount} ${spec.asset} from a one-time address`,
      async () => {
        const { plan, note } = await depositOne(h, h.seller, spec);
        checkPlan(h, plan, spec.asset);
        assert.equal(note.state, 'confirmed');
        assert.equal(note.depositedAmount, credited(plan.amount));
        assert.equal(note.depositor, h.notes[spec.key].account.address);
        const reused = await refused(
          h.seller.session.deposit(
            plan,
            h.chain.sender(h.notes[spec.key].account, 'reuse'),
            acknowledged(spec.key),
          ),
          { code: 'INVALID_INPUT' },
        );
        if (spec.asset === 'USDC') {
          const allowance = await h.chain.pub.readContract({
            address: USDC,
            abi: erc20Abi,
            functionName: 'allowance',
            args: [note.depositor, h.entry.contracts.entrypoint],
          });
          assert.equal(allowance, 0n);
        }
        return {
          depositedAmount: note.depositedAmount,
          vettingFee: plan.amount - note.depositedAmount,
          state: note.state,
          planReuse: reused.code,
        };
      },
    );
  }
}

export async function interruptedDeposit(h) {
  await h.recorder.step(
    'deposit G: page dies after broadcast, then restart and reconcile (no second send)',
    async () => {
      const spec = { key: 'G', asset: 'ETH', amount: '0.008' };
      const value = units(spec.asset, spec.amount);
      const account = await depositor(h, spec.asset, value);
      const ask = requestFor(spec.asset, value, account);
      const plan = await h.seller.session.prepareDeposit(ask);
      const died = await refused(
        h.seller.session.deposit(
          plan,
          h.chain.sender(account, 'deposit G', { dieAfterBroadcast: true }),
          acknowledged('G'),
        ),
        { message: /page is gone/ },
      );
      const pending = await h.seller.session.pendingDeposits();
      assert.equal(pending.length, 1);
      const blocked = await refused(h.seller.session.prepareDeposit(ask), { code: 'NOTE_STATE' });

      h.seller.vault.lock();
      h.seller = await h.open(h.seller.storage, h.seller.passphrase);
      const report = await h.seller.session.reconcile();
      assert.deepEqual(report.errors, []);
      assert.deepEqual(report.unresolved, []);
      assert.deepEqual(
        report.updated.map((u) => u.state),
        ['confirmed'],
      );
      assert.equal(await h.chain.pub.getTransactionCount({ address: account.address }), 1);
      const { note } = await noteOf(h.seller, report.updated[0].noteId);
      h.notes.G = { noteId: note.noteId, account, asset: spec.asset, amount: value, ...identityOf(h, note) };
      assert.equal(note.depositedAmount, credited(value));
      return {
        died: died.message,
        pendingBefore: pending.length,
        secondDeposit: blocked.code,
        reconciled: report.updated[0].state,
        depositorNonce: 1,
      };
    },
  );
}
