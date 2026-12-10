// Isolated synthetic fixtures used only by qualify-browser-indices.mjs.
import { createBrowserPoolWallet, openBrowserPoolWallet } from '@ghostpay/pool-sdk/browser';
import {
  exportSeedEncrypted,
  importSeedEncrypted,
  commitment,
  recoverNotes,
  SyncedPool,
} from '@ghostpay/pool-sdk';
const pool = '0x1000000000000000000000000000000000000001';
const wallet = '0x0000000000000000000000000000000000000001';
const recipient = '0x0000000000000000000000000000000000000002';
const password = 'synthetic journal qualification';
const controller = new AbortController();
const scope = { wallet, pool, chainId: 31337, signal: controller.signal };
let seed, planner;
const access = (f) => seed.use(f);
window.create = async () => {
  ({ seed, planner } = await createBrowserPoolWallet(scope));
  const backup = await exportSeedEncrypted(access, password, { logN: 10 });
  localStorage.setItem('synthetic-backup', backup);
  const first = await planner.planDeposit(55n);
  localStorage.setItem('synthetic-deposit', String(first.precommitment));
  return first.index;
};
window.resume = async (mode = 'resume', backup = localStorage.getItem('synthetic-backup')) => {
  if (!seed) seed = await importSeedEncrypted(backup, password);
  planner = await openBrowserPoolWallet(scope, seed, mode);
  return planner.recoveryScanLimit();
};
window.allocate = async (change) => {
  if (!change) return (await planner.planDeposit(1n)).index;
  const precommitment = BigInt(localStorage.getItem('synthetic-deposit'));
  const synced = new SyncedPool(31337, pool, 1n);
  synced.append(
    [
      {
        kind: 'deposit',
        blockNumber: 1n,
        logIndex: 0,
        txHash: '0x' + 'ab'.repeat(32),
        depositor: wallet,
        commitment: commitment(55n, 9n, precommitment),
        label: 9n,
        value: 55n,
        precommitment,
      },
    ],
    1n,
  );
  const {
    notes: [note],
    nextIndex,
  } = recoverNotes(access, synced, 1);
  const p = await planner.prepareWithdrawal(
    {
      option: 'SP-EXIT',
      synced,
      note,
      scope: 3n,
      withdrawnValue: 55n,
      recipient,
      submitter: { kind: 'self', submitter: recipient },
      asp: { kind: 'none' },
      deadline: 99n,
      crowdConfirmed: true,
    },
    nextIndex,
  );
  if (p.changeNote.value !== 0n) throw new Error('invalid change');
  return p.changeNote.index;
};
window.cancel = () => controller.abort();
