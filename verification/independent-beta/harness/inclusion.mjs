import { MockRpc } from './rpc.mjs';

// A click alone is not a status check. Observe only the synthetic transaction
// hashes looked up during the check, without recording request bodies.
export class ReorgRpc extends MockRpc {
  lookups = new Set();

  answer(method, params) {
    const result = super.answer(method, params);
    if (method === 'eth_getTransactionByHash') this.lookups.add(String(params[0]).toLowerCase());
    return result;
  }
}

// The payer oracle reads this same checkout text with the wallet journal removed.
// Record only the block and synthetic transaction, never the full page.
export function checkoutInclusion(mainText, hash, truth) {
  const block = Number(/Status: included in block (\d+)/.exec(mainText ?? '')?.[1]);
  if (!hash || truth?.state !== 'mined' || !truth.success || block !== truth.block) return null;
  return { hash, block };
}

// Require the N8 sequence itself, independent of the later judgement suffix.
// Whether the panel is still stale is a separate oracle decision (#665, A1).
export function reorgCoverageError(trace) {
  const [, send, reorg, drop, check, reload] = trace.filter((r) => !r.step.suffix);
  const hash = send?.inclusion?.hash;
  if (send?.step.op !== 'send' || !hash) return 'harness: N8 did not show checkout inclusion before the reorg';
  if (reorg?.step.op !== 'reorg' || !reorg.result?.orphaned?.includes(hash)
    || drop?.step.op !== 'drop' || drop.result?.dropped !== 1) {
    return 'harness: N8 did not orphan and drop the included payment';
  }
  const tab = send.step.tab;
  const observed = (r) => r.step.tab === tab && r.obs?.[tab] !== undefined && r.obs[tab] !== 'closed';
  if (check?.step.op !== 'check' || !observed(check) || !check.result?.checked || check.result.hash !== hash
    || !check.checkedTransaction || !check.result.cls?.length) {
    return 'harness: N8 did not check the orphaned payment';
  }
  if (reload?.step.op !== 'reload' || !observed(reload) || reload.result === undefined) return 'harness: N8 did not reload checkout';
  return null;
}
